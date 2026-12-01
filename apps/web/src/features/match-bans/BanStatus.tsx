import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { FaceitSanction, MatchData, SteamBanStatus, FaceitBanStatus } from '@who-ruined/contracts';
import { bansForPlayer, useMatchBanStatus } from './queries.js';
import './ban-status.css';

type BanStatusQuery = ReturnType<typeof useMatchBanStatus>;

export function SanctionsBadge() {
  const { t } = useTranslation('match');
  return <span className="pill warning ban-status-tag">{t('ban-marker', 'Sanctions')}</span>;
}

export function BanStatusFeedback({ query, labelled = false }: { query: BanStatusQuery; labelled?: boolean }) {
  const { t } = useTranslation('match');
  if (!query.isPending && !query.isError) return null;
  return <div className="ban-status-feedback" role="status">
    {labelled && <strong>{t('ban-check', 'Ban check')}</strong>}
    {query.isPending ? <span className="muted">{t('loading', { ns: 'translation', defaultValue: 'Loading…' })}</span> : <>
      <span>{t('ban-error', 'Could not load ban information.')}</span>
      <button className="button secondary" type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>
        {t('retry', { ns: 'translation', defaultValue: 'Try again' })}
      </button>
    </>}
  </div>;
}

function SourceStatus({ source }: { source: SteamBanStatus | FaceitBanStatus }) {
  const { t } = useTranslation('match');
  switch (source.status) {
    case 'NO_BANS': return <p>{t('ban-none', 'No sanctions found.')}</p>;
    case 'ACCOUNT_NOT_FOUND': return <p>{t('ban-no-account', 'No FACEIT account found for CS2.')}</p>;
    case 'NOT_CONFIGURED': return <p>{t('source-unavailable', 'Unavailable')}</p>;
    case 'UNAVAILABLE':
    case 'ERROR': return <p>{t('ban-error', 'Could not load ban information.')}</p>;
    case 'PARTIAL': return <><p>{t('partial', 'Partial data')}</p><p>{t('ban-error', 'Could not load ban information.')}</p></>;
    case 'BANS_FOUND': return null;
  }
}

function BanDate({ value }: { value: string }) {
  const { i18n } = useTranslation();
  const format = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' });
  return <time dateTime={value}><bdi>{format.format(new Date(value))}</bdi></time>;
}

function CheckedAt({ source }: { source: SteamBanStatus | FaceitBanStatus }) {
  const { t } = useTranslation('match');
  return source.checkedAt && <p className="ban-checked muted">
    {t('ban-checked', 'Checked')} <BanDate value={source.checkedAt}/>
  </p>;
}

function SteamDetails({ steam }: { steam: SteamBanStatus }) {
  const { t, i18n } = useTranslation('match');
  const number = new Intl.NumberFormat(i18n.resolvedLanguage);
  return <div className="ban-provider">
    <h3>Steam</h3>
    <SourceStatus source={steam}/>
    {steam.data && <>
      <dl className="ban-fields">
        <div><dt>VAC</dt><dd>{steam.data.vacBanned && steam.data.vacBanCount === 0
          ? <SanctionsBadge/> : number.format(steam.data.vacBanCount)}</dd></div>
        <div><dt>{t('ban-game-count', 'Game bans')}</dt><dd>{number.format(steam.data.gameBanCount)}</dd></div>
        {steam.status === 'BANS_FOUND' && <div><dt>{t('ban-days', 'Days since latest ban')}</dt><dd>{number.format(steam.data.daysSinceLastBan)}</dd></div>}
      </dl>
      {steam.data.gameBanCount > 0 && <p className="muted">{t('ban-game-unknown', 'Steam did not identify the game.')}</p>}
    </>}
    <CheckedAt source={steam}/>
  </div>;
}

function Sanction({ item }: { item: FaceitSanction }) {
  const { t } = useTranslation('match');
  const status = item.active === true ? t('ban-active', 'Active') : item.active === false
    ? t('ban-inactive', 'Inactive') : t('unknown', 'Unknown');
  return <li className="ban-faceit-item">
    <div className="ban-faceit-heading">
      {item.game && <bdi>{item.game}</bdi>}
      <span className="pill">{status}</span>
    </div>
    <dl className="ban-fields">
      {item.type && <div><dt>{t('ban-type', 'Type')}</dt><dd><bdi>{item.type}</bdi></dd></div>}
      {item.reason && <div><dt>{t('ban-reason', 'Reason')}</dt><dd><bdi>{item.reason}</bdi></dd></div>}
      {item.startsAt && <div><dt>{t('ban-start', 'Starts')}</dt><dd><BanDate value={item.startsAt}/></dd></div>}
      <div><dt>{t('ban-end', 'Ends')}</dt><dd>{item.endsAt ? <BanDate value={item.endsAt}/> : t('unknown', 'Unknown')}</dd></div>
    </dl>
  </li>;
}

export function PlayerBanStatus({ matchId, player }: {
  matchId: string; player: Pick<MatchData['players'][number], 'id' | 'steamId'>;
}) {
  const { t } = useTranslation('match');
  const titleId = useId();
  const query = useMatchBanStatus(player.steamId ? matchId : undefined);
  const result = bansForPlayer(query.data, player);
  const unverified = !player.steamId || query.data?.unverifiedPlayerIds.includes(player.id);
  return <section className="panel ban-details" aria-labelledby={titleId}>
    <h2 id={titleId}>{t('ban-check', 'Ban check')}</h2>
    {unverified ? <p>{t('ban-unverified', 'SteamID64 is unavailable.')}</p> : <>
      <BanStatusFeedback query={query}/>
      {result ? <div className="ban-provider-grid">
        <SteamDetails steam={result.steam}/>
        <div className="ban-provider">
          <h3>FACEIT</h3>
          <SourceStatus source={result.faceit}/>
          {!!result.faceit.data?.sanctions.length && <ul className="ban-faceit-list">
            {result.faceit.data.sanctions.map((item, index) => <Sanction key={index} item={item}/>)}
          </ul>}
          <CheckedAt source={result.faceit}/>
        </div>
      </div> : query.data && !query.isError && <p>{t('source-unavailable', 'Unavailable')}</p>}
    </>}
  </section>;
}
