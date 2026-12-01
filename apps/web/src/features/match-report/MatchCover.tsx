import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { MatchData } from '@who-ruined/contracts';
import { finalScore } from '../../entities/match/presentation.js';
import { Icon } from '../../shared/ui/Icon.js';
import { demoBuild } from '../../shared/env.js';
import { replayPath } from '../match-replay/index.js';

declare const __MATCH_MAP_COVERS__: Readonly<Record<string, string>>;

export function MatchCover({ match }: { match: MatchData }) {
  const { t, i18n } = useTranslation('match');
  const map = match.map;
  const cover = !demoBuild && map && Object.hasOwn(__MATCH_MAP_COVERS__, map) ? __MATCH_MAP_COVERS__[map] : null;
  const quality = match.quality === 'VALID' ? t('validated-data', 'Validated data')
    : match.quality === 'PARTIAL' ? t('partial', 'Partial data') : t('unsupported', 'Unsupported data');
  const numbers = new Intl.NumberFormat(i18n.resolvedLanguage);
  return <header className="match-cover">
    {cover && <img className="cover-radar" src={cover} alt="" decoding="async"/>}
    <div className="cover-copy">
      <p className="eyebrow">{t('report', 'Match report')}</p>
      <h1><bdi>{(cover && map ? map.replace(/^(de|cs|ar)_/, '') : map) ?? t('unknown-map', 'Unknown map')}</bdi></h1>
      <div className="match-meta">
        {cover && <bdi>{map}</bdi>}
        <span><Icon name="rounds" size={16}/>{t('round-count', '{{count}} rounds', { count: match.rounds.length, defaultValue_one: '{{count}} round', defaultValue_other: '{{count}} rounds' })}</span>
        <span><Icon name="crosshair" size={16}/>{t('player-count', '{{count}} players', { count: match.players.length, defaultValue_one: '{{count}} player', defaultValue_other: '{{count}} players' })}</span>
        <span className={`pill ${match.quality === 'VALID' ? 'success' : 'warning'}`}>{quality}</span>
      </div>
    </div>
    <div className="cover-result">
      {match.teams.length ? <dl className="cover-scores">{match.teams.map((team, index) => {
        const score = finalScore(match, team.id);
        return <div key={team.id} className={`team-text-${index}`}><dt><bdi>{team.label}</bdi></dt><dd>{score == null ? '—' : numbers.format(score)}</dd></div>;
      })}</dl> : <p>{t('no-rosters', 'Rosters unavailable')}</p>}
      {!demoBuild && <Link className="button secondary" to={replayPath(match.matchId)}><Icon name="expand" size={16}/>{t('replay-open-page', 'Open 2D replay')}</Link>}
    </div>
  </header>;
}
