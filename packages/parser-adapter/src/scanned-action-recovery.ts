import type { EventFieldProof, ScannedAction, StateReconstruction, StateTransition } from '@who-ruined/match-domain';
import { asInteger, asText } from './decoding.js';
import { inferEventFields, type EventFieldRule, type FieldValue } from './event-field-engine.js';
import { toRows, type DemoParserPort, type UnknownRow } from './native-adapter.js';
import type { StateScan } from './state-transition-scanner.js';

type Anchor = EventFieldProof['anchors'][number];
const stateAnchor = (row: StateTransition): Anchor => ({ source: 'state-scan', observationId: row.id });
const evidence = (value: FieldValue, ...roots: Anchor[]) => ({ value, roots, dependencies: [] });
const key = (playerId: string, tick: number) => `${playerId}:${tick}`;
const playerId = (id: string | null): id is string => id !== null && /^7656119\d{10}$/u.test(id);

function uniqueAt(rows: readonly UnknownRow[], alias: string) {
  const index = new Map<string, UnknownRow | null>();
  for (const row of rows) {
    const id = asText(row, [alias]);
    const tick = asInteger(row, ['tick']);
    if (!playerId(id) || tick === null) continue;
    const k = key(id, tick);
    index.set(k, index.has(k) ? null : row);
  }
  return index;
}

export function reconstructScannedActions(
  scan: StateScan, path: string, parser: DemoParserPort, bulletDamage: readonly UnknownRow[],
  weaponProtocolAvailable: boolean, recordedSpraysReadable: boolean,
  capturedShots?: readonly UnknownRow[],
): StateReconstruction {
  const { report, exact, coverage } = scan;
  if (!weaponProtocolAvailable || !recordedSpraysReadable) return report;
  const damage = uniqueAt(bulletDamage, 'victim_steamid');
  const impacts = exact.filter(({ row }) => row.field === 'HEALTH' && typeof row.before === 'number' && typeof row.after === 'number'
    && row.before > row.after && !coverage.covers(row) && damage.get(key(row.playerId, row.throughTick)));
  const impactSources = new Set(impacts.flatMap(({ row }) => {
    const bullet = damage.get(key(row.playerId, row.throughTick));
    const attacker = bullet && asText(bullet, ['attacker_steamid']);
    return attacker ? [key(attacker, row.throughTick)] : [];
  }));
  const candidateClips = exact.filter(({ row, item }) => row.field === 'CLIP_AMMO' && item !== undefined && row.weaponHandle !== undefined
    && typeof row.before === 'number' && typeof row.after === 'number' && row.before - row.after === 1
    && (!coverage.coversFire(row.playerId, row.throughTick) || impactSources.has(key(row.playerId, row.throughTick))));
  if (!candidateClips.length) return report;
  if (candidateClips.length > 512) return { ...report, coverage: 'PARTIAL' };
  let shots: Map<string, UnknownRow | null>;
  try { shots = uniqueAt(capturedShots ?? toRows(parser.parseEvents(path, ['fire_bullets'])), 'user_steamid'); } catch { return report; }
  const discharges = candidateClips.filter(({ row, item }) => {
    const shot = shots.get(key(row.playerId, row.throughTick));
    return shot && asInteger(shot, ['item_def_index']) === item && asInteger(shot, ['weapon_id']) === row.weaponHandle;
  });
  const byShooter = new Map(discharges.map(({ row }, index) => [key(row.playerId, row.throughTick), index]));
  const linked = impacts.flatMap(({ row }) => {
    const bullet = damage.get(key(row.playerId, row.throughTick));
    const attackerId = bullet && asText(bullet, ['attacker_steamid']);
    if (!attackerId || attackerId === row.playerId) return [];
    const sourceIndex = byShooter.get(key(attackerId, row.throughTick));
    return sourceIndex === undefined ? [] : [{ row, attackerId, sourceIndex }];
  });
  const dischargeRule: EventFieldRule = function* () {
    for (const [rowIndex, { row, item }] of discharges.entries()) {
      if (item === undefined || row.weaponHandle === undefined) continue;
      yield { rowIndex, field: 'weaponDefinitionId', value: item, method: 'SCANNED_WEAPON_DISCHARGE', from: [
        evidence(item, stateAnchor(row), { source: 'fire-bullets', tick: row.throughTick, playerId: row.playerId, weaponHandle: row.weaponHandle }),
      ] };
    }
  };
  const impactRule: EventFieldRule = function* (read) {
    for (const [index, { row, attackerId, sourceIndex }] of linked.entries()) {
      const discharge = read(sourceIndex, 'weaponDefinitionId');
      if (!discharge) continue;
      yield { rowIndex: discharges.length + index, field: 'attackerPlayerId', value: attackerId, method: 'SCANNED_BULLET_IMPACT',
        from: [discharge, evidence(attackerId, stateAnchor(row), { source: 'bullet-damage', tick: row.throughTick, attackerId, victimId: row.playerId })] };
    }
  };
  const result = inferEventFields(() => null, [dischargeRule, impactRule]);
  if (!result) return report;
  const transitions = new Map(report.transitions.map(row => [row.id, row]));
  const actions: ScannedAction[] = [];
  for (const patch of result.patches) {
    if (patch.proof.field === 'weaponDefinitionId') {
      const { row, item } = discharges[patch.rowIndex]!;
      if (item === undefined || coverage.coversFire(row.playerId, row.throughTick)) continue;
      transitions.set(row.id, row);
      actions.push({ kind: 'WEAPON_DISCHARGE', actorId: row.playerId, targetId: null, tick: row.throughTick,
        weaponDefinitionId: item, anchors: [row.id], source: 'FIRE_BULLETS' });
    } else {
      const impact = linked[patch.rowIndex - discharges.length]!;
      const { row: clip, item } = discharges[impact.sourceIndex]!;
      if (item === undefined) continue;
      transitions.set(clip.id, clip);
      transitions.set(impact.row.id, impact.row);
      actions.push({ kind: 'BULLET_IMPACT', actorId: impact.attackerId, targetId: impact.row.playerId, tick: impact.row.throughTick,
        weaponDefinitionId: item, anchors: [clip.id, impact.row.id], source: 'FIRE_BULLETS_AND_BULLET_DAMAGE' });
    }
  }
  if (transitions.size > 2400 || actions.length > 512) return { ...report, coverage: 'PARTIAL' };
  return { ...report, actions, transitions: [...transitions.values()].sort((a, b) => a.throughTick - b.throughTick || a.id.localeCompare(b.id)) };
}
