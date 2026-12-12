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

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useState,
} from 'react';
import { ArrowLeft, KeyRound } from 'lucide-react';
import type { FormEvent, ReactNode } from 'react';
import {
  BackLink,
  Divider,
  GateAlert,
  GateField,
  GateFrame,
  GateNotice,
  Head,
  PasswordInput,
  PrimaryButton,
  SecondaryButton,
  gateInput,
} from './gate';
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
  fetchSsoOptions,
  forgotPassword,
  setSignedIn,
  switchOrganization,
  UNAUTH_EVENT,
  ACCESS_CHANGED_EVENT,
  needsSecondStep,
  type ApiError,
  type Me,
  type MfaChallenge,
  type TokenInfo,
} from './api';
import {
  gateRouteFromHash,
  hasPermission,
  modeFromMe,
  readGatePhase,
  signInErrorText,
  stripGateHash,
  type AuthMode,
  type LinkRoute,
} from './auth';
import {
  deniedMessage,
  namedProvider,
  orgSlugFrom,
  recalledSsoProvider,
  rememberSsoProvider,
  testResultNote,
  type SsoRoute,
} from './ssoModel';
import { rememberLinkedPage } from './routing';
import { tabStore } from './consentReturn';
import { SecondStepForm } from './MfaStep';
import { PRODUCT_NAME } from './brand';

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

/** Ends the sign-in and reloads, so the live events and every cached view start over. */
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
  | { kind: 'sso'; route: SsoRoute }
  | { kind: 'unreachable'; message: string }
  // The Hub answered, and refused this caller (an IP allowlist): not a connection problem.
  | { kind: 'refused'; message: string }
  | { kind: 'authed'; value: MeContextValue };

export function LoginGate({ children }: { children: ReactNode }) {
  // Pure: React StrictMode runs this twice and keeps the second, so the hash is stripped just
  // below, after mount, not here (stripping here left the second run nothing to read).
  const [phase, setPhase] = useState<Phase>(() => readGatePhase(window));
  // A layout effect, so the hash is gone before the gate's first frame and is not left in this
  // history entry. The address bar does show the loaded URL until this runs. Twice is harmless.
  useLayoutEffect(() => {
    if (phase.kind === 'link' || phase.kind === 'sso') stripGateHash(window);
    // Mount only: the phase the hash gave at load.
  }, []);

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
        setPhase({
          kind: e?.status === 403 ? 'refused' : 'unreachable',
          message: signInErrorText(err),
        });
      }
    }
  }, [toLogin]);

  // Reads who the caller is again without leaving the signed-in page (no probing screen), so a
  // changed role or team shows in the controls while whatever is open keeps its state.
  const refreshMe = useCallback(async () => {
    try {
      const me = await fetchMe();
      const mode = modeFromMe(me, getApiKey());
      setSignedIn(me, mode);
      setPhase((current) =>
        current.kind === 'authed'
          ? {
              kind: 'authed',
              value: { me, mode, can: (perm) => hasPermission(me.permissions, perm) },
            }
          : current,
      );
    } catch (err) {
      if ((err as ApiError)?.status === 401) toLogin('Your sign-in has ended. Sign in again.');
    }
  }, [toLogin]);

  useEffect(() => {
    if (phase.kind === 'probing') void probe();
    const onUnauth = () => toLogin('Your sign-in has ended. Sign in again.');
    const onAccessChanged = () => void refreshMe();
    const onSignIn = () => toLogin(null);
    const onHash = () => {
      const next = gateRouteFromHash(window.location.hash);
      if (!next) return;
      stripGateHash(window);
      setPhase(next);
    };
    window.addEventListener(UNAUTH_EVENT, onUnauth);
    window.addEventListener(SIGN_IN_EVENT, onSignIn);
    window.addEventListener(ACCESS_CHANGED_EVENT, onAccessChanged);
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener(UNAUTH_EVENT, onUnauth);
      window.removeEventListener(SIGN_IN_EVENT, onSignIn);
      window.removeEventListener(ACCESS_CHANGED_EVENT, onAccessChanged);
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
        <div className="text-sm text-text-secondary">Checking sign-in…</div>
      </GateFrame>
    );
  }
  if (phase.kind === 'unreachable' || phase.kind === 'refused') {
    const refused = phase.kind === 'refused';
    return (
      <GateFrame>
        <div className="space-y-6">
          <Head
            focus
            title={refused ? 'Xenon did not let you in' : "Can't reach the Hub"}
            note={
              refused
                ? 'Your sign-in is not accepted from here.'
                : 'Check your connection, or ask whoever runs the Hub whether it is up.'
            }
          />
          <GateAlert>{phase.message}</GateAlert>
          <div className="space-y-3">
            <PrimaryButton busy={false} busyLabel="" type="button" onClick={() => void probe()}>
              Retry
            </PrimaryButton>
            {refused && (
              <SecondaryButton
                onClick={() => {
                  setKeyTransport(null);
                  toLogin();
                }}
              >
                Go to sign in
              </SecondaryButton>
            )}
          </div>
        </div>
      </GateFrame>
    );
  }
  if (phase.kind === 'sso') {
    return (
      <GateFrame>
        <SsoResultPage route={phase.route} onContinue={() => setPhase({ kind: 'probing' })} />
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

// ───────── Microsoft Entra results ─────────
const ROLE_NAMES: Record<string, string> = {
  org_admin: 'Organisation admin',
  engineer: 'Engineer',
  viewer: 'Viewer',
};

/** Where a single sign-on ends when it did not sign anyone in: refused, or a test. */
function SsoResultPage({ route, onContinue }: { route: SsoRoute; onContinue: () => void }) {
  const provider = namedProvider(recalledSsoProvider(tabStore()));
  if (route.kind === 'denied') {
    return (
      <div className="space-y-6">
        <Head focus title="Could not sign you in" note={deniedMessage(route.reason, provider)} />
        <PrimaryButton busy={false} busyLabel="" type="button" onClick={onContinue}>
          Back to sign in
        </PrimaryButton>
      </div>
    );
  }
  const none = route.role === 'none';
  const emailProblem = route.email !== 'ok';
  const passed = !none && !emailProblem;
  const toSettings = () => {
    try {
      localStorage.setItem('xenon.route', 'sso');
    } catch {
      /* the settings page is one click away in the account menu */
    }
    onContinue();
  };
  return (
    <div className="space-y-6">
      <Head
        focus
        title={passed ? 'The test sign-in worked' : 'The test did not pass'}
        note={testResultNote(route, provider)}
      />
      <dl
        className="m-0 divide-y divide-line rounded-card text-[13px]"
        style={{ boxShadow: 'inset 0 0 0 1px var(--line)' }}
      >
        <div className="flex items-baseline justify-between gap-4 px-3.5 py-3">
          <dt className="text-text-muted">Role in Xenon</dt>
          <dd className="m-0 flex items-center gap-1.5 font-medium text-ink">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 rounded-full"
              style={{ background: none ? 'var(--state-error)' : 'var(--state-ok)' }}
            />
            {none ? 'None' : (ROLE_NAMES[route.role] ?? route.role.replace('_', ' '))}
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-4 px-3.5 py-3">
          <dt className="text-text-muted">Address for a new account</dt>
          <dd className="m-0 flex items-center gap-1.5 font-medium text-ink">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 rounded-full"
              style={{ background: emailProblem ? 'var(--state-error)' : 'var(--state-ok)' }}
            />
            {route.email === 'ok' ? 'Found' : route.email === 'missing' ? 'Missing' : 'Taken'}
          </dd>
        </div>
        <div className="px-3.5 py-3">
          <dt className="text-text-muted">Claims {provider ?? 'your provider'} sent</dt>
          <dd className="mono m-0 mt-1 break-words text-[13px] text-ink">
            {route.claims.length ? route.claims.join(', ') : 'None'}
          </dd>
        </div>
      </dl>
      <PrimaryButton busy={false} busyLabel="" type="button" onClick={toSettings}>
        Back to the settings
      </PrimaryButton>
    </div>
  );
}

// ───────── Email / password ─────────
function PasswordForm({ notice, onUseKey }: { notice: string | null; onUseKey: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Set when the Hub said the address or password is wrong: the fields are marked then.
  const [wrong, setWrong] = useState(false);
  const errorId = useId();
  const [busy, setBusy] = useState(false);
  // A self-service reset only when the Hub emails links (XENON_SMTP_URL and XENON_PUBLIC_URL).
  const [canReset, setCanReset] = useState(false);
  const [forgot, setForgot] = useState(false);
  // A right password that needs a second step (ADR-0052): no session until it passes.
  const [mfa, setMfa] = useState<MfaChallenge | null>(null);
  const [restartNotice, setRestartNotice] = useState<string | null>(null);
  // "Sign in with <provider>" only when this organisation has turned SSO on; null otherwise.
  const [sso, setSso] = useState<string | null>(null);
  const orgSlug = orgSlugFrom(window.location.search, window.location.hash);
  useEffect(() => {
    fetchAuthOptions()
      .then((o) => setCanReset(o.passwordResetByEmail))
      .catch(() => setCanReset(false));
    fetchSsoOptions(orgSlug)
      .then((o) => setSso(o.enabled === true ? (o.label ?? 'Microsoft') : null))
      .catch(() => setSso(null));
  }, [orgSlug]);
  if (forgot) return <ForgotForm initialEmail={email} onBack={() => setForgot(false)} />;
  if (mfa) {
    return (
      <SecondStepForm
        mfa={mfa}
        onRestart={(n) => {
          setMfa(null);
          setPassword('');
          setRestartNotice(n);
        }}
      />
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setBusy(true);
    setError(null);
    setWrong(false);
    setKeyTransport(null);
    try {
      const res = await login(email.trim(), password);
      if (needsSecondStep(res)) {
        setMfa(res.mfa);
        setBusy(false);
        return;
      }
      // Full reload: /me hands over the CSRF token and the live events open with the cookie.
      window.location.reload();
    } catch (err) {
      const e2 = err as ApiError;
      setWrong(e2?.status === 401);
      setError(e2?.status === 401 ? 'Invalid email or password' : signInErrorText(err));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-6">
      <Head title={`Sign in to ${PRODUCT_NAME}`} />
      {(restartNotice ?? notice) && <GateNotice>{restartNotice ?? notice}</GateNotice>}
      {sso && (
        <>
          {/* A navigation, not a fetch: the Hub sets a cookie and redirects to the provider. */}
          <SecondaryButton
            onClick={() => {
              // The provider comes back to a bare /xenon/: keep the page a link named.
              rememberLinkedPage(window.location.hash, localStorage, tabStore());
              rememberSsoProvider(tabStore(), sso);
              window.location.assign(
                `/xenon/api/v1/auth/sso/start?org=${encodeURIComponent(orgSlug)}`,
              );
            }}
          >
            Sign in with {sso}
          </SecondaryButton>
          <Divider />
        </>
      )}
      <div className="space-y-4">
        <GateField label="Work email" errorId={wrong ? errorId : undefined}>
          {(field) => (
            <input
              {...field}
              autoFocus
              required
              type="email"
              autoComplete="username"
              placeholder="you@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={gateInput}
            />
          )}
        </GateField>
        <GateField
          label="Password"
          errorId={wrong ? errorId : undefined}
          aside={
            canReset ? (
              <button
                type="button"
                onClick={() => setForgot(true)}
                className="rounded text-[13px] font-medium text-ink underline underline-offset-2"
              >
                Forgot password?
              </button>
            ) : undefined
          }
        >
          {(field) => (
            <PasswordInput
              {...field}
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </GateField>
      </div>
      {error && <GateAlert id={errorId}>{error}</GateAlert>}
      <PrimaryButton busy={busy} busyLabel="Signing in…">
        Sign in
      </PrimaryButton>
      <SecondaryButton onClick={onUseKey} icon={<KeyRound size={16} aria-hidden="true" />}>
        Use an API key instead
      </SecondaryButton>
    </form>
  );
}

function ForgotForm({ initialEmail, onBack }: { initialEmail: string; onBack: () => void }) {
  const [email, setEmail] = useState(initialEmail);
  const [done, setDone] = useState<string | null>(null);
  const errorId = useId();
  const [error, setError] = useState<string | null>(null);
  // The Hub rejected the address itself, not the request (a rate limit, no mail, no network).
  const [wrong, setWrong] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setError(null);
    setWrong(false);
    try {
      setDone((await forgotPassword(email.trim())).message);
    } catch (err) {
      setWrong((err as ApiError)?.status === 400);
      setError(signInErrorText(err));
    } finally {
      setBusy(false);
    }
  };
  if (done) {
    return (
      <div className="space-y-6">
        <Head focus title="Check your email" note={done} />
        <SecondaryButton onClick={onBack} icon={<ArrowLeft size={16} aria-hidden="true" />}>
          Back to sign in
        </SecondaryButton>
      </div>
    );
  }
  return (
    <form onSubmit={submit} className="space-y-6">
      <BackLink onClick={onBack}>Back to sign in</BackLink>
      <Head title="Reset your password" note="We'll email you a link to set a new password." />
      <GateField label="Email" errorId={wrong ? errorId : undefined}>
        {(field) => (
          <input
            {...field}
            autoFocus
            required
            type="email"
            autoComplete="username"
            placeholder="you@company.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className={gateInput}
          />
        )}
      </GateField>
      {error && <GateAlert id={errorId}>{error}</GateAlert>}
      <PrimaryButton busy={busy} busyLabel="Sending…">
        Email me a link
      </PrimaryButton>
    </form>
  );
}

// ───────── API key ─────────
function KeyForm({ notice, onUsePassword }: { notice: string | null; onUsePassword: () => void }) {
  const [keyInput, setKey] = useState('');
  const errorId = useId();
  const [error, setError] = useState<string | null>(null);
  const [wrong, setWrong] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const key = keyInput.trim();
    if (!key) return;
    setBusy(true);
    setError(null);
    setWrong(false);
    setKeyTransport(key);
    try {
      await fetchMe();
      // Full reload so the live event stream reconnects with the new key.
      window.location.reload();
    } catch (err) {
      const e2 = err as ApiError;
      setKeyTransport(null);
      setWrong(e2?.status === 401);
      setError(e2?.status === 401 ? 'Invalid API key.' : `Check failed: ${signInErrorText(err)}`);
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-6">
      <BackLink onClick={onUsePassword}>Sign in with email and password</BackLink>
      <Head
        title="Continue with an API key"
        note={
          <>
            Paste an API key (<code className="mono">xk_…</code> or the Hub&rsquo;s{' '}
            <code className="mono">XENON_API_KEY</code>). It is kept in this browser&rsquo;s
            storage.
          </>
        }
      />
      {notice && <GateNotice>{notice}</GateNotice>}
      <GateField label="API key" errorId={wrong ? errorId : undefined}>
        {(field) => (
          <input
            {...field}
            required
            autoFocus
            type="password"
            placeholder="xk_…"
            value={keyInput}
            onChange={(e) => setKey(e.target.value)}
            className={`${gateInput} mono`}
          />
        )}
      </GateField>
      {error && <GateAlert id={errorId}>{error}</GateAlert>}
      <PrimaryButton busy={busy} busyLabel="Verifying…">
        Continue
      </PrimaryButton>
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
  // The field the error is about; none for a rate limit or a lost connection.
  const [wrong, setWrong] = useState<'password' | 'repeat' | null>(null);
  const [busy, setBusy] = useState(false);
  const [mfa, setMfa] = useState<MfaChallenge | null>(null);
  const errorId = useId();

  useEffect(() => {
    let cancelled = false;
    peekToken(link.token)
      .then((t) => !cancelled && setInfo(t))
      .catch((err: ApiError) => {
        if (cancelled) return;
        setInvalid(
          err?.status === 404 || err?.status === 400
            ? 'This link is invalid, has expired or was already used. Ask an administrator for a new one.'
            : signInErrorText(err),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [link.token]);

  if (invalid) {
    return (
      <div className="space-y-6">
        <Head focus title="This link no longer works" note={invalid} />
        <PrimaryButton busy={false} busyLabel="" type="button" onClick={() => onSignIn(null)}>
          Go to sign in
        </PrimaryButton>
      </div>
    );
  }
  if (!info) return <div className="text-sm text-text-secondary">Checking the link…</div>;
  if (mfa) return <SecondStepForm mfa={mfa} onRestart={(n) => onSignIn(n)} />;

  // The Hub's answer decides which page this is, not the path segment of the link.
  const invite = info.purpose === 'invite';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password) return;
    if (!invite && password !== repeat) {
      setError('The passwords do not match.');
      setWrong('repeat');
      return;
    }
    setBusy(true);
    setError(null);
    setWrong(null);
    setKeyTransport(null);
    try {
      if (invite) {
        const res = await acceptInvite(link.token, password, name.trim() || undefined);
        if (needsSecondStep(res)) {
          // The membership was added; signing in still needs the second step (ADR-0052).
          setMfa(res.mfa);
          setBusy(false);
          return;
        }
        window.location.reload(); // signed in: the cookie is set
        return;
      }
      await resetPassword(link.token, password);
      onSignIn('Your password was changed. Sign in with the new one.');
    } catch (err) {
      const e2 = err as ApiError;
      // A wrong current password (401) or one the policy refuses (400).
      setWrong(e2?.status === 401 || e2?.status === 400 ? 'password' : null);
      if (e2?.status === 401) {
        setError(
          'An account with this email already exists: enter its current password to accept.',
        );
      } else if (e2?.status === 404) {
        setInvalid('This link is invalid, has expired or was already used.');
      } else {
        setError(signInErrorText(err));
      }
      setBusy(false);
    }
  };

  const orgName = info.organization?.name ?? 'an organisation';
  return (
    <form onSubmit={submit} className="space-y-6">
      {invite ? (
        <>
          <div
            className="flex items-center gap-3 rounded-card bg-canvas p-3.5"
            style={{ boxShadow: 'inset 0 0 0 1px var(--line)' }}
          >
            <span
              aria-hidden="true"
              className="grid h-10 w-10 flex-none place-items-center rounded-control bg-ink text-[13px] font-semibold text-on-primary"
            >
              {orgName
                .split(/\s+/)
                .map((w) => w[0])
                .join('')
                .slice(0, 2)
                .toUpperCase()}
            </span>
            <div className="min-w-0 text-[13px] leading-snug">
              <div className="break-words font-medium text-ink">{orgName}</div>
              <div className="text-text-muted">You are invited</div>
            </div>
          </div>
          <Head
            title="Accept your invitation"
            note={
              <>
                You&rsquo;ll join as{' '}
                <span className="break-words font-medium text-ink">{info.email}</span>.
              </>
            }
          />
        </>
      ) : (
        <Head
          title="Choose a new password"
          note={
            <>
              For <span className="break-words font-medium text-ink">{info.email}</span>.
            </>
          }
        />
      )}
      <div className="space-y-4">
        {invite && (
          <GateField label="Your name (optional)">
            {(field) => (
              <input
                {...field}
                type="text"
                autoComplete="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className={gateInput}
              />
            )}
          </GateField>
        )}
        <GateField
          label={invite ? 'Password' : 'New password'}
          hint={
            invite
              ? 'New to Xenon: choose one (at least 12 characters). Already have an account: enter its current password.'
              : 'At least 12 characters.'
          }
          errorId={wrong === 'password' ? errorId : undefined}
        >
          {(field) => (
            // No minLength on an invitation: the field may take an existing account's password.
            <PasswordInput
              {...field}
              required
              autoFocus
              minLength={invite ? undefined : 12}
              autoComplete={invite ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </GateField>
        {!invite && (
          <GateField label="Repeat new password" errorId={wrong === 'repeat' ? errorId : undefined}>
            {(field) => (
              <PasswordInput
                {...field}
                required
                autoComplete="new-password"
                value={repeat}
                onChange={(e) => setRepeat(e.target.value)}
              />
            )}
          </GateField>
        )}
      </div>
      {error && <GateAlert id={errorId}>{error}</GateAlert>}
      <PrimaryButton busy={busy} busyLabel="Saving…">
        {invite ? 'Accept invitation' : 'Set password'}
      </PrimaryButton>
      <SecondaryButton onClick={() => onSignIn(null)}>Go to sign in</SecondaryButton>
    </form>
  );
}
