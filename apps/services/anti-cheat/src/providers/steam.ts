import type { BanLookupFailure, SteamBanStatus } from '@who-ruined/contracts';
import { z } from 'zod';
import { failedLookup, type ProviderHttp, unconfiguredLookup } from '../transport.js';

const steamResponse = z.object({ players: z.array(z.unknown()).max(32) });
const steamIdentity = z.object({ SteamId: z.string() });
const count = z.number().int().nonnegative();
const steamBan = steamIdentity.extend({
  VACBanned: z.boolean(), NumberOfVACBans: count, NumberOfGameBans: count, DaysSinceLastBan: count,
});

export class SteamBans {
  constructor(private readonly key: string, private readonly http: ProviderHttp, private readonly now: () => number) {}

  async lookup(steamIds: readonly string[]): Promise<Map<string, SteamBanStatus>> {
    const failAll = (failure: BanLookupFailure): Map<string, SteamBanStatus> =>
      new Map(steamIds.map(id => [id, { source: 'STEAM', ...failure }]));
    if (!this.key) return failAll(unconfiguredLookup);

    const url = new URL('https://api.steampowered.com/ISteamUser/GetPlayerBans/v1/');
    url.searchParams.set('key', this.key);
    url.searchParams.set('steamids', steamIds.join(','));
    const result = await this.http.get(url, AbortSignal.timeout(6000));
    const checkedAt = new Date(this.now()).toISOString();
    if (result.kind !== 'OK') return failAll(failedLookup(result.kind === 'ERROR' ? result.error : 'HTTP_ERROR', checkedAt));
    const response = steamResponse.safeParse(result.json);
    const invalid = failedLookup('INVALID_RESPONSE', checkedAt);
    const statuses = failAll(invalid);
    if (!response.success) return statuses;

    const seen = new Set<string>();
    for (const value of response.data.players) {
      const identity = steamIdentity.safeParse(value);
      if (!identity.success || !statuses.has(identity.data.SteamId)) continue;
      const { SteamId: steamId } = identity.data;
      const row = steamBan.safeParse(value);
      if (!row.success || seen.has(steamId)) statuses.set(steamId, { source: 'STEAM', ...invalid });
      else {
        const { VACBanned, NumberOfVACBans, NumberOfGameBans, DaysSinceLastBan } = row.data;
        statuses.set(steamId, {
          source: 'STEAM', status: VACBanned || NumberOfVACBans > 0 || NumberOfGameBans > 0 ? 'BANS_FOUND' : 'NO_BANS',
          checkedAt, error: null,
          data: { vacBanned: VACBanned, vacBanCount: NumberOfVACBans, gameBanCount: NumberOfGameBans, daysSinceLastBan: DaysSinceLastBan },
        });
      }
      seen.add(steamId);
    }
    return statuses;
  }
}
