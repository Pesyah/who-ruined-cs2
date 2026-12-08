import type { MatchEvent } from '@who-ruined/contracts';
import type { ResearchRoundTimeline, RoundTimelineEntry, VerifiedGameState } from '../h3/round-timeline.js';
import { participationScenarioForMap } from '../participation-family-kernel.js';
import type { CombatEvidence } from './combat.js';
import { sum, type ScopedEvidence } from './context.js';
import { opportunities, type Measurements } from './measurements.js';
import type { DamageEvidence } from './utility.js';

function isLate(state: VerifiedGameState, teams: readonly string[]): boolean {
  return teams.length === 2 && teams.every(team => {
    const n = state.exactAliveCountByTeamId[team];
    return n === 1 || n === 2;
  });
}
const isPostplant = (state: VerifiedGameState): boolean => state.phase === 'POSTPLANT' || state.phase === 'DEFUSING';
const alive = (state: VerifiedGameState, team: string, player: string): boolean =>
  state.alivePlayerIdsByTeamId[team]?.includes(player) === true;

export function projectTimeline(
  out: Measurements, c: ScopedEvidence, combat: CombatEvidence, damage: DamageEvidence,
  timelineByRound: ReadonlyMap<string, ResearchRoundTimeline>, eventById: ReadonlyMap<string, MatchEvent>,
): void {
  if (!c.counted || timelineByRound.size === 0) return;
  const { playerId, teamId } = c;
  const complete = c.measured.filter(round => timelineByRound.get(round.id)?.coverageStatus === 'COMPLETE');
  const coverage = c.coverage(complete);
  const partial = c.incomplete(complete);
  const confirmed = c.measured.flatMap(round => timelineByRound.get(round.id) ?? []);
  const killsById = new Map(combat.kills.map(event => [event.id, event]));
  const anchors = (ids: readonly string[], roundId: string) => ids.filter(id => eventById.get(id)?.roundId === roundId).map(id => ({ id, roundId }));
  const withPlayerState = confirmed.flatMap(round => {
    const state = round.survival.find(player => player.playerId === playerId);
    return !state || state.state === 'UNKNOWN' ? [] : [{ state, round }];
  });
  const survived = withPlayerState.filter(row => row.state.state === 'ALIVE_CONFIRMED');
  const survivalRounds = c.measured.filter(round => withPlayerState.some(row => row.round.roundId === round.id));
  const survivalCoverage = c.coverage(survivalRounds);
  if (withPlayerState.length) out.rate('survival.verified', survived.length, c.measured.length, 100,
    survivalCoverage, undefined, c.incomplete(survivalRounds));

  const transitions = confirmed.flatMap(round => round.timeline.flatMap(entry => {
    if (entry.attributionConfidence !== 'CONFIRMED' || !entry.advantage || entry.eventIds.length !== 1) return [];
    const kill = killsById.get(entry.eventIds[0]!);
    return kill ? [{ entry, kill, advantage: entry.advantage }] : [];
  }));
  const transitionPartial = partial || transitions.length !== combat.kills.length;
  for (const [id, eligible] of [
    ['round.recovery.parity', transitions.filter(row => row.advantage.createdEquality)],
    ['round.lead.create', transitions.filter(row => row.advantage.createdAdvantage)],
    ['round.kills.ahead', transitions.filter(row => row.advantage.actedAt === 'ADVANTAGE')],
    ['round.kills.equal', transitions.filter(row => row.advantage.actedAt === 'EQUALITY')],
    ['round.kills.behind', transitions.filter(row => row.advantage.actedAt === 'DISADVANTAGE')],
  ] as const) {
    out.sum(id, eligible.length, eligible.map(row => row.kill), coverage, transitionPartial);
  }

  for (const n of [1, 2, 3, 4, 5]) {
    const rows = confirmed.flatMap(round => round.clutchOpportunities.filter(opp => opp.playerId === playerId && opp.opponentsAtStart === n));
    const valid = rows.filter(opp => opp.outcome !== 'CLUTCH_OUTCOME_UNAVAILABLE');
    const wins = valid.filter(opp => opp.outcome === 'CLUTCH_WON');
    const progress = rows.flatMap(opp => opp.subsequentActionEventIds.flatMap(id => killsById.get(id) ?? []));
    out.sum('clutch.opportunities.1v' + n, rows.length, rows.flatMap(opp => anchors(opp.sourceEventIds, opp.roundId)), coverage, partial);
    out.sum('clutch.progress.1v' + n, new Set(progress.map(event => event.id)).size, progress, coverage, partial);
    if (valid.length) out.rate('clutch.conversion.1v' + n, wins.length, rows.length, 100, opportunities(valid.length, rows.length),
      wins.flatMap(opp => anchors([...opp.sourceEventIds, ...opp.subsequentActionEventIds], opp.roundId)), partial || valid.length !== rows.length);
  }

  const late = confirmed.flatMap(round => {
    const entry = round.timeline.find(row => isLate(row.after, round.teamIds));
    return entry ? [{ round, entry }] : [];
  });
  const lateAlive = late.filter(({ entry }) => alive(entry.after, teamId, playerId));
  out.rate('survival.late.exposure', lateAlive.length, late.length, 100, opportunities(late.length, late.length),
    lateAlive.flatMap(({ round, entry }) => anchors(entry.eventIds, round.roundId)), partial);

  const bombScenario = participationScenarioForMap(c.match.map) === 'BOMB';
  const plants = confirmed.flatMap(round => {
    const found = round.timeline.filter(entry => entry.actionTypes.includes('BOMB_PLANTED'));
    const [plant] = found;
    if (found.length !== 1 || !plant) return [];
    return alive(plant.before, teamId, playerId) ? [{ plant, round }] : [];
  });
  if (bombScenario) {
    out.sum('phase.postplant.rounds', plants.length, plants.flatMap(({ plant, round }) => anchors(plant.eventIds, round.roundId)), coverage, partial);
    const opportunitiesAtPlant = plants.filter(({ round }) => round.sideByTeamId[teamId] === 'T');
    const outcomes = opportunitiesAtPlant.filter(({ round }) => round.terminalState.winnerTeamId !== null);
    const won = outcomes.filter(({ round }) => round.terminalState.winnerTeamId === teamId);
    if (c.scope !== 'CT' && outcomes.length) out.rate('postplant.conversion.verified', won.length, opportunitiesAtPlant.length, 100,
      opportunities(outcomes.length, opportunitiesAtPlant.length), won.flatMap(({ round, plant }) => anchors(plant.eventIds, round.roundId)),
      partial || outcomes.length !== opportunitiesAtPlant.length);
    const attempts = confirmed.flatMap(round => {
      const starts = round.timeline.filter(e => (e.actionTypes.includes('BOMB_BEGIN_PLANT') || e.actionTypes.includes('BOMB_BEGIN_DEFUSE'))
        && e.actorIds.length === 1 && e.actorIds[0] === playerId && e.attributionConfidence === 'CONFIRMED');
      return starts.flatMap(start => {
        const planting = start.actionTypes.includes('BOMB_BEGIN_PLANT');
        const kind = planting ? 'BOMB_PLANTED' : 'BOMB_DEFUSED';
        const begin = planting ? 'BOMB_BEGIN_PLANT' : 'BOMB_BEGIN_DEFUSE';
        const abort = planting ? 'BOMB_ABORT_PLANT' : 'BOMB_ABORT_DEFUSE';
        const next = round.timeline.find(e => e.tick > start.tick
          && (e.actionTypes.includes(kind) || e.actionTypes.includes(begin) || e.actionTypes.includes(abort))
          && e.actorIds.length === 1 && e.actorIds[0] === playerId && e.attributionConfidence === 'CONFIRMED');
        const end = next?.actionTypes.includes(kind) ? next : undefined;
        return [{ round, start, end }];
      });
    });
    const completed = attempts.filter(row => row.end !== undefined);
    out.rate('objective.attempt.completion', completed.length, attempts.length, 100, opportunities(attempts.length, attempts.length),
      completed.flatMap(({ round, start, end }) => anchors([...start.eventIds, ...end!.eventIds], round.roundId)), partial);
  }

  const tickRate = c.match.tickRate;
  if (tickRate === null) return;
  for (const phase of ['postplant', 'late'] as const) {
    if (phase === 'postplant' && !bombScenario) continue;
    const stateMatches = (state: VerifiedGameState, teams: readonly string[]) =>
      alive(state, teamId, playerId) && (phase === 'postplant' ? isPostplant(state) : isLate(state, teams));
    const perRound = confirmed.map(round => {
      const { timeline } = round;
      const applies = (entry: RoundTimelineEntry) => stateMatches(entry.before, round.teamIds);
      const inPhase = (event: MatchEvent): boolean | null => {
        const atTick = timeline.filter(entry => entry.tick === event.tick);
        if (atTick.length > 0) {
          const own = atTick.find(entry => entry.eventIds.length === 1 && entry.eventIds[0] === event.id);
          if (own) return applies(own);
          const applicability = new Set(atTick.flatMap(entry => [applies(entry), stateMatches(entry.after, round.teamIds)]));
          return applicability.size === 1 ? applies(atTick[0]!) : null;
        }
        const index = timeline.findIndex(entry => entry.tick > event.tick);
        const previous = index < 0 ? timeline.at(-1) : timeline[index - 1];
        return previous !== undefined && stateMatches(previous.after, round.teamIds);
      };
      const ticks = sum(timeline.map((entry, i) => stateMatches(entry.after, round.teamIds)
        ? (timeline[i + 1]?.tick ?? round.roundEndTick) - entry.tick : 0));
      const kills = combat.kills.filter(event => event.roundId === round.roundId).map(event => ({ event, inPhase: inPhase(event) }));
      const hits = damage.enemy.filter(hit => hit.event.roundId === round.roundId).map(hit => ({ hit, inPhase: inPhase(hit.event) }));
      return { roundId: round.roundId, seconds: ticks / tickRate, kills, hits };
    });
    const observed = perRound.filter(row => row.seconds > 0);
    const exposure = sum(observed.map(row => row.seconds));
    const kills = observed.flatMap(row => row.kills.filter(kill => kill.inPhase === true).map(kill => kill.event));
    const hits = observed.flatMap(row => row.hits.filter(hit => hit.inPhase === true).map(hit => hit.hit));
    const phaseRounds = c.measured.filter(round => observed.some(row => row.roundId === round.id));
    const damageCoverage = damage.completeRounds.filter(round => phaseRounds.includes(round));
    const killCoverage = combat.validDeaths.filter(round => phaseRounds.includes(round));
    if (kills.length || killCoverage.length) out.rate('phase.kill.rate.' + phase, kills.length, exposure, 60,
      c.coverage(killCoverage), kills,
      partial || killCoverage.length !== observed.length || observed.some(row => row.kills.some(kill => kill.inPhase === null)));
    if (hits.length || damageCoverage.length) out.rate('phase.damage.rate.' + phase, sum(hits.map(hit => hit.hp!)), exposure, 60,
      c.coverage(damageCoverage), hits.map(hit => hit.event),
      partial || damageCoverage.length !== observed.length || observed.some(row => row.hits.some(hit => hit.inPhase === null)));
  }
}
