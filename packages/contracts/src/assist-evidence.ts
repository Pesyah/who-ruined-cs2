import type { MatchEvent } from './matches.js';
import type { ServerReconciliation } from './server-reconciliation.js';

type Scope = ServerReconciliation['rounds'][number];

export function assistEvidence(scope: Scope, roundEvents: readonly MatchEvent[], tickRate: number | null) {
  const result = new Map<string, { playerId: string; eventId: string; effect: 'FLASH' | 'DAMAGE' }>();
  const scoped = roundEvents.filter(event => event.roundId === scope.roundId && event.context?.phase === 'LIVE'
    && event.tick > scope.beforeTick && event.tick <= scope.throughTick);
  const deaths = scoped.filter(event => event.kind === 'PLAYER_DEATH');
  const recorded = new Map<string, number>();
  for (const death of deaths) if (death.assisterId && !death.assistRecovery && death.targetId && death.assisterId !== death.targetId) {
    recorded.set(death.assisterId, (recorded.get(death.assisterId) ?? 0) + 1);
  }
  const deficits = new Map(scope.players.flatMap(player => player.official.assists === null ? []
    : [[player.playerId, player.official.assists - (recorded.get(player.playerId) ?? 0)] as const]));
  if (![...deficits.values()].some(value => value > 0)) return result;
  const slots = deaths.flatMap(death => {
    if ((death.assisterId !== null && !death.assistRecovery) || !death.actorId || !death.targetId
      || death.attrs.friendlyFire !== false || death.actorId === death.targetId || death.source.eventName !== 'player_death'
      || !death.context?.actorTeamId || (death.attrs.assistedFlash !== true && death.attrs.assistedFlash !== false)) return [];
    const wantsFlash = death.attrs.assistedFlash === true;
    const starts = scoped.filter(event => event.targetId === death.targetId && event.tick < death.tick
      && (event.kind === 'PLAYER_SPAWN' || event.kind === 'PLAYER_DEATH'));
    const lifeStart = starts.reduce((latest, event) => Math.max(latest, event.tick), scope.beforeTick);
    const known = new Map<string, MatchEvent>();
    for (const hit of scoped) {
      if (!hit.actorId || hit.actorId === death.actorId || hit.actorId === death.targetId || hit.targetId !== death.targetId
        || hit.context?.actorTeamId !== death.context.actorTeamId || hit.tick <= lifeStart || hit.tick > death.tick
        || (hit.tick === death.tick && hit.source.rowIndex >= death.source.rowIndex)) continue;
      const observed = wantsFlash
        ? hit.kind === 'PLAYER_BLIND' && tickRate !== null && typeof hit.attrs.blindDuration === 'number'
          && hit.attrs.blindDuration > 0 && hit.tick + hit.attrs.blindDuration * tickRate >= death.tick
        : hit.kind === 'PLAYER_HURT' && typeof hit.attrs.rawHealthDamage === 'number' && hit.attrs.rawHealthDamage > 0
          && typeof hit.attrs.healthAfter === 'number' && hit.attrs.healthAfter > 0;
      if (observed && ((deficits.get(hit.actorId) ?? 1) > 0) && hit.tick >= (known.get(hit.actorId)?.tick ?? 0)) known.set(hit.actorId, hit);
    }
    return [{ death, known, effect: wantsFlash ? 'FLASH' as const : 'DAMAGE' as const }];
  });
  for (const { death, known, effect } of slots) {
    const [actor] = known.keys();
    if (known.size !== 1 || !actor || slots.filter(slot => slot.known.has(actor)).length !== deficits.get(actor)) continue;
    result.set(death.id, { playerId: actor, eventId: known.get(actor)!.id, effect });
  }
  return result;
}
