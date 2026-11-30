export type ComparisonPair = readonly [string, string];

export interface ComparisonValue {
  value: number | null;
  partial?: boolean;
  notApplicable?: boolean;
  coverage?: { observed: number; expected: number };
  basis?: { numerator: number; denominator: number };
}

export interface ComparisonRow {
  id: string;
  label: string;
  a: ComparisonValue;
  b: ComparisonValue;
  percent?: boolean;
  higherIsFavorable?: boolean;
}

export interface ComparisonPlayer {
  id: string;
  name: string;
  steamId?: string | null;
  team?: string;
}

export const unavailable: ComparisonValue = { value: null };

export function resolveComparisonPair(ids: readonly string[], a?: string | null, b?: string | null): ComparisonPair | null {
  const first = a && ids.includes(a) ? a : ids[0];
  if (first === undefined) return null;
  const second = b && b !== first && ids.includes(b) ? b : ids.find(id => id !== first);
  return second === undefined ? null : [first, second];
}

const pairKeys = ['compareA', 'compareB'] as const;

export function readMatchComparisonSearch(ids: readonly string[], search: URLSearchParams): ComparisonPair | null {
  const single = (key: string) => {
    const values = search.getAll(key);
    return values.length === 1 ? values[0] : null;
  };
  return resolveComparisonPair(ids, single(pairKeys[0]), single(pairKeys[1]));
}

export function writeMatchComparisonSearch(current: URLSearchParams, pair: ComparisonPair): URLSearchParams {
  const next = new URLSearchParams(current);
  next.set(pairKeys[0], pair[0]);
  next.set(pairKeys[1], pair[1]);
  return next;
}

export function rowWidths(a: number | null, b: number | null): readonly [number, number] | null {
  if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) return null;
  const maximum = Math.max(a, b);
  return maximum === 0 ? [0, 0] : [100 * (a / maximum), 100 * (b / maximum)];
}
