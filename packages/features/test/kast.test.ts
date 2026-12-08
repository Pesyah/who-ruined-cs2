import type { MatchEvent } from '@who-ruined/contracts';
import { syntheticValidMatch } from '@who-ruined/testkit';
import { expect, it } from 'vitest';
import { computeMatchAnalytics, measureKastRounds, playerRoundScope } from '../src/index.js';

const match = syntheticValidMatch();
const [player, teammate, victim] = [match.players[0]!, match.players[1]!, match.players[5]!];
const round = match.rounds[0]!;
const scope = playerRoundScope([{ playerId: player.id, countedRoundIds: [round.id] }], []);

function death(actorId: string, targetId: string, tick = 1500): MatchEvent {
  return {
    id: 'death-' + tick, roundId: round.id, tick, kind: 'PLAYER_DEATH', actorId, targetId, assisterId: null,
    attrs: { suicide: actorId === targetId },
    source: { rowIndex: tick, eventName: 'player_death' },
    context: { phase: 'LIVE', actorTeamId: null, targetTeamId: null, actorSide: null, targetSide: null,
      aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null, actorEquipmentValue: null, actorMoney: null },
  };
}

it('retains the played round without a roster, counters or an established survival observation', () => {
  const unknown = { ...match, events: [], provenance: { ...match.provenance, unreadEventNames: ['player_death'] } };
  const result = measureKastRounds(unknown, scope);
  expect(result.get(player.id)).toEqual([
    { roundId: round.id, kill: false, assist: false, survived: null, traded: false, value: false, incomplete: true },
  ]);
  expect(result.get(victim.id)).toEqual([]);
  expect(computeMatchAnalytics(unknown, undefined, scope).players[0]).toMatchObject({
    roundsPlayed: 1, kastRounds: 0, kastPercent: 0, recovery: { unresolvedKastRoundIds: [round.id] },
  });
  const secondRound = match.rounds[1]!;
  const played = playerRoundScope([{ playerId: player.id, countedRoundIds: [round.id, secondRound.id] }], []);
  const withKill = { ...unknown, events: [death(player.id, victim.id)] };
  expect(measureKastRounds(withKill, played).get(player.id)?.[0]).toMatchObject({ kill: true, value: true, incomplete: false });
  expect(computeMatchAnalytics(withKill, undefined, played).players[0]).toMatchObject({
    roundsPlayed: 2, kastRounds: 1, kastPercent: 50, recovery: { unresolvedKastRoundIds: [secondRound.id] },
  });
});

it('counts only a later confirmed revenge by a teammate within the trade window', () => {
  const original = death(victim.id, player.id);
  const atLimit = death(teammate.id, victim.id, original.tick + 5 * match.tickRate!);
  const measure = (revenge: MatchEvent) => measureKastRounds({ ...match, events: [original, revenge] }, scope)
    .get(player.id)?.[0];
  expect(measure(atLimit)).toMatchObject({ traded: true, value: true });
  expect(measure({ ...atLimit, tick: original.tick })).toMatchObject({ traded: false, value: false });
  expect(measure({ ...atLimit, tick: atLimit.tick + 1 })).toMatchObject({ traded: false, value: false });
  expect(measure({ ...atLimit, reconstruction: 'SERVER_ESTIMATED_ATTACKER' })).toMatchObject({ traded: false, value: false });
});

it('allows a same-tick trade only when both deaths carry a verified order from the original stream', () => {
  const first = death(victim.id, player.id);
  const second = { ...death(teammate.id, victim.id, first.tick), id: 'later-wire-event' };
  const confirmed = (event: MatchEvent, order: number): MatchEvent => ({
    ...event, source: { ...event.source, channel: 'SOURCE2_GAME_EVENT', channelRowIndex: order },
  });
  expect(measureKastRounds({ ...match, events: [confirmed(second, 21), confirmed(first, 20)] }, scope).get(player.id)?.[0])
    .toMatchObject({ traded: true, value: true });
  expect(measureKastRounds({ ...match, events: [confirmed(first, 21), confirmed(second, 20)] }, scope).get(player.id)?.[0])
    .toMatchObject({ traded: false, value: false });
});

it('counts established partial participation and keeps fully absent players out of play scope', () => {
  const measured = playerRoundScope([player, victim].map(row => ({ playerId: row.id, countedRoundIds: [] })), [{
    roundId: round.id, boundaryComplete: true,
    players: [
      { playerId: player.id, counted: false, classification: 'INTERRUPTED_PARTIAL_ROUND', startObserved: true, startAlive: true },
      { playerId: victim.id, counted: false, classification: 'ABSENT_FULL_ROUND_VERIFIED', startObserved: true, startAlive: false },
    ],
  }]);
  const result = measureKastRounds({ ...match, events: [death(player.id, victim.id)] }, measured);
  expect(result.get(player.id)).toMatchObject([{ kill: true, survived: null, value: true }]);
  expect(result.get(victim.id)).toEqual([]);
});

it('preserves the history of a quitter without crediting their excluded round', async () => {
  const { computeMatchAnalytics } = await import('../src/index.js');
  const measured = playerRoundScope([
    { playerId: player.id, countedRoundIds: [] }, { playerId: victim.id, countedRoundIds: [round.id] },
  ], [{
    roundId: round.id, boundaryComplete: true,
    players: [{ playerId: player.id, counted: false, classification: 'INTERRUPTED_PARTIAL_ROUND',
      leftBeforeDeath: true, startObserved: true, startAlive: true }],
  }]);
  const history = { ...match, events: [death(player.id, victim.id)] };
  const analytics = computeMatchAnalytics(history, undefined, measured);
  expect(analytics.players.find(row => row.playerId === player.id))
    .toMatchObject({ roundsPlayed: 0, kills: null, deaths: null, assists: null, kastRounds: null, facts: [] });
  expect(analytics.players.find(row => row.playerId === victim.id)).toMatchObject({ roundsPlayed: 1, deaths: 1 });
  expect(history.events).toHaveLength(1);
});

it('keeps independently observed survival when an unrelated death has no victim binding', () => {
  const started = { ...scope, startedAlive: new Map([[player.id, new Set([round.id])]]) };
  const unbound = { ...death(victim.id, teammate.id), targetId: null };
  const primaryEvidence = { version: 'primary-demo-evidence@1' as const,
    terminalPlayers: [{ tick: round.endTick, playerId: player.id, alive: true }] };
  expect(measureKastRounds({ ...match, events: [unbound], primaryEvidence }, started).get(player.id)?.[0])
    .toMatchObject({ survived: true, value: true });
  expect(measureKastRounds({ ...match, events: [unbound, death(victim.id, player.id, 1501)], primaryEvidence }, started).get(player.id)?.[0])
    .toMatchObject({ survived: false, value: false, incomplete: true });
  const observedDead = { ...primaryEvidence, terminalPlayers: [{ ...primaryEvidence.terminalPlayers[0]!, alive: false }] };
  expect(measureKastRounds({ ...match, events: [], primaryEvidence: observedDead }, started).get(player.id)?.[0])
    .toMatchObject({ survived: false, value: false });
});
