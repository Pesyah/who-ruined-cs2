import type { H3EquipmentObservation, MatchData, MatchEvent } from '@who-ruined/contracts';
import { reconstructEquipmentSnapshots } from '../h3/economy-evidence.js';
import { numeric, sum, type ScopedEvidence } from './context.js';
import { median, type Measurements } from './measurements.js';
import { styleWeaponClass, weaponClasses } from './registry.js';

const flag = (value: unknown) => typeof value === 'boolean' ? value : null;

export function styleEquipment(match: MatchData, seed: readonly H3EquipmentObservation[], events: readonly MatchEvent[]) {
  const players = new Map(match.players.map(player => [player.id, player]));
  const rounds = new Map(match.rounds.map(round => [round.id, round]));
  const trusted = seed.filter(row => row.matchId === match.matchId && players.get(row.playerId)?.teamId === row.teamId
    && rounds.has(row.roundId) && (row.side === null || rounds.get(row.roundId)?.sideByTeamId[row.teamId] === row.side)
    && row.tick === (row.phase === 'FREEZE_END' ? rounds.get(row.roundId)?.freezeEndTick : rounds.get(row.roundId)?.endTick));
  const owned = new Set(trusted.filter(row => row.phase === 'FREEZE_END').map(row => JSON.stringify([row.roundId, row.playerId])));
  const keys = new Map<string, number>();
  const normalized = events.flatMap((event): H3EquipmentObservation[] => {
    if (event.kind !== 'ECONOMY_SNAPSHOT' || event.actorId === null || event.context?.phase !== 'LIVE') return [];
    const key = JSON.stringify([event.roundId, event.actorId]);
    if (owned.has(key)) return [];
    const player = players.get(event.actorId);
    const round = rounds.get(event.roundId);
    if (!player || !round || round.freezeEndTick !== event.tick) return [];
    keys.set(key, (keys.get(key) ?? 0) + 1);
    return [{
      evidenceId: event.id, matchId: match.matchId, roundId: round.id, playerId: player.id, teamId: player.teamId,
      side: round.sideByTeamId[player.teamId] ?? null, tick: event.tick, phase: 'FREEZE_END', provenance: 'NORMALIZED_FREEZE_SNAPSHOT',
      equipmentValue: numeric(event.attrs.equipmentValue), roundStartEquipmentValue: null, inventory: null,
      activeWeapon: null, activeWeaponEntityId: null, armor: numeric(event.attrs.armor),
      hasHelmet: flag(event.attrs.hasHelmet), hasDefuser: flag(event.attrs.hasDefuser), balance: numeric(event.attrs.money),
      cashSpentThisRound: null, totalCashSpent: null, alive: null,
    }];
  }).filter(row => keys.get(JSON.stringify([row.roundId, row.playerId])) === 1);
  return reconstructEquipmentSnapshots([...trusted, ...normalized]).snapshots;
}

export function projectEconomy(out: Measurements, c: ScopedEvidence, snapshots: ReturnType<typeof styleEquipment>,
  kills: readonly MatchEvent[]): void {
  const freeze = snapshots.filter(row => row.phase === 'FREEZE_END' && c.measuredIds.has(row.roundId));
  const own = freeze.filter(row => row.playerId === c.playerId);
  const nonWeapons = new Set(['c4', 'weapon_c4', 'defuser', 'item_defuser', 'vest', 'vesthelm', 'kevlar']);
  const inventories = own.filter(row => row.inventory !== null);
  const complete = inventories.filter(row => row.inventory!.every(item => styleWeaponClass(item) !== null || nonWeapons.has(item.toLowerCase())));
  const inventoried = c.measured.filter(round => complete.some(row => row.roundId === round.id));
  for (const weapon of weaponClasses) {
    const present = inventories.filter(row => row.inventory!.some(item => styleWeaponClass(item) === weapon));
    if (present.length || complete.length) out.rate('weapon.freeze.share.' + weapon, present.length, inventories.length, 100,
      c.coverage(inventoried), undefined, c.incomplete(inventoried));
  }
  const orderedRounds = [...c.match.rounds].sort((a, b) => a.ordinal - b.ordinal);
  const adjacent = c.measured.flatMap(round => {
    const previous = orderedRounds.find(candidate => candidate.ordinal === round.ordinal - 1);
    return previous && c.measuredIds.has(previous.id) && previous.sideByTeamId[c.teamId] !== undefined
      && previous.sideByTeamId[c.teamId] === round.sideByTeamId[c.teamId] ? [{ round, previous }] : [];
  });
  const hasHandle = (row: typeof snapshots[number] | undefined) => row?.alive === true
    && numeric(row.activeWeaponEntityId) !== null && row.activeWeaponEntityId! > 0;
  const pairs = adjacent.flatMap(({ round, previous }) => {
    const end = snapshots.find(row => row.roundId === previous.id && row.playerId === c.playerId && row.phase === 'ROUND_END');
    const start = own.find(row => row.roundId === round.id);
    return hasHandle(end) && hasHandle(start) ? [{ round, previous, end: end!, start: start! }] : [];
  });
  const carried = pairs.filter(({ end, start }) => end.activeWeaponEntityId === start.activeWeaponEntityId);
  if (c.counted && pairs.length > 0) out.put('economy.weapon.carryover.observed', {
    numerator: carried.length, denominator: pairs.length, rawValue: 100 * carried.length / pairs.length,
    coverage: { unit: 'OPPORTUNITIES', observed: pairs.length, expected: adjacent.length, roundIds: null },
    evidenceRoundIds: carried.flatMap(({ round, previous }) => [round.id, previous.id]),
    status: pairs.length !== adjacent.length || c.missingSide ? 'PARTIAL' : 'AVAILABLE',
  });
  for (const [id, field, rows, scale, recipe] of [
    ['economy.freeze.mean', 'equipmentValue', own, 1, (n: unknown) => numeric(n)],
    ['economy.balance.mean', 'balance', own, 1, (n: unknown) => numeric(n)],
    ['economy.spend.mean', 'cashSpentThisRound',
      snapshots.filter(row => row.phase === 'ROUND_END' && row.playerId === c.playerId && c.measuredIds.has(row.roundId)), 1, (n: unknown) => numeric(n)],
    ['economy.loadout.armor.share', 'armor', own, 100, (n: unknown) => numeric(n) === null ? null : Number(Number(n) > 0)],
    ['economy.loadout.helmet.share', 'hasHelmet', own, 100, (n: unknown) => typeof n === 'boolean' ? Number(n) : null],
    ['economy.loadout.kit.share', 'hasDefuser', own, 100, (n: unknown) => typeof n === 'boolean' ? Number(n) : null],
  ] as const) {
    const values = rows.flatMap(row => {
      const value = recipe(row[field]);
      return value === null ? [] : [{ row, value }];
    });
    const observed = c.measured.filter(round => values.some(item => item.row.roundId === round.id));
    const rounds = c.coverage(observed);
    if (values.length) out.put(id, { numerator: sum(values.map(item => item.value)), denominator: values.length,
      rawValue: scale * sum(values.map(item => item.value)) / values.length, coverage: rounds,
      status: c.incomplete(observed) ? 'PARTIAL' : 'AVAILABLE',
      source: values.every(item => item.row.provenance === 'NORMALIZED_FREEZE_SNAPSHOT') ? 'NORMALIZED_EVENTS' : 'H3_SEED',
      events: values.filter(item => item.row.provenance === 'NORMALIZED_FREEZE_SNAPSHOT')
        .map(({ row }) => ({ id: row.evidenceId, roundId: row.roundId })),
    });
  }
  const otherTeam = c.match.teams.find(team => team.id !== c.teamId);
  const roster = c.match.teams.find(team => team.id === c.teamId);
  if (!roster || !otherTeam || c.match.teams.length !== 2) return;
  const gaps = c.measured.flatMap(round => {
    const rows = freeze.filter(row => row.roundId === round.id);
    if (rows.length === 0 || !rows.every(row => row.tick === rows[0]!.tick && numeric(row.equipmentValue) !== null)) return [];
    const totals = [roster, otherTeam].map(team => {
      const equipment = team.playerIds.map(id => rows.find(row => row.playerId === id && row.teamId === team.id)?.equipmentValue);
      return equipment.length > 0 && equipment.every(value => value != null) ? sum(equipment as number[]) : null;
    });
    const [our, their] = totals;
    return our == null || their == null ? [] : [{ round, difference: our - their }];
  });
  const comparable = gaps.map(row => row.round);
  const gap = median(gaps.map(row => row.difference));
  if (gap !== null) out.put('economy.value.gap', { numerator: gap, coverage: c.coverage(comparable),
    status: c.incomplete(comparable) ? 'PARTIAL' : 'AVAILABLE' });
  const lower = new Set(gaps.filter(row => row.difference < 0).map(row => row.round.id));
  const lowerKills = kills.filter(event => lower.has(event.roundId));
  const deathStream = new Set(c.withObserved('PLAYER_DEATH', event => event.targetId === null || !c.teams.has(event.targetId)).map(round => round.id));
  const evaluable = comparable.filter(round => !lower.has(round.id) || deathStream.has(round.id));
  out.sum('economy.lowergear.kills', lowerKills.length, lowerKills, c.coverage(evaluable), c.incomplete(evaluable));
}
