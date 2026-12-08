import type { NormalizationInput } from '@who-ruined/match-domain';
import { z } from 'zod';
import { asBoolean, asInteger, asNumber, asText } from './decoding.js';
import { toRows, type DemoParserPort, type UnknownRow } from './native-adapter.js';

const maxObservationTicks = 16_000;
const steamId = /^7656119\d{10}$/u;
const tickSchema = z.number().int().nonnegative();
const observationSchema = z.object({
  tick: tickSchema.min(1), playerId: z.string().regex(steamId),
  before: z.number().nonnegative(), after: z.number().nonnegative(),
}).strict();
export const observedPlayerStatesSchema = z.object({
  healthLoss: z.array(observationSchema.extend({ eventRowIndex: tickSchema })).max(maxObservationTicks),
  flash: z.array(observationSchema).max(maxObservationTicks),
}).strict();

type Observations = NonNullable<NormalizationInput['observedPlayerStates']>;
type Hurt = { index: number; tick: number; target: string; attacker: string | null; after: number | null; damage: number | null };
const eventName = (row: UnknownRow) => asText(row, ['event_name', 'event', 'name']);
const key = (playerId: string, tick: number) => `${playerId}:${tick}`;

function selectHealthReads(events: readonly UnknownRow[], freezes: readonly number[]): Hurt[] {
  if (!freezes.length) return [];
  const rows: Hurt[] = [];
  const countByVictimTick = new Map<string, number>();
  for (const [index, row] of events.entries()) {
    if (eventName(row) !== 'player_hurt') continue;
    const tick = asInteger(row, ['tick']);
    const target = asText(row, ['user_steamid', 'victim_steamid']);
    if (tick === null || !target || !steamId.test(target)) continue;
    const location = key(target, tick);
    countByVictimTick.set(location, (countByVictimTick.get(location) ?? 0) + 1);
    rows.push({ index, tick, target, attacker: asText(row, ['attacker_steamid']),
      after: asInteger(row, ['health']), damage: asInteger(row, ['dmg_health']) });
  }
  rows.sort((a, b) => a.tick - b.tick || a.index - b.index);
  let freeze = 0;
  const lastReportedHealth = new Map<string, number>();
  return rows.filter(row => {
    if (row.tick <= freezes[0]!) return false;
    if (freezes[freeze + 1] !== undefined && freezes[freeze + 1]! <= row.tick) {
      while (freezes[freeze + 1] !== undefined && freezes[freeze + 1]! <= row.tick) freeze += 1;
      lastReportedHealth.clear();
    }
    const before = lastReportedHealth.get(row.target) ?? 100;
    if (row.after !== null) lastReportedHealth.set(row.target, row.after);
    return row.tick > freezes[freeze]! && row.attacker !== null && steamId.test(row.attacker) && row.attacker !== row.target
      && row.damage !== null && row.damage >= 0 && row.after !== null && row.after > 0
      && before - row.after === row.damage + 1 && countByVictimTick.get(key(row.target, row.tick)) === 1;
  });
}

export function readPlayerStateObservations(
  path: string, parser: DemoParserPort, events: readonly UnknownRow[], recoveredFreezes: readonly number[],
): Observations | undefined {
  const freezes = new Set(recoveredFreezes);
  const detonationTicks = new Set<number>();
  for (const row of events) {
    const name = eventName(row);
    if (name !== 'round_freeze_end' && name !== 'flashbang_detonate') continue;
    const tick = asInteger(row, ['tick']);
    if (tick === null || tick <= 0) continue;
    (name === 'round_freeze_end' ? freezes : detonationTicks).add(tick);
  }
  const health = selectHealthReads(events, [...freezes].sort((a, b) => a - b));
  const ticks = new Set<number>();
  for (const tick of detonationTicks) { ticks.add(tick - 1); ticks.add(tick); }
  for (const row of health) { ticks.add(row.tick - 1); ticks.add(row.tick); }
  if (!ticks.size || ticks.size > maxObservationTicks) return undefined;

  const props = ['team_num', 'is_alive', ...(health.length ? ['health'] : []), ...(detonationTicks.size ? ['flash_duration'] : [])];
  const states = toRows(parser.parseTicks(path, props, [...ticks].sort((a, b) => a - b)));
  const byPlayerTick = new Map<string, UnknownRow | null>();
  for (const row of states) {
    const playerId = asText(row, ['steamid', 'steam_id']);
    const tick = asInteger(row, ['tick']);
    if (!playerId || !steamId.test(playerId) || tick === null) continue;
    const location = key(playerId, tick);
    byPlayerTick.set(location, byPlayerTick.has(location) ? null : row);
  }
  const pair = (playerId: string, tick: number): [UnknownRow, UnknownRow] | null => {
    const before = byPlayerTick.get(key(playerId, tick - 1));
    const after = byPlayerTick.get(key(playerId, tick));
    if (!before || !after || asBoolean(before, ['is_alive']) !== true || asBoolean(after, ['is_alive']) !== true) return null;
    const side = asInteger(before, ['team_num']);
    return (side === 2 || side === 3) && side === asInteger(after, ['team_num']) ? [before, after] : null;
  };
  const result: Observations = { healthLoss: [], flash: [] };
  for (const hurt of health) {
    const samples = pair(hurt.target, hurt.tick);
    if (!samples) continue;
    const before = asInteger(samples[0], ['health']);
    const after = asInteger(samples[1], ['health']);
    if (before === null || before > 100 || after === null || after !== hurt.after
      || hurt.damage === null || before - after !== hurt.damage + 1) continue;
    result.healthLoss.push({ tick: hurt.tick, playerId: hurt.target, eventRowIndex: hurt.index, before, after });
  }
  for (const row of states) {
    const tick = asInteger(row, ['tick']);
    const playerId = asText(row, ['steamid', 'steam_id']);
    if (tick === null || !detonationTicks.has(tick) || !playerId) continue;
    const samples = pair(playerId, tick);
    if (!samples) continue;
    const before = asNumber(samples[0], ['flash_duration']);
    const after = asNumber(samples[1], ['flash_duration']);
    if (before === null || after === null || before < 0 || after <= before) continue;
    result.flash.push({ tick, playerId, before, after });
  }
  return result.healthLoss.length || result.flash.length ? observedPlayerStatesSchema.parse(result) : undefined;
}
