import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { authSteamStateSchema, type AuthSteamStart } from '@who-ruined/contracts';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ApiClientError } from '../../shared/api/transport.js';
import { useAuth } from './AuthProvider.js';
import { authApi } from './api.js';

export function steamErrorMessage(error: unknown, t: TFunction): string {
  switch (error instanceof ApiClientError ? error.code : '') {
    case 'STEAM_LINK_CONFLICT':
      return t('auth-steam-conflict', 'This SteamID cannot be linked to this account. Check which accounts you signed in to.');
    case 'STEAM_FLOW_INVALID':
      return t('auth-steam-invalid', 'This Steam sign-in request could not be verified or has expired. Start again.');
    case 'RATE_LIMITED':
      return t('auth-rate-limited', 'Too many attempts. Try again shortly.');
    case 'AUTH_ORIGIN_NOT_ALLOWED':
      return t('auth-origin', 'Sign-in is unavailable at this site address.');
    case 'INVALID_CREDENTIALS':
      return t('auth-invalid-credentials', 'Incorrect username or password.');
    case 'UNAUTHENTICATED':
    case 'SESSION_EXPIRED':
      return t('auth-expired', 'Your session has ended. Sign in again.');
    default:
      return t('auth-steam-unavailable', 'Steam sign-in is temporarily unavailable.');
  }
}

function useSteamStart() {
  const { t } = useTranslation();
  const { session } = useAuth();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function start(input: AuthSteamStart) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const { url } = input.mode === 'LOGIN'
        ? await authApi.steamStart(input)
        : await session.withAccess(token => authApi.steamStart(input, token));
      window.location.assign(url);
    } catch (reason) {
      setError(reason);
      setBusy(false);
      pending.current = false;
    }
  }
  return { busy, start, message: error == null ? null : steamErrorMessage(error, t) };
}

export function SteamStartButton({ mode, disabled }: { mode: 'LOGIN' | 'LINK'; disabled?: boolean }) {
  const { t } = useTranslation();
  const { busy, start, message } = useSteamStart();
  return <>
    <button className="button secondary" type="button" disabled={disabled || busy} aria-busy={busy} onClick={() => void start({ mode })}>
      {mode === 'LINK' ? t('auth-steam-link', 'Link Steam') : t('auth-steam-sign-in', 'Sign in with Steam')}
    </button>
    {message && <p className="inline-alert danger" role="alert">{message}</p>}
  </>;
}

export function SteamReplacement() {
  const { t } = useTranslation();
  const { busy, start, message } = useSteamStart();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const password = new FormData(form).get('password');
    form.reset();
    if (typeof password === 'string' && password) void start({ mode: 'REPLACE', password });
  }
  return <details>
    <summary>{t('auth-steam-replace', 'Change linked Steam account')}</summary>
    <p>{t('auth-steam-replace-help', 'Confirm your Who Ruined password and sign in to the new Steam account. The old Steam account will no longer sign in to this profile.')}</p>
    <form onSubmit={submit} aria-busy={busy}>
      <label htmlFor="steam-replacement-password">{t('auth-password', 'Password')}</label>
      <input id="steam-replacement-password" name="password" type="password" autoComplete="current-password" maxLength={1024} required/>
      {message && <p className="inline-alert danger" role="alert">{message}</p>}
      <button className="button secondary" type="submit" disabled={busy}>{t('auth-steam-replace', 'Change linked Steam account')}</button>
    </form>
  </details>;
}

export function SteamReturnPage() {
  const { t } = useTranslation();
  const { t: playerText } = useTranslation('player');
  const { session, snapshot } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const result = params.get('steam');
  const parsed = authSteamStateSchema.safeParse(params.get('state'));
  const state = parsed.success ? parsed.data : null;
  const automatic = useRef<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!state || result !== 'ready' || snapshot.busy || automatic.current === state) return;
    automatic.current = state;
    void session.finishSteam(state, false).then(success => {
      if (success) void navigate('/profile', { replace: true });
      else {
        const reason = session.getSnapshot().error;
        if (reason instanceof ApiClientError && reason.code === 'STEAM_LINK_REQUIRED') {
          void navigate('/auth/steam?steam=claim&state=' + state, { replace: true });
          void session.restore();
        } else setError(reason ?? new ApiClientError('STEAM_FLOW_INVALID'));
      }
    });
  }, [navigate, result, session, snapshot.busy, state]);

  async function claim() {
    if (!state) return;
    setError(null);
    if (await session.finishSteam(state, true)) void navigate('/profile', { replace: true });
    else setError(session.getSnapshot().error ?? new ApiClientError('STEAM_FLOW_INVALID'));
  }

  const needsClaim = result === 'claim' && state !== null;
  const message = error != null ? steamErrorMessage(error, t)
    : result === 'cancelled' ? t('auth-steam-cancelled', 'Steam sign-in was cancelled.')
    : result === 'unavailable' ? steamErrorMessage(null, t)
    : needsClaim ? t('auth-steam-claim-help', 'This SteamID is already on an account. Sign in to the account you want to keep, then confirm the link.')
    : state && result === 'ready' ? t('auth-checking', 'Checking session…')
    : steamErrorMessage(new ApiClientError('STEAM_FLOW_INVALID'), t);
  return <section className="panel auth-panel">
    <h1>{t('auth-steam-sign-in', 'Sign in with Steam')}</h1>
    <p role={error != null ? 'alert' : 'status'}>{message}</p>
    {needsClaim && (snapshot.user || snapshot.busy
      ? <button className="button primary" type="button" disabled={snapshot.busy} onClick={() => void claim()}>
        {t('auth-steam-confirm-link', 'Confirm Steam link')}
      </button>
      : snapshot.state === 'CHECKING' ? null : <Link className="button primary" to={'/login?steam=' + state}>
        {t('auth-login', 'Sign in')}
      </Link>)}
    {!needsClaim && (error != null || result !== 'ready' || !state) &&
      <Link className="button secondary" to={snapshot.user ? '/profile?tab=about' : '/login'}>
        {snapshot.user ? playerText('profile-tab-about', 'About me') : t('auth-login', 'Sign in')}
      </Link>}
  </section>;
}
