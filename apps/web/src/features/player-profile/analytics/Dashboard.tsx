import { useState } from 'react';
import { PerformanceRadar, PerformanceTrends } from './Charts.js';
import {
  byMap,
  compare,
  initialFilters,
  metric,
  metrics,
  periods,
  sample,
  type Filters,
  type Outcome,
  type Period,
  type Row,
} from './model.js';
import { useAnalyticsText } from './locale.js';
import './analytics.css';

export function Dashboard({ history }: { history: readonly Row[] }) {
  const { label, number, date } = useAnalyticsText();
  const [filters, setFilters] = useState<Filters>(initialFilters);
  const [mode, setMode] = useState<Period>('half');
  const [sort, setSort] = useState<'count' | 'winRate'>('count');
  const select = <K extends keyof Filters>(key: K, value: Filters[K]) =>
    setFilters((old) => ({ ...old, [key]: value }));
  const rows = sample(history, filters),
    { recent, previous } = periods(rows, mode);
  const outcomes = (['WIN', 'LOSS', 'DRAW', 'UNKNOWN'] as const).map((outcome) => ({
    outcome,
    count: rows.filter((row) => row.player.outcome === outcome).length,
  }));
  const maps = byMap(rows, sort);
  const mapNames = [...new Set(history.flatMap((row) => (row.map ? [row.map] : [])))].sort();
  const changes = metrics.map((id) => compare(previous, recent, id));
  const insights = changes.filter((c) => c.delta !== null && ['rating', 'adr', 'kast', 'kd'].includes(c.id));
  const periodDates = rows.flatMap((row) => (row.playedAt ? [row.playedAt] : [])).sort();
  const describe = (m: ReturnType<typeof metric>, ratio = false) =>
    (m.total && !m.applicable ? label('inapplicable') : number(m.value)) +
    (m.value !== null && m.partial ? ' · ' + label('partial') : '') +
    ' (' +
    number(m.observed) +
    '/' +
    number(m.total) +
    ')' +
    (ratio && m.partial && m.denominator !== null
      ? ' · ' +
        label('numerator') +
        ' / ' +
        label('denominator') +
        ' ' +
        number(m.numerator) +
        ' / ' +
        number(m.denominator)
      : '');
  return (
    <article className="pa-page">
      <header className="pa-hero">
        <div>
          <h1>{label('title')}</h1>
          <p>{label('scope')}</p>
        </div>
        <dl className="pa-match-count">
          <dt>{label('count')}</dt>
          <dd key={rows.length}>{number(rows.length)}</dd>
        </dl>
      </header>
      <section className="panel pa-filters">
        <h2>{label('filters')}</h2>
        <div className="pa-controls">
          <label>
            {label('limit')}
            <select value={filters.limit} onChange={(e) => select('limit', Number(e.target.value))}>
              {[0, 10, 20, 40].map((n) => (
                <option key={n} value={n}>
                  {n ? number(n) : label('all')}
                </option>
              ))}
            </select>
          </label>
          <label>
            {label('map')}
            <select value={filters.map} onChange={(e) => select('map', e.target.value)}>
              <option value="">{label('all')}</option>
              {mapNames.map((map) => (
                <option key={map}>{map}</option>
              ))}
            </select>
          </label>
          <label>
            {label('result')}
            <select value={filters.outcome} onChange={(e) => select('outcome', e.target.value as Outcome | '')}>
              <option value="">{label('all')}</option>
              {(['WIN', 'LOSS', 'DRAW', 'UNKNOWN'] as const).map((v) => (
                <option key={v} value={v}>
                  {label(v)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {label('from')}
            <input
              type="date"
              value={filters.from}
              max={filters.to || undefined}
              onChange={(e) => select('from', e.target.value)}
            />
          </label>
          <label>
            {label('to')}
            <input
              type="date"
              value={filters.to}
              min={filters.from || undefined}
              onChange={(e) => select('to', e.target.value)}
            />
          </label>
          <button type="button" className="button secondary" onClick={() => setFilters(initialFilters)}>
            {label('reset')}
          </button>
        </div>
      </section>
      {!rows.length ? (
        <p role="status" className="pa-state">
          {filters.from && filters.to && filters.from > filters.to
            ? label('invalid')
            : history.length
              ? label('noFilter')
              : label('empty')}
        </p>
      ) : (
        <>
          <section className="panel pa-summary">
            <h2>{label('overview')}</h2>
            <p>
              {label('played')} · {date(periodDates[0] ?? null)} — {date(periodDates.at(-1) ?? null)}
            </p>
            <dl className="pa-stats">
              {(['winRate', 'rating', 'adr', 'kd', 'kast'] as const).map((id) => {
                const stat = metric(rows, id);
                return (
                  <div key={id}>
                    <dt>{label(id)}</dt>
                    <dd key={String(stat.value)}>{stat.applicable ? number(stat.value) : label('inapplicable')}</dd>
                    <dd className="pa-coverage">
                      {number(stat.observed)} / {number(stat.total)}
                      {stat.partial && stat.value !== null && (
                        <>
                          {' '}
                          · {label('partial')}
                          {id !== 'rating' && stat.denominator !== null && (
                            <>
                              {' '}
                              · {label('numerator')} / {label('denominator')} {number(stat.numerator)} /{' '}
                              {number(stat.denominator)}
                            </>
                          )}
                        </>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
            <small>{label('basis')}</small>
            <div className="pa-outcomes">
              <div className="pa-outcome-bar" aria-hidden="true">
                {outcomes.map(({ outcome, count }) => (
                  <span key={outcome} data-result={outcome} style={{ flexGrow: count }} />
                ))}
              </div>
              <dl>
                {outcomes.map(({ outcome, count }) => (
                  <div data-result={outcome} key={outcome}>
                    <dt>{label(outcome)}</dt>
                    <dd>{number(count)}</dd>
                  </div>
                ))}
              </dl>
            </div>
            {rows.length === 1 && <p>{label('one')}</p>}
          </section>
          <PerformanceTrends rows={rows} />
          <section className="panel">
            <h2>{label('compare')}</h2>
            <label>
              {label('sample')}
              <select value={mode} onChange={(e) => setMode(e.target.value as Period)}>
                <option value="half">{label('half')}</option>
                <option value="10">{label('ten')}</option>
                <option value="20">{label('twenty')}</option>
                <option value="none">{label('none')}</option>
              </select>
            </label>
            <p>
              {label('compared')} · A {number(recent.length)} / B {number(previous.length)}
            </p>
            {previous.length > 0 ? (
              <>
                <div className="pa-scroll" tabIndex={0}>
                  <table>
                    <thead>
                      <tr>
                        {[
                          label('metric'),
                          'B · ' + label('previous'),
                          'A · ' + label('recent'),
                          label('delta'),
                          label('relative'),
                        ].map((col) => (
                          <th key={col}>{col}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {changes.map((c) => (
                        <tr key={c.id}>
                          <th>{label(c.id)}</th>
                          <td>{describe(c.before, c.id !== 'rating')}</td>
                          <td>{describe(c.after, c.id !== 'rating')}</td>
                          <td>{number(c.delta)}</td>
                          <td>{c.relative === null ? '—' : number(c.relative) + '%'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <small>{label('basis')}</small>
              </>
            ) : (
              <p>{label('insufficient')}</p>
            )}
          </section>
          <PerformanceRadar recent={recent} previous={previous} />
          <section className="panel">
            <h2>{label('maps')}</h2>
            <label>
              {label('sort')}
              <select value={sort} onChange={(e) => setSort(e.target.value === 'count' ? 'count' : 'winRate')}>
                <option value="count">{label('count')}</option>
                <option value="winRate">{label('winRate')}</option>
              </select>
            </label>
            <div className="pa-scroll" tabIndex={0}>
              <table>
                <thead>
                  <tr>
                    {(['map', 'count', 'wins', 'losses', 'winRate', 'adr', 'rating', 'mapTrend'] as const).map(
                      (key) => (
                        <th key={key}>{label(key)}</th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {maps.map((g) => (
                    <tr key={g.map ?? 'unknown-map'}>
                      <th>
                        {g.map ? (
                          <button type="button" onClick={() => select('map', g.map!)}>
                            {g.map}
                          </button>
                        ) : (
                          label('UNKNOWN')
                        )}
                      </th>
                      <td>{number(g.matches.length)}</td>
                      <td>{number(g.matches.filter((m) => m.player.outcome === 'WIN').length)}</td>
                      <td>{number(g.matches.filter((m) => m.player.outcome === 'LOSS').length)}</td>
                      <td>{describe(g.rate, true)}</td>
                      <td>{describe(metric(g.matches, 'adr'), true)}</td>
                      <td>{describe(metric(g.matches, 'rating'))}</td>
                      <td>
                        {g.matches
                          .slice(0, 5)
                          .map((m) => label(m.player.outcome))
                          .join(' · ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {maps.some((g) => g.rate.observed < 5) && <small>{label('smallMap')}</small>}
          </section>
          <section className="panel">
            <h2>{label('insights')}</h2>
            {insights.length ? (
              <>
                <p>
                  B · {label('previous')} → A · {label('recent')}
                </p>
                <ul className="pa-insights">
                  {insights.map((c) => (
                    <li key={c.id}>
                      <strong>{label(c.id)}</strong> · {label(c.direction)} ·{' '}
                      {describe(c.before, c.id !== 'rating')} → {describe(c.after, c.id !== 'rating')}
                    </li>
                  ))}
                </ul>
                {insights.some((c) => c.small) && <p>{label('small')}</p>}
              </>
            ) : (
              <p>{label('insufficient')}</p>
            )}
          </section>
        </>
      )}
    </article>
  );
}
