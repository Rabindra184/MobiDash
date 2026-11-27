// Browser-side sign-in gate. Renders the app only once `/xenon/api/v1/me` answers, and provides
// who is signed in (`useMe`) to the screens.
//
// - Email/password is the default: the Hub sets an HttpOnly session cookie; the CSRF token from
//   `/me` is kept in memory only. Nothing secret is written to localStorage or a URL.
// - "Use an API key instead" keeps the older flow: the key lives in localStorage `xenon.apiKey`.
// - `#/invite/<token>` and `#/reset/<token>` (links the Hub builds) show the accept-invite and
//   reset-password pages. The token is taken out of the address bar at once and only ever sent
//   in a POST body.
// Only a 401 returns here (the `xenon:unauthorized` event); a 403 is shown inline by the screens.

import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import {
  acceptInvite,
  fetchMe,
  getApiKey,
  login,
  logout,
  peekToken,
  resetPassword,
  setApiKey,
  setKeyTransport,
  fetchAuthOptions,
  forgotPassword,
  setSignedIn,
  switchOrganization,
  UNAUTH_EVENT,
  type ApiError,
  type Me,
  type TokenInfo,
} from './api';
import { hasPermission, modeFromMe, parseLinkRoute, type AuthMode, type LinkRoute } from './auth';

// ───────── Who is signed in ─────────
export interface MeContextValue {
  me: Me;
  mode: AuthMode;
  can: (perm: string) => boolean;
}

const MeContext = createContext<MeContextValue | null>(null);

/** The signed-in principal. Only valid under `<LoginGate>`, which renders children once known. */
export function useMe(): MeContextValue {
  const v = useContext(MeContext);
  if (!v) throw new Error('useMe() outside <LoginGate>');
  return v;
}

const SIGN_IN_EVENT = 'xenon:sign-in';

/** Ends the sign-in and reloads, so the socket and every cached view start over. */
export async function signOut(mode: AuthMode): Promise<void> {
  if (mode === 'open') {
    // A development Hub with no XENON_API_KEY: nothing to end; offer the sign-in form.
    window.dispatchEvent(new Event(SIGN_IN_EVENT));
    return;
  }
  if (mode === 'cookie') await logout().catch(() => undefined);
  setApiKey(null);
  window.location.reload();
}

/** Switches the cookie session's organisation and reloads, so every view and room follows. */
export async function selectOrganization(orgId: string): Promise<void> {
  await switchOrganization(orgId);
  window.location.reload();
}

// ───────── Gate ─────────
type Phase =
  | { kind: 'probing' }
  | { kind: 'login'; method: 'password' | 'key'; notice: string | null }
  | { kind: 'link'; link: LinkRoute }
  | { kind: 'unreachable'; message: string }
  | { kind: 'authed'; value: MeContextValue };

/** Reads a one-time link from the hash and strips it from the address bar and history entry. */
function takeLinkFromHash(): LinkRoute | null {
  const link = parseLinkRoute(window.location.hash);
  if (link) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  return link;
}

export function LoginGate({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>(() => {
    const link = takeLinkFromHash();
    return link ? { kind: 'link', link } : { kind: 'probing' };
  });

  const toLogin = useCallback((notice: string | null = null, method?: 'password' | 'key') => {
    setPhase({ kind: 'login', method: method ?? 'password', notice });
  }, []);

  const probe = useCallback(async () => {
    setPhase({ kind: 'probing' });
    try {
      const me = await fetchMe();
      const mode = modeFromMe(me, getApiKey());
      setSignedIn(me, mode);
      setPhase({
        kind: 'authed',
        value: { me, mode, can: (perm) => hasPermission(me.permissions, perm) },
      });
    } catch (err) {
      const e = err as ApiError;
      if (e?.status === 401) {
        const hadKey = !!getApiKey();
        setKeyTransport(null);
        toLogin(hadKey ? 'The stored API key was rejected.' : null, hadKey ? 'key' : 'password');
      } else {
        setPhase({ kind: 'unreachable', message: e?.message ?? String(err) });
      }
    }
  }, [toLogin]);

  useEffect(() => {
    if (phase.kind === 'probing') void probe();
    const onUnauth = () => toLogin('Your sign-in has ended. Sign in again.');
    const onSignIn = () => toLogin(null);
    const onHash = () => {
      const link = takeLinkFromHash();
      if (link) setPhase({ kind: 'link', link });
    };
    window.addEventListener(UNAUTH_EVENT, onUnauth);
    window.addEventListener(SIGN_IN_EVENT, onSignIn);
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener(UNAUTH_EVENT, onUnauth);
      window.removeEventListener(SIGN_IN_EVENT, onSignIn);
      window.removeEventListener('hashchange', onHash);
    };
    // Mount only: later probes are started explicitly.
  }, []);

  if (phase.kind === 'authed') {
    return <MeContext.Provider value={phase.value}>{children}</MeContext.Provider>;
  }
  if (phase.kind === 'probing') {
    return (
      <GateFrame>
        <div style={muted}>Checking sign-in…</div>
      </GateFrame>
    );
  }
  if (phase.kind === 'unreachable') {
    return (
      <GateFrame>
        <div style={formCol}>
          <Title />
          <div style={errorText}>Could not reach the Hub: {phase.message}</div>
          <button type="button" style={primaryBtn(false)} onClick={() => void probe()}>
            Retry
          </button>
        </div>
      </GateFrame>
    );
  }
  if (phase.kind === 'link') {
    return (
      <GateFrame>
        <LinkPage link={phase.link} onSignIn={(notice) => toLogin(notice)} />
      </GateFrame>
    );
  }
  return (
    <GateFrame>
      {phase.method === 'password' ? (
        <PasswordForm notice={phase.notice} onUseKey={() => toLogin(null, 'key')} />
      ) : (
        <KeyForm notice={phase.notice} onUsePassword={() => toLogin(null, 'password')} />
      )}
    </GateFrame>
  );
}

// ───────── Email / password ─────────
function PasswordForm({ notice, onUseKey }: { notice: string | null; onUseKey: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A self-service reset only when the Hub emails links (XENON_SMTP_URL and XENON_PUBLIC_URL).
  const [canReset, setCanReset] = useState(false);
  const [forgot, setForgot] = useState(false);
  useEffect(() => {
    fetchAuthOptions()
      .then((o) => setCanReset(o.passwordResetByEmail))
      .catch(() => setCanReset(false));
  }, []);
  if (forgot) return <ForgotForm initialEmail={email} onBack={() => setForgot(false)} />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setBusy(true);
    setError(null);
    setKeyTransport(null);
    try {
      await login(email.trim(), password);
      // Full reload: /me hands over the CSRF token and the socket connects with the cookie.
      window.location.reload();
    } catch (err) {
      const e2 = err as ApiError;
      setError(e2?.status === 401 ? 'Invalid email or password' : (e2?.message ?? String(err)));
      setBusy(false);
    }
  };

  const ready = !!email.trim() && !!password && !busy;
  return (
    <form onSubmit={submit} style={formCol}>
      <Title />
      <div style={muted}>Sign in with your email and password.</div>
      {notice && <div style={noticeText}>{notice}</div>}
      <Field label="Email">
        <input
          autoFocus
          type="email"
          autoComplete="username"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          style={inputStyle}
        />
      </Field>
      <Field label="Password">
        <input
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          style={inputStyle}
        />
      </Field>
      {error && <div style={errorText}>{error}</div>}
      <button type="submit" disabled={!ready} style={primaryBtn(!ready, busy)}>
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
      {canReset && (
        <button type="button" onClick={() => setForgot(true)} style={linkBtn}>
          Forgot your password?
        </button>
      )}
      <button type="button" onClick={onUseKey} style={linkBtn}>
        Use an API key instead
      </button>
    </form>
  );
}

function ForgotForm({ initialEmail, onBack }: { initialEmail: string; onBack: () => void }) {
  const [email, setEmail] = useState(initialEmail);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setDone((await forgotPassword(email.trim())).message);
    } catch (err) {
      setError((err as ApiError)?.message ?? String(err));
    } finally {
      setBusy(false);
    }
  };
  const ready = !!email.trim() && !busy;
  return (
    <form onSubmit={submit} style={formCol}>
      <Title />
      <div style={muted}>We'll email you a link to set a new password.</div>
      {done ? (
        <div style={noticeText}>{done}</div>
      ) : (
        <>
          <Field label="Email">
            <input
              autoFocus
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              style={inputStyle}
            />
          </Field>
          {error && <div style={errorText}>{error}</div>}
          <button type="submit" disabled={!ready} style={primaryBtn(!ready, busy)}>
            {busy ? 'Sending…' : 'Email me a link'}
          </button>
        </>
      )}
      <button type="button" onClick={onBack} style={linkBtn}>
        Back to sign in
      </button>
    </form>
  );
}

// ───────── API key ─────────
function KeyForm({ notice, onUsePassword }: { notice: string | null; onUsePassword: () => void }) {
  const [keyInput, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const key = keyInput.trim();
    if (!key) return;
    setBusy(true);
    setError(null);
    setKeyTransport(key);
    try {
      await fetchMe();
      // Full reload so Socket.io reconnects with the new key.
      window.location.reload();
    } catch (err) {
      const e2 = err as ApiError;
      setKeyTransport(null);
      setError(e2?.status === 401 ? 'Invalid API key.' : `Check failed: ${e2?.message ?? err}`);
      setBusy(false);
    }
  };

  const ready = !!keyInput.trim() && !busy;
  return (
    <form onSubmit={submit} style={formCol}>
      <Title />
      <div style={muted}>
        Paste an API key (<code style={mono}>xk_…</code> or the Hub&rsquo;s{' '}
        <code style={mono}>XENON_API_KEY</code>). It is kept in this browser&rsquo;s storage.
      </div>
      {notice && <div style={noticeText}>{notice}</div>}
      <input
        autoFocus
        type="password"
        placeholder="paste api key"
        value={keyInput}
        onChange={(e) => setKey(e.target.value)}
        style={{ ...inputStyle, fontFamily: 'var(--font-mono)' }}
      />
      {error && <div style={errorText}>{error}</div>}
      <button type="submit" disabled={!ready} style={primaryBtn(!ready, busy)}>
        {busy ? 'Verifying…' : 'Unlock'}
      </button>
      <button type="button" onClick={onUsePassword} style={linkBtn}>
        Sign in with email and password
      </button>
    </form>
  );
}

// ───────── Invite and reset links ─────────
function LinkPage({
  link,
  onSignIn,
}: {
  link: LinkRoute;
  onSignIn: (notice: string | null) => void;
}) {
  const [info, setInfo] = useState<TokenInfo | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    peekToken(link.token)
      .then((t) => !cancelled && setInfo(t))
      .catch((err: ApiError) => {
        if (cancelled) return;
        setInvalid(
          err?.status === 404 || err?.status === 400
            ? 'This link is invalid, has expired or was already used. Ask an administrator for a new one.'
            : (err?.message ?? String(err)),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [link.token]);

  if (invalid) {
    return (
      <div style={formCol}>
        <Title />
        <div style={errorText}>{invalid}</div>
        <button type="button" style={linkBtn} onClick={() => onSignIn(null)}>
          Go to sign-in
        </button>
      </div>
    );
  }
  if (!info) return <div style={muted}>Checking the link…</div>;

  // The Hub's answer decides which page this is, not the path segment of the link.
  const invite = info.purpose === 'invite';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password) return;
    if (!invite && password !== repeat) {
      setError('The passwords do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    setKeyTransport(null);
    try {
      if (invite) {
        await acceptInvite(link.token, password, name.trim() || undefined);
        window.location.reload(); // signed in: the cookie is set
        return;
      }
      await resetPassword(link.token, password);
      onSignIn('Your password was changed. Sign in with the new one.');
    } catch (err) {
      const e2 = err as ApiError;
      if (e2?.status === 401) {
        setError(
          'An account with this email already exists: enter its current password to accept.',
        );
      } else if (e2?.status === 404) {
        setInvalid('This link is invalid, has expired or was already used.');
      } else {
        setError(e2?.message ?? String(err));
      }
      setBusy(false);
    }
  };

  const ready = !!password && (invite || !!repeat) && !busy;
  return (
    <form onSubmit={submit} style={formCol}>
      <Title />
      {invite ? (
        <div style={muted}>
          Join{' '}
          <b style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
            {info.organization?.name ?? 'an organisation'}
          </b>{' '}
          as <b style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{info.email}</b>.
        </div>
      ) : (
        <div style={muted}>
          Choose a new password for{' '}
          <b style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{info.email}</b>.
        </div>
      )}
      {invite && (
        <Field label="Your name (optional)">
          <input
            type="text"
            autoComplete="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            style={inputStyle}
          />
        </Field>
      )}
      <Field
        label={invite ? 'Password' : 'New password'}
        hint={
          invite
            ? 'New to Xenon: choose one (at least 12 characters). Already have an account: enter its current password.'
            : 'At least 12 characters.'
        }
      >
        <input
          autoFocus
          type="password"
          autoComplete={invite ? 'current-password' : 'new-password'}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          style={inputStyle}
        />
      </Field>
      {!invite && (
        <Field label="Repeat new password">
          <input
            type="password"
            autoComplete="new-password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
            style={inputStyle}
          />
        </Field>
      )}
      {error && <div style={errorText}>{error}</div>}
      <button type="submit" disabled={!ready} style={primaryBtn(!ready, busy)}>
        {busy ? 'Saving…' : invite ? 'Accept invitation' : 'Set password'}
      </button>
      <button type="button" style={linkBtn} onClick={() => onSignIn(null)}>
        Go to sign-in
      </button>
    </form>
  );
}

// ───────── Layout bits ─────────
function Title() {
  return (
    <h1
      style={{
        margin: 0,
        fontSize: 24,
        lineHeight: '32px',
        letterSpacing: '-0.96px',
        color: 'var(--text-primary)',
        fontWeight: 600,
      }}
    >
      Xenon Orchestrator
    </h1>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span style={{ fontSize: 14, fontWeight: 500, letterSpacing: '-0.28px' }}>{label}</span>
      {children}
      {hint && (
        <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}>{hint}</span>
      )}
    </label>
  );
}

const muted: CSSProperties = { color: 'var(--text-secondary)', fontSize: 14, lineHeight: '20px' };
const mono: CSSProperties = { fontFamily: 'var(--font-mono)' };
const errorText: CSSProperties = { color: 'var(--state-error)', fontSize: 14 };
const noticeText: CSSProperties = { color: 'var(--text-secondary)', fontSize: 14 };
const formCol: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 16, width: '100%' };

export const inputStyle: CSSProperties = {
  height: 36,
  background: 'var(--surface-raised)',
  border: '1px solid var(--line)',
  borderRadius: 6,
  color: 'var(--text-primary)',
  padding: '0 12px',
  fontSize: 14,
};

const primaryBtn = (disabled: boolean, busy = false): CSSProperties => ({
  height: 36,
  padding: '0 12px',
  background: 'var(--text-primary)',
  color: 'var(--on-primary)',
  border: 0,
  borderRadius: 6,
  fontWeight: 500,
  fontSize: 14,
  cursor: busy ? 'wait' : disabled ? 'not-allowed' : 'pointer',
  opacity: disabled ? 0.6 : 1,
});

const linkBtn: CSSProperties = {
  background: 'transparent',
  border: 0,
  color: 'var(--text-secondary)',
  fontSize: 14,
  textDecoration: 'underline',
  cursor: 'pointer',
  alignSelf: 'center',
};

function GateFrame({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        // Scrolls on a short screen (a phone with the keyboard up) instead of cutting the form.
        height: '100vh',
        overflowY: 'auto',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        background: 'var(--surface-canvas)',
        color: 'var(--text-primary)',
        fontFamily: 'var(--font-sans)',
      }}
    >
      <main
        style={{
          width: '100%',
          maxWidth: 426, // a 360px form inside the 32px padding and border
          margin: 'auto',
          padding: 'clamp(20px, 6vw, 32px)',
          border: '1px solid var(--line)',
          borderRadius: 12,
          background: 'var(--surface-raised)',
        }}
      >
        {children}
      </main>
    </div>
  );
}
