import type { MatchEvent, MatchRound, StateReconstruction } from '@who-ruined/contracts';
import type { NormalizationInput } from './normalization-input.js';

export function projectScannedEvents(
  report: StateReconstruction, rounds: readonly MatchRound[], playerToTeam: ReadonlyMap<string, string>,
  lifecycle: NormalizationInput['reconstructedLifeStates'], normalized: readonly MatchEvent[],
): MatchEvent[] {
  const transitions = new Map(report.transitions.map(row => [row.id, row]));
  const consumed = new Set(report.actions.flatMap(action => action.anchors));
  const existingLife = new Set((lifecycle ?? []).map(row => `${row.playerId}:${row.tick}`));
  const events: MatchEvent[] = [];
  function append(kind: string, tick: number, actorId: string | null, targetId: string | null, transitionId: string, attrs: MatchEvent['attrs']) {
    if ((actorId !== null && !playerToTeam.has(actorId)) || (targetId !== null && !playerToTeam.has(targetId))) return;
    const transition = transitions.get(transitionId);
    if (!transition) return;
    const round = rounds.find(row => row.isValid && row.freezeEndTick !== null && transition.afterTick >= row.freezeEndTick && tick <= row.endTick);
    if (!round) return;
    const index = events.length;
    const actorTeamId = actorId ? playerToTeam.get(actorId) : undefined;
    const targetTeamId = targetId ? playerToTeam.get(targetId) : undefined;
    const raw = transition.before;
    const after = transition.after;
    if (kind === 'RECOVERED_BULLET_IMPACT' && actorTeamId && targetTeamId && typeof raw === 'number' && typeof after === 'number' && raw > after
      && !normalized.some(event => event.kind === 'PLAYER_HURT' && event.targetId === targetId && event.roundId === round.id && Math.abs(event.tick - tick) <= 1)) {
      events.push({
        id: `${round.ordinal}:state_scan:${index}`, kind: 'PLAYER_HURT', roundId: round.id, tick, actorId, targetId, assisterId: null,
        attrs: { ...attrs, rawHealthDamage: raw - after, healthAfter: after, weapon: 'bullet', friendlyFire: actorTeamId === targetTeamId },
        context: { phase: 'LIVE', actorTeamId, targetTeamId, actorSide: round.sideByTeamId[actorTeamId] ?? null,
          targetSide: round.sideByTeamId[targetTeamId] ?? null, aliveByTeamId: null, secondsFromFreezeEnd: null,
          bombState: null, actorEquipmentValue: null, actorMoney: null },
        reconstruction: 'BULLET_IMPACT_HP_LOSS', source: { eventName: 'state-scan', rowIndex: index }, stateTransitionId: transitionId,
      });
      return;
    }
    events.push({
      id: `${round.ordinal}:state_scan:${index}`, kind, roundId: round.id, tick, actorId, targetId,
      assisterId: null, attrs: { ...attrs, excludedFromLiveFeatures: true },
      source: { eventName: 'state-scan', rowIndex: index }, stateTransitionId: transitionId,
    });
  }
  for (const row of report.transitions) {
    if (row.certainty !== 'EXACT_TICK' || consumed.has(row.id)
      || (row.field === 'ALIVE' && existingLife.has(`${row.playerId}:${row.throughTick}`))) continue;
    append('STATE_TRANSITION', row.throughTick, null, row.playerId, row.id,
      { field: row.field, before: row.before, after: row.after, ...(row.deathCounter ? {
        deathsBefore: row.deathCounter.before, deathsAfter: row.deathCounter.after,
      } : {}) });
  }
  for (const action of report.actions) {
    const primary = action.anchors.at(-1)!;
    append(`RECOVERED_${action.kind}`, action.tick, action.actorId, action.targetId, primary,
      { weaponDefinitionId: action.weaponDefinitionId });
  }
  return events.sort((left, right) => left.tick - right.tick || left.source.rowIndex - right.source.rowIndex);
}
