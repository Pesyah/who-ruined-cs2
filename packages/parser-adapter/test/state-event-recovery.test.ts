import { assertMatchRelations, normalizeSnapshot } from '@who-ruined/match-domain';
import { expect, it } from 'vitest';
import { parseDemoMatchSnapshot, toNormalizationInput, validateParsedMatchSnapshotEnvelope, type DemoParserPort } from '../src/index.js';
import { inferEventFields } from '../src/event-field-engine.js';
import { originalEventField } from '../src/event-recovery.js';
import { readStateEventRecovery } from '../src/state-event-recovery.js';

type Row = Record<string, unknown> & { event_name: string; tick: number };
const players = Array.from({ length: 10 }, (_, index) => ({ steamid: `7656119800000100${index}`, team_number: index < 5 ? 2 : 3 }));
const attacker = players[0]!.steamid;
const victim = players[5]!.steamid;
const round: Row[] = [
  { event_name: 'round_prestart', tick: 100 },
  { event_name: 'round_freeze_end', tick: 120 },
  { event_name: 'round_officially_ended', tick: 800 },
];
const state = (steamid: string, tick: number, extra: Record<string, unknown> = {}) => ({
  steamid, tick, entity_id: steamid === attacker ? 101 : 105, is_alive: true,
  team_num: steamid === attacker ? 2 : 3, health: 100, kills_total: 0, deaths_total: 0, ...extra,
});
const source = { matchId: 'm', fileSha256: 'a'.repeat(64), normalizedAt: '2026-01-01T00:00:00Z' };

function read(rows: Row[], samples: Record<string, unknown>[]) {
  const rawEvents = [...round, ...rows].sort((a, b) => a.tick - b.tick);
  const parser: DemoParserPort = {
    parseHeader: () => ({}), parsePlayerInfo: () => players, listGameEvents: () => rawEvents.map(row => row.event_name),
    parseEvents: (_path, names) => rawEvents.filter(row => names.includes(row.event_name)),
    parseTicks: (_path, props, ticks) => props.includes('kills_total') ? samples : (ticks ?? []).flatMap(tick =>
      players.map(({ steamid, team_number }) => ({
        tick, steamid, team_num: team_number, team_rounds_total: tick === 800 && team_number === 3 ? 1 : 0,
        is_alive: true, game_time: tick / 64,
      }))),
  };
  const envelope = parseDemoMatchSnapshot('synthetic.dem', parser);
  const { snapshot } = validateParsedMatchSnapshotEnvelope(JSON.parse(JSON.stringify(envelope)));
  const input = toNormalizationInput({ ...source, snapshot });
  return { snapshot, envelope, input, match: normalizeSnapshot(input) };
}

it('binds a reload to one weapon instance and retains native item IDs', () => {
  const equip = (tick: number, active_weapon: number, item_def_idx: number) => state(attacker, tick, { active_weapon, item_def_idx });
  const { input, match } = read([
    { event_name: 'weapon_reload', tick: 160, user_steamid: attacker },
    { event_name: 'weapon_reload', tick: 260, user_steamid: attacker },
    { event_name: 'weapon_reload', tick: 360, user_steamid: attacker, defindex: 8 },
  ], [equip(159, 901, 7), equip(160, 901, 7), equip(259, 801, 7), equip(260, 802, 7), equip(359, 701, 7), equip(360, 701, 7)]);
  expect(input.events.filter(event => event.name === 'weapon_reload').map(event => event.weaponDefinitionId)).toEqual([7, undefined, 8]);
  expect(match.events.find(event => event.kind === 'WEAPON_RELOAD' && event.tick === 160)).toMatchObject({
    actorId: attacker, attrs: { weaponDefinitionId: 7 }, fieldRecovery: { version: 'event-field-recovery@2',
      fields: [{ field: 'weaponDefinitionId', method: 'ACTIVE_WEAPON_ON_RELOAD' }] },
  });
});

it('recovers the observed spawn side only from one living pawn for the same player', () => {
  const { input } = read([
    { event_name: 'player_spawn', tick: 110, user_steamid: victim },
    { event_name: 'player_spawn', tick: 111 },
    { event_name: 'player_spawn', tick: 112, user_steamid: victim },
    { event_name: 'player_spawn', tick: 113, user_steamid: victim, team: 2 },
  ], [state(victim, 110), state(victim, 111), state(victim, 112), { steamid: victim, tick: 112 }, state(victim, 113)]);
  expect(input.events.filter(event => event.name === 'player_spawn').map(event => event.observedSideNumber)).toEqual([3, undefined, undefined, 2]);
});

it('restores victim HP before an unattributed hit without making up a source or accepting mismatched damage', () => {
  const { input } = read([
    { event_name: 'player_hurt', tick: 150, user_steamid: victim, health: 80, dmg_health: 20 },
    { event_name: 'player_hurt', tick: 151, user_steamid: victim, health: 70, dmg_health: 5 },
  ], [state(victim, 149), state(victim, 150, { health: 80 }), state(victim, 151, { health: 70 })]);
  const [first, second] = input.events.filter(event => event.name === 'player_hurt');
  expect(first).toMatchObject({ healthBefore: 100, healthAfter: 80, attackerPlayerId: null });
  expect(second).toMatchObject({ healthAfter: 70, attackerPlayerId: null });
  expect(second?.healthBefore).toBeUndefined();
});

it('binds lethal HP to a unique native hit and death on the same pawn generation', () => {
  const hit = { event_name: 'player_hurt', tick: 160, user_steamid: victim, attacker_steamid: attacker,
    health: 0, dmg_health: 21, weapon: 'glock' };
  const death = { event_name: 'player_death', tick: 160, user_steamid: victim, attacker_steamid: attacker, weapon: 'glock' };
  const pawn = 'CCSPlayerController.m_hPawn';
  const before = state(victim, 159, { health: 22, [pawn]: 621 });
  const after = state(victim, 160, { health: 0, is_alive: false, deaths_total: 1, [pawn]: 621 });
  const { match } = read([hit, death], [before, after]);
  const result = match.events.find(row => row.kind === 'PLAYER_HURT')!;
  expect(result).toMatchObject({ attrs: { healthBefore: 22, healthAfter: 0, rawHealthDamage: 21 },
    fieldRecovery: { fields: [expect.objectContaining({ method: 'LETHAL_HURT_HP_FROM_PAWN' })] } });
  expect(() => assertMatchRelations(match)).not.toThrow();
  result.attrs.healthBefore = 23;
  expect(() => assertMatchRelations(match)).toThrow('MATCH_RELATIONSHIP_INVALID');
  for (const [events, end] of [
    [[hit, death, { ...hit }], after],
    [[hit, { ...death, attacker_steamid: players[1]!.steamid }], after],
    [[hit, death], { ...after, [pawn]: 622 }],
  ] as const) {
    const invalid = read([...events], [before, end]).input.events.find(row => row.name === 'player_hurt');
    expect(invalid?.healthBefore).toBeUndefined();
  }
});

it('keeps combat observations in budget when the reload stream is unusually dense', () => {
  const rows: Row[] = Array.from({ length: 2100 }, (_, index) => ({
    event_name: 'weapon_reload', tick: 100 + 2 * index, user_steamid: attacker,
  }));
  const combatTick = 5000;
  rows.push({ event_name: 'player_hurt', tick: combatTick, user_steamid: victim, attacker_steamid: attacker,
    health: 0, dmg_health: 21, weapon: 'glock' },
  { event_name: 'player_death', tick: combatTick, user_steamid: victim, attacker_steamid: attacker, weapon: 'glock' });
  const pawn = 'CCSPlayerController.m_hPawn';
  const parser: DemoParserPort = {
    parseEvents: () => [], parseHeader: () => ({}), parsePlayerInfo: () => [], listGameEvents: () => [],
    parseTicks: (_path, _props, ticks) => {
      expect(ticks?.length).toBeLessThanOrEqual(4096);
      expect(ticks).toEqual(expect.arrayContaining([combatTick - 1, combatTick]));
      return [state(victim, combatTick - 1, { health: 22, [pawn]: 621 }),
        state(victim, combatTick, { health: 0, is_alive: false, deaths_total: 1, [pawn]: 621 })];
    },
  };
  const { rules } = readStateEventRecovery('synthetic.dem', parser, rows, [], []);
  const result = inferEventFields((row, field) => originalEventField(rows[row]!, field), rules);
  expect(result?.patches).toContainEqual(expect.objectContaining({ rowIndex: 2100, value: 22,
    proof: expect.objectContaining({ method: 'LETHAL_HURT_HP_FROM_PAWN' }) }));
});

it.each([
  ['m4a1', 'm4a1_silencer', false], ['xm1014', 'xm1014', true],
  ['inferno', 'molotov', false], ['hegrenade', 'hegrenade', false],
] as const)('recovers fatal HP for %s → %s with independently bound pawn and death', (hitWeapon, deathWeapon, multiple) => {
  const earlier = { event_name: 'player_hurt', tick: 160, user_steamid: victim, attacker_steamid: attacker,
    health: 22, dmg_health: 10, weapon: hitWeapon };
  const hit = { ...earlier, health: 0, dmg_health: 21 };
  const death = { event_name: 'player_death', tick: 160, user_steamid: victim, attacker_steamid: attacker, weapon: deathWeapon };
  const pawn = 'CCSPlayerController.m_hPawn';
  const before = state(victim, 159, { health: multiple ? 32 : 22, [pawn]: 621 });
  const after = state(victim, 160, { health: 0, is_alive: false, deaths_total: 1, [pawn]: 621 });
  const { match } = read([...(multiple ? [earlier] : []), hit, death], [before, after]);
  expect(match.events.find(event => event.kind === 'PLAYER_HURT' && event.attrs.healthAfter === 0)).toMatchObject({
    attrs: { healthBefore: 22, weapon: hitWeapon },
  });
  expect(() => assertMatchRelations(match)).not.toThrow();
  if (multiple) {
    const gap = read([{ ...earlier, dmg_health: 4 }, hit, death], [before, after]).match;
    expect(gap.events.find(event => event.kind === 'PLAYER_HURT' && event.attrs.healthAfter === 0)?.attrs.healthBefore)
      .toBeUndefined();
  }
});

it('preserves the native zero when the pawn proves the final one HP was lost', () => {
  const pawn = 'CCSPlayerController.m_hPawn';
  const { match } = read([
    { event_name: 'player_hurt', tick: 160, user_steamid: victim, attacker_steamid: attacker, health: 0,
      dmg_health: 0, weapon: 'hkp2000' },
    { event_name: 'player_death', tick: 160, user_steamid: victim, attacker_steamid: attacker, weapon: 'usp_silencer' },
  ], [state(victim, 159, { health: 1, [pawn]: 621 }),
    state(victim, 160, { health: 0, is_alive: false, deaths_total: 1, [pawn]: 621 })]);
  expect(match.events.find(event => event.kind === 'PLAYER_HURT')).toMatchObject({
    attrs: { healthBefore: 1, healthAfter: 0, rawHealthDamage: 0 },
  });
  expect(() => assertMatchRelations(match)).not.toThrow();
});

it('binds a nonfatal hit to an independent bullet and adjacent HP without overwriting an observed attacker', () => {
  const hit = { event_name: 'player_hurt', tick: 160, user_steamid: victim, health: 80, dmg_health: 20,
    weapon: 'glock', hitgroup: 'generic' };
  const bullet = { event_name: 'bullet_damage', tick: 160, attacker_steamid: attacker, victim_steamid: victim };
  const recordedAttacker = players[1]!.steamid;
  const samples = [state(attacker, 159), state(attacker, 160), state(victim, 159), state(victim, 160, { health: 80 })];
  const { match } = read([hit, bullet], samples);
  expect(match.events.find(event => event.kind === 'PLAYER_HURT')).toMatchObject({
    actorId: attacker, attrs: { healthBefore: 100, hitgroupName: 'generic' },
    fieldRecovery: { fields: expect.arrayContaining([expect.objectContaining({ method: 'BULLET_DAMAGE_AND_HP' })]) },
  });
  for (const [rows, expected] of [
    [[hit, bullet, { ...bullet }], null],
    [[{ ...hit, attacker_steamid: recordedAttacker }, bullet], recordedAttacker],
    [[{ ...hit, weapon: 'planted_c4' }, bullet], null],
  ] as const) {
    expect(read([...rows], samples).match.events.find(event => event.kind === 'PLAYER_HURT')?.actorId).toBe(expected);
  }
});

it('retains the independent weapon and bomb lifecycle streams in the normalized report', () => {
  const { match } = read([
    { event_name: 'item_equip', tick: 200, user_steamid: attacker, defindex: 7, item: 'ak47' },
    { event_name: 'bomb_dropped', tick: 210, user_steamid: attacker, entindex: 83 },
  ], []);
  expect(match.events.filter(event => event.kind === 'ITEM_EQUIP' || event.kind === 'BOMB_DROPPED')).toMatchObject([
    { kind: 'ITEM_EQUIP', actorId: attacker, attrs: { item: 'ak47', weaponDefinitionId: 7 } },
    { kind: 'BOMB_DROPPED', actorId: attacker, attrs: { objectId: 83 } },
  ]);
});

it('propagates a verified attacker from the death into the fatal hit when both original participants are missing', () => {
  const rows: Row[] = [
    { event_name: 'player_hurt', tick: 160, user_steamid: victim, health: 0, weapon: 'glock' },
    { event_name: 'player_death', tick: 160, user_steamid: victim, weapon: 'glock' },
    { event_name: 'bullet_damage', tick: 160, attacker_steamid: attacker, victim_steamid: victim },
  ];
  const samples = [state(attacker, 159), state(attacker, 160, { kills_total: 1 }), state(victim, 159),
    state(victim, 160, { is_alive: false, health: 0, deaths_total: 1 })];
  const { snapshot, input } = read(rows, samples);
  const death = input.events.find(event => event.name === 'player_death')!;
  const hurt = input.events.find(event => event.name === 'player_hurt')!;
  expect(death).toMatchObject({ attackerPlayerId: attacker, healthAfter: 0 });
  expect(hurt).toMatchObject({ attackerPlayerId: attacker, fieldRecovery: { fields: [
    { method: 'LETHAL_HURT_CHAIN', anchors: expect.arrayContaining([expect.objectContaining({ source: 'bullet-damage' })]) },
  ] } });
  expect(snapshot.events.find(row => row.event_name === 'player_death')?.attacker_steamid).toBeUndefined();
  for (const invalid of [rows.slice(0, 2), [...rows, { ...rows[2]! }], [...rows, { ...rows[1]!, user_steamid: attacker }]]) {
    expect(read(invalid, samples).input.events.find(event => event.name === 'player_death')?.attackerPlayerId).toBeNull();
  }
  const original = '76561198000001001';
  const conflicting = [{ ...rows[0]!, attacker_steamid: original }, ...rows.slice(1)];
  const preserved = read(conflicting, samples).input.events;
  expect(preserved.find(event => event.name === 'player_death')?.attackerPlayerId).toBeNull();
  expect(preserved.find(event => event.name === 'player_hurt')?.attackerPlayerId).toBe(original);
});

it('delivers one life-state transition through JSON when a lifecycle event is missing and suppresses near duplicates', () => {
  const hit = { event_name: 'player_hurt', tick: 160, user_steamid: victim, health: 0, weapon: 'glock' };
  const samples = [state(victim, 159), state(victim, 160, { is_alive: false, health: 0, deaths_total: 1 })];
  const missing = read([hit], samples);
  const [synthetic] = missing.match.events.filter(event => event.kind === 'PLAYER_LIFE_STATE');
  expect(synthetic).toMatchObject({ tick: 160, actorId: null, targetId: victim, attrs: { alive: false }, lifeStateRecovery: {
    status: 'RECOVERED', beforeTick: 159, tick: 160, beforeAlive: true, alive: false,
  } });
  expect(missing.match.events.some(event => event.kind === 'PLAYER_DEATH')).toBe(false);
  expect(read([hit, { event_name: 'player_death', user_steamid: victim, tick: 161 }], samples).snapshot.reconstructedLifeStates).toBeUndefined();
  expect(read([hit], [samples[1]!]).snapshot.reconstructedLifeStates).toBeUndefined();
  const reset = read([{ event_name: 'player_death', user_steamid: victim, tick: 160 }], [
    state(victim, 99, { is_alive: false, health: 0 }),
    state(victim, 100, { entity_id: 205 }),
  ]);
  expect(reset.match.events.find(event => event.kind === 'PLAYER_LIFE_STATE')).toMatchObject({
    tick: 100, attrs: { alive: true }, lifeStateRecovery: { beforePawnId: 105, pawnId: 205 },
  });
});

it('rejects new proofs labeled as v1 and rejects nonadjacent synthetic transitions at the child boundary', () => {
  const { envelope } = read([
    { event_name: 'player_hurt', tick: 160, user_steamid: victim, health: 0 },
    { event_name: 'weapon_reload', tick: 260, user_steamid: attacker },
  ], [state(victim, 159), state(victim, 160, { is_alive: false, health: 0, deaths_total: 1 }),
    state(attacker, 259, { active_weapon: 901, item_def_idx: 7 }), state(attacker, 260, { active_weapon: 901, item_def_idx: 7 })]);
  const mislabeled = structuredClone(envelope);
  mislabeled.snapshot.eventFieldRecovery!.version = 'event-field-recovery@1';
  expect(() => validateParsedMatchSnapshotEnvelope(mislabeled)).toThrow();
  const malformed = structuredClone(envelope);
  malformed.snapshot.reconstructedLifeStates![0]!.beforeTick--;
  expect(() => validateParsedMatchSnapshotEnvelope(malformed)).toThrow();
});
