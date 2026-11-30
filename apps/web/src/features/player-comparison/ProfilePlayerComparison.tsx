import { useId, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { playerProfileHistorySchema, profileSteamIdSchema, type AuthPlayerLink } from '@who-ruined/contracts';
import { useAuth } from '../auth/index.js';
import { ApiClientError, request } from '../../shared/api/transport.js';
import { errorMessage } from '../../shared/messages.js';
import { LoadingState, RefreshStatus } from '../../shared/ui/index.js';
import { ComparisonTable } from './ComparisonTable.js';
import { unavailable, type ComparisonPlayer, type ComparisonRow } from './model.js';
import { recentProfileMatches, summarizeProfileHistory, type ComparisonHistory, type ComparisonPeriod } from './profile-history.js';

function useComparisonHistory(steamId: string | null) {
  return useQuery({
    queryKey: ['player-comparison-history', steamId],
    enabled: steamId !== null,
    staleTime: 60_000,
    queryFn: async ({ signal }): Promise<ComparisonHistory> => {
      if (!steamId) throw new ApiClientError('INVALID_REQUEST');
      const history = await request(`/api/v1/players/${encodeURIComponent(steamId)}/profile/matches?limit=20`, { signal }, playerProfileHistorySchema);
      if (history.steamId !== steamId || history.matches.length > 20 || history.matches.some(match => match.player.steamId !== steamId)) {
        throw new ApiClientError('INVALID_RESPONSE');
      }
      return history;
    },
    retry: (count, error) => count < 1 && !(error instanceof ApiClientError && [404, 409, 422].includes(error.status)),
  });
}

export function ProfilePlayerComparison({ link, initialSteamId }: {
  link: AuthPlayerLink | undefined;
  initialSteamId?: string;
}) {
  const { snapshot } = useAuth();
  const { t } = useTranslation('player');
  const { t: common } = useTranslation('translation');
  if (snapshot.state === 'CHECKING') return <LoadingState/>;
  if (!snapshot.user || snapshot.state !== 'AUTHENTICATED') return <Link className="button secondary" to="/login">{common('auth-login', 'Sign in')}</Link>;
  if (!link) return <LoadingState/>;
  if (link.state === 'UNLINKED') return <p className="data-note">{t('profile-link-prompt', 'Add your SteamID64 in About me.')}</p>;
  return <LinkedProfileComparison key={JSON.stringify([snapshot.user.id, link.steamId, initialSteamId])} self={link.steamId}
    {...(initialSteamId === undefined ? {} : { initialSteamId })}/>;
}

function LinkedProfileComparison({ initialSteamId, self }: { initialSteamId?: string; self: string }) {
  const { t, i18n } = useTranslation('player');
  const { t: mt } = useTranslation('match');
  const { t: common } = useTranslation('translation');
  const id = useId();
  const [input, setInput] = useState(initialSteamId ?? '');
  const [other, setOther] = useState(() => initialSteamId !== self ? profileSteamIdSchema.safeParse(initialSteamId).data ?? null : null);
  const [validation, setValidation] = useState<'invalid' | 'same' | null>(() =>
    initialSteamId === undefined ? null : initialSteamId === self ? 'same' : other ? null : 'invalid');
  const [period, setPeriod] = useState<ComparisonPeriod>(10);
  const first = useComparisonHistory(other ? self : null);
  const second = useComparisonHistory(other);
  const firstMatches = first.data ? recentProfileMatches(first.data, period) : [];
  const secondMatches = second.data ? recentProfileMatches(second.data, period) : [];
  const name = t('unnamed', 'Unnamed player');
  const a: ComparisonPlayer = { id: self, steamId: self, name: firstMatches.find(row => row.player.displayName)?.player.displayName ?? name };
  const b: ComparisonPlayer = { id: other ?? '', steamId: other, name: secondMatches.find(row => row.player.displayName)?.player.displayName ?? name };
  const left = summarizeProfileHistory(firstMatches), right = summarizeProfileHistory(secondMatches);
  const number = new Intl.NumberFormat(i18n.resolvedLanguage);
  const date = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeZone: 'UTC' });
  function submit(event: FormEvent) {
    event.preventDefault();
    const value = profileSteamIdSchema.safeParse(input.trim());
    if (!value.success || value.data === self) {
      setValidation(value.success ? 'same' : 'invalid');
      setOther(null);
    } else {
      setValidation(null);
      setOther(value.data);
    }
  }
  function queryStatus(query: typeof first, identity: string) {
    if (!query.error || query.data) return query.data ? <RefreshStatus fetching={query.isFetching} error={query.error} retry={() => void query.refetch()}/> : null;
    const code = query.error instanceof ApiClientError ? query.error.code : null;
    const message = code === 'PROFILE_NOT_FOUND' ? t('profile-not-found', 'No saved profile was found for this player.')
      : code === 'PROFILE_NOT_READY' ? t('profile-not-ready', 'This profile is still being synchronized.')
      : code === 'UPSTREAM_UNAVAILABLE' || code === 'UPSTREAM_TIMEOUT'
        ? t('profile-service-unavailable', 'Player profiles are temporarily unavailable.') : errorMessage(query.error, common);
    return <div className="inline-alert" role="alert"><bdi>{identity}</bdi> <span>{message}</span>
      <button type="button" className="button secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>{common('retry', 'Try again')}</button>
    </div>;
  }
  function sample(player: ComparisonPlayer, matches: ReturnType<typeof recentProfileMatches> | undefined) {
    if (!matches) return <div><bdi>{player.steamId}</bdi><small>{common('unavailable', 'Not available yet')}</small></div>;
    const latest = matches[0];
    const oldest = matches.at(-1);
    const time = (match: NonNullable<typeof latest>) => new Date(match.playedAt ?? match.uploadedAt);
    return <div><strong><bdi>{player.name}</bdi></strong><small><bdi>{player.steamId}</bdi></small>
      <small>{t('profile-match-coverage', '{{observed}}/{{expected}} matches', {
        observed: number.format(matches.length), expected: number.format(period),
      })}</small>
      {latest && oldest && <small>{date.formatRange(time(oldest), time(latest))}</small>}
      {matches.length === 0 && <small>{t('profile-empty-history', 'No matches in this profile yet.')}</small>}
    </div>;
  }
  const measurements = [
    ['kills', 'K'], ['deaths', 'D'], ['assists', 'A'], ['kd', 'K/D'],
    ['verifiedRounds', mt('metrics-rounds', 'Counted rounds')], ['damage', mt('source-damage', 'Damage')], ['adr', 'ADR'], ['kast', 'KAST %'],
    ['tradeKills', mt('trades', 'Trades')], ['openingKills', mt('opening-kills', 'Opening K')], ['clutchWins', t('profile-clutch-wins', 'Clutch wins')],
    ['heDamage', mt('he-damage', 'HE damage')], ['fireDamage', mt('fire-damage', 'Fire damage')], ['enemiesFlashed', mt('metrics-enemies-flashed', 'Enemies flashed')],
  ] as const;
  const policyKeys = [...new Set([...left.ratings.keys(), ...right.ratings.keys()])];
  const maps = [...new Set([...left.maps.keys(), ...right.maps.keys()])].sort();
  const rows: ComparisonRow[] = [
    { id: 'matches', label: t('profile-unique-matches', 'Unique matches'), a: { value: first.data ? left.matches : null },
      b: { value: second.data ? right.matches : null } },
    ...([
      ['winRate', t('profile-win-rate', 'Win rate')], ['wins', t('profile-wins', 'Wins')],
      ['losses', t('profile-losses', 'Losses')], ['draws', t('profile-draws', 'Draws')],
    ] as const).map(([id, label]) => ({ id, label, a: left[id], b: right[id], percent: id === 'winRate', higherIsFavorable: id === 'winRate' })),
    ...policyKeys.map(key => ({
      id: key, label: t('profile-average-rating', 'Average rating') + ' · ' + (policyKeys.length === 1 ? key.split(':')[0] : key.slice(0, key.indexOf(':') + 9)),
      a: left.ratings.get(key)?.measure ?? unavailable, b: right.ratings.get(key)?.measure ?? unavailable,
    })),
    ...measurements.map(([id, label]) => ({ id, label, a: left.measurements[id], b: right.measurements[id],
      percent: id === 'kast', higherIsFavorable: id === 'kd' || id === 'adr' || id === 'kast' })),
  ];
  return <section className="player-comparison" aria-labelledby={id}>
    <h2 id={id}>{mt('comparison', 'Player comparison')}</h2>
    <p className="data-note">{t('profile-link-manual', 'A manually entered SteamID does not verify ownership of a Steam account.')}</p>
    <form className="comparison-profile-controls" onSubmit={submit}>
      <label className="comparison-field" htmlFor={id + '-steam'}>
        <span>{mt('select-player', 'Select player')} <bdi>B · SteamID64</bdi></span>
        <input id={id + '-steam'} dir="ltr" value={input} onChange={event => { setInput(event.target.value); setValidation(null); }}
          inputMode="numeric" autoComplete="off" spellCheck={false} aria-invalid={validation !== null}
          aria-describedby={validation ? id + '-invalid' : undefined}/>
      </label>
      <label className="comparison-field">{t('profile-history', 'Match history')}
        <select value={period} onChange={event => setPeriod(event.target.value === '20' ? 20 : 10)}>
          {[10, 20].map(value => <option value={value} key={value}>{number.format(value)}</option>)}
        </select>
      </label>
      <button type="submit" className="button secondary">{mt('comparison', 'Player comparison')}</button>
    </form>
    {validation && <p id={id + '-invalid'} className="inline-alert" role="alert">{validation === 'invalid'
      ? t('profile-invalid-steam-id', 'This link has an invalid SteamID64.')
      : <>{mt('select-player', 'Select player')} <bdi>B ≠ A</bdi></>}</p>}
    {other && <>
      {(first.isPending || second.isPending) && <LoadingState/>}
      {queryStatus(first, self)}
      {queryStatus(second, other)}
      {(first.data || second.data) && <>
        <div className="comparison-scope">{sample(a, first.data ? firstMatches : undefined)}{sample(b, second.data ? secondMatches : undefined)}</div>
        <ComparisonTable a={a} b={b} rows={rows} label={t('profile-history', 'Match history')}/>
        {maps.length > 0 && <ComparisonTable a={a} b={b} showCoverage label={t('profile-win-rate', 'Win rate')}
          rows={maps.map(map => ({ id: map, label: map, a: left.maps.get(map) ?? unavailable, b: right.maps.get(map) ?? unavailable,
            percent: true, higherIsFavorable: true }))}/>}
      </>}
    </>}
  </section>;
}
