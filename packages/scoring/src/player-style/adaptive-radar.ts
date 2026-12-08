import { adaptiveRadarMinimumSideRounds, type AdaptivePlayerStyle, type PlayerStyleMeasurement, type PlayerStyleReport } from '@who-ruined/contracts';
import { median } from './measurements.js';
import { playerStyleRegistry, type MetricDefinition } from './registry.js';

type Datum = AdaptivePlayerStyle['metrics'][number];
type Value = Datum['measurement'];
type Axis = AdaptivePlayerStyle['axes'][number];

export type PlayerStyleBaseline = {
  compare(input: {
    subject: Value;
    measurements: readonly Value[];
  }): { fraction: number; median: number; poolSize: number } | null;
};

export type PlayerStyleSelectionHints = ReadonlyMap<string, ReadonlySet<string>>;

const normalization = { version: 'player-style-match-midrank@1', source: 'MATCH_PARTICIPANTS', minimum: 0, maximum: 5 } as const;
const registry = new Map(playerStyleRegistry.map(row => [row.id, row]));

function hasValue(row: PlayerStyleMeasurement): row is Value {
  return row.rawValue !== null && row.numerator !== null;
}

const matchParticipants: PlayerStyleBaseline = {
  compare({ subject, measurements }) {
    const pool = measurements.filter(row => row.unit === subject.unit && row.formulaVersion === subject.formulaVersion)
      .map(row => row.rawValue);
    const center = median(pool);
    if (center === null || pool.every(value => value === pool[0])) return null;
    const lower = pool.filter(value => value < subject.rawValue).length;
    const tied = pool.filter(value => value === subject.rawValue).length;
    return { fraction: (lower + 0.5 * tied) / pool.length, median: center, poolSize: pool.length };
  },
};

function reason(definition: MetricDefinition, fraction: number): Axis['reason'] {
  if (definition.direction === 'STYLE') return fraction > 0.5 ? 'STYLE_HIGH' : 'STYLE_LOW';
  return ((definition.direction === 'LOWER' ? 1 - fraction : fraction) > 0.5) ? 'STRENGTH' : 'WEAKNESS';
}

function preference(definition: MetricDefinition): number {
  // A directly interpretable rate beats a correlated total at similar ranks.
  if (definition.id === 'adr.verified' || definition.id === 'kast.verified'
    || definition.id === 'open.duel.participation' || definition.id === 'trade.kills.canonical') return 0.045;
  if (definition.id.startsWith('combat.weapon.killshare.')) return 0.04;
  return 0;
}

type Candidate = { axis: Axis; score: number; group: string; category: string };
function selectAxes(candidates: Candidate[]): Axis[] {
  const selected: Axis[] = [];
  const categories = new Map<string, number>();
  const groups = new Set<string>();
  const weak = candidates.find(row => row.axis.reason === 'WEAKNESS');
  // Keep the most distinct measured weakness if one would otherwise be crowded out.
  if (weak && candidates.slice(0, 8).every(row => row.axis.reason !== 'WEAKNESS')) {
    selected.push(weak.axis);
    categories.set(weak.category, 1);
    groups.add(weak.group);
  }
  for (const limit of [1, 2]) {
    for (const row of candidates) {
      if (selected.length === 8) return selected;
      if (groups.has(row.group) || (categories.get(row.category) ?? 0) >= limit) continue;
      groups.add(row.group);
      categories.set(row.category, (categories.get(row.category) ?? 0) + 1);
      selected.push(row.axis);
    }
  }
  return selected;
}

/** Assemble the read model once for the roster so player changes reuse the same measurements. */
export function buildAdaptivePlayerStyles(
  report: PlayerStyleReport,
  baseline: PlayerStyleBaseline = matchParticipants,
  hints?: PlayerStyleSelectionHints,
): AdaptivePlayerStyle[] {
  const observations = new Map<string, Value[]>();
  for (const player of report.players) for (const row of player.measurements) {
    if (!hasValue(row)) continue;
    const list = observations.get(row.metricId) ?? [];
    list.push(row);
    observations.set(row.metricId, list);
  }
  return report.players.map(player => {
    const candidates: Candidate[] = [];
    const metrics: Datum[] = [];
    const visualEligible = report.scope === 'MATCH' || (player.exposure.verifiedRounds ?? 0) >= adaptiveRadarMinimumSideRounds;
    for (const row of player.measurements) {
      const definition = registry.get(row.metricId);
      if (!definition || !hasValue(row)) continue;
      metrics.push({ measurement: row, label: definition.label.defaultValue, category: definition.category,
        formula: definition.formula, direction: definition.direction });
      if (!visualEligible || !definition.radar) continue;
      const comparison = baseline.compare({ subject: row,
        measurements: observations.get(row.metricId) ?? [] });
      if (!comparison) continue;
      const distinction = Math.abs(comparison.fraction - 0.5);
      if (distinction < 0.17) continue;
      const rare = row.rawValue > 0 && comparison.median === 0 && definition.category === 'clutch' && comparison.fraction > 0.8;
      const coordinate = definition.direction === 'LOWER' ? 1 - comparison.fraction : comparison.fraction;
      const specialization = hints?.get(player.playerId)?.has(row.metricId) ? 0.03 : 0;
      candidates.push({
        axis: { metricId: row.metricId, geometryValue: 5 * coordinate, poolSize: comparison.poolSize,
          poolMedian: comparison.median, reason: rare ? 'RARE_ACHIEVEMENT' : reason(definition, comparison.fraction) },
        score: distinction + preference(definition) + (rare ? 0.025 : 0) + specialization,
        group: definition.duplicates,
        category: definition.category,
      });
    }
    candidates.sort((a, b) => b.score - a.score || (a.axis.metricId < b.axis.metricId ? -1 : 1));
    return { schemaVersion: 'player-style@1', registryVersion: report.registryVersion, matchId: report.matchId,
      playerId: player.playerId, scope: report.scope, sourceBinding: report.sourceBinding, exposure: player.exposure,
      normalization, axes: selectAxes(candidates), metrics };
  });
}
