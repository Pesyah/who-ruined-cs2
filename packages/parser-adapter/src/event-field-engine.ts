import {
  eventFieldConflictSchema, eventFieldProofSchema, eventFieldRecoveryVersion, extendedEventFieldRecoveryVersion,
  isLegacyEventAnchor, isLegacyEventField, isLegacyEventFieldMethod, propagateRecovery, type RecoveryClaim, type RecoveryFact,
  type EventField, type EventFieldProof, type EventFieldRecovery,
} from '@who-ruined/match-domain';
import { z } from 'zod';

const rowIndexSchema = z.number().int().nonnegative();
const maxEntries = 8192;
export const eventFieldPatchSchema = z.strictObject({
  rowIndex: rowIndexSchema,
  proof: eventFieldProofSchema,
  value: z.union([z.string().min(1).max(64), z.boolean(), z.number().int(), z.tuple([z.number(), z.number(), z.number()])]),
}).refine(({ proof, value }) => {
  switch (proof.field) {
    case 'attackerPlayerId': return typeof value === 'string' && /^7656119\d{10}$/u.test(value);
    case 'flashOrigin': return Array.isArray(value);
    case 'site': return typeof value === 'string';
    case 'hasKit': return typeof value === 'boolean';
    case 'healthAfter': return value === 0;
    case 'healthBefore': return typeof value === 'number' && value > 0;
    case 'weaponDefinitionId': return typeof value === 'number' && value > 0 && value <= 65535;
    case 'observedSideNumber': return value === 2 || value === 3;
    case 'objectId': return typeof value === 'number' && value !== 0 && value !== -1 && value >= -0x8000 && value < 0xffff;
  }
});
export const eventFieldResultSchema = z.strictObject({
  version: z.enum([eventFieldRecoveryVersion, extendedEventFieldRecoveryVersion]),
  patches: z.array(eventFieldPatchSchema).max(maxEntries),
  conflicts: z.array(z.strictObject({ rowIndex: rowIndexSchema, conflict: eventFieldConflictSchema })).max(maxEntries),
}).refine(value => value.version === extendedEventFieldRecoveryVersion
  || (value.patches.every(({ proof }) => isLegacyEventField(proof.field) && isLegacyEventFieldMethod(proof.method)
    && proof.anchors.every(isLegacyEventAnchor))
    && value.conflicts.every(({ conflict }) => isLegacyEventField(conflict.field)
      && conflict.anchors.every(isLegacyEventAnchor))));

type Patch = z.infer<typeof eventFieldPatchSchema>;
export type EventFieldResult = z.infer<typeof eventFieldResultSchema>;
export type FieldValue = Patch['value'];
type Anchor = EventFieldProof['anchors'][number];
type FieldKey = `${number}:${EventField}`;
type Fact = RecoveryFact<FieldValue, Anchor, FieldKey>;
interface Proposal {
  rowIndex: number;
  field: EventField;
  value: FieldValue;
  method: EventFieldProof['method'];
  from: Fact[];
}
type ReadFact = (rowIndex: number, field: EventField) => Fact | undefined;
export type EventFieldRule = (read: ReadFact) => Iterable<Proposal>;
const keyOf = (rowIndex: number, field: EventField): FieldKey => `${rowIndex}:${field}`;
export const eventAnchor = (rowIndex: number): Anchor => ({ source: 'event', rowIndex });

export function inferEventFields(original: (rowIndex: number, field: EventField) => FieldValue | null, rules: EventFieldRule[]): EventFieldResult | undefined {
  const split = (key: FieldKey) => {
    const [row, field] = key.split(':') as [string, EventField];
    return { rowIndex: Number(row), field };
  };
  const result = propagateRecovery<FieldKey, FieldValue, Anchor, EventFieldProof['method']>({
    original: key => {
      const { rowIndex, field } = split(key);
      const value = original(rowIndex, field);
      return value === null ? undefined : { value, roots: [eventAnchor(rowIndex)], dependencies: [key] };
    },
    rules: rules.map(rule => function* (read): Iterable<RecoveryClaim<FieldKey, FieldValue, Anchor, EventFieldProof['method']>> {
      for (const { rowIndex, field, value, from, method } of rule((row, name) => read(keyOf(row, name)))) {
        yield { key: keyOf(rowIndex, field), value, from, detail: method };
      }
    }),
    matches: (left, right) => JSON.stringify(left) === JSON.stringify(right),
    maxFacts: maxEntries,
  });
  if (!result || (!result.derived.size && !result.blocked.size)) return undefined;
  const patches = [...result.derived].map(([key, { fact, detail }]): Patch => {
    const { rowIndex, field } = split(key);
    return { rowIndex, value: fact.value, proof: { status: 'RECOVERED', field, method: detail, anchors: fact.roots } };
  });
  const conflicts = [...result.blocked].map(([key, anchors]) => {
    const { rowIndex, field } = split(key);
    return { rowIndex, conflict: { field, anchors } };
  });
  const extended = patches.some(({ proof }) => !isLegacyEventField(proof.field) || !isLegacyEventFieldMethod(proof.method))
    || conflicts.some(({ conflict }) => !isLegacyEventField(conflict.field) || !conflict.anchors.every(isLegacyEventAnchor));
  return { version: extended ? extendedEventFieldRecoveryVersion : eventFieldRecoveryVersion, patches, conflicts };
}

export function indexEventFieldResults(result: EventFieldResult | undefined, rowCount: number) {
  const byRow = new Map<number, { values: Map<EventField, FieldValue>; recovery: EventFieldRecovery }>();
  if (!result) return byRow;
  const get = (index: number) => {
    if (index >= rowCount) throw new RangeError('Event field recovery row is outside the snapshot');
    let entry = byRow.get(index);
    if (!entry) {
      entry = { values: new Map(), recovery: { version: result.version, fields: [], conflicts: [] } };
      byRow.set(index, entry);
    }
    return entry;
  };
  for (const { rowIndex, proof, value } of result.patches) {
    const entry = get(rowIndex);
    if (entry.values.has(proof.field) || proof.anchors.some(anchor => anchor.source === 'event' && anchor.rowIndex >= rowCount)) {
      throw new RangeError('Invalid event field recovery binding');
    }
    entry.values.set(proof.field, value);
    entry.recovery.fields.push(proof);
  }
  for (const { rowIndex, conflict } of result.conflicts) {
    const entry = get(rowIndex);
    if (entry.values.has(conflict.field) || entry.recovery.conflicts.some(item => item.field === conflict.field)
      || conflict.anchors.some(anchor => anchor.source === 'event' && anchor.rowIndex >= rowCount)) {
      throw new RangeError('Invalid event field conflict binding');
    }
    entry.recovery.conflicts.push(conflict);
  }
  return byRow;
}
