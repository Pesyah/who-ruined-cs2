export interface RecoveryFact<Value, Anchor, Key extends string = string> {
  value: Value;
  roots: Anchor[];
  dependencies: Key[];
}

export interface RecoveryClaim<Key extends string, Value, Anchor, Detail> {
  key: Key;
  value: Value;
  from: RecoveryFact<Value, Anchor, Key>[];
  detail: Detail;
}

type Read<Key extends string, Value, Anchor> = (key: Key) => RecoveryFact<Value, Anchor, Key> | undefined;

export function propagateRecovery<Key extends string, Value, Anchor, Detail>(options: {
  original: Read<Key, Value, Anchor>;
  rules: Array<(read: Read<Key, Value, Anchor>) => Iterable<RecoveryClaim<Key, Value, Anchor, Detail>>>;
  matches: (left: Value, right: Value) => boolean;
  maxFacts: number;
}) {
  type Fact = RecoveryFact<Value, Anchor, Key>;
  type Evidence = { key: Key; fact: Fact; detail: Detail; rule: number; inputs: Array<[Key, Fact | undefined]> };
  type Derived = { fact: Fact; detail: Detail; wave: number };
  const originals = new Map<Key, Fact | undefined>();
  const original = (key: Key) => {
    if (!originals.has(key)) originals.set(key, options.original(key));
    return originals.get(key);
  };
  const derived = new Map<Key, Derived>();
  const blocked = new Map<Key, Anchor[]>();
  const bySlot = new Map<Key, Set<Evidence>>();
  const byInput = new Map<Key, Set<Evidence>>();
  const byRule = options.rules.map(() => [] as Evidence[]);
  const subscribers = new Map<Key, Set<number>>();
  const subscriptions = options.rules.map(() => new Set<Key>());
  const unique = (roots: Anchor[]) => [...new Map(roots.map(root => [JSON.stringify(root), root])).values()];
  const get: Read<Key, Value, Anchor> = key => blocked.has(key) ? undefined : original(key) ?? derived.get(key)?.fact;
  const index = (map: Map<Key, Set<Evidence>>, key: Key, entry: Evidence) => {
    const bucket = map.get(key) ?? new Set<Evidence>();
    bucket.add(entry);
    map.set(key, bucket);
  };
  const remove = (map: Map<Key, Set<Evidence>>, key: Key, entry: Evidence) => {
    const bucket = map.get(key);
    bucket?.delete(entry);
    if (bucket?.size === 0) map.delete(key);
  };
  let pending = new Set(options.rules.map((_, index) => index));
  let wave = 0;
  let evaluations = 0;
  let retracted = 0;
  let reconsidered = 0;
  let reconciliationSteps = 0;
  let claims = 0;
  const maxEvaluations = options.rules.length + 8 * options.maxFacts;
  while (pending.size) {
    wave++;
    const active = pending;
    pending = new Set();
    const dirty = new Set<Key>();
    for (const rule of active) {
      if (++evaluations > maxEvaluations) return undefined;
      const observed = subscriptions[rule]!;
      for (const key of observed) {
        const listeners = subscribers.get(key);
        listeners?.delete(rule);
        if (listeners?.size === 0) subscribers.delete(key);
      }
      observed.clear();
      const read: Read<Key, Value, Anchor> = key => {
        observed.add(key);
        const listeners = subscribers.get(key) ?? new Set<number>();
        listeners.add(rule);
        subscribers.set(key, listeners);
        return get(key);
      };
      for (const entry of byRule[rule]!) {
        remove(bySlot, entry.key, entry);
        for (const [key] of entry.inputs) remove(byInput, key, entry);
        dirty.add(entry.key);
        claims--;
      }
      const entries: Evidence[] = [];
      byRule[rule] = entries;
      for (const { key, value, from, detail } of options.rules[rule]!(read)) {
        const dependencies = [...new Set(from.flatMap(fact => fact.dependencies))];
        if (dependencies.includes(key)) continue;
        const roots = unique(from.flatMap(fact => fact.roots));
        if (roots.length === 0 || roots.length > 16) continue;
        const inputs = dependencies.map(dependency => [dependency, get(dependency)] as [Key, Fact | undefined]);
        const entry = { key, fact: { value, roots, dependencies: [...dependencies, key] }, detail, rule, inputs };
        entries.push(entry);
        index(bySlot, key, entry);
        for (const [dependency] of inputs) index(byInput, dependency, entry);
        dirty.add(key);
        if (++claims > 8 * options.maxFacts || bySlot.size + derived.size > 2 * options.maxFacts) return undefined;
      }
    }

    // Withdraw stale dependent claims before publishing a wave. A conflict
    // records current evidence only and can clear when one proof is withdrawn.
    for (const key of dirty) {
      dirty.delete(key);
      if (++reconciliationSteps > 4 * maxEvaluations) return undefined;
      const before = get(key);
      const previous = derived.get(key);
      const wasBlocked = blocked.has(key);
      const candidates = [...bySlot.get(key) ?? []].filter(entry => entry.inputs.every(([dependency, fact]) => get(dependency) === fact));
      const winner = candidates[0];
      const base = original(key);
      const facts = [...(base ? [base] : []), ...candidates.map(entry => entry.fact)];
      const disputed = winner && facts.some(fact => !options.matches(fact.value, winner.fact.value));
      if (disputed) {
        const conflicting = before ? facts.filter(fact => !options.matches(fact.value, before.value)) : [];
        const current = unique([...conflicting, ...facts].flatMap(fact => fact.roots)).slice(0, 16);
        const older = blocked.get(key);
        const serialized = new Set(current.map(root => JSON.stringify(root)));
        blocked.set(key, older?.length === current.length && older.every(root => serialized.has(JSON.stringify(root))) ? older : current);
        derived.delete(key);
      } else {
        if (wasBlocked && (winner || base)) reconsidered++;
        blocked.delete(key);
        if (!winner || base) derived.delete(key);
        else if (!previous || !options.matches(previous.fact.value, winner.fact.value)
          || previous.detail !== winner.detail || JSON.stringify(previous.fact.roots) !== JSON.stringify(winner.fact.roots)
          || JSON.stringify(previous.fact.dependencies) !== JSON.stringify(winner.fact.dependencies)) {
          derived.set(key, { fact: winner.fact, detail: winner.detail, wave });
        }
      }
      if (previous && !derived.has(key)) retracted++;
      if (derived.size + blocked.size > options.maxFacts) return undefined;
      if (before === get(key)) continue;
      for (const rule of subscribers.get(key) ?? []) pending.add(rule);
      for (const entry of byInput.get(key) ?? []) dirty.add(entry.key);
    }
  }
  return { derived, blocked, waves: wave, evaluations, retracted, reconsidered };
}
