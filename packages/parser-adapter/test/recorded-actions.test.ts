import { normalizeSnapshot } from '@who-ruined/match-domain';
import { expect, it, vi } from 'vitest';
import { parseDemoMatchSnapshot, toNormalizationInput, validateParsedMatchSnapshotEnvelope, type DemoParserPort } from '../src/index.js';

it('retains the actor and item of newly read actions while preserving the original gameplay row index', () => {
  const players = Array.from({ length: 10 }, (_, index) => ({ steamid: `7656119800000100${index}`, team_number: index < 5 ? 2 : 3 }));
  const actor = players[0]!.steamid;
  const target = players[5]!.steamid;
  const events = [
    { event_name: 'round_prestart', tick: 100 },
    { event_name: 'item_pickup', tick: 110, user_steamid: actor, item: 'ak47', defindex: 7 },
    { event_name: 'round_freeze_end', tick: 120 },
    { event_name: 'weapon_fire', tick: 140, user_steamid: actor, weapon: 'ak47' },
    { event_name: 'player_hurt', tick: 140, attacker_steamid: actor, user_steamid: target, health: 70, dmg_health: 30 },
    { event_name: 'weapon_fire', tick: 141, user_steamid: 'missing', weapon: 'ak47' },
    { event_name: 'round_officially_ended', tick: 180 },
  ];
  const parser: DemoParserPort = {
    parseHeader: () => ({}), parsePlayerInfo: () => players, listGameEvents: () => events.map(row => row.event_name),
    parseEvents: vi.fn<DemoParserPort['parseEvents']>((_path, names) => events.filter(row => names.includes(row.event_name))),
    parseTicks: vi.fn<DemoParserPort['parseTicks']>((_path, _props, ticks) => (ticks ?? []).flatMap(tick => players.map(player => ({ tick, steamid: player.steamid,
      team_num: player.team_number, team_rounds_total: tick === 180 && player.team_number === 2 ? 1 : 0,
      is_alive: true, game_time: tick / 64 })))),
  };
  const { snapshot } = validateParsedMatchSnapshotEnvelope(JSON.parse(JSON.stringify(parseDemoMatchSnapshot('synthetic.dem', parser))));
  expect(parser.parseEvents).toHaveBeenCalledTimes(1);
  expect(parser.parseTicks).toHaveBeenCalledTimes(1);
  const match = normalizeSnapshot(toNormalizationInput({ matchId: 'm', fileSha256: 'a'.repeat(64), snapshot }));
  expect(match.events.find(event => event.kind === 'PLAYER_HURT')?.source.rowIndex).toBe(2);
  expect(match.events.filter(event => ['WEAPON_FIRE', 'ITEM_PICKUP'].includes(event.kind))).toMatchObject([
    { kind: 'ITEM_PICKUP', actorId: actor, attrs: { item: 'ak47', itemDefinitionId: 7 }, context: { phase: 'PRE_FREEZE' } },
    { kind: 'WEAPON_FIRE', actorId: actor, attrs: { weapon: 'ak47' }, context: { phase: 'LIVE' } },
    { kind: 'WEAPON_FIRE', actorId: null, attrs: { weapon: 'ak47' }, context: { phase: 'LIVE' } },
  ]);
});
