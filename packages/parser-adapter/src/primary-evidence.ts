import { purchaseItemKey, type PrimaryDemoEvidence } from '@who-ruined/match-domain';
import { asBoolean, asInteger, asText } from './decoding.js';
import { eventNameAliases } from './event-recovery.js';
import { toRows, type DemoParserPort, type UnknownRow } from './native-adapter.js';
import type { StateScan } from './state-transition-scanner.js';
import type { ParsedDemoSnapshot } from './normalization-mapping.js';
import { withWireParticipants } from './wire-participants.js';

type Purchase = NonNullable<PrimaryDemoEvidence['purchases']>[number];
type PurchaseCandidate = { playerId: string; tick: number; item: string; inferredFrom: NonNullable<Purchase['inferredFrom']> };
type Ballistic = NonNullable<PrimaryDemoEvidence['ballistics']>[number];
type DefuseStop = NonNullable<PrimaryDemoEvidence['defuseStops']>[number];

export function withWireDemoEvidence(snapshot: ParsedDemoSnapshot, wire: NonNullable<PrimaryDemoEvidence['wire']>): ParsedDemoSnapshot {
  const refunds = new Map<string, Set<string>>();
  const refundCount = new Map<string, number>();
  for (const refund of wire.refundObservations) {
    const key = `${refund.playerId}:${refund.tick}`;
    const names = refunds.get(key) ?? new Set();
    names.add(purchaseItemKey(refund.item));
    refunds.set(key, names);
    refundCount.set(key, (refundCount.get(key) ?? 0) + 1);
  }
  const purchaseCount = new Map<string, number>();
  for (const purchase of snapshot.primaryEvidence?.purchases ?? []) {
    const key = `${purchase.playerId}:${purchase.tick}`;
    purchaseCount.set(key, (purchaseCount.get(key) ?? 0) + 1);
  }
  const purchases = snapshot.primaryEvidence?.purchases?.map(row => {
    const key = `${row.playerId}:${row.tick}`;
    const items = refunds.get(key);
    if (row.status === 'SOLD_MARKER' && row.item && refundCount.get(key) === 1 && items?.has(purchaseItemKey(row.item))
      && row.cost !== null && row.cost > 0 && row.balanceDelta === row.cost && row.spentDelta === -row.cost
      && row.inventoryDelta === -1 && purchaseCount.get(key) === 1) {
      return { ...row, status: 'REFUND_CONFIRMED' as const };
    }
    return row.status === 'SOLD_MARKER' && row.item && items?.size && !items.has(purchaseItemKey(row.item))
      ? { ...row, status: 'CONFLICTING_SOLD_MARKER' as const } : row;
  });
  return { ...withWireParticipants(snapshot, wire), primaryEvidence: { version: 'primary-demo-evidence@1', ...snapshot.primaryEvidence,
    ...(purchases ? { purchases } : {}), wire } };
}

export function wireConnectionRows(snapshot: ParsedDemoSnapshot): UnknownRow[] {
  const wire = snapshot.primaryEvidence?.wire?.connections;
  if (!wire?.length) return [];
  const roster = new Set(snapshot.players.map(row => steamId(row, ['steamid', 'steam_id', 'user_steamid'])));
  const native = snapshot.events.flatMap(row => {
    const eventName = asText(row, eventNameAliases);
    const playerId = steamId(row, ['user_steamid', 'userid_steamid']);
    const tick = nonnegative(row, ['tick']);
    return playerId !== null && tick !== null && eventName !== null
      && ['player_connect', 'player_connect_full', 'player_disconnect'].includes(eventName)
      ? [{ eventName, playerId, tick, rowIndex: -1 }] : [];
  });
  const keyOf = (row: typeof native[number]) => `${row.eventName}:${row.playerId}:${row.tick}`;
  const present = new Set(native.map(keyOf));
  const candidates = native.concat(wire.filter(row => row.eventName === 'player_connect' && !present.has(keyOf(row))));
  const nextFull = new Map<string, number>();
  const rows: UnknownRow[] = [];
  // Match by recorded demo ticks and XUID, with one early event per subsequent full connection.
  for (const row of candidates.sort((a, b) => b.tick - a.tick || b.rowIndex - a.rowIndex)) {
    if (!roster.has(row.playerId)) continue;
    if (row.eventName === 'player_connect_full') {
      nextFull.set(row.playerId, row.tick);
      continue;
    }
    const fullTick = nextFull.get(row.playerId);
    nextFull.delete(row.playerId);
    if (row.eventName !== 'player_connect' || row.rowIndex < 0 || fullTick === undefined || fullTick <= row.tick) continue;
    rows.push({ event_name: 'player_connect', tick: row.tick, user_steamid: row.playerId,
      wire_row_index: row.rowIndex, wire_full_tick: fullTick });
  }
  return rows.reverse();
}

function readTicks(parser: DemoParserPort, path: string, fields: string[], ticks: number[]) {
  const index = new Map<string, UnknownRow | null>();
  const requested = new Set(ticks);
  if (!ticks.length) return index;
  for (const row of toRows(parser.parseTicks(path, fields, ticks))) {
    const tick = asInteger(row, ['tick']);
    const playerId = steamId(row, ['steamid']);
    if (tick === null || !requested.has(tick) || playerId === null) continue;
    const key = `${playerId}:${tick}`;
    index.set(key, index.has(key) ? null : row);
  }
  return index;
}

function steamId(row: UnknownRow, aliases: string[]): string | null {
  for (const alias of aliases) {
    const value = row[alias];
    if (typeof value !== 'string' && typeof value !== 'bigint') continue;
    const id = String(value);
    if (/^7656119\d{10}$/u.test(id)) return id;
  }
  return null;
}

function nonnegative(row: UnknownRow, keys: string[]) {
  const value = asInteger(row, keys);
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const pawnProperty = 'CCSPlayerController.m_hPawn';

function handle(row: UnknownRow, property: string): number | null {
  const value = nonnegative(row, [property]);
  return value !== null && value > 0 && value < 0xffffffff ? value : null;
}

function inventoryCount(row: UnknownRow, item: string): number | null {
  if (!Array.isArray(row.inventory) || !row.inventory.every(value => typeof value === 'string')) return null;
  return row.inventory.filter(name => purchaseItemKey(name) === purchaseItemKey(item)).length;
}

function difference(before: number | null, after: number | null): number | null {
  return before === null || after === null ? null : after - before;
}

function purchaseEquipmentChange(item: string, before: UnknownRow, after: UnknownRow): Purchase['equipmentChange'] {
  const pawn = handle(before, pawnProperty);
  if (pawn === null || pawn !== handle(after, pawnProperty)) return;
  const name = purchaseItemKey(item);
  const helmet = asBoolean(after, ['has_helmet']);
  if (name === 'defusekit' && asBoolean(before, ['has_defuser']) === false && asBoolean(after, ['has_defuser']) === true) {
    return { field: 'KIT', before: false, after: true };
  }
  if (name === 'kevlarhelmet' && helmet === true && asBoolean(before, ['has_helmet']) === false) {
    return { field: 'HELMET', before: false, after: true };
  }
  const armor = nonnegative(before, ['armor_value']);
  const nextArmor = nonnegative(after, ['armor_value']);
  if ((name === 'kevlarvest' || (name === 'kevlarhelmet' && helmet === true))
    && armor !== null && nextArmor !== null && nextArmor > armor) {
    return { field: 'ARMOR', before: armor, after: nextArmor };
  }
}

export function readPurchaseEvidence(parser: DemoParserPort, path: string, alternatives: readonly PurchaseCandidate[] = []): Purchase[] | undefined {
  let rows: UnknownRow[] = [];
  try { rows = toRows(parser.parseEvents(path, ['item_purchase'])); } catch {
    if (!alternatives.length) return undefined;
  }
  if (rows.length > 8000) return undefined;
  const counts = new Map<string, number>();
  const purchases = rows.flatMap((row, rowIndex): Purchase[] => {
    const tick = nonnegative(row, ['tick']);
    if (asText(row, eventNameAliases) !== 'item_purchase' || tick === null) return [];
    const playerId = steamId(row, ['steamid']);
    const rawItem = asText(row, ['item_name']);
    const item = rawItem && rawItem.length <= 64 ? rawItem : null;
    const wasSold = asBoolean(row, ['was_sold']);
    const key = `${playerId}:${tick}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return [{ rowIndex, tick, playerId, item, wasSold, cost: nonnegative(row, ['cost']),
      inventorySlot: nonnegative(row, ['inventory_slot']), status: wasSold === true ? 'SOLD_MARKER' : 'UNRESOLVED',
      balanceDelta: null, spentDelta: null, inventoryDelta: null, itemHandle: null }];
  });
  const primarySlots = new Set(purchases.map(row => `${row.playerId}:${row.tick}`));
  const distinct = new Map<string, PurchaseCandidate | null>();
  for (const candidate of alternatives) {
    const key = `${candidate.playerId}:${candidate.tick}`;
    if (primarySlots.has(key)) continue;
    const prior = distinct.get(key);
    if (prior === undefined) distinct.set(key, candidate);
    else if (prior && purchaseItemKey(prior.item) !== purchaseItemKey(candidate.item)) distinct.set(key, null);
  }
  const candidates = purchases.filter(row => row.playerId !== null && row.tick > 0 && row.item !== null);
  const inferred = [...distinct.values()].flatMap((row, index): Purchase[] => row && row.tick > 0 ? [{
    ...row, rowIndex: rows.length + index, wasSold: null, cost: null, inventorySlot: null, status: 'UNRESOLVED',
    balanceDelta: null, spentDelta: null, inventoryDelta: null, itemHandle: null,
  }] : []);
  // Sample only around reported transactions. Do not feed these snapshots back as separate purchase events.
  const ticksToRead = new Set(candidates.flatMap(row => [row.tick - 1, row.tick]));
  if (ticksToRead.size > 6000) return purchases;
  for (const row of inferred) {
    if (ticksToRead.size + Number(!ticksToRead.has(row.tick - 1)) + Number(!ticksToRead.has(row.tick)) > 6000) continue;
    ticksToRead.add(row.tick - 1);
    ticksToRead.add(row.tick);
  }
  const ticks = [...ticksToRead].sort((a, b) => a - b);
  let states: ReturnType<typeof readTicks>;
  try {
    states = readTicks(parser, path, ['entity_id', 'balance', 'cash_spent_this_round', 'inventory',
      pawnProperty, 'active_weapon', 'active_weapon_name', 'armor_value', 'has_helmet', 'has_defuser'], ticks);
  } catch {
    try { states = readTicks(parser, path, ['entity_id', 'balance', 'cash_spent_this_round', 'inventory'], ticks); }
    catch { return purchases; }
  }
  for (const row of [...candidates, ...inferred]) {
    const before = states.get(`${row.playerId}:${row.tick - 1}`);
    const after = states.get(`${row.playerId}:${row.tick}`);
    if (!before || !after || nonnegative(before, ['entity_id']) === null || before.entity_id !== after.entity_id
      || (handle(before, pawnProperty) !== handle(after, pawnProperty))) continue;
    row.balanceDelta = difference(nonnegative(before, ['balance']), nonnegative(after, ['balance']));
    row.spentDelta = difference(nonnegative(before, ['cash_spent_this_round']), nonnegative(after, ['cash_spent_this_round']));
    row.inventoryDelta = difference(inventoryCount(before, row.item!), inventoryCount(after, row.item!));
    if (row.inferredFrom) {
      const exactPawn = handle(before, pawnProperty) !== null;
      const added = singleInventoryAcquisition(before.inventory, after.inventory);
      if (!exactPawn || added === null || purchaseItemKey(added) !== purchaseItemKey(row.item!)
        || row.inventoryDelta !== 1 || row.spentDelta === null || row.spentDelta <= 0 || row.balanceDelta !== -row.spentDelta) continue;
      row.cost = row.spentDelta;
    } else if (row.cost === null || row.cost === 0 || counts.get(`${row.playerId}:${row.tick}`) !== 1
      || row.balanceDelta !== -row.cost || row.spentDelta !== row.cost) continue;
    const equipment = row.inventoryDelta === 1 ? undefined : purchaseEquipmentChange(row.item!, before, after);
    if (row.inventoryDelta !== 1 && !equipment) continue;
    // The derived sold marker can describe a later refund of this original purchase.
    if (equipment) row.equipmentChange = equipment;
    row.status = 'CONFIRMED';
    const activeName = asText(after, ['active_weapon_name']);
    const activeHandle = handle(after, 'active_weapon');
    if (activeName && purchaseItemKey(activeName) === purchaseItemKey(row.item!) && activeHandle !== null
      && activeHandle !== handle(before, 'active_weapon')) {
      row.itemHandle = activeHandle;
    }
    if (row.inferredFrom && purchases.length < 8000) purchases.push(row);
  }
  return purchases;
}

export function singleInventoryAcquisition(before: unknown, after: unknown): string | null {
  if (!Array.isArray(before) || !Array.isArray(after) || after.length !== before.length + 1
    || !before.every(item => typeof item === 'string') || !after.every(item => typeof item === 'string')) return null;
  const remaining = after.map(item => purchaseItemKey(item));
  for (const item of before) {
    const index = remaining.indexOf(purchaseItemKey(item));
    if (index < 0) return null;
    remaining.splice(index, 1);
  }
  return remaining[0] ?? null;
}

const killFields = ['penetrated', 'thrusmoke', 'noscope', 'attackerblind', 'attackerinair', 'distance',
  'dominated', 'revenge', 'wipe', 'noreplay', 'weapon_itemid', 'weapon_fauxitemid', 'weapon_originalowner_xuid',
  'dmg_armor', 'dmg_health'];
const ballisticFields = ['num_penetrations', 'distance', 'attack_tick_count', 'attack_tick_frac', 'render_tick_count',
  'render_tick_frac', 'damage_dir_x', 'damage_dir_y', 'damage_dir_z', 'no_scope', 'in_air', 'shoot_ang_x', 'shoot_ang_y',
  'shoot_ang_z', 'aim_punch_x', 'aim_punch_y', 'inaccuracy', 'inaccuracy_pitch', 'inaccuracy_move', 'inaccuracy_ladder',
  'spread', 'recoil_index', 'weapon_id', 'item_def_index', 'weapon', 'hit_group', 'hitgroup', 'damage', 'damage_type',
  'damage_health', 'damage_armor', 'health', 'armor', 'dmg_health', 'dmg_armor', 'num_bullets_remaining',
  'bullet_damage', 'bullet_damage_before_penetration', 'bullet_damage_after_penetration', 'player_inaccuracy', 'origin_x',
  'origin_y', 'origin_z', 'eye_pos_x', 'eye_pos_y', 'eye_pos_z', 'mode', 'seed', 'sound_type', 'is_silenced',
  'aim_punch_z', 'inaccuracy_air', 'inaccuracy_total', 'type', 'angles_x', 'angles_y', 'angles_z', 'attack_type',
  'ent_origin_x', 'ent_origin_y', 'ent_origin_z', 'player', 'player_inair', 'player_scoped', 'round', 'sound_dsp_effect',
  'zoom_level'];

function pickFields(row: UnknownRow, names: readonly string[]): Ballistic['fields'] {
  const fields: Ballistic['fields'] = {};
  for (const name of names) {
    const value = row[name];
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
      || (typeof value === 'string' && value.length <= 128)) fields[name] = value;
    else if (typeof value === 'bigint') fields[name] = value.toString();
  }
  return fields;
}

export const killContext = (row: UnknownRow) => pickFields(row, killFields);

export function readFireBullets(parser: DemoParserPort, path: string, available: boolean): UnknownRow[] | undefined {
  if (!available) return undefined;
  try { return toRows(parser.parseEvents(path, ['fire_bullets'])); } catch { return undefined; }
}

export function captureBallistics(
  bullets: readonly UnknownRow[], shots: readonly UnknownRow[], zooms: readonly UnknownRow[] = [],
): Ballistic[] | undefined {
  if (bullets.length + shots.length + zooms.length > 24000) return undefined;
  const capture = (rows: readonly UnknownRow[], eventName: Ballistic['eventName']) =>
    rows.flatMap((row, rowIndex): Ballistic[] => {
      const tick = nonnegative(row, ['tick']);
      if (tick === null || asText(row, eventNameAliases) !== eventName) return [];
      return [{ eventName, rowIndex, tick, actorId: steamId(row, ['attacker_steamid', 'user_steamid']),
        targetId: steamId(row, ['victim_steamid']), fields: pickFields(row, ballisticFields) }];
    });
  return [...capture(bullets, 'bullet_damage'), ...capture(shots, 'fire_bullets'), ...capture(zooms, 'weapon_zoom')];
}

export function readDefuseStops(
  parser: DemoParserPort, path: string, events: readonly UnknownRow[], scan: StateScan | undefined,
): DefuseStop[] {
  const transitions = scan?.report.transitions.filter(row => row.field === 'DEFUSING'
    && row.before === true && row.after === false && row.throughTick - row.afterTick <= 64) ?? [];
  if (!transitions.length || transitions.length > 128) return [];
  const objective = events.flatMap(row => {
    const name = asText(row, eventNameAliases);
    const tick = nonnegative(row, ['tick']);
    return name?.startsWith('bomb_') && tick !== null
      ? [{ name, tick, player: steamId(row, ['user_steamid']), object: nonnegative(row, ['c4', 'entityid', 'entindex']) }] : [];
  }).sort((a, b) => a.tick - b.tick);
  const candidates = transitions.flatMap(transition => {
    const plant = objective.filter(row => row.tick <= transition.afterTick && row.name === 'bomb_planted').at(-1);
    if (!plant) return [];
    const interval = objective.filter(row => row.tick >= plant.tick && row.tick <= transition.throughTick);
    const starts = interval.filter(row => row.name === 'bomb_begindefuse');
    const begin = starts.at(-1);
    if (!begin || begin.tick > transition.afterTick || begin.player !== transition.playerId
      || starts.filter(row => row.tick === begin.tick).length !== 1
      || (plant.object !== null && begin.object !== null && plant.object !== begin.object)
      || interval.some(row => row !== plant && (['bomb_planted', 'bomb_defused', 'bomb_exploded', 'bomb_pickup', 'bomb_dropped'].includes(row.name)
        || row.tick >= begin.tick && row.name === 'bomb_abortdefuse'))) return [];
    return [{ transition, plant, begin }];
  });
  const ticks = [...new Set(candidates.flatMap(({ transition: row, begin }) =>
    [begin.tick, ...Array.from({ length: row.throughTick - row.afterTick + 1 }, (_, index) => row.afterTick + index)]))].sort((a, b) => a - b);
  if (ticks.length > 1024) return [];
  let states: ReturnType<typeof readTicks>;
  try { states = readTicks(parser, path, ['entity_id', pawnProperty, 'is_defusing', 'is_bomb_planted'], ticks); }
  catch { return []; }
  const stops = new Map<string, DefuseStop>();
  for (const { transition, plant, begin } of candidates) {
    const start = states.get(`${transition.playerId}:${begin.tick}`);
    if (!start) continue;
    const pawnHandle = handle(start, pawnProperty);
    if (!pawnHandle || asBoolean(start, ['is_bomb_planted']) !== true || asBoolean(start, ['is_defusing']) !== true) continue;
    let lastActiveTick: number | undefined;
    let firstInactiveTick: number | undefined;
    for (let tick = transition.afterTick; tick <= transition.throughTick; tick += 1) {
      const state = states.get(`${transition.playerId}:${tick}`);
      if (state === undefined) continue;
      if (!state || handle(state, pawnProperty) !== pawnHandle || nonnegative(state, ['entity_id']) !== transition.pawnId
        || asBoolean(state, ['is_bomb_planted']) !== true) {
        firstInactiveTick = undefined;
        break;
      }
      const active = asBoolean(state, ['is_defusing']);
      if (active === true && firstInactiveTick !== undefined) { firstInactiveTick = undefined; break; }
      if (active === true) lastActiveTick = tick;
      if (active === false && lastActiveTick !== undefined) firstInactiveTick ??= tick;
    }
    if (lastActiveTick === undefined || firstInactiveTick === undefined) continue;
    const stop = { playerId: transition.playerId, pawnHandle, plantTick: plant.tick,
      beginTick: begin.tick, lastActiveTick, firstInactiveTick };
    const key = `${stop.playerId}:${stop.beginTick}`;
    const existing = stops.get(key);
    if (!existing || stop.firstInactiveTick < existing.firstInactiveTick) stops.set(key, stop);
  }
  return [...stops.values()].sort((a, b) => a.firstInactiveTick - b.firstInactiveTick);
}
