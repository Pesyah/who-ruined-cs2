import {
  type H3RoundStartEvidence, replayIndexArtifactSchema, replayRoundArtifactSchema,
  type MatchData, type ReplayIndexArtifact, type ReplayMapCalibration, type ReplayRoundArtifact, type ReplayRoundVisuals
} from '@who-ruined/contracts';
import {
  ArtifactError,
  FileArtifactStore,
  createReplayVisualsArtifact,
  gzipJson,
  parseIndexedReplayRound,
  parseReplayVisualsArtifact,
  replayIndexFingerprint,
  replayIndexRelative,
  replayRootRelative,
  replayRoundRelative,
  replayVisualsRelative,
  sha256Bytes,
  verifyReplayIndexFingerprint,
} from '@who-ruined/artifacts';
import { projectReplayEvents } from '@who-ruined/match-domain';
import { asInteger, asText, NORMALIZER_VERSION, PARSER_LIBRARY_VERSION, type ParsedReplaySnapshot, type UnknownRow } from '@who-ruined/parser-adapter';
import { publishImmutableBytes, resolveDataPath } from './storage.js';
import type { WorkerRuntimeConfig } from './runtime-config.js';

export const REPLAY_SAMPLE_RATE_HZ = 4;
export const DUST2_REPLAY_CALIBRATION: ReplayMapCalibration = {
  id: 'de_dust2-valve-overview-v2@14191',
  map: 'de_dust2',
  imageWidth: 1024,
  imageHeight: 1024,
  posX: -2476,
  posY: 3239,
  scale: 4.4,
  rotate: 1,
  source: 'VALVE_OVERVIEW_METADATA',
  sourceVersion: 'CS2 patch 14191 · resource/overviews/de_dust2.txt',
  imageUrl: null
};

function finite(row: UnknownRow, key: string): number | null {
  const value = row[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bool(row: UnknownRow, key: string): boolean | null {
  const value = row[key];
  if (typeof value === 'boolean') return value;
  if (value === 0 || value === 1) return value === 1;
  return null;
}

function sampleTicks(round: ReplayRoundArtifact['round'], tickRate: number, sampleRateHz: number): number[] {
  const step = Math.max(1, Math.round(tickRate / sampleRateHz));
  const ticks = new Set<number>();
  for (let tick = round.startTick; tick <= round.endTick; tick += step) ticks.add(tick);
  ticks.add(round.endTick);
  if (round.freezeEndTick !== null) ticks.add(round.freezeEndTick);
  return [...ticks].sort((a, b) => a - b);
}

type ReplaySamples = Map<number, Map<number, UnknownRow | null>>;
const scalarSampleFields = ['X', 'Y', 'Z', 'yaw', 'pitch', 'is_alive', 'health', 'active_weapon_name'] as const;

function sameSample(a: UnknownRow, b: UnknownRow): boolean {
  const first = a.inventory;
  const second = b.inventory;
  return scalarSampleFields.every(field => Object.is(a[field], b[field]))
    && (first === second || Array.isArray(first) && Array.isArray(second)
      && first.length === second.length && first.every((item, index) => item === second[index]));
}

function replaySamples(players: ReplayIndexArtifact['players'], snapshot: ParsedReplaySnapshot): ReplaySamples {
  const playerIndex = new Map(players.map((player, index) => [player.id, index]));
  const rowsByTick: ReplaySamples = new Map();
  for (const row of snapshot.rows) {
    const tick = asInteger(row, ['tick']);
    const id = asText(row, ['wrc_player_id', 'steamid', 'steam_id']);
    const index = id === null ? undefined : playerIndex.get(id);
    if (tick === null || index === undefined) continue;
    const rows = rowsByTick.get(tick) ?? new Map();
    const previous = rows.get(index);
    if (previous === undefined) rows.set(index, row);
    else if (previous && !sameSample(previous, row)) rows.set(index, null);
    rowsByTick.set(tick, rows);
  }
  return rowsByTick;
}

function buildReplayRoundArtifact(
  match: MatchData,
  snapshot: ParsedReplaySnapshot,
  round: MatchData['rounds'][number],
  samples: ReplaySamples,
  attendance?: H3RoundStartEvidence,
): ReplayRoundArtifact {
  if (match.tickRate === null || match.tickRate !== snapshot.tickRate) throw new Error('REPLAY_TICK_RATE_MISMATCH');
  const warnings = new Set<string>();
  const ticks = sampleTicks(round, snapshot.tickRate, snapshot.sampleRateHz);
  const absent = new Set(attendance?.boundaryComplete ? attendance.players
    .filter(player => player.classification === 'ABSENT_FULL_ROUND_VERIFIED').map(player => player.playerId) : []);
  const expected = match.players.flatMap((player, index) => absent.has(player.id) ? [] : [index]);
  const frames = ticks.map((tick) => {
    const states: ReplayRoundArtifact['frames'][number]['states'] = [];
    for (const [index, row] of samples.get(tick) ?? []) {
      if (!row) continue;
      const alive = bool(row, 'is_alive');
      if (alive === null) continue;
      const x = finite(row, 'X'); const y = finite(row, 'Y'); const z = finite(row, 'Z');
      if (x === null || y === null || z === null) warnings.add('MISSING_COORDINATES');
      states.push([index, x, y, z, finite(row, 'yaw'), finite(row, 'pitch'), alive]);
    }
    states.sort((a, b) => a[0] - b[0]);
    const seen = new Set(states.map(state => state[0]));
    if (states.length === 0 || expected.some(index => !seen.has(index))) warnings.add('MISSING_PLAYER_SAMPLES');
    return { tick, states };
  });
  const coverage = !warnings.has('MISSING_PLAYER_SAMPLES') && frames.every((frame) => frame.states.every((state) => state[1] !== null && state[2] !== null && state[3] !== null)) ? 'COMPLETE' : 'PARTIAL';
  return replayRoundArtifactSchema.parse({
    schemaVersion: 'm4.7-replay-round@1',
    binding: { matchId: match.matchId, fileSha256: match.fileSha256, parserVersion: PARSER_LIBRARY_VERSION, normalizerVersion: NORMALIZER_VERSION,
      ...(match.unifiedRecovery?.replayRevision ? { revision: match.unifiedRecovery.replayRevision } : {}) },
    round: { id: round.id, ordinal: round.ordinal, startTick: round.startTick, freezeEndTick: round.freezeEndTick, endTick: round.endTick },
    tickRate: snapshot.tickRate,
    sampleRateHz: snapshot.sampleRateHz,
    coverage,
    frames,
    events: projectReplayEvents(match, round),
    warnings: [...warnings]
  });
}

export function buildReplayRoundArtifacts(match: MatchData, snapshot: ParsedReplaySnapshot): ReplayRoundArtifact[] {
  const samples = replaySamples(match.players, snapshot);
  return match.rounds.map((round) => buildReplayRoundArtifact(match, snapshot, round, samples));
}

function gearName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function buildRoundVisuals(
  base: ReplayRoundArtifact,
  samples: ReplaySamples,
  snapshot: ParsedReplaySnapshot,
): ReplayRoundVisuals {
  const loadouts: ReplayRoundVisuals['loadouts'] = [];
  const round = base.round;
  for (const { tick, states } of base.frames) {
    const rows = samples.get(tick);
    if (!rows) continue;
    for (const [index, , , , , , alive] of states) {
      const row = rows.get(index);
      if (!row || !alive || bool(row, 'is_alive') !== true) continue;
      const health = finite(row, 'health');
      const hp = health !== null && Number.isInteger(health) && health >= 0 && health <= 100 ? health : null;
      const inventory = Array.isArray(row.inventory) && row.inventory.length <= 32 && row.inventory.every(gearName) ? row.inventory : null;
      const active = gearName(row.active_weapon_name) ? row.active_weapon_name : null;
      // An explicit unknown prevents the viewer from carrying an older observed value forward.
      if (Object.hasOwn(row, 'health') || Object.hasOwn(row, 'inventory') || Object.hasOwn(row, 'active_weapon_name')) {
        loadouts.push([tick, index, hp, inventory, active]);
      }
    }
  }
  const start = round.freezeEndTick ?? round.startTick;
  const fits = (tick: number) => tick >= start && tick <= round.endTick;
  const flights = (snapshot.grenades?.flights ?? []).flatMap(flight => {
    const points = flight.points.filter(([tick]) => fits(tick));
    return points.length >= 2 ? [{ kind: flight.kind, points }] : [];
  });
  return { loadouts, flights, effects: [] };
}

function replayRoundLimits(config: WorkerRuntimeConfig) {
  return {
    compressedBytes: Math.min(config.maxReplayRoundCompressedBytes, config.maxResultCompressedBytes),
    decompressedBytes: config.maxResultJsonBytes,
    jsonDepth: config.maxResultJsonDepth,
  };
}

export async function prepareReplayVisuals(
  index: ReplayIndexArtifact,
  snapshot: ParsedReplaySnapshot,
  config: WorkerRuntimeConfig,
  readRound: (round: ReplayIndexArtifact['rounds'][number]) => Promise<ReplayRoundArtifact | null>,
  publish: (relativePath: string, bytes: Buffer) => Promise<void>,
  existingBytes = 0,
  observe?: (index: ReplayIndexArtifact, round: ReplayRoundArtifact, visuals: ReplayRoundVisuals) => void,
): Promise<number> {
  if (index.tickRate !== snapshot.tickRate || index.sampleRateHz !== snapshot.sampleRateHz) throw new Error('REPLAY_SAMPLING_MISMATCH');
  const samples = replaySamples(index.players, snapshot);
  const roundLimits = replayRoundLimits(config);
  let remainingBytes = Math.max(0, config.maxReplayTotalCompressedBytes - index.totalCompressedBytes - existingBytes);
  let published = 0;
  for (const round of index.rounds) {
    if (remainingBytes === 0 && !observe) break;
    const base = await readRound(round);
    if (!base) continue;
    const visuals = buildRoundVisuals(base, samples, snapshot);
    observe?.(index, base, visuals);
    if (remainingBytes === 0 || visuals.loadouts.length + visuals.flights.length === 0
      || visuals.loadouts.length > 100_000 || visuals.flights.length > 512) continue;
    const payload = createReplayVisualsArtifact(round.sha256, visuals);
    parseReplayVisualsArtifact(payload, round.sha256, base, index.players.length, 2);
    let bytes: Buffer;
    try {
      bytes = await gzipJson(payload, { ...roundLimits, compressedBytes: Math.min(remainingBytes, roundLimits.compressedBytes) });
    } catch (error) {
      if (error instanceof ArtifactError && ['COMPRESSED_LIMIT', 'DECOMPRESSED_LIMIT'].includes(error.reason)) continue;
      throw error;
    }
    await publish(replayVisualsRelative(index.binding.matchId, index.binding.fileSha256, round.id, index.binding.revision, 2), bytes);
    remainingBytes -= bytes.byteLength;
    published += 1;
  }
  return published;
}

export async function persistReplayArtifacts(options: {
  dataRoot: string;
  match: MatchData;
  snapshot: ParsedReplaySnapshot;
  roundStarts?: readonly H3RoundStartEvidence[];
  config: WorkerRuntimeConfig;
  assertOwned: () => Promise<void>;
  observe?: (index: ReplayIndexArtifact, round: ReplayRoundArtifact, visuals: ReplayRoundVisuals) => void;
}): Promise<ReplayIndexArtifact> {
  const samples = replaySamples(options.match.players, options.snapshot);
  const summaries: ReplayIndexArtifact['rounds'] = [];
  const roundLimits = replayRoundLimits(options.config);
  const revision = options.match.unifiedRecovery?.replayRevision;
  const store = new FileArtifactStore(options.dataRoot, roundLimits);
  let totalCompressedBytes = 0;
  for (const round of options.match.rounds) {
    const artifact = buildReplayRoundArtifact(options.match, options.snapshot, round, samples, options.roundStarts?.find(item => item.roundId === round.id));
    let bytes: Buffer;
    try {
      bytes = await gzipJson(artifact, roundLimits);
    } catch (error) {
      if (error instanceof ArtifactError && error.reason === 'COMPRESSED_LIMIT') {
        throw new Error('REPLAY_ROUND_TOO_LARGE', { cause: error });
      }
      if (error instanceof ArtifactError && error.reason === 'DECOMPRESSED_LIMIT') {
        throw new Error('REPLAY_ROUND_OUTPUT_TOO_LARGE', { cause: error });
      }
      throw error;
    }
    totalCompressedBytes += bytes.byteLength;
    if (totalCompressedBytes > options.config.maxReplayTotalCompressedBytes) throw new Error('REPLAY_ARTIFACT_TOO_LARGE');
    await options.assertOwned();
    await publishImmutableBytes(options.dataRoot, resolveDataPath(options.dataRoot, replayRoundRelative(options.match.matchId, options.match.fileSha256, artifact.round.id, revision)), bytes, options.assertOwned);
    summaries.push({
      ...artifact.round,
      sampleCount: artifact.frames.length,
      eventCount: artifact.events.length,
      coverage: artifact.coverage,
      sha256: sha256Bytes(bytes),
      compressedBytes: bytes.byteLength
    });
  }
  const withoutFingerprint: Omit<ReplayIndexArtifact, 'fingerprint'> = {
    schemaVersion: 'm4.7-replay-index@1',
    binding: { matchId: options.match.matchId, fileSha256: options.match.fileSha256, parserVersion: PARSER_LIBRARY_VERSION, normalizerVersion: NORMALIZER_VERSION,
      ...(revision ? { revision } : {}) },
    map: options.match.map,
    tickRate: options.snapshot.tickRate,
    sampleRateHz: options.snapshot.sampleRateHz,
    calibration: options.match.map === 'de_dust2' ? DUST2_REPLAY_CALIBRATION : null,
    players: options.match.players.map(({ id, displayName, teamId }) => ({ id, displayName, teamId })),
    teams: options.match.teams,
    rounds: summaries,
    totalFrames: summaries.reduce((sum, round) => sum + round.sampleCount, 0),
    totalCompressedBytes,
    warnings: summaries.some((round) => round.coverage === 'PARTIAL') ? ['PARTIAL_COORDINATE_COVERAGE'] : []
  };
  const index = replayIndexArtifactSchema.parse({ ...withoutFingerprint, fingerprint: replayIndexFingerprint(withoutFingerprint) });
  const bytes = await gzipJson(index, {
    compressedBytes: options.config.maxResultCompressedBytes,
    decompressedBytes: options.config.maxResultJsonBytes,
    jsonDepth: options.config.maxResultJsonDepth,
  });
  await options.assertOwned();
  await publishImmutableBytes(options.dataRoot, resolveDataPath(options.dataRoot, replayIndexRelative(options.match.matchId, options.match.fileSha256, revision)), bytes, options.assertOwned);
  try {
    await prepareReplayVisuals(index, options.snapshot, options.config, round => readIndexedReplayRound(store, index, round),
      async (relative, visualBytes) => {
        await options.assertOwned();
        await store.publishImmutable(relative, visualBytes, options.assertOwned);
      }, 0, options.observe);
  } catch (error) {
    if (revision) throw error;
    console.warn(JSON.stringify({
      level: 'warn', event: 'replay_visuals_unavailable', matchId: options.match.matchId,
      code: error instanceof ArtifactError ? error.reason : 'REPLAY_VISUALS_UNAVAILABLE',
    }));
  }
  return index;
}

export async function readIndexedReplayRound(
  store: FileArtifactStore, index: ReplayIndexArtifact, round: ReplayIndexArtifact['rounds'][number],
): Promise<ReplayRoundArtifact> {
  const { matchId, fileSha256, revision } = index.binding;
  const decoded = await store.readGzipJson(replayRoundRelative(matchId, fileSha256, round.id, revision), round.sha256);
  return parseIndexedReplayRound(decoded, index, round);
}

export { replayIndexRelative, replayRootRelative, replayRoundRelative, verifyReplayIndexFingerprint };
