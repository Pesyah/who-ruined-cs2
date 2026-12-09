import { createHash } from 'node:crypto';
import { reconstructRounds } from './round-reconstruction.js';
import { projectScannedEvents } from './scanned-events.js';
import { matchEventKinds } from './event-catalog.js';
import { recoverLinkedMatchEvents } from './linked-match-recovery.js';
import { reviewMatchCoverage } from './match-coverage.js';
export { matchEventKinds } from './event-catalog.js';
export { encounterFrameSchema, enemyDamageFrameSchema, primaryDemoEvidenceSchema, purchaseItemKey, replayProjectileOwnerSchema,
  type EncounterFrame, type PrimaryDemoEvidence, type ReplayProjectileOwner } from '@who-ruined/contracts';
export { classifyGrenadeWindows, reviewMatchCoverage } from './match-coverage.js';
export { projectReplayEvents, projectReplayVisuals } from './replay-history.js';
export { propagateRecovery, type RecoveryClaim, type RecoveryFact } from './recovery-worklist.js';
import { reconcileMatchEvidence } from './match-evidence-reconciler.js';
import { gameplayEnd, nativeLocalActor, nativeLocalTarget, purchaseItemKey,
  type MatchData, type MatchEvent, type MatchRound, type PrimaryDemoEvidence, type Quality, type SmokeRoundReset } from '@who-ruined/contracts';
import type {
  NormalizationEventInput,
  NormalizationInput,
  NormalizationTickInput,
  RecordedPlayerAction,
} from './normalization-input.js';

export {
  assertMatchRelations,
  MatchRelationError,
  type MatchRelationIssue,
  eventFieldRecoveryVersion,
  extendedEventFieldRecoveryVersion,
  eventFieldProofSchema,
  eventFieldConflictSchema,
  eventFieldRecoverySchema,
  isLegacyEventField,
  isLegacyEventFieldMethod,
  isLegacyEventAnchor,
  reconstructedLifeStateSchema,
  isPlayerDamageWeapon,
  type EventField,
  type EventFieldProof,
  type EventFieldRecovery,
  type ReconstructedLifeState,
  stateReconstructionSchema,
  smokeRoundResetSchema,
  smokeResetOriginTolerance,
  type SmokeRoundReset,
  type StateReconstruction,
  type ScannedAction,
  type StateTransition,
  serverCounterEvidenceSchema,
  type ServerCounterEvidence,
  type ServerCounters,
} from '@who-ruined/contracts';

export type {
  NormalizationEventInput,
  NormalizationInput,
  NormalizationPlayerInput,
  NormalizationTickInput,
  NormalizeInput,
  ObservedRoundBoundaries,
} from './normalization-input.js';

export type MatchId = string & { readonly __matchId: unique symbol };
export type TeamId = string & { readonly __teamId: unique symbol };
export type PlayerId = string & { readonly __playerId: unique symbol };
export type RoundId = string & { readonly __roundId: unique symbol };
export type EventId = string & { readonly __eventId: unique symbol };

export function stableTeamId(playerIds: readonly string[]): TeamId {
  const roster = [...playerIds].sort().join('\n');
  return `team_${createHash('sha256').update(roster).digest('hex').slice(0, 16)}` as TeamId;
}

export function eventId(roundOrdinal: number, eventName: string, parserRowIndex: number): EventId {
  return `${roundOrdinal}:${eventName}:${parserRowIndex}` as EventId;
}

export interface ValidationResult { quality: Quality; issues: Array<{ code: string; message: string; roundOrdinal?: number }>; validRoundCount: number }

export function validateMatch(match: MatchData): ValidationResult {
  const issues: ValidationResult['issues'] = [];
  if (match.teams.length !== 2) issues.push({ code: 'TEAM_COUNT', message: 'Требуются ровно две стабильные команды.' });
  const playerIds = new Set(match.players.map((player) => player.id));
  if (playerIds.size !== match.players.length) issues.push({ code: 'DUPLICATE_PLAYER', message: 'Идентификаторы игроков не уникальны.' });
  for (const team of match.teams) {
    if (team.playerIds.length !== 5 || new Set(team.playerIds).size !== 5) issues.push({ code: 'ROSTER_NOT_5V5', message: `Состав ${team.id} не содержит пять уникальных игроков.` });
  }
  let priorEnd = -1;
  let expectedOrdinal = 1;
  for (const round of [...match.rounds].sort((a, b) => a.ordinal - b.ordinal)) {
    validateRound(round, priorEnd, expectedOrdinal, issues);
    priorEnd = Math.max(priorEnd, round.endTick);
    expectedOrdinal = round.ordinal + 1;
  }
  const deathsByRoundPlayer = new Set<string>();
  for (const event of match.events.filter((item) => item.kind === 'PLAYER_DEATH')) {
    if (!event.targetId) {
      issues.push({ code: 'DEATH_VICTIM_MISSING', message: 'Событие смерти не привязано к игроку.' });
      continue;
    }
    const key = `${event.roundId}:${event.targetId}`;
    if (deathsByRoundPlayer.has(key)) issues.push({ code: 'DUPLICATE_ROUND_DEATH', message: 'Игрок умер более одного раза в раунде без поддержки respawn.' });
    deathsByRoundPlayer.add(key);
  }
  const validRoundCount = match.rounds.filter((round) => round.isValid && !issues.some((issue) => issue.roundOrdinal === round.ordinal)).length;
  const ratio = match.rounds.length === 0 ? 0 : validRoundCount / match.rounds.length;
  const quality: Quality = issues.length === 0 && validRoundCount >= 8 && ratio >= 0.9 ? 'VALID' : 'PARTIAL';
  return { quality, issues, validRoundCount };
}

function validateRound(round: MatchRound, priorEnd: number, expectedOrdinal: number, issues: ValidationResult['issues']): void {
  const add = (code: string, message: string): void => { issues.push({ code, message, roundOrdinal: round.ordinal }); };
  if (round.ordinal !== expectedOrdinal) add('ROUND_ORDINAL', 'Нарушена непрерывная нумерация раундов.');
  if (round.startTick <= priorEnd) add('ROUND_OVERLAP', 'Интервалы раундов пересекаются.');
  if (round.startTick > round.endTick) add('ROUND_INTERVAL', 'Начало раунда позже конца.');
  if (round.freezeEndTick !== null && (round.freezeEndTick < round.startTick || round.freezeEndTick > round.endTick)) add('FREEZE_INTERVAL', 'Некорректная граница freeze time.');
  if (!round.winnerTeamId || !round.winnerSide) add('ROUND_WINNER_MISSING', 'Победитель раунда не подтверждён.');
  if (round.winnerTeamId) {
    const teams = Object.keys(round.scoreBefore).sort();
    if (teams.length !== 2 || Object.keys(round.scoreAfter).sort().join('|') !== teams.join('|')) add('SCORE_TEAMS', 'Счёт не привязан к двум стабильным командам.');
    for (const teamId of teams) {
      const delta = (round.scoreAfter[teamId] ?? -1) - (round.scoreBefore[teamId] ?? -1);
      if (delta !== (teamId === round.winnerTeamId ? 1 : 0)) add('SCORE_MISMATCH', 'Переход счёта не соответствует победителю раунда.');
    }
    if (round.sideByTeamId[round.winnerTeamId] !== round.winnerSide) add('SIDE_WINNER_MISMATCH', 'Сторона победителя не соответствует стабильной команде.');
  }
}

export function isSteamId64(value: string | null): value is string {
  return value !== null && /^7656119\d{10}$/.test(value);
}

export function deriveTickRate(tickRows: ReadonlyArray<Pick<NormalizationTickInput, 'tick' | 'gameTime'>>): number | null {
  const samples = [...new Map(tickRows.flatMap((row) => {
    return row.tick !== null && row.gameTime !== null ? [[row.tick, row.gameTime] as const] : [];
  })).entries()].sort(([a], [b]) => a - b);
  const first = samples[0]; const last = samples.at(-1);
  if (!first || !last || first[0] === last[0] || first[1] === last[1]) return null;
  const rate = (last[0] - first[0]) / (last[1] - first[1]);
  const rounded = Math.round(rate);
  return Number.isFinite(rate) && rounded > 0 && Math.abs(rate - rounded) < 0.001 ? rounded : null;
}

export function isCreditedAssist(assisterId: string | null, targetId: string | null, playerToTeam: ReadonlyMap<string, string>): boolean {
  return assisterId !== null && targetId !== null && playerToTeam.get(assisterId) !== undefined && playerToTeam.get(assisterId) !== playerToTeam.get(targetId);
}

export function normalizeSnapshot(input: NormalizationInput): MatchData {
  return prepareMatchNormalization(input).finish();
}

export function prepareMatchNormalization(input: NormalizationInput): {
  rounds: MatchRound[];
  tickRate: number | null;
  finish: (smokeRoundResets?: readonly SmokeRoundReset[], owners?: PrimaryDemoEvidence['replayProjectileOwners']) => MatchData;
} {
  const issues: MatchData['qualityIssues'] = [];
  const deathsUnread = input.unreadEventNames?.includes('player_death') === true;
  const knownLocalIds = new Set(input.primaryEvidence?.wire?.localParticipants?.map(player => player.id));
  const playerCandidates = input.players.map((player, index) => {
    const candidateSteamId = player.candidateSteamId;
    const steamId = isSteamId64(candidateSteamId) ? candidateSteamId : null;
    return { id: steamId ?? player.localId ?? `anon_${index + 1}`, steamId, displayName: player.displayName ?? `Игрок ${index + 1}`, sideNumber: player.initialSideNumber };
  });
  const parsedPlayers = [...new Map(playerCandidates.map((player) => [player.id, player])).values()];
  const groups = new Map<number, typeof parsedPlayers>();
  for (const player of parsedPlayers) {
    if (player.sideNumber === null) continue;
    const group = groups.get(player.sideNumber) ?? [];
    group.push(player); groups.set(player.sideNumber, group);
  }
  const rosterGroups = [...groups.entries()].filter(([side]) => side === 2 || side === 3).sort(([a], [b]) => a - b);
  if (rosterGroups.length !== 2) issues.push({ code: 'ROSTER_UNVERIFIED', message: 'Парсер не подтвердил два стабильных состава.' });
  const teams = rosterGroups.map(([, roster], index) => ({ id: stableTeamId(roster.map((p) => p.id)), playerIds: roster.map((p) => p.id).sort(), label: `Команда ${index + 1}` }));
  const playerToTeam = new Map(teams.flatMap((team) => team.playerIds.map((playerId) => [playerId, team.id] as const)));
  if (parsedPlayers.some(player => player.steamId === null && !knownLocalIds.has(player.id))) {
    issues.push({ code: 'PLAYER_IDENTITY_UNVERIFIED', message: 'Не все участники привязаны к SteamID64 или локальной сущности матча.' });
  }
  const scoreboardByPlayer = new Map(parsedPlayers.map((player) => [player.id, { kills: 0, deaths: 0, assists: 0, teamKills: 0, source: 'PARSED_DEATH_EVENTS_SCOREBOARD_PHASES' as const }]));
  const adjustScoreboard = (event: NormalizationEventInput, delta: 1 | -1): void => {
    const actorId = event.attackerPlayerId; const targetId = event.subjectPlayerId; const assisterId = event.assisterPlayerId;
    const actor = actorId ? scoreboardByPlayer.get(actorId) : undefined; const target = targetId ? scoreboardByPlayer.get(targetId) : undefined; const assister = assisterId ? scoreboardByPlayer.get(assisterId) : undefined;
    if (target) target.deaths += delta;
    if (actor && targetId && actorId !== targetId) {
      if (playerToTeam.get(actorId ?? '') === playerToTeam.get(targetId)) actor.teamKills += delta; else actor.kills += delta;
    }
    if (assister && isCreditedAssist(assisterId, targetId, playerToTeam)) assister.assists += delta;
  };
  for (const event of input.events) {
    if (event.name !== 'player_death') continue;
    adjustScoreboard(event, 1);
  }
  const players = parsedPlayers.filter((player) => playerToTeam.has(player.id)).map((player) => ({
    id: player.id, steamId: player.steamId, displayName: player.displayName, teamId: playerToTeam.get(player.id) ?? '',
    ...(deathsUnread ? {} : { scoreboard: scoreboardByPlayer.get(player.id)! }),
  }));
  const { rounds, issues: roundIssues } = reconstructRounds(input, teams, playerToTeam);
  issues.push(...roundIssues);
  const ticksByTime = new Map<number, NormalizationInput['ticks']>();
  for (const row of input.ticks) {
    if (row.tick === null) continue;
    const bucket = ticksByTime.get(row.tick) ?? [];
    bucket.push(row);
    ticksByTime.set(row.tick, bucket);
  }
  const normalizedEvents: MatchEvent[] = [];
  const observedHealth = new Map<number, NonNullable<NormalizationInput['observedPlayerStates']>['healthLoss'][number] | null>();
  for (const proof of input.observedPlayerStates?.healthLoss ?? []) {
    observedHealth.set(proof.eventRowIndex, observedHealth.has(proof.eventRowIndex) ? null : proof);
  }
  let unassignedDeaths = 0;
  const tickRate = deriveTickRate(input.ticks);
  const orderedEvents = [...input.events].sort((left, right) =>
    (left.tick ?? Number.MAX_SAFE_INTEGER) - (right.tick ?? Number.MAX_SAFE_INTEGER)
    || left.sourceRowIndex - right.sourceRowIndex
  );
  const terminalByRound = new Map<string, { tick: number; rowIndex: number; type: 'OBJECTIVE' | 'ELIMINATION' }>();
  for (const round of rounds) {
    const freezeTick = round.freezeEndTick ?? round.startTick;
    const objectiveCandidates = orderedEvents.filter((event) =>
      event.tick !== null
      && event.tick >= freezeTick
      && event.tick <= round.endTick
      && (event.name === 'bomb_defused' || event.name === 'bomb_exploded')
    ).map((event) => ({ event, terminalType: 'OBJECTIVE' as const }));
    const candidates: Array<{ event: NormalizationEventInput; terminalType: 'OBJECTIVE' | 'ELIMINATION' }> = [...objectiveCandidates];
    const starters = round.liveStartPlayerIds && new Set(round.liveStartPlayerIds);
    const alive = new Map(teams.map(team => [team.id, new Set(team.playerIds.filter(id => !starters || starters.has(id)))]));
    for (const event of orderedEvents) {
      const tick = event.tick;
      if (tick === null || tick < freezeTick || tick > round.endTick || event.name !== 'player_death') continue;
      const targetId = event.subjectPlayerId; const teamId = targetId ? playerToTeam.get(targetId) : undefined;
      if (targetId && teamId) alive.get(teamId)?.delete(targetId);
      if ([...alive.values()].some((playersAlive) => playersAlive.size === 0)) {
        if (objectiveCandidates.length === 0) candidates.push({ event, terminalType: 'ELIMINATION' });
        break;
      }
    }
    candidates.sort((left, right) =>
      (left.event.tick ?? 0) - (right.event.tick ?? 0)
      || left.event.sourceRowIndex - right.event.sourceRowIndex
    );
    const terminal = candidates[0]; const terminalTick = terminal?.event.tick ?? null;
    if (terminal && terminalTick !== null) terminalByRound.set(round.id, { tick: terminalTick, rowIndex: terminal.event.sourceRowIndex, type: terminal.terminalType });
  }
  const bombStateByRound = new Map<string, 'NOT_PLANTED'|'PLANTED'|'DEFUSED'|'EXPLODED'>();
  const seenLiveDeathKeys = new Set<string>();
  const descendingRounds = [...rounds].reverse();
  for (const event of orderedEvents) {
    const parserRowIndex = event.sourceRowIndex;
    const eventName = event.name;
    if (!eventName || !Object.hasOwn(matchEventKinds, eventName)) continue;
    const tick = event.tick;
    if (tick === null) { if (eventName === 'player_death') unassignedDeaths += 1; continue; }
    const candidateLiveRound = rounds.find((candidate) => tick >= (candidate.freezeEndTick ?? candidate.startTick) && tick <= candidate.endTick);
    const terminal = candidateLiveRound ? terminalByRound.get(candidateLiveRound.id) : undefined;
    const afterTerminalPosition = terminal ? tick > terminal.tick || tick === terminal.tick && parserRowIndex > terminal.rowIndex : false;
    const rawActorForPhase = event.attackerPlayerId; const rawTargetForPhase = event.subjectPlayerId;
    const afterEliminationSuicide = eventName === 'player_death' && (rawActorForPhase === rawTargetForPhase || rawActorForPhase === null);
    const deathKey = candidateLiveRound && rawTargetForPhase ? `${candidateLiveRound.id}:${rawTargetForPhase}` : null;
    const duplicateRoundDeath = deathKey !== null && seenLiveDeathKeys.has(deathKey);
    const deathWeapon = event.weapon;
    const sameTickObjectiveSuicide = terminal?.type === 'OBJECTIVE' && tick === terminal.tick && afterEliminationSuicide && deathWeapon === 'planted_c4';
    const postEliminationWorldDeath = terminal?.type === 'ELIMINATION' && afterTerminalPosition && afterEliminationSuicide && deathWeapon === 'world';
    const afterTerminal = terminal !== undefined && afterTerminalPosition && afterEliminationSuicide && (duplicateRoundDeath || sameTickObjectiveSuicide || postEliminationWorldDeath);
    const liveRound = afterTerminal ? undefined : candidateLiveRound;
    if (eventName === 'player_death' && liveRound && deathKey) seenLiveDeathKeys.add(deathKey);
    const intervalRound = rounds.find((candidate) => tick >= candidate.startTick && tick <= candidate.endTick);
    const priorRound = descendingRounds.find((candidate) => candidate.endTick < tick);
    const nextRound = priorRound ? rounds.find((candidate) => candidate.ordinal === priorRound.ordinal + 1) : undefined;
    const postRound = priorRound && (!nextRound || tick < nextRound.startTick) ? priorRound : undefined;
    const phaseRound = liveRound ?? intervalRound ?? postRound;
    if (!phaseRound) { if (eventName === 'player_death') unassignedDeaths += 1; continue; }
    const rawActor = event.actorPlayerId;
    const rawTarget = event.targetPlayerId;
    const rawAssister = event.assisterPlayerId;
    const actorId = rawActor && playerToTeam.has(rawActor) ? rawActor : null;
    const targetId = (eventName.startsWith('player_') || eventName === 'bot_takeover') && rawTarget && playerToTeam.has(rawTarget) ? rawTarget : null;
    const candidateAssisterId = rawAssister && playerToTeam.has(rawAssister) ? rawAssister : null;
    const assisterId = isCreditedAssist(candidateAssisterId, targetId, playerToTeam) ? candidateAssisterId : null;
    const actorTeamId = actorId ? playerToTeam.get(actorId) ?? null : null;
    const targetTeamId = targetId ? playerToTeam.get(targetId) ?? null : null;
    const friendlyFire = actorId !== null && targetId !== null && actorId !== targetId && actorTeamId === targetTeamId;
    const tickRows = ticksByTime.get(tick) ?? [];
    const aliveByTeamId = tickRows.length > 0 ? Object.fromEntries(teams.map((team) => [team.id, tickRows.filter((item) => {
      const idAtTick = item.playerId;
      return idAtTick && playerToTeam.get(idAtTick) === team.id && item.isAlive === true;
    }).length])) : null;
    const actorTick = actorId ? tickRows.find((item) => item.playerId === actorId) : undefined;
    let bombState = bombStateByRound.get(phaseRound.id) ?? 'NOT_PLANTED';
    if (eventName === 'bomb_planted') bombState = 'PLANTED';
    if (eventName === 'bomb_defused') bombState = 'DEFUSED';
    if (eventName === 'bomb_exploded') bombState = 'EXPLODED';
    bombStateByRound.set(phaseRound.id, bombState);
    const kind = eventName === 'player_death' && !liveRound ? 'PLAYER_DEATH_NONLIVE' : matchEventKinds[eventName]!;
    // A native identity remains a first-order observation when no stable roster can be formed.
    const localActor = nativeLocalActor(eventName, kind) && actorId === null
      && isSteamId64(rawActor) && !event.fieldRecovery?.fields.some(field => field.field === 'attackerPlayerId') ? rawActor : null;
    const localTarget = nativeLocalTarget(eventName, kind) && targetId === null && isSteamId64(rawTarget) ? rawTarget : null;
    const hpProof = observedHealth.get(parserRowIndex);
    const verifiedHealth = hpProof && liveRound?.isValid && eventName === 'player_hurt'
      && actorId !== null && actorId !== targetId && targetId === hpProof.playerId && tick === hpProof.tick
      && hpProof.after === event.healthAfter && event.rawHealthDamage !== null
      && hpProof.before - hpProof.after === event.rawHealthDamage + 1;
    normalizedEvents.push({
      id: eventId(phaseRound.ordinal, eventName, parserRowIndex), kind, roundId: phaseRound.id, tick, actorId, targetId, assisterId,
      ...(event.combatContext && Object.keys(event.combatContext).length ? { combatContext: event.combatContext } : {}),
      attrs: {
        ...(event.wireConnection ? { connectFullTick: event.wireConnection.fullTick } : {}),
        friendlyFire, suicide: eventName === 'player_death' ? actorId !== null && actorId === targetId : null,
        headshot: event.headshot, assistedFlash: event.assistedFlash, weapon: event.weapon,
        healthAfter: event.healthAfter, armorAfter: event.armorAfter, rawHealthDamage: event.rawHealthDamage, rawArmorDamage: event.rawArmorDamage,
        hitgroup: event.hitgroup, blindDuration: event.blindDuration, entityId: event.entityId,
        ...(event.hitgroupName === undefined ? {} : { hitgroupName: event.hitgroupName }),
        ...(event.item === undefined ? {} : { item: event.item }),
        ...(event.objectId === undefined ? {} : { objectId: event.objectId }),
        site: event.site, hasKit: event.hasKit, x: event.x, y: event.y, z: event.z,
        ...(event.flashOrigin ? {
          flashOriginX: event.flashOrigin[0], flashOriginY: event.flashOrigin[1], flashOriginZ: event.flashOrigin[2],
        } : {}),
        ...(event.healthBefore !== undefined ? { healthBefore: event.healthBefore } : {}),
        ...(event.weaponDefinitionId !== undefined ? { weaponDefinitionId: event.weaponDefinitionId } : {}),
        ...(event.weaponEntityHandle === undefined ? {} : { weaponEntityHandle: event.weaponEntityHandle }),
        ...(event.observedSideNumber !== undefined ? { observedSideNumber: event.observedSideNumber } : {}),
        excludedFromLiveFeatures: liveRound === undefined
      },
      context: {
        phase: liveRound ? 'LIVE' : tick < (phaseRound.freezeEndTick ?? phaseRound.startTick) ? 'PRE_FREEZE' : 'POST_ROUND',
        actorTeamId, targetTeamId, actorSide: actorTeamId ? phaseRound.sideByTeamId[actorTeamId] ?? null : null, targetSide: targetTeamId ? phaseRound.sideByTeamId[targetTeamId] ?? null : null,
        aliveByTeamId, secondsFromFreezeEnd: phaseRound.freezeEndTick !== null && tickRate !== null ? (tick - phaseRound.freezeEndTick) / tickRate : null,
        bombState, actorEquipmentValue: actorTick?.equipmentValue ?? null, actorMoney: actorTick?.cash ?? null
      },
      source: { eventName, rowIndex: parserRowIndex, ...(event.wireConnection
        ? { channel: 'SOURCE2_GAME_EVENT', channelRowIndex: event.wireConnection.rowIndex } : {}) },
      ...(event.fieldRecovery ? { fieldRecovery: event.fieldRecovery } : {}),
      ...(localActor !== null || localTarget !== null ? { localParticipants: {
        source: 'NATIVE_DEMO_EVENT' as const, ...(localActor !== null ? { actorId: localActor } : {}),
        ...(localTarget !== null ? { targetId: localTarget } : {}),
      } } : {}),
      ...(verifiedHealth ? { recovery: { version: 'player-state-recovery@1', method: 'ADJACENT_HEALTH_TICKS',
        beforeTick: tick - 1, before: hpProof.before, after: hpProof.after } } : {}),
    });
    if (eventName === 'player_death' && !liveRound && tick >= (phaseRound.freezeEndTick ?? phaseRound.startTick)) adjustScoreboard(event, -1);
  }
  if (input.stateReconstruction) {
    const scanned = projectScannedEvents(input.stateReconstruction, rounds, playerToTeam, input.reconstructedLifeStates, normalizedEvents);
    if (scanned.length) {
      // The primary list is already chronological. Stable sorting keeps original same-tick order.
      normalizedEvents.push(...scanned);
      normalizedEvents.sort((left, right) => left.tick - right.tick);
    }
  }
  const knownBlinds = new Set(normalizedEvents.filter(event => event.kind === 'PLAYER_BLIND'
    && event.attrs.blindDuration != null).map(event => `${event.tick}:${event.targetId}`));
  for (const [index, proof] of (input.observedPlayerStates?.flash ?? []).entries()) {
    const location = `${proof.tick}:${proof.playerId}`;
    const teamId = playerToTeam.get(proof.playerId);
    const round = rounds.find(row => row.isValid && row.freezeEndTick !== null && proof.tick > row.freezeEndTick && proof.tick <= row.endTick);
    if (!round || !teamId || knownBlinds.has(location)) continue;
    knownBlinds.add(location);
    normalizedEvents.push({
      id: eventId(round.ordinal, 'entity_flash_state', index), kind: 'PLAYER_FLASH_STATE', roundId: round.id,
      tick: proof.tick, actorId: null, targetId: proof.playerId, assisterId: null,
      attrs: { blindDuration: proof.after },
      context: { phase: 'LIVE', actorTeamId: null, targetTeamId: teamId, actorSide: null,
        targetSide: round.sideByTeamId[teamId] ?? null, aliveByTeamId: null,
        secondsFromFreezeEnd: tickRate !== null && round.freezeEndTick !== null ? (proof.tick - round.freezeEndTick) / tickRate : null,
        bombState: null, actorEquipmentValue: null, actorMoney: null },
      source: { eventName: 'parseTicks:flash_duration', rowIndex: index },
      recovery: { version: 'player-state-recovery@1', method: 'ADJACENT_FLASH_TICKS',
        beforeTick: proof.tick - 1, before: proof.before, after: proof.after },
    });
  }
  const lifecycleEvents = new Set<string>();
  for (const event of normalizedEvents) {
    if (event.kind === 'PLAYER_SPAWN' || event.kind === 'PLAYER_DEATH' || event.kind === 'PLAYER_DEATH_NONLIVE') {
      lifecycleEvents.add(`${event.kind === 'PLAYER_SPAWN'}:${event.tick}:${event.targetId ?? ''}`);
    }
  }
  for (const [index, proof] of (input.reconstructedLifeStates ?? []).entries()) {
    const teamId = playerToTeam.get(proof.playerId);
    const round = rounds.find(row => row.isValid && row.freezeEndTick !== null && proof.tick >= row.startTick && proof.tick <= row.endTick);
    if (!teamId || !round || [proof.tick - 1, proof.tick, proof.tick + 1].some(tick =>
      lifecycleEvents.has(`${proof.alive}:${tick}:${proof.playerId}`) || lifecycleEvents.has(`${proof.alive}:${tick}:`))) continue;
    lifecycleEvents.add(`${proof.alive}:${proof.tick}:${proof.playerId}`);
    normalizedEvents.push({
      id: eventId(round.ordinal, 'entity_life_state', index),
      kind: 'PLAYER_LIFE_STATE', roundId: round.id, tick: proof.tick, actorId: null, targetId: proof.playerId, assisterId: null,
      attrs: { alive: proof.alive, observedSideNumber: proof.observedSideNumber, excludedFromLiveFeatures: true },
      source: { eventName: 'parseTicks:is_alive', rowIndex: index },
      lifeStateRecovery: proof,
    });
  }
  const recordedActions = input.recordedActions ?? [];
  const nativePurchases = new Set(recordedActions.filter(action => action.eventName === 'item_purchase')
    .map(action => `${action.playerId}:${action.tick}:${purchaseItemKey(action.item ?? '')}`));
  const purchaseIndexBase = 1 + recordedActions.reduce((max, action) => Math.max(max, action.rowIndex), input.events.length);
  const purchases = (input.primaryEvidence?.purchases ?? []).flatMap(purchase =>
    (purchase.status === 'CONFIRMED' || purchase.status === 'REFUND_CONFIRMED') && purchase.playerId !== null && purchase.item !== null
      && !nativePurchases.has(`${purchase.playerId}:${purchase.tick}:${purchaseItemKey(purchase.item)}`) ? [{
        eventName: purchase.status === 'REFUND_CONFIRMED' ? 'item_refund' as const : 'item_purchase' as const,
        rowIndex: purchaseIndexBase + purchase.rowIndex,
        tick: purchase.tick, playerId: purchase.playerId, item: purchase.item, definitionId: null, purchase,
      }] : []);
  const allActions: (Omit<RecordedPlayerAction, 'eventName'> & {
    eventName: RecordedPlayerAction['eventName'] | 'item_refund';
    purchase?: NonNullable<PrimaryDemoEvidence['purchases']>[number];
  })[] =
    [...recordedActions, ...purchases];
  for (const action of allActions) {
    const round = descendingRounds.find(row => row.startTick <= action.tick);
    const actorTeamId = action.playerId ? playerToTeam.get(action.playerId) ?? null : null;
    if (!round || round.freezeEndTick === null) continue;
    const phase = action.tick < round.freezeEndTick ? 'PRE_FREEZE' : action.tick <= round.endTick ? 'LIVE' : 'POST_ROUND';
    if (phase === 'PRE_FREEZE' && action.eventName === 'weapon_fire') continue;
    normalizedEvents.push({
      id: eventId(round.ordinal, action.eventName, action.rowIndex), kind: action.eventName.toUpperCase(),
      roundId: round.id, tick: action.tick, actorId: actorTeamId ? action.playerId : null, targetId: null, assisterId: null,
      attrs: action.eventName === 'weapon_fire' ? { weapon: action.item } : {
        item: action.item, itemDefinitionId: action.definitionId,
        ...(action.purchase ? { cost: action.purchase.cost, inventorySlot: action.purchase.inventorySlot,
          wasSold: action.purchase.wasSold, itemHandle: action.purchase.itemHandle,
          ...(action.purchase.inferredFrom ? { purchaseInference: action.purchase.inferredFrom } : {}) } : {}),
      },
      context: { phase, actorTeamId, targetTeamId: null,
        actorSide: actorTeamId ? round.sideByTeamId[actorTeamId] ?? null : null, targetSide: null,
        aliveByTeamId: null, secondsFromFreezeEnd: tickRate !== null ? (action.tick - round.freezeEndTick) / tickRate : null,
        bombState: null, actorEquipmentValue: null, actorMoney: null },
      source: { eventName: action.eventName, rowIndex: action.rowIndex, ...(action.purchase
        ? { channel: 'DEMOPARSER2_DERIVED', channelRowIndex: action.purchase.rowIndex } : {}) },
    });
  }
  for (const round of rounds) {
    if (round.freezeEndTick === null) continue;
    const freezeTick = round.freezeEndTick;
    (ticksByTime.get(freezeTick) ?? []).forEach((tickInput) => {
      const playerId = tickInput.playerId;
      if (!playerId || !playerToTeam.has(playerId)) return;
      normalizedEvents.push({
        id: eventId(round.ordinal, 'economy_snapshot', tickInput.sourceRowIndex), kind: 'ECONOMY_SNAPSHOT', roundId: round.id, tick: freezeTick,
        actorId: playerId, targetId: null, assisterId: null,
        attrs: { equipmentValue: tickInput.equipmentValue, armor: tickInput.armorValue, hasHelmet: tickInput.hasHelmet, hasDefuser: tickInput.hasDefuser, money: tickInput.cash, inventory: tickInput.inventory,
          ...(tickInput.equipmentValueSource ? { equipmentValueSource: tickInput.equipmentValueSource } : {}),
          ...(tickInput.cashSource ? { moneySource: tickInput.cashSource } : {}) },
        context: { phase: 'LIVE', actorTeamId: playerToTeam.get(playerId) ?? null, targetTeamId: null, actorSide: round.sideByTeamId[playerToTeam.get(playerId) ?? ''] ?? null, targetSide: null, aliveByTeamId: null, secondsFromFreezeEnd: 0, bombState: 'NOT_PLANTED', actorEquipmentValue: tickInput.equipmentValue, actorMoney: tickInput.cash },
        source: { eventName: 'parseTicks:economy', rowIndex: tickInput.sourceRowIndex }
      });
    });
  }
  const serverReconciliation = input.serverCounterEvidence ? reconcileMatchEvidence({
    rounds, events: normalizedEvents, playerToTeam, displayNames: new Map(parsedPlayers
      .filter(player => player.steamId !== null).map(player => [player.id, player.displayName])),
    evidence: input.serverCounterEvidence, scan: input.stateReconstruction, deathStreamReadable: !deathsUnread,
  }) : undefined;
  const lastRound = rounds.at(-1);
  const matchEndTicks = new Set(input.events.flatMap(event => event.name === 'cs_win_panel_match' && event.tick !== null
    && lastRound?.isValid && event.tick >= lastRound.endTick ? [event.tick] : []));
  const panel = matchEndTicks.size === 1 ? [...matchEndTicks][0] : undefined;
  const rawLaterRound = input.events.some(event => event.name === 'round_freeze_end' && event.tick !== null
    && lastRound !== undefined && event.tick > lastRound.endTick) || (lastRound !== undefined
    && input.observedRounds?.some(round => round.freezeEndTick > lastRound.endTick) === true);
  const serverCompletedRounds = input.serverCounterEvidence?.rounds.filter(row => row.matchEnded).at(-1)?.ordinal ?? null;
  const capture = input.listedEventNames || input.unreadEventNames?.length || serverCompletedRounds !== null || panel !== undefined ? {
    version: 'demo-capture@1' as const, listedEventNames: input.listedEventNames ?? [], serverCompletedRounds,
    ...(panel !== undefined && lastRound && !rawLaterRound && (serverCompletedRounds === null || serverCompletedRounds === lastRound.ordinal)
      ? { matchEnd: { roundId: lastRound.id, tick: panel, source: 'WIN_PANEL' as const } }
      : rawLaterRound || matchEndTicks.size > 0 ? { matchEnd: null } : {}),
  } : undefined;
  const completion = gameplayEnd({ rounds, ...(capture ? { capture } : {}), ...(serverReconciliation ? { serverReconciliation } : {}) });
  if (unassignedDeaths > 0) issues.push({ code: 'UNASSIGNED_DEATH_EVENTS', message: `${unassignedDeaths} событий смерти не удалось однозначно привязать к live-раунду.` });
  if (deathsUnread) issues.push({ code: 'DEATH_EVENTS_UNREAD', message: 'Не удалось прочитать события смертей. Связанные показатели недоступны.' });
  return { rounds, tickRate, finish(smokeRoundResets, owners) {
      const finalIssues = [...issues];
      const primaryEvidence = owners?.length ? { version: 'primary-demo-evidence@1' as const, ...input.primaryEvidence,
        replayProjectileOwners: owners } : input.primaryEvidence;
      const recovered = recoverLinkedMatchEvents({ events: normalizedEvents, rounds, server: serverReconciliation,
        transitions: input.stateReconstruction?.transitions ?? [], tickRate, playerToTeam, gameplayEndTick: completion?.tick,
        ...(primaryEvidence ? { primaryEvidence } : {}),
        ...(input.stateReconstruction ? { scan: input.stateReconstruction } : {}),
        ...(input.serverCounterEvidence ? { killChanges: input.serverCounterEvidence.killChanges } : {}),
        ...(smokeRoundResets ? { smokeRoundResets } : {}) });
      const match: MatchData = {
        schemaVersion: '1', matchId: input.matchId, fileSha256: input.fileSha256,
        map: input.map, tickRate, teams, players, rounds, events: recovered.events.sort((a, b) => a.tick - b.tick || a.source.rowIndex - b.source.rowIndex),
        quality: 'PARTIAL', qualityIssues: finalIssues, unifiedRecovery: { version: 'unified-recovery@1', propagation: recovered.summary },
        ...(primaryEvidence ? { primaryEvidence } : {}),
        ...(input.stateReconstruction ? { stateReconstruction: input.stateReconstruction } : {}),
        ...(recovered.server ?? serverReconciliation ? { serverReconciliation: recovered.server ?? serverReconciliation } : {}),
        ...(capture ? { capture } : {}),
        provenance: { parser: input.provenance.parser, parserVersion: input.provenance.parserVersion, normalizedAt: input.normalizedAt ?? new Date().toISOString(),
          ...(input.unreadEventNames?.length ? { unreadEventNames: input.unreadEventNames } : {}) }
      };
      const validation = validateMatch(match);
      const expected = match.capture?.serverCompletedRounds;
      let independentlyVerifiedDeaths = false;
      const missingRounds = expected != null && (rounds.length !== expected || rounds.some((round, index) => round.ordinal !== index + 1));
      if (missingRounds) finalIssues.push({ code: 'SERVER_ROUND_COUNT_MISMATCH', message: `Server completed ${expected} rounds, reconstructed ${rounds.length}.` });
      if (match.capture) {
        const audit = reviewMatchCoverage(match);
        independentlyVerifiedDeaths = audit.rounds.length > 0 && audit.rounds.every(round =>
          round.families.some(family => family.family === 'KILLS_DEATHS_ASSISTS' && family.status === 'COVERED'));
        if (audit.roundsWithGaps > 0) finalIssues.push({ code: 'DEMO_CAPTURE_GAPS', message: `${audit.roundsWithGaps} rounds have unresolved demo evidence.` });
        const uncertain = new Set((input.unreadEventNames ?? []).flatMap(name =>
          matchEventKinds[name] ?? (name === 'weapon_fire' ? ['WEAPON_FIRE'] : [])));
        const byRound = new Map(audit.rounds.map(round => [round.roundId, round.families]));
        const chronology = new Map(audit.chronologyChecks.map(round => [round.roundId, round.players]));
        match.rounds = rounds.map(round => {
          const unresolved = new Set(uncertain);
          const families = byRound.get(round.id);
          const combat = families?.find(family => family.family === 'KILLS_DEATHS_ASSISTS');
          const damage = families?.find(family => family.family === 'DAMAGE_HP_ARMOR');
          const deaths = chronology.get(round.id);
          // Server totals can certify a closed death history even when native rows failed to decode.
          if (combat?.status === 'COVERED' && deaths?.length
            && deaths.every(row => Object.values(row.residuals).every(value => value === 0))) unresolved.delete('PLAYER_DEATH');
          if (combat?.reasons.some(reason => reason === 'SERVER_COUNTER_DEFICIT' || reason === 'EVENT_COUNTER_EXCEEDS_SERVER')) unresolved.add('PLAYER_DEATH');
          if (damage?.reasons.some(reason => reason === 'SERVER_DAMAGE_DEFICIT' || reason === 'SERVER_DAMAGE_EXCESS')) unresolved.add('PLAYER_HURT');
          return unresolved.size ? { ...round, unresolvedEventKinds: [...unresolved].sort() } : round;
        });
      }
      return { ...match, quality: (deathsUnread && !independentlyVerifiedDeaths) || (missingRounds && validation.quality === 'VALID') ? 'PARTIAL' : validation.quality,
        qualityIssues: [...finalIssues, ...validation.issues] };
  } };
}
