import { z } from 'zod';
import { playerSchema, profileSteamIdSchema, type PublicApiErrorCode } from '@who-ruined/contracts';
import { readJson } from './transport.js';

const rosterSchema = z.object({
  schemaVersion: z.literal('1'),
  matchId: z.string(),
  players: z.array(playerSchema.pick({ id: true }).extend({ steamId: z.unknown() })).max(256),
});

export class BanStatusRequestError extends Error {
  constructor(readonly status: number, readonly code: PublicApiErrorCode, message: string) {
    super(message);
  }
}

export type MatchRoster = { players: Map<string, string[]>; unverifiedPlayerIds: string[] };

export async function readMatchRoster(coreOrigin: URL, matchId: string, fetcher: typeof fetch): Promise<MatchRoster> {
  const unavailable = new BanStatusRequestError(503, 'STORAGE_UNAVAILABLE', 'Core match roster is unavailable.');
  const url = new URL('/api/v1/matches/' + encodeURIComponent(matchId), coreOrigin);
  let response: Response;
  try { response = await fetcher(url, { signal: AbortSignal.timeout(5000), redirect: 'error' }); }
  catch { throw unavailable; }

  if (!response.ok) {
    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      throw new BanStatusRequestError(404, 'MATCH_NOT_FOUND', 'Match not found.');
    }
    if (response.status === 409) {
      let payload: unknown;
      try { payload = await readJson(response, 16 * 1024); }
      catch { throw unavailable; }
      const result = z.object({ error: z.object({ code: z.enum(['REPORT_NOT_READY', 'REPORT_CORRUPT']) }) }).safeParse(payload);
      if (result.success) throw new BanStatusRequestError(409, result.data.error.code, 'Stored match roster cannot be read.');
    } else {
      void response.body?.cancel().catch(() => undefined);
    }
    throw unavailable;
  }

  let payload: unknown;
  try { payload = await readJson(response, 16 * 1024 * 1024); }
  catch { throw unavailable; }
  const match = rosterSchema.safeParse(payload);
  if (!match.success || match.data.matchId !== matchId) throw unavailable;
  const players = new Map<string, string[]>();
  const unverifiedPlayerIds: string[] = [];
  const seen = new Set<string>();
  for (const player of match.data.players) {
    if (seen.has(player.id)) throw unavailable;
    seen.add(player.id);
    const steamId = profileSteamIdSchema.safeParse(player.steamId);
    if (!steamId.success) { unverifiedPlayerIds.push(player.id); continue; }
    const ids = players.get(steamId.data);
    if (ids) ids.push(player.id);
    else players.set(steamId.data, [player.id]);
  }
  if (players.size > 32) throw new BanStatusRequestError(422, 'UNSUPPORTED_ROSTER_SIZE', 'Ban checks support up to 32 Steam accounts per match.');
  return { players, unverifiedPlayerIds };
}
