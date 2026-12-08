import { expect, it, vi } from 'vitest';
import { normalizeSnapshot } from '@who-ruined/match-domain';
import { parseDemoMatchSnapshot, toNormalizationInput, validateParsedMatchSnapshotEnvelope, type DemoParserPort, type UnknownRow } from '../src/index.js';

const roster = Array.from({ length: 10 }, (_, index) => ({ steamid: `7656119800000100${index}`, team_number: index < 5 ? 2 : 3 }));
const attacker = roster[0]!.steamid;
const victim = roster[5]!.steamid;
const hurt = { event_name: 'player_hurt', tick: 440, attacker_steamid: attacker, user_steamid: victim, health: 90, dmg_health: 9 };

function parseSynthetic(options: { duplicateHit?: boolean; originalBlind?: boolean } = {}) {
  const rows: UnknownRow[] = [
    { event_name: 'round_prestart', tick: 64 }, { event_name: 'round_freeze_end', tick: 360 },
    hurt, ...(options.duplicateHit ? [hurt] : []),
    { event_name: 'flashbang_detonate', tick: 500, user_steamid: attacker },
    ...(options.originalBlind ? [{ event_name: 'player_blind', tick: 500, attacker_steamid: attacker, user_steamid: victim, blind_duration: 2 }] : []),
    { event_name: 'round_officially_ended', tick: 912 },
  ];
  const parser: DemoParserPort = {
    parseHeader: () => ({ map_name: 'de_test' }), parsePlayerInfo: () => roster,
    listGameEvents: () => rows.map(row => row.event_name),
    parseEvents: (_path, names) => rows.filter(row => typeof row.event_name === 'string' && names.includes(row.event_name)),
    parseTicks: vi.fn<DemoParserPort['parseTicks']>((_path, _props, ticks) => (ticks ?? []).flatMap(tick => roster.map(player => ({
      steamid: player.steamid, team_num: player.team_number, tick, is_alive: true, game_time: tick / 64,
      health: player.steamid === victim && tick >= 440 ? 90 : 100,
      flash_duration: player.steamid === victim && tick >= 500 ? 2 : 0,
      team_rounds_total: tick === 912 && player.team_number === 2 ? 1 : 0,
      balance: 0,
    })))),
  };
  const envelope = parseDemoMatchSnapshot('synthetic.dem', parser);
  const { snapshot } = validateParsedMatchSnapshotEnvelope(JSON.parse(JSON.stringify(envelope)));
  const match = normalizeSnapshot(toNormalizationInput({ matchId: 'm', fileSha256: 'a'.repeat(64), snapshot }));
  return { match, parseTicks: parser.parseTicks };
}

it('binds adjacent state to the original hit and a separate target-only flash', () => {
  const { match, parseTicks } = parseSynthetic();
  expect(parseTicks).toHaveBeenCalledTimes(2);
  expect(match.events.filter(event => event.kind === 'PLAYER_HURT')).toMatchObject([{
    actorId: attacker, targetId: victim, attrs: { rawHealthDamage: 9, healthAfter: 90 },
    recovery: { method: 'ADJACENT_HEALTH_TICKS', beforeTick: 439, before: 100, after: 90 },
  }]);
  expect(match.events.filter(event => event.kind === 'PLAYER_FLASH_STATE')).toMatchObject([{
    actorId: null, targetId: victim, assisterId: null, tick: 500, attrs: { blindDuration: 2 },
    recovery: { method: 'ADJACENT_FLASH_TICKS', beforeTick: 499, before: 0, after: 2 },
  }]);
  expect(match.events.filter(event => event.kind === 'PLAYER_BLIND')).toMatchObject([{
    actorId: attacker, targetId: victim, attrs: { blindDuration: 2 },
    linkedRecovery: { method: 'BLIND_FROM_FLASH_STATE' },
  }]);
  expect(match.events.find(event => event.kind === 'ECONOMY_SNAPSHOT')?.attrs)
    .toMatchObject({ money: 0, moneySource: 'PLAYER_BALANCE' });
});

it('keeps the original flash and excludes competing hits from the adjacent HP read', () => {
  const { match, parseTicks } = parseSynthetic({ duplicateHit: true, originalBlind: true });
  expect(parseTicks).toHaveBeenCalledTimes(2);
  expect(parseTicks).toHaveBeenLastCalledWith('synthetic.dem', ['team_num', 'is_alive', 'flash_duration'], [499, 500]);
  expect(match.events.filter(event => event.recovery)).toHaveLength(0);
  expect(match.events.filter(event => event.kind === 'PLAYER_HURT')).toHaveLength(2);
  expect(match.events.filter(event => event.kind === 'PLAYER_BLIND')).toHaveLength(1);
});
