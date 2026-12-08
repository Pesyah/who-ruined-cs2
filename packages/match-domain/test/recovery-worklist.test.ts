import { expect, it, vi } from 'vitest';
import { propagateRecovery, type RecoveryClaim, type RecoveryFact } from '../src/recovery-worklist.js';

type Fact = RecoveryFact<number, string>;
type Claim = RecoveryClaim<string, number, string, string>;
const seed = (key: string, value: number): Fact => ({ value, roots: [key], dependencies: [key] });
const claim = (key: string, value: number, from: Fact[]): Claim => ({ key, value, from, detail: key });

it('reevaluates subscribers and retracts descendants when a later independent witness disproves a hypothesis', () => {
  const observations = new Map([['estimate', seed('estimate', 1)], ['independent', seed('independent', 2)]]);
  const unrelated = vi.fn(function* () { yield claim('separate', 8, [seed('other-source', 8)]); });
  const result = propagateRecovery<string, number, string, string>({
    original: key => observations.get(key), matches: Object.is, maxFacts: 20,
    rules: [
      function* (read) { const heard = read('estimate'); if (heard) yield claim('attacker', heard.value, [heard]); },
      function* (read) { const heard = read('attacker'); if (heard) yield claim('damage', heard.value, [heard]); },
      function* (read) { const heard = read('independent'); if (heard) yield claim('decoded-impact', heard.value, [heard]); },
      function* (read) { const heard = read('decoded-impact'); if (heard) yield claim('verified-actor', heard.value, [heard]); },
      function* (read) { const heard = read('verified-actor'); if (heard) yield claim('attacker', heard.value, [heard]); },
      function* (read) { const heard = read('damage'); if (heard) yield claim('attacker', heard.value, [heard]); },
      unrelated,
    ],
  });
  expect(new Set(result?.blocked.get('attacker'))).toEqual(new Set(['independent', 'estimate']));
  expect(result?.derived.has('damage')).toBe(false);
  expect(result?.derived.get('separate')?.fact.value).toBe(8);
  expect(result?.retracted).toBe(2);
  expect(unrelated).toHaveBeenCalledTimes(1);
  expect(observations.get('estimate')?.value).toBe(1);
});

it('requires grounded chains, converges beyond eight waves and stops at the existing output budget', () => {
  const rules = Array.from({ length: 12 }, (_, index) => function* (read: (key: string) => Fact | undefined) {
    const previous = read(String(index));
    if (previous) yield claim(String(index + 1), previous.value + 1, [previous]);
  });
  const options = { original: (key: string) => key === '0' ? seed('0', 0) : undefined, matches: Object.is, rules };
  expect(propagateRecovery({ ...options, maxFacts: 14 })?.derived.get('12')?.wave).toBe(12);
  expect(propagateRecovery({ ...options, maxFacts: 8 })).toBeUndefined();
  const cycle = propagateRecovery<string, number, string, string>({
    original: () => undefined, matches: Object.is, maxFacts: 10,
    rules: [
      function* (read) { const other = read('y'); if (other) yield claim('x', 1, [other]); },
      function* (read) { const other = read('x'); if (other) yield claim('y', 1, [other]); },
    ],
  });
  expect(cycle?.derived.size).toBe(0);
  expect(cycle?.evaluations).toBe(2);
});

it('reopens a blocked slot when a later independent observation withdraws the disputed support', () => {
  const observations = new Map([['estimate', seed('estimate', 1)], ['independent', seed('independent', 2)]]);
  const result = propagateRecovery<string, number, string, string>({
    original: key => observations.get(key), matches: Object.is, maxFacts: 20,
    rules: [
      function* (read) {
        const initial = read('estimate');
        if (initial && !read('confirmed-veto')) yield claim('attacker', 1, [initial]);
      },
      function* (read) {
        const independent = read('independent');
        if (independent) {
          yield claim('attacker', 2, [independent]);
          yield claim('confirming-state', 2, [independent]);
        }
      },
      function* (read) {
        const state = read('confirming-state');
        if (state) yield claim('confirmed-veto', 2, [state]);
      },
      function* (read) {
        const actor = read('attacker');
        if (actor) yield claim('damage', actor.value, [actor]);
      },
    ],
  });
  expect(result?.reconsidered).toBe(1);
  expect(result?.blocked.has('attacker')).toBe(false);
  expect(result?.derived.get('attacker')?.fact.roots).toEqual(['independent']);
  expect(result?.derived.get('damage')?.fact.value).toBe(2);
});
