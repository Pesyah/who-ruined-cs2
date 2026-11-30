import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ArtifactError, FileArtifactStore, parseReplayIndex, parseReplayVisualsArtifact, replayIndexRelative, replayVisualsRelative } from '@who-ruined/artifacts';
import { Prisma, prisma, runSerializedMatchArtifactWrite } from '@who-ruined/database';
import { parseReplayInKillableProcess } from './parser-boundary.js';
import { prepareReplayVisuals, readIndexedReplayRound } from './replay-artifact.js';
import { resolveWorkerRuntimeConfig } from './runtime-config.js';

async function demoSha256(file: string): Promise<string> {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size === 0) throw new Error('INVALID_SOURCE_DEMO');
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function backfill(demo: string, dataRoot: string) {
  const fileSha256 = await demoSha256(demo);
  const matches = await prisma.match.findMany({
    where: { fileSha256, status: { in: ['COMPLETED', 'PARTIAL'] }, deletionState: null },
    select: { id: true },
  });
  const config = resolveWorkerRuntimeConfig();
  const store = new FileArtifactStore(dataRoot, {
    compressedBytes: config.maxResultCompressedBytes,
    decompressedBytes: config.maxResultJsonBytes,
    jsonDepth: config.maxResultJsonDepth,
  });
  let blocked = 0;
  for (const { id: matchId } of matches) {
    try {
      const index = parseReplayIndex(await store.readGzipJson(replayIndexRelative(matchId, fileSha256)), { matchId, fileSha256 });
      const missing = new Set<string>();
      let existingBytes = 0;
      for (const round of index.rounds) {
        const supplement = replayVisualsRelative(matchId, fileSha256, round.id);
        try {
          const decoded = await store.readGzipJson(supplement);
          const base = await readIndexedReplayRound(store, index, round);
          parseReplayVisualsArtifact(decoded, round.sha256, base, index.players.length);
          existingBytes += (await lstat(path.join(dataRoot, supplement))).size;
        } catch (error) {
          if (!(error instanceof ArtifactError) || error.reason !== 'MISSING') throw error;
          missing.add(round.id);
        }
      }
      if (missing.size === 0) {
        process.stdout.write(`${matchId} REUSED ${index.rounds.length} rounds\n`);
        continue;
      }
      const scratch = await mkdtemp(path.join(os.tmpdir(), 'wrc-replay-'));
      try {
        const rawRelative = 'uploads/source.dem';
        const staged = path.join(scratch, rawRelative);
        await mkdir(path.dirname(staged));
        await copyFile(demo, staged);
        if (await demoSha256(staged) !== fileSha256) throw new Error('SOURCE_DEMO_SHA_MISMATCH');
        const snapshot = await parseReplayInKillableProcess({
          dataRoot: scratch, rawRelative, outputRelative: `worker-tmp/${randomUUID()}.replay-snapshot.json.gz`,
          replay: { tickRate: index.tickRate, sampleRateHz: index.sampleRateHz, rounds: index.rounds }, config,
        });
        const published = await prepareReplayVisuals(index, snapshot, config, round =>
          missing.has(round.id) ? readIndexedReplayRound(store, index, round) : Promise.resolve(null), async (relative, bytes) => {
          await runSerializedMatchArtifactWrite(prisma, matchId, async transaction => {
            // Match deletion updates this same row before removing the replay directory.
            const ready = await transaction.$queryRaw<{ id: string }[]>`
              SELECT "id" FROM "Match"
              WHERE "id" = ${matchId} AND "fileSha256" = ${fileSha256}
                AND "status" IN ('COMPLETED', 'PARTIAL') AND "deletionState" IS NULL
              FOR UPDATE
            `;
            if (ready.length !== 1) throw new Error('MATCH_NO_LONGER_AVAILABLE');
            await store.publishImmutable(relative, bytes);
          }, Prisma.TransactionIsolationLevel.ReadCommitted);
        }, existingBytes);
        process.stdout.write(`${matchId} PUBLISHED ${published} of ${missing.size} missing rounds\n`);
        if (published !== missing.size) blocked++;
      } finally {
        const resolved = path.resolve(scratch);
        if (path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('wrc-replay-')) {
          await rm(resolved, { recursive: true, force: true });
        }
      }
    } catch (error) {
      blocked++;
      process.stderr.write(`${matchId} BLOCKED ${error instanceof Error ? error.message : 'UNKNOWN'}\n`);
    }
  }
  if (matches.length === 0) {
    process.stderr.write('BLOCKED NO_MATCH_FOR_DEMO_SHA\n');
    blocked++;
  }
  return blocked;
}

try {
  const argument = process.argv[2];
  const dataRoot = process.env.DATA_DIR;
  if (!argument?.startsWith('--demo=') || process.argv.length !== 3 || !dataRoot) {
    throw new Error('Set DATA_DIR and DATABASE_URL, then run replay-visuals:backfill --demo=<original.dem>');
  }
  const demo = path.resolve(argument.slice('--demo='.length));
  if (path.extname(demo).toLowerCase() !== '.dem') throw new Error('INVALID_SOURCE_DEMO');
  if (await backfill(demo, path.resolve(dataRoot))) process.exitCode = 2;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'REPLAY_VISUAL_BACKFILL_FAILED'}\n`);
  process.exitCode = 2;
} finally {
  await prisma.$disconnect();
}
