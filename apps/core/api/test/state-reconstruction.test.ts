import { stateReconstructionReportSchema, type MatchData } from '@who-ruined/contracts';
import type { Request } from 'express';
import { expect, it, vi } from 'vitest';
import { ReportQueries } from '../src/application/use-cases/report-queries.js';
import { ReportsController } from '../src/modules/reports/reports.controller.js';

it('serves stored estimates separately and returns null for older matches without reading the demo', async () => {
  const legacy: MatchData = {
    schemaVersion: '1', matchId: 'm', fileSha256: 'a'.repeat(64), map: null, tickRate: 64,
    players: [], teams: [], rounds: [], events: [], quality: 'PARTIAL', qualityIssues: [],
    provenance: { parser: 'synthetic', parserVersion: '0', normalizedAt: '2026-01-01T00:00:00.000Z' },
  };
  const match = vi.fn<(id: string) => Promise<MatchData>>().mockResolvedValue(legacy);
  const recoveryQuery = new ReportQueries(...[
    {}, {}, {}, { match },
  ] as unknown as ConstructorParameters<typeof ReportQueries>);
  const controller = new ReportsController(...[
    recoveryQuery, {}, {},
  ] as unknown as ConstructorParameters<typeof ReportsController>);
  const request = { query: {} } as unknown as Request;
  expect(stateReconstructionReportSchema.parse(await controller.reconstruction('m', request))).toEqual({
    schemaVersion: 'state-reconstruction-report@1', matchId: 'm', stateReconstruction: null,
  });
  const playerId = '76561198000001001';
  const serverReconciliation = {
    version: 'server-reconciliation@1', rounds: [], totals: [], deaths: [], scenarios: [],
  } as const satisfies MatchData['serverReconciliation'];
  match.mockResolvedValueOnce({ ...legacy, serverReconciliation, stateReconstruction: {
    version: 'state-reconstruction@1', coverage: 'PARTIAL', coarseTicks: 2, fineTicks: 0, suspiciousIntervals: 1, exactTransitions: 0,
    transitions: [{
      id: 's:one', field: 'SCOPED', playerId, pawnId: 31, before: true, after: false,
      source: 'DEMOPARSER_ENTITY_SNAPSHOTS', afterTick: 96, throughTick: 128, certainty: 'BOUNDED_INTERVAL',
    }],
    actions: [], estimates: [{ transitionId: 's:one', status: 'ESTIMATED', method: 'INTERVAL_MIDPOINT', estimatedTick: 112 }],
  } });
  const latest = stateReconstructionReportSchema.parse(await controller.reconstruction('m', request));
  expect(latest.stateReconstruction?.estimates).toHaveLength(1);
  expect(latest.stateReconstruction?.actions).toEqual([]);
  expect(latest.serverReconciliation).toEqual(serverReconciliation);
  expect(match).toHaveBeenCalledTimes(2);
  expect(() => controller.reconstruction('m', { query: { include: 'ratings' } } as unknown as Request)).toThrow();
  await expect(controller.reconstruction('wrong-id', request)).rejects.toMatchObject({ code: 'REPORT_CORRUPT' });
});
