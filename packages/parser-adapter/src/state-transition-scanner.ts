import { deriveTickRate, type NormalizationInput, type ObservedRoundBoundaries, type ServerCounterEvidence, type StateReconstruction, type StateTransition } from '@who-ruined/match-domain';
import { asBoolean, asInteger, asNumber, asText } from './decoding.js';
import { eventNameAliases } from './event-recovery.js';
import { toRows, type DemoParserPort, type UnknownRow } from './native-adapter.js';
import { findCounterDiscrepancies } from './server-counter-evidence.js';

const maxCoarseTicks = 5000;
const maxFineTicks = 4800;
const maxPublished = 2000;
const maxDemoTick = 512_000;
const basic = ['entity_id', 'team_num', 'health', 'armor_value', 'is_alive', 'deaths_total'];
const props = [...basic, 'active_weapon', 'active_weapon_ammo', 'item_def_idx', 'inventory', 'flash_duration', 'is_defusing', 'is_scoped'];
const pawnHandleProp = 'CCSPlayerController.m_hPawn';
const observedWeaponProps = ['active_weapon_name', pawnHandleProp];
const steamId = /^7656119\d{10}$/u;
type Field = StateTransition['field'];
type Value = StateTransition['before'];
type Frame = {
  playerId: string; pawnId: number; side: number; tick: number;
  item?: number; itemName?: string; pawnHandle?: number; deaths?: number; kills?: number; values: Partial<Record<Field, Value>>;
};
type Frames = Map<number, Map<string, Frame | null>>;
type Span = { start: number; end: number };
type Changes = { row: StateTransition; item?: number };
type Coverage = { covers: (span: StateTransition) => boolean; coversFire: (playerId: string, tick: number) => boolean };
export interface StateScan {
  report: StateReconstruction;
  /** Adjacent samples for missing events, including source transitions covered by an optional stream. */
  exact: Changes[];
  coverage: Coverage;
  killChanges: ServerCounterEvidence['killChanges'];
}

const originalNames: Record<Field, readonly string[]> = {
  HEALTH: ['player_hurt', 'player_death', 'player_spawn'],
  ARMOR: ['player_hurt', 'player_death', 'player_spawn', 'item_pickup', 'item_purchase'],
  ALIVE: ['player_death', 'player_spawn'],
  CLIP_AMMO: ['weapon_fire', 'weapon_reload', 'item_pickup'],
  ACTIVE_WEAPON: ['item_equip', 'player_spawn', 'player_death'],
  INVENTORY: ['item_pickup', 'item_drop', 'item_purchase', 'player_spawn', 'player_death'],
  FLASH_PROPERTY: ['player_blind'],
  DEFUSING: ['bomb_begindefuse', 'bomb_abortdefuse', 'bomb_defused', 'bomb_exploded'],
  SCOPED: ['weapon_zoom'],
};

function windows(rows: readonly UnknownRow[], observed: readonly ObservedRoundBoundaries[]): Span[] {
  const freezes = new Set<number>();
  const ends = new Set<number>();
  for (const row of rows) {
    const name = asText(row, eventNameAliases);
    const tick = asInteger(row, ['tick']);
    if (tick === null || tick < 0 || !Number.isSafeInteger(tick)) continue;
    if (name === 'round_freeze_end') freezes.add(tick);
    if (name === 'round_end' || name === 'round_officially_ended') ends.add(tick);
  }
  const verified = new Map(observed.map(round => [round.freezeEndTick, round.liveEndTick]));
  const starts = [...new Set([...freezes, ...verified.keys()])].sort((a, b) => a - b);
  const stops = [...ends].sort((a, b) => a - b);
  let endIndex = 0;
  return starts.flatMap((start, index) => {
    while (stops[endIndex] !== undefined && stops[endIndex]! <= start) endIndex++;
    const next = starts[index + 1] ?? Infinity;
    const end = verified.get(start) ?? stops[endIndex];
    return end !== undefined && end > start && end < next ? [{ start, end }] : [];
  });
}

const validId = (id: string | null): id is string => id !== null && steamId.test(id);

function nativeCoverage(rows: readonly UnknownRow[], actions: NonNullable<NormalizationInput['recordedActions']>): Coverage {
  const byActor = new Map<string, number[]>();
  const key = (kind: string, id: string | null) => `${kind}:${id ?? ''}`;
  const add = (kind: string, id: string | null, tick: number) => {
    const k = key(kind, id);
    const list = byActor.get(k);
    if (list) list.push(tick);
    else byActor.set(k, [tick]);
  };
  const kinds = new Set(Object.values(originalNames).flat());
  for (const row of rows) {
    const kind = asText(row, eventNameAliases);
    const tick = asInteger(row, ['tick']);
    if (!kind || !kinds.has(kind) || tick === null) continue;
    const id = asText(row, ['user_steamid', 'victim_steamid']);
    add(kind, validId(id) && kind !== 'bomb_exploded' ? id : null, tick);
    if (kind === 'item_equip' && (asInteger(row, ['defindex']) ?? 0) <= 0) add('untyped_equip', validId(id) ? id : null, tick);
    if (kind === 'player_hurt' && asInteger(row, ['health']) === 0) add('fatal_hurt', validId(id) ? id : null, tick);
    if (kind === 'player_hurt' && !validId(asText(row, ['attacker_steamid']))) add('unattributed_hurt', validId(id) ? id : null, tick);
  }
  for (const action of actions) add(action.eventName, action.playerId, action.tick);
  for (const list of byActor.values()) list.sort((a, b) => a - b);
  const has = (kind: string, id: string | null, start: number, end: number) => {
    const ticks = byActor.get(key(kind, id));
    if (!ticks) return false;
    let left = 0;
    let right = ticks.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (ticks[mid]! < start) left = mid + 1;
      else right = mid;
    }
    return ticks[left] !== undefined && ticks[left]! <= end;
  };
  return {
    covers: row => {
      const start = row.afterTick;
      const end = row.throughTick + 1;
      // A reported spawn is unrelated to a measured alive-to-dead transition, and vice versa.
      const names = row.field === 'ALIVE' ? [row.after === true ? 'player_spawn' : 'player_death'] : originalNames[row.field];
      if (row.field === 'ACTIVE_WEAPON' && row.equippedDefinitionId !== undefined
        && (has('untyped_equip', row.playerId, row.throughTick, row.throughTick)
          || has('untyped_equip', null, row.throughTick, row.throughTick))) return false;
      if (row.field === 'HEALTH' && has('unattributed_hurt', row.playerId, row.throughTick, row.throughTick)) return false;
      if (row.field === 'HEALTH' && row.after === 0 && has('fatal_hurt', row.playerId, row.throughTick, row.throughTick)
        && !has('player_death', row.playerId, start, end)) return false;
      return names.some(kind => has(kind, row.playerId, start, end) || has(kind, null, start, end));
    },
    coversFire: (id, tick) => has('weapon_fire', id, tick, tick) || has('weapon_fire', null, tick, tick),
  };
}

function sample(parser: DemoParserPort, path: string, ticks: number[], fields: string[]): Frames {
  const frames: Frames = new Map();
  const requested = new Set(ticks);
  const parsed = parser.parseTicks(path, fields, ticks);
  // These rows stay in the child. Read the selected primitives without copying
  // the native arrays of player state into their JSON transport representation.
  const rows: unknown[] = Array.isArray(parsed) ? parsed : toRows(parsed);
  for (const candidate of rows) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const row = candidate as UnknownRow;
    const tick = asInteger(row, ['tick']);
    const playerId = asText(row, ['steamid', 'steam_id']);
    if (tick === null || !requested.has(tick) || !validId(playerId)) continue;
    const atTick = frames.get(tick) ?? new Map<string, Frame | null>();
    frames.set(tick, atTick);
    const pawnId = asInteger(row, ['entity_id']);
    const side = asInteger(row, ['team_num']);
    if (atTick.has(playerId) || pawnId === null || pawnId <= 0 || (side !== 2 && side !== 3)) {
      atTick.set(playerId, null);
      continue;
    }
    const values: Frame['values'] = {};
    for (const [field, alias] of [['HEALTH', 'health'], ['ARMOR', 'armor_value'], ['CLIP_AMMO', 'active_weapon_ammo'],
      ['ACTIVE_WEAPON', 'active_weapon'], ['FLASH_PROPERTY', 'flash_duration']] as const) {
      const value = asNumber(row, [alias]);
      if (value !== null && value >= 0 && (field !== 'ACTIVE_WEAPON' || (Number.isSafeInteger(value) && value > 0 && value !== 0xffffffff))) values[field] = value;
    }
    for (const [field, alias] of [['ALIVE', 'is_alive'], ['DEFUSING', 'is_defusing'], ['SCOPED', 'is_scoped']] as const) {
      const value = asBoolean(row, [alias]);
      if (value !== null) values[field] = value;
    }
    if (Array.isArray(row.inventory) && row.inventory.length <= 32
      && row.inventory.every(item => typeof item === 'string' && item.length <= 64)) values.INVENTORY = [...row.inventory as string[]].sort();
    const item = asInteger(row, ['item_def_idx']);
    const itemName = asText(row, ['active_weapon_name']);
    const pawnHandle = asInteger(row, [pawnHandleProp]);
    const deaths = asInteger(row, ['deaths_total']);
    const kills = asInteger(row, ['kills_total']);
    atTick.set(playerId, {
      playerId, pawnId, side, tick, values,
      ...(item !== null && item > 0 && item <= 65535 ? { item } : {}),
      ...(itemName && itemName.length <= 64 ? { itemName } : {}),
      ...(pawnHandle !== null && pawnHandle > 0 && pawnHandle < 0xffffff ? { pawnHandle } : {}),
      ...(deaths !== null && deaths >= 0 ? { deaths } : {}),
      ...(kills !== null && kills >= 0 && Number.isSafeInteger(kills) ? { kills } : {}),
    });
  }
  return frames;
}

function* changes(before: Frame, after: Frame): Iterable<Changes> {
  if (before.pawnId !== after.pawnId || before.side !== after.side) return;
  const generationChanged = before.pawnHandle !== undefined && after.pawnHandle !== undefined && before.pawnHandle !== after.pawnHandle;
  for (const field of Object.keys(before.values) as Field[]) {
    const left = before.values[field];
    const right = after.values[field];
    if (left === undefined || right === undefined || (Array.isArray(left) ? JSON.stringify(left) === JSON.stringify(right) : left === right)) continue;
    const handle = before.values.ACTIVE_WEAPON;
    if (field === 'CLIP_AMMO' && (typeof handle !== 'number' || handle !== after.values.ACTIVE_WEAPON || before.item !== after.item)) continue;
    const { playerId, pawnId } = after;
    const adjacent = after.tick === before.tick + 1;
    const verifiedDeath = field === 'ALIVE' && left === true && right === false && adjacent && after.values.HEALTH === 0
      && before.deaths !== undefined && after.deaths !== undefined && after.deaths === before.deaths + 1
      ? { before: before.deaths, after: after.deaths } : undefined;
    // A generation change invalidates comparisons of the pawn fields. A death
    // can still be established by the stable controller and its independent D counter.
    if (generationChanged && !verifiedDeath) continue;
    yield { row: {
      id: `s:${playerId}:${field}:${before.tick}:${after.tick}`,
      playerId, pawnId, field, before: left, after: right,
      ...(field === 'CLIP_AMMO' && typeof handle === 'number' ? { weaponHandle: handle } : {}),
      ...(field === 'ACTIVE_WEAPON' && adjacent && after.item !== undefined && after.item <= 65535
        ? { equippedDefinitionId: after.item, ...(after.itemName ? { equippedName: after.itemName } : {}) } : {}),
      ...(verifiedDeath ? { deathCounter: verifiedDeath } : {}),
      afterTick: before.tick, throughTick: after.tick,
      certainty: adjacent ? 'EXACT_TICK' : 'BOUNDED_INTERVAL',
      source: 'DEMOPARSER_ENTITY_SNAPSHOTS',
    }, ...(after.item !== undefined ? { item: after.item } : {}) };
  }
}

const healthLoss = (row: StateTransition) => row.field === 'HEALTH'
  && typeof row.before === 'number' && typeof row.after === 'number' && row.before > row.after;
const priority = (row: StateTransition) => row.field === 'ALIVE' || row.field === 'HEALTH' ? 0
  : row.field === 'ARMOR' || row.field === 'CLIP_AMMO' ? 1 : 2;

export function scanStateTransitions(options: {
  path: string; parser: DemoParserPort; events: readonly UnknownRow[];
  rawTicks: readonly UnknownRow[]; observedRounds: readonly ObservedRoundBoundaries[];
  actions: NonNullable<NormalizationInput['recordedActions']>;
  fineTickLimit?: number;
  serverRounds?: ServerCounterEvidence['rounds'];
}): StateScan | undefined {
  const { path, parser, events, rawTicks, observedRounds, actions } = options;
  const bounds = windows(events, observedRounds);
  const tickRate = deriveTickRate(rawTicks.map(row => ({ tick: asInteger(row, ['tick']), gameTime: asNumber(row, ['game_time']) })));
  if (!bounds.length || bounds.length > 128 || bounds.at(-1)!.end > maxDemoTick || tickRate === null || tickRate > 1024) return;
  const coverage = nativeCoverage(events, actions);
  const duration = bounds.reduce((sum, span) => sum + span.end - span.start, 0);
  const step = Math.max(1, Math.round(tickRate / 2), Math.ceil(duration / (maxCoarseTicks - 2 * bounds.length)));
  const coarseByWindow = bounds.map(({ start, end }) => {
    const ticks: number[] = [];
    for (let tick = start; tick < end; tick += step) ticks.push(tick);
    ticks.push(end);
    return ticks;
  });
  const coarseTicks = [...new Set(coarseByWindow.flat())];
  if (coarseTicks.length > maxCoarseTicks) return;
  const priorityRounds = findCounterDiscrepancies(options.serverRounds ?? [], events);
  const attempts = priorityRounds.length ? [[...props, ...observedWeaponProps, 'kills_total'],
    [...props, 'kills_total'], props, basic] : [[...props, ...observedWeaponProps], props, basic];
  let propertyList = props;
  let coarse: Frames | undefined;
  let partial = false;
  for (const fields of attempts) {
    try { coarse = sample(parser, path, coarseTicks, fields); propertyList = fields; break; }
    catch { partial = true; }
  }
  if (!coarse) return;
  if (![...coarse.values()].some(byPlayer => [...byPlayer.values()].some(frame => frame !== null))) return;
  if (coarseTicks.some(tick => !coarse.has(tick))) partial = true;
  const candidates: Array<{ start: number; end: number; rank: number }> = [];
  for (const ticks of coarseByWindow) for (let index = 1; index < ticks.length; index++) {
    const start = ticks[index - 1]!;
    const end = ticks[index]!;
    const important = priorityRounds.some(round => start > round.beforeTick && end <= round.endTick);
    let rank = Infinity;
    for (const [id, left] of coarse.get(start) ?? []) {
      const right = coarse.get(end)?.get(id);
      if (!left || !right) continue;
      for (const { row } of changes(left, right)) rank = Math.min(rank, priority(row) + (coverage.covers(row) ? 3 : 0));
      if (important && left.pawnId === right.pawnId && left.side === right.side
        && left.kills !== undefined && right.kills !== undefined && right.kills > left.kills) rank = 0;
    }
    if (rank !== Infinity) candidates.push({ start, end, rank: important ? rank - 3 : rank });
  }
  candidates.sort((a, b) => a.rank - b.rank || (a.end - a.start) - (b.end - b.start) || a.start - b.start);
  // A closed kill ledger still leaves potential HP, ammo and inventory gaps.
  const budget = Math.min(options.fineTickLimit ?? maxFineTicks, maxFineTicks);
  const fineTicks: number[] = [];
  const refinementStarts = new Set<number>();
  let skippedRefinements = 0;
  let omittedKillChanges = 0;
  for (const window of candidates) {
    const missing = window.end - window.start - 1;
    if (missing > budget - fineTicks.length) { partial = true; skippedRefinements++; continue; }
    refinementStarts.add(window.start);
    for (let tick = window.start + 1; tick < window.end; tick++) fineTicks.push(tick);
  }
  let fine: Frames = new Map();
  if (fineTicks.length) {
    try { fine = sample(parser, path, fineTicks.sort((a, b) => a - b), propertyList); }
    catch { partial = true; }
  }
  const exact: Changes[] = [];
  const killChanges: ServerCounterEvidence['killChanges'] = [];
  const retained: StateTransition[] = [];
  for (const window of candidates) {
    // Keep unavailable samples as gaps, and compare the available endpoints without interpolating.
    const latest = new Map(coarse.get(window.start));
    const first = fine.size > 0 && refinementStarts.has(window.start) ? window.start + 1 : window.end;
    for (let tick = first; tick <= window.end; tick++) {
      const current = tick === window.end ? coarse.get(tick) : fine.get(tick);
      for (const [id, after] of current ?? []) {
        if (!after) { latest.delete(id); continue; }
        const before = latest.get(id);
        latest.set(id, after);
        if (!before) continue;
        if (after.tick === before.tick + 1 && after.pawnId === before.pawnId && after.side === before.side
          && before.kills !== undefined && after.kills !== undefined && after.kills > before.kills) {
          if (killChanges.length < 2500) killChanges.push({ playerId: id, tick: after.tick, increment: after.kills - before.kills });
          else omittedKillChanges++;
        }
        for (const entry of changes(before, after)) {
          if (entry.row.certainty === 'EXACT_TICK') exact.push(entry);
          if (!coverage.covers(entry.row)) retained.push(entry.row);
        }
      }
    }
  }
  retained.sort((a, b) => Number(Boolean(b.deathCounter)) - Number(Boolean(a.deathCounter))
    || priority(a) - priority(b) || Number(b.certainty === 'EXACT_TICK') - Number(a.certainty === 'EXACT_TICK')
    || a.throughTick - b.throughTick || a.id.localeCompare(b.id));
  const transitions = retained.slice(0, maxPublished).sort((a, b) => a.throughTick - b.throughTick || a.id.localeCompare(b.id));
  const omittedTransitions = retained.length - transitions.length;
  if (omittedTransitions || omittedKillChanges) partial = true;
  // Midpoints are display hints inside confirmed intervals. Multiple changes may have happened there.
  const estimates: StateReconstruction['estimates'] = transitions.filter(row => row.certainty === 'BOUNDED_INTERVAL'
    && (healthLoss(row) || row.field === 'SCOPED') && row.throughTick - row.afterTick <= tickRate / 2).slice(0, 256).map(row => ({
    transitionId: row.id, status: 'ESTIMATED', method: 'INTERVAL_MIDPOINT',
    estimatedTick: Math.floor((row.afterTick + 1 + row.throughTick) / 2),
  }));
  return { exact, coverage, killChanges, report: {
    version: 'state-reconstruction@1', coverage: partial ? 'PARTIAL' : 'SAMPLED',
    coarseTicks: coarseTicks.length, fineTicks: fineTicks.length, suspiciousIntervals: candidates.length,
    exactTransitions: exact.length, transitions, actions: [], estimates,
    ...(skippedRefinements || omittedTransitions || omittedKillChanges
      ? { limits: { skippedRefinements, omittedTransitions, omittedKillChanges } } : {}),
  } };
}
