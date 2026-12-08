import { z } from 'zod';

const index = z.number().int().nonnegative();
const steamId = z.string().regex(/^7656119\d{10}$/u);
const position = z.tuple([z.number(), z.number(), z.number()]);
const scalar = z.union([z.number(), z.string().max(128), z.boolean(), z.null()]);

export const combatContextSchema = z.record(z.string().max(64), scalar);

export const encounterFrameSchema = z.strictObject({
  tick: index, playerId: steamId, pawn: index.positive(),
  position, view: z.tuple([z.number(), z.number()]).nullable(), velocity: position.nullable(),
  alive: z.boolean().nullable(), health: index.max(100).nullable(), armor: index.nullable(),
  weaponHandle: index.positive().nullable(), weaponDefinition: index.positive().nullable(), magazine: index.nullable(),
  hasBomb: z.boolean().nullable(), flashDuration: z.number().nonnegative().nullable(),
  onGround: z.boolean().optional(), fallVelocity: z.number().nonnegative().optional(),
});
export type EncounterFrame = z.infer<typeof encounterFrameSchema>;
export const enemyDamageFrameSchema = encounterFrameSchema.pick({
  tick: true, playerId: true, pawn: true, health: true, alive: true,
}).required().extend({ health: index.max(100), alive: z.boolean() });
export type EnemyDamageFrame = z.infer<typeof enemyDamageFrameSchema>;
export const projectileWindowTicks = 3;

/** Source 2 reports integer damage and health separately. A one-HP difference can
 * arise from quantization. It can support an estimate, never a rewrite of either field. */
export function supportsSampledHealthLoss(before: number, after: number, reported: unknown): boolean {
  if (typeof reported !== 'number' || reported < 0 || !Number.isSafeInteger(reported) || before <= after) return false;
  const difference = before - after - Math.min(reported, before);
  return difference === 0 || difference === 1;
}

export function sampledHealthAmounts(before: Pick<EncounterFrame, 'alive' | 'health' | 'pawn'> | undefined,
  after: Pick<EncounterFrame, 'health' | 'pawn'> | undefined,
  steps: readonly { healthAfter: unknown; reportedDamage: unknown }[]): number[] | undefined {
  if (before?.alive !== true || before.health === null || after?.health == null || before.pawn !== after.pawn) return;
  const known = steps.flatMap((step, index) => typeof step.healthAfter === 'number'
    ? [{ ...step, healthAfter: step.healthAfter, index }] : []);
  if (known.length === 0 || known.length !== steps.length) return;
  if (known.length === 1 && known[0]?.reportedDamage === 0 && known[0].healthAfter === before.health && before.health === after.health) {
    return [0];
  }
  const amounts: number[] = [];
  let health = before.health;
  // Distinct decreasing HP endpoints give an order independent of the parser's row index.
  for (const step of known.sort((left, right) => right.healthAfter - left.healthAfter)) {
    if (!supportsSampledHealthLoss(health, step.healthAfter, step.reportedDamage)) return;
    amounts[step.index] = health - step.healthAfter;
    health = step.healthAfter;
  }
  return health === after.health ? amounts : undefined;
}

export function sampledHealthSequence(before: EncounterFrame | undefined, after: EncounterFrame | undefined,
  steps: readonly { healthAfter: unknown; reportedDamage: unknown }[]): boolean {
  return sampledHealthAmounts(before, after, steps)?.some(value => value > 0) ?? false;
}

export function sampledLanding(before: EncounterFrame | undefined, after: EncounterFrame | undefined,
  earlier: EncounterFrame | undefined): boolean {
  if (before?.alive !== true || after === undefined || before.pawn !== after.pawn
    || before.tick + 1 !== after.tick || before.onGround !== false || after.onGround !== true) return false;
  const reset = before.fallVelocity !== undefined && before.fallVelocity > 0 && after.fallVelocity === 0;
  const observedDescent = earlier?.pawn === before.pawn && earlier.tick + 1 === before.tick
    && earlier.onGround === false && earlier.position[2] > before.position[2] && before.position[2] > after.position[2];
  return reset || observedDescent;
}

export function sampledArmorLoss(before: EncounterFrame | undefined, after: EncounterFrame | undefined,
  armorAfter: unknown, reportedDamage: unknown): boolean {
  return before?.alive === true && after !== undefined && before.pawn === after.pawn
    && before.tick + 1 === after.tick && before.armor !== null && after.armor !== null
    && after.armor === armorAfter && typeof reportedDamage === 'number' && reportedDamage > 0
    && supportsSampledHealthLoss(before.armor, after.armor, reportedDamage);
}

export const replayProjectileOwnerSchema = z.strictObject({
  kind: z.enum(['FLASH', 'HE', 'SMOKE', 'DECOY']), entityId: index.positive(), detonationTick: index,
  observations: z.tuple([
    z.strictObject({ tick: index, actorId: steamId, position }),
    z.strictObject({ tick: index, actorId: steamId, position }),
  ]),
}).refine(record => record.observations[0].actorId === record.observations[1].actorId
  && record.observations[0].tick + 1 === record.observations[1].tick
  && (record.observations[1].tick === record.detonationTick || record.observations[1].tick + 1 === record.detonationTick));
export type ReplayProjectileOwner = z.infer<typeof replayProjectileOwnerSchema>;

const encounterEvidenceSchema = z.strictObject({
  version: z.literal('encounter-observations@1'),
  requestedTicks: index, skippedTicks: index, unavailableTicks: index,
  frames: z.array(encounterFrameSchema).max(20000),
}).refine(value => value.skippedTicks + value.unavailableTicks <= value.requestedTicks
  && new Set(value.frames.map(frame => `${frame.tick}:${frame.playerId}`)).size === value.frames.length);

export const wireDemoEvidenceSchema = z.strictObject({
  source: z.literal('demoinfocs@6.0.0-rc.2'),
  localParticipants: z.array(z.strictObject({
    id: z.string().regex(/^local_\d+_\d+$/u), name: z.string().min(1).max(160), side: z.union([z.literal(2), z.literal(3)]),
    teammateSteamId: steamId.optional(), liveStarts: z.array(index).max(128).optional(),
  })).max(64).refine(rows => new Set(rows.map(row => row.id)).size === rows.length).optional(),
  participantEvents: z.array(z.strictObject({
    eventName: z.string().regex(/^[a-z_]{1,48}$/u), tick: index,
    actorId: z.string().regex(/^(?:7656119\d{10}|local_\d+_\d+)$/u).optional(),
    targetId: z.string().regex(/^(?:7656119\d{10}|local_\d+_\d+)$/u).optional(),
    assisterId: z.string().regex(/^(?:7656119\d{10}|local_\d+_\d+)$/u).optional(),
    fields: combatContextSchema,
  })).max(12000).optional(),
  plantedBombs: z.array(z.strictObject({
    entityId: index.positive(), generation: index, tick: index, ownerId: steamId.nullable(),
    position: position.nullable(), ticking: z.boolean().nullable(),
  })).max(128).refine(rows => new Set(rows.map(row => `${row.entityId}:${row.generation}`)).size === rows.length).optional(),
  hostageStates: z.array(z.strictObject({
    entityId: index.positive(), generation: index, tick: index, before: index.max(7), after: index.max(7),
    leaderId: steamId.nullable(),
  }).refine(row => row.before !== row.after)).max(512).optional(),
  itemTransfers: z.array(z.strictObject({
    entityId: index.positive(), generation: index, definitionId: index.positive(),
    previousOwnerId: steamId, newOwnerId: steamId, dropTick: index, pickupTick: index,
  }).refine(row => row.previousOwnerId !== row.newOwnerId && row.dropTick <= row.pickupTick)).max(4096).optional(),
  infernos: z.array(z.strictObject({
    entityId: index, generation: index, startTick: index,
    deletedTick: index.nullable(), fireOutTick: index.nullable(),
    samples: z.array(z.strictObject({
      tick: index, throughTick: index, count: index.max(256).nullable(),
      continuous: z.boolean(),
      patches: z.array(z.strictObject({ burning: z.boolean().nullable(), position: position.nullable() })).max(256),
    }).refine(sample => sample.throughTick >= sample.tick && (sample.count ?? 0) === sample.patches.length)).max(512),
  })).max(512),
  connections: z.array(z.strictObject({
    rowIndex: index, tick: index, serverTick: index.nullable(), playerId: steamId,
    eventName: z.enum(['player_connect', 'player_connect_full']),
  })).max(1024),
  refundObservations: z.array(z.strictObject({
    tick: index, playerId: steamId, item: z.string().min(1).max(64), entityId: index.nullable(),
    money: z.strictObject({ balanceBefore: index, balanceAfter: index, spentBefore: index, spentAfter: index })
      .refine(row => row.balanceAfter > row.balanceBefore && row.balanceAfter - row.balanceBefore === row.spentBefore - row.spentAfter)
      .optional(),
  })).max(4096),
});

export const primaryDemoEvidenceSchema = z.strictObject({
  version: z.literal('primary-demo-evidence@1'),
  sourceVersion: z.strictObject({
    patch: z.string().regex(/^\d{1,15}$/u).nullable(),
    fullPackets: z.string().regex(/^\d{1,15}$/u).nullable(),
  }).optional(),
  purchases: z.array(z.strictObject({
    rowIndex: index, tick: index, playerId: steamId.nullable(), item: z.string().max(64).nullable(),
    cost: index.nullable(), inventorySlot: index.nullable(), wasSold: z.boolean().nullable(),
    status: z.enum(['CONFIRMED', 'UNRESOLVED', 'SOLD_MARKER', 'CONFLICTING_SOLD_MARKER', 'REFUND_CONFIRMED']),
    inferredFrom: z.enum(['PICKUP_AND_WALLET', 'INVENTORY_AND_WALLET']).optional(),
    balanceDelta: z.number().int().nullable(), spentDelta: z.number().int().nullable(),
    inventoryDelta: z.number().int().nullable(), itemHandle: index.nullable(),
    equipmentChange: z.discriminatedUnion('field', [
      z.strictObject({ field: z.literal('ARMOR'), before: index, after: index })
        .refine(change => change.before < change.after),
      z.strictObject({ field: z.literal('HELMET'), before: z.literal(false), after: z.literal(true) }),
      z.strictObject({ field: z.literal('KIT'), before: z.literal(false), after: z.literal(true) }),
    ]).optional(),
  })).max(8000).optional(),
  ballistics: z.array(z.strictObject({
    eventName: z.enum(['bullet_damage', 'fire_bullets', 'weapon_zoom']),
    rowIndex: index, tick: index, actorId: steamId.nullable(), targetId: steamId.nullable(),
    fields: combatContextSchema,
  })).max(24000).optional(),
  defuseStops: z.array(z.strictObject({
    playerId: steamId, pawnHandle: index, plantTick: index, beginTick: index,
    lastActiveTick: index, firstInactiveTick: index,
  }).refine(stop => stop.plantTick <= stop.beginTick && stop.beginTick <= stop.lastActiveTick
    && stop.lastActiveTick < stop.firstInactiveTick)).max(128).optional(),
  encounters: encounterEvidenceSchema.optional(),
  enemyDamageFrames: z.array(enemyDamageFrameSchema).max(8192)
    .refine(rows => new Set(rows.map(row => `${row.playerId}:${row.tick}`)).size === rows.length).optional(),
  damageCounterSamples: z.array(z.strictObject({ tick: index, playerId: steamId, damage: index })).max(6000)
    .refine(rows => new Set(rows.map(row => `${row.playerId}:${row.tick}`)).size === rows.length).optional(),
  resetHurtSamples: z.array(z.strictObject({ tick: index, playerId: steamId, pawn: index.positive(), before: index.max(100),
    after: index.max(99), amount: index.positive().max(100) }).refine(row => row.before - row.after === row.amount)).max(128).optional(),
  terminalPlayers: z.array(z.strictObject({ tick: index, playerId: steamId, alive: z.boolean() })).max(1280).optional(),
  replayProjectileOwners: z.array(replayProjectileOwnerSchema).max(512).optional(),
  wire: wireDemoEvidenceSchema.optional(),
});

export type PrimaryDemoEvidence = z.infer<typeof primaryDemoEvidenceSchema>;
export type WireDemoEvidence = z.infer<typeof wireDemoEvidenceSchema>;

export function hasNearbyBurningPatch(wire: WireDemoEvidence | undefined, tick: number, position: EncounterFrame['position']): boolean {
  return wire?.infernos.some(inferno => inferno.samples.some(sample => sample.tick <= tick && sample.throughTick >= tick
    && sample.patches.some(patch => patch.burning !== false && patch.position
      && Math.abs(patch.position[2] - position[2]) <= 88
      && Math.hypot(patch.position[0] - position[0], patch.position[1] - position[1]) <= 88))) ?? false;
}

export function purchaseItemKey(item: string): string {
  return item.toLowerCase().replace(/^weapon_/u, '').replace(/[^a-z0-9]/gu, '')
    .replace(/^highexplosivegrenade$/u, 'hegrenade');
}
