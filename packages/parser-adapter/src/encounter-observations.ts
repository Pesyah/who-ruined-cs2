import { encounterFrameSchema, enemyDamageFrameSchema, type EncounterFrame, type PrimaryDemoEvidence,
  type ServerCounterEvidence } from '@who-ruined/match-domain';
import { asBoolean, asInteger, asNumber, asText } from './decoding.js';
import { eventNameAliases } from './event-recovery.js';
import { toRows, type DemoParserPort, type UnknownRow } from './native-adapter.js';

const steamId = /^7656119\d{10}$/u;
const pawn = 'CCSPlayerController.m_hPawn';
const ground = 'CCSPlayerPawn.m_hGroundEntity';
const fallVelocity = 'CCSPlayerPawn.CCSPlayer_MovementServices.m_flFallVelocity';
// The networked entity handle uses 24 bits, with all bits set for no ground entity.
const noGroundEntity = 0xffffff;
const fields = ['X', 'Y', 'Z', 'yaw', 'pitch', 'velocity_X', 'velocity_Y', 'velocity_Z',
  'entity_id', pawn, 'is_alive', 'health', 'armor_value', 'active_weapon', 'item_def_idx',
  'active_weapon_ammo', 'inventory', 'has_bomb', 'flash_duration', ground, fallVelocity, 'is_airborne'];
const optional = ['velocity_X', 'velocity_Y', 'velocity_Z', 'has_bomb', 'flash_duration', 'is_airborne'];
const maxTicks = 960;
const maxFrames = 20000;
const maxDamageFrames = 8192;

const number = (row: UnknownRow, name: string) => asNumber(row, [name]);
const integer = (row: UnknownRow, name: string) => {
  const value = asInteger(row, [name]);
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;
};
const handle = (row: UnknownRow, name: string) => {
  const value = integer(row, name);
  return value !== null && value > 0 && value < 0xffffffff ? value : null;
};
function vector(row: UnknownRow, x: string, y: string, z: string): [number, number, number] | null {
  const [a, b, c] = [number(row, x), number(row, y), number(row, z)];
  return a === null || b === null || c === null ? null : [a, b, c];
}

export function decodeEncounterFrame(row: UnknownRow): EncounterFrame | undefined {
  const playerId = asText(row, ['steamid', 'steam_id']);
  const tick = integer(row, 'tick');
  const pawnHandle = handle(row, pawn);
  const position = vector(row, 'X', 'Y', 'Z');
  if (!playerId || !steamId.test(playerId) || tick === null || pawnHandle === null || !position) return;
  const [yaw, pitch] = [number(row, 'yaw'), number(row, 'pitch')];
  const groundHandle = integer(row, ground);
  const airborne = asBoolean(row, ['is_airborne']);
  const onGround = groundHandle !== null && groundHandle <= noGroundEntity ? groundHandle !== noGroundEntity
    : airborne === null ? null : !airborne;
  const speed = number(row, fallVelocity);
  const parsed = encounterFrameSchema.safeParse({
    tick, playerId, pawn: pawnHandle, position,
    view: yaw === null || pitch === null ? null : [yaw, pitch],
    velocity: vector(row, 'velocity_X', 'velocity_Y', 'velocity_Z'),
    alive: asBoolean(row, ['is_alive']), health: integer(row, 'health'), armor: integer(row, 'armor_value'),
    weaponHandle: handle(row, 'active_weapon'), weaponDefinition: handle(row, 'item_def_idx'),
    magazine: integer(row, 'active_weapon_ammo'), hasBomb: asBoolean(row, ['has_bomb'])
      ?? (Array.isArray(row.inventory) && row.inventory.every(item => typeof item === 'string')
        ? row.inventory.some(item => /^(?:weapon_)?c4(?: explosive)?$/iu.test(item)) : null),
    flashDuration: number(row, 'flash_duration'),
    ...(onGround === null ? {} : { onGround }),
    ...(speed !== null && speed >= 0 ? { fallVelocity: speed } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

/** Split the observed neighborhoods from later attribution and request no unbounded player stream. */
export function readEncounterObservations(
  path: string, parser: DemoParserPort, events: readonly UnknownRow[],
): PrimaryDemoEvidence['encounters'] {
  const candidates = events.flatMap(row => {
    const event = asText(row, eventNameAliases);
    const tick = integer(row, 'tick');
    if (tick === null || tick < 4) return [];
    const actor = asText(row, ['attacker_steamid']);
    const subject = asText(row, ['user_steamid', 'victim_steamid']);
    if (event === 'player_hurt' && subject && steamId.test(subject) && (!actor || !steamId.test(actor))) return [{ tick, priority: 0 }];
    if (event === 'bomb_exploded') return [{ tick, priority: 0 }];
    if (event === 'bomb_planted' && (!subject || !steamId.test(subject))) return [{ tick, priority: 0 }];
    if (event === 'player_blind' && (!subject || !steamId.test(subject) || !actor || !steamId.test(actor))) return [{ tick, priority: 1 }];
    return [];
  }).sort((a, b) => a.priority - b.priority || a.tick - b.tick);
  if (!candidates.length) return;
  const requested = new Set<number>();
  const selected = new Set<number>();
  for (const { tick } of candidates) {
    const window = [tick - 4, tick - 3, tick - 2, tick - 1, tick, tick + 1, tick + 2, tick + 3, tick + 4];
    for (const t of window) requested.add(t);
    if (selected.size + window.filter(t => !selected.has(t)).length <= maxTicks) {
      for (const t of window) selected.add(t);
    }
  }
  const frames = new Map<string, EncounterFrame | null>();
  const ticks = [...selected].sort((a, b) => a - b);
  let samples: UnknownRow[] = [];
  try { samples = toRows(parser.parseTicks(path, fields, ticks)); } catch {
    const compatible = fields.filter(field => field !== ground && field !== fallVelocity);
    try { samples = toRows(parser.parseTicks(path, compatible, ticks)); } catch {
      try { samples = toRows(parser.parseTicks(path, compatible.filter(field => !optional.includes(field)), ticks)); }
      catch { /* Leave the unsupported windows visibly unavailable. */ }
    }
  }
  for (const row of samples) {
    const frame = decodeEncounterFrame(row);
    if (!frame || !selected.has(frame.tick)) continue;
    const id = `${frame.tick}:${frame.playerId}`;
    frames.set(id, frames.has(id) ? null : frame);
  }
  const kept = [...frames.values()].flatMap(frame => frame ? [frame] : []);
  const withinBudget = kept.length <= maxFrames ? kept : [];
  return { version: 'encounter-observations@1', requestedTicks: requested.size, skippedTicks: requested.size - selected.size,
    unavailableTicks: selected.size - new Set(withinBudget.map(frame => frame.tick)).size, frames: withinBudget };
}

export function terminalPlayerObservations(rows: readonly UnknownRow[], ticks: ReadonlySet<number>): NonNullable<PrimaryDemoEvidence['terminalPlayers']> {
  const seen = new Map<string, NonNullable<PrimaryDemoEvidence['terminalPlayers']>[number] | null>();
  for (const row of rows) {
    const tick = integer(row, 'tick');
    const playerId = asText(row, ['steamid', 'steam_id']);
    const alive = asBoolean(row, ['is_alive']);
    if (tick === null || !ticks.has(tick) || !playerId || !steamId.test(playerId) || alive === null) continue;
    const key = `${tick}:${playerId}`;
    seen.set(key, seen.has(key) ? null : { tick, playerId, alive });
  }
  const observed = [...seen.values()].flatMap(row => row ? [row] : []);
  return observed.length <= 1280 ? observed : [];
}

export function readResetHurtSamples(path: string, parser: DemoParserPort, events: readonly UnknownRow[],
  bounds: readonly { endTick: number }[]): PrimaryDemoEvidence['resetHurtSamples'] {
  const ends = new Set(bounds.map(round => round.endTick));
  const candidates = new Set(events.flatMap(row => {
    const tick = integer(row, 'tick');
    if (tick === null || !ends.has(tick) || asText(row, eventNameAliases) !== 'player_hurt'
      || steamId.test(asText(row, ['attacker_steamid']) ?? '') || asText(row, ['weapon']) !== null) return [];
    return [tick];
  }));
  if (!candidates.size) return;
  let ordered: UnknownRow[];
  try { ordered = toRows(parser.parseEvents(path, ['player_hurt', 'player_spawn', 'round_prestart'], [pawn, 'health'])); }
  catch { return; }
  const spawns = new Map<string, number | null>();
  const resetTicks = new Set<number>();
  for (const [index, row] of ordered.entries()) {
    const tick = integer(row, 'tick');
    if (tick === null || !candidates.has(tick)) continue;
    const name = asText(row, eventNameAliases);
    if (name === 'round_prestart') resetTicks.add(tick);
    const playerId = asText(row, ['user_steamid']);
    if (playerId && name === 'player_spawn') {
      const key = `${playerId}:${tick}`;
      spawns.set(key, spawns.has(key) ? null : index);
    }
  }
  const result = ordered.flatMap((row, index) => {
    const tick = integer(row, 'tick');
    const playerId = asText(row, ['user_steamid']);
    if (tick === null || !resetTicks.has(tick) || !playerId || !steamId.test(playerId)
      || asText(row, eventNameAliases) !== 'player_hurt' || steamId.test(asText(row, ['attacker_steamid']) ?? '')
      || asText(row, ['weapon']) !== null) return [];
    const spawn = spawns.get(`${playerId}:${tick}`);
    const pawnHandle = handle(row, `user_${pawn}`);
    const before = integer(row, 'user_health');
    const after = integer(row, 'health');
    const amount = integer(row, 'dmg_health');
    if (spawn == null || index >= spawn || !pawnHandle || handle(ordered[spawn]!, `user_${pawn}`) !== pawnHandle
      || before === null || before > 100 || after === null || amount === null || amount <= 0 || before - after !== amount) return [];
    return [{ tick, playerId, pawn: pawnHandle, before, after, amount }];
  });
  return result.length <= 128 ? result : [];
}

export function readEnemyDamageFrames(path: string, parser: DemoParserPort, events: readonly UnknownRow[],
  rounds: ServerCounterEvidence['rounds'], bounds: readonly { beforeTick: number; endTick: number }[] = []): PrimaryDemoEvidence['enemyDamageFrames'] {
  const hurts = events.flatMap(row => {
    const tick = integer(row, 'tick');
    const target = asText(row, ['user_steamid', 'victim_steamid']);
    if (asText(row, eventNameAliases) !== 'player_hurt' || tick === null || tick === 0 || !target || !steamId.test(target)) return [];
    return [{ tick, target, unknown: !steamId.test(asText(row, ['attacker_steamid']) ?? '') }];
  });
  const complete = rounds.filter(round => round.players.length === 10 && round.players.every(player =>
    player.start.damage !== null && player.end.damage !== null && player.end.damage >= player.start.damage));
  const measuredStarts = new Set(complete.map(row => row.beforeTick));
  const preceding = bounds.filter((row, i) => !measuredStarts.has(row.beforeTick)
    && measuredStarts.has(bounds[i + 1]?.beforeTick ?? -1));
  const ordered = [...complete, ...preceding]
    .map(round => hurts.filter(hit => round.beforeTick < hit.tick && hit.tick <= round.endTick))
    .filter(rows => rows.length > 0)
    .sort((a, b) => Number(b.some(hit => hit.unknown)) - Number(a.some(hit => hit.unknown)));
  const seen = new Map<string, number>();
  for (const hits of ordered) {
    const scope = new Map(hits.flatMap(hit => [hit.tick - 1, hit.tick]
      .map(tick => [`${hit.target}:${tick}`, tick] as const)));
    if (scope.size + seen.size > maxDamageFrames) continue;
    for (const [key, tick] of scope) seen.set(key, tick);
  }
  if (!seen.size) return;
  const ticks = [...new Set(seen.values())].sort((a, b) => a - b);
  const frames = new Map<string, NonNullable<PrimaryDemoEvidence['enemyDamageFrames']>[number] | null>();
  let samples: UnknownRow[];
  try { samples = toRows(parser.parseTicks(path, [pawn, 'health', 'is_alive'], ticks)); } catch { return; }
  for (const row of samples) {
    const tick = integer(row, 'tick');
    const playerId = asText(row, ['steamid', 'steam_id']);
    const key = `${playerId}:${tick}`;
    if (!seen.has(key)) continue;
    const parsed = enemyDamageFrameSchema.safeParse({
      tick, playerId, pawn: handle(row, pawn), health: integer(row, 'health'), alive: asBoolean(row, ['is_alive']),
    });
    frames.set(key, frames.has(key) || !parsed.success ? null : parsed.data);
  }
  return [...frames.values()].flatMap(value => value ? [value] : []);
}
