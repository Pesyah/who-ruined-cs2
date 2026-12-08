import { isPlayerDamageWeapon, type MatchEvent, type MatchRound, type ServerCounterEvidence, type ServerCounters,
  type ServerReconciliation, type StateReconstruction } from '@who-ruined/contracts';
import { solveLocalKillGroups, solveMissingKills } from './missing-kill-assignments.js';

type Chronology = NonNullable<ServerReconciliation['rounds'][number]['players'][number]['events']>;
type ScopedRound = ServerReconciliation['rounds'][number];
type ResolvedDeath = ServerReconciliation['deaths'][number];
export interface RoundDeathResolution {
  deaths: ResolvedDeath[];
  scenarios: ServerReconciliation['scenarios'];
  hypothesisBudgetExceeded?: number;
}
type ServerRound = ServerCounterEvidence['rounds'][number];
type SeriesItem = ServerRound['players'][number] & {
  roundId: string; ordinal: number; official: ServerCounters; beforeTick: number; throughTick: number; matchEnded: boolean;
};
const counterKeys = ['kills', 'deaths', 'assists', 'headshotKills', 'damage', 'utilityDamage', 'enemiesFlashed'] as const;
const newChronology = (): Chronology => ({ kills: 0, deaths: 0, assists: 0, headshotKills: 0 });

function delta(start: ServerCounters, end: ServerCounters): ServerCounters {
  return Object.fromEntries(counterKeys.map(field => {
    const first = start[field];
    const last = end[field];
    return [field, first !== null && last !== null && last >= first ? last - first : null];
  })) as ServerCounters;
}

function sumBlock(block: SeriesItem[]): ServerCounters {
  return Object.fromEntries(counterKeys.map(field => {
    if (block.some((row, index) => row.official[field] === null || (index > 0 && block[index - 1]!.end[field] !== row.start[field]))) {
      return [field, null];
    }
    return [field, block.reduce((sum, row) => sum + (row.official[field] ?? 0), 0)];
  })) as ServerCounters;
}

export function countPublishedChronology(events: readonly MatchEvent[], ids: ReadonlySet<string>,
  window?: Pick<ScopedRound, 'beforeTick' | 'throughTick'>, includePostRound = false): Map<string, Chronology> {
  const counts = new Map<string, Chronology>([...ids].map(id => [id, newChronology()]));
  for (const event of events) {
    const liveDeath = event.kind === 'PLAYER_DEATH' && event.context?.phase === 'LIVE';
    const recordedPostRoundDeath = includePostRound && window !== undefined && event.kind === 'PLAYER_DEATH_NONLIVE'
      && event.context?.phase === 'POST_ROUND' && event.source.eventName === 'player_death';
    if ((!liveDeath && !recordedPostRoundDeath) || (window && (event.tick <= window.beforeTick || event.tick > window.throughTick))) continue;
    const target = event.targetId ? counts.get(event.targetId) : undefined;
    const actor = event.actorId ? counts.get(event.actorId) : undefined;
    const assist = event.assisterId ? counts.get(event.assisterId) : undefined;
    if (target) target.deaths!++;
    if (actor && event.targetId !== null && event.actorId !== event.targetId && event.attrs.friendlyFire === false) {
      actor.kills!++;
      if (event.attrs.headshot === true) actor.headshotKills!++;
    }
    if (assist && event.targetId !== null && event.assisterId !== event.targetId) assist.assists!++;
  }
  return counts;
}

function reconcileDeaths(
  round: ScopedRound, events: MatchEvent[], scan: StateReconstruction | undefined,
  points: ServerCounterEvidence['killChanges'], shots: ReadonlySet<string>,
): RoundDeathResolution {
  if (!scan) return { deaths: [], scenarios: [] };
  const deficits = new Map<string, number>();
  const deaths: Array<{ playerId: string; side: 2 | 3; tick: number; transitionId: string }> = [];
  let contradictory = round.players.length !== 10;
  for (const player of round.players) {
    const { official, events: counts, playerId, side } = player;
    if (official.kills === null || official.deaths === null || !counts) contradictory = true;
    if (!counts) continue;
    const knownKills = counts?.kills ?? 0;
    const knownDeaths = counts?.deaths ?? 0;
    if ((official.kills !== null && official.kills < knownKills) || (official.deaths !== null && official.deaths < knownDeaths)) contradictory = true;
    if (official.kills !== null && official.kills > knownKills) deficits.set(playerId, official.kills - knownKills);
    if (official.deaths === null || official.deaths <= knownDeaths) continue;
    const candidates = scan.transitions.filter(row => row.field === 'ALIVE' && row.certainty === 'EXACT_TICK'
      && row.playerId === playerId && row.deathCounter
      && row.afterTick >= round.beforeTick && row.throughTick <= round.throughTick
      && !events.some(event => (event.kind === 'PLAYER_DEATH' || event.kind === 'PLAYER_DEATH_NONLIVE')
        && (event.targetId === playerId || event.targetId === null)
        && Math.abs(event.tick - row.throughTick) <= 1));
    if (candidates.length !== official.deaths - knownDeaths) { contradictory = true; continue; }
    for (const row of candidates) deaths.push({ playerId, side, tick: row.throughTick, transitionId: row.id });
  }
  if (!deaths.length) return { deaths: [], scenarios: [] };
  const usedKills = new Set(events.filter(event => event.kind === 'PLAYER_DEATH' && event.actorId)
    .map(event => `${event.actorId}:${event.tick}`));
  const packet = new Set(points.filter(point => point.increment === 1 && !usedKills.has(`${point.playerId}:${point.tick}`))
    .map(point => `${point.playerId}:${point.tick}`));
  const committedElsewhere = new Set(round.players.flatMap(player => {
    const known = player.events?.kills;
    if (known == null || player.official.kills == null || player.official.kills - known !== 1) return [];
    const p = points.filter(point => point.playerId === player.playerId && point.increment === 1
      && point.tick > round.beforeTick && point.tick <= round.throughTick && !usedKills.has(`${point.playerId}:${point.tick}`));
    return p.length === 1 ? [`${player.playerId}:${p[0]!.tick}`] : [];
  }));
  const transitions = new Map(scan.transitions.map(row => [row.id, row]));
  const independent = deaths.map(death => {
    const impacts = scan.actions.filter(row => row.kind === 'BULLET_IMPACT' && row.tick === death.tick && row.targetId === death.playerId);
    const [impact] = impacts;
    if (impacts.length !== 1 || !impact) return;
    const hp = transitions.get(impact.anchors[1]!);
    const life = transitions.get(death.transitionId);
    const actor = round.players.find(player => player.playerId === impact.actorId && player.side !== death.side && player.events !== null);
    if (!actor || hp?.field !== 'HEALTH' || hp.after !== 0 || !life || hp.pawnId !== life.pawnId) return;
    const incidents = events.filter(row => row.tick === death.tick && row.context?.phase === 'LIVE');
    const hurts = incidents.filter(row => row.kind === 'PLAYER_HURT' && (row.targetId === death.playerId || row.targetId === null));
    if (hurts.length > 1 || hurts.some(row => row.targetId === null || row.actorId !== impact.actorId
      || (row.attrs.weapon != null && !isPlayerDamageWeapon(row.attrs.weapon)))
      || incidents.some(row => row.kind === 'BOMB_EXPLODED' || row.kind === 'HE_DETONATE')) return;
    return impact;
  });
  const independentCount = new Map<string, number>();
  for (const impact of independent) if (impact) independentCount.set(impact.actorId, (independentCount.get(impact.actorId) ?? 0) + 1);
  const direct = independent.map(impact => {
    if (!impact) return;
    const actor = round.players.find(player => player.playerId === impact.actorId);
    if (actor?.official.kills === null || (deficits.get(impact.actorId) ?? 0) >= (independentCount.get(impact.actorId) ?? 0)) return impact;
  });
  const slots = deaths.map((death, index) => {
    const hurts = events.filter(event => event.kind === 'PLAYER_HURT' && event.source.eventName === 'player_hurt'
      && event.context?.phase === 'LIVE' && event.targetId === death.playerId && Math.abs(event.tick - death.tick) <= 1);
    const hurt = hurts.length === 1 && hurts[0]!.tick === death.tick && hurts[0]!.attrs.healthAfter === 0 ? hurts[0] : undefined;
    const recordedAttacker = hurt && (hurt.linkedRecovery?.method === 'HIT_FROM_SCANNED_IMPACT'
      || ((!hurt.linkedRecovery && !hurt.fieldRecovery?.fields.some(field => field.field === 'attackerPlayerId'))
        && isPlayerDamageWeapon(hurt.attrs.weapon))) ? hurt.actorId : null;
    return { candidates: round.players.flatMap(player => {
      if (!player.events || player.side === death.side || (!deficits.has(player.playerId) && player.official.kills !== null)) return [];
      if (recordedAttacker && recordedAttacker !== player.playerId) return [];
      if (direct[index] && direct[index].actorId !== player.playerId) return [];
      const k = `${player.playerId}:${death.tick}`;
      // Packet-local K increments corroborate an assignment. A counter read
      // elsewhere in the round can be late, so it only changes relative support.
      const packetWeight = packet.has(k) ? 4 : [...committedElsewhere].some(value => value.startsWith(`${player.playerId}:`)) ? 0.5 : 1;
      const observedShot = shots.has(k);
      const nearShotAndCounter = [-1, 0, 1].some(offset => shots.has(`${player.playerId}:${death.tick + offset}`))
        && [-1, 0, 1].some(offset => packet.has(`${player.playerId}:${death.tick + offset}`));
      const linkedImpact = scan.actions.some(action => action.kind === 'BULLET_IMPACT' && action.tick === death.tick
        && action.targetId === death.playerId && action.actorId === player.playerId);
      return [{ playerId: player.playerId, weight: packetWeight * (observedShot ? 2 : 1),
        localWeight: nearShotAndCounter ? 8 : recordedAttacker === player.playerId || linkedImpact ? 4 : null }];
    }) };
  });
  let budgetExceeded = 0;
  const exhausted = () => { budgetExceeded++; };
  const closed = contradictory ? null : solveMissingKills(slots, deficits, 'CLOSED_ROUND', exhausted);
  // An unrelated gap or a truncated search does not veto independently supported local hypotheses.
  // The unassigned alternative has weight 1. These weights are relative support, not probabilities.
  const localCapacity = new Map(deficits);
  for (const player of round.players) {
    if (player.official.kills === null) {
      const supported = slots.filter(slot => slot.candidates.some(candidate => candidate.playerId === player.playerId && candidate.localWeight !== null));
      if (supported.length) localCapacity.set(player.playerId, 1);
    }
  }
  const solved = closed ?? solveLocalKillGroups(slots.map(slot => ({
    candidates: slot.candidates.flatMap(candidate => candidate.localWeight === null
      ? [] : [{ playerId: candidate.playerId, weight: candidate.localWeight }]),
  })), localCapacity, exhausted);
  const directActors = new Set(direct.flatMap(impact => impact ? [impact.actorId] : []));
  const resolved = deaths.map((death, index): ResolvedDeath => {
    const alternatives = solved?.alternatives[index] ?? [];
    const best = alternatives[0];
    const matchingImpact = best && scan.actions.filter(row => row.kind === 'BULLET_IMPACT' && row.tick === death.tick && row.targetId === death.playerId);
    const impact = matchingImpact && matchingImpact.length === 1 ? matchingImpact[0] : undefined;
    const established = direct[index] ?? (closed && best && best.relativeSupport >= 1 - Number.EPSILON && impact?.actorId === best.playerId
      && packet.has(`${best.playerId}:${death.tick}`) && deaths.filter(other => other.tick === death.tick).length === 1 ? impact : undefined);
    const estimated = best && best.playerId === solved?.best[index] && best.relativeSupport >= 0.75
      && best.relativeSupport > (alternatives[1]?.relativeSupport ?? 0) && !directActors.has(best.playerId);
    const attacker: ResolvedDeath['attacker'] = established ? {
      status: 'RECOVERED', playerId: established.actorId, alternatives: [], bulletImpactAnchor: established.anchors[1]!,
    } : estimated ? { status: 'ESTIMATED', playerId: best.playerId, alternatives }
      : { status: 'UNAVAILABLE', playerId: null, alternatives };
    return { roundId: round.roundId, victimId: death.playerId, tick: death.tick,
      transitionId: death.transitionId, deathStatus: 'RECOVERED', attacker };
  });
  const scenarios: ServerReconciliation['scenarios'] = [];
  if (solved && deaths.length <= 10 && resolved.some(row => row.attacker.status !== 'RECOVERED')) {
    for (const [rank, choices] of [[1, solved.best], [2, solved.second]] as const) {
      if (!choices) continue;
      scenarios.push({ roundId: round.roundId, status: 'ESTIMATED', rank,
        assignments: choices.map((playerId, index) => ({ playerId: resolved[index]!.attacker.status === 'RECOVERED'
          ? resolved[index]!.attacker.playerId : playerId && !directActors.has(playerId) ? playerId : null,
        transitionId: deaths[index]!.transitionId })) });
    }
  }
  return { deaths: resolved, scenarios, ...(budgetExceeded ? { hypothesisBudgetExceeded: budgetExceeded } : {}) };
}

export function reconsiderRoundDeaths(scope: ScopedRound, events: MatchEvent[], scan: StateReconstruction,
  points: ServerCounterEvidence['killChanges'], round: MatchRound, playerToTeam: ReadonlyMap<string, string>,
): RoundDeathResolution {
  const shots = new Set(events.filter(row => row.actorId !== null && (row.kind === 'WEAPON_FIRE' || row.kind === 'RECOVERED_WEAPON_DISCHARGE'))
    .map(row => `${row.actorId}:${row.tick}`));
  const coherent = scope.beforeTick + 1 === round.freezeEndTick && scope.throughTick === round.endTick;
  const bound = scope.players.filter(player => {
    const team = playerToTeam.get(player.playerId);
    return player.events !== null || (coherent && team !== undefined && round.sideByTeamId[team] === (player.side === 2 ? 'T' : 'CT'));
  });
  const counts = countPublishedChronology(events, new Set(bound.map(player => player.playerId)), scope);
  return reconcileDeaths({ ...scope, players: scope.players.map(player => ({
    ...player, events: counts.get(player.playerId) ?? null,
  })) }, events, scan, points, shots);
}

function withDeathCounts(scope: ScopedRound, resolution: RoundDeathResolution): ScopedRound {
  const { deaths, hypothesisBudgetExceeded } = resolution;
  const players = scope.players.map(player => ({ ...player, afterRecovery: player.events ? { ...player.events } : null }));
  for (const death of deaths) {
    const victim = players.find(player => player.playerId === death.victimId)?.afterRecovery;
    if (victim) victim.deaths!++;
    if (death.attacker.status === 'RECOVERED') {
      const killer = players.find(player => player.playerId === death.attacker.playerId)?.afterRecovery;
      if (killer) killer.kills!++;
    }
  }
  const updated = { ...scope, players };
  delete updated.hypothesisBudgetExceeded;
  return { ...updated, ...(hypothesisBudgetExceeded ? { hypothesisBudgetExceeded } : {}) };
}

export function updateRoundAssignments(server: ServerReconciliation | undefined,
  decisions: Map<string, RoundDeathResolution>): ServerReconciliation | undefined {
  if (!server || !decisions.size) return server;
  const rounds = server.rounds.map(scope => {
    const change = decisions.get(scope.roundId);
    return change ? withDeathCounts(scope, change) : scope;
  });
  return { ...server, rounds,
    deaths: rounds.flatMap(scope => decisions.get(scope.roundId)?.deaths ?? server.deaths.filter(death => death.roundId === scope.roundId)),
    scenarios: rounds.flatMap(scope => decisions.get(scope.roundId)?.scenarios ?? server.scenarios.filter(row => row.roundId === scope.roundId)),
  };
}

export function reconcileMatchEvidence(options: {
  rounds: MatchRound[];
  events: MatchEvent[];
  playerToTeam: ReadonlyMap<string, string>;
  displayNames: ReadonlyMap<string, string>;
  evidence: ServerCounterEvidence;
  scan?: StateReconstruction | undefined;
  deathStreamReadable: boolean;
}): ServerReconciliation | undefined {
  const { rounds, events, playerToTeam, displayNames, evidence, scan, deathStreamReadable } = options;
  const scopes: ScopedRound[] = [];
  const deaths: ResolvedDeath[] = [];
  const scenarios: ServerReconciliation['scenarios'] = [];
  const seriesByPlayer = new Map<string, SeriesItem[]>();
  const shots = new Set(events.filter(row => row.actorId !== null && (row.kind === 'WEAPON_FIRE' || row.kind === 'RECOVERED_WEAPON_DISCHARGE'))
    .map(row => `${row.actorId}:${row.tick}`));
  for (const round of rounds) {
    if (round.freezeEndTick === null) continue;
    const candidates = evidence.rounds.filter(row => row.beforeTick + 1 === round.freezeEndTick
      && row.endTick === round.endTick && row.ordinal === round.ordinal);
    if (candidates.length !== 1) continue;
    const found = candidates[0]!;
    const matched = found.players.filter(player => displayNames.has(player.playerId));
    if (!matched.length) continue;
    const inRound = events.filter(event => event.roundId === round.id);
    const comparable = deathStreamReadable ? matched.filter(player => {
      const team = playerToTeam.get(player.playerId);
      return team !== undefined && round.sideByTeamId[team] === (player.side === 2 ? 'T' : 'CT');
    }) : [];
    const eventCounts = countPublishedChronology(inRound, new Set(comparable.map(player => player.playerId)),
      { beforeTick: found.beforeTick, throughTick: found.endTick });
    const scope: ScopedRound = {
      roundId: round.id, ordinal: round.ordinal, beforeTick: found.beforeTick, throughTick: found.endTick,
      players: matched.map(player => {
        const official = delta(player.start, player.end);
        const item: SeriesItem = {
          ...player, official, roundId: round.id, ordinal: round.ordinal, beforeTick: found.beforeTick, throughTick: found.endTick, matchEnded: found.matchEnded,
        };
        const list = seriesByPlayer.get(player.playerId) ?? [];
        list.push(item);
        seriesByPlayer.set(player.playerId, list);
        const counts = eventCounts.get(player.playerId) ?? null;
        return { playerId: player.playerId, side: player.side, official, events: counts, afterRecovery: counts ? { ...counts } : null };
      }),
    };
    const reconstructed = reconcileDeaths(scope, inRound, scan, evidence.killChanges, shots);
    deaths.push(...reconstructed.deaths);
    scenarios.push(...reconstructed.scenarios);
    scopes.push(withDeathCounts(scope, reconstructed));
  }
  if (!scopes.length) return;
  const totals: ServerReconciliation['totals'] = [];
  for (const [playerId, series] of seriesByPlayer) {
    let best: SeriesItem[] = [];
    let block: SeriesItem[] = [];
    for (const item of series) {
      const previous = block.at(-1);
      if (previous && (item.ordinal !== previous.ordinal + 1 || item.beforeTick <= previous.throughTick
        || (['kills', 'deaths', 'assists'] as const).some(field => previous.end[field] !== null
          && item.start[field] !== null && previous.end[field] !== item.start[field]))) block = [];
      block.push(item);
      if (block.length > best.length) best = block.slice();
    }
    const official = sumBlock(best);
    if (counterKeys.every(field => official[field] === null)) continue;
    const complete = best[0]?.ordinal === 1 && best.at(-1)?.matchEnded === true
      && best.length === rounds.length && best.every((item, index) => item.roundId === rounds[index]?.id);
    totals.push({ playerId, displayName: displayNames.get(playerId) ?? null, official, consecutiveRoundIds: best.map(item => item.roundId),
      scope: complete ? 'COMPLETE_MATCH' : 'VERIFIED_BLOCK' });
  }
  return { version: 'server-reconciliation@1', rounds: scopes, totals, deaths, scenarios };
}
