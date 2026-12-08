import { evpReportBinding } from '@who-ruined/artifacts';
import type { H3MatchResult, MatchData, MatchEvent } from '@who-ruined/contracts';
import { buildEvpReport } from '@who-ruined/scoring';

type Summary = NonNullable<NonNullable<MatchData['unifiedRecovery']>['sensitivity']>;

export function assessRecoverySensitivity(
  match: MatchData, project: (match: MatchData) => H3MatchResult,
): Summary | undefined {
  const reconstructed = match.events.filter(event => event.reconstruction === 'SERVER_ESTIMATED_ATTACKER');
  const estimatedGrenadeStarts = match.events.some(event => event.grenadeLifetimeEstimate?.boundary === 'START');
  if (!reconstructed.length && !estimatedGrenadeStarts) return;
  const teams = new Map(match.players.map(player => [player.id, player.teamId]));
  const rounds = new Map(match.rounds.map(round => [round.id, round]));
  const slots = new Map(reconstructed.map(event => [event.stateTransitionId, event]));
  const replaceActors = (choices: Map<MatchEvent, string | null>) => {
    const replacements = new Map([...choices].map(([event, playerId]) => [`${event.roundId}:${event.tick}:${event.targetId}`, playerId]));
    return {
      ...match,
      events: match.events.flatMap(event => {
        const key = `${event.roundId}:${event.tick}:${event.targetId}`;
        if (!replacements.has(key)) return [event];
        if (event.linkedRecovery?.method === 'FATAL_HIT_ATTACKER') {
          const recorded = { ...event };
          delete recorded.linkedRecovery;
          return [{ ...recorded, actorId: null, attrs: { ...event.attrs, friendlyFire: null },
            ...(event.context ? { context: { ...event.context, actorTeamId: null, actorSide: null } } : {}) }];
        }
        if (event.reconstruction !== 'SERVER_ESTIMATED_ATTACKER' && event.reconstruction !== 'OBSERVED_HP_LOSS') return [event];
        const actorId = replacements.get(key) ?? null;
        if (actorId === null && event.kind === 'PLAYER_HURT') return [];
        const team = actorId ? teams.get(actorId) ?? null : null;
        const weaponDependsOnActor = event.linkedRecovery?.method === 'DEATH_WEAPON_FROM_FATAL_HIT';
        const baseEvent = { ...event };
        if (weaponDependsOnActor) delete baseEvent.linkedRecovery;
        return [{ ...baseEvent, actorId, attrs: { ...event.attrs, friendlyFire: actorId === null ? null : false,
          ...(weaponDependsOnActor ? { weapon: null } : {}) },
          ...(event.context ? { context: { ...event.context, actorTeamId: team,
            actorSide: team ? rounds.get(event.roundId)?.sideByTeamId[team] ?? null : null } } : {}) }];
      }),
    };
  };
  const alternatives = (match.serverReconciliation?.scenarios ?? []).filter(row => row.rank === 2).slice(0, 3).flatMap(scenario => {
    const changes = scenario.assignments.flatMap(assignment => {
      const event = slots.get(assignment.transitionId);
      return event && event.actorId !== assignment.playerId ? [[event, assignment.playerId] as const] : [];
    });
    return changes.length ? [replaceActors(new Map(changes))] : [];
  });
  if (reconstructed.length) alternatives.push(replaceActors(new Map(reconstructed.map(event => [event, null]))));
  if (estimatedGrenadeStarts) alternatives.push({ ...match,
    events: match.events.filter(event => event.grenadeLifetimeEstimate?.boundary !== 'START') });
  const selected = project(match);
  const rating = selected.activeRating;
  const evp = (candidate: H3MatchResult) => JSON.stringify(buildEvpReport(candidate, evpReportBinding(candidate)).awards
    .map(row => [row.playerId, row.specializationId]));
  const awardIds = (report: H3MatchResult['activeRating']) => [report.awards.mvp.playerId, report.awards.whoRuined.playerId].join('|');
  const selectedEvp = evp(selected);
  const values = new Map(rating.players.map(row => [row.playerId, row.rating?.value]));
  const summary: Summary = { compared: alternatives.length, maxRatingDelta: 0,
    orderingChanged: false, awardsChanged: false, evpChanged: false, exhaustive: false };
  for (const alternative of alternatives) {
    const candidate = project(alternative);
    const alternativeRating = candidate.activeRating;
    summary.orderingChanged ||= rating.ordering.join('|') !== alternativeRating.ordering.join('|');
    summary.awardsChanged ||= awardIds(rating) !== awardIds(alternativeRating);
    summary.evpChanged ||= selectedEvp !== evp(candidate);
    for (const player of alternativeRating.players) {
      const base = values.get(player.playerId);
      if (base !== undefined && player.rating) summary.maxRatingDelta = Math.max(summary.maxRatingDelta, Math.abs(base - player.rating.value));
    }
  }
  return summary;
}
