import { alignDamageScopes, assistEvidence, bombWaveBindings, c4SourceEvidence, capturedEquipMatchesItem, defuseActivityBindings, enemyDamageFrameKey, fallBeforeRoundReset, fatalHitDeathAnchor,
  hasExternalDamageSource, hasNearbyBurningPatch, infernoSmokeBindings, isExternalDamageWeapon, isPlayerDamageWeapon, plantedBombEvidence, readEnemyDamageScope,
  recordedDeathHit, replayProjectileMatches, sampledArmorLoss, solveEnemyDamageScope,
  type MatchData, type MatchEvent, type ServerCounterEvidence, type ServerReconciliation, type SmokeRoundReset,
  type StateReconstruction, type StateTransition } from '@who-ruined/contracts';
import { bindStationarySmokeOrigins, estimateGrenadeBoundaries, estimateSmokeRoundResets, inferGrenadeEndings, recoverSmokeRoundResets } from './grenade-lifetimes.js';
import { countPublishedChronology, reconsiderRoundDeaths, updateRoundAssignments, type RoundDeathResolution } from './match-evidence-reconciler.js';
import { propagateRecovery, type RecoveryClaim, type RecoveryFact } from './recovery-worklist.js';
import { indexProjectileEncounters, plausibleProjectileCandidates, selectProjectileCandidate } from './projectile-encounters.js';
import { wireObjectHistory } from './object-history.js';

type Summary = NonNullable<NonNullable<MatchData['unifiedRecovery']>['propagation']>;
type Fact = RecoveryFact<MatchEvent, string>;
type Claim = RecoveryClaim<string, MatchEvent, string, string>;
type Rule = (read: (key: string) => Fact | undefined) => Iterable<Claim>;
type MatchFact = MatchEvent | RoundDeathResolution;
type GraphFact = RecoveryFact<MatchFact, string>;
type GraphRule = (read: (key: string) => GraphFact | undefined) => Iterable<RecoveryClaim<string, MatchFact, string, string>>;
const rootsOnly = (value: MatchEvent, ...roots: string[]): Fact => ({ value, roots, dependencies: [] });
const dead = (event: MatchEvent) => event.attrs.healthAfter === 0;
const slot = (event: MatchEvent) => `${event.roundId}:${event.targetId ?? ''}:${event.tick}`;

function indexBy<Value>(items: readonly Value[], key: (value: Value) => string): Map<string, Value[]> {
  const index = new Map<string, Value[]>();
  for (const item of items) {
    const id = key(item);
    const bucket = index.get(id) ?? [];
    bucket.push(item);
    index.set(id, bucket);
  }
  return index;
}

function exactHealthLoss(row: StateTransition): boolean {
  return row.field === 'HEALTH' && row.certainty === 'EXACT_TICK'
    && typeof row.before === 'number' && row.before > 0 && row.after === 0;
}

function acceptRecovery(event: MatchEvent, round: MatchData['rounds'][number] | undefined,
  playerTeams: ReadonlyMap<string, string>, fatalHit?: MatchEvent): MatchEvent {
  const estimate = event.circumstanceEstimate;
  const accepted = estimate || event.damageSourceEstimate || event.reconstruction === 'SERVER_ESTIMATED_ATTACKER'
    || event.reconstruction === 'OBSERVED_HP_LOSS'
    || (event.linkedRecovery?.method === 'FATAL_HIT_ATTACKER' && event.linkedRecovery.certainty === 'ESTIMATED');
  if (!accepted) return event;
  const actor = estimate && 'actorId' in estimate ? estimate.actorId
    : estimate?.method === 'FATAL_ENCOUNTER_LINK' ? fatalHit?.actorId ?? null : event.actorId;
  const target = estimate?.method === 'FLASH_ENCOUNTER' ? estimate.targetId : event.targetId;
  const actorTeam = actor ? playerTeams.get(actor) ?? null : null;
  const targetTeam = target ? playerTeams.get(target) ?? null : null;
  const context = event.context;
  if ((actor && !actorTeam) || (target && !targetTeam)) return event;
  return { ...event, recoveryAccepted: true, actorId: actor, targetId: target,
    ...(context ? { context: { ...context, actorTeamId: actorTeam, targetTeamId: targetTeam,
      actorSide: actorTeam ? round?.sideByTeamId[actorTeam] ?? null : null,
      targetSide: targetTeam ? round?.sideByTeamId[targetTeam] ?? null : null } } : {}),
    attrs: { ...event.attrs, ...(actor && target ? { friendlyFire: actor !== target && actorTeam === targetTeam } : {}),
      ...(estimate && 'weaponDefinition' in estimate ? { weaponDefinitionId: estimate.weaponDefinition } : {}) },
  };
}

function addEnemyDamageRules(rules: Rule[], events: readonly MatchEvent[], server: ServerReconciliation | undefined,
  primary: MatchData['primaryEvidence'], rounds: ReadonlyMap<string, MatchData['rounds'][number]>, teams: ReadonlyMap<string, string>): void {
  if (!primary?.enemyDamageFrames?.length || !server) return;
  const frames = new Map(primary.enemyDamageFrames.map(row => [enemyDamageFrameKey(row.playerId, row.tick), row]));
  const hurts = indexBy(events.filter(event => event.kind === 'PLAYER_HURT'), event => event.roundId);
  const live = events.filter(event => event.context?.phase === 'LIVE');
  const anonymousDeaths = indexBy(live.filter(event => event.kind === 'PLAYER_DEATH' && event.actorId === null
    && !isExternalDamageWeapon(event.attrs.weapon)), slot);
  const local = indexBy(live.filter(event => event.kind === 'BOMB_EXPLODED' || event.kind === 'HE_DETONATE'),
    event => `${event.roundId}:${event.tick}`);
  const spatial = indexProjectileEncounters(primary.encounters?.frames ?? [], primary.ballistics ?? [],
    live.filter(event => event.kind === 'WEAPON_FIRE'));
  const { aligned } = alignDamageScopes([...rounds.values()], server.rounds, events, frames, primary.damageCounterSamples, teams);
  for (const scope of aligned.values()) {
    const observed = hurts.get(scope.roundId) ?? [];
    if (!rounds.get(scope.roundId)?.isValid || !observed.some(event => event.actorId === null
      && !hasExternalDamageSource(event))) continue;
    rules.push(function* (read) {
      const inputs: Fact[] = [];
      const candidates = observed.map(event => {
        const root = read(event.id);
        const supported = read(`impact:${slot(event)}`) ?? read(`actor:${event.id}`) ?? read(`confirmed-fall:${event.id}`)
          ?? read(`source:${event.id}`) ?? read(`encounter:${event.id}`) ?? read(`damage-window:${event.id}`);
        if (root) inputs.push(root);
        if (!supported || supported.value.id !== event.id) return event;
        const value = { ...supported.value, recoveryAccepted: true } as const;
        if (!value.actorId && !hasExternalDamageSource(value)) return event;
        inputs.push(supported);
        return value;
      });
      const result = solveEnemyDamageScope(scope, candidates, frames);
      for (const event of candidates) {
        const assignment = result.assignments.get(event.id);
        let estimate: MatchEvent['circumstanceEstimate'];
        const common = { status: 'ESTIMATED', alternative: 'OTHER_SOURCE' } as const;
        const source = result.ledger.unknown.find(row => row.event.id === event.id);
        const opposing = scope.players.filter(player => player.side !== source?.targetSide);
        if (assignment) {
          estimate = { ...common, method: 'ENEMY_DAMAGE_LEDGER', actorId: assignment.actorId, actualHp: assignment.amount };
        } else if (source && opposing.length === 5 && opposing.every(player =>
          !result.ledger.unmeasured.has(player.playerId) && result.ledger.residuals.get(player.playerId) === 0)
          && event.source.eventName === 'player_hurt'
          && event.attrs.weapon == null && (event.attrs.hitgroup === 0 || event.attrs.hitgroupName === 'generic')) {
          const effects = local.get(`${event.roundId}:${event.tick}`) ?? [];
          const landing = spatial.landing(event);
          const [blast] = effects;
          if (landing !== undefined && effects.length === 0) {
            estimate = { ...common, method: 'FALL_LANDING', landingTick: landing, enemyCountersClosed: true };
          } else if (landing === undefined && effects.length === 1 && blast?.kind === 'BOMB_EXPLODED'
            && blast.source.rowIndex < event.source.rowIndex) {
            estimate = { ...common, method: 'C4_EXPLOSION_WINDOW', explosionEventId: blast.id, enemyCountersClosed: true };
          }
        }
        if (!estimate) continue;
        const value: MatchEvent = { ...event, circumstanceEstimate: estimate };
        // The entire ledger is one independent witness. Keep the individual
        // dependencies for withdrawal without treating every recorded row as a new root.
        const witness = { ...rootsOnly(value, `enemy-damage-scope:${scope.roundId}`),
          dependencies: inputs.flatMap(input => input.dependencies) };
        yield { key: `damage-ledger:${event.id}`, value,
          from: [witness], detail: 'ENEMY_DAMAGE_LEDGER' };
      }
    });
    for (const hit of observed) {
      const casualties = anonymousDeaths.get(slot(hit)) ?? [];
      const [death] = casualties;
      if (!dead(hit) || casualties.length !== 1 || !death) continue;
      rules.push(function* (read) {
        const hitProof = read(`damage-ledger:${hit.id}`);
        const recorded = read(death.id);
        if (hitProof?.value.circumstanceEstimate?.method !== 'ENEMY_DAMAGE_LEDGER' || !recorded) return;
        const value: MatchEvent = { ...recorded.value, circumstanceEstimate: {
          status: 'ESTIMATED', method: 'FATAL_ENCOUNTER_LINK', hurtEventId: hit.id,
        } };
        yield { key: `ledger-death:${death.id}`, value, from: [hitProof, recorded], detail: 'ENCOUNTER_ESTIMATE' };
      });
    }
  }
}

function addReplayProjectileRules(rules: Rule[], live: readonly MatchEvent[], primary: MatchData['primaryEvidence'],
  rounds: ReadonlyMap<string, MatchData['rounds'][number]>, playerTeams: ReadonlyMap<string, string>): void {
  const evidence = primary?.replayProjectileOwners ?? [];
  for (const [evidenceIndex, owner] of evidence.entries()) {
    const matches = live.filter(event => replayProjectileMatches(event, owner));
    const [event] = matches;
    if (matches.length !== 1 || !event || event.actorId !== null
      || evidence.filter(row => replayProjectileMatches(event, row)).length !== 1) continue;
    const actorId = owner.observations[0].actorId;
    const team = playerTeams.get(actorId);
    const round = rounds.get(event.roundId);
    if (!team || !round?.isValid || !event.context) continue;
    rules.push(function* (read) {
      const observed = read(event.id);
      if (!observed || !observed.value.context) return;
      const value: MatchEvent = { ...observed.value, actorId,
        context: { ...observed.value.context, actorTeamId: team, actorSide: round.sideByTeamId[team] ?? null },
        linkedRecovery: { method: 'REPLAY_PROJECTILE_OWNER', evidenceIndex } };
      yield { key: `projectile-owner:${event.id}`, value,
        from: [observed, rootsOnly(value, `replay-entity:${owner.entityId}:${owner.detonationTick}`)], detail: 'REPLAY_PROJECTILE_OWNER' };
    });
  }
}

function addEncounterRules(rules: Rule[], live: readonly MatchEvent[], primary: MatchData['primaryEvidence'],
  rounds: ReadonlyMap<string, MatchData['rounds'][number]>, playerTeams: ReadonlyMap<string, string>,
  postRoundDeaths: readonly MatchEvent[]): void {
  if (!primary?.encounters?.frames.length) return;
  const spatial = indexProjectileEncounters(primary.encounters.frames, primary.ballistics ?? [],
    live.filter(event => event.kind === 'WEAPON_FIRE'));
  const incident = (e: MatchEvent) => `${e.roundId}:${e.tick}`;
  const explosions = indexBy(live.filter(event => event.kind === 'BOMB_EXPLODED'), incident);
  const he = indexBy(live.filter(event => event.kind === 'HE_DETONATE'), incident);
  const flashDetonations = indexBy(live.filter(event => event.kind === 'FLASH_DETONATE'), incident);
  const frameTicks = indexBy(primary.encounters.frames, frame => String(frame.tick));
  const deaths = indexBy(live.filter(event => event.kind === 'PLAYER_DEATH' && event.actorId === null).concat(postRoundDeaths), slot);
  const nativeFalls = indexBy(live.filter(event => event.kind === 'PLAYER_FALL_DAMAGE'), slot);
  const allHurts = live.filter(event => event.kind === 'PLAYER_HURT');
  const hurts = indexBy(allHurts, slot);
  const byTarget = indexBy(allHurts, event => `${event.roundId}:${event.targetId ?? ''}`);
  const anonymousNative = (event: MatchEvent) => event.actorId === null && event.targetId !== null
    && event.source.eventName === 'player_hurt' && event.attrs.weapon == null
    && (event.attrs.hitgroup === 0 || event.attrs.hitgroupName === 'generic');
  const fallOrBlastPatches = indexBy(allHurts.filter(hit => anonymousNative(hit)
    && spatial.healthSequence(hurts.get(slot(hit)) ?? [])), incident);
  for (const [location, hits] of hurts) {
    if (!spatial.healthSequence(hits)) continue;
    for (const hit of hits) {
      if (hit.actorId !== null || !hit.targetId || !rounds.has(hit.roundId) || hit.damageSourceEstimate
        || hit.fieldRecovery?.conflicts.some(row => row.field === 'attackerPlayerId')) continue;
      const fall = nativeFalls.get(location) ?? [];
      const nativeFall = fall[0];
      if (hits.length === 1 && fall.length === 1 && nativeFall && anonymousNative(hit) && hit.attrs.rawArmorDamage === 0
        && typeof nativeFall.attrs.rawHealthDamage === 'number' && nativeFall.attrs.rawHealthDamage > 0
        && Math.floor(nativeFall.attrs.rawHealthDamage) === hit.attrs.rawHealthDamage) {
        rules.push(function* (read) {
          const observed = read(hit.id);
          const proof = read(nativeFall.id);
          if (!observed || !proof || read(`impact:${location}`) || read(`actor:${hit.id}`) || read(`source:${hit.id}`)) return;
          const value: MatchEvent = { ...observed.value, attrs: { ...observed.value.attrs, weapon: 'fall' },
            linkedRecovery: { method: 'HURT_FROM_NATIVE_FALL', fallEventId: proof.value.id } };
          yield { key: `confirmed-fall:${hit.id}`, value, from: [observed, proof,
            rootsOnly(value, `encounter-victim:${hit.targetId}:${hit.tick}`)], detail: 'HURT_FROM_NATIVE_FALL' };
        });
        continue;
      }
      const target = spatial.state(hit.targetId, hit.tick - 1);
      if (!target) continue;
      const externalDeath = deaths.get(location)?.filter(row => row.source.eventName === 'player_death'
        && isExternalDamageWeapon(row.attrs.weapon) && typeof row.attrs.rawHealthDamage === 'number'
        && (row.kind !== 'PLAYER_DEATH_NONLIVE' || row.source.rowIndex > hit.source.rowIndex)
        && row.attrs.rawHealthDamage === hit.attrs.rawHealthDamage) ?? [];
      const [worldDeath] = externalDeath;
      if (hits.length === 1 && dead(hit) && anonymousNative(hit) && externalDeath.length === 1 && worldDeath) {
        rules.push(function* (read) {
          const observed = read(hit.id);
          const recorded = read(worldDeath.id);
          if (!observed || !recorded || read(`impact:${location}`) || read(`actor:${hit.id}`)) return;
          const value: MatchEvent = { ...observed.value, attrs: { ...observed.value.attrs, weapon: worldDeath.attrs.weapon! },
            linkedRecovery: { method: 'HURT_FROM_NATIVE_EXTERNAL_DEATH', deathEventId: worldDeath.id } };
          yield { key: `confirmed-fall:${hit.id}`, value, from: [observed, recorded], detail: 'HURT_FROM_NATIVE_EXTERNAL_DEATH' };
        });
        continue;
      }
      const infernoNearby = hasNearbyBurningPatch(primary.wire, hit.tick, target.position);
      const shots = plausibleProjectileCandidates(spatial.candidates(hit)).filter(shot =>
        playerTeams.has(shot.actorId) && !(byTarget.get(`${hit.roundId}:${hit.targetId}`) ?? []).some(other =>
          other !== hit && other.tick >= shot.shotTick && other.tick <= hit.tick
          && (other.actorId === null || other.actorId === shot.actorId)));
      const shot = selectProjectileCandidate(shots);
      const landingTick = spatial.landing(hit);
      const blastRows = explosions.get(incident(hit)) ?? [];
      const [blast] = blastRows;
      const peers = fallOrBlastPatches.get(incident(hit)) ?? [];
      const peer = peers.find(other => other.targetId !== hit.targetId && blast
        && other.source.rowIndex > blast.source.rowIndex);
      const common = { status: 'ESTIMATED', alternative: 'OTHER_SOURCE' } as const;
      let estimate: MatchEvent['circumstanceEstimate'];
      let supportingIds: string[] = [];
      if (!he.has(incident(hit)) && !infernoNearby) {
        const armorLoss = hits.length === 1 && sampledArmorLoss(target, spatial.state(hit.targetId, hit.tick),
          hit.attrs.armorAfter, hit.attrs.rawArmorDamage);
        if (blastRows.length === 1 && blast && (peer || armorLoss) && anonymousNative(hit) && shots.length === 0
          && landingTick === undefined && hit.source.rowIndex > blast.source.rowIndex) {
          estimate = { ...common, method: 'C4_EXPLOSION_WINDOW', explosionEventId: blast.id,
            ...(peer ? { peerHurtEventId: peer.id } : {}) };
          supportingIds = peer ? [blast.id, peer.id] : [blast.id];
        } else if (!blast && landingTick !== undefined && shots.length === 0 && hits.filter(anonymousNative).length === 1) {
          estimate = { ...common, method: 'FALL_LANDING', landingTick };
        } else if (!blast && landingTick === undefined && shot && rounds.get(hit.roundId)?.isValid) {
          estimate = { ...common, method: 'PROJECTILE_WINDOW', model: 'projectile-encounter@2', actorId: shot.actorId,
            shotRowIndex: shot.shotRowIndex, shotTick: shot.shotTick, weaponDefinition: shot.weaponDefinition,
            ...(shot.weaponFireEventId ? { weaponFireEventId: shot.weaponFireEventId } : {}) };
          supportingIds = shot.weaponFireEventId ? [shot.weaponFireEventId] : [];
        }
      }
      if (!estimate) continue;
      const hypothesis = estimate;
      const estimateKey = `damage-window:${hit.id}`;
      rules.push(function* (read) {
        const observed = read(hit.id);
        const related = supportingIds.map(read);
        if (!observed || related.some(fact => !fact) || read(`impact:${location}`) || read(`actor:${hit.id}`)
          || read(`source:${hit.id}`) || read(`encounter:${hit.id}`)) return;
        const value: MatchEvent = { ...observed.value, circumstanceEstimate: hypothesis };
        const roots = [`encounter-victim:${hit.targetId}:${hit.tick}`];
        if (hypothesis.method === 'PROJECTILE_WINDOW') roots.push(`fire-bullets:${hypothesis.shotRowIndex}`);
        yield { key: estimateKey, value, from: [observed, ...related.filter((fact): fact is Fact => fact !== undefined),
          rootsOnly(value, ...roots)], detail: 'ENCOUNTER_ESTIMATE' };
      });
      const related = deaths.get(location) ?? [];
      if (!dead(hit) || related.length !== 1) continue;
      const death = related[0]!;
      rules.push(function* (read) {
        const attack = read(estimateKey);
        const casualty = read(death.id);
        if (!attack || !casualty) return;
        const value: MatchEvent = { ...casualty.value, circumstanceEstimate: {
          status: 'ESTIMATED', method: 'FATAL_ENCOUNTER_LINK', hurtEventId: hit.id,
        } };
        yield { key: `encounter:${death.id}`, value, from: [attack, casualty], detail: 'ENCOUNTER_ESTIMATE' };
      });
    }
  }
  const byRound = indexBy(live.filter(event => ['BOMB_BEGIN_PLANT', 'BOMB_ABORT_PLANT', 'BOMB_PLANTED'].includes(event.kind)), event => event.roundId);
  for (const [roundId, events] of byRound) {
    if (!rounds.get(roundId)?.isValid) continue;
    const plants = events.filter(event => event.kind === 'BOMB_PLANTED');
    const [plant] = plants;
    if (plants.length !== 1 || !plant || plant.actorId !== null || plant.localParticipants?.actorId || typeof plant.attrs.site !== 'string') continue;
    const attempts = events.filter(event => event.kind === 'BOMB_BEGIN_PLANT' && event.actorId && event.attrs.site === plant.attrs.site
      && event.tick < plant.tick && event.context?.actorSide === 'T'
      && !events.some(stop => stop.kind === 'BOMB_ABORT_PLANT' && stop.tick >= event.tick && stop.tick <= plant.tick
        && (stop.actorId === null || stop.actorId === event.actorId)));
    const only = attempts.filter(attempt => {
      const before = spatial.state(attempt.actorId!, plant.tick - 1);
      const after = spatial.state(attempt.actorId!, plant.tick);
      return before?.alive === true && before.hasBomb === true && after?.alive === true
        && after.hasBomb === false && after.pawn === before.pawn;
    });
    const [attempt] = only;
    if (only.length !== 1 || !attempt?.actorId) continue;
    const actorId = attempt.actorId;
    rules.push(function* (read) {
      const observed = read(plant.id);
      const beginning = read(attempt.id);
      if (!observed || !beginning) return;
      const value: MatchEvent = { ...observed.value, circumstanceEstimate: {
        status: 'ESTIMATED', method: 'BOMB_PLANT_ATTEMPT', actorId,
        attemptEventId: attempt.id, beforeTick: plant.tick - 1, alternative: 'OTHER_PLANTER',
      } };
      yield { key: `encounter:${plant.id}`, value, from: [observed, beginning, rootsOnly(value, `bomb-owner:${actorId}:${plant.tick}`)],
        detail: 'ENCOUNTER_ESTIMATE' };
    });
  }
  const flashes = indexBy(live.filter(event => event.kind === 'PLAYER_BLIND'), incident);
  for (const [location, hits] of flashes) {
    const [blind] = hits;
    if (hits.length !== 1 || !blind || blind.actorId !== null || blind.localParticipants || !rounds.get(blind.roundId)?.isValid
      || typeof blind.attrs.blindDuration !== 'number' || blind.attrs.blindDuration <= 0) continue;
    const matchingDetonations = flashDetonations.get(location) ?? [];
    const [detonation] = matchingDetonations;
    if (matchingDetonations.length !== 1 || !detonation) continue;
    const candidates = (frameTicks.get(String(blind.tick)) ?? []).filter(after => {
      if (blind.targetId !== null && after.playerId !== blind.targetId) return false;
      const before = spatial.state(after.playerId, after.tick - 1);
      return playerTeams.has(after.playerId) && after.alive === true && before?.alive === true
        && before.pawn === after.pawn && before.flashDuration !== null && after.flashDuration !== null
        && after.flashDuration === blind.attrs.blindDuration && after.flashDuration > before.flashDuration;
    });
    const [target] = candidates;
    if (candidates.length !== 1 || !target) continue;
    rules.push(function* (read) {
      const observed = read(blind.id);
      const source = read(`projectile-owner:${detonation.id}`) ?? read(detonation.id);
      const actorId = source?.value.actorId;
      if (!observed || !source || !actorId || read(`blind:${slot(blind)}`)
        || read(`blind:${blind.roundId}:${target.playerId}:${blind.tick}`)) return;
      const value: MatchEvent = { ...observed.value, circumstanceEstimate: {
        status: 'ESTIMATED', method: 'FLASH_ENCOUNTER', actorId, targetId: target.playerId,
        detonationEventId: detonation.id, alternative: 'OTHER_FLASH_OR_TARGET',
      } };
      yield { key: `encounter:${blind.id}`, value, from: [observed, source,
        rootsOnly(value, `encounter-flash:${target.playerId}:${blind.tick}`)], detail: 'ENCOUNTER_ESTIMATE' };
    });
  }
}

function addFlashAndBombRules(rules: Rule[], live: MatchEvent[], rounds: ReadonlyMap<string, MatchData['rounds'][number]>,
  transitions: readonly StateTransition[]): void {
  const detonationKey = (event: MatchEvent) => `${event.roundId}:${event.tick}`;
  const detonations = indexBy(live.filter(event => event.kind === 'FLASH_DETONATE'), detonationKey);
  const blinds = indexBy(live.filter(event => event.kind === 'PLAYER_BLIND'), slot);
  const flashes = indexBy(live.filter(event => event.kind === 'PLAYER_FLASH_STATE'), slot);
  const anonymousBlinds = indexBy(live.filter(event => event.kind === 'PLAYER_BLIND' && event.targetId === null), detonationKey);
  const flashStatesAtTick = indexBy(live.filter(event => event.kind === 'PLAYER_FLASH_STATE'), detonationKey);
  for (const [location, observations] of flashes) {
    if (observations.length !== 1) continue;
    const state = observations[0]!;
    if (!state.targetId || state.recovery?.method !== 'ADJACENT_FLASH_TICKS' || state.recovery.before !== 0) continue;
    const candidates = detonations.get(detonationKey(state));
    const targetRows = blinds.get(location) ?? [];
    const atTick = detonationKey(state);
    const anonymous = anonymousBlinds.get(atTick) ?? [];
    const unbound = targetRows.length === 0 && anonymous.length === 1 && flashStatesAtTick.get(atTick)?.length === 1
      && anonymous[0]!.source.eventName === 'player_blind' && anonymous[0]!.attrs.blindDuration === state.recovery.after
      ? anonymous[0] : undefined;
    const prior = targetRows[0] ?? unbound;
    if (candidates?.length !== 1 || targetRows.length > 1 || prior?.localParticipants
      || (prior?.attrs.blindDuration != null && (prior.attrs.blindDuration !== state.recovery.after
        || (prior.actorId !== null && prior.targetId !== null)))) continue;
    const detonation = candidates[0]!;
    rules.push(function* (read) {
      const owner = read(`projectile-owner:${detonation.id}`) ?? read(detonation.id);
      const observation = read(state.id);
      const observedBlind = prior ? read(prior.id) : undefined;
      if (!owner || !observation || !owner.value.actorId || !state.context
        || prior && (!observedBlind || (prior.actorId !== null && prior.actorId !== owner.value.actorId))) return;
      const before = observedBlind?.value ?? state;
      const event = { ...before };
      if (!prior) delete event.recovery;
      const value: MatchEvent = { ...event, id: prior?.id ?? state.id + ':blind', kind: 'PLAYER_BLIND',
        actorId: owner.value.actorId, targetId: state.targetId, attrs: { ...before.attrs, blindDuration: state.recovery!.after },
        context: { ...state.context, actorTeamId: owner.value.context?.actorTeamId ?? null, actorSide: owner.value.context?.actorSide ?? null },
        source: prior?.source ?? { ...state.source, eventName: 'flash-state-link' },
        linkedRecovery: { method: 'BLIND_FROM_FLASH_STATE', detonationEventId: detonation.id, flashStateEventId: state.id } };
      yield { key: `blind:${location}`, value, from: [owner, observation, ...(observedBlind ? [observedBlind] : [])], detail: 'BLIND_FROM_FLASH_STATE' };
    });
  }
  const objectives = indexBy(live.filter(event => event.kind.startsWith('BOMB_')), event => event.roundId);
  const defuseStarts = indexBy(transitions.filter(row => row.field === 'DEFUSING' && row.certainty === 'EXACT_TICK'
    && row.before === false && row.after === true), row => row.playerId);
  for (const [roundId, bomb] of objectives) {
    const round = rounds.get(roundId);
    if (!round?.isValid) continue;
    const plants = bomb.filter(event => event.kind === 'BOMB_PLANTED');
    const terminals = bomb.filter(event => event.kind === 'BOMB_DEFUSED' || event.kind === 'BOMB_EXPLODED');
    if (plants.length !== 1 || terminals.length !== 1 || terminals[0]!.kind !== 'BOMB_DEFUSED') continue;
    const plant = plants[0]!;
    const terminal = terminals[0]!;
    if (!terminal.actorId || terminal.context?.actorSide !== 'CT' || !terminal.context) continue;
    const candidates = (defuseStarts.get(terminal.actorId) ?? []).filter(row => row.afterTick >= plant.tick && row.throughTick < terminal.tick);
    if (candidates.length !== 1 || bomb.some(event => (event.kind === 'BOMB_BEGIN_DEFUSE' || event.kind === 'BOMB_ABORT_DEFUSE')
      && event.tick >= plant.tick && event.tick < terminal.tick)) continue;
    const transition = candidates[0]!;
    rules.push(function* (read) {
      const start = read(plant.id);
      const end = read(terminal.id);
      if (!start || !end || !terminal.context) return;
      const recorded = { ...terminal };
      delete recorded.fieldRecovery;
      const value: MatchEvent = { ...recorded, id: terminal.id + ':begin', kind: 'BOMB_BEGIN_DEFUSE', tick: transition.throughTick,
        attrs: { site: plant.attrs.site ?? terminal.attrs.site ?? null },
        context: { ...terminal.context, bombState: 'PLANTED', secondsFromFreezeEnd: null, aliveByTeamId: null,
          actorEquipmentValue: null, actorMoney: null },
        source: { ...terminal.source, eventName: 'defuse-state-link' },
        linkedRecovery: { method: 'DEFUSE_START_FROM_STATE', plantEventId: plant.id, terminalEventId: terminal.id, transitionId: transition.id } };
      yield { key: value.id, value, from: [start, end, rootsOnly(terminal, 'transition:' + transition.id)], detail: 'DEFUSE_START_FROM_STATE' };
    });
  }
}

function addEquipmentRules(rules: Rule[], live: MatchEvent[], rounds: readonly MatchData['rounds'][number][],
  transitions: readonly StateTransition[], playerToTeam: ReadonlyMap<string, string>): void {
  const equips = indexBy(live.filter(event => event.kind === 'ITEM_EQUIP' && event.actorId !== null),
    event => `${event.actorId}:${event.tick}`);
  const anonymousEquips = indexBy(live.filter(event => event.kind === 'ITEM_EQUIP' && event.actorId === null), event => String(event.tick));
  const knownWeapons = indexBy(transitions.filter(row => row.field === 'ACTIVE_WEAPON' && row.certainty === 'EXACT_TICK'
    && row.equippedDefinitionId !== undefined),
    row => `${row.playerId}:${row.throughTick}`);
  const weaponsAtTick = indexBy([...knownWeapons.values()].flat(), row => String(row.throughTick));
  for (const [index, [key, slots]] of [...knownWeapons].entries()) {
    if (slots.length !== 1) continue;
    const weapon = slots[0]!;
    const native = equips.get(key) ?? [];
    const nativeEquip = native.length === 1 && native[0]?.source.eventName === 'item_equip'
      && (typeof native[0].attrs.weaponDefinitionId !== 'number' || native[0].attrs.weaponDefinitionId <= 0)
      && capturedEquipMatchesItem(native[0].attrs.item, weapon.equippedName) ? native[0] : undefined;
    if ((native.length > 0 && !nativeEquip) || equips.has(`${weapon.playerId}:${weapon.throughTick - 1}`)
      || equips.has(`${weapon.playerId}:${weapon.throughTick + 1}`)) continue;
    const team = playerToTeam.get(weapon.playerId);
    const round = rounds.find(row => row.isValid && row.freezeEndTick !== null
      && row.freezeEndTick <= weapon.afterTick && weapon.throughTick <= row.endTick);
    if (!team || !round) continue;
    const unknown = anonymousEquips.get(String(weapon.throughTick)) ?? [];
    const existing = nativeEquip ?? unknown[0];
    if ((existing && existing.roundId !== round.id) || (unknown.length && (nativeEquip || unknown.length !== 1
      || weaponsAtTick.get(String(weapon.throughTick))?.length !== 1 || !existing
      || (typeof existing.attrs.weaponDefinitionId === 'number' && existing.attrs.weaponDefinitionId > 0
        && existing.attrs.weaponDefinitionId !== weapon.equippedDefinitionId)))) continue;
    const value: MatchEvent = { ...existing, id: existing?.id ?? `${round.ordinal}:equip_state:${index}`,
      kind: 'ITEM_EQUIP', roundId: round.id, tick: weapon.throughTick, actorId: weapon.playerId, targetId: null, assisterId: null,
      attrs: { ...existing?.attrs, weaponDefinitionId: weapon.equippedDefinitionId!, weaponHandle: weapon.after },
      context: existing?.context && nativeEquip ? existing.context : { phase: 'LIVE', actorTeamId: team,
        actorSide: round.sideByTeamId[team] ?? null, targetTeamId: null, targetSide: null,
        secondsFromFreezeEnd: null, aliveByTeamId: null, bombState: null, actorEquipmentValue: null, actorMoney: null },
      source: existing?.source ?? { rowIndex: index, eventName: 'active-weapon-link' },
      linkedRecovery: { method: nativeEquip ? 'EQUIP_FIELDS_FROM_WEAPON_STATE' : 'EQUIP_FROM_WEAPON_STATE', transitionId: weapon.id } };
    rules.push(function* (read) {
      const observed = existing ? read(existing.id) : undefined;
      if (existing && !observed) return;
      yield { key: existing ? `equip:${existing.id}` : value.id, value,
        from: [rootsOnly(value, 'transition:' + weapon.id), ...(observed ? [observed] : [])], detail: value.linkedRecovery!.method };
    });
  }
}

export function recoverLinkedMatchEvents(options: {
  events: MatchEvent[];
  rounds: MatchData['rounds'];
  server?: ServerReconciliation | undefined;
  transitions: readonly StateTransition[];
  tickRate: number | null;
  gameplayEndTick?: number | undefined;
  playerToTeam: ReadonlyMap<string, string>;
  smokeRoundResets?: readonly SmokeRoundReset[];
  scan?: StateReconstruction;
  killChanges?: ServerCounterEvidence['killChanges'];
  primaryEvidence?: MatchData['primaryEvidence'];
  maxFacts?: number;
}): { events: MatchEvent[]; summary: Summary; server?: ServerReconciliation } {
  const { rounds, server, transitions, tickRate, playerToTeam } = options;
  const byRound = new Map(rounds.map(round => [round.id, round]));
  const byOrdinal = new Map(rounds.map(round => [round.ordinal, round]));
  const rawEvents = indexBy(options.events, row => row.roundId);
  const events = bindStationarySmokeOrigins(options.events).map(event => {
    if (!options.primaryEvidence?.resetHurtSamples?.length || event.kind !== 'PLAYER_HURT') return event;
    const round = byRound.get(event.roundId);
    const proof = fallBeforeRoundReset(event, round, round && byOrdinal.get(round.ordinal + 1),
      options.primaryEvidence, rawEvents.get(event.roundId) ?? []);
    return proof && event.context ? { ...event, attrs: { ...event.attrs, healthBefore: proof.before, excludedFromLiveFeatures: true },
      context: { ...event.context, phase: 'POST_ROUND' as const }, recoveryAccepted: true as const,
      circumstanceEstimate: { method: 'FALL_BEFORE_ROUND_RESET' as const, status: 'ESTIMATED' as const, alternative: 'OTHER_SOURCE' as const } } : event;
  });
  const originals = new Map(events.map(event => [event.id, event]));
  const live = events.filter(event => event.context?.phase === 'LIVE');
  const eventsByRound = indexBy(events, row => row.roundId);
  const hurts = indexBy(live.filter(event => event.kind === 'PLAYER_HURT'), slot);
  const health = indexBy(transitions.filter(exactHealthLoss), row => `${row.playerId}:${row.throughTick}`);
  const rules: Rule[] = [];
  const graphRules: GraphRule[] = [];
  for (const event of wireObjectHistory(options.primaryEvidence?.wire, rounds, playerToTeam, events)) {
    rules.push(function* () {
      yield { key: event.id, value: event, from: [rootsOnly(event, 'wire:' + event.id)], detail: event.linkedRecovery!.method };
    });
  }
  for (const [id, proof] of bombWaveBindings(events, options.primaryEvidence, tickRate, new Set(playerToTeam.keys()))) {
    rules.push(function* (read) {
      const observed = read(id);
      const blast = read(proof.explosionEventId);
      if (!observed || !blast || read(`impact:${slot(observed.value)}`) || read(`actor:${id}`)
        || read(`confirmed-fall:${id}`) || read(`damage-ledger:${id}`) || read(`encounter:${id}`)) return;
      const value: MatchEvent = { ...observed.value, circumstanceEstimate: {
        status: 'ESTIMATED', method: 'C4_WAVE', ...proof, alternative: 'OTHER_SOURCE',
      } };
      yield { key: `bomb-wave:${id}`, value,
        from: [observed, blast, rootsOnly(value, `wave-observations:${id}`)], detail: 'ENCOUNTER_ESTIMATE' };
    });
  }
  for (const [id, proof] of infernoSmokeBindings(events, options.primaryEvidence, tickRate)) {
    rules.push(function* (read) {
      const end = read(id);
      const start = read(proof.startEventId);
      const smoke = read(proof.smokeEventId);
      if (!end || end.value.linkedRecovery || !start || !smoke) return;
      const value: MatchEvent = { ...end.value, linkedRecovery: { method: 'INFERNO_EXTINGUISHED_BY_SMOKE', ...proof, status: 'ESTIMATED' } };
      yield { key: `smoke-extinction:${id}`, value, from: [end, start, smoke, rootsOnly(value, `inferno-burn:${id}`)],
        detail: 'INFERNO_EXTINGUISHED_BY_SMOKE' };
    });
  }
  for (const scope of server?.rounds ?? []) {
    const round = byRound.get(scope.roundId);
    const rows = eventsByRound.get(scope.roundId) ?? [];
    if (!round?.isValid || !rows.some(event => event.kind === 'PLAYER_DEATH' && event.assisterId === null
      && typeof event.attrs.assistedFlash === 'boolean')) continue;
    const counters = countPublishedChronology(rows, new Set(scope.players.map(player => player.playerId)), scope, true);
    if (!scope.players.some(player => player.official.assists !== null
      && player.official.assists > (counters.get(player.playerId)?.assists ?? 0))) continue;
    rules.push(function* (read) {
      const observed = new Map<string, Fact>();
      const projected = rows.map(row => {
        const supported = row.kind === 'PLAYER_DEATH' ? read(`recorded-death:${row.id}`)
          : row.kind === 'PLAYER_BLIND' ? read(`blind:${slot(row)}`) ?? read(`encounter:${row.id}`)
            : row.kind === 'PLAYER_HURT' ? read(`impact:${slot(row)}`) ?? read(`damage-ledger:${row.id}`) : undefined;
        const fact = supported ?? read(row.id);
        if (fact) observed.set(row.id, fact);
        return fact ? acceptRecovery(fact.value, round, playerToTeam) : row;
      });
      for (const [id, proof] of assistEvidence(scope, projected, tickRate)) {
        const death = observed.get(id);
        const effect = observed.get(proof.eventId);
        if (!death || !effect) continue;
        const value: MatchEvent = { ...death.value, assisterId: proof.playerId,
          assistRecovery: { method: 'SERVER_ASSIST_AND_EFFECT', status: 'ESTIMATED', ...proof } };
        yield { key: `assist:${id}`, value, from: [death, effect, rootsOnly(value, `assist-counter:${scope.roundId}:${proof.playerId}`)],
          detail: 'SERVER_ASSIST_AND_EFFECT' };
      }
    });
  }
  for (const death of live) {
    if (death.kind !== 'PLAYER_DEATH' || death.linkedRecovery
      || (death.actorId !== null && death.attrs.headshot != null)) continue;
    const hit = recordedDeathHit(death, eventsByRound.get(death.roundId) ?? []);
    if (!hit?.actorId || hit.recoveryAccepted || hit.fieldRecovery?.conflicts.some(row => row.field === 'attackerPlayerId')) continue;
    const actor = death.actorId === null && !death.fieldRecovery?.conflicts.some(row => row.field === 'attackerPlayerId')
      && hit.context?.actorTeamId != null && typeof hit.attrs.friendlyFire === 'boolean';
    const headshot = death.attrs.headshot == null && (hit.attrs.hitgroup === 1 || hit.attrs.hitgroupName === 'head');
    if (!actor && (!headshot || death.actorId === null)) continue;
    rules.push(function* (read) {
      const observed = read(death.id);
      const terminal = read(hit.id);
      if (!observed || !terminal) return;
      const value: MatchEvent = { ...observed.value, actorId: actor ? hit.actorId : death.actorId,
        attrs: { ...death.attrs, ...(actor ? { friendlyFire: hit.attrs.friendlyFire! } : {}), ...(headshot ? { headshot: true } : {}) },
        context: { ...death.context!, ...(actor ? { actorTeamId: hit.context!.actorTeamId, actorSide: hit.context!.actorSide } : {}) },
        linkedRecovery: { method: 'RECORDED_DEATH_FROM_HURT',
          hurtEventId: hit.id, fields: [...(actor ? ['ATTACKER' as const] : []), ...(headshot ? ['HEADSHOT' as const] : [])] } };
      yield { key: `recorded-death:${death.id}`, value, from: [observed, terminal], detail: 'RECORDED_DEATH_FROM_HURT' };
    });
  }
  const supplemented: MatchEvent[] = [];
  const independentByRound = new Map<string, string[]>();
  const independentPatches = new Map<string, MatchEvent>();
  const transitionsById = new Map(transitions.map(row => [row.id, row]));
  const actionsByTick = indexBy(options.scan?.actions.filter(row => row.kind === 'BULLET_IMPACT') ?? [],
    row => `${row.targetId}:${row.tick}`);
  for (const [location, hits] of hurts) {
    if (hits.length !== 1) continue;
    const hit = hits[0]!;
    if (hit.actorId !== null || !hit.targetId || !hit.context || hit.fieldRecovery?.conflicts.some(row => row.field === 'attackerPlayerId')
      || (hit.attrs.weapon != null && !isPlayerDamageWeapon(hit.attrs.weapon))) continue;
    const candidates = actionsByTick.get(`${hit.targetId}:${hit.tick}`);
    const action = candidates?.length === 1 ? candidates[0] : undefined;
    const witness = action && transitionsById.get(action.anchors[1]!);
    const actorTeamId = action && playerToTeam.get(action.actorId);
    const round = byRound.get(hit.roundId);
    if (!action || !witness || !actorTeamId || !round?.isValid || action.actorId === hit.targetId
      || typeof witness.before !== 'number' || typeof witness.after !== 'number' || witness.after >= witness.before
      || witness.after !== hit.attrs.healthAfter || typeof hit.attrs.rawHealthDamage !== 'number'
      || Math.min(hit.attrs.rawHealthDamage, witness.before) !== witness.before - witness.after
      || (hit.attrs.healthBefore != null && hit.attrs.healthBefore !== witness.before)) continue;
    const candidate: MatchEvent = { ...hit, actorId: action.actorId,
      attrs: { ...hit.attrs, healthBefore: witness.before, weaponDefinitionId: action.weaponDefinitionId,
        friendlyFire: actorTeamId === hit.context.targetTeamId },
      context: { ...hit.context, actorTeamId, actorSide: round.sideByTeamId[actorTeamId] ?? null },
      linkedRecovery: { method: 'HIT_FROM_SCANNED_IMPACT', healthTransitionId: witness.id } };
    const key = `impact:${location}`;
    independentPatches.set(hit.id, candidate);
    if (dead(hit)) {
      const indices = independentByRound.get(hit.roundId) ?? [];
      indices.push(key);
      independentByRound.set(hit.roundId, indices);
    }
    rules.push(function* (read) {
      const observed = read(hit.id);
      if (observed) yield { key, value: candidate, detail: 'HIT_FROM_SCANNED_IMPACT',
        from: [observed, rootsOnly(hit, 'transition:' + witness.id, 'transition:' + action.anchors[0]!)] };
    });
  }
  const solverRounds = new Set<string>();
  if (options.scan && server && independentByRound.size) {
    const scan = options.scan;
    const withMissingDeaths = new Set(server.deaths.map(death => death.roundId));
    for (const scope of server.rounds) {
      const round = byRound.get(scope.roundId);
      const incidentKeys = independentByRound.get(scope.roundId) ?? [];
      if (!round || !incidentKeys.length || !withMissingDeaths.has(scope.roundId)) continue;
      solverRounds.add(scope.roundId);
      graphRules.push(function* (read) {
        const independent = incidentKeys.flatMap(key => {
          const fact = read(key);
          return fact && 'kind' in fact.value ? [{ fact, event: fact.value }] : [];
        });
        const source = (eventsByRound.get(scope.roundId) ?? []).filter(row => !independent.some(item => item.event.id === row.id));
        const value = independent.length
          ? reconsiderRoundDeaths(scope, source.concat(independent.map(item => item.event)), scan, options.killChanges ?? [], round, playerToTeam)
          : { deaths: server.deaths.filter(row => row.roundId === scope.roundId),
            scenarios: server.scenarios.filter(row => row.roundId === scope.roundId) };
        const ledger: GraphFact = { value, roots: ['server-round:' + scope.roundId], dependencies: [] };
        const supportingHits: GraphFact = { value, roots: ['independent-impacts:' + scope.roundId],
          dependencies: independent.flatMap(item => item.fact.dependencies) };
        yield { key: 'server:' + scope.roundId, value, from: [ledger, supportingHits], detail: scope.roundId };
      });
    }
  }

  for (const [index, death] of (server?.deaths ?? []).entries()) {
    const round = byRound.get(death.roundId);
    if (!round) continue;
    const actorId = death.attacker.playerId;
    const actorTeamId = actorId ? playerToTeam.get(actorId) ?? null : null;
    const targetTeamId = playerToTeam.get(death.victimId) ?? null;
    const event: MatchEvent = {
      id: `${round.ordinal}:server_confirmed_death:${index}`, kind: 'PLAYER_DEATH', roundId: round.id,
      tick: death.tick, actorId, targetId: death.victimId, assisterId: null,
      attrs: { healthAfter: 0, friendlyFire: actorId === null ? null : false },
      reconstruction: death.attacker.status === 'ESTIMATED' ? 'SERVER_ESTIMATED_ATTACKER' : 'SERVER_CONFIRMED_DEATH',
      context: {
        phase: 'LIVE', actorTeamId, targetTeamId, actorSide: actorTeamId ? round.sideByTeamId[actorTeamId] ?? null : null,
        targetSide: targetTeamId ? round.sideByTeamId[targetTeamId] ?? null : null, aliveByTeamId: null,
        secondsFromFreezeEnd: tickRate !== null && round.freezeEndTick !== null ? (death.tick - round.freezeEndTick) / tickRate : null,
        bombState: null, actorEquipmentValue: null, actorMoney: null,
      },
      source: { eventName: 'state-scan', rowIndex: index }, stateTransitionId: death.transitionId,
    };
    const left = `${event.roundId}:${event.targetId}:${event.tick - 1}`;
    const right = `${event.roundId}:${event.targetId}:${event.tick + 1}`;
    const hits = [...hurts.get(left) ?? [], ...hurts.get(slot(event)) ?? [], ...hurts.get(right) ?? []];
    const witness = health.get(`${death.victimId}:${death.tick}`);
    const supported = witness?.length === 1 ? witness[0] : undefined;
    const actualHurt = hits.length === 1 && hits[0]!.tick === death.tick && dead(hits[0]!) ? hits[0] : undefined;
    graphRules.push(function* (read) {
      const scope = solverRounds.has(round.id) ? read('server:' + round.id) : undefined;
      if (solverRounds.has(round.id) && (!scope || 'kind' in scope.value)) return;
      const assigned = scope && !('kind' in scope.value) ? scope.value.deaths.find(row => row.transitionId === death.transitionId) : death;
      if (!assigned) return;
      const actor = assigned.attacker.playerId;
      const team = actor ? playerToTeam.get(actor) ?? null : null;
      const value: MatchEvent = { ...event, actorId: actor, attrs: { ...event.attrs, friendlyFire: actor === null ? null : false },
        reconstruction: assigned.attacker.status === 'ESTIMATED' ? 'SERVER_ESTIMATED_ATTACKER' : 'SERVER_CONFIRMED_DEATH',
        ...(event.context ? { context: { ...event.context, actorTeamId: team, actorSide: team ? round.sideByTeamId[team] ?? null : null } } : {}) };
      yield { key: event.id, value, from: [rootsOnly(event, 'transition:' + death.transitionId), ...(scope ? [scope] : [])], detail: 'SERVER_DEATH' };
    });
    if (!supported || (hits.length > 0 && !actualHurt)) continue;
    const createHurtId = `${round.ordinal}:server_observed_hp_loss:${index}`;
    const hurtKey = actualHurt ? `actor:${actualHurt.id}` : createHurtId;
    rules.push(function* (read) {
      const deathFact = read(event.id);
      if (!deathFact || deathFact.value.actorId === null) return;
      if (actualHurt && read(`impact:${slot(actualHurt)}`)) return;
      const from = [deathFact, rootsOnly(event, 'transition:' + supported.id)];
      if (!actualHurt) {
        const hurt: MatchEvent = { ...deathFact.value, id: createHurtId, kind: 'PLAYER_HURT',
          attrs: { healthAfter: 0, rawHealthDamage: supported.before as number, friendlyFire: false },
          reconstruction: 'OBSERVED_HP_LOSS', stateTransitionId: supported.id };
        yield { key: hurtKey, value: hurt, from, detail: 'SERVER_FATAL_HP' };
        return;
      }
      if (actualHurt.actorId !== null || !isPlayerDamageWeapon(actualHurt.attrs.weapon) || !actualHurt.context
        || typeof actualHurt.attrs.rawHealthDamage !== 'number' || actualHurt.attrs.rawHealthDamage < Number(supported.before)
        || (actualHurt.attrs.healthBefore != null && actualHurt.attrs.healthBefore !== supported.before)) return;
      const certainty = deathFact.value.reconstruction === 'SERVER_ESTIMATED_ATTACKER' ? 'ESTIMATED' : 'RECOVERED';
      const hurt: MatchEvent = { ...actualHurt, actorId: deathFact.value.actorId,
        attrs: { ...actualHurt.attrs, friendlyFire: false, healthBefore: supported.before },
        context: { ...actualHurt.context, actorTeamId: deathFact.value.context?.actorTeamId ?? null,
          actorSide: deathFact.value.context?.actorSide ?? null },
        linkedRecovery: { method: 'FATAL_HIT_ATTACKER', deathEventId: event.id, healthTransitionId: supported.id, certainty } };
      yield { key: hurtKey, value: hurt, from: [...from, rootsOnly(actualHurt, 'event:' + actualHurt.id)], detail: 'FATAL_HIT_ATTACKER' };
    });
    if (actualHurt) rules.push(function* (read) {
      const deathFact = read(event.id);
      const hit = actualHurt.actorId === null ? read(`impact:${slot(actualHurt)}`) ?? read(hurtKey) : read(actualHurt.id);
      if (!deathFact || !hit || !hit.value.actorId || hit.value.actorId !== deathFact.value.actorId || !isPlayerDamageWeapon(hit.value.attrs.weapon)) return;
      const value: MatchEvent = { ...deathFact.value, attrs: { ...deathFact.value.attrs, weapon: hit.value.attrs.weapon },
        linkedRecovery: { method: 'DEATH_WEAPON_FROM_FATAL_HIT', hurtEventId: hit.value.id } };
      yield { key: `weapon:${event.id}`, value, from: [deathFact, hit], detail: 'DEATH_WEAPON_FROM_FATAL_HIT' };
    });
  }

  const c4Anchors = new Map<string, MatchEvent[]>();
  const c4Tick = (event: MatchEvent) => `${event.roundId}:${event.tick}`;
  for (const hit of live) if (hit.damageSourceEstimate?.cause === 'C4_BLAST') {
    const existing = c4Anchors.get(c4Tick(hit)) ?? [];
    existing.push(hit);
    c4Anchors.set(c4Tick(hit), existing);
  }
  for (const scope of server?.rounds ?? []) {
    const round = byRound.get(scope.roundId);
    if (!round) continue;
    const roundEvents = eventsByRound.get(round.id) ?? [];
    for (const player of scope.players) {
      if ((player.afterRecovery?.deaths ?? 0) > 0 || server?.deaths.some(death => death.roundId === scope.roundId && death.victimId === player.playerId)) continue;
      const hit = fatalHitDeathAnchor(round, scope, player.playerId, roundEvents);
      if (!hit?.context || hit.context.targetTeamId == null) continue;
      const id = `${round.ordinal}:fatal_hurt_counter:${hit.source.rowIndex}`;
      const death: MatchEvent = {
        id, roundId: round.id, tick: hit.tick, kind: 'PLAYER_DEATH', actorId: null, targetId: hit.targetId, assisterId: null,
        attrs: { healthAfter: 0 },
        context: { ...hit.context, actorTeamId: null, actorSide: null, actorEquipmentValue: null, actorMoney: null },
        source: { eventName: 'fatal-hurt-counter', rowIndex: hit.source.rowIndex },
        linkedRecovery: { method: 'DEATH_FROM_FATAL_HURT_AND_COUNTER', hurtEventId: hit.id },
      };
      rules.push(function* (read) {
        const observed = read(hit.id);
        if (observed) yield { key: id, value: death, detail: 'DEATH_FROM_FATAL_HURT_AND_COUNTER',
          from: [observed, rootsOnly(death, `counter-death:${round.id}:${player.playerId}`)] };
      });
      const witnesses = c4SourceEvidence(hit, roundEvents, scope);
      if (!witnesses) continue;
      const { explosion, peer } = witnesses;
      const anchors = c4Anchors.get(c4Tick(hit)) ?? [];
      anchors.push(hit);
      c4Anchors.set(c4Tick(hit), anchors);
      rules.push(function* (read) {
        const casualty = read(id);
        const observed = read(hit.id);
        const blast = read(explosion.id);
        const companion = read(peer.id);
        if (!casualty || !observed || !blast || !companion || read(`impact:${slot(hit)}`)) return;
        const value: MatchEvent = { ...observed.value, damageSourceEstimate: {
          status: 'ESTIMATED', cause: 'C4_BLAST', deathEventId: id, explosionEventId: explosion.id,
          peerHurtEventId: peer.id, alternative: 'OTHER_SOURCE',
        } };
        yield { key: `source:${hit.id}`, value, detail: 'C4_SOURCE_ESTIMATE',
          from: [casualty, observed, blast, companion, rootsOnly(value, `counter-kills:${round.id}`)] };
      });
    }
  }

  const plantedBombs = options.primaryEvidence?.wire?.plantedBombs ?? [];
  if (plantedBombs.length) for (const plant of live) {
    if (plant.kind !== 'BOMB_PLANTED' || plant.linkedRecovery) continue;
    const entity = plantedBombEvidence(plant, plantedBombs);
    if (!entity?.position) continue;
    const [plantedX, plantedY, plantedZ] = entity.position;
    rules.push(function* (read) {
      const observed = read(plant.id);
      if (!observed) return;
      const value: MatchEvent = { ...observed.value, attrs: { ...observed.value.attrs,
        plantedEntityId: entity.entityId, plantedEntityGeneration: entity.generation, plantedX, plantedY, plantedZ,
        x: observed.value.attrs.x ?? plantedX, y: observed.value.attrs.y ?? plantedY, z: observed.value.attrs.z ?? plantedZ },
      linkedRecovery: { method: 'PLANTED_BOMB_ENTITY' } };
      yield { key: `plant-entity:${plant.id}`, value,
        from: [observed, rootsOnly(value, `planted-bomb:${entity.entityId}:${entity.generation}`)], detail: 'PLANTED_BOMB_ENTITY' };
    });
  }
  const c4Explosions = indexBy(live.filter(event => event.kind === 'BOMB_EXPLODED'), c4Tick);
  for (const hit of live) {
    if (hit.kind !== 'PLAYER_HURT' || hit.source.eventName !== 'player_hurt' || hit.actorId !== null || !hit.targetId || hit.attrs.weapon != null
      || hit.damageSourceEstimate || typeof hit.attrs.rawHealthDamage !== 'number' || hit.attrs.rawHealthDamage <= 0) continue;
    const tick = c4Tick(hit);
    const anchors = c4Anchors.get(tick);
    const explosions = c4Explosions.get(tick) ?? [];
    const [blast] = explosions;
    if (!anchors || anchors.some(anchor => anchor.id === hit.id) || explosions.length !== 1
      || !blast || hit.source.rowIndex <= blast.source.rowIndex) continue;
    rules.push(function* (read) {
      const event = read(hit.id);
      if (!event || read(`impact:${slot(hit)}`) || read(`actor:${hit.id}`)) return;
      for (const anchor of anchors) {
        const supported = read(`source:${anchor.id}`) ?? read(anchor.id);
        if (anchor.targetId === hit.targetId || supported?.value.damageSourceEstimate?.explosionEventId !== blast.id) continue;
        const value: MatchEvent = { ...event.value, circumstanceEstimate: {
          status: 'ESTIMATED', method: 'C4_BURST_PEER', supportedHurtEventId: anchor.id, alternative: 'OTHER_SOURCE',
        } };
        yield { key: `encounter:${hit.id}`, value, from: [event, supported], detail: 'ENCOUNTER_ESTIMATE' };
        return;
      }
    });
  }

  const resetBoundaries = recoverSmokeRoundResets(events, rounds, options.smokeRoundResets ?? []);
  const resetEstimates = estimateSmokeRoundResets(events, rounds, resetBoundaries);
  const resetStarts = new Set([...resetBoundaries, ...resetEstimates].flatMap(event =>
    event.linkedRecovery?.method === 'SMOKE_END_AT_ROUND_RESET' || event.linkedRecovery?.method === 'SMOKE_END_FROM_RESET_PATTERN'
    ? [event.linkedRecovery.detonationEventId] : []));
  const insideGameplay = (event: MatchEvent) => options.gameplayEndTick === undefined || event.tick <= options.gameplayEndTick;
  const normalBoundaries = estimateGrenadeBoundaries(events, rounds, tickRate)
    .filter(event => insideGameplay(event) && !resetStarts.has(event.grenadeLifetimeEstimate!.counterpartEventId));
  const existingEndings = new Set([...resetStarts, ...normalBoundaries.filter(event => event.grenadeLifetimeEstimate?.boundary === 'END')
    .map(event => event.grenadeLifetimeEstimate!.counterpartEventId)]);
  const ruleEndings = inferGrenadeEndings(events, rounds, tickRate, options.primaryEvidence).filter(event => insideGameplay(event)
    && event.linkedRecovery?.method === 'GRENADE_END_FROM_RULES' && !existingEndings.has(event.linkedRecovery.startEventId));
  for (const boundary of ruleEndings) rules.push(function* (read) {
    const proof = boundary.linkedRecovery;
    if (proof?.method !== 'GRENADE_END_FROM_RULES') return;
    const start = read(proof.startEventId);
    if (start) yield { key: boundary.id, value: boundary, from: [start,
      rootsOnly(boundary, `effect-${proof.mode}:${boundary.tick}`)], detail: proof.method };
  });
  for (const boundary of normalBoundaries) rules.push(function* (read) {
    const counterpart = read(boundary.grenadeLifetimeEstimate!.counterpartEventId);
    if (counterpart) yield { key: boundary.id, value: boundary, from: [counterpart], detail: 'GRENADE_BOUNDARY' };
  });
  for (const boundary of resetBoundaries) rules.push(function* (read) {
    const proof = boundary.linkedRecovery;
    if (proof?.method !== 'SMOKE_END_AT_ROUND_RESET') return;
    const detonation = read(proof.detonationEventId);
    if (detonation) yield { key: boundary.id, value: boundary,
      from: [detonation, rootsOnly(boundary, 'projectile:' + proof.observation.entityId + ':' + boundary.tick)], detail: proof.method };
  });
  for (const boundary of resetEstimates) rules.push(function* (read) {
    const proof = boundary.linkedRecovery;
    if (proof?.method !== 'SMOKE_END_FROM_RESET_PATTERN') return;
    const start = read(proof.detonationEventId);
    const witness = read(proof.sampledResetEventId);
    if (start && witness) yield { key: boundary.id, value: boundary, from: [start, witness], detail: proof.method };
  });
  addFlashAndBombRules(rules, live, byRound, transitions);
  addEquipmentRules(rules, live, rounds, transitions, playerToTeam);
  addReplayProjectileRules(rules, live, options.primaryEvidence, byRound, playerToTeam);
  addEncounterRules(rules, live, options.primaryEvidence, byRound, playerToTeam, events.filter(event =>
    event.kind === 'PLAYER_DEATH_NONLIVE' && event.context?.phase === 'POST_ROUND' && event.actorId === null));
  addEnemyDamageRules(rules, events, server, options.primaryEvidence, byRound, playerToTeam);
  const boundedDefuses = defuseActivityBindings({ rounds, events, primaryEvidence: options.primaryEvidence });
  for (const { plant, begin, observationIndex } of boundedDefuses.values()) {
    rules.push(function* (read) {
      const observedBegin = read(begin.id);
      const observedPlant = read(plant.id);
      if (!observedBegin || !observedPlant || observedBegin.value.linkedRecovery) return;
      const value: MatchEvent = { ...observedBegin.value,
        linkedRecovery: { method: 'DEFUSE_STOP_FROM_STATE', plantEventId: plant.id, observationIndex } };
      yield { key: `defuse-stop:${begin.id}`, value, detail: 'DEFUSE_STOP_FROM_STATE',
        from: [observedBegin, observedPlant, rootsOnly(begin, `primary:defuse-stop:${observationIndex}`)] };
    });
  }

  graphRules.push(...rules.map((rule): GraphRule => function* (read) {
    yield* rule(key => {
      const fact = read(key);
      return fact && 'kind' in fact.value ? { ...fact, value: fact.value } : undefined;
    });
  }));
  const graph = propagateRecovery<string, MatchFact, string, string>({
    original: key => {
      const event = originals.get(key);
      return event ? { ...rootsOnly(event, 'event:' + event.id), dependencies: [key] } : undefined;
    },
    rules: graphRules,
    matches: (left, right) => JSON.stringify(left) === JSON.stringify(right),
    maxFacts: options.maxFacts ?? 8192,
  });
  if (!graph) {
    // Independent projectile observations remain usable even if a different
    // family exhausts the graph. No provisional death can replace a state row.
    const undecided = new Map(server?.deaths.map(death => [death.roundId, { deaths: [], scenarios: [] }]));
    const retainedServer = updateRoundAssignments(server, undecided);
    return { events: events.map(event => independentPatches.get(event.id) ?? event).concat(resetBoundaries, normalBoundaries, ruleEndings),
      ...(retainedServer ? { server: retainedServer } : {}),
      summary: { waves: 0, evaluatedRules: 0,
        firstWaveFacts: resetBoundaries.length + normalBoundaries.length + ruleEndings.length + independentPatches.size, laterWaveFacts: 0,
        revision: 'round-feedback@2', retractedFacts: 0, conflicts: 0, limitReached: true } };
  }
  const patches = new Map<string, MatchEvent>();
  const estimates = new Map<string, NonNullable<MatchEvent['circumstanceEstimate']>>();
  let firstWaveFacts = 0;
  let laterWaveFacts = 0;
  const decisions = new Map<string, RoundDeathResolution>();
  for (const { fact, wave, detail } of graph.derived.values()) {
    if (!('kind' in fact.value)) {
      decisions.set(detail, fact.value);
      continue;
    }
    if (wave === 1) firstWaveFacts++;
    else laterWaveFacts++;
    if ((detail === 'ENCOUNTER_ESTIMATE' || detail === 'ENEMY_DAMAGE_LEDGER') && fact.value.circumstanceEstimate) {
      if (detail === 'ENEMY_DAMAGE_LEDGER' || estimates.get(fact.value.id)?.method !== 'ENEMY_DAMAGE_LEDGER') {
        estimates.set(fact.value.id, fact.value.circumstanceEstimate);
      }
    } else if (detail === 'FATAL_HIT_ATTACKER' || detail === 'DEATH_WEAPON_FROM_FATAL_HIT' || originals.has(fact.value.id)) {
      patches.set(fact.value.id, fact.value);
    } else supplemented.push(fact.value);
  }
  const acceptedDeaths = supplemented.filter(event => event.kind === 'PLAYER_DEATH'
    && (event.stateTransitionId || event.linkedRecovery?.method === 'DEATH_FROM_FATAL_HURT_AND_COUNTER'));
  const removedTransitions = new Set(acceptedDeaths.map(event => event.stateTransitionId));
  removedTransitions.delete(undefined);
  const resolvedLifeSlots = new Set(acceptedDeaths.map(slot));
  const projected = events.filter(event => !(event.kind === 'STATE_TRANSITION' && removedTransitions.has(event.stateTransitionId ?? ''))
    && !(event.kind === 'PLAYER_LIFE_STATE' && event.attrs.alive === false && resolvedLifeSlots.has(slot(event))))
    .concat(supplemented)
    .map(event => {
      const resolved = patches.get(event.id) ?? event;
      const estimate = estimates.get(event.id);
      return estimate && resolved.actorId === null && !isExternalDamageWeapon(resolved.attrs.weapon)
        ? { ...resolved, circumstanceEstimate: estimate } : resolved;
    });
  const publishedById = new Map(projected.map(event => [event.id, event]));
  const frames = new Map(options.primaryEvidence?.enemyDamageFrames?.map(row => [enemyDamageFrameKey(row.playerId, row.tick), row]));
  const excluded = new Set<string>();
  if (frames.size && server) {
    const time = indexBy(projected, event => event.roundId);
    const { aligned } = alignDamageScopes(rounds, server.rounds, projected, frames, options.primaryEvidence?.damageCounterSamples, playerToTeam);
    for (const scope of aligned.values()) {
      const observed = time.get(scope.roundId) ?? [];
      if (!observed.some(event => event.circumstanceEstimate?.method === 'PROJECTILE_WINDOW')) continue;
      const inputs = observed.map(event => {
        if (event.circumstanceEstimate?.method === 'ENEMY_DAMAGE_LEDGER') {
          return acceptRecovery(event, byRound.get(scope.roundId), playerToTeam);
        }
        return hasExternalDamageSource({ ...event, recoveryAccepted: true }) ? { ...event, recoveryAccepted: true } as const : event;
      });
      const ledger = readEnemyDamageScope(scope, inputs, frames);
      const sides = new Map(scope.players.map(player => [player.playerId, player.side]));
      for (const { event, amount, targetSide } of ledger.unknown) {
        const proof = event.circumstanceEstimate;
        if (proof?.method !== 'PROJECTILE_WINDOW' || ledger.unmeasured.has(proof.actorId)
          || sides.get(proof.actorId) === undefined || sides.get(proof.actorId) === targetSide) continue;
        const rest = ledger.residuals.get(proof.actorId);
        if (rest !== undefined && rest < amount) excluded.add(event.id);
      }
    }
  }
  const published = projected.map(event => {
    if (excluded.has(event.id)) return event;
    const estimate = event.circumstanceEstimate;
    const hit = estimate?.method === 'FATAL_ENCOUNTER_LINK' ? publishedById.get(estimate.hurtEventId) : undefined;
    if (hit && excluded.has(hit.id)) return event;
    const acceptedHit = hit && acceptRecovery(hit, byRound.get(hit.roundId), playerToTeam);
    return acceptRecovery(event, byRound.get(event.roundId), playerToTeam, acceptedHit);
  });
  const revised = updateRoundAssignments(server, decisions);
  const recoveredCounterDeaths = new Set(acceptedDeaths.flatMap(event => event.linkedRecovery?.method === 'DEATH_FROM_FATAL_HURT_AND_COUNTER'
    ? [`${event.roundId}:${event.targetId}`] : []));
  const updated = revised && recoveredCounterDeaths.size > 0 ? { ...revised, rounds: revised.rounds.map(round => ({
    ...round, players: round.players.map(player => {
      if (!recoveredCounterDeaths.has(`${round.roundId}:${player.playerId}`)) return player;
      const observed = player.afterRecovery ?? countPublishedChronology(eventsByRound.get(round.roundId) ?? [],
        new Set([player.playerId]), round).get(player.playerId)!;
      return { ...player, afterRecovery: { ...observed, deaths: 1 } };
    }),
  })) } : revised;
  return { events: published, ...(updated ? { server: updated } : {}), summary: { revision: 'round-feedback@2',
    waves: graph.waves, evaluatedRules: graph.evaluations, firstWaveFacts, laterWaveFacts,
    retractedFacts: graph.retracted, conflicts: graph.blocked.size, reconsideredConflicts: graph.reconsidered, limitReached: false } };
}
