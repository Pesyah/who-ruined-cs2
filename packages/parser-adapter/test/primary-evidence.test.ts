import { expect, it, vi } from 'vitest';
import { assertMatchRelations, normalizeSnapshot } from '@who-ruined/match-domain';
import { parseDemoSnapshot, toNormalizationInput, type DemoParserPort, type UnknownRow } from '../src/index.js';
import { captureBallistics, readDefuseStops, readPurchaseEvidence, wireConnectionRows, withWireDemoEvidence } from '../src/primary-evidence.js';
import type { StateScan } from '../src/state-transition-scanner.js';

const playerId = '76561198000001001';
const purchase = { event_name: 'item_purchase', steamid: BigInt(playerId), item_name: 'High Explosive Grenade',
  cost: 300, inventory_slot: 2, was_sold: false, tick: 20 };

it('recovers one purchase without its primary marker and rejects conflicting acquisitions or wallet updates', () => {
  const native = parser({
    parseEvents: () => { throw new Error('purchase stream unavailable'); },
    parseTicks: (_path, _props, ticks) => (ticks ?? []).map(tick => ({
      tick, steamid: playerId, entity_id: 50, 'CCSPlayerController.m_hPawn': 32050,
      balance: tick === 19 || tick === 39 ? 600 : 300, cash_spent_this_round: tick === 20 ? 300 : 0,
      inventory: tick === 20 || tick === 40 ? ['HE Grenade'] : [],
    })),
  });
  const a = { tick: 20, playerId, item: 'HE Grenade', inferredFrom: 'INVENTORY_AND_WALLET' as const };
  expect(readPurchaseEvidence(native, 'synthetic.dem', [a, { ...a, tick: 40 }]))
    .toMatchObject([{ tick: 20, status: 'CONFIRMED', cost: 300, inferredFrom: 'INVENTORY_AND_WALLET' }]);
  expect(readPurchaseEvidence(native, 'synthetic.dem', [a, { ...a, item: 'Flashbang' }])).toEqual([]);
});

it('projects separate local participants and binds their observed combat roles without Steam IDs', () => {
  const target = '76561198000001002';
  const rawPlayers = [{ steamid: playerId, team_number: 2 }, { steamid: target, team_number: 3 }];
  const events = [
    { event_name: 'round_start', tick: 100 }, { event_name: 'round_freeze_end', tick: 120 },
    { event_name: 'player_hurt', tick: 150, user_steamid: target, weapon: 'ak47', health: 70, dmg_health: 30 },
    { event_name: 'bot_takeover', tick: 160, user_steamid: playerId },
    { event_name: 'round_end', tick: 200 },
  ];
  const snapshot = withWireDemoEvidence({
    header: { map_name: 'de_test' }, players: rawPlayers, eventNames: events.map(row => row.event_name), events,
    ticks: [120, 200].flatMap(tick => rawPlayers.map(row => ({
      steamid: row.steamid, team_num: row.team_number, team_rounds_total: tick === 200 && row.team_number === 2 ? 1 : 0,
      tick, game_time: tick / 64, is_alive: true,
    }))),
  }, {
    source: 'demoinfocs@6.0.0-rc.2', connections: [], infernos: [], refundObservations: [],
    localParticipants: [
      { id: 'local_21_1', name: 'Same bot name', side: 2, teammateSteamId: playerId, liveStarts: [120] },
      { id: 'local_21_2', name: 'Same bot name', side: 2, teammateSteamId: playerId },
    ],
    participantEvents: [
      { eventName: 'player_hurt', tick: 150, actorId: 'local_21_1', targetId: target, fields: { weapon: 'ak47' } },
      { eventName: 'bot_takeover', tick: 160, actorId: playerId, targetId: 'local_21_1', fields: {} },
      { eventName: 'weapon_fire', tick: 180, actorId: 'local_21_2', fields: { weapon: 'ak47' } },
    ],
  });
  const match = normalizeSnapshot(toNormalizationInput({ matchId: 'm', fileSha256: '1'.repeat(64), snapshot }));
  expect(match.players.filter(row => row.steamId === null).map(row => row.id)).toEqual(['local_21_1', 'local_21_2']);
  expect(match.qualityIssues.map(row => row.code)).not.toContain('PLAYER_IDENTITY_UNVERIFIED');
  expect(match.rounds[0]?.liveStartPlayerIds).toContain('local_21_1');
  expect(match.events.find(event => event.kind === 'PLAYER_HURT')).toMatchObject({ actorId: 'local_21_1', targetId: target });
  expect(match.events.find(event => event.kind === 'BOT_TAKEOVER')).toMatchObject({ actorId: playerId, targetId: 'local_21_1' });
  expect(match.events.find(event => event.kind === 'WEAPON_FIRE')).toMatchObject({ actorId: 'local_21_2' });
  expect(() => assertMatchRelations(match)).not.toThrow();
});

function parser(overrides: Partial<DemoParserPort> = {}): DemoParserPort {
  return {
    parseHeader: () => ({ demo_version_name: 'valve_demo_2' }),
    parsePlayerInfo: () => [{ steamid: playerId }],
    listGameEvents: () => [],
    parseEvents: () => [],
    parseTicks: () => [],
    ...overrides,
  };
}

it('requests derived purchases independently and distinguishes a purchase, an unresolved sale and a conflicting marker', () => {
  const native = parser({
    parseEvents: vi.fn((_path: string, names: string[]) => names.includes('item_purchase')
      ? [purchase, { ...purchase, tick: 30, was_sold: true }, { ...purchase, tick: 40, was_sold: true, item_name: 'Kevlar Vest' },
        { ...purchase, tick: 50 }, { ...purchase, tick: 50 }] : []),
    parseTicks: (_path, _props, ticks) => (ticks ?? []).map(tick => ({
      tick, steamid: playerId, entity_id: 50, balance: tick === 19 ? 450 : 150,
      cash_spent_this_round: tick === 19 ? 3900 : 4200, inventory: tick === 19 ? [] : ['HE Grenade'],
    })),
  });
  const snapshot = withWireDemoEvidence(parseDemoSnapshot('synthetic.dem', native), {
    source: 'demoinfocs@6.0.0-rc.2', connections: [], infernos: [],
    refundObservations: [{ tick: 40, playerId, item: 'MP7', entityId: 300 }],
  });
  expect(native.parseEvents).toHaveBeenCalledWith('synthetic.dem', ['item_purchase']);
  expect(snapshot.eventNames).not.toContain('item_purchase');
  expect(snapshot.primaryEvidence?.purchases?.map(row => row.status))
    .toEqual(['CONFIRMED', 'SOLD_MARKER', 'CONFLICTING_SOLD_MARKER', 'UNRESOLVED', 'UNRESOLVED']);
  expect(snapshot.primaryEvidence?.purchases?.[0])
    .toMatchObject({ tick: 20, playerId, cost: 300, inventorySlot: 2, balanceDelta: -300, spentDelta: 300, inventoryDelta: 1 });
});

it('retains the original purchase of an item later sold and verifies equipment outside the weapon inventory', () => {
  const native = parser({
    parseEvents: (_path, names) => names.includes('item_purchase') ? [
      { ...purchase, was_sold: true },
      { ...purchase, tick: 40, cost: 1000, item_name: 'Kevlar & Helmet', was_sold: true },
      { ...purchase, tick: 60, was_sold: true },
    ] : [],
    parseTicks: (_path, _props, ticks) => (ticks ?? []).map(tick => ({
      tick, steamid: playerId, entity_id: 50, 'CCSPlayerController.m_hPawn': 16384,
      balance: ({ 19: 1200, 20: 900, 39: 1200, 40: 200, 59: 900, 60: 1200 } as Record<number, number>)[tick],
      cash_spent_this_round: ({ 19: 0, 20: 300, 39: 0, 40: 1000, 59: 300, 60: 0 } as Record<number, number>)[tick],
      inventory: tick === 20 || tick === 59 ? ['HE Grenade'] : [],
      armor_value: tick === 40 ? 100 : 0, has_helmet: tick === 40,
    })),
  });
  const snapshot = parseDemoSnapshot('synthetic.dem', native);
  expect(snapshot.primaryEvidence?.purchases).toMatchObject([
    { status: 'CONFIRMED', wasSold: true, inventoryDelta: 1 },
    { status: 'CONFIRMED', wasSold: true, inventoryDelta: 0, equipmentChange: { field: 'HELMET', before: false, after: true } },
    { status: 'SOLD_MARKER', wasSold: true, inventoryDelta: -1 },
  ]);
  const refund = { tick: 60, playerId, item: 'HE Grenade', entityId: 300 };
  const wire = { source: 'demoinfocs@6.0.0-rc.2' as const, connections: [], infernos: [] };
  expect(withWireDemoEvidence(snapshot, { ...wire, refundObservations: [refund] }).primaryEvidence?.purchases?.[2])
    .toMatchObject({ status: 'REFUND_CONFIRMED', balanceDelta: 300, spentDelta: -300, inventoryDelta: -1 });
  expect(withWireDemoEvidence(snapshot, { ...wire, refundObservations: [refund, refund] }).primaryEvidence?.purchases?.[2]?.status)
    .toBe('SOLD_MARKER');
});

it('preserves typed observations in source order without merging same-tick hits or inferring attacker identities', () => {
  const hit = { event_name: 'bullet_damage', tick: 45, num_penetrations: 1, attack_tick_count: 600, attack_tick_frac: 0.125 };
  const result = captureBallistics([hit, { ...hit, num_penetrations: 0, render_tick_count: 504, no_scope: true,
    attacker_steamid: Number(playerId) }], [], [{ event_name: 'weapon_zoom', tick: 40, user_steamid: playerId }]);
  expect(result).toEqual([
    { eventName: 'bullet_damage', rowIndex: 0, tick: 45, actorId: null, targetId: null,
      fields: { num_penetrations: 1, attack_tick_count: 600, attack_tick_frac: 0.125 } },
    { eventName: 'bullet_damage', rowIndex: 1, tick: 45, actorId: null, targetId: null,
      fields: { num_penetrations: 0, attack_tick_count: 600, attack_tick_frac: 0.125, render_tick_count: 504, no_scope: true } },
    { eventName: 'weapon_zoom', rowIndex: 0, tick: 40, actorId: playerId, targetId: null, fields: {} },
  ]);
});

it('projects only new wire connections with roster identity and a subsequent full connection', () => {
  const snapshot = parseDemoSnapshot('synthetic.dem', parser());
  snapshot.events.push(
    { event_name: 'player_connect', tick: 10, user_steamid: playerId },
    { event_name: 'player_connect_full', tick: 20, user_steamid: playerId },
    { event_name: 'player_connect_full', tick: 60, user_steamid: playerId },
  );
  const connected = withWireDemoEvidence(snapshot, { source: 'demoinfocs@6.0.0-rc.2', infernos: [], refundObservations: [],
    connections: [10, 40, 100].map((tick, rowIndex) => ({ tick, rowIndex, playerId, eventName: 'player_connect', serverTick: 500 + tick })),
  });
  expect(wireConnectionRows(connected)).toEqual([
    { event_name: 'player_connect', tick: 40, user_steamid: playerId, wire_row_index: 1, wire_full_tick: 60 },
  ]);
});

it('closes only the observed defuse attempt, with a bound and no invented terminal event', () => {
  const events: UnknownRow[] = [
    { event_name: 'bomb_planted', tick: 100 },
    { event_name: 'bomb_begindefuse', tick: 120, user_steamid: playerId },
  ];
  const scan: StateScan = {
    report: { version: 'state-reconstruction@1', coverage: 'PARTIAL', coarseTicks: 1, fineTicks: 0,
      suspiciousIntervals: 1, exactTransitions: 0, estimates: [], actions: [],
      transitions: [{ id: 'transition', field: 'DEFUSING', playerId, pawnId: 33, before: true, after: false,
        afterTick: 130, throughTick: 140, certainty: 'BOUNDED_INTERVAL', source: 'DEMOPARSER_ENTITY_SNAPSHOTS' }] },
    exact: [], coverage: { covers: () => false, coversFire: () => false }, killChanges: [],
  };
  const samples = (changedPawn: boolean) => parser({
    parseTicks: () => [120, 130, 134, 139, 140].map(tick => ({
      tick, steamid: playerId, entity_id: 33, 'CCSPlayerController.m_hPawn': changedPawn && tick >= 139 ? 2081 : 1057,
      is_defusing: tick <= 134, is_bomb_planted: true, is_alive: true,
    })),
  });
  expect(readDefuseStops(samples(false), 'synthetic.dem', events, scan)).toEqual([
    { playerId, pawnHandle: 1057, plantTick: 100, beginTick: 120, lastActiveTick: 134, firstInactiveTick: 139 },
  ]);
  expect(readDefuseStops(samples(true), 'synthetic.dem', events, scan)).toEqual([]);
  expect(readDefuseStops(samples(false), 'synthetic.dem', [...events, { event_name: 'bomb_defused', tick: 139 }], scan)).toEqual([]);
  expect(readDefuseStops(samples(false), 'synthetic.dem', [...events,
    { event_name: 'bomb_begindefuse', tick: 138, user_steamid: playerId }], scan)).toEqual([]);
});
