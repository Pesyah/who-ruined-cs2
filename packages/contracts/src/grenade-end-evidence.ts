import type { MatchEvent, MatchRound } from './matches.js';
import type { PrimaryDemoEvidence } from './primary-demo-evidence.js';

type Timing = { tick: number; mode: 'NOMINAL' | 'ROUND_RESET' | 'FIRE_OUT'; nominalTicks: number };

export function nominalGrenadeTicks(start: MatchEvent, tickRate: number | null,
  version: PrimaryDemoEvidence['sourceVersion'], throws: readonly MatchEvent[]): number | undefined {
  const patch = Number(version?.patch);
  // Source 2 recording builds covered by the measured Valve corpus. The exact
  // expiry event for smoke includes the end of its dissipation interval.
  if (!tickRate || tickRate !== 64 || patch < 14023 || patch > 14200 || !Number.isInteger(patch)) return;
  if (start.kind === 'SMOKE_DETONATE') return 1412;
  if (start.kind === 'DECOY_START') return 15 * tickRate;
  if (start.kind !== 'INFERNO_START') return;
  const matching = throws.filter(event => event.kind === 'WEAPON_FIRE' && event.actorId !== null
    && event.actorId === start.actorId && event.roundId === start.roundId
    && event.tick <= start.tick && start.tick - event.tick <= 4 * tickRate
    && (event.attrs.weapon === 'weapon_molotov' || event.attrs.weapon === 'weapon_incgrenade'));
  if (matching.length !== 1) return;
  // Observed 64 Hz endpoints with one tick of scheduling variation.
  if (matching[0]?.attrs.weapon === 'weapon_molotov') return 449;
  if (patch >= 14101) return 352;
  if (patch >= 14074) return 353;
}

export function inferGrenadeEnd(start: MatchEvent, round: MatchRound, next: MatchRound | undefined,
  tickRate: number | null, primary: PrimaryDemoEvidence | undefined, events: readonly MatchEvent[],
  observedThroughTick: number): Timing | undefined {
  if (start.context?.phase !== 'LIVE' || !round.isValid || round.freezeEndTick === null || start.tick < round.freezeEndTick
    || start.tick > round.endTick || typeof start.attrs.entityId !== 'number' || start.attrs.entityId <= 0
    || !['x', 'y', 'z'].every(axis => typeof start.attrs[axis] === 'number')) return;
  const nominalTicks = nominalGrenadeTicks(start, tickRate, primary?.sourceVersion, events);
  const infernos = start.kind === 'INFERNO_START' ? primary?.wire?.infernos.filter(row => row.entityId === start.attrs.entityId
    && Math.abs(row.startTick - start.tick) <= 2 && row.fireOutTick !== null && row.fireOutTick > start.tick
    && row.fireOutTick <= (next?.startTick ?? observedThroughTick)) : undefined;
  if (infernos?.length === 1) return { tick: infernos[0]!.fireOutTick!, mode: 'FIRE_OUT', nominalTicks: nominalTicks ?? 0 };
  if (!nominalTicks) return;
  const natural = start.tick + nominalTicks;
  if (next && natural >= next.startTick - 1) {
    // At least two distinct native respawns on a verified round transition
    // distinguish a round reset from a final score or the end of the demo.
    const witnessed = new Map<number, Set<string>>();
    for (const event of events) {
      const player = event.targetId ?? event.actorId;
      if (event.kind !== 'PLAYER_SPAWN' || event.source.eventName !== 'player_spawn' || !player
        || event.tick <= start.tick || event.tick < round.endTick || event.tick < next.startTick - 1
        || event.tick > next.startTick || event.tick > natural) continue;
      const players = witnessed.get(event.tick) ?? new Set<string>();
      players.add(player);
      witnessed.set(event.tick, players);
    }
    const candidates = [...witnessed].filter(([, players]) => players.size >= 2);
    if (next.ordinal === round.ordinal + 1 && round.winnerTeamId && next.isValid && candidates.length === 1) {
      return { tick: candidates[0]![0], mode: 'ROUND_RESET', nominalTicks };
    }
    if (natural >= next.startTick) return;
  }
  return natural <= observedThroughTick ? { tick: natural, mode: 'NOMINAL', nominalTicks } : undefined;
}

export function grenadeEndPhase(timing: Timing, round: MatchRound): 'LIVE' | 'POST_ROUND' {
  return timing.mode === 'ROUND_RESET' || timing.tick > (round.winnerDecidedTick ?? round.endTick) ? 'POST_ROUND' : 'LIVE';
}
