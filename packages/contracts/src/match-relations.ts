import { gameplayEnd, grenadeLifecycleKinds, infernoThrowWindowSeconds, isExternalDamageWeapon, isPlayerDamageWeapon, lethalHurtHealthLoss, replayProjectileMatches, smokeResetOriginTolerance,
  type MatchData, type MatchEvent } from './matches.js';
import { defuseActivityBindings } from './defuse-activity.js';
import { c4SourceEvidence, fatalHitDeathAnchor, recordedDeathHit } from './fatal-hit-recovery.js';
import { projectileWindowTicks, purchaseItemKey, sampledArmorLoss, sampledHealthSequence, sampledLanding } from './primary-demo-evidence.js';
import { capturedEquipMatchesItem } from './state-reconstruction.js';
import { alignDamageScopes, enemyDamageFrameKey, fallBeforeRoundReset, solveEnemyDamageScope } from './enemy-damage-evidence.js';
import { grenadeEndPhase, inferGrenadeEnd } from './grenade-end-evidence.js';
import { plantedBombEvidence } from './planted-bomb-evidence.js';
import { bombWaveBindings } from './bomb-wave-evidence.js';
import { infernoSmokeBindings } from './inferno-smoke-evidence.js';
import { assistEvidence } from './assist-evidence.js';

export interface MatchRelationIssue {
  code: string;
  path: string;
  message: string;
}

export class MatchRelationError extends Error {
  constructor(public readonly issues: readonly MatchRelationIssue[]) {
    super('MATCH_RELATIONSHIP_INVALID');
    this.name = 'MatchRelationError';
  }
}

function duplicateValues(values: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return duplicates;
}

/**
 * Rejects contradictory entity relationships while leaving missing evidence to
 * the existing quality/PARTIAL policy.
 */
export function assertMatchRelations(match: MatchData): void {
  const issues: MatchRelationIssue[] = [];
  const add = (code: string, path: string, message: string): void => {
    issues.push({ code, path, message });
  };

  const duplicateTeamIds = duplicateValues(match.teams.map((team) => team.id));
  for (const teamId of duplicateTeamIds) {
    add('DUPLICATE_TEAM_ID', 'teams', `Team id ${teamId} is duplicated.`);
  }
  const teamIds = new Set(match.teams.map((team) => team.id));

  const duplicatePlayerIds = duplicateValues(match.players.map((player) => player.id));
  for (const playerId of duplicatePlayerIds) {
    add('DUPLICATE_PLAYER_ID', 'players', `Player id ${playerId} is duplicated.`);
  }
  const duplicateSteamIds = duplicateValues(match.players.flatMap((player) => (
    player.steamId === null ? [] : [player.steamId]
  )));
  for (const steamId of duplicateSteamIds) {
    add(
      'DUPLICATE_PLAYER_STEAM_ID',
      'players',
      `SteamID ${steamId} belongs to multiple players.`,
    );
  }
  const knownPlayers = new Map(match.players.map((player) => [player.id, player]));
  const rosterTeamsByPlayer = new Map<string, Set<string>>();
  for (const [teamIndex, team] of match.teams.entries()) {
    for (const playerId of duplicateValues(team.playerIds)) {
      add(
        'DUPLICATE_ROSTER_PLAYER',
        `teams.${teamIndex}.playerIds`,
        `Player ${playerId} occurs more than once in team ${team.id}.`,
      );
    }
    for (const playerId of team.playerIds) {
      if (!knownPlayers.has(playerId)) {
        add(
          'ROSTER_PLAYER_NOT_FOUND',
          `teams.${teamIndex}.playerIds`,
          `Team ${team.id} references unknown player ${playerId}.`,
        );
      }
      const memberships = rosterTeamsByPlayer.get(playerId) ?? new Set<string>();
      memberships.add(team.id);
      rosterTeamsByPlayer.set(playerId, memberships);
    }
  }

  for (const [playerId, memberships] of rosterTeamsByPlayer) {
    if (memberships.size > 1) {
      add(
        'PLAYER_IN_MULTIPLE_TEAMS',
        'teams',
        `Player ${playerId} occurs in multiple team rosters.`,
      );
    }
  }
  for (const [playerIndex, player] of match.players.entries()) {
    if (!teamIds.has(player.teamId)) {
      add(
        'PLAYER_TEAM_NOT_FOUND',
        `players.${playerIndex}.teamId`,
        `Player ${player.id} references unknown team ${player.teamId}.`,
      );
      continue;
    }
    const memberships = rosterTeamsByPlayer.get(player.id);
    if (!memberships?.has(player.teamId)) {
      add(
        'PLAYER_ROSTER_MISMATCH',
        `players.${playerIndex}.teamId`,
        `Player ${player.id} is not present in team ${player.teamId}'s roster.`,
      );
    }
  }

  for (const roundId of duplicateValues(match.rounds.map((round) => round.id))) {
    add('DUPLICATE_ROUND_ID', 'rounds', `Round id ${roundId} is duplicated.`);
  }
  const roundIds = new Set(match.rounds.map((round) => round.id));
  const completion = gameplayEnd(match);
  if (match.capture?.matchEnd && !completion) {
    add('MATCH_END_BINDING_MISMATCH', 'capture.matchEnd', 'The recorded final panel must bind to the last verified round.');
  }
  for (const [roundIndex, round] of match.rounds.entries()) {
    if (round.liveStartPlayerIds?.some(id => !knownPlayers.has(id)) || duplicateValues(round.liveStartPlayerIds ?? []).size > 0) {
      add('ROUND_START_PARTICIPANT_MISMATCH', `rounds.${roundIndex}.liveStartPlayerIds`, 'Live start participants must bind to unique match players.');
    }
    if (round.winnerTeamId !== null && !teamIds.has(round.winnerTeamId)) {
      add(
        'ROUND_WINNER_TEAM_NOT_FOUND',
        `rounds.${roundIndex}.winnerTeamId`,
        `Round ${round.id} references unknown winner team ${round.winnerTeamId}.`,
      );
    }
    for (const [field, record] of [
      ['sideByTeamId', round.sideByTeamId],
      ['scoreBefore', round.scoreBefore],
      ['scoreAfter', round.scoreAfter],
    ] as const) {
      for (const teamId of Object.keys(record)) {
        if (!teamIds.has(teamId)) {
          add(
            'ROUND_TEAM_NOT_FOUND',
            `rounds.${roundIndex}.${field}.${teamId}`,
            `Round ${round.id} ${field} references unknown team ${teamId}.`,
          );
        }
      }
    }
  }

  for (const eventId of duplicateValues(match.events.map((event) => event.id))) {
    add('DUPLICATE_EVENT_ID', 'events', `Event id ${eventId} is duplicated.`);
  }
  const transitions = new Map((match.stateReconstruction?.transitions ?? []).map(row => [row.id, row]));
  const scannedActions = new Map((match.stateReconstruction?.actions ?? []).map(action => [
    `RECOVERED_${action.kind}:${action.anchors.at(-1)}`, action,
  ]));
  const scopedRounds = new Map(match.rounds.map(round => [round.id, round]));
  const roundsByOrdinal = new Map(match.rounds.map(round => [round.ordinal, round]));
  const counterRounds = new Map<string, NonNullable<MatchData['serverReconciliation']>['rounds'][number]>();
  const serverDeaths = new Map<string, NonNullable<MatchData['serverReconciliation']>['deaths'][number]>();
  for (const [index, round] of (match.serverReconciliation?.rounds ?? []).entries()) {
    const stored = scopedRounds.get(round.roundId);
    if (!stored || counterRounds.has(round.roundId) || stored.ordinal !== round.ordinal
      || stored.freezeEndTick !== round.beforeTick + 1 || stored.endTick !== round.throughTick
      || duplicateValues(round.players.map(player => player.playerId)).size > 0) {
      add('SERVER_COUNTER_SCOPE_MISMATCH', `serverReconciliation.rounds.${index}`, 'Server counters do not bind to round boundaries.');
    }
    counterRounds.set(round.roundId, round);
  }
  const totalsSeen = new Set<string>();
  for (const [index, total] of (match.serverReconciliation?.totals ?? []).entries()) {
    let previousOrdinal: number | undefined;
    const contiguous = total.consecutiveRoundIds.every(id => {
      const round = counterRounds.get(id);
      if (!round || !round.players.some(player => player.playerId === total.playerId)
        || (previousOrdinal !== undefined && round.ordinal !== previousOrdinal + 1)) return false;
      previousOrdinal = round.ordinal;
      return true;
    });
    if (!contiguous || totalsSeen.has(total.playerId)
      || (total.scope === 'COMPLETE_MATCH' && (total.consecutiveRoundIds.length !== match.rounds.length
        || total.consecutiveRoundIds.some((id, i) => match.rounds[i]?.id !== id)))) {
      add('SERVER_TOTAL_SCOPE_MISMATCH', `serverReconciliation.totals.${index}`, 'Server totals do not bind to a continuous player scope.');
    }
    totalsSeen.add(total.playerId);
  }
  for (const [index, death] of (match.serverReconciliation?.deaths ?? []).entries()) {
    const proof = transitions.get(death.transitionId);
    const round = scopedRounds.get(death.roundId);
    const impact = death.attacker.status === 'RECOVERED'
      ? scannedActions.get(`RECOVERED_BULLET_IMPACT:${death.attacker.bulletImpactAnchor}`) : undefined;
    const scope = counterRounds.get(death.roundId);
    const victim = scope?.players.find(player => player.playerId === death.victimId);
    const knownAttacker = death.attacker.playerId;
    if (!proof?.deathCounter || proof.certainty !== 'EXACT_TICK' || proof.playerId !== death.victimId || proof.throughTick !== death.tick
      || !victim || (knownAttacker !== null && !scope?.players.some(player => player.playerId === knownAttacker && player.side !== victim.side))
      || !round || round.freezeEndTick === null || death.tick < round.freezeEndTick || death.tick > round.endTick
      || serverDeaths.has(death.transitionId)
      || (death.attacker.status === 'RECOVERED' && (!impact || impact.actorId !== death.attacker.playerId
        || impact.targetId !== death.victimId || impact.tick !== death.tick))) {
      add('SERVER_DEATH_PROOF_MISMATCH', `serverReconciliation.deaths.${index}`, 'Reconstructed death does not bind to its observations.');
    }
    serverDeaths.set(death.transitionId, death);
  }
  for (const [index, scenario] of (match.serverReconciliation?.scenarios ?? []).entries()) {
    const scope = counterRounds.get(scenario.roundId);
    const used = new Set<string>();
    const assignmentsMatch = scenario.assignments.every(assignment => {
      const death = serverDeaths.get(assignment.transitionId);
      if (!death || death.roundId !== scenario.roundId || used.has(assignment.transitionId)
        || (death.attacker.status === 'RECOVERED' && assignment.playerId !== death.attacker.playerId)) return false;
      used.add(assignment.transitionId);
      if (assignment.playerId === null) return true;
      return death.attacker.playerId === assignment.playerId || death.attacker.alternatives.some(row => row.playerId === assignment.playerId);
    });
    if (!scope || !assignmentsMatch) {
      add('SERVER_SCENARIO_SCOPE_MISMATCH', `serverReconciliation.scenarios.${index}`, 'Estimated assignments do not bind to the round evidence.');
    }
  }
  const resolvedBySlot = new Map([...serverDeaths.values()].map(death => [
    `${death.roundId}:${death.victimId}:${death.tick}`, death,
  ]));
  const mergedProofs = new Set<string>();
  const eventById = new Map(match.events.map(event => [event.id, event]));
  const wave = match.events.some(event => event.circumstanceEstimate?.method === 'C4_WAVE')
    ? bombWaveBindings(match.events, match.primaryEvidence, match.tickRate, new Set(knownPlayers.keys())) : new Map();
  const extinguishments = match.events.some(event => event.linkedRecovery?.method === 'INFERNO_EXTINGUISHED_BY_SMOKE')
    ? infernoSmokeBindings(match.events, match.primaryEvidence, match.tickRate) : new Map();
  const linkedDeathRounds = new Set(match.events.flatMap(event => event.linkedRecovery?.method === 'DEATH_FROM_FATAL_HURT_AND_COUNTER'
    || event.linkedRecovery?.method === 'RECORDED_DEATH_FROM_HURT'
    || event.assistRecovery
    || event.damageSourceEstimate ? [event.roundId] : []));
  const linkedRoundEvents = new Map<string, MatchEvent[]>();
  for (const event of match.events) {
    if (!linkedDeathRounds.has(event.roundId)) continue;
    const known = linkedRoundEvents.get(event.roundId) ?? [];
    known.push(event);
    linkedRoundEvents.set(event.roundId, known);
  }
  const nativeDeathsBySource = new Map(match.events.filter(event => event.source.eventName === 'player_death')
    .map(event => [event.source.rowIndex, event]));
  const nativeHurtsBySource = new Map(match.events.filter(event => event.source.eventName === 'player_hurt')
    .map(event => [event.source.rowIndex, event]));
  const bombObjectKinds = new Set(['BOMB_PLANTED', 'BOMB_BEGIN_DEFUSE', 'BOMB_DEFUSED', 'BOMB_EXPLODED']);
  const nativeBombObjects = new Map(match.events
    .filter(event => bombObjectKinds.has(event.kind) && typeof event.attrs.objectId === 'number'
      && !event.fieldRecovery?.fields.some(row => row.field === 'objectId'))
    .map(event => [event.source.rowIndex, event]));
  const defuseStops = defuseActivityBindings(match);
  const encounterFrames = new Map(match.primaryEvidence?.encounters?.frames.map(frame => [`${frame.tick}:${frame.playerId}`, frame]));
  const enemyDamageFrames = new Map(match.primaryEvidence?.enemyDamageFrames?.map(frame =>
    [enemyDamageFrameKey(frame.playerId, frame.tick), frame]));
  const { aligned: damageScopes } = alignDamageScopes(match.rounds, match.serverReconciliation?.rounds ?? [],
    match.events, enemyDamageFrames, match.primaryEvidence?.damageCounterSamples,
    new Map(match.players.map(player => [player.id, player.teamId])));
  const ledgerChecks = new Map<string, ReturnType<typeof solveEnemyDamageScope>>();
  const checkLedger = (roundId: string) => {
    const scope = damageScopes.get(roundId);
    if (!scope || !enemyDamageFrames.size || match.provenance.unreadEventNames?.includes('player_hurt')) return;
    if (!ledgerChecks.has(roundId)) {
      const inputs = match.events.filter(event => event.roundId === roundId).map(event => {
        const proof = event.circumstanceEstimate;
        if (!event.recoveryAccepted || !proof) return event;
        if ('actorId' in proof) return { ...event, actorId: null };
        if ('enemyCountersClosed' in proof && proof.enemyCountersClosed) {
          const observed = { ...event };
          delete observed.recoveryAccepted;
          return observed;
        }
        return event;
      });
      ledgerChecks.set(roundId, solveEnemyDamageScope(scope, inputs, enemyDamageFrames));
    }
    return ledgerChecks.get(roundId);
  };
  const projectileShots = new Map(match.primaryEvidence?.ballistics?.filter(row => row.eventName === 'fire_bullets')
    .map(row => [row.rowIndex, row]));
  const damageSlot = (event: MatchEvent) => `${event.roundId}:${event.tick}:${event.targetId ?? ''}`;
  const sampledHurts = new Map<string, MatchEvent[]>();
  const sampledSequence = (event: MatchEvent) => sampledHealthSequence(
    encounterFrames.get(`${event.tick - 1}:${event.targetId}`), encounterFrames.get(`${event.tick}:${event.targetId}`),
    (sampledHurts.get(damageSlot(event)) ?? []).map(row => ({
      healthAfter: row.attrs.healthAfter, reportedDamage: row.attrs.rawHealthDamage,
    })));
  if (encounterFrames.size) for (const event of match.events) {
    if (event.kind !== 'PLAYER_HURT' || event.context?.phase !== 'LIVE' || event.targetId === null
      || !encounterFrames.has(`${event.tick}:${event.targetId}`)) continue;
    const key = damageSlot(event);
    const rows = sampledHurts.get(key) ?? [];
    rows.push(event);
    sampledHurts.set(key, rows);
  }
  const estimatedBoundaries = new Set<string>();
  const recoveredDeathSlots = new Set<string>();
  const assistByRound = new Map([...linkedRoundEvents].flatMap(([roundId, events]) => {
    const scope = counterRounds.get(roundId);
    return scope && events.some(event => event.assistRecovery) ? [[roundId, assistEvidence(scope, events, match.tickRate)] as const] : [];
  }));
  for (const [eventIndex, event] of match.events.entries()) {
    if (event.assistRecovery) {
      const proof = assistByRound.get(event.roundId)?.get(event.id);
      if (!match.unifiedRecovery?.propagation || !proof || proof.playerId !== event.assisterId
        || proof.playerId !== event.assistRecovery.playerId || proof.eventId !== event.assistRecovery.eventId
        || proof.effect !== event.assistRecovery.effect) {
        add('ASSIST_EVIDENCE_BINDING_MISMATCH', `events.${eventIndex}.assistRecovery`, 'Recovered assist does not bind to a unique effect and counter scope.');
      }
    }
    if (event.localParticipants && [event.localParticipants.actorId, event.localParticipants.targetId]
      .some(id => id !== undefined && knownPlayers.has(id))) {
      add('LOCAL_PARTICIPANT_ALREADY_BOUND', `events.${eventIndex}.localParticipants`, 'A roster identity must use the corresponding canonical role.');
    }
    if (event.kind === 'ITEM_REFUND' && event.linkedRecovery?.method !== 'REFUND_FROM_BALANCE') {
      const source = match.primaryEvidence?.purchases?.find(row => row.rowIndex === event.source.channelRowIndex);
      const wire = match.primaryEvidence?.wire?.refundObservations.filter(row => row.playerId === event.actorId && row.tick === event.tick);
      if (event.source.channel !== 'DEMOPARSER2_DERIVED' || source?.status !== 'REFUND_CONFIRMED'
        || source.playerId !== event.actorId || source.tick !== event.tick || source.item !== event.attrs.item
        || source.cost !== event.attrs.cost || source.cost === null || source.cost <= 0
        || source.balanceDelta !== source.cost || source.spentDelta !== -source.cost || source.inventoryDelta !== -1
        || wire?.length !== 1 || source.item === null || purchaseItemKey(wire[0]!.item) !== purchaseItemKey(source.item)) {
        add('REFUND_SOURCE_MISMATCH', `events.${eventIndex}.source`, 'Refund does not bind to a matching transaction and inventory change.');
      }
    }
    if (event.attrs.purchaseInference !== undefined) {
      const source = match.primaryEvidence?.purchases?.find(row => row.rowIndex === event.source.channelRowIndex);
      if (event.kind !== 'ITEM_PURCHASE' || event.source.channel !== 'DEMOPARSER2_DERIVED'
        || source?.status !== 'CONFIRMED' || source.inferredFrom !== event.attrs.purchaseInference
        || source.playerId !== event.actorId || source.tick !== event.tick || source.item !== event.attrs.item
        || source.cost === null || source.cost <= 0 || source.cost !== event.attrs.cost
        || source.balanceDelta !== -source.cost || source.spentDelta !== source.cost || source.inventoryDelta !== 1) {
        add('PURCHASE_STATE_BINDING_MISMATCH', `events.${eventIndex}.source`, 'Purchase does not bind to a unique acquisition and matching wallet observations.');
      }
    }
    const objectProof = event.fieldRecovery?.fields.find(row => row.field === 'objectId');
    if (objectProof) {
      const evidence = objectProof.anchors.flatMap(anchor => {
        const source = anchor.source === 'event' ? nativeBombObjects.get(anchor.rowIndex) : undefined;
        return source && source.id !== event.id && source.roundId === event.roundId
          && source.attrs.objectId === event.attrs.objectId ? [source] : [];
      });
      if (!bombObjectKinds.has(event.kind) || evidence.length !== 1 || !objectProof.anchors.some(anchor =>
        anchor.source === 'round-window' && evidence.every(source => source.tick > anchor.afterTick && source.tick <= anchor.throughTick)
          && event.tick > anchor.afterTick && event.tick <= anchor.throughTick)) {
        add('C4_OBJECT_BINDING_MISMATCH', `events.${eventIndex}.fieldRecovery`, 'Recovered object does not bind to a native planted C4 handle.');
      }
    }
    const hpProof = event.fieldRecovery?.fields.find(row => row.method === 'LETHAL_HURT_HP_FROM_PAWN');
    if (hpProof) {
      const state = hpProof.anchors.filter(anchor => anchor.source === 'player-state');
      const previous = state.find(anchor => anchor.tick === event.tick - 1);
      const next = state.find(anchor => anchor.tick === event.tick);
      const source = hpProof.anchors.filter(anchor => anchor.source === 'event');
      const deathAnchors = source.filter(anchor => nativeDeathsBySource.has(anchor.rowIndex));
      const death = deathAnchors.length === 1 ? nativeDeathsBySource.get(deathAnchors[0]!.rowIndex) : undefined;
      const earlier = source.filter(anchor => !nativeDeathsBySource.has(anchor.rowIndex))
        .map(anchor => nativeHurtsBySource.get(anchor.rowIndex)).sort((a, b) => (a?.source.rowIndex ?? -1) - (b?.source.rowIndex ?? -1));
      const ordered = earlier.every((hit, index) => hit && hit.targetId === event.targetId && hit.roundId === event.roundId
        && hit.tick === event.tick && hit.source.rowIndex < event.source.rowIndex
        && typeof hit.attrs.healthAfter === 'number' && hit.attrs.healthAfter > 0
        && (index === 0 || hit.source.rowIndex > earlier[index - 1]!.source.rowIndex
          && hit.attrs.healthAfter <= Number(earlier[index - 1]!.attrs.healthAfter)));
      if (lethalHurtHealthLoss(event) === null || event.source.eventName !== 'player_hurt'
        || state.length !== 2 || !previous || !next || previous.pawnId !== next.pawnId || previous.playerId !== next.playerId
        || (event.targetId !== null && event.targetId !== previous.playerId)
        || !death || death.roundId !== event.roundId || death.tick !== event.tick || death.source.rowIndex <= event.source.rowIndex
        || death.targetId !== event.targetId || death.actorId !== event.actorId
        || !isPlayerDamageWeapon(death.attrs.weapon) || !isPlayerDamageWeapon(event.attrs.weapon)
        || !ordered || earlier.length > 7 || (earlier.length > 0 && earlier.at(-1)?.attrs.healthAfter !== event.attrs.healthBefore)) {
        add('LETHAL_HURT_HP_BINDING_MISMATCH', `events.${eventIndex}.fieldRecovery`, 'Lethal HP does not bind to the same pawn and native death.');
      }
    }
    const eventPath = `events.${eventIndex}`;
    if (!roundIds.has(event.roundId)) {
      add(
        'EVENT_ROUND_NOT_FOUND',
        `${eventPath}.roundId`,
        `Event ${event.id} references unknown round ${event.roundId}.`,
      );
    }
    for (const [field, playerId] of [
      ['actorId', event.actorId],
      ['targetId', event.targetId],
      ['assisterId', event.assisterId],
    ] as const) {
      if (playerId !== null && !knownPlayers.has(playerId)) {
        add(
          'EVENT_PLAYER_NOT_FOUND',
          `${eventPath}.${field}`,
          `Event ${event.id} ${field} references unknown player ${playerId}.`,
        );
      }
    }

    if (event.smokeOriginFromEventId) {
      const anchor = eventById.get(event.smokeOriginFromEventId);
      const start = event.kind === 'SMOKE_DETONATE' ? event : anchor;
      const end = event.kind === 'SMOKE_EXPIRE' ? event : anchor;
      const entity = start?.attrs.entityId;
      if (!anchor || anchor.smokeOriginFromEventId || start?.kind !== 'SMOKE_DETONATE' || end?.kind !== 'SMOKE_EXPIRE'
        || start.source.eventName !== 'smokegrenade_detonate' || end.source.eventName !== 'smokegrenade_expired'
        || start.tick >= end.tick || typeof entity !== 'number' || entity <= 0 || entity !== end.attrs.entityId
        || (start.actorId !== null && end.actorId !== null && start.actorId !== end.actorId)
        || !['x', 'y', 'z'].every(axis => typeof start.attrs[axis] === 'number' && start.attrs[axis] === end.attrs[axis])
        || match.events.some(row => row.id !== start.id && row.id !== end.id && row.attrs.entityId === entity
          && (row.kind === 'SMOKE_DETONATE' || row.kind === 'SMOKE_EXPIRE') && row.tick > start.tick && row.tick < end.tick)) {
        add('SMOKE_ORIGIN_BINDING_MISMATCH', `${eventPath}.smokeOriginFromEventId`, 'Smoke origin must bind to the same observed effect cycle.');
      }
    }

    if (event.grenadeLifetimeEstimate) {
      const { boundary, counterpartEventId, durationTicks, durationModel, anchors, throwEventId } = event.grenadeLifetimeEstimate;
      const counterpart = eventById.get(counterpartEventId);
      const round = scopedRounds.get(event.roundId);
      const next = round && roundsByOrdinal.get(round.ordinal + 1);
      const start = boundary === 'START' ? event : counterpart;
      const end = boundary === 'END' ? event : counterpart;
      const inferno = start?.kind === 'INFERNO_START';
      const thrownWeapon = (at: MatchEvent, throwId: string | undefined) => {
        const shot = throwId === undefined ? undefined : eventById.get(throwId);
        const weapon = shot?.attrs.weapon;
        if (shot?.kind !== 'WEAPON_FIRE' || shot.source.eventName !== 'weapon_fire' || shot.actorId !== at.actorId
          || shot.roundId !== at.roundId || !match.tickRate || shot.tick > at.tick
          || at.tick - shot.tick > match.tickRate * infernoThrowWindowSeconds) return null;
        return weapon === 'weapon_molotov' || weapon === 'weapon_incgrenade' ? weapon : null;
      };
      const weapon = inferno && start ? thrownWeapon(start, throwEventId) : null;
      const commonInferno = durationModel === 'OBSERVED_COMMON_INFERNO';
      const valid = start && end && counterpart && !counterpart.grenadeLifetimeEstimate
        && grenadeLifecycleKinds.some(([from, to]) => from === start.kind && to === end.kind)
        && end.tick - start.tick === durationTicks && end.actorId === start.actorId
        && start.roundId === end.roundId && round && round.freezeEndTick !== null
        && start.tick >= round.freezeEndTick && start.tick <= round.endTick
        && (next ? end.tick < next.startTick : end.tick <= round.endTick)
        && start.context?.phase === 'LIVE' && end.context?.phase === (end.tick <= (boundary === 'END'
          ? round.winnerDecidedTick ?? round.endTick : round.endTick) ? 'LIVE' : 'POST_ROUND')
        && typeof start.attrs.entityId === 'number' && start.attrs.entityId > 0 && end.attrs.entityId === start.attrs.entityId
        && ['x', 'y', 'z'].every(key => typeof start.attrs[key] === 'number' && end.attrs[key] === start.attrs[key])
        && event.source.eventName === 'grenade-lifetime-consensus' && !estimatedBoundaries.has(counterpartEventId)
        && (commonInferno ? inferno && throwEventId === undefined : inferno ? weapon !== null : throwEventId === undefined)
        && new Set(anchors.map(anchor => anchor.startEventId)).size === anchors.length
        && new Set(anchors.map(anchor => anchor.endEventId)).size === anchors.length
        && anchors.every(anchor => {
          const sampleStart = eventById.get(anchor.startEventId);
          const sampleEnd = eventById.get(anchor.endEventId);
          return sampleStart && sampleEnd && !sampleStart.grenadeLifetimeEstimate && !sampleEnd.grenadeLifetimeEstimate
            && sampleStart.kind === start.kind && sampleEnd.kind === end.kind && sampleEnd.source.eventName !== 'inferno_extinguish'
            && sampleStart.roundId === sampleEnd.roundId
            && Math.abs(sampleEnd.tick - sampleStart.tick - durationTicks) <= (inferno ? 1 : 0)
            && (inferno && !commonInferno ? weapon === thrownWeapon(sampleStart, anchor.throwEventId) : anchor.throwEventId === undefined)
            && sampleStart.attrs.entityId === sampleEnd.attrs.entityId
            && ['x', 'y', 'z'].every(key => typeof sampleStart.attrs[key] === 'number' && typeof sampleEnd.attrs[key] === 'number')
            && Math.hypot(...['x', 'y', 'z'].map(key => Number(sampleStart.attrs[key]) - Number(sampleEnd.attrs[key]))) <= smokeResetOriginTolerance;
        });
      if (!valid) add('GRENADE_ESTIMATE_BINDING_MISMATCH', `${eventPath}.grenadeLifetimeEstimate`, 'Estimated effect boundary does not bind to recorded lifetimes.');
      estimatedBoundaries.add(counterpartEventId);
    }

    const linked = event.linkedRecovery;
    if (linked) {
      const sameIncident = (other: MatchEvent | undefined) => other?.roundId === event.roundId
        && other.tick === event.tick && other.targetId === event.targetId && other.actorId === event.actorId;
      const bound = (() => {
        if (linked.method === 'REFUND_FROM_BALANCE') {
          const records = match.primaryEvidence?.wire?.refundObservations;
          const row = records?.[linked.observationIndex];
          return !!match.unifiedRecovery?.propagation && event.kind === 'ITEM_REFUND'
            && event.source.eventName === 'refund_from_balance' && event.source.rowIndex === linked.observationIndex
            && row?.money !== undefined && row.entityId !== null && event.actorId === row.playerId && event.tick === row.tick
            && event.attrs.entityId === row.entityId && event.attrs.item === row.item
            && event.attrs.cost === row.money.balanceAfter - row.money.balanceBefore
            && records?.filter(other => other.playerId === row.playerId && other.tick === row.tick).length === 1;
        }
        if (linked.method === 'HOSTAGE_ENTITY_STATE' || linked.method === 'ITEM_OWNER_TRANSFER') {
          if (!match.unifiedRecovery?.propagation || event.source.rowIndex !== linked.observationIndex
            || event.source.eventName !== linked.method.toLowerCase()) return false;
          const wire = match.primaryEvidence?.wire;
          if (linked.method === 'HOSTAGE_ENTITY_STATE') {
            const row = wire?.hostageStates?.[linked.observationIndex];
            return row !== undefined && event.kind === 'HOSTAGE_STATE_CHANGED' && row.tick === event.tick
              && event.attrs.entityId === row.entityId && event.attrs.generation === row.generation
              && event.attrs.before === row.before && event.attrs.after === row.after && event.attrs.leaderId === row.leaderId
              && event.actorId === (row.leaderId && knownPlayers.has(row.leaderId) ? row.leaderId : null);
          }
          const row = wire?.itemTransfers?.[linked.observationIndex];
          return row !== undefined && event.kind === 'ITEM_TRANSFER' && row.pickupTick === event.tick
            && event.attrs.entityId === row.entityId && event.attrs.generation === row.generation
            && event.attrs.itemDefinitionId === row.definitionId && event.attrs.dropTick === row.dropTick
            && event.attrs.previousOwnerId === row.previousOwnerId && event.attrs.newOwnerId === row.newOwnerId
            && event.actorId === (knownPlayers.has(row.newOwnerId) ? row.newOwnerId : null);
        }
        if (linked.method === 'INFERNO_EXTINGUISHED_BY_SMOKE') {
          const proof = extinguishments.get(event.id);
          return !!match.unifiedRecovery?.propagation && proof?.startEventId === linked.startEventId
            && proof.smokeEventId === linked.smokeEventId;
        }
        if (!event.context || (event.context.phase !== 'LIVE' && linked.method !== 'GRENADE_END_FROM_RULES')
          || !match.unifiedRecovery?.propagation) return false;
        if (linked.method === 'PLANTED_BOMB_ENTITY') {
          const entity = plantedBombEvidence(event, match.primaryEvidence?.wire?.plantedBombs ?? []);
          return entity?.position !== undefined && entity.position !== null && entity.entityId === event.attrs.plantedEntityId
            && entity.generation === event.attrs.plantedEntityGeneration
            && entity.position.every((value, i) => value === event.attrs[['plantedX', 'plantedY', 'plantedZ'][i]!]);
        }
        if (linked.method === 'RECORDED_DEATH_FROM_HURT') {
          const hit = recordedDeathHit(event, linkedRoundEvents.get(event.roundId) ?? []);
          if (!hit || hit.id !== linked.hurtEventId || hit.actorId !== event.actorId) return false;
          return linked.fields.every(field => field === 'HEADSHOT'
            ? event.attrs.headshot === true && (hit.attrs.hitgroup === 1 || hit.attrs.hitgroupName === 'head')
            : event.context?.actorTeamId === hit.context?.actorTeamId && event.attrs.friendlyFire === hit.attrs.friendlyFire);
        }
        if (linked.method === 'DEATH_FROM_FATAL_HURT_AND_COUNTER') {
          const round = scopedRounds.get(event.roundId);
          const counter = counterRounds.get(event.roundId);
          const player = counter?.players.find(row => row.playerId === event.targetId);
          const slot = `${event.roundId}:${event.targetId}`;
          const hit = round && counter && event.targetId
            && fatalHitDeathAnchor(round, counter, event.targetId, linkedRoundEvents.get(event.roundId) ?? [],
              match.unifiedRecovery?.propagation?.revision === 'round-feedback@2');
          const valid = event.kind === 'PLAYER_DEATH' && event.actorId === null && event.assisterId === null
            && event.attrs.healthAfter === 0 && event.source.eventName === 'fatal-hurt-counter'
            && hit && hit.id === linked.hurtEventId && hit.tick === event.tick && player?.afterRecovery?.deaths === 1
            && !recoveredDeathSlots.has(slot);
          if (valid) recoveredDeathSlots.add(slot);
          return Boolean(valid);
        }
        if (event.actorId === null && linked.method !== 'HURT_FROM_NATIVE_FALL' && linked.method !== 'HURT_FROM_NATIVE_EXTERNAL_DEATH') return false;
        switch (linked.method) {
          case 'REPLAY_PROJECTILE_OWNER': {
            const evidence = match.primaryEvidence?.replayProjectileOwners ?? [];
            const witness = evidence[linked.evidenceIndex];
            return witness !== undefined && witness.observations[0].actorId === event.actorId
              && replayProjectileMatches(event, witness) && evidence.filter(row => replayProjectileMatches(event, row)).length === 1;
          }
          case 'FATAL_HIT_ATTACKER': {
            const death = eventById.get(linked.deathEventId);
            const health = transitions.get(linked.healthTransitionId);
            return event.kind === 'PLAYER_HURT' && event.source.eventName === 'player_hurt' && event.attrs.healthAfter === 0
              && isPlayerDamageWeapon(event.attrs.weapon) && sameIncident(death) && death?.kind === 'PLAYER_DEATH'
              && (linked.certainty === 'ESTIMATED' ? death.reconstruction === 'SERVER_ESTIMATED_ATTACKER'
                : death.reconstruction === 'SERVER_CONFIRMED_DEATH')
              && health?.field === 'HEALTH' && health.certainty === 'EXACT_TICK' && health.throughTick === event.tick
              && health.playerId === event.targetId && health.after === 0 && typeof health.before === 'number' && health.before > 0
              && event.attrs.healthBefore === health.before
              && typeof event.attrs.rawHealthDamage === 'number' && event.attrs.rawHealthDamage >= health.before;
          }
          case 'DEATH_WEAPON_FROM_FATAL_HIT': {
            const hurt = eventById.get(linked.hurtEventId);
            return event.kind === 'PLAYER_DEATH' && Boolean(event.reconstruction) && sameIncident(hurt)
              && hurt?.kind === 'PLAYER_HURT' && hurt.attrs.healthAfter === 0 && isPlayerDamageWeapon(event.attrs.weapon)
              && event.attrs.weapon === hurt.attrs.weapon;
          }
          case 'BLIND_FROM_FLASH_STATE': {
            const detonation = eventById.get(linked.detonationEventId);
            const state = eventById.get(linked.flashStateEventId);
            return event.kind === 'PLAYER_BLIND' && detonation?.kind === 'FLASH_DETONATE' && detonation.actorId === event.actorId
              && detonation.roundId === event.roundId && detonation.tick === event.tick && state?.kind === 'PLAYER_FLASH_STATE'
              && state.targetId === event.targetId && state.tick === event.tick && state.roundId === event.roundId
              && state.recovery?.method === 'ADJACENT_FLASH_TICKS' && state.recovery.before === 0
              && event.attrs.blindDuration === state.recovery.after;
          }
          case 'DEFUSE_START_FROM_STATE': {
            const plant = eventById.get(linked.plantEventId);
            const terminal = eventById.get(linked.terminalEventId);
            const state = transitions.get(linked.transitionId);
            return event.kind === 'BOMB_BEGIN_DEFUSE' && event.source.eventName === 'defuse-state-link'
              && plant?.kind === 'BOMB_PLANTED' && plant.roundId === event.roundId
              && terminal?.kind === 'BOMB_DEFUSED' && terminal.roundId === event.roundId && terminal.tick > event.tick
              && terminal.actorId === event.actorId && event.context.actorSide === 'CT'
              && state?.field === 'DEFUSING' && state.certainty === 'EXACT_TICK' && state.playerId === event.actorId
              && state.before === false && state.after === true && state.afterTick >= plant.tick && state.throughTick === event.tick;
          }
          case 'DEFUSE_STOP_FROM_STATE': {
            const binding = defuseStops.get(event.id);
            return binding !== undefined && binding.observationIndex === linked.observationIndex
              && binding.plant.id === linked.plantEventId;
          }
          case 'EQUIP_FROM_WEAPON_STATE':
          case 'EQUIP_FIELDS_FROM_WEAPON_STATE': {
            const state = transitions.get(linked.transitionId);
            const exactFields = linked.method === 'EQUIP_FIELDS_FROM_WEAPON_STATE';
            const fitting = [...transitions.values()].filter(row => row.field === 'ACTIVE_WEAPON' && row.throughTick === event.tick
              && row.equippedDefinitionId !== undefined && (!exactFields || row.playerId === event.actorId));
            const source = exactFields ? event.source.eventName === 'item_equip' && fitting.length === 1
              && capturedEquipMatchesItem(event.attrs.item, state?.equippedName)
              : event.source.eventName === 'active-weapon-link' || (event.source.eventName === 'item_equip' && fitting.length === 1);
            return event.kind === 'ITEM_EQUIP' && source
              && state?.field === 'ACTIVE_WEAPON' && state.certainty === 'EXACT_TICK' && state.playerId === event.actorId
              && state.throughTick === event.tick && state.equippedDefinitionId !== undefined
              && state.equippedDefinitionId === event.attrs.weaponDefinitionId && state.after === event.attrs.weaponHandle;
          }
          case 'HURT_FROM_NATIVE_FALL': {
            const fall = eventById.get(linked.fallEventId);
            return event.kind === 'PLAYER_HURT' && event.source.eventName === 'player_hurt' && event.actorId === null
              && event.targetId !== null && event.attrs.weapon === 'fall' && event.attrs.rawArmorDamage === 0
              && fall?.kind === 'PLAYER_FALL_DAMAGE' && fall.source.eventName === 'player_falldamage'
              && fall.targetId === event.targetId && fall.roundId === event.roundId && fall.tick === event.tick
              && typeof fall.attrs.rawHealthDamage === 'number' && fall.attrs.rawHealthDamage > 0
              && Math.floor(fall.attrs.rawHealthDamage) === event.attrs.rawHealthDamage
              && sampledHurts.get(damageSlot(event))?.length === 1 && sampledSequence(event);
          }
          case 'HURT_FROM_NATIVE_EXTERNAL_DEATH': {
            const death = eventById.get(linked.deathEventId);
            return event.kind === 'PLAYER_HURT' && event.source.eventName === 'player_hurt' && event.actorId === null
              && event.targetId !== null && event.attrs.healthAfter === 0 && isExternalDamageWeapon(event.attrs.weapon)
              && (death?.kind === 'PLAYER_DEATH' || (death?.kind === 'PLAYER_DEATH_NONLIVE'
                && death.context?.phase === 'POST_ROUND' && death.source.rowIndex > event.source.rowIndex))
              && death.source.eventName === 'player_death' && sameIncident(death)
              && death.attrs.weapon === event.attrs.weapon && typeof death.attrs.rawHealthDamage === 'number'
              && death.attrs.rawHealthDamage === event.attrs.rawHealthDamage
              && sampledHurts.get(damageSlot(event))?.length === 1 && sampledSequence(event);
          }
          case 'SMOKE_END_AT_ROUND_RESET': {
            const start = eventById.get(linked.detonationEventId);
            const round = scopedRounds.get(event.roundId);
            const next = round && roundsByOrdinal.get(round.ordinal + 1);
            const { observation } = linked;
            const axes = ['x', 'y', 'z'];
            return event.kind === 'SMOKE_EXPIRE' && event.source.eventName === 'smoke-round-reset'
              && start?.kind === 'SMOKE_DETONATE' && start.roundId === event.roundId && start.context?.phase === 'LIVE'
              && event.actorId === start.actorId && start.actorId === observation.playerId && start.tick === observation.startTick
              && event.attrs.entityId === start.attrs.entityId && start.attrs.entityId === observation.entityId
              && round && next && round.recovery?.liveEnd?.status !== 'ESTIMATED'
              && round.endTick === event.tick && event.tick === observation.resetTick
              && (next.startTick === event.tick || next.startTick === event.tick + 1)
              && axes.every(axis => typeof start.attrs[axis] === 'number' && event.attrs[axis] === start.attrs[axis])
              && Math.hypot(...axes.map((axis, i) => Number(start.attrs[axis]) - observation.position[i]!)) <= smokeResetOriginTolerance
              && !estimatedBoundaries.has(start.id);
          }
          case 'SMOKE_END_FROM_RESET_PATTERN': {
            const start = eventById.get(linked.detonationEventId);
            const witness = eventById.get(linked.sampledResetEventId);
            const round = scopedRounds.get(event.roundId);
            const next = round && roundsByOrdinal.get(round.ordinal + 1);
            const source = witness?.linkedRecovery;
            return event.kind === 'SMOKE_EXPIRE' && event.source.eventName === 'smoke-reset-pattern'
              && start?.kind === 'SMOKE_DETONATE' && start.context?.phase === 'LIVE' && start.roundId === event.roundId
              && start.tick < event.tick && event.actorId === start.actorId
              && typeof start.attrs.entityId === 'number' && start.attrs.entityId > 0 && event.attrs.entityId === start.attrs.entityId
              && ['x', 'y', 'z'].every(axis => typeof start.attrs[axis] === 'number' && event.attrs[axis] === start.attrs[axis])
              && round?.endTick === event.tick && round.recovery?.liveEnd?.status !== 'ESTIMATED'
              && (next?.startTick === event.tick || next?.startTick === event.tick + 1)
              && witness?.roundId !== event.roundId && source?.method === 'SMOKE_END_AT_ROUND_RESET'
              && source.observation.lastObservedTick - source.observation.startTick >= event.tick - start.tick
              && !estimatedBoundaries.has(start.id);
          }
          case 'GRENADE_END_FROM_RULES': {
            const start = eventById.get(linked.startEventId);
            const round = scopedRounds.get(event.roundId);
            if (!start || !round || start.roundId !== round.id || estimatedBoundaries.has(start.id)
              || (match.capture?.matchEnd && completion && event.tick > completion.tick)) return false;
            const reusedAt = match.events.reduce((earliest, row) => row.kind === start.kind && row.attrs.entityId === start.attrs.entityId
              && row.tick > start.tick ? Math.min(earliest, row.tick) : earliest, Infinity);
            const hasObservedEnd = match.events.some(row => row.kind === event.kind && !row.linkedRecovery && !row.grenadeLifetimeEstimate
              && row.attrs.entityId === start.attrs.entityId && row.tick > start.tick && row.tick < reusedAt);
            if (event.tick >= reusedAt || hasObservedEnd) return false;
            const next = roundsByOrdinal.get(round.ordinal + 1);
            const through = match.events.reduce((latest, row) => !row.linkedRecovery && !row.grenadeLifetimeEstimate
              ? Math.max(latest, row.tick) : latest, 0);
            const timing = inferGrenadeEnd(start, round, next, match.tickRate, match.primaryEvidence, match.events, through);
            return timing && timing.tick === event.tick && timing.mode === linked.mode && timing.nominalTicks === linked.nominalTicks
              && linked.status === (timing.mode === 'FIRE_OUT' ? 'RECOVERED' : 'ESTIMATED')
              && grenadeLifecycleKinds.some(([from, to]) => from === start.kind && to === event.kind)
              && event.source.eventName === 'grenade-end-rules' && event.source.rowIndex === start.source.rowIndex
              && event.actorId === start.actorId && event.targetId === null && event.assisterId === null
              && event.context?.phase === grenadeEndPhase(timing, round)
              && ['x', 'y', 'z', 'entityId'].every(key => event.attrs[key] === start.attrs[key]);
          }
          case 'HIT_FROM_SCANNED_IMPACT': {
            const state = transitions.get(linked.healthTransitionId);
            const impact = scannedActions.get(`RECOVERED_BULLET_IMPACT:${linked.healthTransitionId}`);
            return event.kind === 'PLAYER_HURT' && event.source.eventName === 'player_hurt' && event.actorId !== event.targetId
              && impact?.actorId === event.actorId && impact.targetId === event.targetId && impact.tick === event.tick
              && impact.weaponDefinitionId === event.attrs.weaponDefinitionId
              && state?.field === 'HEALTH' && state.certainty === 'EXACT_TICK'
              && typeof state.before === 'number' && typeof state.after === 'number' && state.before > state.after
              && state.before === event.attrs.healthBefore && state.after === event.attrs.healthAfter
              && typeof event.attrs.rawHealthDamage === 'number'
              && Math.min(event.attrs.rawHealthDamage, state.before) === state.before - state.after
              && (event.attrs.weapon == null || isPlayerDamageWeapon(event.attrs.weapon));
          }
        }
      })();
      if (!bound) add('LINKED_RECOVERY_BINDING_MISMATCH', `${eventPath}.linkedRecovery`, 'Recovered fact does not bind to its supporting events and observations.');
      if (linked.method === 'SMOKE_END_AT_ROUND_RESET' || linked.method === 'SMOKE_END_FROM_RESET_PATTERN') {
        estimatedBoundaries.add(linked.detonationEventId);
      }
      if (linked.method === 'GRENADE_END_FROM_RULES') estimatedBoundaries.add(linked.startEventId);
    }
    if (event.damageSourceEstimate) {
      const estimate = event.damageSourceEstimate;
      const death = eventById.get(estimate.deathEventId);
      const counter = counterRounds.get(event.roundId);
      const witnesses = counter && c4SourceEvidence(event, linkedRoundEvents.get(event.roundId) ?? [], counter);
      if (event.kind !== 'PLAYER_HURT' || death?.linkedRecovery?.method !== 'DEATH_FROM_FATAL_HURT_AND_COUNTER'
        || death.linkedRecovery.hurtEventId !== event.id || witnesses?.explosion.id !== estimate.explosionEventId
        || witnesses.peer.id !== estimate.peerHurtEventId) {
        add('DAMAGE_SOURCE_ESTIMATE_BINDING_MISMATCH', `${eventPath}.damageSourceEstimate`, 'Damage-source estimate does not bind to its independent evidence.');
      }
    }
    if (event.circumstanceEstimate) {
      const estimate = event.circumstanceEstimate;
      const bound = (() => {
        if (estimate.method === 'C4_WAVE') {
          const proof = wave.get(event.id);
          return event.recoveryAccepted === true && event.actorId === null && proof?.zeroHp === estimate.zeroHp
            && proof.explosionEventId === estimate.explosionEventId;
        }
        if (estimate.method === 'FALL_BEFORE_ROUND_RESET') {
          const round = scopedRounds.get(event.roundId);
          const next = round && roundsByOrdinal.get(round.ordinal + 1);
          const sample = fallBeforeRoundReset(event, round, next, match.primaryEvidence,
            match.events.filter(row => row.roundId === event.roundId));
          return !!sample && event.recoveryAccepted === true && event.context?.phase === 'POST_ROUND'
            && event.attrs.excludedFromLiveFeatures === true && event.attrs.healthBefore === sample.before;
        }
        const source = estimate.method === 'FATAL_ENCOUNTER_LINK' ? eventById.get(estimate.hurtEventId) : undefined;
        const expectedActor = !event.recoveryAccepted ? null : 'actorId' in estimate ? estimate.actorId : source?.actorId ?? null;
        const independentSource = estimate.method === 'FALL_LANDING' || estimate.method === 'C4_EXPLOSION_WINDOW' || estimate.method === 'FATAL_ENCOUNTER_LINK';
        if (event.actorId !== expectedActor || event.context?.phase !== 'LIVE'
          || (!scopedRounds.get(event.roundId)?.isValid && !independentSource)) return false;
        if (estimate.method === 'ENEMY_DAMAGE_LEDGER') {
          if (!event.recoveryAccepted || event.kind !== 'PLAYER_HURT') return false;
          const proof = checkLedger(event.roundId)?.assignments.get(event.id);
          return proof?.actorId === estimate.actorId && proof.amount === estimate.actualHp;
        }
        if (estimate.method === 'FATAL_ENCOUNTER_LINK') {
          const hit = eventById.get(estimate.hurtEventId);
          return event.kind === 'PLAYER_DEATH' && event.targetId !== null && hit?.roundId === event.roundId
            && hit.tick === event.tick && hit.targetId === event.targetId && hit.kind === 'PLAYER_HURT'
            && hit.attrs.healthAfter === 0 && (hit.circumstanceEstimate?.method === 'PROJECTILE_ENCOUNTER'
              || hit.circumstanceEstimate?.method === 'PROJECTILE_WINDOW' || hit.circumstanceEstimate?.method === 'FALL_LANDING'
              || hit.circumstanceEstimate?.method === 'C4_EXPLOSION_WINDOW' || hit.circumstanceEstimate?.method === 'C4_WAVE'
              || hit.circumstanceEstimate?.method === 'ENEMY_DAMAGE_LEDGER'
              || hit.linkedRecovery?.method === 'HURT_FROM_NATIVE_EXTERNAL_DEATH');
        }
        if (estimate.method === 'C4_BURST_PEER') {
          const anchor = eventById.get(estimate.supportedHurtEventId);
          const blast = anchor?.damageSourceEstimate && eventById.get(anchor.damageSourceEstimate.explosionEventId);
          return event.kind === 'PLAYER_HURT' && event.source.eventName === 'player_hurt' && event.targetId !== null
            && event.attrs.weapon == null && event.damageSourceEstimate === undefined
            && typeof event.attrs.rawHealthDamage === 'number' && event.attrs.rawHealthDamage > 0
            && anchor?.roundId === event.roundId && anchor.tick === event.tick && anchor.targetId !== event.targetId
            && blast?.kind === 'BOMB_EXPLODED' && blast.source.rowIndex < event.source.rowIndex;
        }
        if (estimate.method === 'FALL_LANDING' || estimate.method === 'C4_EXPLOSION_WINDOW') {
          const anonymous = (hit: MatchEvent) => hit.kind === 'PLAYER_HURT' && hit.source.eventName === 'player_hurt'
            && hit.actorId === null && hit.targetId !== null && hit.attrs.weapon == null
            && (hit.attrs.hitgroup === 0 || hit.attrs.hitgroupName === 'generic') && sampledSequence(hit);
          if (!anonymous(event) || event.damageSourceEstimate) return false;
          if (estimate.enemyCountersClosed) {
            const ledger = checkLedger(event.roundId)?.ledger;
            const slot = ledger?.unknown.find(row => row.event.id === event.id);
            const opponents = damageScopes.get(event.roundId)?.players.filter(row => row.side !== slot?.targetSide) ?? [];
            if (!slot || !ledger || opponents.length !== 5
              || !opponents.every(row => !ledger.unmeasured.has(row.playerId) && ledger.residuals.get(row.playerId) === 0)) return false;
          }
          if (estimate.method === 'FALL_LANDING') {
            return event.attrs.rawArmorDamage === 0 && estimate.landingTick >= event.tick && estimate.landingTick <= event.tick + 1
              && sampledHurts.get(damageSlot(event))?.filter(anonymous).length === 1
              && sampledLanding(encounterFrames.get(`${estimate.landingTick - 1}:${event.targetId}`),
                encounterFrames.get(`${estimate.landingTick}:${event.targetId}`),
                encounterFrames.get(`${estimate.landingTick - 2}:${event.targetId}`));
          }
          const blast = eventById.get(estimate.explosionEventId);
          if (blast?.kind !== 'BOMB_EXPLODED' || blast.roundId !== event.roundId || blast.tick !== event.tick
            || blast.source.rowIndex >= event.source.rowIndex) return false;
          if (estimate.enemyCountersClosed) return true;
          if (estimate.peerHurtEventId !== undefined) {
            const peer = eventById.get(estimate.peerHurtEventId);
            const corroboratedBomb = peer?.kind === 'PLAYER_HURT' && peer.actorId === null
              && peer.attrs.weapon === 'planted_c4' && sampledSequence(peer);
            return peer !== undefined && (anonymous(peer) || corroboratedBomb) && peer.roundId === event.roundId && peer.tick === event.tick
              && peer.targetId !== event.targetId && blast.source.rowIndex < peer.source.rowIndex;
          }
          return sampledHurts.get(damageSlot(event))?.length === 1
            && sampledArmorLoss(encounterFrames.get(`${event.tick - 1}:${event.targetId}`), encounterFrames.get(`${event.tick}:${event.targetId}`),
              event.attrs.armorAfter, event.attrs.rawArmorDamage);
        }
        if (!knownPlayers.has(estimate.actorId)) return false;
        if (estimate.method === 'FLASH_ENCOUNTER') {
          const detonation = eventById.get(estimate.detonationEventId);
          const before = encounterFrames.get(`${event.tick - 1}:${estimate.targetId}`);
          const after = encounterFrames.get(`${event.tick}:${estimate.targetId}`);
          return event.kind === 'PLAYER_BLIND' && knownPlayers.has(estimate.targetId)
            && (event.targetId === null || event.targetId === estimate.targetId)
            && detonation?.kind === 'FLASH_DETONATE' && detonation.actorId === estimate.actorId
            && detonation.roundId === event.roundId && detonation.tick === event.tick
            && before?.alive === true && after?.alive === true && before.pawn === after.pawn
            && before.flashDuration !== null && after.flashDuration !== null && after.flashDuration > before.flashDuration
            && after.flashDuration === event.attrs.blindDuration;
        }
        if (estimate.method === 'BOMB_PLANT_ATTEMPT') {
          const attempt = eventById.get(estimate.attemptEventId);
          const before = encounterFrames.get(`${estimate.beforeTick}:${estimate.actorId}`);
          const after = encounterFrames.get(`${event.tick}:${estimate.actorId}`);
          return event.kind === 'BOMB_PLANTED' && estimate.beforeTick + 1 === event.tick
            && attempt?.kind === 'BOMB_BEGIN_PLANT' && attempt.roundId === event.roundId && attempt.tick < event.tick
            && attempt.actorId === estimate.actorId && attempt.context?.actorSide === 'T'
            && attempt.attrs.site != null && attempt.attrs.site === event.attrs.site
            && before?.hasBomb === true && before.alive === true && after?.hasBomb === false && after.alive === true
            && before.pawn === after.pawn;
        }
        const shot = projectileShots.get(estimate.shotRowIndex);
        const shooter = encounterFrames.get(`${estimate.shotTick - 1}:${estimate.actorId}`);
        const shooterAfter = encounterFrames.get(`${estimate.shotTick + 1}:${estimate.actorId}`);
        if (estimate.method === 'PROJECTILE_WINDOW') {
          const discharge = estimate.weaponFireEventId ? eventById.get(estimate.weaponFireEventId) : undefined;
          const corroboratedFire = discharge?.kind === 'WEAPON_FIRE' && discharge.source.eventName === 'weapon_fire'
            && discharge.actorId === estimate.actorId && discharge.roundId === event.roundId && discharge.tick === estimate.shotTick
            && isPlayerDamageWeapon(discharge.attrs.weapon);
          const corroboratedWeapon = shooter?.weaponHandle != null && shooter.weaponHandle === shot?.fields.weapon_id
            && shooter.weaponDefinition === estimate.weaponDefinition;
          const magazineDrop = corroboratedWeapon && shooterAfter?.weaponHandle === shooter.weaponHandle
            && shooter.pawn === shooterAfter.pawn && shooter.magazine !== null && shooterAfter.magazine !== null
            && shooterAfter.magazine < shooter.magazine;
          return event.kind === 'PLAYER_HURT' && event.targetId !== null && event.targetId !== estimate.actorId
            && event.damageSourceEstimate === undefined && estimate.shotTick <= event.tick
            && event.tick - estimate.shotTick <= projectileWindowTicks && sampledSequence(event)
            && shot?.actorId === estimate.actorId && shot.tick === estimate.shotTick
            && shot.fields.item_def_index === estimate.weaponDefinition && shooter?.alive !== false
            && (estimate.weaponFireEventId === undefined || corroboratedFire)
            && (event.tick === estimate.shotTick ? magazineDrop || corroboratedFire : magazineDrop && corroboratedFire);
        }
        const before = encounterFrames.get(`${event.tick - 1}:${event.targetId}`);
        const after = encounterFrames.get(`${event.tick}:${event.targetId}`);
        return event.kind === 'PLAYER_HURT' && event.targetId !== null && event.targetId !== estimate.actorId
          && event.damageSourceEstimate === undefined && event.tick === estimate.shotTick
          && shot?.actorId === estimate.actorId && shot.tick === estimate.shotTick
          && shot.fields.item_def_index === estimate.weaponDefinition
          && shooter?.weaponDefinition === estimate.weaponDefinition && shooter.weaponHandle !== null
          && shooter.weaponHandle === shot.fields.weapon_id && shooterAfter?.weaponHandle === shooter.weaponHandle
          && shooter.magazine !== null && shooterAfter.magazine !== null && shooterAfter.magazine < shooter.magazine
          && shooter.pawn === shooterAfter.pawn && shooter.alive === true
          && before?.alive === true && before.health !== null && after?.health != null
          && before.pawn === after.pawn && before.health > after.health && after.health === event.attrs.healthAfter;
      })();
      if (!bound) add('CIRCUMSTANCE_ESTIMATE_BINDING_MISMATCH', `${eventPath}.circumstanceEstimate`, 'Estimated circumstances do not bind to recorded evidence.');
    }

    if (event.stateTransitionId !== undefined) {
      const proof = transitions.get(event.stateTransitionId);
      const action = scannedActions.get(`${event.kind}:${event.stateTransitionId}`);
      const death = serverDeaths.get(event.stateTransitionId);
      const mergedDeath = event.reconstruction === 'OBSERVED_HP_LOSS'
        ? resolvedBySlot.get(`${event.roundId}:${event.targetId}:${event.tick}`) : death;
      const valid = proof?.certainty === 'EXACT_TICK' && proof.throughTick === event.tick
        && event.source.eventName === 'state-scan' && event.assisterId === null
        && (event.reconstruction === 'BULLET_IMPACT_HP_LOSS'
          ? match.unifiedRecovery !== undefined && !mergedProofs.has(proof.id)
            && event.context?.phase === 'LIVE' && proof.field === 'HEALTH'
            && typeof proof.before === 'number' && typeof proof.after === 'number' && proof.before > proof.after
            && event.attrs.rawHealthDamage === proof.before - proof.after && event.attrs.healthAfter === proof.after
            && scannedActions.get(`RECOVERED_BULLET_IMPACT:${proof.id}`)?.actorId === event.actorId
            && proof.playerId === event.targetId
          : event.reconstruction ? match.unifiedRecovery !== undefined && !mergedProofs.has(proof.id)
          && mergedDeath !== undefined && event.context?.phase === 'LIVE' && event.targetId === mergedDeath.victimId
          && event.actorId === mergedDeath.attacker.playerId && event.roundId === mergedDeath.roundId && event.attrs.healthAfter === 0
          && (event.reconstruction === 'OBSERVED_HP_LOSS'
            ? event.actorId !== null && proof.field === 'HEALTH' && proof.playerId === event.targetId && proof.after === 0
              && typeof proof.before === 'number' && proof.before > 0 && proof.before === event.attrs.rawHealthDamage
            : (event.reconstruction === 'SERVER_ESTIMATED_ATTACKER') === (mergedDeath.attacker.status === 'ESTIMATED'))
          : event.kind === 'STATE_TRANSITION'
          ? event.actorId === null && proof.playerId === event.targetId && proof.field === event.attrs.field
            && JSON.stringify(proof.before) === JSON.stringify(event.attrs.before)
            && JSON.stringify(proof.after) === JSON.stringify(event.attrs.after)
            && proof.deathCounter?.before === event.attrs.deathsBefore && proof.deathCounter?.after === event.attrs.deathsAfter
          : event.kind === 'PLAYER_DEATH_CONFIRMED_STATE'
            ? death !== undefined && event.context?.phase === 'LIVE' && event.targetId === death.victimId
              && event.roundId === death.roundId && event.attrs.healthAfter === 0
              && event.actorId === (death.attacker.status === 'RECOVERED' ? death.attacker.playerId : null)
            : action?.actorId === event.actorId && action.targetId === event.targetId && action.weaponDefinitionId === event.attrs.weaponDefinitionId);
      if (!valid) add('EVENT_TRANSITION_BINDING_MISMATCH', `${eventPath}.stateTransitionId`, 'Event does not bind to a stored scan proof.');
      if (event.reconstruction) mergedProofs.add(event.stateTransitionId);
    }

    const context = event.context;
    if (!context) continue;
    for (const [field, teamId] of [
      ['actorTeamId', context.actorTeamId],
      ['targetTeamId', context.targetTeamId],
    ] as const) {
      if (teamId !== null && !teamIds.has(teamId)) {
        add(
          'EVENT_CONTEXT_TEAM_NOT_FOUND',
          `${eventPath}.context.${field}`,
          `Event ${event.id} ${field} references unknown team ${teamId}.`,
        );
      }
    }
    for (const teamId of Object.keys(context.aliveByTeamId ?? {})) {
      if (!teamIds.has(teamId)) {
        add(
          'EVENT_CONTEXT_ALIVE_TEAM_NOT_FOUND',
          `${eventPath}.context.aliveByTeamId.${teamId}`,
          `Event ${event.id} alive context references unknown team ${teamId}.`,
        );
      }
    }
    const actor = event.actorId === null ? undefined : knownPlayers.get(event.actorId);
    if (
      actor
      && context.actorTeamId !== null
      && context.actorTeamId !== actor.teamId
    ) {
      add(
        'EVENT_CONTEXT_ACTOR_TEAM_MISMATCH',
        `${eventPath}.context.actorTeamId`,
        `Event ${event.id} actor team contradicts player ${actor.id}.`,
      );
    }
    const target = event.targetId === null ? undefined : knownPlayers.get(event.targetId);
    if (
      target
      && context.targetTeamId !== null
      && context.targetTeamId !== target.teamId
    ) {
      add(
        'EVENT_CONTEXT_TARGET_TEAM_MISMATCH',
        `${eventPath}.context.targetTeamId`,
        `Event ${event.id} target team contradicts player ${target.id}.`,
      );
    }
  }

  if (issues.length > 0) throw new MatchRelationError(issues);
}
