import { expect, it } from 'vitest';
import { type MatchData, type MatchEvent } from '@who-ruined/contracts';
import { syntheticValidMatch } from '@who-ruined/testkit';
import { measureEnemyDamage } from '../src/player-radar.js';

const validRound = syntheticValidMatch().rounds[0]!;

function hit(roundId: string, tick: number, actorId: string | null, weapon: string, rawHealthDamage: number | null, healthAfter: number | null): MatchEvent {
  return {
    id: String(tick), roundId, tick, actorId, targetId: 'enemy', assisterId: null, kind: 'PLAYER_HURT',
    source: { rowIndex: tick, eventName: 'player_hurt' },
    attrs: { weapon, rawHealthDamage, healthAfter },
    context: {
      phase: 'LIVE', actorTeamId: 'a', targetTeamId: 'b', actorSide: 'T', targetSide: 'CT',
      aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null, actorEquipmentValue: null, actorMoney: null,
    },
  };
}

it('isolates missing damage within one round and preserves separately verified damage and utility channels', () => {
  const match: MatchData = {
    schemaVersion: '1', matchId: 'synthetic', fileSha256: 'a'.repeat(64), quality: 'PARTIAL',
    map: 'de_mirage', tickRate: 64, teams: [],
    rounds: ['round-1', 'round-2'].map(id => ({ ...validRound, id })), qualityIssues: [],
    provenance: { parser: 'synthetic', parserVersion: 'none', normalizedAt: '2026-11-27T10:00:00.000Z' },
    players: [
      { id: 'actor', teamId: 'a', steamId: null, displayName: 'Actor' },
      { id: 'enemy', teamId: 'b', steamId: null, displayName: 'Opponent' },
    ],
    events: [
      hit('round-1', 1, 'actor', 'hegrenade', 40, 60),
      hit('round-2', 2, 'actor', 'inferno', null, 75),
      hit('round-2', 3, 'actor', 'hegrenade', 10, 65),
      hit('excluded', 4, 'actor', 'hegrenade', 25, 75),
    ],
  };
  expect(measureEnemyDamage(match, 'actor', new Set(['round-1', 'round-2']))).toMatchObject([
    { damage: 40, he: 40, fire: 0, complete: true, heComplete: true, fireComplete: true },
    { damage: 10, he: 10, fire: 0, complete: false, heComplete: true, fireComplete: false },
  ]);
});

it('keeps unbound damage in the HP ledger while limiting uncertainty to possible enemy credit', () => {
  const unidentified = { ...hit('r', 5, null, 'ak47', 25, 75), targetId: 'teammate' };
  const finish = { ...hit('r', 6, 'enemy', 'ak47', 100, 0), targetId: 'teammate' };
  const known = hit('r', 7, 'actor', 'ak47', 30, 70);
  const match: MatchData = {
    schemaVersion: '1', matchId: 'synthetic', fileSha256: 'a'.repeat(64), quality: 'PARTIAL',
    map: 'de_mirage', tickRate: 64, teams: [], rounds: [{ ...validRound, id: 'r' }], qualityIssues: [],
    provenance: { parser: 'synthetic', parserVersion: 'none', normalizedAt: '2026-11-27T10:00:00.000Z' },
    players: [
      { id: 'actor', teamId: 'a', steamId: null, displayName: 'Actor' },
      { id: 'teammate', teamId: 'a', steamId: null, displayName: 'Teammate' },
      { id: 'enemy', teamId: 'b', steamId: null, displayName: 'Opponent' },
    ],
    events: [unidentified, finish, known],
  };
  expect(measureEnemyDamage(match, 'actor', new Set(['r']))).toMatchObject([{ damage: 30, complete: true }]);
  expect(measureEnemyDamage(match, 'enemy', new Set(['r']))).toMatchObject([{ damage: 75, complete: false }]);
  expect(measureEnemyDamage({ ...match, events: [{ ...unidentified, targetId: null }, finish, known] },
    'actor', new Set(['r']))).toMatchObject([{ damage: 30, complete: false }]);

  const interruptedChain = [hit('r', 5, 'actor', 'ak47', 25, 75), hit('r', 6, 'actor', 'ak47', 34, 20)];
  const terminal = hit('r', 7, 'actor', 'ak47', 100, 0);
  const snapshot: MatchData['stateReconstruction'] = {
    version: 'state-reconstruction@1', coverage: 'SAMPLED', coarseTicks: 1, fineTicks: 2, suspiciousIntervals: 1,
    exactTransitions: 1, actions: [], estimates: [],
    transitions: [{
      id: 'terminal-hp', field: 'HEALTH', playerId: 'enemy', pawnId: 31,
      before: 20, after: 0, afterTick: 6, throughTick: 7, certainty: 'EXACT_TICK', source: 'DEMOPARSER_ENTITY_SNAPSHOTS',
    }],
  };
  // The rejected hit still provides its native post-hit HP. A separate bad
  // hit remains unknown even though the next lethal hit is bounded.
  const incomplete = { ...match, events: [...interruptedChain, terminal], stateReconstruction: snapshot };
  expect(measureEnemyDamage(incomplete, 'actor', new Set(['r'])))
    .toMatchObject([{ damage: 45, complete: false }]);
  // Without a native prior HP value, the unique tick-bounded transition can
  // prove overkill for the anchored hit, but a second hit must reject that proof.
  const missingPrevious = { ...interruptedChain[1]!, attrs: { weapon: 'ak47', rawHealthDamage: null, healthAfter: null } };
  const exact = { ...incomplete, events: [interruptedChain[0]!, missingPrevious, terminal] };
  expect(measureEnemyDamage(exact, 'actor', new Set(['r']))).toMatchObject([{ damage: 45, complete: false }]);
  const second = { ...terminal, id: 'same-tick-reconstruction', source: { rowIndex: 7, eventName: 'observed_hp_loss' } };
  expect(measureEnemyDamage({ ...exact, events: [...exact.events, second] }, 'actor', new Set(['r'])))
    .toMatchObject([{ damage: 25, complete: false }]);
});
