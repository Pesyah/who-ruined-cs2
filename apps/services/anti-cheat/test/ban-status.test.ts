import { once } from 'node:events';
import { matchBanStatusSchema } from '@who-ruined/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createBanStatusServer } from '../src/http.js';
import { BanStatusService, type BanStatusConfig } from '../src/service.js';

// Synthetic match, account IDs and provider responses. No external API or database is used.
const ids = Array.from({ length: 10 }, (_, n) => String(76561197960265729n + BigInt(n)));
const playerId = 'c0e81307-3fd2-4cfd-8e06-d9281504e5e0';
const fixtureTime = Date.parse('2026-01-02T00:00:00Z');
const config: BanStatusConfig = {
  coreOrigin: new URL('http://core.test'), steamKey: 'fixtureSteamKey', faceitKey: 'fixtureFaceitKey',
  steamTtlMs: 120_000, faceitTtlMs: 60_000,
};
const steamRow = (id: string, vac = false, gameBans = 0) => ({
  SteamId: id, VACBanned: vac, NumberOfVACBans: vac ? 1 : 0, NumberOfGameBans: gameBans,
  DaysSinceLastBan: vac || gameBans ? 12 : 0,
});
const ban = {
  user_id: playerId, type: 'fixture', reason: 'Cheating', game: 'cs2',
  starts_at: '2026-01-01T00:00:00Z', ends_at: '2026-01-02T00:00:30Z',
};

function fixture(initial: readonly (string | null)[] = ids) {
  const rosters = new Map<string, readonly (string | null)[]>([['fixture-match', initial]]);
  const steam = vi.fn<(requested: string[]) => Response>((requested) => Response.json({
    players: requested.map(steamId => steamRow(steamId, steamId === ids[1], steamId === ids[2] ? 1 : 0)),
  }));
  const lookup = vi.fn<(steamId: string) => Response>((steamId) => Response.json({
    player_id: playerId, games: { cs2: { game_player_id: steamId } },
  }));
  const bans = vi.fn<(offset: string | null) => Response>(() => Response.json({ items: [] }));
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'core.test') {
      expect(init?.headers).toBeUndefined();
      const matchId = decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
      const roster = rosters.get(matchId);
      if (!roster) return new Response(null, { status: 404 });
      return Response.json({
        schemaVersion: '1', matchId, players: roster.map((steamId, i) => ({ id: 'p' + i, steamId })),
      });
    }
    expect(init?.redirect).toBe('error');
    if (url.hostname === 'api.steampowered.com') {
      expect(url.pathname).toBe('/ISteamUser/GetPlayerBans/v1/');
      expect(url.searchParams.get('key')).toBe('fixtureSteamKey');
      return steam(url.searchParams.get('steamids')?.split(',') ?? []);
    }
    expect(url.hostname).toBe('open.faceit.com');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixtureFaceitKey');
    if (url.pathname === '/data/v4/players') {
      expect(url.searchParams.get('game')).toBe('cs2');
      return lookup(url.searchParams.get('game_player_id') ?? '');
    }
    expect(url.pathname).toBe('/data/v4/players/' + playerId + '/bans');
    return bans(url.searchParams.get('offset'));
  });
  let now = fixtureTime;
  return {
    rosters, steam, lookup, bans, fetcher, advance: (ms: number) => { now += ms; },
    service: new BanStatusService(config, fetcher, () => now),
  };
}

describe('saved-match ban status', () => {
  it('batches Steam by valid SteamID and preserves unverified players, duplicates and source provenance', async () => {
    const f = fixture([...ids, ids[1] ?? null, null, '76561197960265728', 'not-an-id']);
    f.lookup.mockReturnValue(new Response(null, { status: 404 }));
    const result = matchBanStatusSchema.parse(await f.service.forMatch('fixture-match'));
    expect(result.players).toHaveLength(10);
    expect(result.unverifiedPlayerIds).toEqual(['p11', 'p12', 'p13']);
    expect(result.players[0]?.steam).toMatchObject({ status: 'NO_BANS', data: { vacBanCount: 0, gameBanCount: 0 } });
    expect(result.players[1]).toMatchObject({ playerIds: ['p1', 'p10'], steam: { status: 'BANS_FOUND', data: { vacBanned: true } } });
    expect(result.players[2]?.steam).toMatchObject({
      status: 'BANS_FOUND', data: { vacBanned: false, gameBanCount: 1, daysSinceLastBan: 12 },
    });
    expect(result.players[2]?.steam.data).not.toHaveProperty('game');
    expect(result.players[0]?.faceit).toMatchObject({ status: 'ACCOUNT_NOT_FOUND', data: null });
    expect(f.steam.mock.calls).toEqual([[ids]]);
    expect(f.lookup).toHaveBeenCalledTimes(10);
    expect(f.bans).not.toHaveBeenCalled();
  });

  it('preserves sanctions, unknown classification and date semantics, including expiry during cache TTL', async () => {
    const f = fixture(ids.slice(0, 1));
    f.bans.mockImplementation(() => Response.json({ items: [
      ban, { ...ban, reason: 'Verbal Abuse', type: 'temporary', game: null, ends_at: '2026-01-01T20:00:00Z' },
      { ...ban, reason: 'Provider-specific label', ends_at: null },
    ] }));
    const first = await f.service.forMatch('fixture-match');
    expect(first.players[0]?.faceit).toMatchObject({
      status: 'BANS_FOUND', data: { playerId, sanctions: [
        { category: 'CHEATING', game: 'cs2', active: true },
        { category: 'BEHAVIOR', type: 'temporary', game: null, active: false },
        { category: null, reason: 'Provider-specific label', endsAt: null, active: null },
      ] },
    });
    f.advance(30_000);
    const next = await f.service.forMatch('fixture-match');
    expect(next.players[0]?.faceit.data?.sanctions[0]?.active).toBe(false);
    expect(next.players[0]?.faceit.checkedAt).toBe(first.players[0]?.faceit.checkedAt);
    expect(f.bans).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched provider identities and distinguishes invalid pages from a verified empty history', async () => {
    const f = fixture(ids.slice(0, 2));
    f.steam.mockImplementation(() => Response.json({ players: [steamRow(ids[1] ?? '')] }));
    f.lookup.mockReturnValueOnce(Response.json({ player_id: playerId, games: { cs2: { game_player_id: ids[1] } } }));
    f.bans.mockImplementation(() => Response.json({ items: [ban, { ...ban, user_id: null }] }));
    const result = await f.service.forMatch('fixture-match');
    expect(result.players[0]).toMatchObject({
      faceit: { status: 'ERROR', error: 'INVALID_RESPONSE', data: null },
      steam: { status: 'ERROR', error: 'INVALID_RESPONSE', data: null },
    });
    expect(result.players[1]?.faceit).toMatchObject({
      status: 'PARTIAL', error: 'INVALID_RESPONSE', data: { sanctions: [{ reason: 'Cheating' }] },
    });
    expect(f.bans).toHaveBeenCalledTimes(1);
  });

  it('retries temporary upstream failures once and respects global 429 cooldown without disabling the other source', async () => {
    const f = fixture(ids.slice(0, 1));
    f.steam.mockReturnValueOnce(new Response(null, { status: 503 }));
    f.lookup.mockReturnValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
    expect((await f.service.forMatch('fixture-match')).players[0]).toMatchObject({
      steam: { status: 'NO_BANS' }, faceit: { status: 'UNAVAILABLE', error: 'RATE_LIMITED' },
    });
    f.advance(16_000);
    expect((await f.service.forMatch('fixture-match')).players[0]?.faceit).toMatchObject({ error: 'RATE_LIMITED' });
    expect(f.steam).toHaveBeenCalledTimes(2);
    expect(f.lookup).toHaveBeenCalledTimes(1);
    f.advance(45_000);
    expect((await f.service.forMatch('fixture-match')).players[0]?.faceit.status).toBe('NO_BANS');
    expect(f.lookup).toHaveBeenCalledTimes(2);
  });

  it('maps independent failures, and skips both providers when keys are absent', async () => {
    const f = fixture(ids.slice(0, 1));
    f.steam.mockReturnValue(new Response(null, { status: 403 }));
    f.lookup.mockImplementation(() => { throw new Error('fixture network failure'); });
    expect((await f.service.forMatch('fixture-match')).players[0]).toMatchObject({
      steam: { status: 'ERROR', error: 'ACCESS_DENIED' }, faceit: { status: 'UNAVAILABLE', error: 'NETWORK' },
    });
    expect(f.steam).toHaveBeenCalledTimes(1);
    expect(f.lookup).toHaveBeenCalledTimes(2);
    const unconfigured = new BanStatusService({ ...config, steamKey: '', faceitKey: '' }, f.fetcher);
    expect((await unconfigured.forMatch('fixture-match')).players[0]).toMatchObject({
      steam: { status: 'NOT_CONFIGURED', checkedAt: null }, faceit: { status: 'NOT_CONFIGURED', checkedAt: null },
    });
    expect(f.steam).toHaveBeenCalledTimes(1);
    expect(f.lookup).toHaveBeenCalledTimes(2);
  });

  it('accepts Valve’s documented optional ban detail without attributing it to a game', async () => {
    const f = fixture(ids.slice(0, 2));
    f.steam.mockImplementation(requested => Response.json({
      players: requested.map((id, index) => index === 0 ? steamRow(id) : {
        ...steamRow(id, true, 1),
        bans: [{ AppIdMin: 60, AppIdMax: 60, BanType: 2, BanStartTime: 1780525984, BanProviderId: 0 }],
      }),
    }));
    const result = matchBanStatusSchema.parse(await f.service.forMatch('fixture-match'));
    expect(result.players[0]?.steam.status).toBe('NO_BANS');
    expect(result.players[1]?.steam).toMatchObject({
      status: 'BANS_FOUND', data: { vacBanned: true, vacBanCount: 1, gameBanCount: 1 },
    });
    expect(result.players[1]?.steam.data).not.toHaveProperty('bans');
  });

  it('keeps denied credentials distinct from a successful empty ban check', async () => {
    const f = fixture(ids.slice(0, 2));
    f.steam.mockReturnValue(new Response(null, { status: 401 }));
    f.lookup.mockReturnValueOnce(new Response(null, { status: 403 }));
    f.bans.mockReturnValueOnce(new Response(null, { status: 403 }));
    const result = matchBanStatusSchema.parse(await f.service.forMatch('fixture-match'));
    expect(result.players[0]?.steam).toMatchObject({ status: 'ERROR', error: 'ACCESS_DENIED', data: null });
    expect(result.players[0]?.faceit).toMatchObject({ status: 'ERROR', error: 'ACCESS_DENIED', data: null });
    expect(result.players[1]?.faceit).toMatchObject({
      status: 'PARTIAL', error: 'ACCESS_DENIED', data: { playerId, sanctions: [] },
    });
    expect(f.steam).toHaveBeenCalledTimes(1);
    expect(f.lookup).toHaveBeenCalledTimes(2);
    expect(f.bans).toHaveBeenCalledTimes(1);
  });

  it('rejects a saved roster above the lookup limit before contacting providers', async () => {
    const f = fixture(Array.from({ length: 33 }, (_, n) => String(76561197960265729n + BigInt(n))));
    await expect(f.service.forMatch('fixture-match')).rejects.toMatchObject({
      status: 422, code: 'UNSUPPORTED_ROSTER_SIZE',
    });
    expect(f.steam).not.toHaveBeenCalled();
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it('paginates FACEIT and retains verified sanctions if a later page fails', async () => {
    const f = fixture(ids.slice(0, 1));
    f.bans.mockImplementation(offset => offset === '0'
      ? Response.json({ items: Array.from({ length: 100 }, (_, i) => ({ ...ban, reason: 'Reason ' + i })) })
      : new Response(null, { status: 404 }));
    const result = await f.service.forMatch('fixture-match');
    expect(result.players[0]?.faceit).toMatchObject({ status: 'PARTIAL', error: 'HTTP_ERROR', data: { playerId } });
    expect(result.players[0]?.faceit.data?.sanctions).toHaveLength(100);
    expect(f.bans.mock.calls).toEqual([['0'], ['100']]);
  });

  it('coalesces overlapping calls, binds mixed cache hits by ID and observes independent provider TTLs', async () => {
    const f = fixture(ids.slice(1, 2));
    f.rosters.set('other-match', ids.slice(0, 2));
    f.lookup.mockImplementation((id) => id === ids[1] ? new Response(null, { status: 404 }) : Response.json({
      player_id: playerId, games: { cs2: { game_player_id: id } },
    }));
    const first = f.service.forMatch('fixture-match');
    expect(f.service.forMatch('fixture-match')).toBe(first);
    const [, mixed] = await Promise.all([first, f.service.forMatch('other-match')]);
    expect(mixed.players.map(row => [row.steamId, row.steam.status, row.faceit.status])).toEqual([
      [ids[0], 'NO_BANS', 'NO_BANS'], [ids[1], 'BANS_FOUND', 'ACCOUNT_NOT_FOUND'],
    ]);
    expect(f.steam.mock.calls).toEqual([[[ids[1]]], [[ids[0]]]]);
    expect(f.lookup).toHaveBeenCalledTimes(2);
    await f.service.forMatch('other-match');
    expect(f.lookup).toHaveBeenCalledTimes(2);
    f.advance(60_001);
    await f.service.forMatch('other-match');
    expect(f.steam).toHaveBeenCalledTimes(2);
    expect(f.lookup).toHaveBeenCalledTimes(4);
    f.rosters.delete('other-match');
    await expect(f.service.forMatch('other-match')).rejects.toMatchObject({ status: 404, code: 'MATCH_NOT_FOUND' });
    expect(f.lookup).toHaveBeenCalledTimes(4);
  });

  it('serves real local HTTP without an Origin or login requirement and rejects arbitrary IDs', async () => {
    const f = fixture(ids.slice(0, 1));
    const server = createBanStatusServer(f.service);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture listener');
    const origin = 'http://127.0.0.1:' + address.port;
    const route = origin + '/api/v1/matches/fixture-match/ban-status';
    try {
      expect(await (await fetch(origin + '/healthz')).json()).toEqual({ status: 'ok' });
      expect((await fetch(route + '?steamId=123')).status).toBe(422);
      expect((await fetch(route + '??steamId=123')).status).toBe(422);
      expect((await fetch(route, { method: 'POST' })).status).toBe(404);
      expect(f.fetcher).not.toHaveBeenCalled();
      for (const host of ['http://localhost:5173', 'http://192.0.2.10:5173']) {
        const response = await fetch(route, { headers: { Origin: host } });
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).not.toContain('fixtureSteamKey');
        expect(body).not.toContain('fixtureFaceitKey');
        expect(matchBanStatusSchema.parse(JSON.parse(body)).matchId).toBe('fixture-match');
      }
    } finally {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  });
});
