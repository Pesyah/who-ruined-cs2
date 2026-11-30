import type { PlayerMeasurement, ProfileMetricId, playerProfileHistorySchema } from '@who-ruined/contracts';
import type { z } from 'zod';
import type { ComparisonValue } from './model.js';

export type ComparisonHistory = z.infer<typeof playerProfileHistorySchema>;
type HistoryMatch = ComparisonHistory['matches'][number];
export type ComparisonPeriod = 10 | 20;

export function recentProfileMatches(history: ComparisonHistory, limit: ComparisonPeriod): HistoryMatch[] {
  const seen = new Set<string>();
  // The history API orders unique demos newest first by played time, falling back to upload time.
  return history.matches.filter(match => {
    if (seen.has(match.fileSha256)) return false;
    seen.add(match.fileSha256);
    return true;
  }).slice(0, limit);
}

type ComparisonMetric = 'kills' | 'deaths' | 'assists' | 'kd' | 'damage' | 'adr' | 'kast' | 'tradeKills'
  | 'openingKills' | 'clutchWins' | 'heDamage' | 'fireDamage' | 'enemiesFlashed' | 'verifiedRounds';

const ratioMetrics: ReadonlySet<ProfileMetricId> = new Set(['kd', 'adr', 'kast']);
const metricIds = [
  'kills', 'deaths', 'assists', 'kd', 'damage', 'adr', 'kast', 'tradeKills', 'openingKills',
  'clutchWins', 'heDamage', 'fireDamage', 'enemiesFlashed', 'verifiedRounds',
] as const satisfies readonly ComparisonMetric[];

function summarizeMeasurement(rows: readonly PlayerMeasurement[], ratio: boolean, percent: boolean): ComparisonValue {
  const applicable = rows.filter(row => row.status !== 'NOT_APPLICABLE');
  if (applicable.length === 0) return { value: null, notApplicable: rows.length > 0 };
  const measured = applicable.filter(row => row.numerator !== null && (!ratio || row.denominator !== null));
  const denominator = measured.reduce((total, row) => total + (row.denominator ?? 0), 0);
  const coverage = { observed: measured.length, expected: applicable.length };
  if (measured.length === 0 || (ratio && denominator <= 0)) return { value: null, coverage };
  const sum = measured.reduce((total, row) => total + (row.numerator ?? 0), 0);
  const value = ratio ? sum / denominator * (percent ? 100 : 1) : sum;
  const partial = measured.length < applicable.length || measured.some(row => row.status === 'PARTIAL');
  return { value, partial, coverage, ...(ratio && partial ? { basis: { numerator: sum, denominator } } : {}) };
}

function summarizeOutcomes(matches: readonly HistoryMatch[]) {
  const known = matches.filter(match => match.player.outcome !== 'UNKNOWN');
  const wins = known.filter(match => match.player.outcome === 'WIN').length;
  const losses = known.filter(match => match.player.outcome === 'LOSS').length;
  const draws = known.length - wins - losses;
  const coverage = { observed: known.length, expected: matches.length };
  const partial = known.length < matches.length;
  const value = (count: number): ComparisonValue => ({ value: known.length > 0 ? count : null, coverage, partial });
  const winRate = value(known.length ? 100 * wins / known.length : 0);
  if (partial && known.length) winRate.basis = { numerator: wins, denominator: known.length };
  return { wins: value(wins), losses: value(losses), draws: value(draws), winRate };
}

export function summarizePolicyRatings(observations: readonly { policy: { id: string; digest: string }; rating: number | null }[]) {
  const policies = new Map<string, { id: string; sum: number; observed: number; expected: number }>();
  for (const observation of observations) {
    const { id, digest } = observation.policy;
    const key = id + ':' + digest;
    const aggregate = policies.get(key) ?? { id, sum: 0, observed: 0, expected: 0 };
    aggregate.expected++;
    if (observation.rating !== null) {
      aggregate.sum += observation.rating;
      aggregate.observed++;
    }
    policies.set(key, aggregate);
  }
  return new Map([...policies].map(([key, { id, sum, observed, expected }]) => [key, {
    id, measure: { value: observed > 0 ? sum / observed : null, coverage: { observed, expected }, partial: observed < expected } satisfies ComparisonValue,
  }]));
}

export function summarizeProfileHistory(matches: readonly HistoryMatch[]) {
  const measurements = Object.fromEntries(metricIds.map(id => [
    id, summarizeMeasurement(matches.map(match => match.player.measurements[id]), ratioMetrics.has(id), id === 'kast'),
  ])) as Record<ComparisonMetric, ComparisonValue>;
  const mapMatches = new Map<string, HistoryMatch[]>();
  for (const match of matches) {
    if (!match.map) continue;
    const rows = mapMatches.get(match.map) ?? [];
    rows.push(match);
    mapMatches.set(match.map, rows);
  }
  const ratings = summarizePolicyRatings(matches.map(match => ({ policy: match.policy, rating: match.player.rating?.value ?? null })));
  return {
    matches: matches.length,
    measurements,
    ...summarizeOutcomes(matches),
    ratings,
    maps: new Map([...mapMatches].map(([map, rows]) => [map, summarizeOutcomes(rows).winRate])),
  };
}

