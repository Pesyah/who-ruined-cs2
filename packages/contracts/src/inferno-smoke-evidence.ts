import type { MatchEvent } from './matches.js';
import type { PrimaryDemoEvidence } from './primary-demo-evidence.js';

export function infernoSmokeBindings(events: readonly MatchEvent[], primary: PrimaryDemoEvidence | undefined,
  tickRate: number | null) {
  const bindings = new Map<string, { startEventId: string; smokeEventId: string }>();
  const tracks = primary?.wire?.infernos;
  if (!tracks?.length || !tickRate) return bindings;
  const frequency = new Map<number, number>();
  for (const track of tracks) {
    if (track.fireOutTick === null) continue;
    const duration = track.fireOutTick - track.startTick;
    frequency.set(duration, (frequency.get(duration) ?? 0) + 1);
  }
  const natural = [...frequency].filter(([, count]) => count >= 3)
    .sort(([lengthA, countA], [lengthB, countB]) => countB - countA || lengthB - lengthA)[0]?.[0];
  if (!natural) return bindings;
  const starts = events.filter(row => row.kind === 'INFERNO_START');
  const ends = events.filter(row => row.kind === 'INFERNO_EXPIRE' && !row.grenadeLifetimeEstimate);
  const smokes = events.filter(row => row.kind === 'SMOKE_DETONATE' && row.source.eventName === 'smokegrenade_detonate');
  const blasts = events.filter(row => row.kind === 'BOMB_EXPLODED');
  for (const track of tracks) {
    const tick = track.fireOutTick;
    // The local normal lifetime provides a control against coincidental natural burnout.
    if (tick === null || tick - track.startTick >= natural - 1) continue;
    const begun = starts.filter(row => row.attrs.entityId === track.entityId && row.tick === track.startTick);
    const [start] = begun;
    if (begun.length !== 1 || !start) continue;
    const stopped = ends.filter(row => row.roundId === start.roundId && row.attrs.entityId === track.entityId && row.tick === tick);
    const [end] = stopped;
    // Newer C4 can also disturb fire and smoke during the post-blast wave.
    if (stopped.length !== 1 || !end || blasts.some(row => row.roundId === end.roundId && row.tick <= tick && tick - row.tick <= tickRate * 1.25)) continue;
    const before = track.samples.find(row => row.tick <= tick - 1 && row.throughTick >= tick - 1);
    const after = track.samples.find(row => row.tick === tick && row.continuous);
    if (!before?.patches.some(patch => patch.burning === true) || !after?.patches.length
      || after.patches.some(patch => patch.burning !== false)) continue;
    const near = smokes.filter(row => {
      if (row.roundId !== end.roundId || row.tick < tick - 1 || row.tick > tick) return false;
      const { x, y, z } = row.attrs;
      return typeof x === 'number' && typeof y === 'number' && typeof z === 'number'
        && before.patches.some(patch => patch.burning === true && patch.position
          && Math.hypot(patch.position[0] - x, patch.position[1] - y, patch.position[2] - z) <= 64);
    });
    if (near.length === 1) bindings.set(end.id, { startEventId: start.id, smokeEventId: near[0]!.id });
  }
  return bindings;
}
