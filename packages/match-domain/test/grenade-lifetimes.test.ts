import { assertMatchRelations, type MatchData, type MatchEvent } from '@who-ruined/contracts';
import { syntheticValidMatch } from '@who-ruined/testkit';
import { expect, it } from 'vitest';
import { bindStationarySmokeOrigins, estimateGrenadeBoundaries, estimateSmokeRoundResets, inferGrenadeEndings, recoverSmokeRoundResets } from '../src/grenade-lifetimes.js';
import { recoverLinkedMatchEvents } from '../src/linked-match-recovery.js';
import { reviewMatchCoverage } from '../src/match-coverage.js';

it('fills either missing smoke boundary using recorded pairs, without replacing conflicting evidence', () => {
  const match = syntheticValidMatch();
  const actor = match.players[0]!;
  const row = (edge: 'start' | 'end', entityId: number, tick: number, x = entityId): MatchEvent => ({
    id: `${edge}-${entityId}-${tick}`, kind: edge === 'start' ? 'SMOKE_DETONATE' : 'SMOKE_EXPIRE',
    roundId: 'round_1', tick, actorId: actor.id, targetId: null, assisterId: null,
    attrs: { entityId, x, y: 1, z: 1 },
    context: { phase: 'LIVE', actorTeamId: actor.teamId, actorSide: 'T', targetTeamId: null, targetSide: null,
      aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null, actorEquipmentValue: null, actorMoney: null },
    source: { eventName: edge, rowIndex: tick },
  });
  const source = [
    row('start', 1, 1200), row('end', 1, 1300), row('start', 2, 1250), row('end', 2, 1350),
    row('start', 3, 1400), row('end', 3, 1500),
    row('start', 4, 1500), row('end', 5, 1720),
    row('start', 6, 1770), row('end', 6, 1810, 20),
    row('start', 7, 1880), row('end', 8, 1180),
  ];
  const recovered = estimateGrenadeBoundaries(source, match.rounds);
  expect(recovered).toMatchObject([
    { kind: 'SMOKE_EXPIRE', tick: 1600, attrs: { entityId: 4 }, grenadeLifetimeEstimate: { boundary: 'END' } },
    { kind: 'SMOKE_EXPIRE', tick: 1980, attrs: { entityId: 7 }, context: { phase: 'POST_ROUND' }, grenadeLifetimeEstimate: { boundary: 'END' } },
    { kind: 'SMOKE_DETONATE', tick: 1620, attrs: { entityId: 5 }, grenadeLifetimeEstimate: { boundary: 'START' } },
  ]);
  expect(() => assertMatchRelations({ ...match, events: [...source, ...recovered] })).not.toThrow();
  recovered[0]!.grenadeLifetimeEstimate!.anchors[0]!.endEventId = recovered[0]!.id;
  expect(() => assertMatchRelations({ ...match, events: [...source, ...recovered] })).toThrow('MATCH_RELATIONSHIP_INVALID');
});

it('uses the recorded origin of the same stationary smoke while preserving conflicting coordinates', () => {
  const match = syntheticValidMatch();
  const [round] = match.rounds;
  const actor = match.players[0]!;
  const start: MatchEvent = {
    id: 'a', tick: round!.startTick + 100, roundId: round!.id, kind: 'SMOKE_DETONATE',
    actorId: actor.id, targetId: null, assisterId: null, attrs: { entityId: 7, x: 1, y: 2, z: 3 },
    source: { eventName: 'smokegrenade_detonate', rowIndex: 1 },
  };
  const end: MatchEvent = {
    ...start, id: 'b', tick: start.tick + 100, kind: 'SMOKE_EXPIRE',
    actorId: null, attrs: { entityId: 7, x: 1, y: null, z: null },
    source: { eventName: 'smokegrenade_expired', rowIndex: 2 },
  };
  const events = bindStationarySmokeOrigins([start, end]);
  expect(events[1]).toMatchObject({ attrs: { x: 1, y: 2, z: 3 }, smokeOriginFromEventId: 'a', actorId: null });
  expect(() => assertMatchRelations({ ...match, events })).not.toThrow();
  expect(bindStationarySmokeOrigins([start, { ...end, attrs: { ...end.attrs, x: 9 } }])[1]?.smokeOriginFromEventId).toBeUndefined();
});

it('distinguishes a sampled smoke reset from the estimated reset of another smoke', () => {
  const match = syntheticValidMatch();
  const rounds = match.rounds.slice(0, 3).map((round, index) => ({
    ...round, ...(index > 0 ? { startTick: match.rounds[index - 1]!.endTick + 1 } : {}),
  }));
  const actor = match.players[0]!;
  const smoke = (at: number, entityId: number, elapsed: number): MatchEvent => ({
    id: 'smoke-' + entityId, kind: 'SMOKE_DETONATE', roundId: rounds[at]!.id,
    tick: rounds[at]!.endTick - elapsed, actorId: actor.id, targetId: null, assisterId: null,
    attrs: { entityId, x: 1, y: 2, z: 3 },
    source: { eventName: 'smokegrenade_detonate', rowIndex: entityId },
    context: { phase: 'LIVE', actorTeamId: actor.teamId, actorSide: rounds[at]!.sideByTeamId[actor.teamId] ?? null,
      targetTeamId: null, targetSide: null, aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null,
      actorEquipmentValue: null, actorMoney: null },
  });
  const witness = smoke(0, 1, 200);
  const candidate = smoke(1, 2, 1);
  const events = [witness, candidate];
  const observations = [{
    entityId: 1, playerId: actor.id, startTick: witness.tick, lastObservedTick: rounds[0]!.endTick - 1,
    resetTick: rounds[0]!.endTick, position: [1, 2, 3] as [number, number, number],
  }];
  const reset = recoverSmokeRoundResets(events, rounds, observations);
  expect(reset).toHaveLength(1);
  const estimate = estimateSmokeRoundResets(events, rounds, reset);
  expect(estimate).toMatchObject([{
    tick: candidate.tick + 1,
    linkedRecovery: { method: 'SMOKE_END_FROM_RESET_PATTERN', status: 'ESTIMATED', sampledResetEventId: reset[0]!.id },
  }]);
  expect(estimateSmokeRoundResets(events, rounds, [])).toEqual([]);
  const graph = recoverLinkedMatchEvents({
    events, rounds, transitions: [], tickRate: match.tickRate, smokeRoundResets: observations,
    playerToTeam: new Map(match.players.map(player => [player.id, player.teamId])),
  });
  expect(graph.summary.laterWaveFacts).toBe(1);
  expect(() => assertMatchRelations({ ...match, rounds, events: graph.events,
    unifiedRecovery: { version: 'unified-recovery@1', propagation: graph.summary },
  })).not.toThrow();
});

it('ends supported stationary effects at a witnessed reset, preserving the post-result interval and an open demo tail', () => {
  const match = syntheticValidMatch();
  const first = { ...match.rounds[0]!, winnerDecidedTick: match.rounds[0]!.endTick - 50 };
  const next = { ...match.rounds[1]!, startTick: first.endTick + 1 };
  const actor = match.players[0]!;
  const source = (kind: string, tick: number, at: typeof first | typeof next, entityId: number): MatchEvent => ({
    id: `${kind}-${tick}`, kind, tick, roundId: at.id, actorId: actor.id, targetId: null, assisterId: null,
    attrs: { entityId, x: 1, y: 1, z: 1 }, source: { eventName: kind, rowIndex: tick },
    context: { phase: 'LIVE', actorTeamId: actor.teamId, targetTeamId: null, actorSide: null, targetSide: null,
      secondsFromFreezeEnd: null, aliveByTeamId: null, actorEquipmentValue: null, actorMoney: null, bombState: null },
  });
  const ranks = [source('DECOY_START', first.endTick - 80, first, 3), source('SMOKE_DETONATE', first.endTick - 70, first, 4),
    source('INFERNO_START', first.endTick - 60, first, 5), source('SMOKE_DETONATE', next.endTick - 5, next, 6)];
  const thrower = source('WEAPON_FIRE', first.endTick - 65, first, 5);
  thrower.attrs.weapon = 'weapon_molotov';
  const spawns = [match.players[0]!, match.players[1]!].map((player, index) => ({
    ...source('PLAYER_SPAWN', first.endTick, first, index), id: `spawn-${index}`, targetId: player.id,
    actorId: null, source: { eventName: 'player_spawn', rowIndex: index },
  }));
  const evidence = { version: 'primary-demo-evidence@1' as const, sourceVersion: { patch: '14195', fullPackets: '2' } };
  const events = [...ranks, thrower, ...spawns];
  expect(inferGrenadeEndings(events, [first, next], 64, evidence)).toMatchObject(
    ['SMOKE_EXPIRE', 'INFERNO_EXPIRE', 'DECOY_EXPIRE'].map(kind => ({ kind, tick: first.endTick,
      context: { phase: 'POST_ROUND' }, linkedRecovery: { method: 'GRENADE_END_FROM_RULES', mode: 'ROUND_RESET' } })),
  );
  expect(inferGrenadeEndings(events.slice(0, -1), [first, next], 64, evidence)).toEqual([]);
  expect(inferGrenadeEndings(events, [first, next], 64, undefined)).toEqual([]);
  const extinguish = { ...source('INFERNO_EXPIRE', first.endTick - 55, first, 5),
    source: { eventName: 'inferno_extinguish', rowIndex: 900 } };
  expect(inferGrenadeEndings(events.concat(extinguish), [first, next], 64, evidence).some(row => row.kind === 'INFERNO_EXPIRE')).toBe(false);
});

it('allows active effects to reach a confirmed match finish without treating a clipped recording as complete', () => {
  const match = syntheticValidMatch();
  const last = match.rounds.at(-1)!;
  const player = match.players[0]!;
  const start = (kind: string, tick: number, entityId: number): MatchEvent => ({ id: kind, kind, tick, roundId: last.id,
    actorId: player.id, targetId: null, assisterId: null, attrs: { entityId, x: 1, y: 1, z: 1 },
    source: { eventName: kind, rowIndex: tick }, context: { phase: 'LIVE', actorTeamId: player.teamId, targetTeamId: null,
      actorSide: last.sideByTeamId[player.teamId] ?? null, targetSide: null, aliveByTeamId: null,
      secondsFromFreezeEnd: null, bombState: null, actorEquipmentValue: null, actorMoney: null } });
  const fires = start('WEAPON_FIRE', last.endTick - 80, 8);
  fires.attrs.weapon = 'weapon_molotov';
  const primaryEvidence = { version: 'primary-demo-evidence@1' as const, sourceVersion: { patch: '14195', fullPackets: '2' } };
  const capture = { version: 'demo-capture@1' as const, serverCompletedRounds: null, listedEventNames: ['cs_win_panel_match'] };
  const events = [fires, start('SMOKE_DETONATE', last.endTick - 50, 5), start('INFERNO_START', last.endTick - 45, 8),
    start('DECOY_START', last.endTick - 25, 7)];
  const observed = { ...match, events, primaryEvidence, capture };
  const utility = (m: MatchData) => reviewMatchCoverage(m).rounds.at(-1)?.families.find(row => row.family === 'UTILITY_LIFETIME_AND_TRAJECTORY');
  expect(utility(observed)).toMatchObject({ status: 'UNVERIFIED', reasons: ['GRENADE_EXPIRY_OUTSIDE_OBSERVED_WINDOW'] });
  const finished = { ...observed, capture: { ...capture, matchEnd: { roundId: last.id, tick: last.endTick, source: 'WIN_PANEL' as const } } };
  expect(reviewMatchCoverage(finished).rounds.at(-1)?.terminalGrenadeIds).toEqual(['SMOKE_DETONATE', 'INFERNO_START', 'DECOY_START']);
  expect(utility(finished)).toMatchObject({ status: 'COVERED', reasons: [] });
  expect(() => assertMatchRelations(finished)).not.toThrow();
  expect(utility({ ...finished, capture: { ...capture, matchEnd: null } }))
    .toMatchObject({ status: 'UNVERIFIED' });
  expect(() => assertMatchRelations({ ...finished, capture: { ...finished.capture,
    matchEnd: { ...finished.capture.matchEnd, tick: last.endTick - 1 } } })).toThrow('MATCH_RELATIONSHIP_INVALID');
  const gap = start('SMOKE_EXPIRE', last.endTick - 5, 9);
  expect(utility({ ...finished, events: [...events, gap] })).toMatchObject({ status: 'GAP', reasons: ['GRENADE_BOUNDARY_UNRESOLVED'] });
  const presentation = start('ITEM_EQUIP', last.endTick + 1500, 10);
  const graphInput = { events: [...events, presentation], rounds: match.rounds, tickRate: 64, primaryEvidence,
    transitions: [], playerToTeam: new Map(match.players.map(row => [row.id, row.teamId])) };
  expect(recoverLinkedMatchEvents(graphInput).events.some(row => row.kind === 'SMOKE_EXPIRE')).toBe(true);
  expect(recoverLinkedMatchEvents({ ...graphInput, gameplayEndTick: last.endTick }).events.some(row => row.kind === 'SMOKE_EXPIRE')).toBe(false);
});
