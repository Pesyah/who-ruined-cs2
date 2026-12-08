import { isPlayerDamageWeapon, type EventFieldProof, type NormalizationInput, type ReconstructedLifeState } from '@who-ruined/match-domain';
import { asBoolean, asInteger, asText } from './decoding.js';
import { eventAnchor, type EventFieldRule, type FieldValue } from './event-field-engine.js';
import { eventNameAliases } from './event-recovery.js';
import { toRows, type DemoParserPort, type UnknownRow } from './native-adapter.js';

const steamId = /^7656119\d{10}$/u;
const maxSampleTicks = 4096;
const pawnProperty = 'CCSPlayerController.m_hPawn';
const streamNames = new Set(['player_death', 'player_hurt', 'weapon_reload', 'player_spawn', 'round_prestart', 'round_poststart']);
const excludedWeapons = /^(?:world|fall|planted_c4|hegrenade|inferno|molotov|incgrenade|knife.*|bayonet|taser)$/u;

interface Observation {
  tick: number;
  playerId: string;
  pawnId: number;
  pawnHandle: number | null;
  side: 2 | 3;
  alive: boolean;
  health: number | null;
  deaths: number | null;
  kills: number | null;
  weaponHandle: number | null;
  weaponDefinitionId: number | null;
}

interface EventRow {
  rowIndex: number;
  name: string;
  tick: number;
  playerId: string | null;
  row: UnknownRow;
}

function player(row: UnknownRow, aliases: string[]): string | null {
  const value = asText(row, aliases);
  return value !== null && steamId.test(value) ? value : null;
}

function observation(row: UnknownRow): Observation | undefined {
  const tick = asInteger(row, ['tick']);
  const playerId = player(row, ['steamid', 'steam_id']);
  const pawnId = asInteger(row, ['entity_id']);
  const side = asInteger(row, ['team_num']);
  const alive = asBoolean(row, ['is_alive']);
  if (tick === null || tick < 0 || !Number.isSafeInteger(tick) || playerId === null
      || pawnId === null || !Number.isSafeInteger(pawnId) || pawnId <= 0 || (side !== 2 && side !== 3) || alive === null) return;
  return {
    tick, playerId, pawnId, pawnHandle: asInteger(row, [pawnProperty]), side, alive, health: asInteger(row, ['health']),
    deaths: asInteger(row, ['deaths_total']), kills: asInteger(row, ['kills_total']),
    weaponHandle: asInteger(row, ['active_weapon']), weaponDefinitionId: asInteger(row, ['item_def_idx']),
  };
}

type Anchor = EventFieldProof['anchors'][number];
const stateAnchor = (row: Observation): Anchor => ({ source: 'player-state', tick: row.tick, playerId: row.playerId, pawnId: row.pawnId });
const evidence = (value: FieldValue, ...roots: Anchor[]) => ({ value, roots, dependencies: [] });
const localKey = (id: string, tick: number) => `${id}:${tick}`;
const incremented = (before: number | null, after: number | null) => before !== null && before >= 0 && after === before + 1;
const samePawn = (before: Observation, after: Observation) => before.pawnId === after.pawnId && before.side === after.side;

function addTo<K, V>(index: Map<K, V[]>, key: K, row: V) {
  const group = index.get(key);
  if (group) group.push(row);
  else index.set(key, [row]);
}

export function readStateEventRecovery(
  path: string, parser: DemoParserPort, rows: UnknownRow[], bulletRows: UnknownRow[], unread: string[],
): { rules: EventFieldRule[]; reconstructedLifeStates: ReconstructedLifeState[] } {
  const noEvidence = { rules: [], reconstructedLifeStates: [] };
  const events = rows.flatMap((row, rowIndex): EventRow[] => {
    const name = asText(row, eventNameAliases);
    const tick = asInteger(row, ['tick']);
    return name && streamNames.has(name) && tick !== null && Number.isSafeInteger(tick) && tick > 0
      ? [{ rowIndex, tick, name, playerId: player(row, ['user_steamid', 'victim_steamid']), row }] : [];
  });
  const deaths = events.filter(event => event.name === 'player_death');
  const hurts = events.filter(event => event.name === 'player_hurt');
  const reloads = events.filter(event => event.name === 'weapon_reload'
    && asInteger(event.row, ['defindex', 'wrc_event_weapon_definition']) === null && asText(event.row, ['weapon']) === null);
  const spawns = events.filter(event => event.name === 'player_spawn');
  const resets = deaths.length || spawns.length
    ? events.filter(event => event.name === 'round_prestart' || event.name === 'round_poststart') : [];
  const spawnCandidates = spawns.filter(event => asInteger(event.row, ['team', 'team_num']) === null);
  const hurtCandidates = hurts.filter(event => asText(event.row, ['attacker_steamid']) === null
    || asInteger(event.row, ['health']) === 0);
  const stateTicks = new Set<number>();
  const lifeTicks = new Set([...resets, ...deaths, ...hurtCandidates.filter(event => asInteger(event.row, ['health']) === 0)].map(event => event.tick));
  for (const event of [...deaths, ...hurtCandidates, ...spawnCandidates]) {
    if (!event.playerId) continue;
    stateTicks.add(event.tick);
    if (event.name !== 'player_spawn') stateTicks.add(event.tick - 1);
  }
  for (const tick of lifeTicks) {
    stateTicks.add(tick - 1);
    stateTicks.add(tick);
  }
  // Reload-heavy recordings must leave room for the independent HP and
  // life observations. Never include only half of a candidate's pair.
  for (const event of reloads) {
    if (!event.playerId || stateTicks.size + Number(!stateTicks.has(event.tick - 1))
      + Number(!stateTicks.has(event.tick)) > maxSampleTicks) continue;
    stateTicks.add(event.tick - 1);
    stateTicks.add(event.tick);
  }
  if (!stateTicks.size || stateTicks.size > maxSampleTicks) return noEvidence;
  const atTick = new Map<number, Map<string, Observation | null>>();
  const stateProps = ['is_alive', 'entity_id', 'team_num', 'health', 'deaths_total', 'kills_total'];
  const ticks = [...stateTicks].sort((a, b) => a - b);
  let samples: UnknownRow[];
  try {
    samples = toRows(parser.parseTicks(path, [...stateProps, ...(reloads.length ? ['active_weapon', 'item_def_idx'] : []), pawnProperty], ticks));
  } catch {
    try { samples = toRows(parser.parseTicks(path, reloads.length ? [...stateProps, 'active_weapon', 'item_def_idx'] : stateProps, ticks)); }
    catch {
      if (!reloads.length) return noEvidence;
      try { samples = toRows(parser.parseTicks(path, stateProps, ticks)); } catch { return noEvidence; }
    }
  }
  for (const row of samples) {
    const id = player(row, ['steamid', 'steam_id']);
    const tick = asInteger(row, ['tick']);
    if (!id || tick === null || !stateTicks.has(tick)) continue;
    const players = atTick.get(tick) ?? new Map<string, Observation | null>();
    players.set(id, players.has(id) ? null : observation(row) ?? null);
    atTick.set(tick, players);
  }
  const read = (event: EventRow) => event.playerId === null ? undefined : atTick.get(event.tick)?.get(event.playerId);
  const pair = (id: string | null, tick: number) => id === null ? []
    : [atTick.get(tick - 1)?.get(id), atTick.get(tick)?.get(id)] as const;
  const hurtsByVictim = new Map<string, EventRow[]>();
  const deathsByTick = new Map<number, EventRow[]>();
  const lifecycleByTick = new Map<number, EventRow[]>();
  for (const event of hurts) if (event.playerId) addTo(hurtsByVictim, localKey(event.playerId, event.tick), event);
  for (const event of deaths) addTo(deathsByTick, event.tick, event);
  for (const event of [...deaths, ...spawns]) addTo(lifecycleByTick, event.tick, event);
  const bulletsByVictim = new Map<string, UnknownRow[]>();
  for (const row of bulletRows) {
    const tick = asInteger(row, ['tick']);
    const victim = player(row, ['victim_steamid']);
    if (tick !== null && victim) addTo(bulletsByVictim, localKey(victim, tick), row);
  }

  const combat: EventFieldRule = function* (fact) {
    for (const event of deaths) {
      const { playerId, tick, rowIndex } = event;
      const [before, after] = pair(playerId, tick);
      if (!before || !after || !samePawn(before, after) || !before.alive || after.alive
        || before.health === null || before.health <= 0 || after.health !== 0 || !incremented(before.deaths, after.deaths)) continue;
      const transition = evidence(0, stateAnchor(before), stateAnchor(after));
      yield { rowIndex, field: 'healthAfter', value: 0, method: 'VICTIM_ENTITY_TRANSITION', from: [transition] };
      const fatalRows = playerId ? hurtsByVictim.get(localKey(playerId, tick)) ?? [] : [];
      const fatalHit = fatalRows.at(-1);
      const precedingHits = fatalRows.slice(0, -1);
      const raw = fatalHit ? asInteger(fatalHit.row, ['dmg_health']) : null;
      const weaponAtDeath = asText(event.row, ['weapon']);
      const nativeKiller = player(event.row, ['attacker_steamid']);
      let hpBeforeFatal: number | null = before.health;
      for (const hit of precedingHits) {
        const reported = asInteger(hit.row, ['dmg_health']);
        const remaining = asInteger(hit.row, ['health']);
        if (hpBeforeFatal === null || reported === null || reported < 0 || remaining === null || remaining <= 0
          || remaining > hpBeforeFatal || ![reported, reported + 1].includes(hpBeforeFatal - remaining)) {
          hpBeforeFatal = null;
          break;
        }
        hpBeforeFatal = remaining;
      }
      if (fatalHit && fatalRows.length <= 8 && raw !== null && raw >= 0 && before.health <= 100 && raw + 1 === hpBeforeFatal
        && before.pawnHandle !== null && before.pawnHandle > 0 && before.pawnHandle < 0xffffff
        && before.pawnHandle === after.pawnHandle && !unread.includes('player_hurt') && !unread.includes('player_death')
        && fatalHit.rowIndex < rowIndex && asInteger(fatalHit.row, ['health']) === 0
        && asInteger(fatalHit.row, ['health_before']) === null && nativeKiller !== null && nativeKiller !== playerId
        && nativeKiller === player(fatalHit.row, ['attacker_steamid'])
        && isPlayerDamageWeapon(weaponAtDeath) && isPlayerDamageWeapon(asText(fatalHit.row, ['weapon']))
        && deathsByTick.get(tick)?.filter(death => death.playerId === playerId || death.playerId === null).length === 1
        && !lifecycleByTick.get(tick)?.some(row => row.name === 'player_spawn' && (row.playerId === null || row.playerId === playerId))) {
        // This is a measurement of lost HP. The two native weapon labels are retained.
        yield { rowIndex: fatalHit.rowIndex, field: 'healthBefore', value: hpBeforeFatal, method: 'LETHAL_HURT_HP_FROM_PAWN',
          from: [transition, evidence(hpBeforeFatal, ...precedingHits.map(hit => eventAnchor(hit.rowIndex)), eventAnchor(rowIndex))] };
      }
      if (!playerId || unread.some(name => name === 'player_hurt' || name === 'player_death' || name === 'bullet_damage')
        || deathsByTick.get(tick)?.length !== 1) continue;
      const hit = hurtsByVictim.get(localKey(playerId, tick));
      const bullets = bulletsByVictim.get(localKey(playerId, tick));
      if (hit?.length !== 1 || bullets?.length !== 1 || hit[0]!.rowIndex > rowIndex) continue;
      const fatal = hit[0]!;
      const weapon = asText(event.row, ['weapon']);
      if (asInteger(fatal.row, ['health']) !== 0 || !weapon || excludedWeapons.test(weapon) || asText(fatal.row, ['weapon']) !== weapon) continue;
      const attackerId = player(bullets[0]!, ['attacker_steamid']);
      if (!attackerId || attackerId === playerId) continue;
      const knownDeath = asText(event.row, ['attacker_steamid']);
      const knownHurt = asText(fatal.row, ['attacker_steamid']);
      if (knownDeath !== null && knownHurt !== null) continue;
      // When one stream contradicts a confirmed participant, retain the original
      // value and withhold the other participant instead of filling the gap.
      if ((knownDeath !== null && knownDeath !== attackerId) || (knownHurt !== null && knownHurt !== attackerId)) continue;
      const [left, right] = pair(attackerId, tick);
      if (!left || !right || !left.alive || !samePawn(left, right) || left.side === before.side || !incremented(left.kills, right.kills)) continue;
      const bullet = evidence(attackerId, { source: 'bullet-damage', tick, attackerId, victimId: playerId },
        stateAnchor(left), stateAnchor(right), eventAnchor(fatal.rowIndex));
      if (knownDeath === null) yield { rowIndex, field: 'attackerPlayerId', value: attackerId, method: 'BULLET_DAMAGE_AND_KD',
        from: [transition, bullet] };
      const confirmed = fact(rowIndex, 'attackerPlayerId');
      if (confirmed?.value === attackerId && knownHurt === null) yield {
        rowIndex: fatal.rowIndex, field: 'attackerPlayerId', value: attackerId, method: 'LETHAL_HURT_CHAIN',
        from: [confirmed, transition, bullet],
      };
    }
    for (const { row, playerId, tick, rowIndex } of hurtCandidates) {
      if (!playerId || asText(row, ['attacker_steamid']) !== null || hurtsByVictim.get(localKey(playerId, tick))?.length !== 1) continue;
      const [before, after] = pair(playerId, tick);
      if (!before || !after || !samePawn(before, after) || !before.alive || !after.alive
        || before.health === null || after.health === null || after.health <= 0 || before.health <= after.health
        || after.health !== asInteger(row, ['health']) || before.health - after.health !== asInteger(row, ['dmg_health'])) continue;
      yield { rowIndex, field: 'healthBefore', value: before.health, method: 'VICTIM_ENTITY_TRANSITION',
        from: [evidence(before.health, stateAnchor(before), stateAnchor(after))] };
      if (unread.includes('bullet_damage') || unread.includes('player_hurt')) continue;
      const weapon = asText(row, ['weapon']);
      const impacts = bulletsByVictim.get(localKey(playerId, tick));
      if (!weapon || excludedWeapons.test(weapon) || impacts?.length !== 1) continue;
      const attackerId = player(impacts[0]!, ['attacker_steamid']);
      if (!attackerId || attackerId === playerId) continue;
      const [shooterBefore, shooterAfter] = pair(attackerId, tick);
      if (!shooterBefore || !shooterAfter || !shooterBefore.alive || !samePawn(shooterBefore, shooterAfter)) continue;
      yield { rowIndex, field: 'attackerPlayerId', value: attackerId, method: 'BULLET_DAMAGE_AND_HP',
        from: [evidence(attackerId, { source: 'bullet-damage', tick, attackerId, victimId: playerId },
          stateAnchor(before), stateAnchor(after), stateAnchor(shooterBefore), stateAnchor(shooterAfter), eventAnchor(rowIndex))] };
    }
  };

  const equipment: EventFieldRule = function* () {
    for (const event of reloads) {
      const [before, after] = pair(event.playerId, event.tick);
      const item = after?.weaponDefinitionId;
      const handle = after?.weaponHandle;
      if (!before || !after || !samePawn(before, after) || !before.alive || !after.alive
        || item == null || item <= 0 || item > 65535 || item !== before.weaponDefinitionId
        || handle == null || handle <= 0 || handle === 0xffffffff || handle !== before.weaponHandle) continue;
      yield { rowIndex: event.rowIndex, field: 'weaponDefinitionId', value: item, method: 'ACTIVE_WEAPON_ON_RELOAD',
        from: [evidence(item, stateAnchor(before), stateAnchor(after))] };
    }
  };
  const lifecycle: EventFieldRule = function* () {
    for (const event of spawnCandidates) {
      const state = read(event);
      if (state?.alive !== true || state.health === null || state.health <= 0) continue;
      yield { rowIndex: event.rowIndex, field: 'observedSideNumber', value: state.side, method: 'PAWN_STATE_ON_SPAWN',
        from: [evidence(state.side, stateAnchor(state))] };
    }
  };

  const reconstructedLifeStates: NonNullable<NormalizationInput['reconstructedLifeStates']> = [];
  if (!unread.some(name => name === 'player_spawn' || name === 'player_death')) {
    for (const tick of [...lifeTicks].sort((a, b) => a - b)) for (const after of atTick.get(tick)?.values() ?? []) {
      if (!after) continue;
      const before = atTick.get(tick - 1)?.get(after.playerId);
      if (!before || before.alive === after.alive || (after.alive
        ? after.health === null || after.health <= 0
        : !samePawn(before, after) || after.health !== 0 || !incremented(before.deaths, after.deaths))) continue;
      const nativeName = after.alive ? 'player_spawn' : 'player_death';
      if ([tick - 1, tick, tick + 1].some(at => lifecycleByTick.get(at)?.some(event =>
        event.name === nativeName && (event.playerId === null || event.playerId === after.playerId)))) continue;
      reconstructedLifeStates.push({
        version: 'life-state-reconstruction@1', status: 'RECOVERED',
        playerId: after.playerId, beforeTick: before.tick, tick: after.tick, beforePawnId: before.pawnId, pawnId: after.pawnId,
        beforeAlive: before.alive, alive: after.alive, observedSideNumber: after.side,
      });
    }
  }
  return { rules: [combat, equipment, lifecycle], reconstructedLifeStates: reconstructedLifeStates.length <= 2048 ? reconstructedLifeStates : [] };
}
