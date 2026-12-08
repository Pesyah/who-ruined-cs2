import type { MatchEvent, MatchRound, ServerCounterEvidence, ServerCounters, StateReconstruction } from '@who-ruined/contracts';
import { expect, it } from 'vitest';
import { countPublishedChronology, reconcileMatchEvidence } from '../src/match-evidence-reconciler.js';
import { recoverLinkedMatchEvents } from '../src/linked-match-recovery.js';
import { solveMissingKills } from '../src/missing-kill-assignments.js';

const players = Array.from({ length: 10 }, (_, index) => ({
  id: `7656119800000100${index}`, team: index < 5 ? 'T-roster' : 'CT-roster', side: index < 5 ? 2 as const : 3 as const,
}));
const [a, b, , , , x, y] = players;
const zero: ServerCounters = { kills: 0, deaths: 0, assists: 0, headshotKills: 0, damage: 0, utilityDamage: null, enemiesFlashed: null };
const round: MatchRound = {
  id: 'round_1', ordinal: 1, startTick: 12, freezeEndTick: 20, endTick: 200,
  winnerTeamId: 'T-roster', winnerSide: 'T', sideByTeamId: { 'T-roster': 'T', 'CT-roster': 'CT' },
  scoreBefore: { 'T-roster': 0, 'CT-roster': 0 }, scoreAfter: { 'T-roster': 1, 'CT-roster': 0 }, isValid: true, issues: [],
};
const server: ServerCounterEvidence = {
  version: 'server-counter-evidence@1', killChanges: [{ playerId: a!.id, tick: 80, increment: 1 }],
  rounds: [{
    ordinal: 1, beforeTick: 19, endTick: 200, matchEnded: true,
    players: players.map((player, index) => ({
      playerId: player.id, side: player.side, start: zero,
      end: { ...zero, kills: index < 2 ? 1 : 0, deaths: index === 5 || index === 6 ? 1 : 0 },
    })),
  }],
};
const state: StateReconstruction = {
  version: 'state-reconstruction@1', coverage: 'SAMPLED', coarseTicks: 10, fineTicks: 20, suspiciousIntervals: 2, exactTransitions: 2,
  actions: [], estimates: [],
  transitions: [x!, y!].map((player, index) => ({
    id: 'state-' + index, playerId: player.id, pawnId: 30 + index, field: 'ALIVE', before: true, after: false,
    afterTick: 79 + index * 30, throughTick: 80 + index * 30, certainty: 'EXACT_TICK', source: 'DEMOPARSER_ENTITY_SNAPSHOTS',
    deathCounter: { before: 0, after: 1 },
  })),
};
const run = (evidence = server, events: MatchEvent[] = [], targetRound = round, scan = state) => reconcileMatchEvidence({
  evidence, rounds: [targetRound], events, scan, playerToTeam: new Map(players.map(player => [player.id, player.team])),
  displayNames: new Map(players.map(player => [player.id, player.id])),
  deathStreamReadable: true,
});

it('counts recorded roles independently of the victim ledger and includes in-scope post-round deaths', () => {
  const native: MatchEvent = { id: 'native', kind: 'PLAYER_DEATH', roundId: round.id, tick: 40, actorId: a!.id,
    targetId: x!.id, assisterId: b!.id, attrs: { friendlyFire: false, headshot: true },
    context: { phase: 'LIVE', actorTeamId: a!.team, actorSide: 'T', targetTeamId: x!.team, targetSide: 'CT',
      aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null, actorEquipmentValue: null, actorMoney: null },
    source: { rowIndex: 0, eventName: 'player_death' } };
  const post: MatchEvent = { ...native, id: 'post', kind: 'PLAYER_DEATH_NONLIVE', tick: 190,
    actorId: null, targetId: a!.id, assisterId: null, context: { ...native.context!, phase: 'POST_ROUND' } };
  const totals = countPublishedChronology([native, post, { ...post, id: 'outside', tick: 201 }], new Set([a!.id, b!.id]),
    { beforeTick: 19, throughTick: 200 }, true);
  expect(totals.get(a!.id)).toEqual({ kills: 1, deaths: 1, assists: 0, headshotKills: 1 });
  expect(totals.get(b!.id)?.assists).toBe(1);
});

it('assigns two round deficits jointly and never publishes an independent marginal that overspends credits', () => {
  const result = run();
  expect(result?.deaths).toMatchObject([
    { victimId: x!.id, tick: 80, attacker: { status: 'ESTIMATED', playerId: a!.id } },
    { victimId: y!.id, tick: 110, attacker: { status: 'ESTIMATED', playerId: b!.id } },
  ]);
  expect(result?.scenarios.map(scenario => scenario.assignments.map(row => row.playerId))).toEqual([[a!.id, b!.id], [b!.id, a!.id]]);
  expect(result?.rounds[0]?.players.find(player => player.playerId === x!.id)?.afterRecovery?.deaths).toBe(1);
  expect(result?.rounds[0]?.players.find(player => player.playerId === a!.id)?.afterRecovery?.kills).toBe(0);
  const oneCredit = solveMissingKills([
    { candidates: [{ playerId: a!.id, weight: 1 }] },
    { candidates: [{ playerId: a!.id, weight: 1 }] },
  ], new Map([[a!.id, 1]]));
  expect(oneCredit?.best.filter(Boolean)).toHaveLength(1);
  expect(oneCredit?.alternatives.map(row => row[0]?.relativeSupport)).toEqual([0.5, 0.5]);
});

it('revises the joint assignment when a surviving lethal hit rules out the packet-preferred attacker', () => {
  const hurt: MatchEvent = { id: 'hit', kind: 'PLAYER_HURT', roundId: round.id, tick: 80, actorId: b!.id,
    targetId: x!.id, assisterId: null, attrs: { healthAfter: 0, weapon: 'ak47' },
    context: { phase: 'LIVE', actorTeamId: b!.team, actorSide: 'T', targetTeamId: x!.team, targetSide: 'CT',
      aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null, actorEquipmentValue: null, actorMoney: null },
    source: { rowIndex: 0, eventName: 'player_hurt' } };
  expect(run(server, [hurt])?.deaths.map(death => death.attacker.playerId)).toEqual([b!.id, a!.id]);
  // A previously inferred attacker is not a new independent constraint.
  const inferred: MatchEvent = { ...hurt, fieldRecovery: { version: 'event-field-recovery@2', conflicts: [], fields: [{
    status: 'RECOVERED', field: 'attackerPlayerId', method: 'LETHAL_HURT_CHAIN', anchors: [{ source: 'event', rowIndex: 9 }],
  }] } };
  expect(run(server, [inferred])?.deaths.map(death => death.attacker.playerId)).toEqual([a!.id, b!.id]);
});

it('feeds an independent recovered hit back into the same round and preserves uncommitted state at the graph limit', () => {
  const health: StateReconstruction['transitions'][number] = {
    ...state.transitions[0]!, id: 'hit-hp', field: 'HEALTH', before: 44, after: 0,
  };
  delete health.deathCounter;
  const shot: StateReconstruction['transitions'][number] = {
    ...health, id: 'shot', playerId: b!.id, field: 'CLIP_AMMO', before: 30, after: 29, weaponHandle: 148,
  };
  const scan: StateReconstruction = { ...state, transitions: [...state.transitions, health, shot], actions: [{
    kind: 'BULLET_IMPACT', tick: 80, actorId: b!.id, targetId: x!.id,
    weaponDefinitionId: 7, anchors: ['shot', 'hit-hp'], source: 'FIRE_BULLETS_AND_BULLET_DAMAGE',
  }] };
  const hit: MatchEvent = { id: 'hit-without-actor', kind: 'PLAYER_HURT', roundId: round.id, tick: 80, actorId: null,
    targetId: x!.id, assisterId: null, attrs: { healthAfter: 0, rawHealthDamage: 44, weapon: 'ak47' },
    context: { phase: 'LIVE', actorTeamId: null, actorSide: null, targetTeamId: x!.team, targetSide: 'CT',
      aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null, actorEquipmentValue: null, actorMoney: null },
    source: { rowIndex: 0, eventName: 'player_hurt' } };
  const deathStates = state.transitions.map((row): MatchEvent => ({
    id: 'observed-' + row.id, kind: 'STATE_TRANSITION', tick: row.throughTick, roundId: round.id,
    actorId: null, targetId: row.playerId, assisterId: null, attrs: { field: 'ALIVE', before: true, after: false },
    stateTransitionId: row.id, source: { rowIndex: 0, eventName: 'state-scan' },
  }));
  const base = run(server, [hit], round, scan)!;
  expect(base.deaths.map(row => row.attacker.playerId)).toEqual([a!.id, b!.id]);
  const options = { events: [hit, ...deathStates], rounds: [round], server: base, transitions: scan.transitions,
    tickRate: 64, playerToTeam: new Map(players.map(row => [row.id, row.team])), scan, killChanges: server.killChanges };
  const result = recoverLinkedMatchEvents(options);
  expect(result.server?.deaths.map(row => row.attacker.playerId)).toEqual([b!.id, a!.id]);
  expect(result.events.find(row => row.id === hit.id)?.linkedRecovery?.method).toBe('HIT_FROM_SCANNED_IMPACT');
  expect(result.events.filter(row => row.kind === 'PLAYER_DEATH').map(row => row.actorId)).toEqual([b!.id, a!.id]);
  expect(result.events.some(row => row.kind === 'STATE_TRANSITION')).toBe(false);
  expect(result.summary.laterWaveFacts).toBeGreaterThan(1);
  const limited = recoverLinkedMatchEvents({ ...options, maxFacts: 0 });
  expect(limited.summary.limitReached).toBe(true);
  expect(limited.events.filter(row => row.kind === 'STATE_TRANSITION')).toEqual(deathStates);
  expect(limited.events.some(row => row.kind === 'PLAYER_DEATH')).toBe(false);
  expect(limited.events.find(row => row.id === hit.id)?.actorId).toBe(b!.id);
  expect(limited.server?.deaths).toEqual([]);
});

it('preserves exact totals for an unverified roster and rejects data from a different round scope', () => {
  const result = run(server, [], { ...round, isValid: false, sideByTeamId: {}, issues: ['SIDES_NOT_OPPOSED'] });
  expect(result?.rounds[0]?.players[0]?.events).toBeNull();
  expect(result?.totals[0]).toMatchObject({ scope: 'COMPLETE_MATCH', official: { kills: 1 } });
  expect(result?.deaths).toEqual([]);
  const bad = { ...server, rounds: [{ ...server.rounds[0]!, endTick: 199 }] };
  expect(run(bad)).toBeUndefined();
  const reset = structuredClone(server);
  reset.rounds[0]!.players[0]!.start.kills = 30;
  expect(run(reset)?.totals[0]?.official.kills).toBeNull();
});

it('keeps bounded combat observations when an unrelated round issue blocks overall validity', () => {
  const result = run(server, [], { ...round, isValid: false, issues: ['SCORE_TRANSITION_UNVERIFIED'] });
  expect(result?.rounds[0]?.players[0]?.events).toMatchObject({ kills: 0 });
  expect(result?.deaths).toHaveLength(2);
});

it('requires corroborating impact to promote an assigned death to exact attacker credit', () => {
  const evidence = structuredClone(server);
  evidence.rounds[0]!.players[1]!.end.kills = 0;
  evidence.rounds[0]!.players[6]!.end.deaths = 0;
  const scan: StateReconstruction = { ...state, transitions: state.transitions.slice(0, 1),
    actions: [{ kind: 'BULLET_IMPACT', tick: 80, actorId: a!.id, targetId: x!.id,
      anchors: ['shot-anchor', 'health-anchor'], weaponDefinitionId: 7, source: 'FIRE_BULLETS_AND_BULLET_DAMAGE' }] };
  expect(run(evidence, [], round, { ...scan, actions: [] })?.deaths[0]?.attacker.status).toBe('ESTIMATED');
  const verified = run(evidence, [], round, scan);
  expect(verified?.deaths[0]?.attacker).toMatchObject({
    status: 'RECOVERED', playerId: a!.id, bulletImpactAnchor: 'health-anchor',
  });
  expect(verified?.rounds[0]?.players[0]?.afterRecovery?.kills).toBe(1);
  expect(verified?.scenarios).toEqual([]);
});

it('retains a supported local attacker hypothesis when unrelated kill credits cannot close the round', () => {
  const scan = { ...state, transitions: state.transitions.slice(0, 1) };
  const shot: MatchEvent = { id: 'shot', kind: 'WEAPON_FIRE', roundId: round.id, tick: 80, actorId: a!.id,
    targetId: null, assisterId: null, attrs: { weapon: 'ak47' }, source: { rowIndex: 0, eventName: 'weapon_fire' } };
  expect(run(server, [], round, scan)?.deaths[0]?.attacker.status).toBe('UNAVAILABLE');
  const estimated = run(server, [shot], round, scan);
  expect(estimated?.deaths[0]?.attacker).toMatchObject({ status: 'ESTIMATED', playerId: a!.id,
    alternatives: [{ playerId: a!.id, relativeSupport: 8 / 9 }] });
  expect(estimated?.rounds[0]?.players[0]?.afterRecovery?.kills).toBe(0);
});

it('confirms the sole independently bound lethal impact without an attacker kill counter', () => {
  const evidence = structuredClone(server);
  evidence.killChanges = [];
  evidence.rounds[0]!.players[0]!.end.kills = null;
  const life = state.transitions[0]!;
  const hp = { ...life, id: 'terminal-hp', field: 'HEALTH' as const, before: 30, after: 0 };
  delete hp.deathCounter;
  const scan: StateReconstruction = { ...state, transitions: [life, hp], actions: [{
    kind: 'BULLET_IMPACT', tick: life.throughTick, actorId: a!.id, targetId: x!.id,
    weaponDefinitionId: 7, anchors: ['shot', hp.id], source: 'FIRE_BULLETS_AND_BULLET_DAMAGE',
  }] };
  expect(run(evidence, [], round, scan)?.deaths[0]?.attacker).toMatchObject({
    status: 'RECOVERED', playerId: a!.id, bulletImpactAnchor: hp.id,
  });
  const rival = { ...scan.actions[0]!, actorId: b!.id };
  expect(run(evidence, [], round, { ...scan, actions: [...scan.actions, rival] })?.deaths[0]?.attacker.status).not.toBe('RECOVERED');
});
