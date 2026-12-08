import { eventHistoryComplete, hasExternalDamageSource, observedHurtHealthLoss, type MatchData, type MatchEvent } from '@who-ruined/contracts';

type TeamRelation = 'ENEMY' | 'FRIENDLY' | 'SELF' | 'UNKNOWN';

function teamRelation(teams: ReadonlyMap<string, string>, event: MatchEvent): TeamRelation {
  if (event.actorId === null || event.targetId === null) return 'UNKNOWN';
  if (event.actorId === event.targetId) return 'SELF';
  const actor = teams.get(event.actorId);
  const target = teams.get(event.targetId);
  if (actor === undefined || target === undefined) return 'UNKNOWN';
  return actor === target ? 'FRIENDLY' : 'ENEMY';
}
type NumericAttribute =
  | { status: 'VALID'; value: number }
  | { status: 'MISSING'; value: null }
  | { status: 'INVALID'; value: null };

export function numericAttribute(
  event: MatchEvent,
  key: string,
  valid: (value: number) => boolean,
): NumericAttribute {
  const value = event.attrs[key];
  if (value === null || value === undefined) return { status: 'MISSING', value: null };
  if (typeof value !== 'number' || !Number.isFinite(value) || !valid(value)) return { status: 'INVALID', value: null };
  return { status: 'VALID', value };
}

type HealthDamage = { actual: number | null; nextHealth: number | null };

export function healthDamage(event: MatchEvent, previousHealth: number | null, unified = false): HealthDamage {
  const raw = numericAttribute(event, 'rawHealthDamage', (value) => value >= 0);
  const after = numericAttribute(event, 'healthAfter', (value) => value >= 0 && value <= 100);

  const observed = observedHurtHealthLoss(event);
  if (observed !== null) return { actual: observed, nextHealth: after.value };
  if (unified && raw.status === 'VALID' && after.status === 'VALID' && after.value > 0 && raw.value + after.value <= 100) {
    // A surviving player cannot have taken overkill. The native hurt value
    // remains attributable even when an earlier hit broke the HP ledger.
    return { actual: raw.value, nextHealth: after.value };
  }

  if (previousHealth === null) {
    return { actual: null, nextHealth: after.status === 'VALID' ? after.value : null };
  }
  if (raw.status !== 'VALID') {
    return { actual: null, nextHealth: after.status === 'VALID' ? after.value : null };
  }

  const actual = Math.min(raw.value, previousHealth);
  const expectedAfter = previousHealth - actual;
  if (after.status === 'MISSING') return { actual, nextHealth: expectedAfter };
  if (after.status === 'INVALID' || Math.abs(after.value - expectedAfter) > 1e-9) {
    // The failed amount does not invalidate the independently recorded post-hit HP.
    return { actual: null, nextHealth: after.status === 'VALID' ? after.value : null };
  }
  return { actual, nextHealth: after.value };
}

/** Compute effective HP in chronological order once for all players in this projection. */
export function prepareDamageMeasurements(match: MatchData, roundIds: ReadonlySet<string>) {
  const hpByTarget = new Map<string, { hp: number | null; event: MatchEvent }>();
  const interruptions = new Map<string, number[]>();
  for (const event of match.events) {
    if (!roundIds.has(event.roundId) || event.context?.phase !== 'LIVE'
      || (!['PLAYER_SPAWN', 'BOT_TAKEOVER', 'PLAYER_CONNECT_FULL', 'PLAYER_TEAM'].includes(event.kind)
        && !(event.kind === 'PLAYER_LIFE_STATE' && event.attrs.alive === true))) continue;
    for (const id of new Set([event.actorId, event.targetId])) {
      if (id === null) continue;
      const key = `${event.roundId}:${id}`;
      const ticks = interruptions.get(key) ?? [];
      ticks.push(event.tick);
      interruptions.set(key, ticks);
    }
  }
  const atTick = (id: string, tick: number) => `${id}:${tick}`;
  const exactHealth = new Map<string, { before: number; after: number } | null>();
  for (const row of match.stateReconstruction?.transitions ?? []) {
    if (row.field !== 'HEALTH' || row.certainty !== 'EXACT_TICK'
      || typeof row.before !== 'number' || typeof row.after !== 'number'
      || row.before > 100 || row.after < 0 || row.before <= row.after) continue;
    const key = atTick(row.playerId, row.throughTick);
    exactHealth.set(key, exactHealth.has(key) ? null : { before: row.before, after: row.after });
  }
  const hurts = match.events.filter(event => roundIds.has(event.roundId) && event.context?.phase === 'LIVE' && event.kind === 'PLAYER_HURT').sort((a, b) => a.tick - b.tick || a.source.rowIndex - b.source.rowIndex || a.id.localeCompare(b.id));
  const hurtsAtTick = new Map<string, MatchEvent[]>();
  for (const event of hurts) if (event.targetId !== null) {
    const key = atTick(event.targetId, event.tick);
    const bucket = hurtsAtTick.get(key) ?? [];
    bucket.push(event);
    hurtsAtTick.set(key, bucket);
  }
  const actualHpByEvent = new Map<string, number | null>();
  for (const event of hurts) {
    const target = event.targetId;
    const key = target === null ? null : atTick(target, event.tick);
    const hpKey = `${event.roundId}:${target ?? ''}`;
    const previous = hpByTarget.get(hpKey);
    const resetTicks = interruptions.get(hpKey) ?? [];
    const lifeChanged = resetTicks.some(tick => tick >= (previous?.event.tick ?? 0) && tick <= event.tick);
    const incidents = key === null ? [] : hurtsAtTick.get(key) ?? [];
    const ambiguousOrder = incidents.length > 1 && (incidents.some(row => row.source.eventName !== 'player_hurt')
      || new Set(incidents.map(row => row.source.rowIndex)).size !== incidents.length);
    const priorHealth = lifeChanged || ambiguousOrder ? null : previous ? previous.hp : 100;
    let damage = healthDamage(event, priorHealth, Boolean(match.unifiedRecovery));
    const proof = key !== null && incidents.length === 1 && !resetTicks.some(tick => tick >= event.tick - 1 && tick <= event.tick)
      ? exactHealth.get(key) : undefined;
    if (damage.actual === null && proof && typeof event.attrs.rawHealthDamage === 'number'
      && Math.min(event.attrs.rawHealthDamage, proof.before) === proof.before - proof.after
      && (event.attrs.healthAfter == null || event.attrs.healthAfter === proof.after)
      && (event.attrs.healthBefore == null || event.attrs.healthBefore === proof.before)) {
      damage = { actual: proof.before - proof.after, nextHealth: proof.after };
    }
    if (target !== null) hpByTarget.set(hpKey, { hp: damage.nextHealth, event });
    actualHpByEvent.set(event.id, damage.actual);
  }
  return { hurts, actualHpByEvent };
}

/** Attribute observed enemy HP and report coverage independently of the damage sum. */
export function measureEnemyDamage(
  match: MatchData, playerId: string, roundIds: ReadonlySet<string>,
  observeHit?: (event: MatchEvent, relation: TeamRelation, effectiveDamage: number | null) => void,
  prepared = prepareDamageMeasurements(match, roundIds),
) {
  const teamByPlayer = new Map(match.players.map(player => [player.id, player.teamId]));
  const playerTeam = teamByPlayer.get(playerId);
  const rounds = new Map<string, { damage: number; he: number; fire: number; hits: number; heHits: number; fireHits: number; complete: boolean; heComplete: boolean; fireComplete: boolean }>();
  const estimatedDeaths = new Set(match.serverReconciliation?.deaths.filter(row => row.attacker.status === 'ESTIMATED')
    .map(row => `${row.roundId}:${row.victimId}:${row.tick}`));
  const closed = new Map(match.rounds.map(round => [round.id, eventHistoryComplete(round, 'PLAYER_HURT')]));
  for (const roundId of roundIds) {
    const observed = closed.get(roundId) === true;
    rounds.set(roundId, { damage: 0, he: 0, fire: 0, hits: 0, heHits: 0, fireHits: 0,
      complete: observed, heComplete: observed, fireComplete: observed });
  }
  for (const event of prepared.hurts) {
    const round = rounds.get(event.roundId);
    if (!round) continue;
    const weapon = event.attrs.weapon;
    const target = event.targetId;
    const actual = prepared.actualHpByEvent.get(event.id) ?? null;
    // Recorded objective and world damage still update the victim's HP.
    if (hasExternalDamageSource(event)) continue;
    const estimated = !event.recoveryAccepted && ((event.linkedRecovery?.method === 'FATAL_HIT_ATTACKER' && event.linkedRecovery.certainty === 'ESTIMATED')
      || (event.reconstruction === 'OBSERVED_HP_LOSS' && target !== null && estimatedDeaths.has(`${event.roundId}:${target}:${event.tick}`)));
    const own = event.actorId === playerId && !estimated;
    const unknownActor = estimated || event.actorId === null || !teamByPlayer.has(event.actorId);
    const victimTeam = target === null ? undefined : teamByPlayer.get(target);
    // A hit on a teammate can affect the team's HP ledger but cannot be this player's enemy damage.
    const possiblyOwnEnemy = unknownActor && target !== playerId && (playerTeam === undefined || victimTeam !== playerTeam);
    const relation = unknownActor ? 'UNKNOWN' : teamRelation(teamByPlayer, event);
    if (observeHit && (own || unknownActor && target !== playerId)) {
      observeHit(event, relation, actual);
    }
    if (!own && !possiblyOwnEnemy) continue;
    if (relation === 'SELF' || relation === 'FRIENDLY') continue;
    if (relation !== 'ENEMY' || actual === null) {
      round.complete = false;
      if (typeof weapon !== 'string' || weapon === 'hegrenade') round.heComplete = false;
      if (typeof weapon !== 'string' || weapon === 'inferno') round.fireComplete = false;
      continue;
    }
    round.damage += actual;
    round.hits += 1;
    if (weapon === 'hegrenade') { round.he += actual; round.heHits += 1; }
    if (weapon === 'inferno') { round.fire += actual; round.fireHits += 1; }
    if (typeof weapon !== 'string') { round.heComplete = false; round.fireComplete = false; }
  }
  return [...rounds].map(([roundId, round]) => ({ roundId, ...round }));
}

