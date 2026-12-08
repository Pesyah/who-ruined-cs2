import { normalizeSnapshot } from '@who-ruined/match-domain';
import { expect, it } from 'vitest';
import { eventAnchor, inferEventFields, type EventFieldRule } from '../src/event-field-engine.js';
import { parseDemoMatchSnapshot, toNormalizationInput, validateParsedMatchSnapshotEnvelope, type DemoParserPort } from '../src/index.js';

const players = Array.from({ length: 10 }, (_, index) => ({ steamid: `7656119800000100${index}`, team_number: index < 5 ? 2 : 3 }));
const attacker = players[0]!.steamid;
const defuser = players[5]!.steamid;
const path = 'synthetic.dem';
type Row = Record<string, unknown> & { event_name: string; tick: number };

function read(rows: Row[], defusingSamples: Record<string, unknown>[] = []) {
  const parser: DemoParserPort = {
    parseHeader: () => ({}), parsePlayerInfo: () => players, listGameEvents: () => rows.map(row => row.event_name),
    parseEvents: (_path, names) => rows.filter(row => names.includes(row.event_name)),
    parseTicks: (_path, props, ticks) => props.includes('is_defusing') ? defusingSamples : (ticks ?? []).flatMap(tick =>
      players.map(({ steamid, team_number }) => ({
        tick, steamid, team_num: team_number, team_rounds_total: tick === 800 && team_number === 3 ? 1 : 0,
        is_alive: true, game_time: tick / 64,
      }))),
  };
  const envelope = parseDemoMatchSnapshot(path, parser);
  const { snapshot } = validateParsedMatchSnapshotEnvelope(JSON.parse(JSON.stringify(envelope)));
  const input = toNormalizationInput({ matchId: 'm', fileSha256: 'a'.repeat(64), snapshot });
  return { snapshot, envelope, input };
}

it('propagates facts and retracts descendants when a later competing claim contradicts their source', () => {
  const link = (source: number, target: number): EventFieldRule => function* (get) {
    const fact = get(source, 'site');
    if (fact) yield { rowIndex: target, field: 'site', value: fact.value, method: 'PLANTED_BOMB_LIFECYCLE', from: [fact] };
  };
  const original = (row: number) => row === 0 ? '41' : row === 4 ? '42' : null;
  const result = inferEventFields(original, [link(0, 1), link(1, 2), link(4, 3), link(3, 5), link(5, 1), link(2, 1)]);
  expect(result?.patches.map(patch => [patch.rowIndex, patch.value])).toEqual([[3, '42'], [5, '42']]);
  expect(result?.conflicts).toEqual([{ rowIndex: 1, conflict: { field: 'site', anchors: [eventAnchor(4), eventAnchor(0)] } }]);
});

it('propagates the projectile owner in both directions and binds the exact flash location through the parser envelope', () => {
  const rows: Row[] = [
    { event_name: 'round_prestart', tick: 100 },
    { event_name: 'round_freeze_end', tick: 120 },
    { event_name: 'flashbang_detonate', tick: 160, entityid: 20, x: 1, y: 0, z: -5, user_steamid: attacker },
    { event_name: 'player_blind', tick: 160, entityid: 20, user_steamid: defuser, blind_duration: 1.25, attacker_steamid: null },
    { event_name: 'player_blind', tick: 161, entityid: 20, user_steamid: defuser, blind_duration: 0.9 },
    { event_name: 'flashbang_detonate', tick: 170, entityid: 20, x: 6, y: 7, z: 8 },
    { event_name: 'player_blind', tick: 170, entityid: 20, user_steamid: defuser, blind_duration: 2, attacker_steamid: attacker },
    { event_name: 'round_officially_ended', tick: 800 },
  ];
  const { input, snapshot, envelope } = read(rows);
  expect(snapshot.events).toEqual(rows);
  expect(input.events[3]).toMatchObject({ attackerPlayerId: attacker, blindDuration: 1.25, flashOrigin: [1, 0, -5] });
  expect(input.events[4]).toMatchObject({ attackerPlayerId: null, blindDuration: 0.9 });
  expect(input.events[4]?.flashOrigin).toBeUndefined();
  expect(input.events[5]?.actorPlayerId).toBe(attacker);
  expect(input.events[6]?.flashOrigin).toEqual([6, 7, 8]);
  const match = normalizeSnapshot(input);
  expect(match.events.find(event => event.source.rowIndex === 3)).toMatchObject({
    actorId: attacker, attrs: { flashOriginX: 1, flashOriginY: 0, flashOriginZ: -5 },
    fieldRecovery: { version: 'event-field-recovery@1', fields: [{ field: 'attackerPlayerId' }, { field: 'flashOrigin' }] },
  });
  const originalRowPatch = snapshot.eventFieldRecovery!.patches[0]!;
  const tampered = { ...originalRowPatch, rowIndex: 6 };
  expect(() => toNormalizationInput({
    matchId: 'm', fileSha256: 'a'.repeat(64),
    snapshot: { ...snapshot, eventFieldRecovery: { ...snapshot.eventFieldRecovery!, patches: [tampered] } },
  })).toThrow(/does not bind/u);
  const invalidEnvelope = structuredClone(envelope);
  Object.assign(invalidEnvelope.snapshot.eventFieldRecovery!.patches[0]!.proof, { status: 'ESTIMATED' });
  expect(() => validateParsedMatchSnapshotEnvelope(invalidEnvelope)).toThrow();
});

it('preserves contradictory original flash owners and leaves the origin unresolved', () => {
  const { input, snapshot } = read([
    { event_name: 'flashbang_detonate', tick: 160, entityid: 20, x: 1, y: 2, z: 3, user_steamid: attacker },
    { event_name: 'player_blind', tick: 160, entityid: 20, attacker_steamid: defuser, blind_duration: 1.25 },
    { event_name: 'player_blind', tick: 160, entityid: 20, attacker_steamid: null, blind_duration: 2 },
  ]);
  expect(input.events.map(event => [event.actorPlayerId, event.flashOrigin])).toEqual([
    [attacker, undefined], [defuser, undefined], [null, undefined],
  ]);
  expect(snapshot.eventFieldRecovery?.conflicts.map(entry => entry.rowIndex).sort()).toEqual([0, 1, 2]);
});

it('carries site backward through plant and forward into defuse attempts only inside the same observed lifecycle', () => {
  const { input } = read([
    { event_name: 'round_freeze_end', tick: 120 },
    { event_name: 'bomb_planted', tick: 130, c4: -510 },
    { event_name: 'bomb_begindefuse', tick: 160, haskit: false },
    { event_name: 'bomb_defused', tick: 770, c4: -510, site: 41 },
    { event_name: 'bomb_begindefuse', tick: 780, haskit: true },
    { event_name: 'round_officially_ended', tick: 800 },
    { event_name: 'round_freeze_end', tick: 900 },
    { event_name: 'bomb_planted', tick: 930, c4: -510, site: 42 },
    { event_name: 'bomb_begindefuse', tick: 960, c4: -530 },
    { event_name: 'round_officially_ended', tick: 1000 },
  ]);
  expect(input.events[1]?.site).toBe('41');
  expect(input.events[2]).toMatchObject({ site: '41', objectId: -510, hasKit: false });
  expect(input.events[2]?.fieldRecovery?.fields).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: 'site',
      anchors: [eventAnchor(3), { source: 'round-window', afterTick: 120, throughTick: 800 }, eventAnchor(1)] }),
    expect.objectContaining({ field: 'objectId',
      anchors: [eventAnchor(1), { source: 'round-window', afterTick: 120, throughTick: 800 }] }),
  ]));
  expect(input.events[4]?.site).toBeNull();
  expect(input.events[4]?.objectId).toBeUndefined();
  expect(input.events[8]?.site).toBeNull();
});

it('uses the defuse source to bind a missing planted object and excludes a carried C4 from the episode', () => {
  const { input } = read([
    { event_name: 'round_freeze_end', tick: 120 },
    { event_name: 'bomb_dropped', tick: 125, entindex: 45, user_steamid: attacker },
    { event_name: 'bomb_planted', tick: 130, user_steamid: attacker, site: 41 },
    { event_name: 'bomb_defused', tick: 160, c4: -510, user_steamid: defuser, site: 41 },
    { event_name: 'round_officially_ended', tick: 800 },
  ]);
  expect(input.events[1]?.objectId).toBe(45);
  expect(input.events[2]).toMatchObject({ objectId: -510, fieldRecovery: {
    version: 'event-field-recovery@2', fields: [{ field: 'objectId', method: 'PLANTED_BOMB_LIFECYCLE',
      anchors: [eventAnchor(3), { source: 'round-window', afterTick: 120, throughTick: 800 }] }],
  } });
});

it('recovers confirmed kit absence and rejects duplicate or nonadjacent player observations', () => {
  const events = [
    { event_name: 'bomb_defused', tick: 160, user_steamid: defuser },
    { event_name: 'bomb_defused', tick: 260, user_steamid: defuser },
    { event_name: 'bomb_defused', tick: 360, user_steamid: defuser },
  ];
  const state = (tick: number, defusing: boolean) => ({ tick, steamid: defuser, team_num: 3, is_alive: true, has_defuser: false, is_defusing: defusing });
  const { input } = read(events, [state(159, true), state(160, false), state(259, true), state(259, true), state(260, false), state(358, true), state(360, false)]);
  expect(input.events.map(event => event.hasKit)).toEqual([false, null, null]);
  expect(input.events[0]?.fieldRecovery?.fields[0]?.method).toBe('DEFUSER_ENTITY_TRANSITION');
});
