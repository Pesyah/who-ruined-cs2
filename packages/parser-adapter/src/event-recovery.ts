import type { EventField, ObservedRoundBoundaries } from '@who-ruined/match-domain';
import { asBoolean, asInteger, asNumber, asText } from './decoding.js';
import { eventAnchor, inferEventFields, type EventFieldRule, type FieldValue } from './event-field-engine.js';
import { toRows, type DemoParserPort, type UnknownRow } from './native-adapter.js';

export const eventNameAliases = ['event_name', 'event', 'name'];
const steamId = /^7656119\d{10}$/u;
const flashNames = new Set(['player_blind', 'flashbang_detonate']);
const bombNames = new Set(['bomb_planted', 'bomb_begindefuse', 'bomb_defused', 'bomb_exploded']);
const starts = new Set(['round_prestart', 'round_start', 'round_poststart']);
const ends = new Set(['round_end', 'round_officially_ended']);
const edges = new Set([...starts, ...ends, 'round_freeze_end']);
interface EventRow {
  row: UnknownRow;
  rowIndex: number;
  tick: number;
  name: string;
}

function flashOrigin(row: UnknownRow): [number, number, number] | null {
  const [x, y, z] = ['x', 'y', 'z'].map(axis => asNumber(row, [axis]));
  return x != null && y != null && z != null ? [x, y, z] : null;
}

function plantedC4Handle(row: UnknownRow): number | null {
  const value = asInteger(row, ['c4']);
  // The wire field is a short. Preserve the recorded signed representation.
  return value !== null && Number.isSafeInteger(value) && value !== 0 && value !== -1
    && value >= -0x8000 && value < 0xffff ? value : null;
}

export function originalEventField(row: UnknownRow, field: EventField): FieldValue | null {
  switch (field) {
    case 'attackerPlayerId':
      return flashNames.has(asText(row, eventNameAliases) ?? '') && asText(row, eventNameAliases) !== 'player_blind'
        ? asText(row, ['attacker_steamid', 'user_steamid', 'userid_steamid', 'thrower_steamid'])
        : asText(row, ['attacker_steamid']);
    case 'flashOrigin':
      return asText(row, eventNameAliases) === 'flashbang_detonate' ? flashOrigin(row) : null;
    case 'site': return asText(row, ['site']);
    case 'hasKit': return asBoolean(row, ['haskit']);
    case 'healthAfter': return asInteger(row, ['health']);
    case 'healthBefore': return asInteger(row, ['health_before']);
    case 'weaponDefinitionId': return asInteger(row, ['defindex']);
    case 'observedSideNumber': return asInteger(row, ['team', 'team_num']);
    case 'objectId': return bombNames.has(asText(row, eventNameAliases) ?? '') ? plantedC4Handle(row) : null;
  }
}

function flashRule(events: EventRow[]): EventFieldRule {
  const groups = new Map<string, EventRow[]>();
  for (const event of events) {
    if (!flashNames.has(event.name)) continue;
    const entity = asInteger(event.row, ['entityid']);
    if (entity === null || !Number.isSafeInteger(entity) || entity <= 0) continue;
    const key = `${event.tick}:${entity}`;
    const group = groups.get(key) ?? [];
    group.push(event);
    groups.set(key, group);
  }
  return function* (read) {
    for (const group of groups.values()) {
      if (group.length > 16) continue;
      const explosions = group.filter(event => event.name === 'flashbang_detonate');
      if (explosions.length !== 1) continue;
      const explosion = explosions[0]!;
      const blinds = group.filter(event => event.name === 'player_blind');
      const originalOwners = group.map(event => originalEventField(event.row, 'attackerPlayerId')).filter(value => value !== null);
      const unknownOwner = originalOwners.some(owner => typeof owner !== 'string' || !steamId.test(owner));
      // Blocking a hypothesis cannot erase a contradictory native owner in
      // this packet. Those source rows remain independent of the derived slot.
      if (!unknownOwner && new Set(originalOwners).size > 1) {
        const evidence = group.flatMap(event => {
          const value = originalEventField(event.row, 'attackerPlayerId');
          return typeof value === 'string' ? [{ value, roots: [eventAnchor(event.rowIndex)], dependencies: [] }] : [];
        });
        for (const event of group) for (const owner of evidence) {
          yield { rowIndex: event.rowIndex, field: 'attackerPlayerId', value: owner.value, method: 'FLASH_ENTITY_AT_DETONATION', from: [owner] };
        }
        continue;
      }
      const owners = group.flatMap(event => {
        const owner = read(event.rowIndex, 'attackerPlayerId');
        return owner ? [owner] : [];
      });
      for (const event of group) {
        if (unknownOwner && originalEventField(event.row, 'attackerPlayerId') === null) continue;
        for (const owner of owners) {
          if (typeof owner.value !== 'string' || !steamId.test(owner.value)) continue;
          yield { rowIndex: event.rowIndex, field: 'attackerPlayerId', value: owner.value, method: 'FLASH_ENTITY_AT_DETONATION', from: [owner] };
        }
      }
      // A disputed owner must never turn into a match merely because the proof
      // engine has blocked it. Keep the original contradictory claims visible.
      if (new Set(originalOwners).size !== 1) continue;
      const thrower = read(explosion.rowIndex, 'attackerPlayerId');
      const origin = read(explosion.rowIndex, 'flashOrigin');
      if (!thrower || !origin || typeof thrower.value !== 'string' || !steamId.test(thrower.value)) continue;
      for (const blind of blinds) {
        const attacker = read(blind.rowIndex, 'attackerPlayerId');
        if (attacker?.value !== thrower.value) continue;
        yield { rowIndex: blind.rowIndex, field: 'flashOrigin', value: origin.value, method: 'FLASH_ENTITY_AT_DETONATION',
          from: [origin, thrower, attacker] };
      }
    }
  };
}

function plantedBombRule(events: EventRow[], rounds: ObservedRoundBoundaries[]): EventFieldRule {
  const intervals = new Map<number, number>();
  let liveStart: number | undefined;
  for (const event of events) {
    if (!edges.has(event.name)) continue;
    if (ends.has(event.name) && liveStart !== undefined && event.tick > liveStart) intervals.set(liveStart, event.tick);
    liveStart = event.name === 'round_freeze_end' ? event.tick : undefined;
  }
  for (const round of rounds) {
    // Intersect two known bounds when they disagree. Never extend the live window.
    const end = intervals.get(round.freezeEndTick) ?? round.liveEndTick;
    intervals.set(round.freezeEndTick, Math.min(end, round.liveEndTick));
  }
  const windows = [...intervals].sort(([a], [b]) => a - b);
  const bombs = events.filter(event => bombNames.has(event.name));
  const lifecycles: Array<{ linked: EventRow[]; afterTick: number; throughTick: number }> = [];
  let cursor = 0;
  for (const [index, [start, end]] of windows.entries()) {
    const nextStart = windows[index + 1]?.[0];
    const stop = nextStart === undefined ? end : Math.min(end, nextStart - 1);
    const segment: EventRow[] = [];
    while (cursor < bombs.length && bombs[cursor]!.tick <= stop) {
      const event = bombs[cursor++]!;
      if (event.tick > start) segment.push(event);
    }
    const plants = segment.filter(event => event.name === 'bomb_planted');
    const terminals = segment.filter(event => event.name === 'bomb_defused' || event.name === 'bomb_exploded');
    if (plants.length !== 1 || terminals.length > 1) continue;
    const plant = plants[0]!;
    const terminal = terminals[0];
    if (terminal && terminal.tick <= plant.tick) continue;
    const attempts = segment.filter(event => event.name === 'bomb_begindefuse' && event.tick > plant.tick && (!terminal || event.tick < terminal.tick));
    const linked = [plant, ...(terminal ? [terminal] : []), ...attempts];
    const knownEntities = new Set(linked.map(event => plantedC4Handle(event.row)).filter(value => value !== null));
    if (knownEntities.size <= 1) lifecycles.push({ linked, afterTick: start, throughTick: stop });
  }
  return function* (read) {
    for (const { linked, afterTick, throughTick } of lifecycles) {
      const [plant, ...remaining] = linked;
      if (!plant) continue;
      const terminal = remaining.find(event => event.name !== 'bomb_begindefuse');
      const plantedSite = read(plant.rowIndex, 'site');
      const terminalSite = terminal && read(terminal.rowIndex, 'site');
      const method = 'PLANTED_BOMB_LIFECYCLE';
      const scope = {
        value: true, roots: [{ source: 'round-window' as const, afterTick, throughTick }], dependencies: [],
      };
      const observedSites = new Set(linked.map(event => originalEventField(event.row, 'site')).filter(value => value !== null));
      const nativeObject = linked.find(event => plantedC4Handle(event.row) !== null);
      const object = nativeObject && read(nativeObject.rowIndex, 'objectId');
      if (object && observedSites.size <= 1) for (const event of linked) {
        yield { rowIndex: event.rowIndex, field: 'objectId', method, value: object.value, from: [object, scope] };
      }
      if (terminalSite && typeof terminalSite.value === 'string' && terminalSite.value.length <= 64) {
        yield { rowIndex: plant.rowIndex, field: 'site', method, value: terminalSite.value, from: [terminalSite, scope] };
      }
      if (!plantedSite || typeof plantedSite.value !== 'string' || plantedSite.value.length > 64) continue;
      for (const event of remaining) {
        yield { rowIndex: event.rowIndex, field: 'site', method, value: plantedSite.value,
          from: [plantedSite, scope, { value: true, roots: [eventAnchor(plant.rowIndex)], dependencies: [] }] };
      }
    }
  };
}

function readDefuserRule(events: EventRow[], path: string, parser: DemoParserPort): EventFieldRule | undefined {
  const completions = events.filter(event => event.name === 'bomb_defused' && event.tick > 0 && asBoolean(event.row, ['haskit']) === null);
  if (!completions.length || completions.length > 128) return undefined;
  const ticks = [...new Set(completions.flatMap(event => [event.tick - 1, event.tick]))].sort((a, b) => a - b);
  const observations = new Map<string, UnknownRow[]>();
  try {
    for (const row of toRows(parser.parseTicks(path, ['team_num', 'is_alive', 'has_defuser', 'is_defusing'], ticks))) {
      const key = `${asText(row, ['steamid', 'steam_id'])}:${asInteger(row, ['tick'])}`;
      const group = observations.get(key) ?? [];
      group.push(row);
      observations.set(key, group);
    }
  } catch {
    return undefined;
  }
  return function* () {
    for (const event of completions) {
      const playerId = asText(event.row, ['user_steamid', 'userid_steamid']);
      if (!playerId || !steamId.test(playerId)) continue;
      const before = observations.get(`${playerId}:${event.tick - 1}`);
      const after = observations.get(`${playerId}:${event.tick}`);
      if (before?.length !== 1 || after?.length !== 1) continue;
      const [left, right] = [before[0]!, after[0]!];
      const kit = asBoolean(left, ['has_defuser']);
      if (kit === null || asBoolean(right, ['has_defuser']) !== kit
        || [left, right].some(row => asInteger(row, ['team_num']) !== 3 || asBoolean(row, ['is_alive']) !== true)
        || asBoolean(left, ['is_defusing']) !== true || asBoolean(right, ['is_defusing']) !== false) continue;
      yield { rowIndex: event.rowIndex, field: 'hasKit', method: 'DEFUSER_ENTITY_TRANSITION', value: kit,
        from: [{ value: kit, dependencies: [], roots: [eventAnchor(event.rowIndex), ...[event.tick - 1, event.tick].map(tick => ({
          source: 'defuser' as const, tick, playerId,
        }))] }] };
    }
  };
}

export function recoverEventFields(
  rows: UnknownRow[], rounds: ObservedRoundBoundaries[], unread: string[], path: string, parser: DemoParserPort,
  stateRules: EventFieldRule[] = [],
) {
  const events = rows.flatMap((row, rowIndex): EventRow[] => {
    const name = asText(row, eventNameAliases);
    const tick = asInteger(row, ['tick']);
    return name && tick !== null && Number.isSafeInteger(tick) && tick >= 0
      && (flashNames.has(name) || bombNames.has(name) || edges.has(name)) ? [{ row, rowIndex, tick, name }] : [];
  }).sort((a, b) => a.tick - b.tick || a.rowIndex - b.rowIndex);
  const rules: EventFieldRule[] = [];
  if (!unread.some(name => flashNames.has(name))) rules.push(flashRule(events));
  if (!unread.some(name => bombNames.has(name))) rules.push(plantedBombRule(events, rounds));
  const kitRule = readDefuserRule(events, path, parser);
  if (kitRule) rules.push(kitRule);
  return inferEventFields((rowIndex, field) => originalEventField(rows[rowIndex]!, field), [...rules, ...stateRules]);
}
