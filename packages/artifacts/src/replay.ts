import {
  extendedVisualsArtifactSchema, extendedVisualsPayloadSchema,
  replayIndexArtifactSchema,
  replayRoundArtifactSchema,
  replayVisualsArtifactSchema,
  replayVisualsPayloadSchema,
  type ReplayIndexArtifact,
  type ReplayRoundArtifact,
  type ReplayRoundVisuals,
} from '@who-ruined/contracts';
import { sha256Bytes } from './canonical.js';
import { ArtifactError } from './errors.js';

export interface ReplayBinding {
  matchId: string;
  fileSha256: string;
  revision?: string | undefined;
}

export interface ReplayRoundExpectation extends ReplayBinding {
  roundId: string;
  sampleCount: number;
  eventCount: number;
}

export function replayRootRelative(matchId: string, fileSha256: string): string {
  return 'replays/' + matchId + '/' + fileSha256;
}

function replayVersionRoot(matchId: string, fileSha256: string, revision?: string): string {
  if (revision !== undefined && !/^[a-f0-9]{64}$/u.test(revision)) throw new ArtifactError('BINDING_MISMATCH');
  return replayRootRelative(matchId, fileSha256) + (revision ? '/revisions/' + revision : '');
}

export function replayIndexRelative(matchId: string, fileSha256: string, revision?: string): string {
  return replayVersionRoot(matchId, fileSha256, revision) + '/index.m4.7-replay@1.json.gz';
}

export function replayRoundRelative(matchId: string, fileSha256: string, roundId: string, revision?: string): string {
  return replayVersionRoot(matchId, fileSha256, revision) + '/rounds/' + roundId + '.m4.7-replay-round@1.json.gz';
}

export function replayVisualsRelative(matchId: string, fileSha256: string, roundId: string, revision?: string, version: 1 | 2 = 1): string {
  return replayVersionRoot(matchId, fileSha256, revision) + '/rounds/' + roundId + '.replay-visuals@' + version + '.json.gz';
}

export function createReplayVisualsArtifact(baseRoundSha256: string, visuals: ReplayRoundVisuals, version: 1 | 2 = 2) {
  const payload = version === 2
    ? extendedVisualsPayloadSchema.parse({ schemaVersion: 'replay-visuals@2', baseRoundSha256, visuals })
    : replayVisualsPayloadSchema.parse({ schemaVersion: 'replay-visuals@1', baseRoundSha256, visuals });
  return { ...payload, fingerprint: sha256Bytes(JSON.stringify(payload)) };
}

export function parseReplayVisualsArtifact(value: unknown, baseRoundSha256: string, round: ReplayRoundArtifact, playerCount: number, version: 1 | 2 = 1): ReplayRoundVisuals {
  const parsed = (version === 2 ? extendedVisualsArtifactSchema : replayVisualsArtifactSchema).safeParse(value);
  if (!parsed.success) throw new ArtifactError('SCHEMA_MISMATCH');
  const { fingerprint, ...payload } = parsed.data;
  if (payload.baseRoundSha256 !== baseRoundSha256) throw new ArtifactError('BINDING_MISMATCH');
  const visuals: ReplayRoundVisuals = payload.visuals;
  const samples = new Map(round.frames.map(frame => [frame.tick, new Set(frame.states.map(state => state[0]))]));
  const loadouts = new Set<string>();
  const withinRound = (tick: number) => tick >= round.round.startTick && tick <= round.round.endTick;
  if (sha256Bytes(JSON.stringify(payload)) !== fingerprint
    || visuals.loadouts.some(([tick, index]) => {
      const key = tick + ':' + index;
      if (index >= playerCount || !samples.get(tick)?.has(index) || loadouts.has(key)) return true;
      loadouts.add(key);
      return false;
    })
    || visuals.flights.some(({ points }) => points.some(([tick], i) => !withinRound(tick) || (i > 0 && tick <= points[i - 1]![0])))
    || visuals.continuingEffects?.some(({ start, observedEndTick, activeThroughTick }) =>
      !withinRound(start[0]) || (observedEndTick !== null && observedEndTick <= round.round.endTick)
      || (activeThroughTick !== undefined && (observedEndTick !== null || !withinRound(activeThroughTick) || activeThroughTick < start[0])))
    || visuals.effects.some(({ start, endTick }) => !withinRound(start[0]) || !withinRound(endTick) || start[0] >= endTick)) {
    throw new ArtifactError('INTEGRITY_MISMATCH');
  }
  return visuals;
}

export function replayIndexFingerprint(index: Omit<ReplayIndexArtifact, 'fingerprint'>): string {
  return sha256Bytes(JSON.stringify(index));
}

export function verifyReplayIndexFingerprint(index: ReplayIndexArtifact): boolean {
  const value = { ...index } as Partial<ReplayIndexArtifact>;
  delete value.fingerprint;
  return index.fingerprint === replayIndexFingerprint(value as Omit<ReplayIndexArtifact, 'fingerprint'>);
}

function assertReplayBinding(value: { binding: ReplayBinding }, expected: ReplayBinding): void {
  if (
    value.binding.matchId !== expected.matchId
    || value.binding.fileSha256 !== expected.fileSha256
    || value.binding.revision !== expected.revision
  ) {
    throw new ArtifactError('BINDING_MISMATCH');
  }
}

export function parseReplayIndex(value: unknown, expected: ReplayBinding): ReplayIndexArtifact {
  const parsed = replayIndexArtifactSchema.safeParse(value);
  if (!parsed.success) throw new ArtifactError('SCHEMA_MISMATCH');
  assertReplayBinding(parsed.data, expected);
  const { rounds, totalFrames, totalCompressedBytes } = parsed.data;
  if (!verifyReplayIndexFingerprint(parsed.data) || new Set(rounds.map(round => round.id)).size !== rounds.length
    || rounds.some(round => round.startTick > round.endTick
      || (round.freezeEndTick !== null && (round.freezeEndTick < round.startTick || round.freezeEndTick > round.endTick)))
    || rounds.reduce((count, round) => count + round.sampleCount, 0) !== totalFrames
    || rounds.reduce((bytes, round) => bytes + round.compressedBytes, 0) !== totalCompressedBytes) {
    throw new ArtifactError('INTEGRITY_MISMATCH');
  }
  return parsed.data;
}

export function parseReplayRound(value: unknown, expected: ReplayRoundExpectation): ReplayRoundArtifact {
  const parsed = replayRoundArtifactSchema.safeParse(value);
  if (!parsed.success) throw new ArtifactError('SCHEMA_MISMATCH');
  assertReplayBinding(parsed.data, expected);
  if (
    parsed.data.round.id !== expected.roundId
    || parsed.data.frames.length !== expected.sampleCount
    || parsed.data.events.length !== expected.eventCount
  ) {
    throw new ArtifactError('INTEGRITY_MISMATCH');
  }
  return parsed.data;
}

export function parseIndexedReplayRound(value: unknown, index: ReplayIndexArtifact, summary: ReplayIndexArtifact['rounds'][number]): ReplayRoundArtifact {
  const { matchId, fileSha256, revision, parserVersion, normalizerVersion } = index.binding;
  const replay = parseReplayRound(value, { matchId, fileSha256, revision, roundId: summary.id,
    sampleCount: summary.sampleCount, eventCount: summary.eventCount });
  const { round } = replay;
  if (replay.binding.parserVersion !== parserVersion || replay.binding.normalizerVersion !== normalizerVersion
    || round.ordinal !== summary.ordinal || round.startTick !== summary.startTick || round.freezeEndTick !== summary.freezeEndTick
    || round.endTick !== summary.endTick || replay.coverage !== summary.coverage
    || replay.tickRate !== index.tickRate || replay.sampleRateHz !== index.sampleRateHz
    || replay.frames.some(({ tick, states }, i) => tick < round.startTick || tick > round.endTick
      || (i > 0 && tick <= replay.frames[i - 1]!.tick)
      || states.some(([player]) => player >= index.players.length)
      || new Set(states.map(([player]) => player)).size !== states.length)) {
    throw new ArtifactError('INTEGRITY_MISMATCH');
  }
  return replay;
}
