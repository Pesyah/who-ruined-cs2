import { gameplayEnd, isDeathState, nominalGrenadeTicks, type MatchData, type ReplayRoundArtifact,
  type ReplayRoundVisuals } from '@who-ruined/contracts';
import { canonicalGrenadeLifecycles } from './grenade-lifetimes.js';

type ReplayWindow = ReplayRoundArtifact['round'];
type Effect = ReplayRoundVisuals['effects'][number];
type EffectWindow = Pick<Effect, 'kind' | 'start'> & { entityId: number | null; endTick: number | null };
const effectKinds = new Map<string, Effect['kind']>([
  ['SMOKE_DETONATE', 'SMOKE'], ['INFERNO_START', 'FIRE'], ['DECOY_START', 'DECOY'],
]);

function mayRepresentSameEffect(canonical: EffectWindow, historical: EffectWindow): boolean {
  if (canonical.kind !== historical.kind) return false;
  const [canonicalStart] = canonical.start;
  const [historicalStart] = historical.start;
  if (canonical.entityId !== null && historical.entityId !== null) {
    if (canonical.entityId !== historical.entityId) return false;
    // Entity slots are reused. Only a start inside the other observed window
    // or a shared start can bind an observation to this use of the slot.
    return canonicalStart === historicalStart
      || (canonicalStart < historicalStart && canonical.endTick !== null && historicalStart < canonical.endTick)
      || (historicalStart < canonicalStart && historical.endTick !== null && canonicalStart < historical.endTick);
  }
  // Anonymous supplements carry no identity beyond the sampled start. A
  // similar position or common expiry (for example at a reset) is insufficient.
  return canonical.start.every((value, index) => value === historical.start[index]);
}

export function projectReplayEvents(match: MatchData, round: ReplayWindow): ReplayRoundArtifact['events'] {
  const seen = new Set<string>();
  return match.events.flatMap(event => {
    if (event.roundId !== round.id || event.tick < round.startTick || event.tick > round.endTick || seen.has(event.id)) return [];
    seen.add(event.id);
    const postRoundDeath = event.kind === 'PLAYER_DEATH_NONLIVE' && event.context?.phase === 'POST_ROUND';
    const kind = isDeathState(event.kind) || postRoundDeath ? 'KILL'
      : event.kind === 'BOMB_PLANTED' ? 'BOMB_PLANTED'
        : event.kind === 'BOMB_DEFUSED' ? 'BOMB_DEFUSED' : null;
    return kind ? [{ id: event.id, kind, tick: event.tick,
      actorId: event.actorId ?? event.localParticipants?.actorId ?? null,
      targetId: event.targetId ?? event.localParticipants?.targetId ?? null, assisterId: event.assisterId,
      ...(kind === 'KILL' && event.combatContext ? { combatContext: event.combatContext } : {}) }] : [];
  });
}

export function projectReplayVisuals(match: MatchData, round: ReplayWindow, stored: ReplayRoundVisuals | null): ReplayRoundVisuals | null {
  const effects: ReplayRoundVisuals['effects'] = [];
  const continuingEffects: NonNullable<ReplayRoundVisuals['continuingEffects']> = [];
  const canonical: EffectWindow[] = [];
  const finalRound = match.rounds.at(-1);
  const completion = gameplayEnd(match);
  for (const { start, end, contradicted, nextStartTick } of canonicalGrenadeLifecycles(match.events)) {
    const kind = effectKinds.get(start.kind);
    if (!kind || start.tick > round.endTick || (start.roundId !== round.id && (!end || end.tick <= round.startTick))) continue;
    const { x, y, z, entityId } = start.attrs;
    if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number' || ![x, y, z].every(Number.isFinite)
      || start.tick < 0 || (start.tick < round.startTick && !end)) continue;
    const point: Effect['start'] = [start.tick, x, y, z];
    canonical.push({ kind, start: point, endTick: end?.tick ?? null,
      entityId: typeof entityId === 'number' && Number.isSafeInteger(entityId) && entityId > 0 ? entityId : null });
    if (end) {
      if (start.tick >= round.startTick && end.tick <= round.endTick) effects.push({ kind, start: point, endTick: end.tick });
      else continuingEffects.push({ kind, start: point, observedEndTick: end.tick });
      continue;
    }
    // A well-bounded match tail can cut off an active effect. Mid-match uncertainty
    // establishes the start only, so the renderer must not extend it to round end.
    const horizon = completion?.tick ?? finalRound?.endTick;
    const nominal = !contradicted && nextStartTick === undefined && finalRound?.id === round.id && horizon !== undefined
      ? nominalGrenadeTicks(start, match.tickRate, match.primaryEvidence?.sourceVersion, match.events) : null;
    const activeThroughTick = nominal && horizon !== undefined && start.tick + nominal > horizon
      ? Math.min(horizon, round.endTick) : start.tick;
    continuingEffects.push({ kind, start: point, observedEndTick: null, activeThroughTick });
  }
  // One old observation may match several canonical effects at the same point.
  // Keep the canonical lifecycles intact and omit the extra historical copy.
  const independent = (historical: EffectWindow) => !canonical.some(effect => mayRepresentSameEffect(effect, historical));
  for (const effect of stored?.effects ?? []) {
    if (independent({ kind: effect.kind, start: effect.start, entityId: effect.recovery?.entityId ?? null,
      endTick: effect.recovery?.observedEndTick ?? effect.endTick })) effects.push(effect);
  }
  for (const effect of stored?.continuingEffects ?? []) {
    if (independent({ kind: effect.kind, start: effect.start, entityId: null, endTick: effect.observedEndTick })) continuingEffects.push(effect);
  }
  if (!stored && effects.length === 0 && continuingEffects.length === 0) return null;
  return { loadouts: stored?.loadouts ?? [], flights: stored?.flights ?? [], effects: effects.slice(0, 512),
    ...(continuingEffects.length ? { continuingEffects: continuingEffects.slice(0, 512) } : {}) };
}
