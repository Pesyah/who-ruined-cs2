import { alignDamageScopes, enemyDamageFrameKey, gameplayEnd, grenadeLifecycleKinds, hasExternalDamageSource, isExternalDamageWeapon, nominalGrenadeTicks, observedHurtHealthLoss,
  readEnemyDamageScope, type MatchData, type MatchEvent } from '@who-ruined/contracts';
import { eventsWithUnpairedGrenadeBoundaries } from './grenade-lifetimes.js';
import { countPublishedChronology } from './match-evidence-reconciler.js';

type Status = 'COVERED' | 'GAP' | 'UNVERIFIED' | 'NOT_APPLICABLE';
interface FamilyCoverage {
  family: string;
  status: Status;
  reasons: string[];
}

function restored(event: MatchEvent): boolean {
  return Boolean(event.fieldRecovery?.fields.length || event.reconstruction || event.grenadeLifetimeEstimate || event.smokeOriginFromEventId || event.attrs.purchaseInference
    || event.lifeStateRecovery || event.linkedRecovery || event.assistRecovery || event.recoveryAccepted || event.kind.startsWith('RECOVERED_'));
}

function assess(family: string, gaps: string[], unverified?: string): FamilyCoverage {
  if (gaps.length > 0) return { family, status: 'GAP', reasons: [...new Set(gaps)] };
  return unverified ? { family, status: 'UNVERIFIED', reasons: [unverified] } : { family, status: 'COVERED', reasons: [] };
}

export function classifyGrenadeWindows(match: MatchData) {
  const unpairedGrenades = new Map<string, string[]>();
  const terminalGrenades = new Map<string, string[]>();
  const clippedGrenades = new Set<string>();
  const incompleteEffects = match.capture ? eventsWithUnpairedGrenadeBoundaries(match.events) : [];
  const completion = gameplayEnd(match);
  const finalRound = match.rounds.at(-1);
  const lastRecordedTick = match.events.reduce((latest, event) => !event.linkedRecovery && !event.grenadeLifetimeEstimate
    ? Math.max(latest, event.tick) : latest, 0);
  for (const event of incompleteEffects) {
    const nominal = nominalGrenadeTicks(event, match.tickRate, match.primaryEvidence?.sourceVersion, match.events);
    if (event.roundId === completion?.roundId && nominal && event.tick + nominal > completion.tick) {
      const ids = terminalGrenades.get(event.roundId) ?? [];
      ids.push(event.id);
      terminalGrenades.set(event.roundId, ids);
      continue;
    }
    if (!completion && event.roundId === finalRound?.id && nominal && event.tick + nominal > lastRecordedTick) {
      clippedGrenades.add(event.roundId);
      continue;
    }
    const ids = unpairedGrenades.get(event.roundId) ?? [];
    ids.push(event.id);
    unpairedGrenades.set(event.roundId, ids);
  }
  return { unpairedGrenades, terminalGrenades, clippedGrenades };
}

/** Reassess saved evidence without inferring good coverage from the absence of an event. */
export function reviewMatchCoverage(match: MatchData, participation: readonly {
  roundId: string; boundaryComplete: boolean; players: readonly {
    playerId: string; classification: string; startObserved?: boolean; startAlive?: boolean | null; leftBeforeDeath?: true | undefined;
  }[];
}[] = []) {
  const grouped = new Map<string, MatchEvent[]>();
  const unread = new Set(match.provenance.unreadEventNames);
  const server = new Map(match.serverReconciliation?.rounds.map(row => [row.roundId, row]));
  const roster = new Set(match.players.map(player => player.id));
  const teams = new Map(match.players.map(player => [player.id, player.teamId]));
  const attended = new Map(participation.filter(row => row.boundaryComplete).map(row => [row.roundId, row.players]));
  const damageFrames = new Map(match.primaryEvidence?.enemyDamageFrames?.map(row =>
    [enemyDamageFrameKey(row.playerId, row.tick), row]));
  const { aligned: damageScopes, carries: possibleDamageCarries } = alignDamageScopes(match.rounds,
    match.serverReconciliation?.rounds ?? [], match.events, damageFrames, match.primaryEvidence?.damageCounterSamples, teams);
  const checkedDamage = new Map<string, ReturnType<typeof readEnemyDamageScope>>();
  const checkedChronology = new Map<string, Array<{ playerId: string; side: 2 | 3;
    residuals: Record<'kills' | 'deaths' | 'assists' | 'headshotKills', number | null> }>>();
  const { unpairedGrenades, terminalGrenades, clippedGrenades } = classifyGrenadeWindows(match);
  const weapon = (event: MatchEvent) => typeof event.attrs.weapon === 'string' || typeof event.attrs.item === 'string'
    || (typeof event.attrs.weaponDefinitionId === 'number' && event.attrs.weaponDefinitionId > 0)
    || (typeof event.attrs.itemDefinitionId === 'number' && event.attrs.itemDefinitionId > 0);
  const applies = (prefix: string) => match.map?.toLowerCase().startsWith(prefix);
  let contradictions = 0;
  let unexplainedCounterGaps = 0;
  let recoveredFacts = 0;
  let estimatedDamageSources = 0;
  let confirmedExternalDamage = 0;
  let estimatedCircumstances = 0;
  let confirmedLocalRoles = 0;
  const methods: Record<string, number> = {};
  for (const event of match.events) {
    const bucket = grouped.get(event.roundId) ?? [];
    bucket.push(event);
    grouped.set(event.roundId, bucket);
    contradictions += event.fieldRecovery?.conflicts.length ?? 0;
    const linked = event.linkedRecovery;
    recoveredFacts += Number(restored(event));
    estimatedDamageSources += Number(event.damageSourceEstimate !== undefined);
    confirmedExternalDamage += Number(event.kind === 'PLAYER_HURT' && event.targetId !== null && isExternalDamageWeapon(event.attrs.weapon));
    estimatedCircumstances += Number(event.circumstanceEstimate !== undefined);
    confirmedLocalRoles += Number(event.localParticipants?.actorId !== undefined) + Number(event.localParticipants?.targetId !== undefined);
    const channel = linked?.method ?? event.circumstanceEstimate?.method ?? event.damageSourceEstimate?.cause
      ?? event.reconstruction ?? (event.grenadeLifetimeEstimate ? 'GRENADE_BOUNDARY' : undefined);
    for (const method of new Set([channel, event.assistRecovery?.method, ...event.fieldRecovery?.fields.map(field => field.method) ?? []])) {
      if (method) methods[method] = (methods[method] ?? 0) + 1;
    }
  }
  const rounds = match.rounds.map(round => {
    const rows = grouped.get(round.id) ?? [];
    const live = rows.filter(event => event.context?.phase === 'LIVE');
    const kinds = (...selected: string[]) => live.filter(event => selected.includes(event.kind));
    const clockGaps = round.issues.filter(issue => issue !== 'TICK_ROSTER_NOT_5');
    if (round.freezeEndTick === null) clockGaps.push('LIVE_START_UNKNOWN');
    if (!round.winnerTeamId) clockGaps.push('WINNER_UNKNOWN');
    const counterScope = server.get(round.id);
    const participants = counterScope?.players ?? [];
    const boundScope = round.isValid && counterScope !== undefined && counterScope.beforeTick === (round.freezeEndTick ?? 0) - 1
      && counterScope.throughTick === round.endTick;
    const independentDeathSource = !unread.has('player_death') || live.some(event => event.kind === 'PLAYER_DEATH_CONFIRMED_STATE'
      || (event.kind === 'PLAYER_DEATH' && event.targetId !== null));
    // Historical summaries can have null cached counts even when the original
    // timeline and counter boundaries are both complete for this player.
    const comparable = participants.filter(player => player.events !== null || (
      boundScope && independentDeathSource && round.sideByTeamId[teams.get(player.playerId) ?? ''] === (player.side === 2 ? 'T' : 'CT')
    ));
    const comparableIds = new Set(comparable.map(player => player.playerId));
    const window = boundScope ? counterScope : undefined;
    const chronology = countPublishedChronology(rows, comparableIds, window);
    const includingPostRound = rows.some(event => event.kind === 'PLAYER_DEATH_NONLIVE')
      ? countPublishedChronology(rows, comparableIds, window, true) : chronology;
    let counterFields = 0;
    const combatGaps: string[] = [];
    const counters = ['kills', 'deaths', 'assists', 'headshotKills'] as const;
    if (comparable.length) {
      checkedChronology.set(round.id, comparable.map(player => {
        const residuals = { kills: null, deaths: null, assists: null, headshotKills: null } as
          Record<typeof counters[number], number | null>;
        for (const field of counters) {
          const observed = chronology.get(player.playerId)?.[field];
          const official = player.official[field];
          if (observed == null || official === null) continue;
          counterFields++;
          // A native death during the delay before reset can be inside the
          // snapshot window even when the server does not credit it.
          const maximum = includingPostRound.get(player.playerId)?.[field] ?? observed;
          const delta = official - Math.max(observed, Math.min(official, maximum));
          residuals[field] = delta;
          if (delta > 0) { unexplainedCounterGaps++; combatGaps.push('SERVER_COUNTER_DEFICIT'); }
          if (delta < 0) { contradictions++; combatGaps.push('EVENT_COUNTER_EXCEEDS_SERVER'); }
        }
        return { playerId: player.playerId, side: player.side, residuals };
      }));
    }
    if (kinds('PLAYER_DEATH').some(event => !(event.targetId ?? event.localParticipants?.targetId))) combatGaps.push('DEATH_PARTICIPANT_UNKNOWN');
    const damageGaps: string[] = [];
    const damage = kinds('PLAYER_HURT');
    if (damage.some(event => typeof event.attrs.healthAfter !== 'number'
      || (typeof event.attrs.rawHealthDamage !== 'number' && observedHurtHealthLoss(event) === null))) {
      damageGaps.push('DAMAGE_OR_HP_UNKNOWN');
    }
    if (damage.some(event => !(event.targetId ?? event.localParticipants?.targetId))) damageGaps.push('DAMAGE_TARGET_UNKNOWN');
    if (damage.some(event => !(event.actorId ?? event.localParticipants?.actorId) && !hasExternalDamageSource(event))) {
      damageGaps.push('DAMAGE_ACTOR_OR_SOURCE_UNKNOWN');
    }
    const damageScope = damageScopes.get(round.id);
    if (round.isValid && damageScope && damageScope.beforeTick === (round.freezeEndTick ?? 0) - 1
      && damageScope.throughTick === round.endTick && damageFrames.size) {
      const observed = readEnemyDamageScope(damageScope, rows, damageFrames);
      checkedDamage.set(round.id, observed);
      if ([...observed.residuals.values()].some(delta => delta < 0)) { damageGaps.push('SERVER_DAMAGE_EXCESS'); contradictions++; }
      for (const side of [2, 3]) {
        const deficit = damageScope.players.filter(player => player.side === side && !observed.unmeasured.has(player.playerId))
          .reduce((sum, player) => sum + Math.max(0, observed.residuals.get(player.playerId) ?? 0), 0);
        const possible = observed.unknown.filter(hit => hit.targetSide !== side).reduce((sum, hit) => sum + hit.amount, 0);
        if (deficit > possible) { damageGaps.push('SERVER_DAMAGE_DEFICIT'); unexplainedCounterGaps++; }
      }
    }
    const grenadeGaps: string[] = [];
    for (const [startKind] of grenadeLifecycleKinds) {
      if (kinds(startKind).some(event => !(event.actorId ?? event.localParticipants?.actorId)
        || ['x','y','z'].some(axis => typeof event.attrs[axis] !== 'number'))) grenadeGaps.push('GRENADE_ORIGIN_OR_OWNER_UNKNOWN');
    }
    if (unpairedGrenades.has(round.id)) grenadeGaps.push('GRENADE_BOUNDARY_UNRESOLVED');
    const flashGaps: string[] = [];
    if (kinds('PLAYER_BLIND').some(event => !(event.actorId ?? event.localParticipants?.actorId)
      || !(event.targetId ?? event.localParticipants?.targetId) || typeof event.attrs.blindDuration !== 'number')) {
      flashGaps.push('FLASH_ATTRIBUTION_OR_DURATION_UNKNOWN');
    }
    const missingWeaponBindings = kinds('WEAPON_FIRE','WEAPON_RELOAD','ITEM_EQUIP').filter(event =>
      !(event.actorId ?? event.localParticipants?.actorId) || !weapon(event));
    const weaponGaps = missingWeaponBindings.length ? ['WEAPON_OR_OWNER_UNKNOWN'] : [];
    const economyGaps: string[] = [];
    const unboundEconomyIds = kinds('ITEM_PURCHASE', 'ITEM_PICKUP', 'ITEM_DROP', 'ITEM_REFUND')
      .filter(event => !event.actorId || !weapon(event)).map(event => event.id);
    if (unboundEconomyIds.length) economyGaps.push('ECONOMY_ACTION_UNBOUND');
    const inactive = new Set((attended.get(round.id) ?? []).filter(player =>
      player.classification === 'ABSENT_FULL_ROUND_VERIFIED' || player.leftBeforeDeath).map(player => player.playerId));
    const expectedStarters = new Set((round.liveStartPlayerIds ?? []).filter(id => !inactive.has(id)));
    for (const player of attended.get(round.id) ?? []) {
      if (player.startObserved && player.startAlive === true && !inactive.has(player.playerId)) expectedStarters.add(player.playerId);
    }
    const starts = new Set(rows.filter(event => event.kind === 'ECONOMY_SNAPSHOT' && event.tick === round.freezeEndTick
      && event.actorId && roster.has(event.actorId)
      && typeof event.attrs.equipmentValue === 'number').map(event => event.actorId));
    const missingEquipment = [...expectedStarters].filter(player => !starts.has(player));
    if (missingEquipment.length) {
      economyGaps.push('FREEZE_EQUIPMENT_INCOMPLETE');
    }
    const objective = (prefix: string, family: string) => {
      if (applies(prefix) === false && (applies('de_') || applies('cs_'))) return { family, status: 'NOT_APPLICABLE', reasons: [] } as const;
      const gaps: string[] = [];
      if (prefix === 'de_') {
        const plant = live.find(event => event.kind === 'BOMB_PLANTED');
        if (plant && (!(plant.actorId ?? plant.localParticipants?.actorId) || plant.attrs.site == null)) gaps.push('PLANT_OWNER_OR_SITE_UNKNOWN');
        else if (plant?.localParticipants?.actorId && plant.attrs.objectId == null
          && plant.linkedRecovery?.method !== 'PLANTED_BOMB_ENTITY') gaps.push('PLANT_OBJECT_UNCONFIRMED');
      }
      return assess(family, gaps, 'OBJECT_STATE_NOT_EXHAUSTIVE');
    };
    const families = [
      assess('ROUND_PHASES_SIDES', clockGaps, round.isValid ? undefined : 'ROUND_UNVERIFIED'),
      assess('KILLS_DEATHS_ASSISTS', combatGaps, expectedStarters.size > 0 && counterFields === expectedStarters.size * 4 ? undefined : 'SERVER_COUNTER_SCOPE_INCOMPLETE'),
      assess('DAMAGE_HP_ARMOR', damageGaps, 'HP_ARMOR_TIMELINE_SAMPLED'),
      assess('SHOTS_RELOAD_AND_AMMO', weaponGaps, 'WEAPON_STATE_NOT_EXHAUSTIVE'),
      assess('UTILITY_LIFETIME_AND_TRAJECTORY', grenadeGaps, clippedGrenades.has(round.id)
        ? 'GRENADE_EXPIRY_OUTSIDE_OBSERVED_WINDOW' : terminalGrenades.has(round.id) ? undefined : 'PROJECTILE_STATE_NOT_EXHAUSTIVE'),
      assess('FLASH_TARGET_AND_DURATION', flashGaps, 'FLASH_STATE_NOT_EXHAUSTIVE'),
      objective('de_', 'BOMB'),
      objective('cs_', 'HOSTAGES'),
      assess('ECONOMY_AND_INVENTORY', economyGaps, 'ITEM_OWNERSHIP_NOT_EXHAUSTIVE'),
      assess('PARTICIPATION_AND_LIFE', roster.size > 0 && Object.keys(round.sideByTeamId).length === 2 ? [] : ['ROSTER_OR_SIDE_INCOMPLETE'],
        'CONNECTIVITY_AND_PAWN_STATE_NOT_EXHAUSTIVE'),
    ];
    const evidence = (member: MatchEvent[], reasons: string[], counterContradictions: number) => ({
      recorded: member.filter(event => !restored(event)).length,
      recovered: member.filter(restored).length,
      unresolved: reasons.filter(reason => reason !== 'EVENT_COUNTER_EXCEEDS_SERVER' && reason !== 'SERVER_DAMAGE_EXCESS').length,
      contradictions: counterContradictions + member.reduce((n, event) => n + (event.fieldRecovery?.conflicts.length ?? 0), 0),
    });
    const groups = [
      rows.filter(event => event.kind === 'PLAYER_TEAM'),
      kinds('PLAYER_DEATH', 'PLAYER_DEATH_CONFIRMED_STATE'),
      damage,
      kinds('WEAPON_FIRE', 'WEAPON_RELOAD', 'ITEM_EQUIP', 'RECOVERED_WEAPON_DISCHARGE'),
      live.filter(event => /^(?:INFERNO_|SMOKE_|DECOY_|HE_DETONATE|FLASH_DETONATE)/u.test(event.kind)),
      kinds('PLAYER_BLIND', 'PLAYER_FLASH_STATE'),
      live.filter(event => event.kind.startsWith('BOMB_')),
      live.filter(event => event.kind.startsWith('HOSTAGE')),
      rows.filter(event => /^(?:ECONOMY_|ITEM_)/u.test(event.kind)),
      rows.filter(event => /^(?:PLAYER_(?:SPAWN|LIFE_STATE|TEAM|CONNECT|DISCONNECT)|BOT_TAKEOVER)/u.test(event.kind)),
    ];
    return { roundId: round.id, ordinal: round.ordinal, missingEquipment,
      unpairedGrenadeIds: unpairedGrenades.get(round.id) ?? [],
      terminalGrenadeIds: terminalGrenades.get(round.id) ?? [],
      unboundWeaponIds: missingWeaponBindings.map(event => event.id),
      unboundEconomyIds,
      families: families.map((family, index) => ({
      ...family, evidence: evidence(groups[index] ?? [], family.status === 'GAP' ? family.reasons : [],
        family.reasons.filter(reason => reason === 'EVENT_COUNTER_EXCEEDS_SERVER' || reason === 'SERVER_DAMAGE_EXCESS').length),
    })) };
  });
  const expected = match.capture?.serverCompletedRounds ?? null;
  const observedOrdinals = new Set(rounds.map(round => round.ordinal));
  const missingOrdinals = expected === null ? [] : Array.from({ length: expected }, (_, i) => i + 1)
    .filter(ordinal => !observedOrdinals.has(ordinal));
  const fullRounds = rounds.filter(round => round.families.every(row => row.status === 'COVERED' || row.status === 'NOT_APPLICABLE')).length;
  const roundsWithGaps = rounds.filter(round => round.families.some(row => row.status === 'GAP')).length;
  const damageChecks = [...checkedDamage].map(([roundId, checked]) => {
    const players = damageScopes.get(roundId)!.players;
    return { roundId, unclosedHits: checked.unread, unassignedHp: checked.unknown.reduce((sum, row) => sum + row.amount, 0),
      players: players.map(player => ({ playerId: player.playerId, observed: checked.totals.get(player.playerId)!,
        residual: !checked.unmeasured.has(player.playerId) ? checked.residuals.get(player.playerId) ?? null : null })),
      teams: [2, 3].map(side => {
        const members = players.filter(player => player.side === side);
        const values = members.map(player => checked.residuals.get(player.playerId));
        return { side, residual: members.length === 5 && members.every(player => !checked.unmeasured.has(player.playerId))
          && values.every(value => value !== undefined)
          ? values.reduce<number>((sum, value) => sum + value!, 0) : null };
      }) };
  });
  const matchDamageChecks = (match.serverReconciliation?.totals ?? []).flatMap(total => {
    if (total.scope !== 'COMPLETE_MATCH' || total.official.damage === null) return [];
    const parts = total.consecutiveRoundIds.map(id => checkedDamage.get(id));
    if (parts.some(part => !part || part.unmeasured.has(total.playerId) || !part.residuals.has(total.playerId))) return [];
    const observed = parts.reduce((sum, part) => sum + part!.totals.get(total.playerId)!, 0);
    return [{ playerId: total.playerId, observed, official: total.official.damage, residual: total.official.damage - observed }];
  });
  const completeTeams = match.teams.flatMap(team => {
    const rows = team.playerIds.map(id => matchDamageChecks.find(row => row.playerId === id));
    if (team.playerIds.length !== 5 || rows.some(row => !row)) return [];
    const observed = rows.reduce((sum, row) => sum + row!.observed, 0);
    const official = rows.reduce((sum, row) => sum + row!.official, 0);
    return [{ teamId: team.id, observed, official, residual: official - observed }];
  });
  const completeMatchDamageCheck = match.teams.length === 2 && completeTeams.length === match.teams.length
    ? completeTeams.reduce((sum, team) => ({ observed: sum.observed + team.observed, official: sum.official + team.official,
      residual: sum.residual + team.residual }), { observed: 0, official: 0, residual: 0 })
    : null;
  const chronologyChecks = [...checkedChronology].map(([roundId, players]) => ({ roundId, players }));
  return { matchId: match.matchId, expected, missingOrdinals, rounds, fullRounds, roundsWithGaps, contradictions,
    unreadEventNames: [...unread],
    unexplainedCounterGaps, recoveredFacts, estimatedDamageSources, estimatedCircumstances,
    confirmedExternalDamage, confirmedLocalRoles, methods, damageChecks, matchDamageChecks, completeTeamDamageChecks: completeTeams,
    completeMatchDamageCheck,
    chronologyChecks, possibleDamageCarries, propagation: match.unifiedRecovery?.propagation };
}
