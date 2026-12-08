import { purchaseItemKey, type PrimaryDemoEvidence } from '@who-ruined/match-domain';
import { asInteger, asText } from './decoding.js';
import { eventNameAliases } from './event-recovery.js';
import type { UnknownRow } from './native-adapter.js';
import type { ParsedDemoSnapshot } from './normalization-mapping.js';

type Wire = NonNullable<PrimaryDemoEvidence['wire']>;
const combat = new Set(['player_death', 'player_hurt', 'player_blind']);
const actionKinds = new Set(['weapon_fire', 'item_pickup', 'item_drop', 'item_purchase']);
const validId = (id: string | null) => id !== null && /^7656119\d{10}$/u.test(id) ? id : null;

export function withWireParticipants(snapshot: ParsedDemoSnapshot, wire: Wire): ParsedDemoSnapshot {
  if (!wire.localParticipants?.length && !wire.participantEvents?.length) return snapshot;
  const players = [...snapshot.players];
  const locals = new Set<string>();
  const ticks = [...snapshot.ticks];
  const events = [...snapshot.events];
  const actions = [...(snapshot.recordedActions ?? [])];
  for (const local of wire.localParticipants ?? []) {
    const teammate = local.teammateSteamId && snapshot.players.find(row => asText(row, ['steamid']) === local.teammateSteamId);
    // The parser roster serves as the stable team anchor across side switches.
    const side = teammate ? asInteger(teammate, ['team_number', 'team_num']) : null;
    if (side !== 2 && side !== 3) continue;
    players.push({ wrc_player_id: local.id, name: local.name, team_number: side });
    locals.add(local.id);
    for (const tick of new Set(local.liveStarts)) {
      // Infer the side only when the stable teammate is observed in this tick.
      const observed = snapshot.ticks.filter(row => row.tick === tick && row.steamid === local.teammateSteamId);
      const side = observed.length === 1 ? asInteger(observed[0]!, ['team_num', 'team_number']) : null;
      if (side === 2 || side === 3) ticks.push({ wrc_player_id: local.id, tick, team_num: side, is_alive: true });
    }
  }
  const key = (name: string | null, tick: number | null) => `${name}:${tick}`;
  const eventSlots = new Map<string, number[]>();
  const actionSlots = new Map<string, number[]>();
  const recoveredAttackers = new Map((snapshot.eventFieldRecovery?.patches ?? [])
    .filter(patch => patch.proof.field === 'attackerPlayerId')
    .map(patch => [patch.rowIndex, patch.value]));
  const index = (slots: Map<string, number[]>, name: string | null, tick: number | null, at: number) => {
    const slot = key(name, tick);
    const values = slots.get(slot) ?? [];
    values.push(at);
    slots.set(slot, values);
  };
  events.forEach((row, i) => index(eventSlots, asText(row, eventNameAliases), asInteger(row, ['tick']), i));
  actions.forEach((row, i) => index(actionSlots, row.eventName, row.tick, i));
  const wireSlots = new Map<string, number[]>();
  const observations = wire.participantEvents ?? [];
  observations.forEach((row, i) => index(wireSlots, row.eventName, row.tick, i));
  let actionIndex = actions.reduce((max, row) => Math.max(max, row.rowIndex + 1), events.length);
  const sameItem = (left: string | null, right: unknown) =>
    left === null || typeof right !== 'string' || purchaseItemKey(left) === purchaseItemKey(right);
  const usable = (id: string | undefined) => id !== undefined && (locals.has(id) || validId(id)) ? id : null;
  for (const row of observations) {
    const { eventName, tick, fields } = row;
    const rawActor = usable(row.actorId);
    const rawTarget = usable(row.targetId);
    const rawAssister = usable(row.assisterId);
    const local = [row.actorId, row.targetId, row.assisterId].some(id => id !== undefined && locals.has(id));
    const slot = key(eventName, tick);
    const peers = wireSlots.get(slot) ?? [];
    if (actionKinds.has(eventName)) {
      if (!rawActor) continue;
      const item = typeof fields.item === 'string' ? fields.item : typeof fields.weapon === 'string' ? fields.weapon : null;
      const definition = typeof fields.defindex === 'number' ? fields.defindex : null;
      const candidates = actionSlots.get(slot) ?? [];
      const matching = candidates.filter(i => {
        const action = actions[i]!;
        return (action.playerId === null || action.playerId === rawActor)
          && (definition === null || action.definitionId === null || action.definitionId === definition)
          && sameItem(action.item, item);
      });
      const potentialOwners = new Set(peers.map(i => observations[i]!).filter(other =>
        (definition === null || other.fields.defindex === definition) && sameItem(item, other.fields.item ?? other.fields.weapon))
        .map(other => other.actorId));
      if (matching.length === 1 && potentialOwners.size === 1) {
        const i = matching[0]!;
        const action = actions[i]!;
        actions[i] = { ...action, playerId: rawActor, item: action.item ?? item, definitionId: action.definitionId ?? definition };
      } else if (local && candidates.length === 0 && peers.length === 1 && item !== null) {
        index(actionSlots, eventName, tick, actions.length);
        actions.push({ eventName: eventName as typeof actions[number]['eventName'], rowIndex: actionIndex++,
          tick, playerId: rawActor, item, definitionId: definition });
      }
      continue;
    }
    if (!local && (eventName !== 'item_equip' || rawActor === null)) continue;
    const distinctActor = combat.has(eventName);
    const actorKey = distinctActor ? 'attacker_steamid' : 'user_steamid';
    const fits = (value: string | null, expected: string | null) => value === null || expected === null || value === expected;
    const candidates = eventSlots.get(slot) ?? [];
    const matching = candidates.filter(i => {
      const old = events[i]!;
      return fits(validId(asText(old, [actorKey])), rawActor)
        && (rawActor === null || !recoveredAttackers.has(i) || rawActor === recoveredAttackers.get(i))
        && (!distinctActor || fits(validId(asText(old, ['user_steamid', 'victim_steamid'])), rawTarget))
        && fits(validId(asText(old, ['assister_steamid'])), rawAssister)
        && sameItem(asText(old, ['item', 'weapon']), fields.item ?? fields.weapon)
        && (typeof fields.defindex !== 'number' || asInteger(old, ['defindex']) === null || asInteger(old, ['defindex']) === fields.defindex);
    });
    const changes: UnknownRow = {
      ...(rawActor ? { wrc_actor_id: rawActor } : {}),
      ...(rawTarget ? { wrc_target_id: rawTarget } : {}),
      ...(rawAssister ? { wrc_assister_id: rawAssister } : {}),
    };
    if (matching.length === 1 && peers.length === 1) {
      const i = matching[0]!;
      events[i] = { ...events[i]!, ...changes };
    } else if (local && candidates.length === 0 && peers.length === 1) {
      index(eventSlots, eventName, tick, events.length);
      events.push({ ...fields, ...changes, event_name: eventName, tick });
    }
  }
  return { ...snapshot, players, ticks, events, ...(actions.length ? { recordedActions: actions } : {}) };
}
