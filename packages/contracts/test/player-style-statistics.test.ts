import { expect, it } from 'vitest';
import { matchStatisticsSchema, playerStyleRegistryVersion, type PlayerStyleReport } from '../src/index.js';

const report = (scope: PlayerStyleReport['scope']): PlayerStyleReport => ({
  schemaVersion: 'player-style-measurements@1', registryVersion: playerStyleRegistryVersion, matchId: 'stat-contract', scope,
  sourceBinding: { canonicalVersion: 'match-result@2', analyticsVersion: 'm2-1', fileSha256: 'a'.repeat(64), publishedRevision: null },
  players: [],
});

it('persists three named scopes and rejects missing or misplaced measurement reports', () => {
  const statistics = {
    schemaVersion: 'match-statistics@1',
    style: { MATCH: report('MATCH'), T: report('T'), CT: report('CT') },
    profilePlayers: [],
  };
  expect(matchStatisticsSchema.parse(statistics)).toEqual(statistics);
  expect(matchStatisticsSchema.safeParse({ ...statistics, style: { MATCH: report('MATCH'), T: report('T') } }).success).toBe(false);
  expect(matchStatisticsSchema.safeParse({ ...statistics, style: { ...statistics.style, CT: report('T') } }).success).toBe(false);
});
