import type { MatchEvent, MatchRound, WireDemoEvidence } from '@who-ruined/contracts';

export function wireObjectHistory(wire: WireDemoEvidence | undefined, rounds: readonly MatchRound[],
  teams: ReadonlyMap<string, string>, events: readonly MatchEvent[]): MatchEvent[] {
  if (!wire) return [];
  const recent = [...rounds].reverse();
  const findRound = (tick: number) => recent.find(round => round.startTick <= tick);
  const observation = (kind: string, tick: number, playerId: string | null, round: MatchRound, rowIndex: number,
    attrs: MatchEvent['attrs'], recovery: NonNullable<MatchEvent['linkedRecovery']>): MatchEvent => {
    const team = playerId ? teams.get(playerId) : undefined;
    return {
      id: `${round.ordinal}:${recovery.method.toLowerCase()}:${rowIndex}`, kind, roundId: round.id, tick,
      actorId: team ? playerId : null, targetId: null, assisterId: null, attrs,
      source: { rowIndex, eventName: recovery.method.toLowerCase() }, linkedRecovery: recovery,
      context: {
        phase: tick < (round.freezeEndTick ?? round.startTick) ? 'PRE_FREEZE' : tick <= round.endTick ? 'LIVE' : 'POST_ROUND',
        actorTeamId: team ?? null, actorSide: team ? round.sideByTeamId[team] ?? null : null, targetTeamId: null, targetSide: null,
        aliveByTeamId: null, secondsFromFreezeEnd: null, bombState: null, actorEquipmentValue: null, actorMoney: null,
      },
    };
  };
  const states = (wire.hostageStates ?? []).flatMap((row, index) => {
    const round = findRound(row.tick);
    if (!round) return [];
    return [observation('HOSTAGE_STATE_CHANGED', row.tick, row.leaderId, round, index, {
      entityId: row.entityId, generation: row.generation, before: row.before, after: row.after, leaderId: row.leaderId,
    }, { method: 'HOSTAGE_ENTITY_STATE', observationIndex: index })];
  });
  const transfers = (wire.itemTransfers ?? []).flatMap((row, index) => {
    const round = findRound(row.pickupTick);
    if (!round) return [];
    return [observation('ITEM_TRANSFER', row.pickupTick, row.newOwnerId, round, index, {
      entityId: row.entityId, generation: row.generation, itemDefinitionId: row.definitionId,
      previousOwnerId: row.previousOwnerId, newOwnerId: row.newOwnerId, dropTick: row.dropTick,
    }, { method: 'ITEM_OWNER_TRANSFER', observationIndex: index })];
  });
  const refunds = wire.refundObservations.flatMap((row, index) => {
    const round = findRound(row.tick);
    if (!round || !row.money || row.entityId === null || !teams.has(row.playerId)
      || wire.refundObservations.filter(other => other.tick === row.tick && other.playerId === row.playerId).length !== 1
      || events.some(event => event.kind === 'ITEM_REFUND' && event.actorId === row.playerId && event.tick === row.tick)) return [];
    return [observation('ITEM_REFUND', row.tick, row.playerId, round, index, {
      entityId: row.entityId, item: row.item, cost: row.money.balanceAfter - row.money.balanceBefore,
    }, { method: 'REFUND_FROM_BALANCE', observationIndex: index })];
  });
  return [...states, ...transfers, ...refunds];
}
