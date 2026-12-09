import { Inject, Injectable } from '@nestjs/common';
import {
  replayMetadataSchema,
  type MatchData,
  type ReplayIndexArtifact,
  type ReplayMetadata,
  type ReplayRadarCalibration,
  type ReplayRoundArtifact,
  type ReplayRoundWithVisuals,
} from '@who-ruined/contracts';
import { projectReplayEvents, projectReplayVisuals } from '@who-ruined/match-domain';
import { ApplicationError } from '../application-error.js';
import { ReplayReaderPort } from '../ports.js';
import { StoredMatchAccess } from '../stored-match-access.js';
import { resolveReplayRadar, privateRadarCatalog } from '../replay-maps.js';

@Injectable()
export class ReplayQueries {
  constructor(
    @Inject(StoredMatchAccess) private readonly storedMatches: StoredMatchAccess,
    @Inject(ReplayReaderPort) private readonly replay: ReplayReaderPort,
    @Inject(privateRadarCatalog) private readonly privateRadars: Readonly<Record<string, ReplayRadarCalibration>> = {},
  ) {}

  async metadata(id: string, version: 1 | 2 = 1): Promise<ReplayMetadata> {
    const match = await this.storedMatches.match(id);
    const index = await this.replay.readIndex(match.matchId, match.fileSha256, match.unifiedRecovery?.replayRevision);
    if (!index) {
      return replayMetadataSchema.parse({
        schemaVersion: version === 2 ? 'm4.7-replay-metadata@2' : 'm4.7-replay-metadata@1',
        matchId: match.matchId,
        availability: 'REPLAY_UNAVAILABLE',
        reason: 'REPLAY_UNAVAILABLE',
        map: match.map,
        tickRate: match.tickRate,
        sampleRateHz: null,
        calibration: null,
        players: match.players.map(({ id: playerId, displayName, teamId }) => ({ id: playerId, displayName, teamId })),
        teams: match.teams,
        rounds: match.rounds.map(({ id: roundId, ordinal, startTick, freezeEndTick, endTick }) => ({
          id: roundId,
          ordinal,
          startTick,
          freezeEndTick,
          endTick,
          sampleCount: 0,
          eventCount: 0,
          coverage: null,
        })),
        totalFrames: 0,
        totalCompressedBytes: 0,
        warnings: ['REPLAY_UNAVAILABLE'],
      });
    }
    this.assertIndexMatches(index, match);
    const calibration = version === 2 ? resolveReplayRadar(index.map, index.calibration, this.privateRadars) : index.calibration;
    const supported = version === 2 ? calibration !== null : index.map === 'de_dust2' && calibration !== null;
    return replayMetadataSchema.parse({
      schemaVersion: version === 2 ? 'm4.7-replay-metadata@2' : 'm4.7-replay-metadata@1',
      matchId: match.matchId,
      ...(version === 2 ? { replayRevision: index.binding.revision ?? null } : {}),
      availability: supported ? 'AVAILABLE' : 'UNSUPPORTED_MAP',
      reason: supported ? null : 'UNSUPPORTED_MAP',
      map: index.map,
      tickRate: index.tickRate,
      sampleRateHz: index.sampleRateHz,
      calibration,
      players: index.players,
      teams: version === 2 ? match.teams : index.teams,
      rounds: index.rounds.map((round) => ({
        id: round.id,
        ordinal: round.ordinal,
        startTick: round.startTick,
        freezeEndTick: round.freezeEndTick,
        endTick: round.endTick,
        sampleCount: round.sampleCount,
        eventCount: round.eventCount,
        coverage: round.coverage,
      })),
      totalFrames: index.totalFrames,
      totalCompressedBytes: index.totalCompressedBytes,
      warnings: index.warnings,
    });
  }

  async round(id: string, roundId: string): Promise<ReplayRoundArtifact>;
  async round(id: string, roundId: string, version: 1 | 2): Promise<ReplayRoundArtifact | ReplayRoundWithVisuals>;
  async round(id: string, roundId: string, version: 1 | 2 = 1): Promise<ReplayRoundArtifact | ReplayRoundWithVisuals> {
    const match = await this.storedMatches.match(id);
    const index = await this.replay.readIndex(match.matchId, match.fileSha256, match.unifiedRecovery?.replayRevision);
    if (!index) throw new ApplicationError('REPLAY_UNAVAILABLE', 'Для этого матча координаты 2D-реконструкции не сохранены.', 409);
    this.assertIndexMatches(index, match);
    const replay = await this.replay.readRound(index, roundId);
    if (version === 1) return replay;
    const stored = await this.replay.readRoundVisuals(index, replay);
    return { schemaVersion: 'm4.7-replay-round@2',
      replay: { ...replay, events: projectReplayEvents(match, replay.round) },
      visuals: projectReplayVisuals(match, replay.round, stored) };
  }

  private assertIndexMatches(index: ReplayIndexArtifact, match: MatchData): void {
    const players = new Map(match.players.map(player => [player.id, player.teamId]));
    const rounds = new Map(match.rounds.map(round => [round.id, round]));
    if (index.map !== match.map || index.tickRate !== match.tickRate
      || index.players.length !== players.size || new Set(index.players.map(player => player.id)).size !== players.size
      || index.players.some(player => players.get(player.id) !== player.teamId)
      || index.rounds.some(summary => {
        const round = rounds.get(summary.id);
        return !round || summary.ordinal !== round.ordinal || summary.startTick !== round.startTick
          || summary.freezeEndTick !== round.freezeEndTick || summary.endTick !== round.endTick;
      })) {
      throw new ApplicationError('REPLAY_CORRUPT', 'Replay index does not match the stored match.', 409);
    }
  }
}
