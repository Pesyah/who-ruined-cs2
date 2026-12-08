import { z } from 'zod';
import { idSchema } from './internal.js';
import { serverReconciliationSchema } from './server-reconciliation.js';

const tick = z.number().int().nonnegative();
const steamId = z.string().regex(/^7656119\d{10}$/u);
const transitionValue = z.union([z.number(), z.boolean(), z.array(z.string().max(64)).max(32)]);
export const stateTransitionFieldSchema = z.enum([
  'HEALTH', 'ARMOR', 'ALIVE', 'CLIP_AMMO', 'ACTIVE_WEAPON', 'INVENTORY', 'FLASH_PROPERTY', 'DEFUSING', 'SCOPED',
]);
export const stateTransitionSchema = z.strictObject({
  id: idSchema, playerId: steamId, pawnId: tick.positive(),
  field: stateTransitionFieldSchema, weaponHandle: tick.positive().optional(),
  equippedDefinitionId: tick.positive().max(65535).optional(),
  equippedName: z.string().min(1).max(64).optional(),
  deathCounter: z.strictObject({ before: tick, after: tick }).optional(),
  before: transitionValue, after: transitionValue,
  afterTick: tick, throughTick: tick.positive(),
  certainty: z.enum(['EXACT_TICK', 'BOUNDED_INTERVAL']),
  source: z.literal('DEMOPARSER_ENTITY_SNAPSHOTS'),
}).refine(row => {
  if (row.afterTick >= row.throughTick || (row.certainty === 'EXACT_TICK') !== (row.throughTick === row.afterTick + 1)
    || JSON.stringify(row.before) === JSON.stringify(row.after) || (row.weaponHandle !== undefined) !== (row.field === 'CLIP_AMMO')) return false;
  if (row.equippedDefinitionId !== undefined && (row.field !== 'ACTIVE_WEAPON' || row.certainty !== 'EXACT_TICK')) return false;
  if (row.equippedName !== undefined && row.equippedDefinitionId === undefined) return false;
  if (row.deathCounter && (row.field !== 'ALIVE' || row.before !== true || row.after !== false || row.certainty !== 'EXACT_TICK'
    || row.deathCounter.after !== row.deathCounter.before + 1)) return false;
  switch (row.field) {
    case 'ALIVE': case 'DEFUSING': case 'SCOPED': return typeof row.before === 'boolean' && typeof row.after === 'boolean';
    case 'INVENTORY': return Array.isArray(row.before) && Array.isArray(row.after);
    default: return typeof row.before === 'number' && typeof row.after === 'number' && row.before >= 0 && row.after >= 0;
  }
});

export function capturedEquipMatchesItem(item: unknown, equippedName: string | undefined): boolean {
  if (item == null) return true;
  if (typeof item !== 'string' || equippedName === undefined) return false;
  const normalize = (value: string) => value.toLowerCase().replace(/^weapon_/u, '').replace(/[^a-z0-9]/gu, '');
  const known = normalize(item);
  return known.length > 0 && known === normalize(equippedName);
}

export const scannedActionSchema = z.strictObject({
  kind: z.enum(['WEAPON_DISCHARGE', 'BULLET_IMPACT']),
  tick: tick.positive(), actorId: steamId, targetId: steamId.nullable(),
  weaponDefinitionId: tick.positive().max(65535), anchors: z.array(idSchema).min(1).max(2),
  source: z.enum(['FIRE_BULLETS', 'FIRE_BULLETS_AND_BULLET_DAMAGE']),
}).refine(row => row.kind === 'WEAPON_DISCHARGE'
  ? row.targetId === null && row.source === 'FIRE_BULLETS' && row.anchors.length === 1
  : row.targetId !== null && row.source === 'FIRE_BULLETS_AND_BULLET_DAMAGE' && row.anchors.length === 2);

export const stateTimingEstimateSchema = z.strictObject({
  transitionId: idSchema, status: z.literal('ESTIMATED'), method: z.literal('INTERVAL_MIDPOINT'),
  estimatedTick: tick,
});
export const stateReconstructionSchema = z.strictObject({
  version: z.literal('state-reconstruction@1'),
  coverage: z.enum(['SAMPLED', 'PARTIAL']),
  coarseTicks: tick, fineTicks: tick, suspiciousIntervals: tick, exactTransitions: tick,
  limits: z.strictObject({ skippedRefinements: tick, omittedTransitions: tick, omittedKillChanges: tick }).optional(),
  transitions: z.array(stateTransitionSchema).max(2400),
  actions: z.array(scannedActionSchema).max(512),
  estimates: z.array(stateTimingEstimateSchema).max(256),
}).superRefine((data, ctx) => {
  const transitions = new Map(data.transitions.map(row => [row.id, row]));
  if (transitions.size !== data.transitions.length) ctx.addIssue({ code: 'custom', path: ['transitions'], message: 'Duplicate transition ID' });
  for (const [index, action] of data.actions.entries()) {
    const gun = transitions.get(action.anchors[0]!);
    const health = action.anchors[1] && transitions.get(action.anchors[1]);
    if (gun?.field !== 'CLIP_AMMO' || gun.playerId !== action.actorId || gun.certainty !== 'EXACT_TICK'
      || gun.throughTick !== action.tick || typeof gun.before !== 'number' || typeof gun.after !== 'number' || gun.before - gun.after !== 1
      || (action.kind === 'BULLET_IMPACT' && (!health || health.field !== 'HEALTH' || health.playerId !== action.targetId
        || health.throughTick !== action.tick || health.certainty !== 'EXACT_TICK'
        || typeof health.before !== 'number' || typeof health.after !== 'number' || health.after >= health.before))) {
      ctx.addIssue({ code: 'custom', path: ['actions', index], message: 'Action does not bind to supporting transitions' });
    }
  }
  for (const [index, estimate] of data.estimates.entries()) {
    const row = transitions.get(estimate.transitionId);
    const supported = row?.field === 'SCOPED'
      || (row?.field === 'HEALTH' && typeof row.before === 'number' && typeof row.after === 'number' && row.after < row.before);
    if (!row || !supported || row.certainty !== 'BOUNDED_INTERVAL'
      || estimate.estimatedTick !== Math.floor((row.afterTick + 1 + row.throughTick) / 2)) {
      ctx.addIssue({ code: 'custom', path: ['estimates', index], message: 'Estimate does not bind to an observed timing interval' });
    }
  }
});

export const stateReconstructionReportSchema = z.strictObject({
  schemaVersion: z.literal('state-reconstruction-report@1'), matchId: idSchema,
  stateReconstruction: stateReconstructionSchema.nullable(),
  serverReconciliation: serverReconciliationSchema.optional(),
});
export type StateTransition = z.infer<typeof stateTransitionSchema>;
export type ScannedAction = z.infer<typeof scannedActionSchema>;
export type StateReconstruction = z.infer<typeof stateReconstructionSchema>;
export type StateReconstructionReport = z.infer<typeof stateReconstructionReportSchema>;
