import { matchEventSchema, type MatchEvent } from '@who-ruined/contracts';
import { syntheticValidMatch } from '@who-ruined/testkit';
import { expect, it } from 'vitest';
import { measureEnemyDamage } from '../src/player-radar.js';
import { scopeEvidence } from '../src/player-style/context.js';

it('counts the independently verified health loss once and rejects unrelated recovery anchors', () => {
  const match = syntheticValidMatch();
  const actor = match.players[0]!;
  const target = match.players.find(player => player.teamId !== actor.teamId)!;
  const round = match.rounds[0]!;
  const tick = round.freezeEndTick! + 2;
  const hit: MatchEvent = {
    id: 'hit', kind: 'PLAYER_HURT', roundId: round.id, tick, actorId: actor.id, targetId: target.id, assisterId: null,
    attrs: { rawHealthDamage: 9, healthAfter: 90, weapon: 'hegrenade' },
    context: { phase: 'LIVE', actorTeamId: actor.teamId, targetTeamId: target.teamId, actorSide: null, targetSide: null,
      aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null, actorEquipmentValue: null, actorMoney: null },
    source: { eventName: 'player_hurt', rowIndex: 0 },
  };
  const rounds = new Set([round.id]);
  match.events = [hit];
  expect(measureEnemyDamage(match, actor.id, rounds)).toMatchObject([{ complete: false }]);
  const proof = { version: 'player-state-recovery@1', method: 'ADJACENT_HEALTH_TICKS', beforeTick: tick - 1, before: 100, after: 90 } as const;
  match.events = [matchEventSchema.parse({ ...hit, recovery: proof })];
  expect(measureEnemyDamage(match, actor.id, rounds)).toMatchObject([{ complete: true, he: 10, damage: 10, hits: 1 }]);
  expect(matchEventSchema.safeParse({ ...hit, recovery: { ...proof, beforeTick: tick - 2 } }).success).toBe(false);
});

it('keeps a failed hit unavailable while independently observed post-hit HP anchors later damage', () => {
  const match = syntheticValidMatch();
  const first = match.players[0]!;
  const second = match.players.find(player => player.teamId !== first.teamId)!;
  const third = match.players.find(player => player.teamId === first.teamId && player.id !== first.id)!;
  const round = match.rounds[0]!;
  const hit = (actorId: string, tick: number, damage: number, hp: number): MatchEvent => ({
    id: `hit:${tick}`, kind: 'PLAYER_HURT', roundId: round.id, tick, actorId, targetId: second.id, assisterId: null,
    attrs: { rawHealthDamage: damage, healthAfter: hp, weapon: 'ak47' },
    context: { phase: 'LIVE', actorTeamId: first.teamId, targetTeamId: second.teamId, actorSide: null, targetSide: null,
      aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null, actorEquipmentValue: null, actorMoney: null },
    source: { eventName: 'player_hurt', rowIndex: tick },
  });
  match.events = [hit(first.id, round.freezeEndTick! + 1, 25, 70), hit(third.id, round.freezeEndTick! + 2, 20, 50)];
  const rounds = new Set([round.id]);
  expect(measureEnemyDamage(match, first.id, rounds)).toMatchObject([{ damage: 0, hits: 0, complete: false }]);
  expect(measureEnemyDamage(match, third.id, rounds)).toMatchObject([{ damage: 20, hits: 1, complete: true }]);
});

it('keeps recorded C4 damage in the HP ledger without attributing it to a player', () => {
  const match = syntheticValidMatch();
  const actor = match.players[0]!;
  const victim = match.players.find(player => player.teamId !== actor.teamId)!;
  const round = match.rounds[0]!;
  const damage = (tick: number, weapon: string, actorId: string | null, rawHealthDamage: number, healthAfter: number): MatchEvent => ({
    id: `hit:${tick}`, kind: 'PLAYER_HURT', roundId: round.id, tick, actorId, targetId: victim.id, assisterId: null,
    attrs: { weapon, rawHealthDamage, healthAfter },
    context: { phase: 'LIVE', actorTeamId: actorId === null ? null : actor.teamId, targetTeamId: victim.teamId,
      actorSide: null, targetSide: null, aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null,
      actorEquipmentValue: null, actorMoney: null },
    source: { eventName: 'player_hurt', rowIndex: tick },
  });
  const start = round.freezeEndTick! + 1;
  match.events = [damage(start, 'planted_c4', null, 85, 15), damage(start + 1, 'ak47', actor.id, 100, 0)];
  const rounds = new Set([round.id]);
  const measured = measureEnemyDamage(match, actor.id, rounds);
  expect(measured).toMatchObject([{ complete: true, damage: 15, hits: 1 }]);
  match.capture = { version: 'demo-capture@1', listedEventNames: ['player_hurt'], serverCompletedRounds: null };
  expect(measureEnemyDamage(match, actor.id, rounds)).toEqual(measured);
});

it('reports a measured subset against the full requested match or side', () => {
  const match = syntheticValidMatch();
  const player = match.players[0]!;
  const round = match.rounds[0]!;
  const side = round.sideByTeamId[player.teamId]!;
  const ownScope = (choice: 'MATCH' | 'T' | 'CT') => scopeEvidence(match, player.id, player.teamId, choice,
    [round.id], new Map(), new Map(), new Set()).requestedCoverage([round]);
  expect(ownScope('MATCH')).toMatchObject({ partial: true, coverage: { observed: 1, expected: match.rounds.length } });
  const expected = match.rounds.filter(row => row.sideByTeamId[player.teamId] === side).length;
  expect(ownScope(side)).toMatchObject({ partial: expected > 1, coverage: { observed: 1, expected } });
});
