import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Disclosure } from '../../../shared/ui/index.js';
import { radarMaximums } from '@who-ruined/contracts';
import { useRadarLabels } from '../../../entities/match/radar.js';
import { axes, axis, metric, metrics, type MetricId, type Row } from './model.js';
import { useAnalyticsText } from './locale.js';

export function PerformanceTrends({ rows }: { rows: readonly Row[] }) {
  const { label, number, date } = useAnalyticsText();
  const [id, setId] = useState<MetricId>('rating');
  const [clock, setClock] = useState<'playedAt' | 'uploadedAt'>('playedAt');
  const [active, setActive] = useState<string | null>(null);
  const items = rows.map((row) => ({ row, at: row[clock], ...metric([row], id) }));
  const dated = items.filter((item) => item.at !== null).sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!));
  const min = dated.length ? Date.parse(dated[0]!.at!) : 0;
  const max = dated.length ? Date.parse(dated[dated.length - 1]!.at!) : 0;
  const ceiling = Math.max(id === 'kast' || id === 'winRate' ? 100 : 1, ...dated.map((item) => item.value ?? 0));
  const floor = Math.min(0, ...dated.map((item) => item.value ?? 0));
  const points = dated.map((item) => ({
    ...item,
    x: max === min ? 155 : 24 + (262 * (Date.parse(item.at!) - min)) / (max - min),
    y: item.value === null ? null : 105 - (91 * (item.value - floor)) / (ceiling - floor),
  }));
  const chosen =
    points.find((point) => point.row.matchId === active && point.y !== null) ??
    points.filter((point) => point.y !== null).at(-1);
  const describe = (item: (typeof items)[number]) =>
    [
      date(item.at),
      item.row.map,
      label(item.row.player.outcome),
      label(id),
      item.applicable ? number(item.value) : label('inapplicable'),
      item.partial && item.value !== null ? label('partial') : '',
      item.partial && item.denominator !== null ? number(item.numerator) + ' / ' + number(item.denominator) : '',
    ]
      .filter(Boolean)
      .join(' · ');
  return (
    <section className="panel">
      <h2>{label('trend')}</h2>
      <div className="pa-controls">
        <label>
          {label('metric')}
          <select value={id} onChange={(e) => setId(e.target.value as MetricId)}>
            {metrics.map((m) => (
              <option key={m} value={m}>
                {label(m)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {label('clock')}
          <select
            value={clock}
            onChange={(e) => setClock(e.target.value === 'playedAt' ? 'playedAt' : 'uploadedAt')}
          >
            <option value="playedAt">{label('played')}</option>
            <option value="uploadedAt">{label('uploaded')}</option>
          </select>
        </label>
      </div>
      {points.some((p) => p.y !== null) ? (
        <>
          <div className="pa-trend-layout"><div className="pa-plot">
            <svg key={id + clock} viewBox="0 0 310 123" role="group" aria-label={label(id)} className="pa-trend">
              <path d="M24 14V105H286" className="pa-grid" />
              <text x="1" y="16">
                {number(ceiling)}
              </text>
              <text x="1" y="106">
                {number(floor)}
              </text>
              {points.map((p, i) => {
                if (p.y === null) return null;
                const prev = points[i - 1];
                return (
                  <g key={p.row.matchId}>
                    {dated.length === items.length && prev && prev.y !== null && (
                      <line x1={prev.x} y1={prev.y} x2={p.x} y2={p.y} className="pa-a" />
                    )}
                    <g
                      tabIndex={0}
                      role="img"
                      className="pa-point"
                      data-selected={chosen?.row.matchId === p.row.matchId}
                      aria-label={describe(p)}
                      onFocus={() => setActive(p.row.matchId)}
                      onMouseEnter={() => setActive(p.row.matchId)}
                      onClick={() => setActive(p.row.matchId)}
                    >
                      <title>{describe(p)}</title>
                      <circle className="pa-halo" cx={p.x} cy={p.y} r="6" fill="none" />
                      <circle cx={p.x} cy={p.y} r="7" fill="transparent" />
                      {p.row.player.outcome === 'WIN' ? (
                        <path d={`M${p.x} ${p.y - 3}l3 5h-6z`} className="pa-win" />
                      ) : p.row.player.outcome === 'LOSS' ? (
                        <rect x={p.x - 2.5} y={p.y - 2.5} width="5" height="5" className="pa-loss" />
                      ) : (
                        <circle cx={p.x} cy={p.y} r="2.7" className="pa-dot" />
                      )}
                    </g>
                  </g>
                );
              })}
            </svg>
            <div className="pa-range">
              <span>{date(dated[0]!.at)}</span>
              <span>{date(dated.at(-1)!.at)}</span>
            </div>
          </div>
          {chosen && <output className="pa-trend-selection" aria-live="off"><small>{date(chosen.at)}</small><bdi>{chosen.row.map}</bdi>
            <strong>{number(chosen.value)}</strong><span>{label(id)} &middot; {label(chosen.row.player.outcome)}</span>
            {chosen.partial && <small>{label('partial')}{chosen.denominator !== null && <> &middot; {number(chosen.numerator)} / {number(chosen.denominator)}</>}</small>}
          </output>}</div>
          <small>
            ▲ {label('WIN')} · ■ {label('LOSS')} · ● {label('DRAW')} / {label('UNKNOWN')}
          </small>
        </>
      ) : (
        <p>{label('noDate')}</p>
      )}
      <p>
        {label('undated')} · {number(items.length - dated.length)}. {label('dateNote')}
      </p>
      <Disclosure
        title={label('history')}
        summary={number(rows.length)}
        variant="quiet"
        level={3}
        className="pa-history"
      >
        <ul>
          {items.map((item) => (
            <li key={item.row.matchId}>
              <Link
                to={`/matches/${encodeURIComponent(item.row.matchId)}/players/${encodeURIComponent(item.row.player.playerId)}`}
              >
                {describe(item)}
              </Link>
            </li>
          ))}
        </ul>
      </Disclosure>
    </section>
  );
}

export function PerformanceRadar({ recent, previous }: { recent: readonly Row[]; previous: readonly Row[] }) {
  const { label, number } = useAnalyticsText();
  useTranslation('match');
  const names = useRadarLabels();
  const [focus, setFocus] = useState(0);
  const sets = [recent, ...(previous.length ? [previous] : [])].map((rows) => axes.map((id) => axis(rows, id)));
  const xy = (i: number, r: number) => ({
    x: 100 + 72 * r * Math.sin((i * 2 * Math.PI) / axes.length),
    y: 100 - 72 * r * Math.cos((i * 2 * Math.PI) / axes.length),
  });
  const unit = (id: (typeof axes)[number]) =>
    label(id === 'UTILITY' ? 'damage' : id === 'FLASH' ? 'seconds' : 'perTen');
  const raw = (measurement: ReturnType<typeof axis>) =>
    measurement.applicable ? number(measurement.value) : label('inapplicable');
  const hint = (i: number) =>
    [names[axes[i]!], unit(axes[i]!), ...sets.map((set, j) => (j ? 'B' : 'A') + ' ' + raw(set[i]!))].join(' · ');
  return (
    <section className="panel">
      <h2>{label('radar')}</h2>
      <p>{label('scale')}</p>
      <p>
        A · {label('recent')} {previous.length > 0 && <> / B · {label('previous')} (– –)</>}
      </p>
      <div className="pa-radar">
        <svg viewBox="0 0 200 200" role="group" aria-label={label('radar')}>
          {[0.25, 0.5, 0.75, 1].map((r) => (
            <circle key={r} cx="100" cy="100" r={72 * r} className="pa-grid" />
          ))}
          {axes.map((id, i) => {
            const end = xy(i, 1),
              caption = xy(i, 1.19);
            return (
              <g key={id}>
                <line x1="100" y1="100" x2={end.x} y2={end.y} className="pa-grid" />
                <text x={caption.x} y={caption.y} textAnchor="middle" dominantBaseline="central">
                  {number(i + 1)}
                </text>
              </g>
            );
          })}
          {sets.map((set, j) => (
            <g className="pa-contour" key={j + ':' + set.map((m) => m.geometry ?? 'x').join(',')}>
              {set.map((m, i) => {
                if (m.geometry === null) return null;
                const p = xy(i, m.geometry),
                  next = set[(i + 1) % axes.length]!.geometry;
                return (
                  <g key={j + '-' + i} className={j ? 'pa-b' : 'pa-a'}>
                    {next !== null && <line x1={p.x} y1={p.y} x2={xy(i + 1, next).x} y2={xy(i + 1, next).y} />}
                    <circle cx={p.x} cy={p.y} r={j ? 4 : 2.4} fill={j ? 'none' : 'currentColor'}>
                      <title>{hint(i)}</title>
                    </circle>
                  </g>
                );
              })}
            </g>
          ))}
          {axes.map((id, i) => {
            const p = xy(i, 1.19);
            return (
              <circle
                key={id}
                tabIndex={0}
                role="img"
                aria-label={hint(i)}
                cx={p.x}
                cy={p.y}
                r="10"
                fill="transparent"
                onFocus={() => setFocus(i)}
                onClick={() => setFocus(i)}
                onPointerEnter={() => setFocus(i)}
              >
                <title>{hint(i)}</title>
              </circle>
            );
          })}
        </svg>
        <div>
          <output>{hint(focus)}</output>
          {!sets.some((set) => set.some((m) => m.value !== null)) && <p>{label('noAxes')}</p>}
          <ol>
            {axes.map((id, i) => (
              <li key={id}>
                <button type="button" aria-pressed={i === focus} onClick={() => setFocus(i)}>
                  {names[id]}
                </button>
                <small>
                  {unit(id)} · {label('cap')} {number(radarMaximums[id])}
                </small>
                {sets.map((set, j) => (
                  <small key={j}>
                    {j ? 'B' : 'A'} · {raw(set[i]!)} · {label('basis')} {set[i]!.observed}/{set[i]!.total}{' '}
                    {set[i]!.partial && set[i]!.value !== null && label('partial')}
                    {set[i]!.partial && set[i]!.denominator !== null && (
                      <>
                        {' '}
                        ({number(set[i]!.numerator)} / {number(set[i]!.denominator)})
                      </>
                    )}
                  </small>
                ))}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
