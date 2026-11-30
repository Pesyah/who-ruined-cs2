import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MatchData, StoredParticipationRating } from '@who-ruined/contracts';
import { presentParticipationRating } from '../participation-rating/index.js';
import { metricGroups } from '../../entities/match/metric-groups.js';
import type { MatchAnalytics, PlayerMetrics } from '../../entities/match/types.js';
import { LoadingState } from '../../shared/ui/index.js';
import { errorMessage } from '../../shared/messages.js';
import { ComparisonTable } from './ComparisonTable.js';
import { resolveComparisonPair, type ComparisonPair, type ComparisonPlayer, type ComparisonRow } from './model.js';

export function MatchPlayerComparison({ match, analytics, rating, pair, onPairChange, loading, error }: {
  match: MatchData;
  analytics?: MatchAnalytics | undefined;
  rating?: StoredParticipationRating | undefined;
  pair?: ComparisonPair | null;
  onPairChange?: (pair: ComparisonPair) => void;
  loading?: boolean;
  error?: unknown;
}) {
  const { t } = useTranslation('match');
  const { t: common } = useTranslation('translation');
  const id = useId();
  const [selection, setSelection] = useState<ComparisonPair | null>(null);
  const selected = pair === undefined ? selection : pair;
  const roster: ComparisonPlayer[] = match.players.map(player => ({
    id: player.id, name: player.displayName || t('unnamed-player', 'Unnamed player'),
    steamId: player.steamId, team: match.teams.find(team => team.id === player.teamId)?.label ?? t('no-teams', 'No confirmed rosters are available.'),
  }));
  const activePair = resolveComparisonPair(roster.map(player => player.id), selected?.[0], selected?.[1]);
  const a = roster.find(player => player.id === activePair?.[0]);
  const b = roster.find(player => player.id === activePair?.[1]);
  let displayed = analytics;
  let bindingError: unknown;
  if (rating) {
    try { displayed = presentParticipationRating(match, analytics, rating); }
    catch (error) { bindingError = error; }
  }
  function choose(next: ComparisonPair) {
    if (pair === undefined) setSelection(next);
    onPairChange?.(next);
  }
  function field(player: ComparisonPlayer, other: ComparisonPlayer, side: 0 | 1) {
    const marker = side === 0 ? 'A' : 'B';
    return <label className="comparison-field">
      <span>{t('select-player', 'Select player')} <bdi>{marker}</bdi></span>
      <select value={player.id} onChange={event => {
        const choice = event.target.value;
        if (choice !== other.id && roster.some(candidate => candidate.id === choice)) {
          choose(side === 0 ? [choice, other.id] : [other.id, choice]);
        }
      }}>
        {roster.filter(candidate => candidate.id !== other.id).map(candidate => <option key={candidate.id} value={candidate.id}>
          {candidate.name} · {candidate.team}{candidate.steamId ? ` · ${candidate.steamId}` : ''}
        </option>)}
      </select>
      <span className="comparison-identity"><bdi>{player.team}</bdi>{player.steamId && <bdi>{player.steamId}</bdi>}</span>
    </label>;
  }
  const left = a ? displayed?.players[a.id] : undefined;
  const right = b ? displayed?.players[b.id] : undefined;
  const complete = match.quality === 'VALID';
  const metrics = metricGroups(t).flatMap(group => group.columns);
  const rate = (player: PlayerMetrics | undefined) => {
    const k = player?.kills, d = player?.deaths;
    return k != null && d != null && d > 0 ? k / d : null;
  };
  const rows: ComparisonRow[] = [
    { id: 'rating', label: rating && !bindingError ? rating.scorerVersion : t('active-rating', 'Experimental participation rating'),
      a: { value: rating && !bindingError ? left?.rating?.value ?? null : null }, b: { value: rating && !bindingError ? right?.rating?.value ?? null : null } },
    ...([
      ['kills', 'K', (p: PlayerMetrics | undefined) => p?.kills],
      ['deaths', 'D', (p: PlayerMetrics | undefined) => p?.deaths],
      ['assists', 'A', (p: PlayerMetrics | undefined) => p?.assists],
      ['kd', 'K/D', rate],
    ] as const).map(([id, label, read]) => ({
      id, label, a: { value: read(left) ?? null }, b: { value: read(right) ?? null }, higherIsFavorable: complete && id === 'kd',
    })),
    ...metrics.filter(metric => ['adr', 'kast', 'damage', 'rounds', 'openingKills', 'trades', 'heDamage', 'fireDamage', 'enemiesFlashed',
      '1v1', '1v2', '1v3', '1v4', '1v5'].includes(metric.id)).map(metric => {
      const partial = metric.id === 'damage' || metric.id === 'adr' || metric.id === 'heDamage' || metric.id === 'fireDamage'
        ? displayed?.availability?.damage === 'PARTIAL'
        : metric.id === 'enemiesFlashed' && displayed?.availability?.flashes === 'PARTIAL';
      return { id: metric.id, label: metric.label, a: { value: metric.value(left) ?? null, partial },
        b: { value: metric.value(right) ?? null, partial }, percent: metric.id === 'kast',
        higherIsFavorable: complete && (metric.id === 'adr' || metric.id === 'kast') };
    }),
  ];
  return <section className="player-comparison" aria-labelledby={id}>
    <h2 id={id}>{t('comparison', 'Player comparison')}</h2>
    {a && b ? <>
      <div className="comparison-controls">{field(a, b, 0)}
        <button type="button" className="button secondary comparison-swap" aria-labelledby={`${id} ${id}-swap`} onClick={() => choose([b.id, a.id])}>
          <bdi id={`${id}-swap`}>A ⇄ B</bdi>
        </button>{field(b, a, 1)}</div>
      {loading && <LoadingState/>}
      {(bindingError || error) && <p className="inline-alert" role="status">{errorMessage(bindingError || error, common)}</p>}
      {!loading && !rows.some(row => row.a.value !== null || row.b.value !== null) &&
        <p role="status">{common('unavailable', 'Not available yet')}</p>}
      <p className="data-note">{t('comparison-note', 'Compare the same metric across players. Missing values are excluded.')}</p>
      <ComparisonTable a={a} b={b} rows={rows.filter(row => row.a.value !== null || row.b.value !== null || ['rating', 'kills', 'deaths', 'assists', 'kd', 'rounds'].includes(row.id))}
        label={match.map ?? t('unknown-map', 'Unknown map')}/>
    </> : <p role="status">{t('no-rosters', 'Rosters unavailable')}</p>}
  </section>;
}
