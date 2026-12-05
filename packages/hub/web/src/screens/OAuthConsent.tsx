// An agent asks to act as you on this Hub (OAuth on /xenon/mcp, docs/adr/0045): the page its
// authorize step sends your browser to, at `#/oauth/consent/<id>`. It shows who asks, where the
// answer goes and what it may do, and answers once. Signed out, the gate signs you in first.

import { useEffect, useState } from 'react';
import { Bot } from 'lucide-react';
import { GateAlert, GateFrame, GateNotice, Head, PrimaryButton, SecondaryButton } from '../gate';
import { answerOAuthConsent, fetchOAuthConsent, type ApiError, type OAuthConsent } from '../api';
import { rememberConsent } from '../auth';
import { tabStore } from '../consentReturn';
import { useMe } from '../LoginGate';

/** What each scope lets the agent do, in the words of the page. */
const SCOPE_TEXT: Record<string, string> = {
  'devices:read': 'See the devices of this organisation and whether they are free',
  'reservations:own': 'Lease and release devices in your name',
  'sessions:create': 'Start Appium sessions and run commands on the devices it leases',
  'artifacts:read': 'Read results of runs: failures, crashes, logs and screenshots',
};

type View =
  | { kind: 'loading' }
  | { kind: 'ready'; consent: OAuthConsent }
  | { kind: 'leaving' }
  | { kind: 'refused'; title: string; note: string };

function refusalOf(err: unknown): { title: string; note: string } {
  // `message` is the Hub's error code (`errorMessage`).
  const e = err as ApiError;
  if (e?.status === 403 && e.message === 'dashboard_sign_in_required') {
    return {
      title: 'Sign in with your account',
      note: 'An agent can be let in only from a browser signed in with your own account, not with an API key. Sign out, sign in with your email or Microsoft, and open the agent’s link again.',
    };
  }
  if (e?.status === 403 && e.message === 'not_a_member') {
    return {
      title: 'Not a member here',
      note: 'You are not a member of the organisation this browser is signed in to, so you cannot let an agent act in it. Switch organisation and open the agent’s link again.',
    };
  }
  if (e?.status === 404) {
    return {
      title: 'This sign-in is no longer waiting',
      note: 'It was answered already, it took longer than ten minutes, or someone else opened it first. Start the sign-in again from the agent.',
    };
  }
  return { title: 'Could not load the sign-in', note: e?.message ?? String(err) };
}

export function OAuthConsentScreen({ id }: { id: string }) {
  const { me } = useMe();
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [busy, setBusy] = useState<'allow' | 'deny' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Signed in now: the request no longer needs keeping across a Microsoft sign-in.
    rememberConsent(tabStore(), null);
    let live = true;
    fetchOAuthConsent(id).then(
      (consent) => live && setView({ kind: 'ready', consent }),
      (err) => live && setView({ kind: 'refused', ...refusalOf(err) }),
    );
    return () => {
      live = false;
    };
  }, [id]);

  const answer = async (allow: boolean) => {
    setBusy(allow ? 'allow' : 'deny');
    setError(null);
    try {
      const { redirectTo } = await answerOAuthConsent(id, allow);
      setView({ kind: 'leaving' });
      // Back to the agent: its own loopback port or https page, with a single-use code or a refusal.
      window.location.assign(redirectTo);
    } catch (err) {
      const refused = refusalOf(err);
      if ((err as ApiError)?.status === 404 || (err as ApiError)?.status === 403) {
        setView({ kind: 'refused', ...refused });
      } else {
        setError(refused.note);
      }
    } finally {
      setBusy(null);
    }
  };

  const toDashboard = () => {
    window.location.hash = '';
    window.location.reload();
  };

  if (view.kind === 'loading') {
    return (
      <GateFrame>
        <div className="text-sm text-text-secondary">Loading the sign-in…</div>
      </GateFrame>
    );
  }
  if (view.kind === 'leaving') {
    return (
      <GateFrame>
        <Head
          title="Answer sent"
          note="Your browser is going back to the agent. You can close this tab once it has."
        />
      </GateFrame>
    );
  }
  if (view.kind === 'refused') {
    return (
      <GateFrame>
        <div className="space-y-6">
          <Head title={view.title} note={view.note} />
          <SecondaryButton onClick={toDashboard}>Go to the dashboard</SecondaryButton>
        </div>
      </GateFrame>
    );
  }

  const { consent } = view;
  const org = me.organization?.name ?? me.organization?.id ?? 'this organisation';
  return (
    <GateFrame>
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <span
            aria-hidden="true"
            className="grid h-10 w-10 flex-none place-items-center rounded-lg text-ink"
            style={{ boxShadow: 'inset 0 0 0 1px var(--line-strong)' }}
          >
            <Bot size={20} />
          </span>
          <Head title="Let an agent act as you?" />
        </div>
        <p className="m-0 text-sm leading-relaxed text-text-secondary">
          An agent calling itself{' '}
          <span className="font-medium text-ink">“{consent.client.name}”</span> asks to use this lab
          as you ({me.email ?? me.actor.id}) in <span className="font-medium text-ink">{org}</span>.
          It never gets your password, and never more than your role allows.
        </p>
        <GateNotice>
          The agent registered itself and chose its own name: the Hub has not checked who it is.
          Allow only if you just started this sign-in, and the address below is where your agent
          listens.
        </GateNotice>
        <dl
          className="m-0 divide-y divide-line rounded-lg text-[13px]"
          style={{ boxShadow: 'inset 0 0 0 1px var(--line)' }}
        >
          <div className="px-3.5 py-3">
            <dt className="text-text-muted">Sends the answer to</dt>
            <dd className="mono m-0 mt-1 min-w-0 break-all text-[12.5px] text-ink">
              {consent.redirectUri}
            </dd>
          </div>
          <div className="px-3.5 py-3">
            <dt className="text-text-muted">It will be able to</dt>
            <dd className="m-0 mt-2">
              {consent.scopes.length === 0 ? (
                <span className="text-ink">
                  Nothing: your role grants none of what it asks for. Allowing tells the agent so.
                </span>
              ) : (
                <ul className="m-0 list-none space-y-2 p-0">
                  {consent.scopes.map((s) => (
                    <li key={s} className="flex flex-col gap-0.5">
                      <span className="text-ink">{SCOPE_TEXT[s] ?? s}</span>
                      <code className="mono text-[11.5px] text-text-muted">{s}</code>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
        </dl>
        <GateNotice>
          It stays signed in until it goes unused for a while or reaches the lab's limit (90 days
          unless your administrator set less). Sign it out at any time under Account, Agent
          sign-ins.
        </GateNotice>
        {error && <GateAlert>{error}</GateAlert>}
        <div className="flex flex-col gap-3">
          <PrimaryButton
            type="button"
            busy={busy === 'allow'}
            busyLabel="Allowing…"
            disabled={busy !== null}
            onClick={() => void answer(true)}
          >
            Allow
          </PrimaryButton>
          <SecondaryButton disabled={busy !== null} onClick={() => void answer(false)}>
            {busy === 'deny' ? 'Denying…' : 'Deny'}
          </SecondaryButton>
        </div>
      </div>
    </GateFrame>
  );
}
