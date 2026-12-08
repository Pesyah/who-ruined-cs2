import { z } from 'zod';

export const eventFieldRecoveryVersion = 'event-field-recovery@1';
export const extendedEventFieldRecoveryVersion = 'event-field-recovery@2';
const legacyFields = ['attackerPlayerId', 'flashOrigin', 'site', 'hasKit'] as const;
const legacyMethods = ['FLASH_ENTITY_AT_DETONATION', 'PLANTED_BOMB_LIFECYCLE', 'DEFUSER_ENTITY_TRANSITION'] as const;
export const eventFieldSchema = z.enum([...legacyFields, 'healthAfter', 'healthBefore', 'weaponDefinitionId', 'observedSideNumber', 'objectId']);
export const eventFieldMethodSchema = z.enum([
  ...legacyMethods, 'VICTIM_ENTITY_TRANSITION', 'BULLET_DAMAGE_AND_KD', 'LETHAL_HURT_CHAIN',
  'ACTIVE_WEAPON_ON_RELOAD', 'PAWN_STATE_ON_SPAWN',
  'SCANNED_WEAPON_DISCHARGE', 'SCANNED_BULLET_IMPACT',
  'BULLET_DAMAGE_AND_HP',
  'LETHAL_HURT_HP_FROM_PAWN',
]);
const methodsByField: Record<EventField, readonly EventFieldProof['method'][]> = {
  attackerPlayerId: ['FLASH_ENTITY_AT_DETONATION', 'BULLET_DAMAGE_AND_KD', 'LETHAL_HURT_CHAIN', 'SCANNED_BULLET_IMPACT', 'BULLET_DAMAGE_AND_HP'],
  flashOrigin: ['FLASH_ENTITY_AT_DETONATION'],
  site: ['PLANTED_BOMB_LIFECYCLE'],
  hasKit: ['DEFUSER_ENTITY_TRANSITION'],
  healthAfter: ['VICTIM_ENTITY_TRANSITION'],
  healthBefore: ['VICTIM_ENTITY_TRANSITION', 'LETHAL_HURT_HP_FROM_PAWN'],
  weaponDefinitionId: ['ACTIVE_WEAPON_ON_RELOAD', 'SCANNED_WEAPON_DISCHARGE'],
  observedSideNumber: ['PAWN_STATE_ON_SPAWN'],
  objectId: ['PLANTED_BOMB_LIFECYCLE'],
};
const playerId = z.string().regex(/^7656119\d{10}$/u);
const tick = z.number().int().nonnegative();
export const eventFieldAnchorSchema = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('event'), rowIndex: tick }),
  z.strictObject({ source: z.literal('defuser'), tick, playerId }),
  z.strictObject({ source: z.literal('round-window'), afterTick: z.number().int().nonnegative(), throughTick: z.number().int().positive() })
    .refine(anchor => anchor.afterTick < anchor.throughTick),
  z.strictObject({ source: z.literal('player-state'), tick, playerId, pawnId: tick.positive() }),
  z.strictObject({ source: z.literal('bullet-damage'), tick, attackerId: playerId, victimId: playerId }),
  z.strictObject({ source: z.literal('state-scan'), observationId: z.string().min(1).max(128) }),
  z.strictObject({ source: z.literal('fire-bullets'), tick, playerId, weaponHandle: tick.positive() }),
]);
export const eventFieldProofSchema = z.strictObject({
  status: z.literal('RECOVERED'), field: eventFieldSchema, method: eventFieldMethodSchema,
  anchors: z.array(eventFieldAnchorSchema).min(1).max(16),
}).refine(proof => methodsByField[proof.field].includes(proof.method));
export const eventFieldConflictSchema = z.strictObject({
  field: eventFieldSchema, anchors: z.array(eventFieldAnchorSchema).min(1).max(16),
});
export const eventFieldRecoverySchema = z.strictObject({
  version: z.enum([eventFieldRecoveryVersion, extendedEventFieldRecoveryVersion]),
  fields: z.array(eventFieldProofSchema).max(eventFieldSchema.options.length),
  conflicts: z.array(eventFieldConflictSchema).max(eventFieldSchema.options.length),
}).refine(value => value.version === extendedEventFieldRecoveryVersion
  || (value.fields.length <= 4 && value.conflicts.length <= 4
    && value.fields.every(proof => isLegacyEventField(proof.field) && isLegacyEventFieldMethod(proof.method)
      && proof.anchors.every(isLegacyEventAnchor))
    && value.conflicts.every(conflict => isLegacyEventField(conflict.field)
      && conflict.anchors.every(isLegacyEventAnchor))));

export function isLegacyEventField(field: EventField): boolean {
  return legacyFields.some(legacy => legacy === field);
}

export function isLegacyEventFieldMethod(method: EventFieldProof['method']): boolean {
  return legacyMethods.some(legacy => legacy === method);
}

export function isLegacyEventAnchor(anchor: EventFieldProof['anchors'][number]): boolean {
  return anchor.source === 'event' || anchor.source === 'defuser' || anchor.source === 'round-window';
}

export const reconstructedLifeStateSchema = z.strictObject({
  version: z.literal('life-state-reconstruction@1'), status: z.literal('RECOVERED'),
  playerId, beforeTick: tick, tick: tick.positive(),
  beforePawnId: tick.positive(), pawnId: tick.positive(),
  beforeAlive: z.boolean(), alive: z.boolean(), observedSideNumber: z.union([z.literal(2), z.literal(3)]),
}).refine(row => row.tick === row.beforeTick + 1 && row.beforeAlive !== row.alive
  && (row.alive || row.beforePawnId === row.pawnId));

export type EventField = z.infer<typeof eventFieldSchema>;
export type EventFieldProof = z.infer<typeof eventFieldProofSchema>;
export type EventFieldRecovery = z.infer<typeof eventFieldRecoverySchema>;
export type ReconstructedLifeState = z.infer<typeof reconstructedLifeStateSchema>;
