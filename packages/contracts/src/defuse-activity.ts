import type { MatchData, MatchEvent, MatchRound } from './matches.js';
import type { PrimaryDemoEvidence } from './primary-demo-evidence.js';

type Stop = NonNullable<PrimaryDemoEvidence['defuseStops']>[number];

/** Match a timer observation to the one native attempt it can describe. */
export function bindDefuseActivityStop(
  round: MatchRound, objectives: readonly MatchEvent[], stop: Stop,
): { plant: MatchEvent; begin: MatchEvent } | null {
  if (!round.isValid || round.freezeEndTick === null || stop.plantTick < round.freezeEndTick
    || stop.firstInactiveTick > round.endTick) return null;
  const plants = objectives.filter(event => event.kind === 'BOMB_PLANTED' && event.tick === stop.plantTick
    && event.roundId === round.id && event.context?.phase === 'LIVE');
  const begins = objectives.filter(event => event.kind === 'BOMB_BEGIN_DEFUSE' && event.tick === stop.beginTick
    && event.roundId === round.id && event.context?.phase === 'LIVE');
  const [plant] = plants;
  const [begin] = begins;
  if (!plant || !begin || plants.length !== 1 || begins.length !== 1 || begin.actorId !== stop.playerId
    || begin.source.eventName !== 'bomb_begindefuse') return null;
  if (plant.attrs.objectId != null && begin.attrs.objectId != null && plant.attrs.objectId !== begin.attrs.objectId) return null;
  if (objectives.some(event => event.roundId === round.id && event.id !== plant.id && event.id !== begin.id
    && event.tick >= stop.plantTick && event.tick <= stop.firstInactiveTick
    && (['BOMB_PLANTED', 'BOMB_DEFUSED', 'BOMB_EXPLODED', 'BOMB_DROPPED', 'BOMB_PICKUP'].includes(event.kind)
      || event.tick >= stop.beginTick && ['BOMB_BEGIN_DEFUSE', 'BOMB_ABORT_DEFUSE'].includes(event.kind)))) return null;
  return { plant, begin };
}

export function defuseActivityBindings(
  match: Pick<MatchData, 'rounds' | 'events' | 'primaryEvidence'>,
): Map<string, { plant: MatchEvent; begin: MatchEvent; observationIndex: number }> {
  const objectives = match.events.filter(event => event.kind.startsWith('BOMB_'));
  const bindings = new Map<string, { plant: MatchEvent; begin: MatchEvent; observationIndex: number }>();
  const ambiguous = new Set<string>();
  for (const [observationIndex, stop] of (match.primaryEvidence?.defuseStops ?? []).entries()) {
    const round = match.rounds.find(row => row.isValid && row.freezeEndTick !== null
      && row.freezeEndTick <= stop.plantTick && row.endTick >= stop.firstInactiveTick);
    if (!round) continue;
    const binding = bindDefuseActivityStop(round, objectives, stop);
    if (!binding) continue;
    const id = binding.begin.id;
    if (bindings.has(id)) {
      bindings.delete(id);
      ambiguous.add(id);
    } else if (!ambiguous.has(id)) {
      bindings.set(id, { ...binding, observationIndex });
    }
  }
  return bindings;
}
