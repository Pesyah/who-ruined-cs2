import { createBanStatusServer } from './http.js';
import { BanStatusService } from './service.js';

function integer(name: string, fallback: number, maximum: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error('Invalid ' + name);
  }
  return value;
}

function coreOrigin(): URL {
  const raw = process.env.ANTI_CHEAT_CORE_ORIGIN || 'http://127.0.0.1:3000';
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error('Invalid ANTI_CHEAT_CORE_ORIGIN'); }
  if (!['http:', 'https:'].includes(url.protocol) || raw !== url.origin) {
    throw new Error('Invalid ANTI_CHEAT_CORE_ORIGIN');
  }
  return url;
}

const server = createBanStatusServer(new BanStatusService({
  coreOrigin: coreOrigin(),
  steamKey: process.env.STEAM_WEB_API_KEY?.trim() ?? '',
  faceitKey: process.env.FACEIT_API_KEY?.trim() ?? '',
  steamTtlMs: integer('ANTI_CHEAT_STEAM_TTL_SECONDS', 3600, 86_400) * 1000,
  faceitTtlMs: integer('ANTI_CHEAT_FACEIT_TTL_SECONDS', 1800, 86_400) * 1000,
}));

server.listen(integer('ANTI_CHEAT_PORT', 3003, 65535), process.env.ANTI_CHEAT_BIND_HOST || '127.0.0.1');
process.once('SIGTERM', () => server.close());
process.once('SIGINT', () => server.close());
