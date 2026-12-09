import { z } from 'zod';
import { replayProjectileOwnerSchema, smokeRoundResetSchema, smokeResetOriginTolerance,
  type ReplayProjectileOwner, type SmokeRoundReset } from '@who-ruined/match-domain';
import { toRows, type DemoParserPort, type UnknownRow } from './native-adapter.js';
import type { ReplaySamplingRound } from './replay-sampling.js';

const tick = z.number().int().nonnegative();
const coordinate = z.number().finite();
const pointSchema = z.tuple([tick, coordinate, coordinate, coordinate]);
export const replayGrenadesSchema = z.object({
  flights: z.array(z.object({
    kind: z.enum(['FLASH', 'HE', 'SMOKE', 'FIRE', 'DECOY']),
    points: z.array(pointSchema).min(2).max(512),
  })).max(8192),
  smokeRoundResets: z.array(smokeRoundResetSchema).max(512).optional(),
  projectileOwners: z.array(replayProjectileOwnerSchema).max(512).optional(),
  effects: z.array(z.object({
    kind: z.enum(['SMOKE', 'FIRE', 'DECOY']),
    start: pointSchema,
    endTick: tick,
    recovery: z.object({ version: z.literal('grenade-lifetime-recovery@1'), source: z.literal('REUSED_ENTITY_ENDPOINT'),
      entityId: z.number().int().positive(), observedEndTick: tick }).strict().optional(),
  }).refine(effect => !effect.recovery || effect.recovery.observedEndTick === effect.endTick)).max(8192),
});

type Point = z.infer<typeof pointSchema>;
type Grenades = z.infer<typeof replayGrenadesSchema>;
type Flight = Grenades['flights'][number];
type Effect = Grenades['effects'][number];

const projectileKinds = new Map<string, Flight['kind']>([
  ['CFlashbangProjectile', 'FLASH'], ['CHEGrenadeProjectile', 'HE'],
  ['CSmokeGrenadeProjectile', 'SMOKE'], ['CMolotovProjectile', 'FIRE'],
  ['CDecoyProjectile', 'DECOY'],
]);
const lifecycle = new Map<string, { kind: Flight['kind']; phase: 'start' | 'end' | 'impact' }>([
  ['flashbang_detonate', { kind: 'FLASH', phase: 'impact' }],
  ['hegrenade_detonate', { kind: 'HE', phase: 'impact' }],
  ['smokegrenade_detonate', { kind: 'SMOKE', phase: 'start' }],
  ['smokegrenade_expired', { kind: 'SMOKE', phase: 'end' }],
  ['inferno_startburn', { kind: 'FIRE', phase: 'start' }],
  ['inferno_expire', { kind: 'FIRE', phase: 'end' }],
  ['inferno_extinguish', { kind: 'FIRE', phase: 'end' }],
  ['decoy_started', { kind: 'DECOY', phase: 'start' }],
  ['decoy_detonate', { kind: 'DECOY', phase: 'end' }],
]);

function position(row: UnknownRow): Point | null {
  const point = pointSchema.safeParse([row.tick, row.x, row.y, row.z]);
  return point.success ? point.data : null;
}

function entity(kind: Flight['kind'], value: unknown): string | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? kind + ':' + value : null;
}

function readLifecycle(rows: UnknownRow[], readDirectEffects: boolean) {
  const effects: Effect[] = [];
  const impacts = new Map<string, number[]>();
  const starts = new Map<string, { point: Point; owner: string | null; earlier: Set<string>; ambiguous: boolean }>();
  const endpoint = (point: Point, owner: string | null) => JSON.stringify([owner, ...point.slice(1)]);
  const timed = rows.filter(row => typeof row.tick === 'number').sort((a, b) => Number(a.tick) - Number(b.tick));
  for (const row of timed) {
    const event = typeof row.event_name === 'string' ? lifecycle.get(row.event_name) : undefined;
    const eventTick = tick.safeParse(row.tick);
    if (!event || !eventTick.success) continue;
    const { kind, phase } = event;
    const key = entity(kind, row.entityid);
    if (!key) continue;
    // Inferno has a separate entity ID from the flying projectile.
    if (phase !== 'end' && kind !== 'FIRE') {
      const times = impacts.get(key) ?? [];
      times.push(eventTick.data);
      impacts.set(key, times);
    }
    if (!readDirectEffects || kind === 'FLASH' || kind === 'HE') continue;
    if (row.event_name === 'inferno_extinguish') {
      const active = starts.get(key);
      const end = position(row);
      if (active && active.point[0] < eventTick.data && !active.ambiguous && end
        && (typeof row.user_steamid !== 'string' || row.user_steamid === active.owner)) {
        const signature = endpoint(end, active.owner);
        if (signature === endpoint(active.point, active.owner) && !active.earlier.has(signature)) {
          effects.push({ kind, start: active.point, endTick: eventTick.data });
          starts.delete(key);
        }
      }
      continue;
    }
    const owner = typeof row.user_steamid === 'string' ? row.user_steamid : null;
    // The native inferno lifecycle identifies the entity and its origin, with no thrower field.
    if (kind !== 'FIRE' && owner === null) continue;
    if (phase === 'start') {
      const point = position(row);
      const previous = starts.get(key);
      if (!point) { starts.delete(key); continue; }
      if (!previous) {
        starts.set(key, { point, owner, earlier: new Set(), ambiguous: false });
      } else {
        const previousEndpoint = endpoint(previous.point, previous.owner);
        const nextEndpoint = endpoint(point, owner);
        if (previous.point[0] === point[0] && previousEndpoint === nextEndpoint) continue;
        // An unchanged slot can have an unmatched start from an old entity.
        // The recorded end must distinguish the latest start from all older candidates.
        if (previous.earlier.size < 16) previous.earlier.add(previousEndpoint);
        starts.set(key, { point, owner, earlier: previous.earlier,
          ambiguous: previous.ambiguous || previous.point[0] === point[0] || previous.earlier.size >= 16 });
      }
    } else if (phase === 'end') {
      const start = starts.get(key);
      starts.delete(key);
      if (start && start.owner === owner && start.point[0] < eventTick.data && !start.ambiguous) {
        if (start.earlier.size === 0 && owner !== null) {
          effects.push({ kind, start: start.point, endTick: eventTick.data });
          continue;
        }
        const end = position(row);
        const signature = endpoint(start.point, start.owner);
        if (end && endpoint(end, owner) === signature && !start.earlier.has(signature)) {
          if (start.earlier.size === 0) {
            effects.push({ kind, start: start.point, endTick: eventTick.data });
            continue;
          }
          effects.push({ kind, start: start.point, endTick: eventTick.data,
            recovery: { version: 'grenade-lifetime-recovery@1', source: 'REUSED_ENTITY_ENDPOINT',
              entityId: Number(row.entityid), observedEndTick: eventTick.data } });
        }
      }
    }
  }
  return { effects, impacts };
}

function appendFlight(flights: Flight[], kind: Flight['kind'], rows: Point[], tickRate: number, impact?: number) {
  if (rows.length < 2) return;
  let last = rows.length - 1;
  if (impact !== undefined) while (last >= 0 && rows[last]![0] > impact) last--;
  while (last > 0 && rows[last]!.slice(1).every((value, index) => value === rows[last - 1]![index + 1])) last--;
  if (last < 1) return;
  const step = Math.max(1, Math.round(tickRate / 16));
  const points = [rows[0]!];
  for (let index = 1; index < last; index++) {
    if (rows[index]![0] - points.at(-1)![0] >= step) points.push(rows[index]!);
  }
  points.push(rows[last]!);
  if (points.length <= 512) flights.push({ kind, points });
}

function readFlights(rows: UnknownRow[], impacts: Map<string, number[]>, tickRate: number): Flight[] {
  const tracks = new Map<string, Flight>();
  for (const row of rows) {
    const kind = typeof row.grenade_type === 'string' ? projectileKinds.get(row.grenade_type) : undefined;
    const point = position(row);
    const key = kind && entity(kind, row.grenade_entity_id);
    if (!kind || !key || !point) continue;
    const track = tracks.get(key) ?? { kind, points: [] };
    track.points.push(point);
    tracks.set(key, track);
  }

  const flights: Flight[] = [];
  const maxGap = Math.max(1, Math.ceil(tickRate / 8));
  for (const [key, track] of tracks) {
    track.points.sort((a, b) => a[0] - b[0]);
    let segment: Point[] = [];
    const times = impacts.get(key);
    for (const point of track.points) {
      const previous = segment.at(-1);
      if (previous && point[0] - previous[0] > maxGap) {
        appendFlight(flights, track.kind, segment, tickRate, times?.find(time => time >= segment[0]![0]));
        segment = [];
      }
      if (segment.at(-1)?.[0] !== point[0]) segment.push(point);
    }
    if (segment.length > 0) appendFlight(flights, track.kind, segment, tickRate, times?.find(time => time >= segment[0]![0]));
  }
  return flights;
}

function readSmokeRoundResets(events: UnknownRow[], samples: UnknownRow[], rounds: readonly ReplaySamplingRound[]): SmokeRoundReset[] {
  const resetStarts = new Set(events.filter(row => row.event_name === 'round_prestart' || row.event_name === 'round_start').map(row => row.tick));
  const terminal = new Set(events.filter(row => row.event_name === 'round_officially_ended').map(row => row.tick));
  const resets = new Set(rounds.slice(0, -1).filter((round, index) => {
    const next = rounds[index + 1]!;
    return resetStarts.has(round.endTick) && terminal.has(round.endTick)
      && next.ordinal === round.ordinal + 1 && (next.startTick === round.endTick || next.startTick === round.endTick + 1);
  }).map(round => round.endTick));
  if (!resets.size) return [];
  const startsByEntity = new Map<number, UnknownRow[]>();
  const endsByEntity = new Map<number, number[]>();
  for (const row of events) {
    if (typeof row.entityid !== 'number' || typeof row.tick !== 'number') continue;
    if (row.event_name === 'smokegrenade_detonate') {
      const starts = startsByEntity.get(row.entityid) ?? [];
      starts.push(row);
      startsByEntity.set(row.entityid, starts);
    } else if (row.event_name === 'smokegrenade_expired') {
      const ends = endsByEntity.get(row.entityid) ?? [];
      ends.push(row.tick);
      endsByEntity.set(row.entityid, ends);
    }
  }
  const nearReset = new Set([...resets].flatMap(tick => [tick - 2, tick - 1, tick, tick + 1]));
  const sampleBySlot = new Map<string, UnknownRow | null>();
  for (const sample of samples) {
    if (sample.grenade_type !== 'CSmokeGrenadeProjectile' || typeof sample.tick !== 'number' || !nearReset.has(sample.tick)) continue;
    const key = `${sample.grenade_entity_id}:${sample.tick}`;
    sampleBySlot.set(key, sampleBySlot.has(key) ? null : sample);
  }
  const observed: SmokeRoundReset[] = [];
  for (const [entityId, starts] of startsByEntity) {
    for (const start of starts) {
      const point = position(start);
      if (!point || typeof start.user_steamid !== 'string') continue;
      const round = rounds.find(row => row.freezeEndTick !== null && row.freezeEndTick <= point[0] && point[0] < row.endTick);
      if (!round || !resets.has(round.endTick) || point[0] >= round.endTick - 2
        || starts.some(other => other !== start && Number(other.tick) > point[0] && Number(other.tick) <= round.endTick)
        || endsByEntity.get(entityId)?.some(tick => tick > point[0] && tick <= round.endTick + 1)) continue;
      const before = sampleBySlot.get(`${entityId}:${round.endTick - 2}`);
      const last = sampleBySlot.get(`${entityId}:${round.endTick - 1}`);
      if (!before || !last || before.steamid !== start.user_steamid || last.steamid !== start.user_steamid
        || sampleBySlot.has(`${entityId}:${round.endTick}`) || sampleBySlot.has(`${entityId}:${round.endTick + 1}`)) continue;
      const previousPosition = position(before);
      const lastPosition = position(last);
      if (!previousPosition || !lastPosition || !lastPosition.slice(1).every((value, i) => value === previousPosition[i + 1])
        || Math.hypot(lastPosition[1] - point[1], lastPosition[2] - point[2], lastPosition[3] - point[3]) > smokeResetOriginTolerance) continue;
      const evidence = smokeRoundResetSchema.safeParse({ entityId, playerId: start.user_steamid, startTick: point[0],
        lastObservedTick: lastPosition[0], resetTick: round.endTick, position: lastPosition.slice(1) });
      if (evidence.success) observed.push(evidence.data);
    }
  }
  return observed.length <= 512 ? observed : [];
}

function readProjectileOwners(events: readonly UnknownRow[], samples: readonly UnknownRow[]): ReplayProjectileOwner[] {
  const targets = new Map<string, { event: UnknownRow; kind: ReplayProjectileOwner['kind']; tick: number } | null>();
  const expectedSamples = new Set<string>();
  for (const event of events) {
    const type = typeof event.event_name === 'string' ? lifecycle.get(event.event_name) : undefined;
    if (!type || type.phase === 'end' || type.kind === 'FIRE' || typeof event.tick !== 'number'
      || (typeof event.user_steamid === 'string' && /^7656119\d{10}$/u.test(event.user_steamid))) continue;
    const object = entity(type.kind, event.entityid);
    if (!object) continue;
    const target = `${object}:${event.tick}`;
    targets.set(target, targets.has(target) ? null : { event, kind: type.kind, tick: event.tick });
    for (const offset of [-2, -1, 0]) expectedSamples.add(`${object}:${event.tick + offset}`);
  }
  const observed = new Map<string, UnknownRow | null>();
  for (const sample of samples) {
    const kind = typeof sample.grenade_type === 'string' ? projectileKinds.get(sample.grenade_type) : undefined;
    const object = kind && entity(kind, sample.grenade_entity_id);
    if (!object || typeof sample.tick !== 'number') continue;
    const key = `${object}:${sample.tick}`;
    if (expectedSamples.has(key)) observed.set(key, observed.has(key) ? null : sample);
  }
  const result: ReplayProjectileOwner[] = [];
  for (const target of targets.values()) {
    if (!target || result.length === 512) continue;
    const { event, kind, tick } = target;
    const object = entity(kind, event.entityid);
    const at = (atTick: number) => observed.get(`${object}:${atTick}`);
    const boundary = at(tick) === undefined ? tick - 1 : tick;
    const pair = [at(boundary - 1), at(boundary)];
    const proof = replayProjectileOwnerSchema.safeParse({ kind, entityId: event.entityid, detonationTick: tick,
      observations: pair.map(row => ({ tick: row?.tick, actorId: row?.steamid, position: row && position(row)?.slice(1) })),
    });
    if (proof.success) result.push(proof.data);
  }
  return result;
}

export function readReplayGrenades(path: string, parser: DemoParserPort, tickRate: number,
  rounds: readonly ReplaySamplingRound[] = [], readDirectEffects = true): Grenades | undefined {
  let recorded: ReturnType<typeof readLifecycle> | undefined;
  let eventRows: UnknownRow[] = [];
  try {
    const names = parser.listGameEvents(path);
    const selected = [...lifecycle.keys(), ...(rounds.length ? ['round_officially_ended', 'round_prestart', 'round_start'] : [])];
    const available = Array.isArray(names) ? selected.filter(name => names.includes(name)) : [];
    if (available.length) {
      try { eventRows = toRows(parser.parseEvents(path, available)); }
      catch {
        eventRows = available.flatMap(name => {
          try { return toRows(parser.parseEvents(path, [name])); }
          catch { return []; }
        });
      }
      recorded = readLifecycle(eventRows, readDirectEffects);
    }
  } catch {
    // Effects and projectile tracks are independent sources.
  }
  let flights: Flight[] | undefined;
  let smokeRoundResets: SmokeRoundReset[] = [];
  let projectileOwners: ReplayProjectileOwner[] = [];
  try {
    if (parser.parseGrenades) {
      const samples = toRows(parser.parseGrenades(path, [], false));
      flights = readFlights(samples, recorded?.impacts ?? new Map(), tickRate);
      if (rounds.length) smokeRoundResets = readSmokeRoundResets(eventRows, samples, rounds);
      projectileOwners = readProjectileOwners(eventRows, samples);
    }
  } catch {
    // Exact lifecycle intervals are still useful without trajectories.
  }
  return recorded || flights ? replayGrenadesSchema.parse({ effects: recorded?.effects ?? [], flights: flights ?? [],
    ...(projectileOwners.length ? { projectileOwners } : {}),
    ...(smokeRoundResets.length ? { smokeRoundResets } : {}) }) : undefined;
}
