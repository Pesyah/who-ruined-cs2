import { eventHistoryComplete, type MatchData, type MatchEvent, type MatchRound, type PlayerStyleScope } from '@who-ruined/contracts';
import { roundsCoverage } from './measurements.js';

export const order = (a: MatchEvent, b: MatchEvent): number =>
  a.tick - b.tick || a.source.rowIndex - b.source.rowIndex || (a.id < b.id ? -1 : Number(a.id > b.id));

export function firstOrderedEvent(events: readonly MatchEvent[]): MatchEvent | undefined {
  const first = events[0];
  if (!first || first.tick !== events[1]?.tick) return first;
  const tied = events.filter(event => event.tick === first.tick);
  if (!tied.every(event => event.source.eventName === first.source.eventName
    && event.source.channel === 'SOURCE2_GAME_EVENT' && event.source.channelRowIndex !== undefined)
    || new Set(tied.map(event => event.source.channelRowIndex)).size !== tied.length) return undefined;
  return tied.reduce((a, b) => a.source.channelRowIndex! < b.source.channelRowIndex! ? a : b);
}
export const numeric = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
export const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
export function byRound(events: readonly MatchEvent[]): Map<string, MatchEvent[]> {
  const grouped = new Map<string, MatchEvent[]>();
  for (const event of events) {
    const round = grouped.get(event.roundId);
    if (round) round.push(event);
    else grouped.set(event.roundId, [event]);
  }
  return grouped;
}

export type Relation = 'ENEMY' | 'FRIENDLY' | 'SELF' | 'UNKNOWN';
export function relation(teams: ReadonlyMap<string, string>, actor: string | null, target: string | null): Relation {
  if (actor === null || target === null) return 'UNKNOWN';
  const actorTeam = teams.get(actor);
  const targetTeam = teams.get(target);
  if (actorTeam === undefined || targetTeam === undefined) return 'UNKNOWN';
  if (actor === target) return 'SELF';
  return actorTeam === targetTeam ? 'FRIENDLY' : 'ENEMY';
}

export type ScopedEvidence = ReturnType<typeof scopeEvidence>;
export function scopeEvidence(
  match: MatchData, playerId: string, teamId: string, scope: PlayerStyleScope, counted: readonly string[] | undefined,
  teams: ReadonlyMap<string, string>, eventRows: ReadonlyMap<string, MatchEvent[]>, duplicateIds: ReadonlySet<string>,
) {
  const unknownSideRounds = match.rounds.filter(round => round.sideByTeamId[teamId] === undefined).length;
  const scoped = match.rounds.filter(round => scope === 'MATCH' || round.sideByTeamId[teamId] === scope);
  const valid = scoped.filter(round => round.isValid);
  const countedSet = counted ? new Set(counted) : null;
  const measured = countedSet === null ? valid : valid.filter(round => countedSet.has(round.id));
  const measuredIds = new Set(measured.map(round => round.id));
  const seen = measured.flatMap(round => eventRows.get(round.id) ?? []);
  const live = seen.filter(event => event.context?.phase === 'LIVE' && !duplicateIds.has(event.id));
  const liveByRound = byRound(live);
  const doubtful = (event: MatchEvent) => duplicateIds.has(event.id) || !event.context || event.context.phase === 'UNKNOWN';
  const missingSide = scope !== 'MATCH' && unknownSideRounds > 0;
  const incomplete = (rounds: readonly MatchRound[]) => countedSet === null || missingSide || rounds.length !== measured.length;
  const coverage = (rounds: readonly MatchRound[]) => roundsCoverage(rounds.map(round => round.id), countedSet === null ? null : measured.length);
  const requestedCoverage = (rounds: readonly MatchRound[]) => ({
    coverage: roundsCoverage(rounds.map(round => round.id), missingSide ? null : scoped.length),
    partial: incomplete(rounds) || rounds.length !== scoped.length,
  });
  const withObserved = (kind: string, uncertain: (event: MatchEvent) => boolean) => measured.filter(round => {
    const rows = eventRows.get(round.id)?.filter(event => event.kind === kind) ?? [];
    return eventHistoryComplete(round, kind)
      && !rows.some(event => doubtful(event) || event.context?.phase === 'LIVE' && uncertain(event));
  });
  const related = (event: MatchEvent) => relation(teams, event.actorId, event.targetId);
  return { match, playerId, teamId, scope, scoped, valid, measured, measuredIds, live, liveByRound, doubtful, missingSide, requestedCoverage,
    counted: countedSet !== null, coverage, withObserved, incomplete, related, teams,
    damageEvents: seen.filter(event => event.kind === 'PLAYER_HURT'),
    exposure: { matchRounds: match.rounds.length, scopeRounds: scoped.length, validRounds: valid.length,
      verifiedRounds: countedSet === null ? null : measured.length, unknownSideRounds } };
}

