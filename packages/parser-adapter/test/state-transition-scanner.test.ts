import { assertMatchRelations, normalizeSnapshot, stateReconstructionSchema, type ServerCounters } from '@who-ruined/match-domain';
import { expect, it, vi } from 'vitest';
import { parseDemoMatchSnapshot, toNormalizationInput, validateParsedMatchSnapshotEnvelope, type DemoParserPort, type UnknownRow } from '../src/index.js';
import { reconstructScannedActions } from '../src/scanned-action-recovery.js';
import { scanStateTransitions } from '../src/state-transition-scanner.js';

const players = Array.from({ length: 10 }, (_, index) => ({ steamid: `7656119800000100${index}`, team_number: index < 5 ? 2 : 3 }));
const shooter = players[0]!.steamid;
const victim = players[5]!.steamid;
const baseline = [
  { event_name: 'round_prestart', tick: 80 },
  { event_name: 'round_freeze_end', tick: 96 },
  { event_name: 'round_officially_ended', tick: 192 },
];
const clock = [{ tick: 96, game_time: 1.5 }, { tick: 192, game_time: 3 }];
const shot = { event_name: 'fire_bullets', user_steamid: shooter, tick: 110, item_def_index: 7, weapon_id: 705 };
const bullet = { event_name: 'bullet_damage', victim_steamid: victim, attacker_steamid: shooter, tick: 110 };

function frame(id: string, tick: number) {
  const firing = tick >= 110;
  const victimFrame = id === victim;
  return {
    tick, steamid: id, entity_id: victimFrame ? 41 : 31, team_num: victimFrame ? 3 : 2,
    is_alive: true, deaths_total: 0, health: firing && victimFrame ? 55 : 100, armor_value: firing && victimFrame ? 80 : 100,
    active_weapon: 705, item_def_idx: 7, active_weapon_ammo: firing && !victimFrame ? 29 : 30,
    inventory: firing && victimFrame ? ['Flashbang'] : ['Flashbang', 'Smoke Grenade'],
    is_scoped: firing && victimFrame, flash_duration: 0, is_defusing: false,
  };
}

function harness(events: UnknownRow[] = [], protocol: UnknownRow[] = [shot], mutate = (row: ReturnType<typeof frame>) => row) {
  const rows = [...baseline, ...events, ...protocol].sort((a, b) => Number(a.tick) - Number(b.tick));
  const parser: DemoParserPort = {
    parseHeader: () => ({ demo_version_name: 'valve_demo_2' }),
    parsePlayerInfo: () => players,
    listGameEvents: () => [...new Set(rows.map(row => String(row.event_name)))],
    parseEvents: vi.fn<DemoParserPort['parseEvents']>((_path, names) => rows.filter(row => names.includes(String(row.event_name)))),
    parseTicks: vi.fn<DemoParserPort['parseTicks']>((_path, props, ticks) => (ticks ?? []).flatMap<UnknownRow>(tick => props.includes('is_scoped')
      ? [mutate(frame(shooter, tick)), mutate(frame(victim, tick))]
      : players.map(player => ({
        tick, steamid: player.steamid, team_num: player.team_number,
        team_rounds_total: tick === 192 && player.team_number === 3 ? 1 : 0,
        is_alive: true, game_time: tick / 64,
      })))),
  };
  return parser;
}

function scan(parser: DemoParserPort, events: UnknownRow[] = baseline, fineTickLimit?: number) {
  const result = scanStateTransitions({ path: 'synthetic.dem', parser, events, rawTicks: clock, observedRounds: [], actions: [],
    ...(fineTickLimit === undefined ? {} : { fineTickLimit }) });
  if (!result) throw new Error('Expected sampled state');
  return result;
}

it('finds an exact HP loss at an unanchored tick and refines only the changed interval', () => {
  const parser = harness([], []);
  const result = scan(parser);
  expect(parser.parseTicks).toHaveBeenNthCalledWith(1, 'synthetic.dem', expect.any(Array), [96, 128, 160, 192]);
  expect(parser.parseTicks).toHaveBeenNthCalledWith(2, 'synthetic.dem', expect.any(Array), Array.from({ length: 31 }, (_, index) => 97 + index));
  expect(result.report.transitions).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: 'HEALTH', before: 100, after: 55, afterTick: 109, throughTick: 110, certainty: 'EXACT_TICK' }),
    expect.objectContaining({ field: 'ARMOR', before: 100, after: 80 }),
    expect.objectContaining({ field: 'INVENTORY', before: ['Flashbang', 'Smoke Grenade'], after: ['Flashbang'] }),
  ]));
  expect(result.report.estimates).toEqual([]);
});

it('preserves a packet-local kill increment on the coarse boundary when no other property changes', () => {
  const parser = harness([], [], row => ({ ...frame(row.steamid, 96), tick: row.tick,
    kills_total: row.steamid === shooter && row.tick >= 128 ? 1 : 0 }));
  const zero: ServerCounters = { kills: 0, deaths: 0, assists: 0, headshotKills: 0, damage: null,
    utilityDamage: null, enemiesFlashed: null };
  const scanned = scanStateTransitions({ path: 'synthetic.dem', parser, events: baseline, rawTicks: clock, observedRounds: [],
    actions: [], serverRounds: [{ ordinal: 1, beforeTick: 95, endTick: 192, matchEnded: true,
      players: players.map(player => ({ playerId: player.steamid, side: player.team_number === 2 ? 2 : 3, start: zero,
        end: { ...zero, kills: Number(player.steamid === shooter) } })) }] });
  expect(parser.parseTicks).toHaveBeenNthCalledWith(1, 'synthetic.dem', expect.arrayContaining(['kills_total']), [96, 128, 160, 192]);
  expect(scanned?.killChanges).toEqual([{ playerId: shooter, tick: 128, increment: 1 }]);
});

it('keeps bounded observations and estimates separate under budget exhaustion', () => {
  const parser = harness([], [], row => ({ ...row, active_weapon: row.tick >= 110 ? 999 : 705 }));
  const result = scan(parser, baseline, 0).report;
  expect(parser.parseTicks).toHaveBeenCalledTimes(1);
  expect(result.coverage).toBe('PARTIAL');
  expect(result.limits?.skippedRefinements).toBeGreaterThan(0);
  expect(result.transitions).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: 'HEALTH', certainty: 'BOUNDED_INTERVAL', afterTick: 96, throughTick: 128 }),
    expect.objectContaining({ field: 'ACTIVE_WEAPON', before: 705, after: 999 }),
  ]));
  expect(result.transitions.some(row => row.field === 'CLIP_AMMO')).toBe(false);
  expect(result.estimates).toContainEqual(expect.objectContaining({ status: 'ESTIMATED', estimatedTick: 112 }));
  expect(result.actions).toEqual([]);
  expect(() => stateReconstructionSchema.parse({
    ...result, estimates: [{ ...result.estimates[0], estimatedTick: 128 }],
  })).toThrow();
});

it('preserves local native flash and plant roles even when the roster has no verified team', () => {
  const parser = harness([
    { event_name: 'player_blind', tick: 110, user_steamid: victim, attacker_steamid: shooter, blind_duration: 1.5 },
    { event_name: 'bomb_planted', tick: 160, user_steamid: shooter, site: 1 },
  ], []);
  parser.parsePlayerInfo = () => players.map(row => ({ steamid: row.steamid }));
  const { snapshot } = parseDemoMatchSnapshot('synthetic.dem', parser);
  const match = normalizeSnapshot(toNormalizationInput({ matchId: 'm', fileSha256: 'a'.repeat(64), snapshot }));
  expect(match.players).toEqual([]);
  expect(match.events).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'PLAYER_BLIND', actorId: null, targetId: null,
      localParticipants: { source: 'NATIVE_DEMO_EVENT', actorId: shooter, targetId: victim } }),
    expect.objectContaining({ kind: 'BOMB_PLANTED', actorId: null,
      localParticipants: { source: 'NATIVE_DEMO_EVENT', actorId: shooter } }),
  ]));
  expect(() => assertMatchRelations(match)).not.toThrow();
});

it('uses a discovered ammo change and protocol evidence to infer discharge, then bullet impact', () => {
  const parser = harness([bullet]);
  const result = reconstructScannedActions(scan(parser), 'synthetic.dem', parser, [bullet], true, true);
  expect(result.actions).toMatchObject([
    { kind: 'WEAPON_DISCHARGE', actorId: shooter, targetId: null, tick: 110, weaponDefinitionId: 7 },
    { kind: 'BULLET_IMPACT', actorId: shooter, targetId: victim, tick: 110, weaponDefinitionId: 7 },
  ]);
  expect(result.actions[1]?.anchors[0]).toBe(result.actions[0]?.anchors[0]);
  stateReconstructionSchema.parse(result);
  const wrong = harness([bullet], [{ ...shot, weapon_id: 700 }]);
  const duplicate = harness([bullet], [shot, { ...shot }]);
  for (const parser of [wrong, duplicate]) {
    expect(reconstructScannedActions(scan(parser), 'synthetic.dem', parser, [bullet], true, true).actions).toEqual([]);
  }
});

it('catches a life-state transition without a death anchor and leaves the attacker unknown', () => {
  const parser = harness([], [], row => row.steamid === victim && row.tick >= 110 ? { ...row, is_alive: false, deaths_total: 1, health: 0 } : row);
  const { snapshot } = parseDemoMatchSnapshot('synthetic.dem', parser);
  const input = toNormalizationInput({ matchId: 'm', fileSha256: 'a'.repeat(64), snapshot });
  const match = normalizeSnapshot(input);
  expect(match.events.filter(event => event.kind === 'STATE_TRANSITION' && event.attrs.field === 'ALIVE')).toMatchObject([
    { tick: 110, actorId: null, targetId: victim, attrs: { before: true, after: false, deathsBefore: 0, deathsAfter: 1 } },
  ]);
  expect(match.events.some(event => event.kind === 'PLAYER_DEATH')).toBe(false);
});

it('keeps original events and suppresses duplicate reconstructed actions after the child envelope round-trip', () => {
  const parser = harness([
    { event_name: 'weapon_fire', tick: 110, user_steamid: shooter, weapon: 'weapon_ak47' },
    { event_name: 'player_hurt', tick: 110, user_steamid: victim, attacker_steamid: shooter, health: 55 },
    bullet,
  ]);
  const envelope = parseDemoMatchSnapshot('synthetic.dem', parser);
  const { snapshot } = validateParsedMatchSnapshotEnvelope(JSON.parse(JSON.stringify(envelope)));
  const match = normalizeSnapshot(toNormalizationInput({ matchId: 'm', fileSha256: 'a'.repeat(64), snapshot }));
  expect(snapshot.stateReconstruction?.actions).toEqual([]);
  expect(match.events.filter(event => event.kind === 'PLAYER_HURT')).toMatchObject([
    { tick: 110, actorId: shooter, targetId: victim, attrs: { healthAfter: 55 } },
  ]);
  expect(match.events.some(event => event.stateTransitionId !== undefined && event.attrs.field === 'HEALTH')).toBe(false);
  assertMatchRelations(match);
  const scanned = match.events.find(event => event.stateTransitionId !== undefined);
  if (!scanned) throw new Error('Expected a separate measured inventory or scoping transition');
  scanned.stateTransitionId = 'fake-proof';
  expect(() => assertMatchRelations(match)).toThrow('MATCH_RELATIONSHIP_INVALID');
});
