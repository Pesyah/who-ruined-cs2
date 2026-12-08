import type { MatchEvent } from './matches.js';
import type { WireDemoEvidence } from './primary-demo-evidence.js';

type PlantedBomb = NonNullable<WireDemoEvidence['plantedBombs']>[number];

export function plantedBombEvidence(plant: MatchEvent, observations: readonly PlantedBomb[]): PlantedBomb | undefined {
  const ownerId = plant.actorId ?? plant.localParticipants?.actorId;
  if (plant.kind !== 'BOMB_PLANTED' || plant.source.eventName !== 'bomb_planted'
    || plant.context?.phase !== 'LIVE' || !ownerId) return;
  const atTick = observations.filter(row => row.tick === plant.tick);
  const [entity] = atTick;
  if (atTick.length === 1 && entity?.ownerId === ownerId && entity.ticking === true && entity.position !== null) return entity;
}
