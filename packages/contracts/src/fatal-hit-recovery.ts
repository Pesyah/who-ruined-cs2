import { isPlayerDamageWeapon, type MatchEvent, type MatchRound } from './matches.js';
import type { ServerReconciliation } from './server-reconciliation.js';

type CounterRound = ServerReconciliation['rounds'][number];

/** A native death can be enriched independently of whether a death row is missing. */
export function recordedDeathHit(death: MatchEvent, sameRound: readonly MatchEvent[]): MatchEvent | undefined {
  if (death.kind !== 'PLAYER_DEATH' || death.source.eventName !== 'player_death' || !death.targetId
    || death.context?.phase !== 'LIVE' || !isPlayerDamageWeapon(death.attrs.weapon)) return;
  const atTick = sameRound.filter(event => event.kind === 'PLAYER_HURT' && event.source.eventName === 'player_hurt'
    && event.roundId === death.roundId && event.tick === death.tick && event.context?.phase === 'LIVE'
    && event.targetId === death.targetId && event.attrs.healthAfter === 0);
  const [hit] = atTick;
  if (atTick.length !== 1 || !hit?.actorId || hit.actorId === death.targetId
    || (death.actorId !== null && death.actorId !== hit.actorId) || hit.attrs.weapon !== death.attrs.weapon
    || hit.source.rowIndex >= death.source.rowIndex || typeof hit.attrs.rawHealthDamage !== 'number'
    || hit.attrs.rawHealthDamage <= 0) return;
  return hit;
}

/** A unique recorded loss of the remaining HP agrees with a separate death counter. */
export function fatalHitDeathAnchor(
  round: MatchRound, scope: CounterRound, playerId: string, events: readonly MatchEvent[], countPostRound = true,
): MatchEvent | undefined {
  const player = scope.players.find(row => row.playerId === playerId);
  if (!round.isValid || round.freezeEndTick === null || scope.roundId !== round.id || scope.ordinal !== round.ordinal
    || scope.beforeTick + 1 !== round.freezeEndTick || scope.throughTick !== round.endTick
    || player?.official.deaths !== 1 || (player.events?.deaths ?? 0) > 0) return;
  if (countPostRound && events.some(event => event.roundId === round.id && event.kind === 'PLAYER_DEATH_NONLIVE'
    && event.context?.phase === 'POST_ROUND' && event.source.eventName === 'player_death'
    && event.tick > scope.beforeTick && event.tick <= scope.throughTick
    && (event.targetId === playerId || event.targetId === null))) return;
  const live = events.filter(event => event.roundId === round.id && event.context?.phase === 'LIVE');
  if (live.some(event => (event.kind === 'PLAYER_DEATH' && event.linkedRecovery?.method !== 'DEATH_FROM_FATAL_HURT_AND_COUNTER'
    && (event.targetId === playerId || event.targetId === null))
    || ((event.actorId === playerId || event.targetId === playerId)
      && ['BOT_TAKEOVER', 'PLAYER_DISCONNECT', 'PLAYER_CONNECT_FULL', 'PLAYER_TEAM'].includes(event.kind)
      && event.tick < round.endTick))) return;
  const hits = live.filter(event => event.kind === 'PLAYER_HURT' && event.source.eventName === 'player_hurt'
    && event.targetId === playerId && event.tick >= round.freezeEndTick! && event.tick <= round.endTick
    && (player.events !== null || event.context?.targetSide === (player.side === 2 ? 'T' : 'CT'))
    && event.attrs.healthAfter === 0 && typeof event.attrs.rawHealthDamage === 'number' && event.attrs.rawHealthDamage > 0);
  return hits.length === 1 ? hits[0] : undefined;
}

/** A burst after the objective and a closed kill ledger support a cause hypothesis. */
export function c4SourceEvidence(hurt: MatchEvent, events: readonly MatchEvent[], scope: CounterRound) {
  if (hurt.actorId !== null || hurt.attrs.weapon != null || scope.players.length !== 10
    || scope.players.some(player => player.official.kills === null || player.afterRecovery?.kills !== player.official.kills)) return;
  const atTick = events.filter(event => event.roundId === hurt.roundId && event.tick === hurt.tick && event.context?.phase === 'LIVE');
  const explosions = atTick.filter(event => event.kind === 'BOMB_EXPLODED' && event.source.eventName === 'bomb_exploded');
  const [explosion] = explosions;
  if (!explosion || explosions.length !== 1 || explosion.source.rowIndex >= hurt.source.rowIndex) return;
  const neighbours = atTick.filter(event => event.kind === 'PLAYER_HURT' && event.source.eventName === 'player_hurt'
    && event.actorId === null && event.targetId !== null && event.targetId !== hurt.targetId && event.attrs.weapon == null
    && event.source.rowIndex > explosion.source.rowIndex && typeof event.attrs.rawHealthDamage === 'number' && event.attrs.rawHealthDamage > 0);
  const peer = neighbours.sort((left, right) => left.source.rowIndex - right.source.rowIndex || left.id.localeCompare(right.id))[0];
  return peer ? { explosion, peer } : undefined;
}
