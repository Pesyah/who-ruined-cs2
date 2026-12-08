import { matchEventKinds, primaryDemoEvidenceSchema, reconstructedLifeStateSchema, serverCounterEvidenceSchema, stateReconstructionSchema, type EventField, type NormalizationInput, type ObservedRoundBoundaries, type PrimaryDemoEvidence, type ServerCounterEvidence } from '@who-ruined/match-domain';
import { z } from 'zod';
import { asBoolean, asInteger, asNumber, asText } from './decoding.js';
import {
  loadNativeParser,
  isSource2Header,
  PARSER_LIBRARY_VERSION,
  rowsSchema,
  toRows,
  type DemoParserPort,
  type UnknownRow,
} from './native-adapter.js';
import { boundaryEventNames, observedRoundBoundariesSchema, readObservedRoundBoundaries } from './round-state.js';
import { observedPlayerStatesSchema, readPlayerStateObservations } from './player-state-recovery.js';
import { eventFieldResultSchema, indexEventFieldResults, type EventFieldResult } from './event-field-engine.js';
import { eventNameAliases, originalEventField, recoverEventFields } from './event-recovery.js';
import { readStateEventRecovery } from './state-event-recovery.js';
import { scanStateTransitions } from './state-transition-scanner.js';
import { readEncounterObservations, readEnemyDamageFrames, readResetHurtSamples, terminalPlayerObservations } from './encounter-observations.js';
import { reconstructScannedActions } from './scanned-action-recovery.js';
import { boundaryCounterProps, collectCounterRounds, collectDamageCounterSamples, serverCounterWindows } from './server-counter-evidence.js';
import { captureBallistics, killContext, readDefuseStops, readFireBullets, readPurchaseEvidence, singleInventoryAcquisition, wireConnectionRows } from './primary-evidence.js';

export const NORMALIZER_VERSION = 'm2.5-0.2.0';

export interface ParsedDemoSnapshot {
  header: Record<string, unknown>;
  players: UnknownRow[];
  eventNames: string[];
  events: UnknownRow[];
  ticks: UnknownRow[];
  observedRounds?: ObservedRoundBoundaries[] | undefined;
  observedPlayerStates?: NormalizationInput['observedPlayerStates'];
  recordedActions?: NormalizationInput['recordedActions'];
  unreadEventNames?: string[] | undefined;
  eventFieldRecovery?: EventFieldResult | undefined;
  reconstructedLifeStates?: NormalizationInput['reconstructedLifeStates'];
  stateReconstruction?: NormalizationInput['stateReconstruction'];
  serverCounterEvidence?: NormalizationInput['serverCounterEvidence'];
  primaryEvidence?: NormalizationInput['primaryEvidence'];
}

const actionNames = z.enum(['weapon_fire', 'item_pickup', 'item_drop', 'item_purchase']);
const actionEventNames = new Set<string>(actionNames.options);
const recordedActionSchema = z.object({
  eventName: actionNames, rowIndex: z.number().int().nonnegative(), tick: z.number().int().nonnegative(),
  playerId: z.string().regex(/^(?:7656119\d{10}|local_\d+_\d+)$/u).nullable(), item: z.string().min(1).max(64).nullable(),
  definitionId: z.number().int().nonnegative().nullable(),
}).strict();
const maxRecordedActionsPerStream = 24_000;

export const parsedDemoSnapshotSchema = z.object({
  header: z.record(z.string(), z.unknown()),
  players: rowsSchema,
  eventNames: z.array(z.string()),
  events: rowsSchema,
  ticks: rowsSchema,
  observedRounds: observedRoundBoundariesSchema.optional(),
  observedPlayerStates: observedPlayerStatesSchema.optional(),
  recordedActions: z.array(recordedActionSchema).max(maxRecordedActionsPerStream * actionNames.options.length).optional(),
  unreadEventNames: z.array(z.string().max(64)).max(32).optional(),
  eventFieldRecovery: eventFieldResultSchema.optional(),
  reconstructedLifeStates: z.array(reconstructedLifeStateSchema).max(2048).optional(),
  stateReconstruction: stateReconstructionSchema.optional(),
  serverCounterEvidence: serverCounterEvidenceSchema.optional(),
  primaryEvidence: primaryDemoEvidenceSchema.optional(),
});

export function validateParsedDemoSnapshot(value: unknown): ParsedDemoSnapshot {
  return parsedDemoSnapshotSchema.parse(value);
}

export interface NormalizationInputRequest {
  matchId: string;
  fileSha256: string;
  snapshot: ParsedDemoSnapshot;
  normalizedAt?: string;
}

const eventsWithDistinctActor = new Set(['player_death', 'player_hurt', 'player_blind', 'player_falldamage']);
const recoveryTargets: Record<EventField, ReadonlySet<string>> = {
  flashOrigin: new Set(['player_blind']),
  attackerPlayerId: new Set(['player_blind', 'flashbang_detonate', 'player_death', 'player_hurt']),
  hasKit: new Set(['bomb_defused']),
  site: new Set(['bomb_planted', 'bomb_begindefuse', 'bomb_defused', 'bomb_exploded']),
  healthAfter: new Set(['player_death']),
  healthBefore: new Set(['player_hurt']),
  weaponDefinitionId: new Set(['weapon_reload']),
  observedSideNumber: new Set(['player_spawn']),
  objectId: new Set(['bomb_planted', 'bomb_begindefuse', 'bomb_defused', 'bomb_exploded']),
};

export function toNormalizationInput(request: NormalizationInputRequest): NormalizationInput {
  const { snapshot } = request;
  const recoveredFields = indexEventFieldResults(snapshot.eventFieldRecovery, snapshot.events.length);
  return {
    matchId: request.matchId,
    fileSha256: request.fileSha256,
    ...(snapshot.observedRounds === undefined ? {} : { observedRounds: snapshot.observedRounds }),
    ...(snapshot.observedPlayerStates === undefined ? {} : { observedPlayerStates: snapshot.observedPlayerStates }),
    ...(snapshot.reconstructedLifeStates === undefined ? {} : { reconstructedLifeStates: snapshot.reconstructedLifeStates }),
    ...(snapshot.stateReconstruction === undefined ? {} : { stateReconstruction: snapshot.stateReconstruction }),
    ...(snapshot.serverCounterEvidence === undefined ? {} : { serverCounterEvidence: snapshot.serverCounterEvidence }),
    ...(snapshot.recordedActions === undefined ? {} : { recordedActions: snapshot.recordedActions }),
    ...(snapshot.primaryEvidence === undefined ? {} : { primaryEvidence: snapshot.primaryEvidence }),
    ...(snapshot.unreadEventNames === undefined ? {} : { unreadEventNames: snapshot.unreadEventNames }),
    ...(snapshot.eventNames.length ? { listedEventNames: [...new Set(snapshot.eventNames)].filter(name => name.length > 0 && name.length <= 64).slice(0, 256).sort() } : {}),
    map: asText(snapshot.header, ['map_name']),
    players: snapshot.players.map((row, sourceRowIndex) => ({
      sourceRowIndex,
      candidateSteamId: asText(row, ['steamid','steam_id','user_steamid']),
      localId: asText(row, ['wrc_player_id']),
      displayName: asText(row, ['name','player_name']),
      initialSideNumber: asInteger(row, ['team_number','team_num']),
    })),
    events: [...snapshot.events, ...wireConnectionRows(snapshot)].map((row, sourceRowIndex) => {
      const entry = recoveredFields.get(sourceRowIndex);
      const name = asText(row, eventNameAliases);
      for (const { field, method } of entry?.recovery.fields ?? []) {
        const valid = name !== null && recoveryTargets[field].has(name)
          && (field !== 'attackerPlayerId' || name === (method === 'BULLET_DAMAGE_AND_KD' ? 'player_death'
            : method === 'LETHAL_HURT_CHAIN' || method === 'BULLET_DAMAGE_AND_HP' || method === 'SCANNED_BULLET_IMPACT'
              ? 'player_hurt' : 'player_blind') || (method === 'FLASH_ENTITY_AT_DETONATION' && name === 'flashbang_detonate'));
        if (!valid || originalEventField(row, field) !== null) throw new RangeError('Event field recovery does not bind to a missing field');
      }
      const recoveredAttacker = entry?.values.get('attackerPlayerId');
      const recoveredSite = entry?.values.get('site');
      const recoveredKit = entry?.values.get('hasKit');
      const flashOrigin = entry?.values.get('flashOrigin');
      const recoveredHealth = entry?.values.get('healthAfter');
      const healthBefore = entry?.values.get('healthBefore') ?? (name === 'player_hurt' ? asInteger(row, ['health_before']) : null);
      const weaponDefinitionId = entry?.values.get('weaponDefinitionId')
        ?? (name === 'weapon_reload' || name === 'item_equip' ? asInteger(row, ['defindex', 'wrc_event_weapon_definition']) : null);
      const weaponEntityHandle = asInteger(row, ['wrc_event_weapon_handle']);
      const observedSideNumber = entry?.values.get('observedSideNumber')
        ?? (name === 'player_spawn' || name === 'player_team' ? asInteger(row, ['team', 'team_num']) : null);
      const wireActor = asText(row, ['wrc_actor_id']);
      const wireTarget = asText(row, ['wrc_target_id']);
      const attackerPlayerId = eventsWithDistinctActor.has(name ?? '') && wireActor ? wireActor
        : typeof recoveredAttacker === 'string' ? recoveredAttacker : asText(row, ['attacker_steamid']);
      const hitgroupName = typeof row.hitgroup === 'string' ? asText(row, ['hitgroup']) : null;
      const item = name === 'item_equip' ? asText(row, ['item', 'weapon']) : null;
      const object = entry?.values.get('objectId');
      const objectId = typeof object === 'number' ? object
        : name?.startsWith('hostage_') ? asInteger(row, ['hostage', 'hostageid', 'entityid'])
          : name?.startsWith('bomb_') ? asInteger(row, ['c4', 'entityid', 'entindex']) : null;
      return {
        sourceRowIndex,
        name,
        tick: asInteger(row, ['tick']),
        attackerPlayerId,
        actorPlayerId: wireActor ?? (eventsWithDistinctActor.has(name ?? '') ? attackerPlayerId
          : attackerPlayerId ?? asText(row, ['user_steamid','userid_steamid','thrower_steamid'])),
        subjectPlayerId: wireTarget ?? asText(row, ['user_steamid','victim_steamid']),
        targetPlayerId: wireTarget ?? asText(row, ['victim_steamid','user_steamid']),
        assisterPlayerId: asText(row, ['wrc_assister_id','assister_steamid']),
        weapon: asText(row, ['weapon']),
        ...(name === 'player_death' ? { combatContext: killContext(row) } : {}),
        ...(sourceRowIndex >= snapshot.events.length ? { wireConnection: {
          rowIndex: asInteger(row, ['wire_row_index'])!, fullTick: asInteger(row, ['wire_full_tick'])!,
        } } : {}),
        headshot: asBoolean(row, ['headshot']),
        assistedFlash: asBoolean(row, ['assistedflash']),
        healthAfter: typeof recoveredHealth === 'number' ? recoveredHealth : asInteger(row, ['health']),
        armorAfter: asInteger(row, ['armor']),
        rawHealthDamage: name === 'player_falldamage' ? asNumber(row, ['damage']) : asInteger(row, ['dmg_health']),
        rawArmorDamage: asInteger(row, ['dmg_armor']),
        hitgroup: asInteger(row, ['hitgroup']),
        blindDuration: asNumber(row, ['blind_duration']),
        entityId: asInteger(row, ['entityid']),
        site: typeof recoveredSite === 'string' ? recoveredSite : asText(row, ['site']),
        hasKit: typeof recoveredKit === 'boolean' ? recoveredKit : asBoolean(row, ['haskit']),
        x: asNumber(row, ['x']),
        y: asNumber(row, ['y']),
        z: asNumber(row, ['z']),
        ...(Array.isArray(flashOrigin) ? { flashOrigin } : {}),
        ...(typeof healthBefore === 'number' ? { healthBefore } : {}),
        ...(typeof weaponDefinitionId === 'number' ? { weaponDefinitionId } : {}),
        ...(weaponEntityHandle === null ? {} : { weaponEntityHandle }),
        ...(typeof observedSideNumber === 'number' ? { observedSideNumber } : {}),
        ...(hitgroupName === null ? {} : { hitgroupName }),
        ...(item === null ? {} : { item }),
        ...(objectId === null ? {} : { objectId }),
        ...(entry ? { fieldRecovery: entry.recovery } : {}),
      };
    }),
    ticks: snapshot.ticks.map((row, sourceRowIndex) => {
      const rawGameTime = row.game_time;
      const rawInventory = row.inventory;
      const cash = asInteger(row, ['cash']);
      const balance = cash === null ? asInteger(row, ['balance']) : null;
      const currentEquipValue = asInteger(row, ['current_equip_value']);
      const freezeEquipValue = currentEquipValue === null ? asInteger(row, ['wrc_freeze_equip_value']) : null;
      return {
        sourceRowIndex,
        tick: asInteger(row, ['tick']),
        gameTime: typeof rawGameTime === 'number' && Number.isFinite(rawGameTime) ? rawGameTime : null,
        playerId: asText(row, ['wrc_player_id','steamid','steam_id']),
        sideNumber: asInteger(row, ['team_num','team_number']),
        teamScore: asInteger(row, ['team_rounds_total','team_score']),
        isAlive: asBoolean(row, ['is_alive']),
        equipmentValue: currentEquipValue ?? freezeEquipValue,
        ...(freezeEquipValue === null ? {} : { equipmentValueSource: 'SERVER_FREEZE_END_EQUIPMENT_VALUE' as const }),
        inventory: Array.isArray(rawInventory) ? rawInventory.filter((item): item is string => typeof item === 'string') : [],
        armorValue: asInteger(row, ['armor_value']),
        hasHelmet: asBoolean(row, ['has_helmet']),
        hasDefuser: asBoolean(row, ['has_defuser']),
        cash: cash ?? balance,
        ...(balance !== null ? { cashSource: 'PLAYER_BALANCE' as const } : {}),
      };
    }),
    provenance: {
      parser: '@laihoe/demoparser2',
      parserVersion: PARSER_LIBRARY_VERSION,
    },
    ...(request.normalizedAt === undefined ? {} : { normalizedAt: request.normalizedAt }),
  };
}

const boundaryEvents = new Set(boundaryEventNames);
const combatEvents = new Set(['player_death', 'player_hurt']);
const ratingContextEvents = new Set(['player_blind', 'bomb_beginplant', 'bomb_begindefuse', 'bomb_planted', 'bomb_defused', 'bomb_exploded']);
const auxiliaryEvents = new Set(['player_falldamage', 'inferno_extinguish', 'hostage_rescued_all', 'hostage_call_for_help']);
const recoveryStreamNames = ['weapon_reload', 'player_spawn', 'bullet_damage', 'item_equip', 'bot_takeover', 'player_team', 'weapon_zoom',
  ...auxiliaryEvents];
const recoveryStreams = new Set(recoveryStreamNames);
const requiredCandidates = [...boundaryEventNames, ...Object.keys(matchEventKinds).filter(name => !recoveryStreams.has(name))];

function readMatchEvents(path: string, parser: DemoParserPort, names: string[]): { events: UnknownRow[]; unreadEventNames?: string[] } {
  if (!names.length) return { events: [] };
  try {
    return { events: toRows(parser.parseEvents(path, names)) };
  } catch (originalError) {
    const combat = names.filter(name => combatEvents.has(name));
    const groups = [
      names.filter(name => boundaryEvents.has(name)),
      combat,
      names.filter(name => ratingContextEvents.has(name)),
      names.filter(name => !boundaryEvents.has(name) && !combatEvents.has(name) && !ratingContextEvents.has(name)
        && !actionEventNames.has(name) && !recoveryStreams.has(name)),
      names.filter(name => actionEventNames.has(name)),
      names.filter(name => recoveryStreams.has(name)),
    ].filter(group => group.length > 0);
    if (groups.length === 1 && combat.length <= 1) throw originalError;
    const events: UnknownRow[] = [];
    const unreadEventNames: string[] = [];
    const read = (group: string[]) => {
      try {
        for (const row of toRows(parser.parseEvents(path, group))) events.push(row);
        return true;
      } catch {
        return false;
      }
    };
    for (const group of groups) {
      if (groups.length > 1 && read(group)) continue;
      if (group.length > 1) {
        // Keep native death/hurt ordering whenever a joint read succeeds. If it
        // fails, read deaths first so separated same-tick hurts cannot prove a lethal link.
        for (const name of group) if (!read([name])) unreadEventNames.push(name);
      } else {
        unreadEventNames.push(...group);
      }
    }
    if (!events.length) throw originalError;
    return { events, ...(unreadEventNames.length ? { unreadEventNames } : {}) };
  }
}

function separateEventStreams(rows: UnknownRow[]) {
  const events: UnknownRow[] = [];
  const actions: z.infer<typeof recordedActionSchema>[] = [];
  const supplemental: UnknownRow[] = [];
  const auxiliary: UnknownRow[] = [];
  const bullets: UnknownRow[] = [];
  const zooms: UnknownRow[] = [];
  const stateSignals: UnknownRow[] = [];
  const incompleteActions = new Set<string>();
  const actionCounts = new Map<string, number>();
  let actionIndex = 0;
  for (const row of rows) {
    const name = asText(row, eventNameAliases);
    if (name !== null && recoveryStreams.has(name)) {
      if (name === 'bullet_damage') bullets.push(row);
      else if (name === 'weapon_zoom') zooms.push(row);
      else if (auxiliaryEvents.has(name)) auxiliary.push(row);
      else supplemental.push(row);
      if (name === 'bot_takeover' || name === 'player_team') stateSignals.push(row);
      continue;
    }
    const sourceRowIndex = actionIndex++;
    if (name === null || !actionEventNames.has(name)) { events.push(row); continue; }
    const streamCount = actionCounts.get(name) ?? 0;
    if (streamCount === maxRecordedActionsPerStream) { incompleteActions.add(name); continue; }
    const actor = asText(row, ['user_steamid', 'steamid']);
    const item = asText(row, name === 'weapon_fire' ? ['weapon'] : ['item', 'weapon', 'item_name']);
    const playerId = actor && /^7656119\d{10}$/u.test(actor) ? actor : null;
    const action = recordedActionSchema.safeParse({
      eventName: name, rowIndex: sourceRowIndex, tick: asInteger(row, ['tick']),
      playerId, item: item && item.length <= 64 ? item : null,
      definitionId: asInteger(row, ['defindex']),
    });
    if (action.success) {
      actions.push(action.data);
      actionCounts.set(name, streamCount + 1);
    }
    if (!action.success || playerId === null || item === null || item.length > 64) incompleteActions.add(name);
  }
  return { events, supplemental: supplemental.concat(auxiliary), bullets, zooms, stateSignals, actions, incompleteActions };
}

function bindReloadWeapon(path: string, parser: DemoParserPort, events: UnknownRow[]): void {
  const missing = events.filter(row => asText(row, eventNameAliases) === 'weapon_reload'
    && asInteger(row, ['defindex']) === null && asText(row, ['weapon']) === null);
  if (!missing.length) return;
  const key = (row: UnknownRow) => {
    const tick = asInteger(row, ['tick']);
    const id = asText(row, ['user_steamid']);
    return tick === null || id === null || !/^7656119\d{10}$/u.test(id) ? null : `${tick}:${id}`;
  };
  try {
    const native = toRows(parser.parseEvents(path, ['weapon_reload'], ['active_weapon', 'item_def_idx', 'is_alive']));
    const observed = new Map<string, { handle: number; definition: number } | null>();
    for (const row of native) {
      const slot = key(row);
      if (slot === null) continue;
      const handle = asInteger(row, ['user_active_weapon']);
      const definition = asInteger(row, ['user_item_def_idx']);
      const before = observed.get(slot);
      if (asBoolean(row, ['user_is_alive']) !== true || handle === null || handle <= 0 || handle === 0xffffffff
        || definition === null || definition <= 0 || definition > 65535
        || (before !== undefined && (before?.handle !== handle || before.definition !== definition))) {
        observed.set(slot, null);
      } else {
        observed.set(slot, { handle, definition });
      }
    }
    for (const row of missing) {
      const weapon = observed.get(key(row) ?? '');
      if (!weapon) continue;
      row.wrc_event_weapon_handle = weapon.handle;
      row.wrc_event_weapon_definition = weapon.definition;
    }
  } catch { /* Older decoders can still use the adjacent-state witness. */ }
}

function bindFreezeEquipmentValue(path: string, parser: DemoParserPort, ticks: UnknownRow[], boundaries: ReadonlySet<number>): void {
  const missing = ticks.filter(row => boundaries.has(asInteger(row, ['tick']) ?? -1)
    && asBoolean(row, ['is_alive']) === true && asInteger(row, ['current_equip_value']) === null);
  if (!missing.length) return;
  const prop = 'CCSPlayerPawn.m_unFreezetimeEndEquipmentValue';
  const key = (row: UnknownRow) => {
    const id = asText(row, ['steamid', 'steam_id']);
    return id !== null && /^7656119\d{10}$/u.test(id) ? `${asInteger(row, ['tick'])}:${id}:${asInteger(row, ['team_num', 'team_number'])}` : null;
  };
  try {
    const requested = [...new Set(missing.map(row => asInteger(row, ['tick'])!))];
    const samples = toRows(parser.parseTicks(path, [prop, 'team_num', 'is_alive'], requested));
    const values = new Map<string, number | null>();
    for (const row of samples) {
      const slot = key(row);
      if (!slot) continue;
      const value = asInteger(row, [prop]);
      values.set(slot, values.has(slot) || asBoolean(row, ['is_alive']) !== true || value === null || value < 0 ? null : value);
    }
    for (const row of missing) {
      const value = values.get(key(row) ?? '');
      if (value != null) row.wrc_freeze_equip_value = value;
    }
  } catch { /* Older builds can lack the sampled pawn property. */ }
}

export function parseDemoSnapshot(path: string, parser: DemoParserPort = loadNativeParser()): ParsedDemoSnapshot {
  const rawHeader = parser.parseHeader(path);
  const header = rawHeader && typeof rawHeader === 'object' ? rawHeader as Record<string, unknown> : {};
  const source2 = isSource2Header(header);
  const listed = parser.listGameEvents(path);
  const eventNames = Array.isArray(listed) ? listed.filter((value): value is string => typeof value === 'string') : [];
  if (source2 && eventNames.includes('server_cvar')) {
    let settings: UnknownRow[] = [];
    try {
      settings = toRows(parser.parseEvents(path, ['server_cvar']));
    } catch { /* Optional metadata does not invalidate the game history. */ }
    const values = (name: string) => new Set(settings.filter(row => row.name === name).map(row => row.value));
    const modes = values('game_mode');
    const types = values('game_type');
    const limits = values('mp_maxrounds');
    const classic = types.size === 1 && types.has('0');
    const knownRules = types.size === 0 && limits.size === 1 && limits.has('16');
    if (modes.size === 1 && modes.has('2') && (classic || knownRules)) throw new Error('UNSUPPORTED_WINGMAN');
  }
  const players = toRows(parser.parsePlayerInfo(path));
  const selected = [...requiredCandidates, ...actionNames.options, ...recoveryStreamNames]
    .filter(name => eventNames.includes(name) && (!source2 || name !== 'item_purchase'));
  const parsed = readMatchEvents(path, parser, selected);
  const { events: primaryEvents, supplemental, bullets, zooms, stateSignals, actions, incompleteActions } = separateEventStreams(parsed.events);
  const unreadEventNames = incompleteActions.size > 0
    ? [...new Set([...(parsed.unreadEventNames ?? []), ...incompleteActions])]
    : parsed.unreadEventNames;
  let observedRounds: ObservedRoundBoundaries[] = [];
  try {
    observedRounds = observedRoundBoundariesSchema.parse(readObservedRoundBoundaries(path, parser, primaryEvents));
  } catch {
    // The existing events and tick read can still substantiate unaffected rounds.
  }
  const exactTicks = observedRounds.flatMap(round => [round.freezeEndTick, round.liveEndTick]);
  const ticksToRead = [...new Set(primaryEvents
    .map((row) => asInteger(row, ['tick']))
    .filter((tick): tick is number => tick !== null).concat(exactTicks))].sort((a, b) => a - b);
  const coreTickProps = ['team_num','team_name','team_rounds_total','is_alive','game_time'];
  const tickProps = [...coreTickProps,'current_equip_value','inventory','armor_value','has_helmet','has_defuser','cash'];
  const readServerCounters = source2 && !unreadEventNames?.some(name =>
    ['bot_takeover', 'player_team', 'player_disconnect', 'player_connect', 'player_connect_full'].includes(name));
  const counterBounds = readServerCounters ? serverCounterWindows(primaryEvents, observedRounds) : [];
  const counterTicks = new Set(counterBounds.flatMap(row => [row.beforeTick, row.endTick]));
  const primaryTicks = new Set(ticksToRead);
  const readPrimaryTicks = () => {
    try { return toRows(parser.parseTicks(path, [...tickProps, 'balance'], ticksToRead)); } catch {
      try { return toRows(parser.parseTicks(path, tickProps, ticksToRead)); } catch {
        return toRows(parser.parseTicks(path, coreTickProps, ticksToRead));
      }
    }
  };
  let serverRounds: ServerCounterEvidence['rounds'] = [];
  let damageCounterSamples: PrimaryDemoEvidence['damageCounterSamples'];
  let ticks: UnknownRow[] = [];
  if (ticksToRead.length && !counterTicks.size) {
    ticks = readPrimaryTicks();
  } else if (ticksToRead.length) {
    try {
      const samples = toRows(parser.parseTicks(path, [...tickProps, 'balance', ...boundaryCounterProps],
        [...new Set([...ticksToRead, ...counterTicks, ...counterBounds.map(row => row.endTick - 1)])].sort((a, b) => a - b)));
      serverRounds = collectCounterRounds(counterBounds,
        samples.filter(row => counterTicks.has(asInteger(row, ['tick']) ?? -1)), primaryEvents.concat(stateSignals));
      damageCounterSamples = collectDamageCounterSamples(counterBounds, samples);
      ticks = samples.filter(row => primaryTicks.has(asInteger(row, ['tick']) ?? -1));
      for (const row of ticks) for (const property of boundaryCounterProps) delete row[property];
    } catch {
      ticks = readPrimaryTicks();
    }
  }
  let observedPlayerStates: NormalizationInput['observedPlayerStates'];
  try {
    observedPlayerStates = readPlayerStateObservations(path, parser, primaryEvents, observedRounds.map(round => round.freezeEndTick));
  } catch {
    // Optional entity properties may be missing on some versions of the demo.
  }
  const events = primaryEvents.concat(supplemental);
  if (source2) {
    bindReloadWeapon(path, parser, events);
    const freezeBoundaries = new Set(observedRounds.map(round => round.freezeEndTick));
    for (const row of primaryEvents) {
      const tick = asInteger(row, ['tick']);
      if (tick !== null && asText(row, eventNameAliases) === 'round_freeze_end') freezeBoundaries.add(tick);
    }
    bindFreezeEquipmentValue(path, parser, ticks, freezeBoundaries);
  }
  const stateRecovery = readStateEventRecovery(path, parser, events, bullets, unreadEventNames ?? []);
  const eventFieldRecovery = recoverEventFields(events, observedRounds, unreadEventNames ?? [], path, parser, stateRecovery.rules);
  const scan = source2 ? scanStateTransitions({
    path, parser, events: events.concat(stateSignals), rawTicks: ticks, observedRounds, actions,
    serverRounds,
  }) : undefined;
  const shots = readFireBullets(parser, path, source2 && eventNames.includes('fire_bullets'));
  const stateReconstruction = scan ? reconstructScannedActions(
    scan, path, parser, bullets, shots !== undefined, !unreadEventNames?.includes('weapon_fire'), shots,
  ) : undefined;
  const pickupCandidates = actions.flatMap(action => action.eventName === 'item_pickup' && action.playerId && action.item
    ? [{ tick: action.tick, item: action.item, playerId: action.playerId, inferredFrom: 'PICKUP_AND_WALLET' as const }] : []);
  const inventoryCandidates = (stateReconstruction?.transitions ?? []).flatMap(row => {
    if (row.field !== 'INVENTORY' || row.certainty !== 'EXACT_TICK') return [];
    const item = singleInventoryAcquisition(row.before, row.after);
    return item ? [{ tick: row.throughTick, item, playerId: row.playerId, inferredFrom: 'INVENTORY_AND_WALLET' as const }] : [];
  });
  const purchases = source2 ? readPurchaseEvidence(parser, path, [...pickupCandidates, ...inventoryCandidates]) : undefined;
  const ballistics = source2 && (shots !== undefined || bullets.length > 0 || zooms.length > 0)
    ? captureBallistics(bullets, shots ?? [], zooms) : undefined;
  const defuseStops = readDefuseStops(parser, path, events, scan);
  const encounters = source2 ? readEncounterObservations(path, parser, events) : undefined;
  const enemyDamageFrames = source2 && !unreadEventNames?.includes('player_hurt')
    ? readEnemyDamageFrames(path, parser, events, serverRounds, counterBounds) : undefined;
  const resetHurtSamples = source2 ? readResetHurtSamples(path, parser, events, counterBounds) : undefined;
  const endTicks = new Set(observedRounds.map(round => round.liveEndTick));
  const resets = new Set<number>();
  for (const event of primaryEvents) {
    const name = asText(event, eventNameAliases);
    const tick = asInteger(event, ['tick']);
    if (tick === null) continue;
    if (name === 'round_end' || name === 'round_officially_ended') endTicks.add(tick);
    if (name === 'round_prestart' || name === 'round_start' || name === 'round_freeze_end') resets.add(tick);
  }
  for (const tick of resets) endTicks.delete(tick);
  const terminals = source2 ? terminalPlayerObservations(ticks, endTicks) : [];
  const headerVersion = (key: string) => {
    const value = asText(header, [key]);
    return value !== null && /^\d{1,15}$/u.test(value) ? value : null;
  };
  return { header, players, eventNames, events, ticks,
    ...(source2 ? { primaryEvidence: { version: 'primary-demo-evidence@1',
      sourceVersion: { patch: headerVersion('patch_version'), fullPackets: headerVersion('fullpackets_version') },
      ...(purchases ? { purchases } : {}), ...(ballistics ? { ballistics } : {}), ...(defuseStops.length ? { defuseStops } : {}),
      ...(encounters ? { encounters } : {}), ...(enemyDamageFrames?.length ? { enemyDamageFrames } : {}),
      ...(damageCounterSamples?.length ? { damageCounterSamples } : {}),
      ...(resetHurtSamples?.length ? { resetHurtSamples } : {}),
      ...(terminals.length ? { terminalPlayers: terminals } : {}),
    } } : {}),
    ...(eventFieldRecovery ? { eventFieldRecovery } : {}),
    ...(stateReconstruction ? { stateReconstruction } : {}),
    ...(serverRounds.length ? { serverCounterEvidence: { version: 'server-counter-evidence@1', rounds: serverRounds, killChanges: scan?.killChanges ?? [] } } : {}),
    ...(stateRecovery.reconstructedLifeStates.length ? { reconstructedLifeStates: stateRecovery.reconstructedLifeStates } : {}),
    ...(actions.length ? { recordedActions: actions } : {}),
    ...(observedPlayerStates ? { observedPlayerStates } : {}),
    ...(observedRounds.length ? { observedRounds } : {}), ...(unreadEventNames ? { unreadEventNames } : {}) };
}
