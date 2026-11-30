import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { rowWidths, type ComparisonPlayer, type ComparisonRow, type ComparisonValue } from './model.js';
import './comparison.css';

export function ComparisonTable({ a, b, rows, label, showCoverage = false }: {
  a: ComparisonPlayer;
  b: ComparisonPlayer;
  rows: readonly ComparisonRow[];
  label: string;
  showCoverage?: boolean;
}) {
  const { t, i18n } = useTranslation(['match', 'player', 'translation']);
  const number = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 3 });
  const percent = new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'percent', maximumFractionDigits: 1 });
  const unavailable = t('unavailable', { ns: 'translation', defaultValue: 'Not available yet' });
  const inapplicable = t('profile-inapplicable', { ns: 'player', defaultValue: 'Not applicable' });
  const partial = t('partial', { ns: 'match', defaultValue: 'Partial data' });
  const caption = useId();
  function cell(datum: ComparisonValue, row: ComparisonRow, width: number | undefined, favorable: boolean) {
    const detail = datum.coverage && (showCoverage || datum.partial || datum.coverage.observed < datum.coverage.expected)
      ? t('profile-match-coverage', { ns: 'player', defaultValue: '{{observed}}/{{expected}} matches',
        observed: number.format(datum.coverage.observed), expected: number.format(datum.coverage.expected) })
      : null;
    return <td className={favorable ? 'comparison-higher' : undefined}>
      {datum.value === null
        ? <span aria-label={datum.notApplicable ? inapplicable : unavailable} title={datum.notApplicable ? inapplicable : unavailable}>—</span>
        : <bdi>{row.percent ? percent.format(datum.value / 100) : number.format(datum.value)}</bdi>}
      {width !== undefined && <span aria-hidden="true" className="comparison-track"><i style={{ inlineSize: width + '%' }}/></span>}
      {(datum.partial || detail) && <small>{datum.partial && <span>{partial}</span>}
        {datum.basis && <bdi>{number.format(datum.basis.numerator)} / {number.format(datum.basis.denominator)}</bdi>}
        {detail && <span>{detail}</span>}</small>}
    </td>;
  }
  return <table className="comparison-table" aria-labelledby={caption}>
    <caption id={caption}>{label}</caption>
    <colgroup><col/><col className="comparison-metric-column"/><col/></colgroup>
    <thead><tr><th scope="col"><bdi>{a.name}</bdi></th>
      <th scope="col">{t('compare-metric', { ns: 'match', defaultValue: 'Comparison metric' })}</th>
      <th scope="col"><bdi>{b.name}</bdi></th></tr></thead>
    <tbody>{rows.map(row => {
      const widths = rowWidths(row.a.value, row.b.value);
      const difference = row.higherIsFavorable && !row.a.partial && !row.b.partial && row.a.value !== null && row.b.value !== null
        ? row.a.value - row.b.value : 0;
      return <tr key={row.id}>
        {cell(row.a, row, widths?.[0], difference > 0)}
        <th scope="row"><bdi>{row.label}</bdi></th>
        {cell(row.b, row, widths?.[1], difference < 0)}
      </tr>;
    })}</tbody>
  </table>;
}
