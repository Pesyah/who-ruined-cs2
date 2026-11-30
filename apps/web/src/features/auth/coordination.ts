const lockName = 'wrc:auth:cookie';
const guardKey = 'wrc:auth:refresh-state';
const eventKey = 'wrc:auth:session-event';

export type RefreshGuard = 'guest' | 'uncertain' | 'ready';
export type SessionEvent = 'login' | 'logout' | 'logout-unconfirmed';

// Auth's private IPv4 HTTP mode uses a session cookie that is stable across refreshes.
function usesLanSession(): boolean {
  return location.protocol === 'http:' && /^(?:10\.\d{1,3}\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)\d{1,3}\.\d{1,3}$/u.test(location.hostname);
}

export const browserCoordination = {
  canRefresh: () => Boolean(navigator.locks) || usesLanSession(),
  rotatesRefresh: () => !usesLanSession(),
  exclusive: <T>(task: () => Promise<T>): Promise<T> => navigator.locks
    ? navigator.locks.request(lockName, task)
    : task(),
  guard(): RefreshGuard {
    const value = localStorage.getItem(guardKey);
    if (value === 'guest' || value === 'uncertain' || value === 'ready') return value;
    return usesLanSession() ? 'guest' : 'ready';
  },
  setGuard(value: RefreshGuard) { localStorage.setItem(guardKey, value); },
  notify(event: SessionEvent) { localStorage.setItem(eventKey, `${event}:${Date.now()}:${Math.random()}`); },
  listen(callback: (event: SessionEvent) => void) {
    function receive(event: StorageEvent) {
      if (event.key !== eventKey || event.storageArea !== localStorage) return;
      if (event.newValue !== localStorage.getItem(eventKey)) return;
      const kind = event.newValue?.split(':')[0];
      if (kind === 'login' || kind === 'logout' || kind === 'logout-unconfirmed') callback(kind);
    }
    window.addEventListener('storage', receive);
    return () => window.removeEventListener('storage', receive);
  },
};
