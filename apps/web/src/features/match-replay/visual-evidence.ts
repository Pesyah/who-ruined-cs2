import type { MatchData, ReplayMetadata, ReplayRadarCalibration, ReplayRadarLayer, ReplayRoundArtifact, ReplayRoundVisuals } from '@who-ruined/contracts';
import { isOnRadarLayer, worldToRadar } from './geometry.js';
import { countReplayEventsAtTick } from './playback.js';
import { boundReplayEvents } from './tactical-events.js';

type HealthChange = { tick: number; hp: number | null };
type Exposure = { tick: number; end: number };
type Loadout = { tick: number; hp: number | null; inventory: string[] | null; active: string | null };
type Effect = ReplayRoundVisuals['effects'][number];
type Position = { x: number; y: number };

function add<T>(index: Map<number, T[]>, key: number, item: T): void {
  const items = index.get(key);
  if (items) items.push(item);
  else index.set(key, [item]);
}

function latest<T extends { tick: number }>(items: readonly T[] | undefined, tick: number): T | undefined {
  return items?.[countReplayEventsAtTick(items, tick) - 1];
}

export function replayPlayerEvidence(match: MatchData | undefined, round: ReplayRoundArtifact, players: ReplayMetadata['players'], visuals: ReplayRoundVisuals | null) {
  const index = new Map(players.map((player, i) => [player.id, i]));
  const changes = new Map<number, HealthChange[]>();
  const flashes = new Map<number, Exposure[]>();
  const loadouts = new Map<number, Loadout[]>();
  const startingInventory = new Map<number, string[] | null>();
  const effects = [...(visuals?.effects ?? [])];
  const fireStarts = new Map<number, { start: Effect['start']; actor: string | null }>();

  for (const [tick, player, hp, inventory, active] of visuals?.loadouts ?? []) {
    add(loadouts, player, { tick, hp, inventory, active });
  }
  for (const samples of loadouts.values()) samples.sort((a, b) => a.tick - b.tick);
  for (const event of boundReplayEvents(match, round)) {
    const player = event.targetId !== null ? index.get(event.targetId) : undefined;
    if (player !== undefined && (event.kind === 'PLAYER_HURT' || event.kind === 'PLAYER_DEATH')) {
      const value = event.attrs.healthAfter;
      const hp = event.kind === 'PLAYER_HURT' && typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100
        ? value : null;
      add(changes, player, { tick: event.tick, hp });
    }
    const blind = event.attrs.blindDuration;
    const blindObserved = event.kind === 'PLAYER_BLIND' || (event.kind === 'PLAYER_FLASH_STATE' && event.recovery?.method === 'ADJACENT_FLASH_TICKS');
    if (blindObserved && player !== undefined
      && typeof blind === 'number' && Number.isFinite(blind) && blind > 0) {
      add(flashes, player, { tick: event.tick, end: event.tick + round.tickRate * blind });
    }
    const { inventory } = event.attrs;
    if (event.kind === 'ECONOMY_SNAPSHOT' && event.tick === round.round.freezeEndTick
      && event.actorId && Array.isArray(inventory)) {
      const actor = index.get(event.actorId);
      if (actor !== undefined) startingInventory.set(actor, startingInventory.has(actor) ? null : inventory);
    }
    const { entityId, x, y, z } = event.attrs;
    if (typeof entityId !== 'number') continue;
    if (event.kind === 'INFERNO_START' && typeof x === 'number' && typeof y === 'number' && typeof z === 'number') {
      fireStarts.set(entityId, { start: [event.tick, x, y, z], actor: event.actorId });
    }
    if (event.kind === 'INFERNO_EXPIRE') {
      const fire = fireStarts.get(entityId);
      fireStarts.delete(entityId);
      if (fire && fire.actor === event.actorId && fire.start[0] < event.tick
        && !effects.some(effect => effect.kind === 'FIRE' && effect.start[0] === fire.start[0] &&
          effect.start.slice(1).every((value, i) => value === fire.start[i + 1]))) {
        effects.push({ kind: 'FIRE', start: fire.start, endTick: event.tick });
      }
    }
  }

  return {
    effects,
    playerAt(player: number, tick: number) {
      const loadout = latest(loadouts.get(player), tick);
      const change = latest(changes.get(player), tick);
      const current = loadout && tick - loadout.tick <= Math.ceil(round.tickRate / round.sampleRateHz) * 1.5 ? loadout : undefined;
      let blindRatio = 0;
      let blindEnd = 0;
      for (const exposure of flashes.get(player) ?? []) {
        if (exposure.tick > tick) break;
        if (exposure.end <= tick || exposure.end < blindEnd) continue;
        blindEnd = exposure.end;
        blindRatio = (exposure.end - tick) / (exposure.end - exposure.tick);
      }
      return {
        hp: change && (!loadout || change.tick >= loadout.tick) ? change.hp : current?.hp ?? null,
        inventory: current?.inventory ?? (tick === round.round.freezeEndTick ? startingInventory.get(player) ?? null : null),
        active: current?.active ?? null,
        blindRatio,
      };
    },
  };
}

export function projectGrenadeVisuals(
  flights: ReplayRoundVisuals['flights'],
  effects: Effect[],
  calibration: ReplayRadarCalibration,
  layer: ReplayRadarLayer,
) {
  const point = (x: number, y: number, z: number): Position | null => {
    if (!isOnRadarLayer(z, layer, calibration.layers.length > 1)) return null;
    const position = worldToRadar(calibration, x, y);
    return position.x >= 0 && position.x <= 1 && position.y >= 0 && position.y <= 1 ? position : null;
  };
  return {
    flights: flights.map(({ kind, points }) => ({
      kind,
      startTick: points[0]![0],
      endTick: points.at(-1)![0],
      points: points.map(([tick, x, y, z]) => ({ tick, position: point(x, y, z) })),
    })),
    effects: effects.flatMap(({ kind, start, endTick }) => {
      const position = point(start[1], start[2], start[3]);
      return position ? [{ kind, tick: start[0], endTick, position }] : [];
    }),
  };
}

export function flightTrailAt(
  flight: ReturnType<typeof projectGrenadeVisuals>['flights'][number], tick: number, tickRate: number,
) {
  const tail = tickRate * 3;
  if (tick < flight.startTick || tick >= flight.endTick + tail) return [];
  const end = countReplayEventsAtTick(flight.points, tick);
  const segments: { start: Position; end: Position; alpha: number }[] = [];
  for (let i = Math.max(1, countReplayEventsAtTick(flight.points, tick - tail)); i < end; i++) {
    const start = flight.points[i - 1]!.position;
    const point = flight.points[i]!;
    if (start && point.position) segments.push({ start, end: point.position, alpha: 1 - (tick - point.tick) / tail });
  }
  return segments;
}
