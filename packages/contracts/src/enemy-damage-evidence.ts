import { isExternalDamageWeapon, type MatchEvent, type MatchRound } from './matches.js';
import { sampledHealthAmounts, type EnemyDamageFrame, type PrimaryDemoEvidence } from './primary-demo-evidence.js';
import type { ServerReconciliation } from './server-reconciliation.js';

type Scope = ServerReconciliation['rounds'][number];
export const enemyDamageFrameKey = (playerId: string, tick: number) => `${playerId}:${tick}`;
const resetFallDescentSpeed = 570;

export function hasExternalDamageSource(event: MatchEvent): boolean {
  const method = event.circumstanceEstimate?.method;
  return isExternalDamageWeapon(event.attrs.weapon) || (event.recoveryAccepted === true
    && (event.damageSourceEstimate?.cause === 'C4_BLAST' || method === 'FALL_LANDING' || method === 'FALL_BEFORE_ROUND_RESET'
      || method === 'C4_EXPLOSION_WINDOW' || method === 'C4_BURST_PEER' || method === 'C4_WAVE'));
}

export function fallBeforeRoundReset(hit: MatchEvent, round: MatchRound | undefined, next: MatchRound | undefined,
  primary: PrimaryDemoEvidence | undefined, roundEvents: readonly MatchEvent[]) {
  if (!round?.isValid || !next?.isValid || next.ordinal !== round.ordinal + 1 || !round.winnerTeamId
    || round.endTick !== hit.tick || next.startTick !== hit.tick + 1 || round.recovery?.liveEnd?.status === 'ESTIMATED'
    || hit.kind !== 'PLAYER_HURT' || hit.source.eventName !== 'player_hurt' || !hit.targetId || hit.actorId !== null
    || hit.attrs.weapon != null || hit.attrs.rawArmorDamage !== 0 || (hit.attrs.hitgroup !== 0 && hit.attrs.hitgroupName !== 'generic')) return;
  const proofs = primary?.resetHurtSamples?.filter(row => row.tick === hit.tick && row.playerId === hit.targetId);
  if (proofs?.length !== 1) return;
  const sample = proofs[0]!;
  if (sample.amount !== hit.attrs.rawHealthDamage || sample.after !== hit.attrs.healthAfter || sample.after === 0) return;
  const frames = primary?.encounters?.frames.filter(row => row.playerId === hit.targetId && row.pawn === sample.pawn);
  const earlier = frames?.find(row => row.tick === hit.tick - 2);
  const before = frames?.find(row => row.tick === hit.tick - 1);
  const reset = frames?.find(row => row.tick === hit.tick);
  if (!earlier || !before || !reset || before.health !== sample.before || before.armor !== hit.attrs.armorAfter
    || before.onGround !== false || earlier.onGround !== false || reset.onGround !== true || reset.health !== 100
    || earlier.position[2] <= before.position[2] || (before.velocity?.[2] ?? 0) > -resetFallDescentSpeed
    || Math.hypot(...reset.position.map((value, i) => value - before.position[i]!)) < 256) return;
  const competing = roundEvents.some(row => row.id !== hit.id && (
    (row.kind === 'PLAYER_HURT' && row.targetId === hit.targetId && row.tick === hit.tick)
    || ((row.kind === 'HE_DETONATE' || row.kind === 'WEAPON_FIRE') && Math.abs(row.tick - hit.tick) <= 1)
    || (row.kind === 'BOMB_EXPLODED' && hit.tick - row.tick >= 0 && hit.tick - row.tick <= 128)
  ));
  return competing ? undefined : sample;
}

/** Rebuild the HP ledger for exactly the scope covered by the server counter. */
export function readEnemyDamageScope(scope: Scope, events: readonly MatchEvent[],
  frames: ReadonlyMap<string, EnemyDamageFrame>) {
  const players = new Map(scope.players.map(row => [row.playerId, row]));
  const totals = new Map(scope.players.map(row => [row.playerId, 0]));
  const slots = new Map<string, MatchEvent[]>();
  const unknown: Array<{ event: MatchEvent; amount: number; targetSide: 2 | 3 }> = [];
  const unmeasured = new Set<string>();
  let unread = 0;
  const markUnmeasured = (hit: MatchEvent): void => {
    unread++;
    if (hasExternalDamageSource(hit)) return;
    const target = hit.targetId === null ? undefined : players.get(hit.targetId);
    if (hit.actorId !== null) {
      const actor = players.get(hit.actorId);
      if (actor && actor.side !== target?.side && hit.actorId !== hit.targetId) unmeasured.add(actor.playerId);
      return;
    }
    for (const player of scope.players) {
      if (player.side !== target?.side) unmeasured.add(player.playerId);
    }
  };
  for (const event of events) {
    if (event.kind !== 'PLAYER_HURT' || event.roundId !== scope.roundId
      || event.tick <= scope.beforeTick || event.tick > scope.throughTick) continue;
    if (!event.targetId || !players.has(event.targetId) || event.context?.phase !== 'LIVE') { markUnmeasured(event); continue; }
    const key = enemyDamageFrameKey(event.targetId, event.tick);
    const hits = slots.get(key) ?? [];
    hits.push(event);
    slots.set(key, hits);
  }
  for (const [key, hits] of slots) {
    const { targetId, tick } = hits[0]!;
    const target = players.get(targetId!)!;
    const before = frames.get(enemyDamageFrameKey(target.playerId, tick - 1));
    const after = frames.get(key);
    const amounts = sampledHealthAmounts(before, after, hits.map(row => ({
      healthAfter: row.attrs.healthAfter,
      // One recorded HURT with a matching endpoint can use the independently
      // measured loss when its nominal damage field is missing.
      reportedDamage: row.attrs.rawHealthDamage ?? (hits.length === 1 && before && after ? before.health - after.health : null),
    })));
    if (!amounts) {
      for (const hit of hits) markUnmeasured(hit);
      continue;
    }
    for (const [index, hit] of hits.entries()) {
      const amount = amounts[index]!;
      if (amount === 0 || hasExternalDamageSource(hit)) continue;
      if (hit.actorId === null) {
        unknown.push({ event: hit, amount, targetSide: target.side });
        continue;
      }
      const actor = players.get(hit.actorId);
      if (!actor) { unread++; continue; }
      if (actor.side !== target.side) totals.set(actor.playerId, totals.get(actor.playerId)! + amount);
    }
  }
  const residuals = new Map(scope.players.flatMap(row => row.official.damage === null ? []
    : [[row.playerId, row.official.damage - totals.get(row.playerId)!] as const]));
  return { unread, totals, residuals, unknown, unmeasured };
}

/** Partition a late counter update by existing HP loss, while keeping the raw
 * server snapshots available independently of this round attribution. */
export function alignDamageScopes(rounds: readonly MatchRound[], scopes: readonly Scope[], events: readonly MatchEvent[],
  frames: ReadonlyMap<string, EnemyDamageFrame>, samples: PrimaryDemoEvidence['damageCounterSamples'],
  teams: ReadonlyMap<string, string>) {
  const aligned = new Map(scopes.map(scope => [scope.roundId, scope]));
  const carries: Array<{ roundId: string; previousRoundId: string; playerId: string; amount: number }> = [];
  if (!samples?.length || !frames.size) return { aligned, carries };
  const counter = new Map(samples.map(row => [enemyDamageFrameKey(row.playerId, row.tick), row.damage]));
  const byOrdinal = new Map(rounds.map(round => [round.ordinal, round]));
  const history = new Map<string, MatchEvent[]>();
  for (const event of events) {
    if (event.kind !== 'PLAYER_HURT') continue;
    const rows = history.get(event.roundId) ?? [];
    rows.push(event.circumstanceEstimate?.method === 'ENEMY_DAMAGE_LEDGER' ? { ...event, actorId: null } : event);
    history.set(event.roundId, rows);
  }
  const takeovers = events.filter(event => event.kind === 'BOT_TAKEOVER');
  for (const scope of scopes) {
    const round = byOrdinal.get(scope.ordinal);
    const previous = byOrdinal.get(scope.ordinal - 1);
    if (!round?.isValid || !previous?.isValid || previous.freezeEndTick === null || previous.endTick >= scope.beforeTick
      || scope.roundId !== round.id || scope.throughTick !== round.endTick || scope.beforeTick !== (round.freezeEndTick ?? 0) - 1) continue;
    const prior = aligned.get(previous.id);
    // Participation comes from the previous round's known sides. A server
    // counter scope for that interval may be absent entirely.
    const earlier: Scope = { roundId: previous.id, ordinal: previous.ordinal, beforeTick: previous.freezeEndTick - 1,
      throughTick: previous.endTick, players: scope.players.flatMap(player => {
        const side = previous.sideByTeamId[teams.get(player.playerId) ?? ''];
        return side ? [{ ...player, side: side === 'T' ? 2 as const : 3 as const,
          official: { ...player.official, damage: null } }] : [];
      }) };
    const published = scope.players.filter(player => {
      const base = counter.get(enemyDamageFrameKey(player.playerId, earlier.beforeTick));
      if (base === undefined || player.official.damage === null || player.official.damage === 0
        || (prior?.players.find(row => row.playerId === player.playerId)?.official.damage ?? 0) !== 0) return false;
      return counter.get(enemyDamageFrameKey(player.playerId, earlier.throughTick)) === base
        && counter.get(enemyDamageFrameKey(player.playerId, scope.beforeTick)) === base
        && counter.get(enemyDamageFrameKey(player.playerId, scope.throughTick - 1)) === base
        && counter.get(enemyDamageFrameKey(player.playerId, scope.throughTick)) === base + player.official.damage
        && !takeovers.some(event => (event.actorId === player.playerId || event.targetId === player.playerId)
          && event.tick > earlier.beforeTick && event.tick < scope.throughTick);
    });
    if (!published.length || earlier.players.length !== scope.players.length) continue;
    const before = readEnemyDamageScope(earlier, history.get(earlier.roundId) ?? [], frames);
    const now = readEnemyDamageScope(scope, history.get(scope.roundId) ?? [], frames);
    const amounts = new Map<string, number>();
    for (const player of published) {
      const old = earlier.players.find(row => row.playerId === player.playerId)!;
      const amount = before.totals.get(player.playerId) ?? 0;
      if (amount <= 0 || now.residuals.get(player.playerId) !== amount
        || before.unmeasured.has(player.playerId) || now.unmeasured.has(player.playerId)
        || before.unknown.some(hit => hit.targetSide !== old.side) || now.unknown.some(hit => hit.targetSide !== player.side)) continue;
      amounts.set(player.playerId, amount);
      carries.push({ roundId: scope.roundId, previousRoundId: previous.id, playerId: player.playerId, amount });
    }
    if (!amounts.size) continue;
    aligned.set(scope.roundId, { ...scope, players: scope.players.map(player => amounts.has(player.playerId)
      ? { ...player, official: { ...player.official, damage: player.official.damage! - amounts.get(player.playerId)! } } : player) });
    const recordedPlayers = prior?.players ?? [];
    const savedIds = new Set(recordedPlayers.map(player => player.playerId));
    const earlierPlayers = recordedPlayers.concat(earlier.players.filter(player => !savedIds.has(player.playerId)).map(player => ({ ...player,
      official: { kills: null, deaths: null, assists: null, headshotKills: null, damage: null, utilityDamage: null, enemiesFlashed: null },
      events: null, afterRecovery: null })));
    aligned.set(earlier.roundId, { ...(prior ?? earlier), players: earlierPlayers.map(player => amounts.has(player.playerId)
      ? { ...player, official: { ...player.official, damage: amounts.get(player.playerId)! } } : player) });
  }
  return { aligned, carries };
}

const maxBranches = 16_384;

/** An assignment is supported only if every feasible whole-round ledger agrees.
 * The null branch allows external, self and friendly damage without enemy credit. */
export function solveEnemyDamageScope(scope: Scope, events: readonly MatchEvent[],
  frames: ReadonlyMap<string, EnemyDamageFrame>) {
  const ledger = readEnemyDamageScope(scope, events, frames);
  const assignments = new Map<string, { actorId: string; amount: number }>();
  let exhausted = false;
  for (const side of [2, 3]) {
    const players = scope.players.filter(player => player.side === side);
    if (players.length !== 5 || players.some(player => ledger.unmeasured.has(player.playerId)
      || (ledger.residuals.get(player.playerId) ?? -1) < 0)) continue;
    const slots = ledger.unknown.filter(row => row.targetSide !== side);
    const balances = new Map(players.map(player => [player.playerId, ledger.residuals.get(player.playerId)!]));
    exhausted = assignSideDamage(slots, balances, assignments) || exhausted;
  }
  return { ledger, assignments, exhausted };
}

function assignSideDamage(slots: ReturnType<typeof readEnemyDamageScope>['unknown'], balance: Map<string, number>,
  assignments: Map<string, { actorId: string; amount: number }>): boolean {
  if (!slots.length) return false;
  if (slots.length > 32) return true;
  slots.sort((a, b) => b.amount - a.amount || a.event.id.localeCompare(b.event.id));
  const suffix = Array<number>(slots.length + 1).fill(0);
  for (let index = slots.length - 1; index >= 0; index--) suffix[index] = suffix[index + 1]! + slots[index]!.amount;
  const agreed = new Map<string, string | null>();
  const chosen: (string | null)[] = [];
  let feasible = 0;
  let branches = 0;
  const search = (index: number, outstanding: number): void => {
    if (++branches > maxBranches || outstanding > suffix[index]!) return;
    if (index === slots.length || outstanding === 0) {
      feasible++;
      for (const [slotIndex, slot] of slots.entries()) {
        const actor = chosen[slotIndex] ?? null;
        if (feasible === 1 || agreed.get(slot.event.id) !== actor) agreed.set(slot.event.id, feasible === 1 ? actor : null);
      }
      return;
    }
    const { event, amount } = slots[index]!;
    // A conflicting native attribution cannot be resolved by a round total.
    const conflict = event.fieldRecovery?.conflicts.some(row => row.field === 'attackerPlayerId');
    for (const [playerId, previous] of balance) {
      if (conflict || previous < amount) continue;
      balance.set(playerId, previous - amount);
      chosen.push(playerId);
      search(index + 1, outstanding - amount);
      chosen.pop();
      balance.set(playerId, previous);
    }
    chosen.push(null);
    search(index + 1, outstanding);
    chosen.pop();
  };
  const outstanding = [...balance.values()].reduce((sum, amount) => sum + amount, 0);
  search(0, outstanding);
  if (branches <= maxBranches) for (const slot of slots) {
    const actorId = agreed.get(slot.event.id);
    if (actorId) assignments.set(slot.event.id, { actorId, amount: slot.amount });
  }
  return branches > maxBranches;
}
