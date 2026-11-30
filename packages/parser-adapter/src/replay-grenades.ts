import { z } from 'zod';
import { toRows, type DemoParserPort, type UnknownRow } from './native-adapter.js';

const tick = z.number().int().nonnegative();
const coordinate = z.number().finite();
const pointSchema = z.tuple([tick, coordinate, coordinate, coordinate]);
export const replayGrenadesSchema = z.object({
  flights: z.array(z.object({
    kind: z.enum(['FLASH', 'HE', 'SMOKE', 'FIRE', 'DECOY']),
    points: z.array(pointSchema).min(2).max(512),
  })).max(8192),
  effects: z.array(z.object({
    kind: z.enum(['SMOKE', 'FIRE', 'DECOY']),
    start: pointSchema,
    endTick: tick,
  })).max(8192),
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

function readLifecycle(rows: UnknownRow[]) {
  const effects: Effect[] = [];
  const impacts = new Map<string, number[]>();
  const starts = new Map<string, { point: Point; owner: string }>();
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
    if (kind === 'FLASH' || kind === 'HE' || typeof row.user_steamid !== 'string') continue;
    if (phase === 'start') {
      const point = position(row);
      if (point && !starts.has(key)) starts.set(key, { point, owner: row.user_steamid });
      else starts.delete(key);
    } else if (phase === 'end') {
      const start = starts.get(key);
      starts.delete(key);
      if (start?.owner === row.user_steamid && start.point[0] < eventTick.data) {
        effects.push({ kind, start: start.point, endTick: eventTick.data });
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

export function readReplayGrenades(path: string, parser: DemoParserPort, tickRate: number): Grenades | undefined {
  if (!parser.parseGrenades) return undefined;
  const names = parser.listGameEvents(path);
  const available = Array.isArray(names) ? [...lifecycle.keys()].filter(name => names.includes(name)) : [];
  const { effects, impacts } = readLifecycle(available.length ? toRows(parser.parseEvents(path, available)) : []);
  const rows = toRows(parser.parseGrenades(path, [], false));
  return replayGrenadesSchema.parse({ effects, flights: readFlights(rows, impacts, tickRate) });
}
