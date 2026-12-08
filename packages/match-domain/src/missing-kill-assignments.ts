interface Candidate {
  playerId: string;
  weight: number;
}
interface Slot {
  candidates: Candidate[];
}
interface SupportedHistories {
  alternatives: Array<Array<{ playerId: string; relativeSupport: number }>>;
  best: Array<string | null>;
  second: Array<string | null> | null;
}

/** Only assignments competing for a player's credit belong in the same search. */
export function solveLocalKillGroups(slots: readonly Slot[], capacity: ReadonlyMap<string, number>, onBudget: () => void): SupportedHistories | null {
  const pending = new Set(slots.flatMap((slot, index) => slot.candidates.length ? [index] : []));
  const combined: SupportedHistories = { alternatives: slots.map(() => []), best: slots.map(() => null), second: null };
  let any = false;
  while (pending.size) {
    const seed = pending.values().next().value!;
    const group = [seed];
    const players = new Set<string>();
    pending.delete(seed);
    for (const index of group) {
      for (const candidate of slots[index]!.candidates) players.add(candidate.playerId);
      for (const other of pending) {
        if (!slots[other]!.candidates.some(candidate => players.has(candidate.playerId))) continue;
        group.push(other);
        pending.delete(other);
      }
    }
    const local = solveMissingKills(group.map(index => slots[index]!),
      new Map([...players].map(playerId => [playerId, capacity.get(playerId) ?? 0])), 'LOCAL_HYPOTHESES', onBudget);
    if (!local) continue;
    any = true;
    for (const [offset, index] of group.entries()) {
      combined.best[index] = local.best[offset] ?? null;
      combined.alternatives[index] = local.alternatives[offset] ?? [];
    }
    // Keep an alternative for one independent group without multiplying whole-round scenarios.
    if (combined.second) {
      for (const [offset, index] of group.entries()) combined.second[index] = local.best[offset] ?? null;
    } else if (local.second) {
      combined.second = combined.best.slice();
      for (const [offset, index] of group.entries()) combined.second[index] = local.second[offset] ?? null;
    }
  }
  return any ? combined : null;
}

/**
 * Enumerate compatible round histories. A kill credit can be used only once.
 * Local hypotheses may leave credits unassigned to the observed victims.
 */
export function solveMissingKills(
  slots: readonly Slot[], deficits: ReadonlyMap<string, number>, scope: 'CLOSED_ROUND' | 'LOCAL_HYPOTHESES' = 'CLOSED_ROUND',
  onBudget: () => void = () => {},
): SupportedHistories | null {
  const closed = scope === 'CLOSED_ROUND';
  if (!slots.length || [...deficits.values()].some(count => count < 0 || (closed && count > slots.length))) return null;
  if (slots.length > 10) { onBudget(); return null; }
  if (!closed && slots.every(slot => slot.candidates.length === 0)) return null;
  const credit = [...deficits.values()].reduce((sum, value) => sum + value, 0);
  if (credit === 0 || (closed && credit > slots.length)) return null;
  const orderedSlots = slots.map((slot, index) => ({ index, candidates: slot.candidates }))
    .sort((a, b) => a.candidates.length - b.candidates.length || a.index - b.index);
  const remaining = new Map(deficits);
  const assignments: Array<string | null> = Array.from({ length: slots.length }, () => null);
  const support = slots.map(() => new Map<string, number>());
  let best: { weight: number; assignments: Array<string | null> } | undefined;
  let second: typeof best;
  let totalWeight = 0;
  let visits = 0;
  const maxVisits = closed ? 4096 : Math.min(8192, Math.max(256, slots.length * orderedSlots.reduce((n, slot) => n + slot.candidates.length, 0) * 32));
  function walk(depth: number, left: number, weight: number): void {
    if (++visits > maxVisits || (closed && left > orderedSlots.length - depth)) return;
    if (depth === orderedSlots.length) {
      if (closed && left !== 0) return;
      totalWeight += weight;
      if (!best || weight > best.weight) {
        second = best;
        best = { weight, assignments: assignments.slice() };
      } else if (!second || weight > second.weight) {
        second = { weight, assignments: assignments.slice() };
      }
      assignments.forEach((value, index) => {
        if (value !== null) support[index]!.set(value, (support[index]!.get(value) ?? 0) + weight);
      });
      return;
    }
    const slot = orderedSlots[depth]!;
    for (const candidate of slot.candidates) {
      const count = remaining.get(candidate.playerId) ?? 0;
      if (count < 1) continue;
      remaining.set(candidate.playerId, count - 1);
      assignments[slot.index] = candidate.playerId;
      walk(depth + 1, left - 1, weight * candidate.weight);
      remaining.set(candidate.playerId, count);
    }
    assignments[slot.index] = null;
    // The server can count a victim's death without giving an enemy a kill.
    walk(depth + 1, left, weight);
  }
  walk(0, credit, 1);
  if (visits > maxVisits) { onBudget(); return null; }
  if (totalWeight === 0 || !best) return null;
  return {
    alternatives: support.map(values => [...values].map(([playerId, weight]) => ({ playerId, relativeSupport: weight / totalWeight }))
      .sort((a, b) => b.relativeSupport - a.relativeSupport || a.playerId.localeCompare(b.playerId))),
    best: best.assignments,
    second: second?.assignments ?? null,
  };
}
