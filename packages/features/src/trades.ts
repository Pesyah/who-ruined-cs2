import type { MatchData, MatchEvent } from '@who-ruined/contracts';

export const TRADE_WINDOW_SECONDS = 5 as const;
export const H2_E2_TRADE_CONTRACT_VERSION = 'h2-e2-canonical-trade@1-research' as const;
export type SameTickPolicy = 'STRICT_LATER_TICK' | 'ROW_INDEX_ORDERED' | 'SOURCE_EVENT_ORDERED';

export type CanonicalTradeLink = {
  originalDeathEventId: string;
  revengeDeathEventId: string;
  roundId: string;
  victimPlayerId: string;
  originalKillerPlayerId: string;
  traderPlayerId: string;
  delayTicks: number;
  delaySeconds: number;
  confirmationState: 'CONFIRMED_STRICT_TICK' | 'CONFIRMED_ROW_INDEX_ORDER';
  evidence: {
    eventIds: [string, string];
    sourceRowIndexes: [number, number];
    victimTeamId: string;
    originalKillerTeamId: string;
  };
};

export type CanonicalTradeResult = {
  schemaVersion: typeof H2_E2_TRADE_CONTRACT_VERSION;
  sameTickPolicy: SameTickPolicy;
  availability: {
    status: 'AVAILABLE' | 'UNAVAILABLE';
    reason: 'TICK_RATE_UNAVAILABLE' | null;
  };
  links: CanonicalTradeLink[];
  diagnostics: {
    inputDeathEvents: number;
    eligibleDeathEvents: number;
    rejectedDuplicateEventIds: string[];
    rejectedEventIds: string[];
    candidatePairs: number;
    matchingAlgorithm: 'MIN_COST_MAX_FLOW';
    polynomialBound: 'O(F*V*E) per round';
  };
};

type ConfirmedDeath = {
  event: MatchEvent;
  actorId: string;
  targetId: string;
  actorTeamId: string;
  targetTeamId: string;
};

type Candidate = {
  original: ConfirmedDeath;
  revenge: ConfirmedDeath;
  delayTicks: number;
};

type FlowEdge = {
  to: number;
  reverse: number;
  capacity: number;
  cost: number;
  candidate: Candidate | null;
};

function eventOrder(event: MatchEvent): [number, number, string] {
  return [event.tick, event.source.rowIndex, event.id];
}

function compareEvents(left: MatchEvent, right: MatchEvent): number {
  const a = eventOrder(left);
  const b = eventOrder(right);
  return a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]);
}

function isAfter(
  original: MatchEvent,
  revenge: MatchEvent,
  policy: SameTickPolicy,
): boolean {
  if (revenge.tick > original.tick) return true;
  if (revenge.tick !== original.tick) return false;
  if (policy === 'ROW_INDEX_ORDERED') return revenge.source.rowIndex > original.source.rowIndex;
  return policy === 'SOURCE_EVENT_ORDERED'
    && original.source.channel === 'SOURCE2_GAME_EVENT' && revenge.source.channel === 'SOURCE2_GAME_EVENT'
    && original.source.eventName === 'player_death' && revenge.source.eventName === 'player_death'
    && original.source.channelRowIndex !== undefined && revenge.source.channelRowIndex !== undefined
    && revenge.source.channelRowIndex > original.source.channelRowIndex;
}

function confirmedDeaths(match: MatchData): {
  deaths: ConfirmedDeath[];
  duplicateIds: string[];
  rejectedIds: string[];
  inputDeathEvents: number;
} {
  const allIdCounts = new Map<string, number>();
  for (const event of match.events) {
    allIdCounts.set(event.id, (allIdCounts.get(event.id) ?? 0) + 1);
  }
  const duplicateIds = [...allIdCounts]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort();
  const duplicateIdSet = new Set(duplicateIds);
  const validRoundIds = new Set(match.rounds.filter((round) => round.isValid).map((round) => round.id));
  const teamByPlayer = new Map(match.players.map((player) => [player.id, player.teamId]));
  const input = match.events.filter((event) => event.kind === 'PLAYER_DEATH');
  const rejectedIds: string[] = [];
  const deaths: ConfirmedDeath[] = [];

  for (const event of input) {
    const actorId = event.actorId;
    const targetId = event.targetId;
    const actorTeamId = actorId ? teamByPlayer.get(actorId) : undefined;
    const targetTeamId = targetId ? teamByPlayer.get(targetId) : undefined;
    const contextConsistent = !event.context || (
      (event.context.actorTeamId === null || event.context.actorTeamId === actorTeamId)
      && (event.context.targetTeamId === null || event.context.targetTeamId === targetTeamId)
    );
    const accepted = !duplicateIdSet.has(event.id)
      && validRoundIds.has(event.roundId)
      && event.context?.phase === 'LIVE'
      && Boolean(actorId && targetId && actorTeamId && targetTeamId)
      && actorId !== targetId
      && actorTeamId !== targetTeamId
      && event.attrs.friendlyFire !== true
      && event.attrs.suicide !== true
      && contextConsistent;
    if (!accepted || !actorId || !targetId || !actorTeamId || !targetTeamId) {
      rejectedIds.push(event.id);
      continue;
    }
    deaths.push({ event, actorId, targetId, actorTeamId, targetTeamId });
  }

  return {
    deaths: deaths.sort((left, right) => compareEvents(left.event, right.event)),
    duplicateIds,
    rejectedIds: [...new Set(rejectedIds)].sort(),
    inputDeathEvents: input.length,
  };
}

function addEdge(
  graph: FlowEdge[][],
  from: number,
  to: number,
  capacity: number,
  cost: number,
  candidate: Candidate | null = null,
): FlowEdge {
  const forward: FlowEdge = {
    to,
    reverse: graph[to]!.length,
    capacity,
    cost,
    candidate,
  };
  const reverse: FlowEdge = {
    to: from,
    reverse: graph[from]!.length,
    capacity: 0,
    cost: -cost,
    candidate: null,
  };
  graph[from]!.push(forward);
  graph[to]!.push(reverse);
  return forward;
}

/**
 * Maximum cardinality first, minimum total tick delay second. Stable node and
 * edge insertion by event ID provides the final deterministic tie-break.
 * Successive shortest augmenting paths are polynomial, unlike subset search.
 */
function minimumCostMaximumMatching(
  deaths: readonly ConfirmedDeath[],
  candidates: readonly Candidate[],
): Candidate[] {
  if (candidates.length === 0) return [];
  const originals = [...new Map(candidates.map((candidate) => [
    candidate.original.event.id,
    candidate.original,
  ])).values()].sort((left, right) => left.event.id.localeCompare(right.event.id));
  const revenges = [...new Map(candidates.map((candidate) => [
    candidate.revenge.event.id,
    candidate.revenge,
  ])).values()].sort((left, right) => left.event.id.localeCompare(right.event.id));
  const source = 0;
  const originalOffset = 1;
  const revengeOffset = originalOffset + originals.length;
  const sink = revengeOffset + revenges.length;
  const graph = Array.from({ length: sink + 1 }, (): FlowEdge[] => []);
  const originalIndex = new Map(originals.map((death, index) => [death.event.id, originalOffset + index]));
  const revengeIndex = new Map(revenges.map((death, index) => [death.event.id, revengeOffset + index]));
  const candidateEdges: FlowEdge[] = [];

  for (const original of originals) addEdge(graph, source, originalIndex.get(original.event.id)!, 1, 0);
  for (const revenge of revenges) addEdge(graph, revengeIndex.get(revenge.event.id)!, sink, 1, 0);
  for (const candidate of [...candidates].sort((left, right) => (
    left.original.event.id.localeCompare(right.original.event.id)
    || left.revenge.event.id.localeCompare(right.revenge.event.id)
  ))) {
    candidateEdges.push(addEdge(
      graph,
      originalIndex.get(candidate.original.event.id)!,
      revengeIndex.get(candidate.revenge.event.id)!,
      1,
      candidate.delayTicks,
      candidate,
    ));
  }

  while (true) {
    const distance = Array<number>(graph.length).fill(Number.POSITIVE_INFINITY);
    const previousNode = Array<number>(graph.length).fill(-1);
    const previousEdge = Array<number>(graph.length).fill(-1);
    distance[source] = 0;

    for (let pass = 0; pass < graph.length - 1; pass += 1) {
      let changed = false;
      for (let from = 0; from < graph.length; from += 1) {
        if (!Number.isFinite(distance[from])) continue;
        for (let edgeIndex = 0; edgeIndex < graph[from]!.length; edgeIndex += 1) {
          const edge = graph[from]![edgeIndex]!;
          if (edge.capacity === 0) continue;
          const nextDistance = distance[from]! + edge.cost;
          if (nextDistance >= distance[edge.to]!) continue;
          distance[edge.to] = nextDistance;
          previousNode[edge.to] = from;
          previousEdge[edge.to] = edgeIndex;
          changed = true;
        }
      }
      if (!changed) break;
    }
    if (!Number.isFinite(distance[sink])) break;

    for (let node = sink; node !== source;) {
      const from = previousNode[node]!;
      const edgeIndex = previousEdge[node]!;
      if (from < 0 || edgeIndex < 0) throw new Error('H2_E2_MATCHING_PATH_INCOMPLETE');
      const edge = graph[from]![edgeIndex]!;
      edge.capacity -= 1;
      graph[node]![edge.reverse]!.capacity += 1;
      node = from;
    }
  }

  const selected = candidateEdges
    .filter((edge) => edge.capacity === 0 && edge.candidate !== null)
    .map((edge) => edge.candidate!);
  const originalIds = new Set(selected.map((candidate) => candidate.original.event.id));
  const revengeIds = new Set(selected.map((candidate) => candidate.revenge.event.id));
  if (originalIds.size !== selected.length || revengeIds.size !== selected.length) {
    throw new Error('H2_E2_ONE_TO_ONE_INTEGRITY_MISMATCH');
  }
  if (deaths.length < originalIds.size || deaths.length < revengeIds.size) {
    throw new Error('H2_E2_MATCHING_REFERENCES_UNKNOWN_DEATH');
  }
  return selected.sort((left, right) => (
    compareEvents(left.original.event, right.original.event)
    || left.revenge.event.id.localeCompare(right.revenge.event.id)
  ));
}

export function buildCanonicalTradeLinks(
  match: MatchData,
  options: { sameTickPolicy?: SameTickPolicy } = {},
): CanonicalTradeResult {
  const sameTickPolicy = options.sameTickPolicy ?? 'STRICT_LATER_TICK';
  const tickRate = match.tickRate;
  const confirmed = confirmedDeaths(match);
  const baseDiagnostics = {
    inputDeathEvents: confirmed.inputDeathEvents,
    eligibleDeathEvents: confirmed.deaths.length,
    rejectedDuplicateEventIds: confirmed.duplicateIds,
    rejectedEventIds: confirmed.rejectedIds,
    candidatePairs: 0,
    matchingAlgorithm: 'MIN_COST_MAX_FLOW' as const,
    polynomialBound: 'O(F*V*E) per round' as const,
  };
  if (typeof tickRate !== 'number' || !Number.isFinite(tickRate) || tickRate <= 0) {
    return {
      schemaVersion: H2_E2_TRADE_CONTRACT_VERSION,
      sameTickPolicy,
      availability: { status: 'UNAVAILABLE', reason: 'TICK_RATE_UNAVAILABLE' },
      links: [],
      diagnostics: baseDiagnostics,
    };
  }

  const selected: Candidate[] = [];
  let candidatePairs = 0;
  const roundIds = [...new Set(confirmed.deaths.map((death) => death.event.roundId))].sort();
  for (const roundId of roundIds) {
    const deaths = confirmed.deaths.filter((death) => death.event.roundId === roundId);
    const candidates: Candidate[] = [];
    for (const original of deaths) {
      for (const revenge of deaths) {
        if (original.event.id === revenge.event.id
          || revenge.targetId !== original.actorId
          || revenge.actorTeamId !== original.targetTeamId
          || !isAfter(original.event, revenge.event, sameTickPolicy)) continue;
        const delayTicks = revenge.event.tick - original.event.tick;
        if (delayTicks / tickRate > TRADE_WINDOW_SECONDS) continue;
        candidates.push({ original, revenge, delayTicks });
      }
    }
    candidatePairs += candidates.length;
    selected.push(...minimumCostMaximumMatching(deaths, candidates));
  }

  return {
    schemaVersion: H2_E2_TRADE_CONTRACT_VERSION,
    sameTickPolicy,
    availability: { status: 'AVAILABLE', reason: null },
    links: selected.map((candidate): CanonicalTradeLink => ({
      originalDeathEventId: candidate.original.event.id,
      revengeDeathEventId: candidate.revenge.event.id,
      roundId: candidate.original.event.roundId,
      victimPlayerId: candidate.original.targetId,
      originalKillerPlayerId: candidate.original.actorId,
      traderPlayerId: candidate.revenge.actorId,
      delayTicks: candidate.delayTicks,
      delaySeconds: candidate.delayTicks / tickRate,
      confirmationState: candidate.delayTicks === 0
        ? 'CONFIRMED_ROW_INDEX_ORDER'
        : 'CONFIRMED_STRICT_TICK',
      evidence: {
        eventIds: [candidate.original.event.id, candidate.revenge.event.id],
        sourceRowIndexes: candidate.delayTicks === 0 && sameTickPolicy === 'SOURCE_EVENT_ORDERED'
          ? [candidate.original.event.source.channelRowIndex!, candidate.revenge.event.source.channelRowIndex!]
          : [
          candidate.original.event.source.rowIndex,
          candidate.revenge.event.source.rowIndex,
        ],
        victimTeamId: candidate.original.targetTeamId,
        originalKillerTeamId: candidate.original.actorTeamId,
      },
    })),
    diagnostics: { ...baseDiagnostics, candidatePairs },
  };
}

