import { setTimeout as delay } from 'node:timers/promises';
import type { BanLookupError, BanLookupFailure } from '@who-ruined/contracts';

export async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty JSON response');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('JSON response exceeds limit');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function failedLookup(error: BanLookupError, checkedAt: string): BanLookupFailure {
  const unavailable = error === 'NETWORK' || error === 'TIMEOUT' || error === 'RATE_LIMITED';
  return { status: unavailable ? 'UNAVAILABLE' : 'ERROR', checkedAt, error, data: null };
}

export const unconfiguredLookup = {
  status: 'NOT_CONFIGURED', checkedAt: null, error: null, data: null,
} as const satisfies BanLookupFailure;

type UpstreamResult = { kind: 'OK'; json: unknown } | { kind: 'NOT_FOUND' }
  | { kind: 'ERROR'; error: BanLookupError };
type Attempt = UpstreamResult & { retry?: true };

function retryAfter(header: string | null, now: number): number {
  if (header === null) return 60_000;
  const ms = /^\d+$/u.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isNaN(ms) ? 60_000 : Math.max(1000, ms);
}

export class ProviderHttp {
  private readonly waiters: Array<() => void> = [];
  private readonly requests: number[] = [];
  private inFlight = 0;
  private resumeAt = 0;

  constructor(
    private readonly fetcher: typeof fetch,
    private readonly concurrency: number,
    private readonly requestsPerMinute: number,
    private readonly now: () => number,
  ) {}

  async get(url: URL, signal: AbortSignal, headers?: HeadersInit): Promise<UpstreamResult> {
    const first = await this.attempt(url, signal, headers);
    if (!first.retry || signal.aborted) return first;
    try { await delay(150, undefined, { signal }); }
    catch { return { kind: 'ERROR', error: 'TIMEOUT' }; }
    return this.attempt(url, signal, headers);
  }

  private async attempt(url: URL, deadline: AbortSignal, headers?: HeadersInit): Promise<Attempt> {
    if (this.inFlight === this.concurrency) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    } else {
      this.inFlight++;
    }
    try {
      if (deadline.aborted) return { kind: 'ERROR', error: 'TIMEOUT' };
      const now = this.now();
      while (this.requests[0] !== undefined && this.requests[0] <= now - 60_000) this.requests.shift();
      if (now < this.resumeAt || this.requests.length >= this.requestsPerMinute) {
        return { kind: 'ERROR', error: 'RATE_LIMITED' };
      }
      this.requests.push(now);

      const signal = AbortSignal.any([deadline, AbortSignal.timeout(2500)]);
      let response: Response;
      try {
        response = await this.fetcher(url, { signal, redirect: 'error', ...(headers ? { headers } : {}) });
      } catch {
        return { kind: 'ERROR', error: signal.aborted ? 'TIMEOUT' : 'NETWORK', retry: true };
      }
      if (response.ok) {
        try { return { kind: 'OK', json: await readJson(response, 512 * 1024) }; }
        catch { return signal.aborted ? { kind: 'ERROR', error: 'TIMEOUT', retry: true } : { kind: 'ERROR', error: 'INVALID_RESPONSE' }; }
      }
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 404) return { kind: 'NOT_FOUND' };
      if (response.status === 401 || response.status === 403) return { kind: 'ERROR', error: 'ACCESS_DENIED' };
      if (response.status === 429) {
        const receivedAt = this.now();
        this.resumeAt = Math.max(this.resumeAt, receivedAt + retryAfter(response.headers.get('Retry-After'), receivedAt));
        return { kind: 'ERROR', error: 'RATE_LIMITED' };
      }
      return { kind: 'ERROR', error: 'HTTP_ERROR', ...(response.status >= 500 ? { retry: true } : {}) };
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.inFlight--;
    }
  }
}
