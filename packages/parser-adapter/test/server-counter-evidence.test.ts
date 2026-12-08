import { expect, it } from 'vitest';
import { collectCounterRounds, findCounterDiscrepancies, serverCounterWindows } from '../src/server-counter-evidence.js';

const first = '76561198000001001';
const second = '76561198000001002';
const events = [
  { event_name: 'round_freeze_end', tick: 100 },
  { event_name: 'round_end', tick: 240 },
  { event_name: 'round_officially_ended', tick: 250 },
];
const state = (steamid: string, tick: number, team_num: number, extra: Record<string, unknown> = {}) => ({
  steamid, tick, team_num, total_rounds_played: tick === 99 ? 11 : 12,
  is_match_started: true, is_warmup_period: false, kills_total: tick === 99 ? 8 : 9,
  deaths_total: 4, assists_total: 3, damage_total: tick === 99 ? 1000 : 1087, ...extra,
});

it('samples the official boundary and preserves a coordinated side swap without inventing fields', () => {
  const windows = serverCounterWindows(events, []);
  expect(windows).toEqual([{ beforeTick: 99, endTick: 250 }]);
  const rounds = collectCounterRounds(windows, [
    state(first, 99, 2), state(second, 99, 3), state(first, 250, 3), state(second, 250, 2),
  ], [...events, { event_name: 'player_team', tick: 245, user_steamid: first }]);
  expect(rounds).toMatchObject([{ ordinal: 12, players: [
    { playerId: first, side: 2, start: { kills: 8, headshotKills: null }, end: { kills: 9, damage: 1087 } },
    { playerId: second, side: 3 },
  ] }]);
  expect(findCounterDiscrepancies(rounds, events)).toHaveLength(1);
  const unknownVictims = [first, second].map((attacker_steamid, index) => ({
    event_name: 'player_death', tick: 160 + index, attacker_steamid, user_steamid: '76561198000001003',
  }));
  expect(findCounterDiscrepancies(rounds, [...events, ...unknownVictims])).toEqual([]);
  const missingDeath = structuredClone(rounds);
  missingDeath[0]!.players[1]!.end.deaths = 5;
  expect(findCounterDiscrepancies(missingDeath, events)).toHaveLength(1);
});

it('retains the independent counters of other players during a bound takeover', () => {
  const windows = serverCounterWindows(events, []);
  const captured = collectCounterRounds(windows, [
    state(first, 99, 2), state(second, 99, 3), state(first, 250, 2), state(second, 250, 3),
  ], [...events, { event_name: 'bot_takeover', tick: 175, user_steamid: first }]);
  expect(captured[0]?.players.map(player => player.playerId)).toEqual([second]);
});

it('withholds ambiguous observations, warmup counters and takeover windows', () => {
  const windows = serverCounterWindows(events, []);
  const start = state(first, 99, 2);
  const finish = state(first, 250, 2);
  for (const [rows, extras] of [
    [[start, { ...start }, finish], []],
    [[{ ...start, is_warmup_period: true }, finish], []],
    [[start, finish], [{ event_name: 'bot_takeover', tick: 175, user_steamid: first }]],
    [[start, finish], [{ event_name: 'player_disconnect', tick: 175, user_steamid: first }]],
  ] as const) {
    expect(collectCounterRounds(windows, rows, [...events, ...extras])).toEqual([]);
  }
});
