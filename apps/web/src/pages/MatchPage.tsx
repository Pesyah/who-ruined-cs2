import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AnalyticsNotice, MatchReport, useAnalytics, useMatch } from '../features/match-report/index.js';
import { BanStatusFeedback, useMatchBanStatus } from '../features/match-bans/index.js';
import { ErrorState, RefreshStatus, ReportSkeleton } from '../shared/ui/index.js';
import { errorMessage } from '../shared/messages.js';
import { EvpAwards, ScoringNotice, presentParticipationRating, useEvpReport, useParticipationRating } from '../features/participation-rating/index.js';
import { useParticipationExplanation } from '../features/rating-explanation/index.js';
import { ReuseNotice } from '../features/upload-demo/index.js';
import { MatchPlayerComparison, readMatchComparisonSearch, writeMatchComparisonSearch } from '../features/player-comparison/index.js';
import { demoBuild } from '../shared/env.js';

export function MatchPage() {
  const { t } = useTranslation();
  const { matchId = '' } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const query = useMatch(matchId);
  const analytics = useAnalytics(query.data);
  const explanation = useParticipationExplanation(query.data);
  const rating = useParticipationRating(query.data);
  const evp = useEvpReport(query.data);
  const banMatchId = !demoBuild && query.data?.players.some(player => player.steamId) ? query.data.matchId : undefined;
  const bans = useMatchBanStatus(banMatchId);
  if (!query.data) return <><ReuseNotice status="RESULT_READY"/>{query.isError ? <ErrorState message={errorMessage(query.error, t)} busy={query.isFetching} retry={() => void query.refetch()}/> : <ReportSkeleton/>}</>;
  const presentation = rating.data ? presentParticipationRating(query.data, analytics.data, rating.data) : analytics.data;
  const mvpPlayerId = rating.data?.awards.mvp.playerId ?? null;
  const canonicalVersion = rating.data?.schemaVersion === 'm4.3-participation-rating@2' ? 'match-result@2' : 'match-result@1';
  const evpPlayerIds = evp.data && (!rating.data || (
    evp.data.mvpPlayerId === mvpPlayerId && evp.data.binding.matchResultSchemaVersion === canonicalVersion
  ))
    ? evp.data.awards.map(award => award.playerId) : [];
  const match = query.data;
  const search = new URLSearchParams(location.search);
  const comparison = <MatchPlayerComparison match={match} analytics={analytics.data} rating={rating.data}
    loading={analytics.isPending || rating.isPending} error={analytics.error ?? rating.error}
    pair={readMatchComparisonSearch(match.players.map(player => player.id), search)}
    onPairChange={next => {
      // ReportNav updates the browser fragment directly, so keep the current browser anchor.
      const hash = demoBuild ? location.hash : window.location.hash || '#statistics';
      void navigate({ search: writeMatchComparisonSearch(search, next).toString(), hash }, { replace: true, preventScrollReset: true });
    }}/>;
  return <><ReuseNotice status="RESULT_READY"/><RefreshStatus fetching={query.isFetching} error={query.error} retry={() => void query.refetch()}/>{!rating.data && <AnalyticsNotice loading={analytics.isFetching} error={analytics.error} data={analytics.data} retry={() => void analytics.refetch()}/>}<ScoringNotice loading={rating.isFetching} error={rating.error} {...(rating.data ? { report: rating.data } : {})} retry={() => void rating.refetch()}/>
    <MatchReport awardsPanel={<EvpAwards match={match} query={evp}/>} scoreboardAwards={{ mvpPlayerId, evpPlayerIds }}
      key={match.matchId} match={match} base={`/matches/${encodeURIComponent(match.matchId)}`}
      banStatus={bans.data} scoreboardNotice={banMatchId && <BanStatusFeedback query={bans} labelled/>}
      comparison={comparison} openStatistics={search.has('compareA') && search.has('compareB')}
      analyticsLoading={analytics.isPending || rating.isPending} momentsLoading={explanation.isPending || explanation.isFetching}
      momentsError={explanation.error} momentsRetry={() => void explanation.refetch()}
      {...(explanation.data ? { explanation: explanation.data } : {})} {...(presentation ? { analytics: presentation } : {})}/>
  </>;
}
