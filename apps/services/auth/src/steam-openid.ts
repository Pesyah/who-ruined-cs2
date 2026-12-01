import { profileSteamIdSchema } from '@who-ruined/contracts';
import { AuthFault } from './fault.js';

const steam = 'https://steamcommunity.com/openid/login';
const namespace = 'http://specs.openid.net/auth/2.0';
const selectIdentity = namespace + '/identifier_select';
const requiredSignature = ['op_endpoint', 'claimed_id', 'identity', 'return_to', 'response_nonce', 'assoc_handle'];
export const steamFlowLifetime = 600;

export function readSteamFlowKey(value: string) {
  const [state, proof, extra] = value.split('.');
  if (state?.length !== 43 || proof?.length !== 43 || extra !== undefined
    || !/^[A-Za-z0-9_-]+$/u.test(state + proof)) throw new AuthFault('STEAM_FLOW_INVALID');
  return { state, proof };
}

function returnTo(origin: URL, state: string) {
  const callback = new URL('/api/v1/auth/steam/callback', origin);
  callback.searchParams.set('state', state);
  return callback.href;
}

export function steamSignIn(origin: URL, state: string): string {
  const url = new URL(steam);
  url.search = new URLSearchParams({
    'openid.ns': namespace,
    'openid.mode': 'checkid_setup',
    'openid.claimed_id': selectIdentity,
    'openid.identity': selectIdentity,
    'openid.realm': origin.origin + '/',
    'openid.return_to': returnTo(origin, state),
  }).toString();
  return url.href;
}

export function steamCallback(query: string, browserKey: string) {
  const key = readSteamFlowKey(browserKey);
  if (query.length > 8192) throw new AuthFault('STEAM_FLOW_INVALID');
  const params = new URLSearchParams(query);
  const fields = new Set<string>();
  for (const [field] of params) {
    if (fields.has(field) || (field !== 'state' && !/^openid\.[a-z_]+$/u.test(field))) {
      throw new AuthFault('STEAM_FLOW_INVALID');
    }
    fields.add(field);
  }
  const mode = params.get('openid.mode');
  if (params.get('state') !== key.state || params.get('openid.ns') !== namespace
    || (mode !== 'id_res' && mode !== 'cancel')) throw new AuthFault('STEAM_FLOW_INVALID');
  return { key, params, mode };
}

async function readVerification(response: Response): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!response.ok || !reader) {
    await reader?.cancel();
    throw new AuthFault('AUTH_UNAVAILABLE');
  }
  const decoder = new TextDecoder();
  let length = 0;
  let reply = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    length += chunk.value.length;
    if (length > 4096) {
      await reader.cancel();
      throw new AuthFault('AUTH_UNAVAILABLE');
    }
    reply += decoder.decode(chunk.value, { stream: true });
  }
  reply += decoder.decode();
  const lines = reply.split(/\r?\n/u);
  const valid = lines.filter(line => line.startsWith('is_valid:'));
  return lines.includes('ns:' + namespace) && valid.length === 1 && valid[0] === 'is_valid:true';
}

export async function verifySteamAssertion(
  params: URLSearchParams, origin: URL, state: string, now: Date, expiresAt: Date, request = fetch,
): Promise<string> {
  const realm = params.get('openid.realm');
  const endpoint = params.get('openid.op_endpoint');
  const identity = params.get('openid.identity');
  const steamId = profileSteamIdSchema.safeParse(/^https?:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/u.exec(identity ?? '')?.[1]);
  const signed = params.get('openid.signed')?.split(',') ?? [];
  const nonce = params.get('openid.response_nonce') ?? '';
  const issuedAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/u.test(nonce) ? Date.parse(nonce.slice(0, 20)) : NaN;
  if (!steamId.success || identity !== params.get('openid.claimed_id')
    || (endpoint !== steam && endpoint !== 'https://steamcommunity.com/openid/')
    || (realm !== null && realm !== origin.origin + '/')
    || params.get('openid.return_to') !== returnTo(origin, state)
    || new Set(signed).size !== signed.length
    || requiredSignature.some(field => !signed.includes(field) || !params.get('openid.' + field))
    || !params.get('openid.sig') || !Number.isFinite(issuedAt) || nonce.length > 255
    || issuedAt < expiresAt.getTime() - (steamFlowLifetime + 60) * 1000
    || issuedAt < now.getTime() - 300_000 || issuedAt > now.getTime() + 60_000) {
    throw new AuthFault('STEAM_FLOW_INVALID');
  }
  const payload = new URLSearchParams(params);
  payload.delete('state');
  payload.set('openid.mode', 'check_authentication');
  let valid: boolean;
  try {
    valid = await readVerification(await request(endpoint, {
      method: 'POST', body: payload, redirect: 'error', signal: AbortSignal.timeout(6000),
    }));
  } catch {
    throw new AuthFault('AUTH_UNAVAILABLE');
  }
  if (!valid) throw new AuthFault('STEAM_FLOW_INVALID');
  return steamId.data;
}
