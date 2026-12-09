import { describe, expect, it } from 'vitest';
import { type MatchEvent, type ReplayRoundVisuals } from '@who-ruined/contracts';
import { syntheticValidMatch } from '@who-ruined/testkit';
import { projectReplayEvents, projectReplayVisuals } from '../src/replay-history.js';

const source = syntheticValidMatch();
const round = source.rounds[0]!;
const next = source.rounds[1]!;
function boundary(id: string, kind: string, tick: number, entityId: number, roundId = round.id): MatchEvent {
  return { id, kind, roundId, tick, actorId: null, targetId: null, assisterId: null,
    attrs: { entityId, x: -30, y: 20, z: 10 }, source: { eventName: 'fixture', rowIndex: 0 } };
}

describe('canonical replay history', () => {
  it('uses accepted boundaries instead of an overlapping historical supplement, preserving different entities at the same tick and position', () => {
    const tick = round.endTick - 50;
    const a = boundary('start-a', 'SMOKE_DETONATE', tick, 4);
    const b = boundary('start-b', 'SMOKE_DETONATE', tick, 5);
    const endA = boundary('end-a', 'SMOKE_EXPIRE', tick + 10, 4);
    const endB = boundary('end-b', 'SMOKE_EXPIRE', tick + 30, 5);
    const observed: ReplayRoundVisuals = { loadouts: [[tick, 0, 40, ['AK-47'], 'AK-47']],
      flights: [{ kind: 'SMOKE', points: [[tick - 2, 1, 2, 3], [tick, -30, 20, 10]] }],
      effects: [{ kind: 'SMOKE', start: [tick, -30, 20, 10], endTick: tick + 2 }] };
    const extended: ReplayRoundVisuals = { ...observed, effects: [],
      continuingEffects: [{ kind: 'SMOKE', start: [tick, -30, 20, 10], observedEndTick: round.endTick + 20 }] };
    const match = { ...source, events: [endB, a, endA, a, b] };
    const expected = [
      { kind: 'SMOKE', start: [tick, -30, 20, 10], endTick: endA.tick },
      { kind: 'SMOKE', start: [tick, -30, 20, 10], endTick: endB.tick },
    ];
    expect(projectReplayVisuals(match, round, observed)).toEqual({ ...observed, effects: expected });
    expect(projectReplayVisuals(match, round, extended)).toEqual({ ...observed, effects: expected });
    expect(projectReplayVisuals(match, round, null)?.effects).toEqual(expected);
    expect(projectReplayVisuals({ ...source, events: [] }, round, observed)).toEqual(observed);
  });

  it('keeps independent historical intervals of the same kind at another tick or another position', () => {
    const tick = round.endTick - 50;
    const events = [boundary('start', 'SMOKE_DETONATE', tick, 4), boundary('end', 'SMOKE_EXPIRE', tick + 20, 4)];
    const effects: ReplayRoundVisuals['effects'] = [
      { kind: 'SMOKE', start: [tick + 1, -30, 20, 10], endTick: tick + 20 },
      { kind: 'SMOKE', start: [tick, -30, 20, 11], endTick: tick + 20 },
    ];
    const continuingEffects: NonNullable<ReplayRoundVisuals['continuingEffects']> = [
      { kind: 'SMOKE', start: [tick + 2, -30, 20, 10], observedEndTick: round.endTick + 1 },
    ];
    const stored = { loadouts: [], flights: [], effects, continuingEffects };
    expect(projectReplayVisuals({ ...source, events }, round, stored)).toEqual({ ...stored, effects: [
      { kind: 'SMOKE', start: [tick, -30, 20, 10], endTick: tick + 20 }, ...effects,
    ] });
  });

  it('prefers the canonical boundaries for an overlapping use of a known slot and keeps distinct or reused slots', () => {
    const tick = round.endTick - 50;
    const events = [boundary('start', 'INFERNO_START', tick, 4), boundary('end', 'INFERNO_EXPIRE', tick + 10, 4)];
    const oldEffect = (entityId: number, start: number, endTick: number, x = -30): ReplayRoundVisuals['effects'][number] => ({
      kind: 'FIRE', start: [start, x, 20, 10], endTick,
      recovery: { version: 'grenade-lifetime-recovery@1', source: 'REUSED_ENTITY_ENDPOINT', entityId, observedEndTick: endTick },
    });
    const differentEntity = oldEffect(5, tick, tick + 6);
    const reusedSlot = oldEffect(4, tick + 10, tick + 16);
    const effects = [oldEffect(4, tick - 3, tick + 6, -32), differentEntity, reusedSlot];
    expect(projectReplayVisuals({ ...source, events }, round, { loadouts: [], flights: [], effects })?.effects).toEqual([
      { kind: 'FIRE', start: [tick, -30, 20, 10], endTick: tick + 10 }, differentEntity, reusedSlot,
    ]);
  });

  it('keeps a historical observation when the canonical start lacks a position to display', () => {
    const tick = round.endTick - 50;
    const start = boundary('start', 'DECOY_START', tick, 4);
    const events = [{ ...start, attrs: { ...start.attrs, x: null } }, boundary('end', 'DECOY_EXPIRE', tick + 10, 4)];
    const stored: ReplayRoundVisuals = { loadouts: [], flights: [],
      effects: [{ kind: 'DECOY', start: [tick, -30, 20, 10], endTick: tick + 10 }] };
    expect(projectReplayVisuals({ ...source, events }, round, stored)).toEqual(stored);
  });

  it.each([
    ['INFERNO_START', 'INFERNO_EXPIRE', 'FIRE'],
    ['DECOY_START', 'DECOY_EXPIRE', 'DECOY'],
    ['SMOKE_DETONATE', 'SMOKE_EXPIRE', 'SMOKE'],
  ] as const)('preserves %s until the actual boundary, including the following window if applicable', (startKind, endKind, kind) => {
    const start = boundary('start', startKind, round.endTick - 1, 4);
    const end = boundary('reset', endKind, next.startTick + 2, 4, next.id);
    const match = { ...source, events: [start, end] };
    const expected = [{ kind, start: [start.tick, -30, 20, 10], observedEndTick: end.tick }];
    expect(projectReplayVisuals(match, round, null)?.continuingEffects).toEqual(expected);
    expect(projectReplayVisuals(match, next, null)?.continuingEffects).toEqual(expected);
  });

  it('keeps an unresolved middle-round expiry unknown and retains open effects at confirmed or clipped recording tails', () => {
    const start = boundary('start', 'SMOKE_DETONATE', round.endTick - 32, 4);
    const tail = { ...round, isValid: true, winnerTeamId: source.teams[0]!.id };
    const primaryEvidence = { version: 'primary-demo-evidence@1' as const, sourceVersion: { patch: '14191', fullPackets: null } };
    const capture = { version: 'demo-capture@1' as const, listedEventNames: [], serverCompletedRounds: null };
    expect(projectReplayVisuals({ ...source, events: [start] }, round, null)?.continuingEffects)
      .toEqual([{ kind: 'SMOKE', start: [start.tick, -30, 20, 10], observedEndTick: null, activeThroughTick: start.tick }]);
    for (const matchEnd of [null, { source: 'WIN_PANEL' as const, roundId: tail.id, tick: tail.endTick }]) {
      expect(projectReplayVisuals({ ...source, rounds: [tail], primaryEvidence, capture: { ...capture, matchEnd }, events: [start] }, tail, null)
        ?.continuingEffects).toEqual([{ kind: 'SMOKE', start: [start.tick, -30, 20, 10], observedEndTick: null, activeThroughTick: tail.endTick }]);
    }
  });

  it('preserves a bound post-round death and local role, independent of feature scope', () => {
    const event = { ...boundary('casualty', 'PLAYER_DEATH_NONLIVE', round.endTick, 5),
      context: { phase: 'POST_ROUND' as const, actorTeamId: null, targetTeamId: null, actorSide: null, targetSide: null,
        secondsFromFreezeEnd: null, aliveByTeamId: null, bombState: null, actorEquipmentValue: null, actorMoney: null },
      attrs: { excludedFromLiveFeatures: true },
      localParticipants: { source: 'NATIVE_DEMO_EVENT' as const, targetId: 'native-role' } };
    expect(projectReplayEvents({ ...source, events: [event, event, { ...event, id: 'outside', tick: round.endTick + 1 }] }, round))
      .toEqual([{ id: event.id, tick: event.tick, kind: 'KILL', actorId: null, targetId: 'native-role', assisterId: null }]);
  });
});
