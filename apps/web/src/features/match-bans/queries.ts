import { useQuery } from '@tanstack/react-query';
import { matchBanStatusSchema, type MatchBanStatus, type MatchData } from '@who-ruined/contracts';
import { ApiClientError, request } from '../../shared/api/transport.js';

type Participant = Pick<MatchData['players'][number], 'id' | 'steamId'>;
type PlayerBans = MatchBanStatus['players'][number];

export async function getMatchBanStatus(matchId: string, signal: AbortSignal): Promise<MatchBanStatus> {
  const report = await request(`/api/v1/matches/${encodeURIComponent(matchId)}/ban-status`, { signal }, matchBanStatusSchema);
  if (report.matchId !== matchId) throw new ApiClientError('INVALID_RESPONSE');
  return report;
}

export function useMatchBanStatus(matchId: string | undefined) {
  return useQuery({
    queryKey: ['match-ban-status', matchId],
    enabled: Boolean(matchId),
    queryFn: ({ signal }) => {
      if (!matchId) throw new ApiClientError('INVALID_REQUEST');
      return getMatchBanStatus(matchId, signal);
    },
    staleTime: 60_000,
    retry: false,
    retryOnMount: false,
  });
}

export function bansForPlayer(report: MatchBanStatus | undefined, player: Participant): PlayerBans | undefined {
  if (!player.steamId || report?.unverifiedPlayerIds.includes(player.id)) return undefined;
  return report?.players.find(row => row.steamId === player.steamId && row.playerIds.includes(player.id));
}

export function hasSanctions(player: PlayerBans | undefined): boolean {
  const steam = player?.steam;
  return (steam?.status === 'BANS_FOUND' &&
    (steam.data.vacBanned || steam.data.vacBanCount > 0 || steam.data.gameBanCount > 0))
    || Boolean(player?.faceit.data?.sanctions.length);
}
