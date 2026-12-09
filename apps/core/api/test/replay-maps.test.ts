import { describe, expect, it, vi } from 'vitest';
import { replayRoundWithVisualsSchema, type MatchData, type MatchEvent, type ReplayIndexArtifact, type ReplayRoundArtifact } from '@who-ruined/contracts';
import { syntheticValidMatch } from '@who-ruined/testkit';
import type { Request } from 'express';
import { replayMapCatalog } from '../src/application/replay-map-catalog.generated.js';
import { resolveReplayRadar } from '../src/application/replay-maps.js';
import { ReplayQueries } from '../src/application/use-cases/replay-queries.js';
import type { StoredMatchAccess } from '../src/application/stored-match-access.js';
import { ReplayController } from '../src/modules/replay/replay.controller.js';

describe('radar catalogue and synthetic stored replay compatibility', () => {
  it('validates every activated map and rejects unknown maps and conflicting historical transforms', () => {
    for (const map of Object.keys(replayMapCatalog)) expect(resolveReplayRadar(map, null)?.map).toBe(map);
    expect(resolveReplayRadar('workshop/123/de_mirage', null)).toBeNull();
    expect(resolveReplayRadar('__proto__', null)).toBeNull();
    const dust = replayMapCatalog.de_dust2!;
    expect(resolveReplayRadar('de_dust2', { ...dust, map: 'de_dust2', scale: dust.scale + 1 })).toBeNull();
  });

  it('projects both teams onto the authored 2048 grid on Debris and Eldorado', () => {
    for (const [map, x, y, expectedU, expectedV] of [
      ['de_debris', -321.415, -216.782, .6764, .7875],
      ['de_debris', -1770.316, 2188.395, .3126, .1835],
      ['de_eldorado', -2850, 766, .1652, .4267],
      ['de_eldorado', 196, 166, .8852, .5686],
    ] as const) {
      const radar = resolveReplayRadar(map, null)!;
      expect((x - radar.posX) / radar.scale / radar.imageWidth).toBeCloseTo(expectedU, 3);
      expect((radar.posY - y) / radar.scale / radar.imageHeight).toBeCloseTo(expectedV, 3);
    }
    expect(resolveReplayRadar('de_dust2', null)?.imageWidth).toBe(1024);
  });

  it('serves new radar metadata from an unchanged old index, preserves v1 and keeps unavailable data unavailable', async () => {
    const match: MatchData = { schemaVersion: '1', matchId: 'synthetic', fileSha256: 'a'.repeat(64), map: 'de_inferno', tickRate: 64, players: [], teams: [], rounds: [], events: [], quality: 'VALID', qualityIssues: [], provenance: { parser: 'synthetic', parserVersion: '0', normalizedAt: '2026-11-04T00:00:00.000Z' } };
    const index: ReplayIndexArtifact = { schemaVersion: 'm4.7-replay-index@1', binding: { matchId: match.matchId, fileSha256: match.fileSha256, parserVersion: 'synthetic', normalizerVersion: '0' }, fingerprint: 'b'.repeat(64), map: match.map, tickRate: 64, sampleRateHz: 4, calibration: null, players: [], teams: [], rounds: [], totalFrames: 0, totalCompressedBytes: 0, warnings: [] };
    // Only match() is used by this application use case; no database or demo is opened.
    const stored = { match: vi.fn().mockResolvedValue(match) } as unknown as StoredMatchAccess;
    const readIndex = vi.fn().mockResolvedValue(index), readRound = vi.fn();
    const queries = new ReplayQueries(stored, { readIndex, readRound, readRoundVisuals: vi.fn() });
    const before = JSON.stringify(index);
    expect(await queries.metadata(match.matchId)).toMatchObject({ schemaVersion: 'm4.7-replay-metadata@1', availability: 'UNSUPPORTED_MAP', calibration: null });
    expect(await queries.metadata(match.matchId, 2)).toMatchObject({ schemaVersion: 'm4.7-replay-metadata@2', availability: 'AVAILABLE', calibration: { map: 'de_inferno' } });
    expect(JSON.stringify(index)).toBe(before);
    readIndex.mockResolvedValueOnce(null);
    expect(await queries.metadata(match.matchId, 2)).toMatchObject({ availability: 'REPLAY_UNAVAILABLE', calibration: null });
    readIndex.mockResolvedValueOnce({ ...index, map: 'de_mirage' });
    await expect(queries.metadata(match.matchId, 2)).rejects.toMatchObject({ code: 'REPLAY_CORRUPT' });
    expect(readRound).not.toHaveBeenCalled();
    const controller = new ReplayController(queries);
    expect(() => controller.replay('synthetic', { query: { version: '3' } } as unknown as Request)).toThrow();
    expect(() => controller.replay('synthetic', { query: { version: ['2', '1'] } } as unknown as Request)).toThrow();
  });

  it('serves canonical fire without a historical supplement and preserves the exact v1 response', async () => {
    const match = syntheticValidMatch();
    const round = match.rounds[0]!;
    const start: MatchEvent = { id: 'legacy-fire', kind: 'INFERNO_START', roundId: round.id, tick: round.startTick + 200,
      actorId: null, targetId: null, assisterId: null, attrs: { entityId: 99, x: -40, y: 1, z: 2 },
      source: { eventName: 'inferno_startburn', rowIndex: 1 } };
    match.events = [start, { ...start, kind: 'INFERNO_EXPIRE', id: 'extinguished', tick: start.tick + 80,
      source: { eventName: 'inferno_extinguish', rowIndex: 2 } }];
    const binding = { matchId: match.matchId, fileSha256: match.fileSha256, parserVersion: 'fixture', normalizerVersion: 'fixture' };
    const storedRound: ReplayRoundArtifact = { schemaVersion: 'm4.7-replay-round@1', binding, round, tickRate: 64, sampleRateHz: 4,
      frames: [], events: [], warnings: [], coverage: 'PARTIAL' };
    const index: ReplayIndexArtifact = { schemaVersion: 'm4.7-replay-index@1', binding, fingerprint: 'b'.repeat(64), map: match.map,
      tickRate: 64, sampleRateHz: 4, calibration: null, players: match.players, teams: match.teams,
      rounds: [{ ...round, sampleCount: 0, eventCount: 0, coverage: 'PARTIAL', sha256: 'c'.repeat(64), compressedBytes: 120 }],
      totalFrames: 0, totalCompressedBytes: 120, warnings: [] };
    const stored = { match: vi.fn().mockResolvedValue(match) } as unknown as StoredMatchAccess;
    const readRoundVisuals = vi.fn().mockResolvedValue(null);
    const queries = new ReplayQueries(stored, { readIndex: vi.fn().mockResolvedValue(index),
      readRound: vi.fn().mockResolvedValue(storedRound), readRoundVisuals });
    await expect(queries.round(match.matchId, round.id)).resolves.toBe(storedRound);
    expect(readRoundVisuals).not.toHaveBeenCalled();
    const result = await queries.round(match.matchId, round.id, 2);
    expect(replayRoundWithVisualsSchema.parse(result).visuals?.effects).toEqual([
      { kind: 'FIRE', start: [start.tick, -40, 1, 2], endTick: start.tick + 80 },
    ]);
  });
});
