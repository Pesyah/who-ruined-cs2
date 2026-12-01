import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authPlayerLinkSchema } from '@who-ruined/contracts';
import { PrismaClient } from '../generated/client/index.js';
import { createLocalUser, maintainLocalUser } from '../src/local-users.js';
import { readAuthConfig } from '../src/runtime.js';
import { AuthService } from '../src/service.js';
import { newRefreshToken, secretDigest } from '../src/tokens.js';

const target = process.env.TEST_AUTH_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (!target && process.env.REQUIRE_POSTGRES_INTEGRATION === '1') throw new Error('AUTH_TEST_DATABASE_REQUIRED');
if (target) {
  const url = new URL(target);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || !/(?:^|[_-])test(?:$|[_-])/iu.test(decodeURIComponent(url.pathname).slice(1))) {
    throw new Error('AUTH_TEST_DATABASE_MUST_BE_LOCAL_AND_DISPOSABLE');
  }
}

describe.skipIf(!target)('Auth transactions on PostgreSQL', () => {
  const schema = 'wrc_auth_test_' + randomUUID().replaceAll('-', '');
  const fixturePassword = 'Only a PostgreSQL API test passphrase';
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const config = readAuthConfig({
    AUTH_DATABASE_URL: target ?? 'postgresql://fixture@127.0.0.1/wrc_auth_test', AUTH_MODE: 'local-dev', AUTH_ORIGIN: 'http://127.0.0.1:5173',
    AUTH_SIGNING_KEY_FILE: 'not-a-real-file.pem', AUTH_LOGIN_PER_IP: '100', AUTH_LOGIN_PER_USERNAME: '20',
  });
  let db: PrismaClient;
  let second: PrismaClient;
  let auth: AuthService;
  let other: AuthService;
  const login = (username: string, password = fixturePassword) => auth.authenticateWithPassword(username, password, '192.0.2.1');
  const create = (username: string) => createLocalUser(db, username, 'Synthetic test account', fixturePassword, config.passwordCost);
  const namespace = 'http://specs.openid.net/auth/2.0';
  const verifySyntheticSteam: typeof fetch = async (url, init) => {
    expect(url).toBe('https://steamcommunity.com/openid/login');
    expect(init?.redirect).toBe('error');
    expect(init?.body).toBeInstanceOf(URLSearchParams);
    const form = init?.body as URLSearchParams;
    expect(form.get('openid.mode')).toBe('check_authentication');
    if (form.get('openid.sig') === 'offline') throw new Error('Synthetic Steam outage');
    return new Response('ns:' + namespace + '\nis_valid:' + (form.get('openid.sig') === 'synthetic-valid') + '\n');
  };
  const begin = (accessToken?: string, service = auth, password?: string) => service.startSteam('192.0.2.92', accessToken, password);
  function assertion(flow: Awaited<ReturnType<typeof begin>>, steamId: string, signature = 'synthetic-valid') {
    const returnTo = new URL(flow.url).searchParams.get('openid.return_to')!;
    const query = new URL(returnTo).searchParams;
    const subject = 'http://steamcommunity.com/openid/id/' + steamId;
    for (const [name, value] of Object.entries({
      ns: namespace, mode: 'id_res', op_endpoint: 'https://steamcommunity.com/openid/login', claimed_id: subject,
      identity: subject, return_to: returnTo, response_nonce: new Date().toISOString().replace(/\.\d{3}Z/u, 'Z') + randomUUID(),
      assoc_handle: 'fixture', signed: 'op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle', sig: signature,
    })) query.set('openid.' + name, value);
    return query;
  }
  const finish = (flow: Awaited<ReturnType<typeof begin>>, claim = false, token: string | null = null, service = auth) =>
    service.finishSteam(flow.key, flow.key.split('.')[0]!, claim, token);
  async function verified(steamId: string, accessToken?: string, service = auth, password?: string) {
    const flow = await begin(accessToken, service, password);
    await expect(service.acceptSteamCallback(assertion(flow, steamId).toString(), flow.key)).resolves.toMatchObject({ result: 'ready' });
    return flow;
  }

  beforeAll(async () => {
    const url = new URL(target!);
    url.searchParams.set('schema', schema);
    db = new PrismaClient({ datasourceUrl: url.href });
    second = new PrismaClient({ datasourceUrl: url.href });
    await db.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    for (const migration of ['20261127220000_auth_initial', '20261128123000_auth_player_link', '20261201120000_auth_steam_openid']) {
      const sql = await readFile(new URL(`../prisma/migrations/${migration}/migration.sql`, import.meta.url), 'utf8');
      for (const part of sql.split(';').map(value => value.trim()).filter(Boolean)) await db.$executeRawUnsafe(part);
    }
    [auth, other] = await Promise.all([
      AuthService.create(db, config, keys, undefined, verifySyntheticSteam),
      AuthService.create(second, config, keys, undefined, verifySyntheticSteam),
    ]);
  }, 20_000);

  afterAll(async () => {
    await second?.$disconnect();
    if (db) {
      try { await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await db.$disconnect(); }
    }
  }, 20_000);

  it('creates one account for duplicate concurrent normalized usernames and stores Argon2id', async () => {
    const [first, duplicate] = await Promise.all([create('Fixture-One'), create('FIXTURE-ONE')]);
    expect(first.id).toBe(duplicate.id);
    expect([first.created, duplicate.created].sort()).toEqual([false, true]);
    const stored = await db.authPassword.findUniqueOrThrow({ where: { username: 'fixture-one' } });
    expect(stored.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/u);
    expect(stored.passwordHash.includes(fixturePassword)).toBe(false);
    expect(await db.authUser.count({ where: { id: first.id } })).toBe(1);
  });

  it('issues a portable UUID, keeps secrets out of DTOs and survives a service restart', async () => {
    const user = await create('fixture-login');
    const issued = await login('fixture-login');
    expect(issued.body.user).toEqual({ id: user.id, username: 'fixture-login', displayName: 'Synthetic test account' });
    expect(issued.body).toMatchObject({ tokenType: 'Bearer', expiresIn: 720 });
    expect(JSON.stringify(issued.body)).not.toContain(issued.refreshToken);
    const stored = await db.authRefreshToken.findUniqueOrThrow({ where: { digest: secretDigest(issued.refreshToken) } });
    expect(stored.digest).not.toBe(issued.refreshToken);
    const replacement = await AuthService.create(second, config, keys);
    await expect(replacement.me(issued.body.accessToken)).resolves.toEqual(issued.body.user);
    await expect(replacement.refresh(issued.refreshToken)).resolves.toHaveProperty('body.user.id', user.id);
  });

  it('creates a Steam-only user, reuses its UUID and refuses to remove its verified link', async () => {
    const steamId = '76561197960265801';
    const flow = await verified(steamId);
    const competingFlow = await verified(steamId, undefined, other);
    const [issued, concurrent] = await Promise.all([finish(flow), finish(competingFlow, false, null, other)]);
    const user = issued.body.user;
    expect(concurrent.body.user.id).toBe(user.id);
    expect(user.username).toBeNull();
    expect(await db.authPassword.count({ where: { userId: user.id } })).toBe(0);
    expect(authPlayerLinkSchema.parse(await auth.readPlayerLink(issued.body.accessToken))).toMatchObject({
      schemaVersion: 'auth-player-link@2', steamId, source: 'STEAM', verificationStatus: 'VERIFIED',
    });
    await expect(auth.deletePlayerLink(issued.body.accessToken)).rejects.toMatchObject({ code: 'STEAM_LINK_CONFLICT' });
    await expect(auth.savePlayerLink(issued.body.accessToken, { steamId: '76561197960265810', nickname: 'Fixture' }))
      .rejects.toMatchObject({ code: 'STEAM_LINK_CONFLICT' });
    await expect(begin(issued.body.accessToken, auth, fixturePassword)).rejects.toMatchObject({ code: 'STEAM_LINK_CONFLICT' });
    await expect(finish(flow)).rejects.toMatchObject({ code: 'STEAM_FLOW_INVALID' });
    const repeat = await finish(await verified(steamId));
    expect(repeat.body.user.id).toBe(user.id);
    await expect(auth.refresh(repeat.refreshToken)).resolves.toMatchObject({ body: { user } });
  });

  it('requires authentication and explicit selection when several manual links use the same SteamID', async () => {
    const steamId = '76561197960265802';
    const first = await auth.register({ username: 'claim-first', password: fixturePassword, steamId }, '192.0.2.93');
    const secondAccount = await auth.register({ username: 'claim-second', password: fixturePassword, steamId }, '192.0.2.93');
    const unrelated = await auth.register({ username: 'claim-unrelated', password: fixturePassword }, '192.0.2.93');
    const count = await db.authUser.count();
    const flow = await verified(steamId);
    await expect(finish(flow, false, first.refreshToken)).rejects.toMatchObject({ code: 'STEAM_LINK_REQUIRED' });
    await expect(finish(flow, true)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(finish(flow, true, unrelated.refreshToken)).rejects.toMatchObject({ code: 'STEAM_LINK_CONFLICT' });
    const unrelatedFlow = await verified(steamId, unrelated.body.accessToken);
    await expect(finish(unrelatedFlow, false, unrelated.refreshToken)).rejects.toMatchObject({ code: 'STEAM_LINK_CONFLICT' });
    const passwordLogin = await login('claim-second');
    expect((await finish(flow, true, passwordLogin.refreshToken)).body.user.id).toBe(secondAccount.body.user.id);
    expect(await db.authUser.count()).toBe(count);
    await expect(auth.readPlayerLink(first.body.accessToken)).resolves.toHaveProperty('verificationStatus', 'UNVERIFIED');
    await expect(auth.readPlayerLink(secondAccount.body.accessToken)).resolves.toHaveProperty('verificationStatus', 'VERIFIED');
    await expect(finish(await verified(steamId))).resolves.toHaveProperty('body.user.id', secondAccount.body.user.id);
    const otherFlow = await verified(steamId, first.body.accessToken);
    await expect(finish(otherFlow, false, first.refreshToken)).rejects.toMatchObject({ code: 'STEAM_LINK_CONFLICT' });
    await expect(login('claim-second')).resolves.toHaveProperty('body.user.id', secondAccount.body.user.id);
  });

  it('serializes competing accounts on different connections and binds each link to its original session', async () => {
    const steamId = '76561197960265803';
    await create('steam-first');
    await create('steam-second');
    const a = await login('steam-first');
    const b = await login('steam-second');
    const first = await verified(steamId, a.body.accessToken);
    const secondFlow = await verified(steamId, b.body.accessToken, other);
    await expect(finish(first, false, b.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const results = await Promise.allSettled([finish(first, false, a.refreshToken), finish(secondFlow, false, b.refreshToken, other)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'STEAM_LINK_CONFLICT' } });
    expect(await db.authExternalIdentity.count({ where: { providerUserId: steamId } })).toBe(1);
  });

  it('requires the Who Ruined password and a fresh Steam assertion to replace an identity', async () => {
    const oldId = '76561197960265804';
    const newId = '76561197960265805';
    await create('steam-replace');
    const account = await login('steam-replace');
    await finish(await verified(oldId, account.body.accessToken), false, account.refreshToken);
    const oldSession = await finish(await verified(oldId));
    await expect(begin(account.body.accessToken, auth, 'wrong-password')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    const plainLink = await verified(newId, account.body.accessToken);
    await expect(finish(plainLink, false, account.refreshToken)).rejects.toMatchObject({ code: 'STEAM_LINK_CONFLICT' });
    const replacement = await verified(newId, account.body.accessToken, auth, fixturePassword);
    const kept = await finish(replacement, false, account.refreshToken);
    expect(kept.body.user.id).toBe(account.body.user.id);
    await expect(auth.me(oldSession.body.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(auth.readPlayerLink(kept.body.accessToken)).resolves.toHaveProperty('steamId', newId);
    expect(await db.authExternalIdentity.count({ where: { providerUserId: oldId } })).toBe(0);
  });

  it('rejects forged, misbound and expired responses, consumes callbacks once and handles cancellation and outages', async () => {
    const steamId = '76561197960265806';
    const bad = await begin();
    await expect(auth.acceptSteamCallback(assertion(bad, steamId, 'forged').toString(), bad.key))
      .rejects.toMatchObject({ code: 'STEAM_FLOW_INVALID' });
    await expect(auth.acceptSteamCallback(assertion(bad, steamId).toString(), bad.key))
      .rejects.toMatchObject({ code: 'STEAM_FLOW_INVALID' });
    for (const [field, value] of [
      ['openid.return_to', 'https://wrong.example/callback'], ['openid.realm', 'https://wrong.example/'],
      ['openid.op_endpoint', 'https://wrong.example/openid'], ['openid.signed', 'identity'],
      ['openid.claimed_id', 'http://steamcommunity.com/openid/id/76561197960265807'],
      ['openid.response_nonce', '2000-01-01T00:00:00Zold'],
    ] as const) {
      const flow = await begin();
      const query = assertion(flow, steamId);
      query.set(field, value);
      await expect(auth.acceptSteamCallback(query.toString(), flow.key)).rejects.toMatchObject({ code: 'STEAM_FLOW_INVALID' });
    }
    const expired = await begin();
    await db.authSteamFlow.update({ where: { digest: secretDigest(expired.key.split('.')[0]!) }, data: { expiresAt: new Date(0) } });
    await expect(auth.acceptSteamCallback(assertion(expired, steamId).toString(), expired.key))
      .rejects.toMatchObject({ code: 'STEAM_FLOW_INVALID' });
    const cancelled = await begin();
    const query = assertion(cancelled, steamId);
    query.set('openid.mode', 'cancel');
    await expect(auth.acceptSteamCallback(query.toString(), bad.key)).rejects.toMatchObject({ code: 'STEAM_FLOW_INVALID' });
    await expect(auth.acceptSteamCallback(query.toString(), cancelled.key)).resolves.toEqual({ result: 'cancelled' });
    await expect(finish(cancelled)).rejects.toMatchObject({ code: 'STEAM_FLOW_INVALID' });
    const offline = await begin();
    await expect(auth.acceptSteamCallback(assertion(offline, steamId, 'offline').toString(), offline.key))
      .rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE' });
    expect(await db.authExternalIdentity.count({ where: { providerUserId: steamId } })).toBe(0);
  });

  it('registers one independent account and session for concurrent case variants', async () => {
    const steamId = '76561197960265729';
    const original = { username: 'Registration-Fixture', password: fixturePassword, steamId };
    const before = await db.authUser.count();
    const attempts = await Promise.allSettled([
      auth.register(original, '192.0.2.15'),
      other.register({ ...original, username: original.username.toLowerCase() }, '192.0.2.15'),
    ]);
    const winner = attempts.find(result => result.status === 'fulfilled');
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'USERNAME_TAKEN', status: 409 } });
    const issued = winner!.value;
    const account = issued.body.user;
    expect(await db.authUser.count()).toBe(before + 1);
    expect(await db.authSession.count({ where: { userId: account.id } })).toBe(1);
    expect(await db.authExternalIdentity.count({ where: { userId: account.id } })).toBe(0);
    await expect(auth.readPlayerLink(issued.body.accessToken)).resolves.toMatchObject({
      state: 'LINKED', steamId, nickname: account.displayName, source: 'MANUAL', verificationStatus: 'UNVERIFIED',
    });

    const separate = await auth.register({ username: 'Registration-No-Steam', password: fixturePassword }, '192.0.2.15');
    expect(separate.body.user.id).not.toBe(account.id);
    expect(separate.body.user.displayName).toBe('Registration-No-Steam');
    await expect(auth.readPlayerLink(separate.body.accessToken)).resolves.toMatchObject({ state: 'UNLINKED' });
    await auth.savePlayerLink(separate.body.accessToken, { steamId, nickname: 'Second account' });
    await auth.logout(issued.refreshToken);
    await expect(auth.me(issued.body.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const reissued = await login('registration-fixture');
    expect(reissued.body.user.id).toBe(account.id);
    await expect(auth.readPlayerLink(reissued.body.accessToken)).resolves.toMatchObject({ steamId, nickname: account.displayName });
  });

  it('rejects invalid, unknown and disabled users with the same login error', async () => {
    await create('fixture-disabled');
    const issued = await login('fixture-disabled');
    await maintainLocalUser(db, 'fixture-disabled', { kind: 'disable' });
    for (const result of [
      () => login('fixture-disabled'), () => login('not-present'), () => login('fixture-login', 'wrong-password'),
    ]) await expect(result()).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS', message: 'Invalid username or password.' });
    await expect(auth.me(issued.body.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(auth.refresh(issued.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('rotates once under concurrent use on two connections, and revokes the family on reuse', async () => {
    await create('fixture-race');
    const issued = await login('fixture-race');
    const outcomes = await Promise.allSettled([auth.refresh(issued.refreshToken), other.refresh(issued.refreshToken)]);
    const success = outcomes.find(result => result.status === 'fulfilled');
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'UNAUTHENTICATED' } });
    expect(success?.value.refreshToken).not.toBe(issued.refreshToken);
    await expect(auth.refresh(success!.value.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(auth.me(success!.value.body.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('supports logout, repeated logout, explicit session revoke, and rejects an unknown refresh value', async () => {
    await create('fixture-logout');
    const issued = await login('fixture-logout');
    await auth.logout(issued.refreshToken);
    await auth.logout(issued.refreshToken);
    await expect(auth.refresh(issued.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(auth.me(issued.body.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(auth.refresh(newRefreshToken())).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const restored = await login('fixture-logout');
    await maintainLocalUser(db, 'fixture-logout', { kind: 'revoke-sessions' });
    await expect(auth.me(restored.body.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('enforces access, refresh idle and absolute expiration without a real wait', async () => {
    await create('fixture-expiration');
    const base = Date.now();
    let now = new Date(base);
    const timed = await AuthService.create(second, { ...config, accessSeconds: 60, idleSeconds: 120, refreshSeconds: 180 }, keys, () => now);
    const first = await timed.authenticateWithPassword('fixture-expiration', fixturePassword, '192.0.2.1');
    now = new Date(base + 80_000);
    await expect(timed.me(first.body.accessToken)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    await expect(timed.readPlayerLink(first.body.accessToken)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    await expect(timed.savePlayerLink(first.body.accessToken, { steamId: '76561197960265729', nickname: 'Synthetic' }))
      .rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    await expect(timed.deletePlayerLink(first.body.accessToken)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    const secondIssue = await timed.refresh(first.refreshToken);
    now = new Date(base + 181_000);
    await expect(timed.refresh(secondIssue.refreshToken)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    const idle = await timed.authenticateWithPassword('fixture-expiration', fixturePassword, '192.0.2.1');
    now = new Date(base + 302_000);
    await expect(timed.refresh(idle.refreshToken)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
  });

  it('stores one unverified link per account through updates, restarts and logout', async () => {
    const a = await create('fixture-link-a');
    const b = await create('fixture-link-b');
    const issue = await login('fixture-link-a');
    const token = issue.body.accessToken;
    const otherToken = (await login('fixture-link-b')).body.accessToken;
    const first = { steamId: '76561197960265729', nickname: 'Synthetic Alpha' };
    const replacement = { steamId: '76561197960265730', nickname: 'Synthetic New' };

    await expect(auth.readPlayerLink(token)).resolves.toMatchObject({ state: 'UNLINKED' });
    await expect(auth.savePlayerLink(token, first)).resolves.toMatchObject({
      schemaVersion: 'auth-player-link@1', state: 'LINKED', ...first, source: 'MANUAL', verificationStatus: 'UNVERIFIED',
    });
    await other.savePlayerLink(token, first);
    expect(await db.authPlayerLink.count({ where: { userId: a.id } })).toBe(1);
    await expect(auth.readPlayerLink(otherToken)).resolves.toMatchObject({ state: 'UNLINKED' });
    await auth.savePlayerLink(otherToken, { ...first, nickname: 'Independent choice' });
    await auth.savePlayerLink(token, replacement);
    const restarted = await AuthService.create(second, config, keys);
    await expect(restarted.readPlayerLink(token)).resolves.toMatchObject(replacement);
    await expect(restarted.readPlayerLink(otherToken)).resolves.toMatchObject({ ...first, nickname: 'Independent choice' });
    expect(await db.authExternalIdentity.count({ where: { userId: { in: [a.id, b.id] } } })).toBe(0);

    await auth.logout(issue.refreshToken);
    for (const result of [() => auth.readPlayerLink(token), () => auth.savePlayerLink(token, first), () => auth.deletePlayerLink(token)]) {
      await expect(result()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    }
    const activeAgain = (await login('fixture-link-a')).body.accessToken;
    await expect(auth.readPlayerLink(activeAgain)).resolves.toMatchObject(replacement);
    await expect(auth.deletePlayerLink(activeAgain)).resolves.toMatchObject({ state: 'UNLINKED' });
    await expect(auth.readPlayerLink(activeAgain)).resolves.toMatchObject({ state: 'UNLINKED' });
    await expect(auth.readPlayerLink(otherToken)).resolves.toMatchObject({ ...first, nickname: 'Independent choice' });
  });

  it('shares name and source login limits across connections and bounds concurrent Argon2 checks', async () => {
    const limit = { ...config, perIp: 2, perUsername: 2, argonSlots: 1 };
    const [a, b] = await Promise.all([AuthService.create(db, limit, keys), AuthService.create(second, limit, keys)]);
    for (const ip of ['192.0.2.44', '192.0.2.45']) {
      await expect(a.authenticateWithPassword('rate-target', fixturePassword, ip)).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    }
    await expect(b.authenticateWithPassword('rate-target', fixturePassword, '192.0.2.46')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    for (const username of ['other-user-a', 'other-user-b']) {
      await expect(a.authenticateWithPassword(username, fixturePassword, '192.0.2.50')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    }
    await expect(b.authenticateWithPassword('other-user-c', fixturePassword, '192.0.2.50')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await create('fixture-parallel');
    const attempts = await Promise.allSettled([
      a.authenticateWithPassword('fixture-parallel', fixturePassword, '192.0.2.60'),
      a.authenticateWithPassword('fixture-parallel', fixturePassword, '192.0.2.61'),
    ]);
    expect(attempts.some(result => result.status === 'fulfilled')).toBe(true);
    expect(attempts.filter(result => result.status === 'rejected').every(result => result.reason.code === 'RATE_LIMITED')).toBe(true);
    const crossProcess = await Promise.all([
      auth.authenticateWithPassword('fixture-parallel', fixturePassword, '192.0.2.70'),
      other.authenticateWithPassword('fixture-parallel', fixturePassword, '192.0.2.71'),
    ]);
    expect(crossProcess[0]?.refreshToken).not.toBe(crossProcess[1]?.refreshToken);
  });
});
