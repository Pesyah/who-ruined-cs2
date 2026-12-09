import { isDeathState } from '@who-ruined/contracts';
import type { MatchData, MatchEvent, ReplayMetadata, ReplayRadarCalibration, ReplayRadarLayer, ReplayRoundArtifact, ReplayRoundVisuals } from '@who-ruined/contracts';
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
  return projectPlayerEvidence(boundReplayEvents(match, round), round, players, visuals);
}

export function projectPlayerEvidence(events: readonly MatchEvent[], round: ReplayRoundArtifact, players: ReplayMetadata['players'], visuals: ReplayRoundVisuals | null) {
  const index = new Map(players.map((player, i) => [player.id, i]));
  const changes = new Map<number, HealthChange[]>();
  const life = new Map<number, { tick: number; alive: boolean }[]>();
  const flashes = new Map<number, Exposure[]>();
  const loadouts = new Map<number, Loadout[]>();
  const startingInventory = new Map<number, string[] | null>();
  const effects = [...visuals?.effects ?? [], ...(visuals?.continuingEffects ?? []).map(effect => ({
    kind: effect.kind, start: effect.start, endTick: effect.observedEndTick
      ?? (effect.activeThroughTick === undefined ? Infinity : effect.activeThroughTick + 1),
  }))];
  for (const [tick, player, hp, inventory, active] of visuals?.loadouts ?? []) {
    add(loadouts, player, { tick, hp, inventory, active });
  }
  for (const samples of loadouts.values()) samples.sort((a, b) => a.tick - b.tick);
  for (const event of events) {
    const target = event.targetId ?? event.localParticipants?.targetId;
    const actor = event.actorId ?? event.localParticipants?.actorId;
    const player = target === undefined ? undefined : index.get(target);
    const death = isDeathState(event.kind) || event.kind === 'PLAYER_DEATH_NONLIVE' && event.context?.phase === 'POST_ROUND';
    const spawn = event.kind === 'PLAYER_SPAWN';
    const participant = spawn && player === undefined && actor !== undefined ? index.get(actor) : player;
    if (participant !== undefined && (spawn || death || (event.kind === 'PLAYER_LIFE_STATE' && typeof event.attrs.alive === 'boolean'))) {
      add(life, participant, { tick: event.tick, alive: spawn || !death && event.attrs.alive === true });
    }
    if (player !== undefined && event.kind === 'PLAYER_HURT') {
      const value = event.attrs.healthAfter;
      const hp = typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100 ? value : null;
      if (hp !== null || event.attrs.rawHealthDamage !== 0) add(changes, player, { tick: event.tick, hp });
    }
    const blind = event.attrs.blindDuration;
    const blindObserved = event.kind === 'PLAYER_BLIND' || event.kind === 'PLAYER_FLASH_STATE';
    if (blindObserved && player !== undefined
      && typeof blind === 'number' && Number.isFinite(blind) && blind > 0) {
      add(flashes, player, { tick: event.tick, end: event.tick + round.tickRate * blind });
    }
    const { inventory } = event.attrs;
    if (event.kind === 'ECONOMY_SNAPSHOT' && event.tick === round.round.freezeEndTick
      && actor !== undefined && Array.isArray(inventory)) {
      const playerIndex = index.get(actor);
      if (playerIndex !== undefined) startingInventory.set(playerIndex, startingInventory.has(playerIndex) ? null : inventory);
    }
  }

  return {
    effects,
    hasStartingInventory: [...startingInventory.values()].some(inventory => inventory !== null),
    observedLifeAt(player: number, tick: number, frameTick: number) {
      const transition = latest(life.get(player), tick);
      return transition && (!transition.alive || transition.tick >= frameTick) ? transition.alive : undefined;
    },
    playerAt(player: number, tick: number) {
      const transition = latest(life.get(player), tick);
      if (transition?.alive === false) return { hp: 0, inventory: null, active: null, blindRatio: 0 };
      const loadout = latest(loadouts.get(player), tick);
      const change = latest(changes.get(player), tick);
      const lifeStart = transition?.tick ?? round.round.startTick;
      const current = loadout && loadout.tick >= lifeStart
        && tick - loadout.tick <= Math.ceil(round.tickRate / round.sampleRateHz) * 1.5 ? loadout : undefined;
      let blindRatio = 0;
      let blindEnd = 0;
      for (const exposure of flashes.get(player) ?? []) {
        if (exposure.tick > tick) break;
        if (exposure.tick < lifeStart || exposure.end <= tick || exposure.end < blindEnd) continue;
        blindEnd = exposure.end;
        blindRatio = (exposure.end - tick) / (exposure.end - exposure.tick);
      }
      return {
        hp: change && change.tick >= lifeStart && (!loadout || change.tick >= loadout.tick)
          ? change.hp ?? (change.tick === current?.tick ? current.hp : null) : current?.hp ?? null,
        inventory: (tick === round.round.freezeEndTick ? startingInventory.get(player) : null) ?? current?.inventory ?? null,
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
