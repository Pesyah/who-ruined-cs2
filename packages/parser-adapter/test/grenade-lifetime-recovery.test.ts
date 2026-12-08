import { expect, it } from 'vitest';
import { type DemoParserPort } from '../src/index.js';
import { readReplayGrenades } from '../src/replay-grenades.js';
import { parseDemoReplaySnapshot } from '../src/replay-sampling.js';

const start = (tick: number, x: number, entityid = 7) => ({ event_name: 'smokegrenade_detonate', tick, x, y: 1, z: 1, entityid, user_steamid: 'owner' });
const end = (tick: number, x: number, entityid = 7) => ({ ...start(tick, x, entityid), event_name: 'smokegrenade_expired' });
const parser = (events: ReturnType<typeof start>[]): DemoParserPort => ({
  parseHeader: () => ({}), parsePlayerInfo: () => [], parseTicks: () => [],
  listGameEvents: () => ['smokegrenade_detonate', 'smokegrenade_expired'], parseEvents: () => events,
  parseGrenades: () => { throw new Error('test optional trajectory failure'); },
});

it('recovers the unique latest endpoint despite reused IDs and an unavailable projectile read', () => {
  const result = readReplayGrenades('synthetic.dem', parser([start(100, 1), start(200, 2), end(250, 2)]), 64);
  expect(result).toEqual({ flights: [], effects: [{ kind: 'SMOKE', start: [200, 2, 1, 1], endTick: 250,
    recovery: { version: 'grenade-lifetime-recovery@1', source: 'REUSED_ENTITY_ENDPOINT', entityId: 7, observedEndTick: 250 } }] });
});

it('ends an ownerless inferno at the bound extinguish event rather than its later expiry', () => {
  const origin = { entityid: 44, x: 110, y: 120, z: 15 };
  const rows = [
    { event_name: 'inferno_startburn', tick: 100, ...origin },
    { event_name: 'inferno_extinguish', tick: 150, ...origin },
    { event_name: 'inferno_expire', tick: 420, ...origin },
    { event_name: 'inferno_startburn', tick: 500, ...origin },
    { event_name: 'inferno_expire', tick: 700, ...origin },
  ];
  const native: DemoParserPort = { ...parser([]), listGameEvents: () => rows.map(row => row.event_name), parseEvents: () => rows };
  expect(readReplayGrenades('synthetic.dem', native, 64)?.effects).toEqual([
    { kind: 'FIRE', start: [100, 110, 120, 15], endTick: 150 },
    { kind: 'FIRE', start: [500, 110, 120, 15], endTick: 700 },
  ]);
});
it('preserves ordinary pairs and refuses indistinguishable or contradictory reused endpoints', () => {
  const result = readReplayGrenades('synthetic.dem', parser([
    start(100, 1), start(200, 1), end(250, 1),
    start(110, 1, 8), start(210, 2, 8), end(260, 1, 8),
    start(112, 6, 9), end(216, 6, 9),
  ]), 64);
  expect(result?.effects).toEqual([{ kind: 'SMOKE', start: [112, 6, 1, 1], endTick: 216 }]);
});

it('provides a round-reset proof only when a matching stationary smoke disappears at the reset', () => {
  const rounds = [
    { id: 'one', ordinal: 1, startTick: 50, freezeEndTick: 100, endTick: 300 },
    { id: 'two', ordinal: 2, startTick: 301, freezeEndTick: 380, endTick: 580 },
  ];
  const eventRows = [start(200, 1), { event_name: 'round_officially_ended', tick: 300 }, { event_name: 'round_prestart', tick: 300 }];
  const sample = (tick: number) => ({ tick, grenade_entity_id: 7, grenade_type: 'CSmokeGrenadeProjectile',
    steamid: 'owner', x: 1.01, y: 1, z: 1 });
  const source = (samples: ReturnType<typeof sample>[], expiry: boolean): DemoParserPort => ({
    ...parser([]),
    listGameEvents: () => [...eventRows.map(row => row.event_name), ...(expiry ? ['smokegrenade_expired'] : [])],
    parseEvents: () => [...eventRows, ...(expiry ? [end(299, 1)] : [])],
    parseGrenades: () => samples,
  });
  const stationary = [sample(298), sample(299)];
  expect(readReplayGrenades('synthetic.dem', source(stationary, false), 64, rounds)?.smokeRoundResets).toMatchObject([
    { startTick: 200, lastObservedTick: 299, resetTick: 300, entityId: 7 },
  ]);
  expect(readReplayGrenades('synthetic.dem', source([...stationary, sample(300)], false), 64, rounds)?.smokeRoundResets).toBeUndefined();
  expect(readReplayGrenades('synthetic.dem', source(stationary, true), 64, rounds)?.smokeRoundResets).toBeUndefined();
  const noPositions = source(stationary, false);
  const individuallyRead: DemoParserPort = { ...noPositions,
    parseTicks: () => { throw new Error('test position decoder failure'); },
    parseEvents: (_path, names) => {
      if (names.length > 1) throw new Error('test grouped-events failure');
      return eventRows.filter(row => row.event_name === names[0]);
    },
  };
  expect(parseDemoReplaySnapshot('synthetic.dem', { sampleRateHz: 4, tickRate: 64, rounds }, individuallyRead))
    .toMatchObject({ rows: [], grenades: { smokeRoundResets: [{ entityId: 7, resetTick: 300 }] } });
});
