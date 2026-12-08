import {
  isDeathState, type H3RoundStartEvidence, replayIndexArtifactSchema, replayRoundArtifactSchema,
  type MatchData, type ReplayIndexArtifact, type ReplayMapCalibration, type ReplayRoundArtifact, type ReplayRoundVisuals
} from '@who-ruined/contracts';
import {
  ArtifactError,
  FileArtifactStore,
  createReplayVisualsArtifact,
  gzipJson,
  parseReplayRound,
  parseReplayVisualsArtifact,
  replayIndexFingerprint,
  replayIndexRelative,
  replayRootRelative,
  replayRoundRelative,
  replayVisualsRelative,
  sha256Bytes,
  verifyReplayIndexFingerprint,
} from '@who-ruined/artifacts';
import { classifyGrenadeWindows } from '@who-ruined/match-domain';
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

function roundEvents(match: MatchData, round: MatchData['rounds'][number]): ReplayRoundArtifact['events'] {
  return match.events.flatMap((event) => {
    if (event.roundId !== round.id || event.tick < round.startTick || event.tick > round.endTick) return [];
    const recordedPostRoundDeath = event.kind === 'PLAYER_DEATH_NONLIVE' && event.context?.phase === 'POST_ROUND';
    const kind = isDeathState(event.kind) || recordedPostRoundDeath ? 'KILL'
      : event.kind === 'BOMB_PLANTED' ? 'BOMB_PLANTED'
        : event.kind === 'BOMB_DEFUSED' ? 'BOMB_DEFUSED' : null;
    return kind ? [{ id: event.id, kind, tick: event.tick, actorId: event.actorId, targetId: event.targetId,
      assisterId: event.assisterId, ...(kind === 'KILL' && event.combatContext ? { combatContext: event.combatContext } : {}) }] : [];
  });
}

interface ReplayBuildContext {
  playerIndex: Map<string, number>;
  rowsByTick: Map<number, UnknownRow[]>;
}

function replayBuildContext(players: ReplayIndexArtifact['players'], snapshot: ParsedReplaySnapshot): ReplayBuildContext {
  const playerIndex = new Map(players.map((player, index) => [player.id, index]));
  const rowsByTick = new Map<number, UnknownRow[]>();
  for (const row of snapshot.rows) {
    const tick = asInteger(row, ['tick']);
    if (tick === null) continue;
    const rows = rowsByTick.get(tick) ?? [];
    rows.push(row);
    rowsByTick.set(tick, rows);
  }
  return { playerIndex, rowsByTick };
}

function buildReplayRoundArtifact(
  match: MatchData,
  snapshot: ParsedReplaySnapshot,
  round: MatchData['rounds'][number],
  context: ReplayBuildContext,
  attendance?: H3RoundStartEvidence,
): ReplayRoundArtifact {
  if (match.tickRate === null || match.tickRate !== snapshot.tickRate) throw new Error('REPLAY_TICK_RATE_MISMATCH');
  const warnings = new Set<string>();
  const ticks = sampleTicks(round, snapshot.tickRate, snapshot.sampleRateHz);
  const absent = new Set(attendance?.boundaryComplete ? attendance.players
    .filter(player => player.classification === 'ABSENT_FULL_ROUND_VERIFIED').map(player => player.playerId) : []);
  const expected = match.players.flatMap((player, index) => absent.has(player.id) ? [] : [index]);
  const frames = ticks.map((tick) => {
    const seen = new Set<number>();
    const states: ReplayRoundArtifact['frames'][number]['states'] = [];
    for (const row of context.rowsByTick.get(tick) ?? []) {
      const id = asText(row, ['wrc_player_id', 'steamid', 'steam_id']);
      const index = id ? context.playerIndex.get(id) : undefined;
      const alive = bool(row, 'is_alive');
      if (index === undefined || seen.has(index) || alive === null) continue;
      seen.add(index);
      const x = finite(row, 'X'); const y = finite(row, 'Y'); const z = finite(row, 'Z');
      if (x === null || y === null || z === null) warnings.add('MISSING_COORDINATES');
      states.push([index, x, y, z, finite(row, 'yaw'), finite(row, 'pitch'), alive]);
    }
    states.sort((a, b) => a[0] - b[0]);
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
    events: roundEvents(match, round),
    warnings: [...warnings]
  });
}

export function buildReplayRoundArtifacts(match: MatchData, snapshot: ParsedReplaySnapshot): ReplayRoundArtifact[] {
  const context = replayBuildContext(match.players, snapshot);
  return match.rounds.map((round) => buildReplayRoundArtifact(match, snapshot, round, context));
}

function gearName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function buildRoundVisuals(
  base: ReplayRoundArtifact,
  context: ReplayBuildContext,
  snapshot: ParsedReplaySnapshot,
  estimated: readonly ReplayRoundVisuals['effects'][number][],
): ReplayRoundVisuals {
  const loadouts: ReplayRoundVisuals['loadouts'] = [];
  const round = base.round;
  for (const { tick, states } of base.frames) {
    const aliveIndexes = new Set(states.filter(state => state[6]).map(state => state[0]));
    const seen = new Set<number>();
    for (const row of context.rowsByTick.get(tick) ?? []) {
      const id = asText(row, ['wrc_player_id', 'steamid', 'steam_id']);
      const index = id ? context.playerIndex.get(id) : undefined;
      const alive = bool(row, 'is_alive');
      if (index === undefined || seen.has(index) || alive === null) continue;
      seen.add(index);
      if (!alive || !aliveIndexes.has(index)) continue;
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
  const continuingEffects: NonNullable<ReplayRoundVisuals['continuingEffects']> = [];
  const effects = (snapshot.grenades?.effects ?? []).flatMap(effect => {
    if (!fits(effect.start[0])) return [];
    if (effect.endTick > round.endTick) {
      continuingEffects.push({ kind: effect.kind, start: effect.start, observedEndTick: effect.endTick });
      return [];
    }
    return [effect];
  }).filter(effect => effect.start[0] < effect.endTick);
  for (const effect of estimated) {
    if (!fits(effect.start[0])) continue;
    if (effect.endTick > round.endTick) {
      if (!continuingEffects.some(other => other.kind === effect.kind && other.start.every((value, i) => value === effect.start[i]))) {
        continuingEffects.push({ kind: effect.kind, start: effect.start, observedEndTick: effect.endTick });
      }
      continue;
    }
    if (!effects.some(other => other.kind === effect.kind && other.start.every((value, i) => value === effect.start[i]))) effects.push(effect);
  }
  return { loadouts, flights, effects, ...(continuingEffects.length ? { continuingEffects } : {}) };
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
  estimations?: MatchData,
  observe?: (index: ReplayIndexArtifact, round: ReplayRoundArtifact, visuals: ReplayRoundVisuals) => void,
): Promise<number> {
  if (index.tickRate !== snapshot.tickRate || index.sampleRateHz !== snapshot.sampleRateHz) throw new Error('REPLAY_SAMPLING_MISMATCH');
  const context = replayBuildContext(index.players, snapshot);
  const roundLimits = replayRoundLimits(config);
  let remainingBytes = Math.max(0, config.maxReplayTotalCompressedBytes - index.totalCompressedBytes - existingBytes);
  let published = 0;
  const estimatedByRound = new Map<string, ReplayRoundVisuals['effects']>();
  const byId = new Map(estimations?.events.map(event => [event.id, event]));
  for (const event of estimations?.events ?? []) {
    const estimate = event.grenadeLifetimeEstimate;
    const reset = event.linkedRecovery?.method === 'SMOKE_END_AT_ROUND_RESET'
      || event.linkedRecovery?.method === 'SMOKE_END_FROM_RESET_PATTERN' ? event.linkedRecovery : undefined;
    const rules = event.linkedRecovery?.method === 'GRENADE_END_FROM_RULES' ? event.linkedRecovery : undefined;
    const counterpartId = estimate?.counterpartEventId ?? reset?.detonationEventId ?? rules?.startEventId;
    if (!counterpartId) continue;
    const counterpart = byId.get(counterpartId);
    if (!counterpart) continue;
    const start = estimate?.boundary === 'START' ? event : counterpart;
    const end = estimate?.boundary === 'START' ? counterpart : event;
    const { x, y, z } = start.attrs;
    if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') continue;
    const kind = start.kind === 'SMOKE_DETONATE' ? 'SMOKE' : start.kind === 'INFERNO_START' ? 'FIRE' : 'DECOY';
    const rows = estimatedByRound.get(event.roundId) ?? [];
    rows.push({ kind, start: [start.tick, x, y, z], endTick: end.tick });
    estimatedByRound.set(event.roundId, rows);
  }
  const terminal = estimations ? classifyGrenadeWindows(estimations).terminalGrenades : undefined;
  for (const round of index.rounds) {
    if (remainingBytes === 0 && !observe) break;
    const base = await readRound(round);
    if (!base) continue;
    if (base.tickRate !== index.tickRate || base.sampleRateHz !== index.sampleRateHz
      || base.round.startTick !== round.startTick || base.round.freezeEndTick !== round.freezeEndTick || base.round.endTick !== round.endTick) {
      throw new Error('REPLAY_ROUND_INDEX_MISMATCH');
    }
    const visuals = buildRoundVisuals(base, context, snapshot, estimatedByRound.get(round.id) ?? []);
    for (const id of terminal?.get(round.id) ?? []) {
      const start = byId.get(id);
      if (!start || start.tick < (round.freezeEndTick ?? round.startTick) || start.tick > round.endTick) continue;
      const { x, y, z } = start.attrs;
      if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') continue;
      const kind = start.kind === 'SMOKE_DETONATE' ? 'SMOKE' : start.kind === 'INFERNO_START' ? 'FIRE' : start.kind === 'DECOY_START' ? 'DECOY' : null;
      if (!kind || [...visuals.effects, ...visuals.continuingEffects ?? []].some(effect => effect.kind === kind
        && effect.start[0] === start.tick && effect.start[1] === x && effect.start[2] === y && effect.start[3] === z)) continue;
      (visuals.continuingEffects ??= []).push({ kind, start: [start.tick, x, y, z], observedEndTick: null });
    }
    observe?.(index, base, visuals);
    if (remainingBytes === 0) continue;
    if (!visuals.continuingEffects?.length && visuals.loadouts.length + visuals.flights.length + visuals.effects.length === 0) continue;
    if (visuals.loadouts.length > 100_000 || visuals.flights.length > 512 || visuals.effects.length + (visuals.continuingEffects?.length ?? 0) > 512) continue;
    const legacy = { loadouts: visuals.loadouts, flights: visuals.flights, effects: [
      ...visuals.effects,
      ...(visuals.continuingEffects ?? []).flatMap(({ kind, start, observedEndTick }) =>
        observedEndTick !== null && start[0] < round.endTick ? [{ kind, start, endTick: round.endTick }] : []),
    ] };
    let wroteRound = false;
    for (const supplement of visuals.continuingEffects?.length ? [visuals, legacy] : [legacy]) {
      if (remainingBytes <= 0) break;
      const version = 'continuingEffects' in supplement ? 2 : 1;
      const payload = createReplayVisualsArtifact(round.sha256, supplement);
      parseReplayVisualsArtifact(payload, round.sha256, base, index.players.length, version);
      let bytes: Buffer;
      try {
        bytes = await gzipJson(payload, { ...roundLimits, compressedBytes: Math.min(remainingBytes, roundLimits.compressedBytes) });
      } catch (error) {
        if (error instanceof ArtifactError && ['COMPRESSED_LIMIT', 'DECOMPRESSED_LIMIT'].includes(error.reason)) continue;
        throw error;
      }
      await publish(replayVisualsRelative(index.binding.matchId, index.binding.fileSha256, round.id, index.binding.revision, version), bytes);
      remainingBytes -= bytes.byteLength;
      wroteRound = true;
    }
    if (wroteRound) published += 1;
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
  const context = replayBuildContext(options.match.players, options.snapshot);
  const summaries: ReplayIndexArtifact['rounds'] = [];
  const roundLimits = replayRoundLimits(options.config);
  const revision = options.match.unifiedRecovery?.replayRevision;
  const store = new FileArtifactStore(options.dataRoot, roundLimits);
  let totalCompressedBytes = 0;
  for (const round of options.match.rounds) {
    const artifact = buildReplayRoundArtifact(options.match, options.snapshot, round, context, options.roundStarts?.find(item => item.roundId === round.id));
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
      }, 0, options.match, options.observe);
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
  return parseReplayRound(decoded, { matchId, fileSha256, revision, roundId: round.id, sampleCount: round.sampleCount, eventCount: round.eventCount });
}

export { replayIndexRelative, replayRootRelative, replayRoundRelative, verifyReplayIndexFingerprint };
