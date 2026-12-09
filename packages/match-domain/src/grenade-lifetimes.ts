import { grenadeEndPhase, grenadeLifecycleKinds, inferGrenadeEnd, infernoThrowWindowSeconds, smokeResetOriginTolerance,
  type MatchEvent, type MatchRound, type PrimaryDemoEvidence, type SmokeRoundReset } from '@who-ruined/contracts';

interface Lifecycle {
  start: MatchEvent;
  end?: MatchEvent;
  nextStartTick?: number;
  contradicted: boolean;
}

interface DurationSample {
  startEventId: string;
  endEventId: string;
  throwEventId?: string;
}
const lifecycleBoundaries = new Set<string>(grenadeLifecycleKinds.flat());

function hasOrigin(event: MatchEvent): boolean {
  return ['x', 'y', 'z'].every(key => typeof event.attrs[key] === 'number');
}

function sameOrigin(a: MatchEvent, b: MatchEvent): boolean {
  return ['x', 'y', 'z'].every(key => typeof a.attrs[key] === 'number' && a.attrs[key] === b.attrs[key]);
}

function compatibleOrigin(a: MatchEvent, b: MatchEvent): boolean {
  const displacements = ['x', 'y', 'z'].flatMap(axis => {
    const from = a.attrs[axis];
    const to = b.attrs[axis];
    return typeof from === 'number' && typeof to === 'number' ? [from - to] : [];
  });
  return Math.hypot(...displacements) <= smokeResetOriginTolerance;
}

function lifecycles(events: readonly MatchEvent[], startKind: string, endKind: string) {
  const slots = new Map<number, Lifecycle>();
  const previousBoundary = new Map<number, number>();
  const extinguished = new Map<number, MatchEvent>();
  const rows: Lifecycle[] = [];
  const unmatchedEnds: Array<{ end: MatchEvent; afterTick: number }> = [];
  for (const event of events) {
    const entity = event.attrs.entityId;
    if (typeof entity !== 'number' || !Number.isSafeInteger(entity) || entity <= 0) continue;
    if (event.kind === startKind) {
      extinguished.delete(entity);
      const previous = slots.get(entity);
      if (previous?.start.tick === event.tick) {
        previous.contradicted ||= previous.start.actorId !== event.actorId || !sameOrigin(previous.start, event);
        continue;
      }
      if (previous) previous.nextStartTick = event.tick;
      const row = { start: event, contradicted: false };
      slots.set(entity, row);
      rows.push(row);
    } else if (event.kind === endKind) {
      const row = slots.get(entity);
      const afterTick = previousBoundary.get(entity) ?? -1;
      previousBoundary.set(entity, event.tick);
      if (!row) {
        const earlierEnd = extinguished.get(entity);
        if (event.source.eventName === 'inferno_expire' && earlierEnd?.roundId === event.roundId
          && earlierEnd.tick <= event.tick && sameOrigin(earlierEnd, event)) continue;
        unmatchedEnds.push({ end: event, afterTick });
        continue;
      }
      slots.delete(entity);
      const ownerAgreement = event.actorId !== null && event.actorId === row.start.actorId;
      const ownerConflict = event.actorId !== null && row.start.actorId !== null && !ownerAgreement;
      if (!ownerConflict && row.start.tick < event.tick && compatibleOrigin(row.start, event)) {
        row.end = event;
        if (event.source.eventName === 'inferno_extinguish') extinguished.set(entity, event);
      } else row.contradicted = true;
    }
  }
  return { rows, unmatchedEnds };
}

/** Project the accepted boundaries without estimating or filling in missing events. */
export function canonicalGrenadeLifecycles(events: readonly MatchEvent[]) {
  const distinct = new Map<string, MatchEvent>();
  for (const event of events) if (lifecycleBoundaries.has(event.kind) && !distinct.has(event.id)) distinct.set(event.id, event);
  const ordered = [...distinct.values()].sort((a, b) => a.tick - b.tick || a.source.rowIndex - b.source.rowIndex);
  return grenadeLifecycleKinds.flatMap(([startKind, endKind]) => {
    const { rows } = lifecycles(ordered, startKind, endKind);
    for (const start of ordered) {
      if (start.kind !== startKind) continue;
      const entity = start.attrs.entityId;
      if (typeof entity !== 'number' || !Number.isSafeInteger(entity) || entity <= 0) rows.push({ start, contradicted: false });
    }
    return rows;
  }).sort((a, b) => a.start.tick - b.start.tick || a.start.source.rowIndex - b.start.source.rowIndex);
}

export function eventsWithUnpairedGrenadeBoundaries(ordered: readonly MatchEvent[]): MatchEvent[] {
  const missing: MatchEvent[] = [];
  for (const [startKind, endKind] of grenadeLifecycleKinds) {
    const { rows, unmatchedEnds } = lifecycles(ordered, startKind, endKind);
    for (const { start, end } of rows) if (!end && start.context?.phase === 'LIVE') missing.push(start);
    for (const { end } of unmatchedEnds) if (end.context?.phase === 'LIVE') missing.push(end);
  }
  return missing;
}

export function inferGrenadeEndings(events: readonly MatchEvent[], rounds: readonly MatchRound[],
  tickRate: number | null, primary: PrimaryDemoEvidence | undefined): MatchEvent[] {
  const ordered = [...events].sort((a, b) => a.tick - b.tick || a.source.rowIndex - b.source.rowIndex);
  const scopes = new Map(rounds.map((round, index) => [round.id, { round, next: rounds[index + 1] }]));
  const relevant = events.filter(event => event.kind === 'PLAYER_SPAWN' || (event.kind === 'WEAPON_FIRE'
    && (event.attrs.weapon === 'weapon_molotov' || event.attrs.weapon === 'weapon_incgrenade')));
  const through = events.reduce((latest, event) => !event.linkedRecovery && !event.grenadeLifetimeEstimate
    ? Math.max(latest, event.tick) : latest, 0);
  return grenadeLifecycleKinds.flatMap(([startKind, endKind]) => lifecycles(ordered, startKind, endKind).rows.flatMap(row => {
    const { start } = row;
    const scope = scopes.get(start.roundId);
    if (!scope || row.end || row.contradicted || start.grenadeLifetimeEstimate) return [];
    const timing = inferGrenadeEnd(start, scope.round, scope.next, tickRate, primary, relevant, through);
    if (!timing || (row.nextStartTick !== undefined && timing.tick >= row.nextStartTick)) return [];
    return [{
      ...start, kind: endKind, id: `${start.id}:rules-end`, tick: timing.tick, targetId: null, assisterId: null,
      source: { eventName: 'grenade-end-rules', rowIndex: start.source.rowIndex },
      context: start.context && { ...start.context, phase: grenadeEndPhase(timing, scope.round),
        secondsFromFreezeEnd: null, aliveByTeamId: null, actorEquipmentValue: null, actorMoney: null, bombState: null },
      linkedRecovery: { method: 'GRENADE_END_FROM_RULES', startEventId: start.id, mode: timing.mode,
        nominalTicks: timing.nominalTicks, status: timing.mode === 'FIRE_OUT' ? 'RECOVERED' : 'ESTIMATED' },
    } satisfies MatchEvent];
  }));
}

export function bindStationarySmokeOrigins(events: readonly MatchEvent[]): MatchEvent[] {
  const updated = new Map<string, MatchEvent>();
  const smoke = events.filter(event => event.kind === 'SMOKE_DETONATE' || event.kind === 'SMOKE_EXPIRE');
  const { rows } = lifecycles(smoke.sort((a, b) => a.tick - b.tick || a.source.rowIndex - b.source.rowIndex),
    'SMOKE_DETONATE', 'SMOKE_EXPIRE');
  for (const { start, end } of rows) {
    if (!end || start.source.eventName !== 'smokegrenade_detonate' || end.source.eventName !== 'smokegrenade_expired') continue;
    const anchor = hasOrigin(start) ? start : hasOrigin(end) ? end : undefined;
    if (!anchor) continue;
    const recipient = anchor === start ? end : start;
    if (hasOrigin(recipient)) continue;
    const attrs = { ...recipient.attrs };
    for (const axis of ['x', 'y', 'z']) attrs[axis] ??= anchor.attrs[axis]!;
    if (['x', 'y', 'z'].every(axis => attrs[axis] === anchor.attrs[axis])) {
      updated.set(recipient.id, { ...recipient, attrs, smokeOriginFromEventId: anchor.id });
    }
  }
  return events.map(event => updated.get(event.id) ?? event);
}

export function recoverSmokeRoundResets(events: readonly MatchEvent[], rounds: readonly MatchRound[],
  observations: readonly SmokeRoundReset[]): MatchEvent[] {
  if (!observations.length) return [];
  const ordered = events.slice().sort((a, b) => a.tick - b.tick || a.source.rowIndex - b.source.rowIndex);
  const { rows } = lifecycles(ordered, 'SMOKE_DETONATE', 'SMOKE_EXPIRE');
  const roundById = new Map(rounds.map((round, index) => [round.id, { round, next: rounds[index + 1] }]));
  const matching = new Map<string, SmokeRoundReset[]>();
  const key = (entityId: unknown, actorId: string | null, tick: number) => `${entityId}:${actorId}:${tick}`;
  for (const observation of observations) {
    const id = key(observation.entityId, observation.playerId, observation.startTick);
    const bucket = matching.get(id) ?? [];
    bucket.push(observation);
    matching.set(id, bucket);
  }
  return rows.flatMap(({ start, end, contradicted, nextStartTick }): MatchEvent[] => {
    if (end || contradicted || start.context?.phase !== 'LIVE' || !hasOrigin(start)) return [];
    const scope = roundById.get(start.roundId);
    const matches = matching.get(key(start.attrs.entityId, start.actorId, start.tick));
    if (!scope?.next || matches?.length !== 1) return [];
    const observation = matches[0]!;
    const tick = observation.resetTick;
    if (scope.round.recovery?.liveEnd?.status === 'ESTIMATED' || scope.round.endTick !== tick
      || scope.next.ordinal !== scope.round.ordinal + 1 || (scope.next.startTick !== tick && scope.next.startTick !== tick + 1)
      || (nextStartTick !== undefined && nextStartTick <= tick)
      || Math.hypot(...['x', 'y', 'z'].map((axis, i) => Number(start.attrs[axis]) - observation.position[i]!)) > smokeResetOriginTolerance) return [];
    return [{
      ...start, id: start.id + ':round-reset', kind: 'SMOKE_EXPIRE', tick, targetId: null, assisterId: null,
      source: { eventName: 'smoke-round-reset', rowIndex: start.source.rowIndex },
      context: { ...start.context, secondsFromFreezeEnd: null, aliveByTeamId: null,
        actorEquipmentValue: null, actorMoney: null, bombState: null },
      linkedRecovery: { method: 'SMOKE_END_AT_ROUND_RESET', detonationEventId: start.id, observation },
    }];
  });
}

export function estimateSmokeRoundResets(events: readonly MatchEvent[], rounds: readonly MatchRound[],
  sampled: readonly MatchEvent[]): MatchEvent[] {
  if (!sampled.length) return [];
  const { rows } = lifecycles([...events, ...sampled].sort((a, b) => a.tick - b.tick || a.source.rowIndex - b.source.rowIndex),
    'SMOKE_DETONATE', 'SMOKE_EXPIRE');
  const scopes = new Map(rounds.map((round, index) => [round.id, { round, next: rounds[index + 1] }]));
  return rows.flatMap(({ start, end, contradicted, nextStartTick }): MatchEvent[] => {
    if (end || contradicted || start.context?.phase !== 'LIVE' || !hasOrigin(start)) return [];
    const scope = scopes.get(start.roundId);
    if (!scope?.next || scope.round.recovery?.liveEnd?.status === 'ESTIMATED') return [];
    const tick = scope.round.endTick;
    if (tick <= start.tick || (scope.next.startTick !== tick && scope.next.startTick !== tick + 1)
      || (nextStartTick !== undefined && nextStartTick <= tick)) return [];
    const witness = sampled.find(row => row.roundId !== start.roundId
      && row.linkedRecovery?.method === 'SMOKE_END_AT_ROUND_RESET'
      && row.linkedRecovery.observation.lastObservedTick - row.linkedRecovery.observation.startTick >= tick - start.tick);
    if (!witness) return [];
    return [{
      ...start, id: start.id + ':reset-pattern', kind: 'SMOKE_EXPIRE', tick, targetId: null, assisterId: null,
      source: { eventName: 'smoke-reset-pattern', rowIndex: start.source.rowIndex },
      context: { ...start.context, secondsFromFreezeEnd: null, aliveByTeamId: null,
        actorEquipmentValue: null, actorMoney: null, bombState: null },
      linkedRecovery: { method: 'SMOKE_END_FROM_RESET_PATTERN', detonationEventId: start.id, sampledResetEventId: witness.id, status: 'ESTIMATED' },
    }];
  });
}

export function estimateGrenadeBoundaries(events: readonly MatchEvent[], rounds: readonly MatchRound[], tickRate?: number | null): MatchEvent[] {
  const byRound = new Map(rounds.map((round, index) => [round.id, { round, next: rounds[index + 1] }]));
  const ordered = events.filter(event => !event.grenadeLifetimeEstimate).sort((a, b) => a.tick - b.tick || a.source.rowIndex - b.source.rowIndex);
  const fireThrows = new Map<string, MatchEvent[]>();
  for (const event of ordered) {
    if (event.kind !== 'WEAPON_FIRE' || !event.actorId || event.context?.phase !== 'LIVE'
      || (event.attrs.weapon !== 'weapon_molotov' && event.attrs.weapon !== 'weapon_incgrenade')) continue;
    const key = `${event.roundId}:${event.actorId}`;
    const rows = fireThrows.get(key) ?? [];
    rows.push(event);
    fireThrows.set(key, rows);
  }
  const throwsBefore = (event: MatchEvent, tick: number) => event.actorId && tickRate
    ? (fireThrows.get(`${event.roundId}:${event.actorId}`) ?? []).filter(shot =>
      shot.tick <= tick && tick - shot.tick <= infernoThrowWindowSeconds * tickRate)
    : [];
  const recovered: MatchEvent[] = [];
  for (const [startKind, endKind] of grenadeLifecycleKinds) {
    const inferno = startKind === 'INFERNO_START';
    const { rows, unmatchedEnds } = lifecycles(ordered, startKind, endKind);
    const examples = new Map<MatchEvent['attrs'][string], Array<{ duration: number; anchor: DurationSample }>>();
    const sharedInfernoProfile = 'observed-common-inferno';
    const addExample = (profile: MatchEvent['attrs'][string], duration: number, anchor: DurationSample) => {
      const bucket = examples.get(profile) ?? [];
      bucket.push({ duration, anchor });
      examples.set(profile, bucket);
    };
    for (const row of rows) {
      if (row.contradicted || !row.end || row.start.context?.phase !== 'LIVE' || row.start.roundId !== row.end.roundId) continue;
      if (row.end.source.eventName === 'inferno_extinguish') continue;
      // Same coordinates plus entity identity keep a later use of a recycled slot
      // from becoming a timing sample for the earlier projectile.
      if (!hasOrigin(row.start) || !hasOrigin(row.end) || !compatibleOrigin(row.start, row.end)) continue;
      const thrown = inferno ? throwsBefore(row.start, row.start.tick) : [];
      const shot = thrown.length === 1 ? thrown[0] : undefined;
      const profile = shot?.attrs.weapon ?? startKind;
      const duration = row.end.tick - row.start.tick;
      const anchor = { startEventId: row.start.id, endEventId: row.end.id };
      if (inferno) addExample(sharedInfernoProfile, duration, anchor);
      if (!inferno || shot) addExample(profile, duration, { ...anchor, ...(shot ? { throwEventId: shot.id } : {}) });
    }
    const models = [...examples].flatMap(([profile, samples]) => {
      const frequency = new Map<number, number>();
      for (const { duration } of samples) frequency.set(duration, (frequency.get(duration) ?? 0) + 1);
      const mode = [...frequency].sort(([a, first], [b, second]) => second - first || a - b)[0]!;
      const tolerance = inferno ? 1 : 0;
      const nearby = samples.filter(row => Math.abs(row.duration - mode[0]) <= tolerance);
      if (nearby.length < 3 || nearby.length * 5 < samples.length * 4
        || (profile === sharedInfernoProfile && nearby.length !== samples.length)) return [];
      return [{ profile, duration: mode[0], anchors: nearby.slice(0, 3).map(row => row.anchor) }];
    });
    const emit = (source: MatchEvent, tick: number, kind: string, boundary: 'START' | 'END',
      round: MatchRound, model: typeof models[number], shot?: MatchEvent) => {
      recovered.push({
        id: `${source.id}:inferred-${boundary.toLowerCase()}`, kind, roundId: source.roundId, tick,
        actorId: source.actorId, targetId: null, assisterId: null,
        attrs: { entityId: source.attrs.entityId ?? null, x: source.attrs.x ?? null, y: source.attrs.y ?? null, z: source.attrs.z ?? null },
        context: source.context && { ...source.context,
          phase: tick > (boundary === 'END' ? round.winnerDecidedTick ?? round.endTick : round.endTick) ? 'POST_ROUND' : 'LIVE',
          secondsFromFreezeEnd: null, aliveByTeamId: null,
          actorEquipmentValue: null, actorMoney: null, bombState: null },
        source: { eventName: 'grenade-lifetime-consensus', rowIndex: source.source.rowIndex },
        grenadeLifetimeEstimate: { boundary, counterpartEventId: source.id, durationTicks: model.duration,
          ...(model.profile === sharedInfernoProfile ? { durationModel: 'OBSERVED_COMMON_INFERNO' as const } : {}),
          anchors: model.anchors, ...(shot ? { throwEventId: shot.id } : {}) },
      });
    };
    for (const { start, end, nextStartTick, contradicted } of rows) {
      const scope = byRound.get(start.roundId);
      if (end || contradicted || !hasOrigin(start) || start.context?.phase !== 'LIVE' || !scope) continue;
      const shots = inferno ? throwsBefore(start, start.tick) : [];
      const shot = shots.length === 1 ? shots[0] : undefined;
      const model = models.find(row => row.profile === (shot?.attrs.weapon ?? startKind))
        ?? models.find(row => row.profile === sharedInfernoProfile);
      if (!model) continue;
      const tick = start.tick + model.duration;
      if ((scope.next ? tick >= scope.next.startTick : tick > scope.round.endTick)
        || (nextStartTick !== undefined && tick >= nextStartTick)) continue;
      emit(start, tick, endKind, 'END', scope.round, model, model.profile === sharedInfernoProfile ? undefined : shot);
    }
    for (const { end, afterTick } of unmatchedEnds) {
      const scope = byRound.get(end.roundId);
      const round = scope?.round;
      if (!round || round.freezeEndTick === null || (scope.next ? end.tick >= scope.next.startTick : end.tick > round.endTick)
        || (end.context?.phase !== 'LIVE' && end.context?.phase !== 'POST_ROUND')
        || end.source.eventName === 'inferno_extinguish' || !hasOrigin(end)) continue;
      const freeze = round.freezeEndTick;
      const candidates = models.flatMap(model => {
        const tick = end.tick - model.duration;
        if (tick < freeze || tick > round.endTick || tick <= afterTick) return [];
        const shots = inferno ? throwsBefore(end, tick) : [];
        if (model.profile === sharedInfernoProfile) return [{ tick, model, shot: undefined }];
        if (inferno && (shots.length !== 1 || shots[0]!.attrs.weapon !== model.profile)) return [];
        return [{ tick, model, shot: shots[0] }];
      });
      const profiled = candidates.filter(row => row.model.profile !== sharedInfernoProfile);
      const selected = profiled.length > 0 ? profiled : candidates;
      if (selected.length === 1) {
        const { tick, model, shot } = selected[0]!;
        emit(end, tick, startKind, 'START', round, model, shot);
      }
    }
  }
  return recovered;
}
