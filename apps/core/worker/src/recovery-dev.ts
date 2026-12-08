import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { lockMatchArtifacts, prisma, runSerializedJobWrite, UNFINISHED_JOB_STATUSES } from '@who-ruined/database';
import { reviewMatchCoverage } from '@who-ruined/match-domain';
import { readCanonicalMatchResult } from './match-result-storage.js';
import { assertNoSymlinkComponents, resolveDataPath } from './storage.js';

const root = path.resolve(process.env.DATA_DIR ?? 'data');
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const args = new Map(process.argv.slice(2).map(argument => {
  const index = argument.indexOf('=');
  return index < 0 ? [argument, ''] : [argument.slice(0, index), argument.slice(index + 1)];
}));

async function enqueue(matchId: string): Promise<void> {
  const match = await prisma.match.findUniqueOrThrow({ where: { id: matchId } });
  if (!match.resultFilePath || !match.resultSha256 || match.deletionState) throw new Error('REPARSE_REQUIRES_PUBLISHED_DEV_MATCH');
  const staged = `uploads/${matchId}.reparse-${match.fileSha256}.dem`;
  const relative = args.has('--staged') ? staged : match.rawFilePath;
  if (!relative?.startsWith('uploads/') || !relative.endsWith('.dem')) throw new Error('RAW_DEMO_UNAVAILABLE');
  const source = resolveDataPath(root, relative);
  await assertNoSymlinkComponents(root, source);
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(source)) sha.update(chunk as Buffer);
  if (sha.digest('hex') !== match.fileSha256) throw new Error('DEMO_SHA_MISMATCH');
  const id = randomUUID();
  await runSerializedJobWrite(prisma, async (tx) => {
    await lockMatchArtifacts(tx, matchId);
    if (await tx.job.count({ where: { status: { in: [...UNFINISHED_JOB_STATUSES] } } })) throw new Error('DEV_QUEUE_BUSY');
    const updated = await tx.match.updateMany({
      where: { id: matchId, deletionState: null, resultSha256: match.resultSha256, rawFilePath: match.rawFilePath },
      data: { rawFilePath: relative, sourceDeletedAt: null },
    });
    if (updated.count !== 1) throw new Error('MATCH_RESULT_POINTER_CHANGED');
    await tx.job.create({ data: { id, matchId, type: 'REPARSE', status: 'QUEUED', stage: 'QUEUED' } });
  });
  console.log(JSON.stringify({ jobId: id, matchId }));
}

async function inspect(matchId: string | undefined): Promise<void> {
  const inventory = args.has('--inventory');
  const selectedIds = args.get('--ids')?.split(',') ?? [];
  if (selectedIds.some(id => !idPattern.test(id)) || (matchId && selectedIds.length)) throw new Error('INVALID_MATCH_ID');
  const rows = await prisma.match.findMany({
    where: { deletionState: null, resultFilePath: { not: null },
      ...(matchId ? { id: matchId } : selectedIds.length ? { id: { in: selectedIds } } : {}),
      ...(inventory ? { jobs: { none: { status: { in: [...UNFINISHED_JOB_STATUSES] } } } } : {}) },
    orderBy: { createdAt: 'desc' },
    select: { id: true, map: true, quality: true, rawFilePath: true, resultFilePath: true, resultSha256: true },
  });
  for (const row of rows) {
    try {
      const canonical = await readCanonicalMatchResult(root, row.resultFilePath!, row.resultSha256 ?? undefined);
      const { match, analytics } = canonical.artifact;
      if (match.matchId !== row.id) throw new Error('MATCH_RESULT_POINTER_MISMATCH');
      if (inventory) {
        let sourceAvailable = false;
        if (row.rawFilePath?.startsWith('uploads/') && row.rawFilePath.endsWith('.dem')) {
          try {
            const fullPath = resolveDataPath(root, row.rawFilePath);
            await assertNoSymlinkComponents(root, fullPath);
            sourceAvailable = (await stat(fullPath)).isFile();
          } catch {
            // A missing or untrusted source stays unavailable. Inventory never opens the demo.
          }
        }
        console.log(JSON.stringify({ matchId: row.id, sha256: match.fileSha256, map: match.map, rounds: match.rounds.length,
          sourceAvailable, recoveryRevision: match.unifiedRecovery?.propagation?.revision ?? (match.unifiedRecovery?.propagation ? '01J' : null) }));
        continue;
      }
      if (args.has('--coverage')) {
        const { rounds, ...summary } = reviewMatchCoverage(match,
          canonical.schemaVersion === 'match-result@2' ? canonical.internal.recomputeSeed.roundStarts : []);
        console.log(JSON.stringify({ ...summary, reviewedRounds: rounds.length,
          uncoveredFamilies: [...new Set(rounds.flatMap(round => round.families.filter(family => family.status === 'GAP'
            || family.status === 'UNVERIFIED').map(family => family.family)))],
          ...(matchId ? { rounds } : {}) }));
        continue;
      }
      const reconstructed = match.events.filter(event => event.reconstruction || event.fieldRecovery || event.lifeStateRecovery
        || event.recovery || event.kind.startsWith('RECOVERED_'));
      console.log(JSON.stringify({
        matchId: row.id, map: row.map, quality: row.quality, retainedSource: row.rawFilePath !== null,
        recoveryVersion: match.unifiedRecovery?.version ?? null, reconstructedEvents: reconstructed.length,
        estimatedAttackers: reconstructed.filter(event => event.reconstruction === 'SERVER_ESTIMATED_ATTACKER').length,
        unavailableAdr: analytics.players.filter(player => player.adr === null).length,
        unavailableKast: analytics.players.filter(player => player.kastRounds === null).length,
        sensitivity: match.unifiedRecovery?.sensitivity ?? null,
        ...(matchId ? { events: reconstructed.map(({ id, kind, roundId, tick, actorId, targetId, reconstruction }) =>
          ({ id, kind, roundId, tick, actorId, targetId, reconstruction })) } : {}),
      }));
    } catch (error) {
      console.log(JSON.stringify({ matchId: row.id, error: error instanceof Error ? error.message : 'REPORT_UNAVAILABLE' }));
      process.exitCode = 2;
    }
  }
}

try {
  if (process.env.ENABLE_DEV_REPARSE !== 'true') throw new Error('DEV_RECOVERY_DISABLED');
  const matchId = args.get('--match');
  if (matchId !== undefined && !idPattern.test(matchId)) throw new Error('INVALID_MATCH_ID');
  if (args.has('--reparse')) {
    if (!matchId) throw new Error('REPARSE_REQUIRES_MATCH_ID');
    await enqueue(matchId);
  } else {
    await inspect(matchId);
  }
} finally {
  await prisma.$disconnect();
}
