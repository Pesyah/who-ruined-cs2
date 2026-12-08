import type { ObservedRoundBoundaries, PrimaryDemoEvidence, ServerCounterEvidence, ServerCounters } from '@who-ruined/match-domain';
import { asBoolean, asInteger, asText } from './decoding.js';
import { eventNameAliases } from './event-recovery.js';
import type { UnknownRow } from './native-adapter.js';

const counterAliases: Record<keyof ServerCounters, string> = {
  kills: 'kills_total', deaths: 'deaths_total', assists: 'assists_total', headshotKills: 'headshot_kills_total',
  damage: 'damage_total', utilityDamage: 'utility_damage_total', enemiesFlashed: 'enemies_flashed_total',
};
export const boundaryCounterProps = [...Object.values(counterAliases), 'total_rounds_played', 'is_match_started', 'is_warmup_period'];
const steamId = /^7656119\d{10}$/u;
interface Boundary {
  beforeTick: number;
  endTick: number;
}

export function collectDamageCounterSamples(bounds: readonly Boundary[], rows: readonly UnknownRow[]) {
  type Sample = NonNullable<PrimaryDemoEvidence['damageCounterSamples']>[number];
  const wanted = new Set(bounds.flatMap(row => [row.beforeTick, row.endTick - 1, row.endTick]));
  const values = new Map<string, Sample | null>();
  for (const row of rows) {
    const tick = asInteger(row, ['tick']);
    const playerId = asText(row, ['steamid']);
    if (tick === null || !wanted.has(tick) || !playerId || !steamId.test(playerId)) continue;
    const key = `${playerId}:${tick}`;
    const damage = asInteger(row, [counterAliases.damage]);
    values.set(key, values.has(key) || damage === null || !Number.isSafeInteger(damage) || damage < 0
      ? null : { tick, playerId, damage });
  }
  const result = [...values.values()].flatMap(sample => sample ? [sample] : []);
  return result.length <= 6000 ? result : [];
}

export function serverCounterWindows(events: readonly UnknownRow[], observed: readonly ObservedRoundBoundaries[]): Boundary[] {
  const byKind = new Map<string, Set<number>>();
  for (const row of events) {
    const name = asText(row, eventNameAliases);
    const tick = asInteger(row, ['tick']);
    if (name === null || tick === null || !Number.isSafeInteger(tick) || tick <= 0) continue;
    const ticks = byKind.get(name) ?? new Set<number>();
    ticks.add(tick);
    byKind.set(name, ticks);
  }
  const verified = new Map(observed.map(row => [row.freezeEndTick, row.liveEndTick]));
  const freezes = [...new Set([...(byKind.get('round_freeze_end') ?? []), ...verified.keys()])].sort((a, b) => a - b);
  const primary = byKind.get('round_officially_ended') ?? byKind.get('round_end') ?? new Set<number>();
  const ends = [...primary].sort((a, b) => a - b);
  if (ends.length < freezes.length) {
    const end = [...byKind.get('cs_win_panel_match') ?? []].find(tick => tick > (freezes.at(-1) ?? Infinity));
    if (end !== undefined && end > (ends.at(-1) ?? -1)) ends.push(end);
  }
  if (freezes.length > 128) return [];
  return freezes.flatMap((freeze, index) => {
    const next = freezes[index + 1] ?? Infinity;
    const candidates = ends.filter(tick => tick > freeze && tick < next);
    const endTick = candidates.length === 1 ? candidates[0] : verified.get(freeze);
    return endTick !== undefined && endTick > freeze && endTick < next ? [{ beforeTick: freeze - 1, endTick }] : [];
  });
}

function counters(row: UnknownRow): ServerCounters {
  return Object.fromEntries(Object.entries(counterAliases).map(([field, alias]) => {
    const value = asInteger(row, [alias]);
    return [field, value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null];
  })) as ServerCounters;
}

export function collectCounterRounds(
  bounds: readonly Boundary[], rows: readonly UnknownRow[], events: readonly UnknownRow[],
): ServerCounterEvidence['rounds'] {
  const snapshots = new Map<number, Map<string, UnknownRow | null>>();
  for (const row of rows) {
    const tick = asInteger(row, ['tick']);
    const playerId = asText(row, ['steamid', 'steam_id']);
    if (tick === null || !playerId || !steamId.test(playerId)) continue;
    const players = snapshots.get(tick) ?? new Map<string, UnknownRow | null>();
    players.set(playerId, players.has(playerId) ? null : row);
    snapshots.set(tick, players);
  }
  const discontinuities = events.filter(row => ['bot_takeover', 'player_connect', 'player_connect_full', 'player_disconnect', 'player_team']
    .includes(asText(row, eventNameAliases) ?? ''));
  const results: ServerCounterEvidence['rounds'] = [];
  for (const bound of bounds) {
    const start = snapshots.get(bound.beforeTick);
    const end = snapshots.get(bound.endTick);
    if (!start || !end) continue;
    const changes = discontinuities.filter(row => {
      const tick = asInteger(row, ['tick']);
      return tick !== null && tick > bound.beforeTick && (tick < bound.endTick
        || (tick === bound.endTick && asText(row, eventNameAliases) === 'bot_takeover'));
    });
    const sidePairs = [...start].flatMap(([playerId, row]) => {
      const after = end.get(playerId);
      if (!row || !after) return [];
      const beforeSide = asInteger(row, ['team_num']);
      const afterSide = asInteger(after, ['team_num']);
      return (beforeSide === 2 || beforeSide === 3) && (afterSide === 2 || afterSide === 3) ? [[beforeSide, afterSide]] : [];
    });
    const uniformSideSwap = sidePairs.length >= 2 && sidePairs.some(([before]) => before === 2) && sidePairs.some(([before]) => before === 3)
      && sidePairs.every(([before, after]) => before !== after);
    const identityChanges = new Set(changes.filter(row => !uniformSideSwap || asText(row, eventNameAliases) !== 'player_team')
      .map(row => {
        const id = asText(row, ['user_steamid', 'xuid']);
        return id !== null && steamId.test(id) ? id : null;
      }));
    if (identityChanges.has(null)) continue;
    const phaseOrdinals = new Set<number>();
    const players: ServerCounterEvidence['rounds'][number]['players'] = [];
    for (const [playerId, before] of start) {
      const after = end.get(playerId);
      if (!before || !after || identityChanges.has(playerId)) continue;
      const rounds = asInteger(before, ['total_rounds_played']);
      const side = asInteger(before, ['team_num']);
      if (rounds === null || rounds < 0 || !Number.isSafeInteger(rounds) || (side !== 2 && side !== 3)
        || asInteger(after, ['team_num']) !== (uniformSideSwap ? 5 - side : side)
        || asInteger(after, ['total_rounds_played']) !== rounds + 1
        || asBoolean(before, ['is_match_started']) !== true || asBoolean(before, ['is_warmup_period']) !== false
        || asBoolean(after, ['is_warmup_period']) !== false) continue;
      const first = counters(before);
      const last = counters(after);
      if (!Object.keys(first).some(field => {
        const key = field as keyof ServerCounters;
        return first[key] !== null && last[key] !== null && last[key] >= first[key];
      })) continue;
      phaseOrdinals.add(rounds + 1);
      players.push({ playerId, side, start: first, end: last });
    }
    if (phaseOrdinals.size === 1 && players.length > 0 && players.length <= 64) {
      const matchEnded = players.every(player => asBoolean(end.get(player.playerId) ?? {}, ['is_match_started']) === false);
      results.push({ ...bound, ordinal: [...phaseOrdinals][0]!, matchEnded, players: players.sort((a, b) => a.playerId.localeCompare(b.playerId)) });
    }
  }
  return results;
}

export function findCounterDiscrepancies(
  rounds: ServerCounterEvidence['rounds'], events: readonly UnknownRow[],
): ServerCounterEvidence['rounds'] {
  const deaths = events.filter(row => asText(row, eventNameAliases) === 'player_death');
  return rounds.filter(round => {
    const inRound = deaths.filter(row => {
      const tick = asInteger(row, ['tick']);
      return tick !== null && tick > round.beforeTick && tick <= round.endTick;
    });
    const sides = new Map(round.players.map(row => [row.playerId, row.side]));
    return round.players.some(({ playerId, start, end, side }) => {
      let countKills = 0;
      let unknownVictimSide = false;
      for (const row of inRound) {
        if (asText(row, ['attacker_steamid']) !== playerId) continue;
        const victim = asText(row, ['user_steamid', 'victim_steamid']);
        if (victim === playerId) continue;
        const targetSide = victim === null ? undefined : sides.get(victim);
        if (targetSide === undefined) unknownVictimSide = true;
        else if (targetSide !== side) countKills++;
      }
      const countDeaths = inRound.filter(row => asText(row, ['user_steamid', 'victim_steamid']) === playerId).length;
      return (!unknownVictimSide && start.kills !== null && end.kills !== null && end.kills > start.kills + countKills)
        || (start.deaths !== null && end.deaths !== null && end.deaths > start.deaths + countDeaths);
    });
  });
}
