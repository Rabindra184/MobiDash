// Two-step sign-in (ADR-0052) on the dashboard: the second step after a right password, enrolling
// an authenticator app (at sign-in or from Account), and showing recovery codes once.
//
// The secret and the codes live only in this component's state: never in localStorage, a URL or a
// log. The QR code is drawn in the browser (`qrcode`), never by an outside service.

import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, InputHTMLAttributes } from 'react';
import { Copy, ShieldCheck } from 'lucide-react';
import QRCode from 'qrcode';
import {
  GateAlert,
  GateField,
  GateNotice,
  Head,
  PrimaryButton,
  SecondaryButton,
  BackLink,
  gateInput,
} from './gate';
import {
  loginEnrollSecret,
  loginSecondStep,
  type ApiError,
  type MfaChallenge,
  type MfaEnrollment,
} from './api';

/** The secret in groups of four, easier to type into an app by hand. */
export function groupedSecret(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

/** Six digits, whatever the person pasted around them. */
export function cleanCode(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 6);
}

/** The authenticator QR code and the secret for typing by hand. */
export function EnrollmentPanel({ offer }: { offer: MfaEnrollment }) {
  const [qr, setQr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // Black on white whatever the theme: scanners need the contrast, so this one image is not
    // drawn with the theme's tokens.
    QRCode.toDataURL(offer.otpauthUrl, { margin: 1, width: 176, errorCorrectionLevel: 'M' })
      .then((url) => live && setQr(url))
      .catch(() => live && setQr(null));
    return () => {
      live = false;
    };
  }, [offer.otpauthUrl]);
  return (
    <div
      className="flex flex-col items-center gap-4 rounded-card bg-canvas p-4 sm:flex-row sm:items-start"
      style={{ boxShadow: 'inset 0 0 0 1px var(--line)' }}
    >
      <div className="grid h-[176px] w-[176px] flex-none place-items-center rounded-control bg-white">
        {qr ? (
          <img src={qr} width={176} height={176} alt="QR code for your authenticator app" />
        ) : (
          <span className="text-xs text-text-muted">QR code unavailable</span>
        )}
      </div>
      <div className="min-w-0 space-y-2 text-[13px] leading-snug text-text-secondary">
        <p className="m-0">
          Scan the code with an authenticator app (1Password, Google Authenticator, Microsoft
          Authenticator…), or enter this key by hand:
        </p>
        <p className="mono m-0 break-all text-[13px] text-ink">{groupedSecret(offer.secret)}</p>
        <a
          href={offer.otpauthUrl}
          className="inline-block font-medium text-ink underline underline-offset-2"
        >
          Open in an authenticator app on this device
        </a>
      </div>
    </div>
  );
}

/** The ten recovery codes, shown once, with a copy button. */
export function RecoveryCodes({ codes }: { codes: string[] }) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  // No clipboard on a plain-HTTP page: say so rather than do nothing.
  const copy = () => {
    const written = navigator.clipboard?.writeText(codes.join('\n'));
    if (!written) setCopied('failed');
    else
      written.then(
        () => setCopied('yes'),
        () => setCopied('failed'),
      );
  };
  return (
    <div className="space-y-3">
      <ol
        // One column on a phone: a code broken over two lines is copied down wrong.
        className="mono m-0 grid list-none grid-cols-1 justify-items-center gap-x-6 gap-y-1.5 rounded-card bg-canvas p-4 text-[13px] text-ink sm:grid-cols-2"
        style={{ boxShadow: 'inset 0 0 0 1px var(--line)' }}
      >
        {codes.map((c) => (
          <li key={c} className="whitespace-nowrap">
            {c}
          </li>
        ))}
      </ol>
      <button
        type="button"
        onClick={copy}
        className="inline-flex h-8 items-center gap-1.5 rounded-control border border-line-control bg-raised px-3 text-[13px] font-medium text-ink transition-colors duration-150 hover:border-line-control-strong"
      >
        <Copy size={16} aria-hidden="true" />
        {copied === 'yes' ? 'Copied' : 'Copy codes'}
      </button>
      {copied === 'failed' && (
        <p role="alert" className="m-0 text-[12px] leading-4 text-state-error-text">
          Could not copy. Select the codes and copy them yourself.
        </p>
      )}
    </div>
  );
}

/** A one-time-code input: digits only, the browser's one-time-code autofill allowed. */
export function CodeInput({
  value,
  onChange,
  autoFocus = true,
  ...rest
}: {
  value: string;
  onChange: (v: string) => void;
  autoFocus?: boolean;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'>) {
  return (
    <input
      {...rest}
      autoFocus={autoFocus}
      required
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="\d{6}"
      maxLength={6}
      placeholder="123456"
      value={value}
      onChange={(e) => onChange(cleanCode(e.target.value))}
      className={`${gateInput} mono tracking-[0.3em]`}
    />
  );
}

function errorOf(err: unknown): { expired: boolean; message: string } {
  const e = err as ApiError;
  if (e?.status === 401 && e.code === 'mfa_challenge_expired') {
    return { expired: true, message: 'This sign-in step has expired. Sign in again.' };
  }
  if (e?.status === 429) return { expired: false, message: 'Too many attempts. Wait a moment.' };
  if (e?.status === 401) return { expired: false, message: 'That code is not right.' };
  return { expired: false, message: e?.detail ?? e?.message ?? String(err) };
}

/**
 * The second step of a sign-in: a code from the app (or a recovery code), or, for `enroll`,
 * setting the app up first. Reloads once signed in, after showing new recovery codes.
 */
export function SecondStepForm({
  mfa,
  onRestart,
}: {
  mfa: MfaChallenge;
  onRestart: (notice: string | null) => void;
}) {
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [offer, setOffer] = useState<MfaEnrollment | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The code itself was wrong, not the request (a rate limit, a lost connection).
  const [wrong, setWrong] = useState(false);
  const [busy, setBusy] = useState(false);
  const errorId = useId();

  // The parents pass `onRestart` inline; a ref keeps a re-render from asking for the secret again.
  const restartRef = useRef(onRestart);
  restartRef.current = onRestart;
  useEffect(() => {
    if (mfa.kind !== 'enroll') return;
    loginEnrollSecret(mfa.challenge)
      .then(setOffer)
      .catch((err) => {
        const e = errorOf(err);
        if (e.expired) restartRef.current(e.message);
        else setError(e.message);
      });
  }, [mfa.challenge, mfa.kind]);

  if (codes) {
    return (
      <div className="space-y-6">
        <Head
          focus
          title="Save your recovery codes"
          note="Each code signs you in once if you lose your phone. They are shown only now."
        />
        <RecoveryCodes codes={codes} />
        <PrimaryButton
          busy={false}
          busyLabel=""
          type="button"
          onClick={() => window.location.reload()}
        >
          I have saved them
        </PrimaryButton>
      </div>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const answer = useRecovery ? { recoveryCode: recovery.trim() } : { code };
    if (useRecovery ? !recovery.trim() : code.length !== 6) return;
    setBusy(true);
    setError(null);
    setWrong(false);
    try {
      const res = await loginSecondStep(mfa.challenge, answer);
      if (res.recoveryCodes?.length) {
        setCodes(res.recoveryCodes);
        setBusy(false);
        return;
      }
      window.location.reload();
    } catch (err) {
      const x = errorOf(err);
      if (x.expired) {
        onRestart(x.message);
        return;
      }
      setError(x.message);
      setWrong((err as ApiError)?.status === 401);
      setCode('');
      setBusy(false);
    }
  };

  const enroll = mfa.kind === 'enroll';
  return (
    <form onSubmit={submit} className="space-y-6">
      <BackLink onClick={() => onRestart(null)}>Back to sign in</BackLink>
      <Head
        title={enroll ? 'Set up two-step sign-in' : 'Two-step sign-in'}
        note={
          enroll
            ? 'Your organisation requires a second step when you sign in with a password.'
            : useRecovery
              ? 'Enter one of the recovery codes you saved.'
              : 'Enter the six-digit code from your authenticator app.'
        }
      />
      {enroll && !offer && !error && <GateNotice>Preparing your key…</GateNotice>}
      {enroll && offer && <EnrollmentPanel offer={offer} />}
      {useRecovery ? (
        <GateField
          key="recovery"
          label="Recovery code"
          hint="None left? Ask an administrator to reset your two-step sign-in."
          errorId={wrong ? errorId : undefined}
        >
          {(field) => (
            <input
              {...field}
              autoFocus
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="XXXX-XXXX-XXXX-XXXX"
              value={recovery}
              onChange={(e) => setRecovery(e.target.value)}
              className={`${gateInput} mono`}
            />
          )}
        </GateField>
      ) : (
        <GateField
          key="code"
          label={enroll ? 'Code from the app' : 'Code'}
          errorId={wrong ? errorId : undefined}
        >
          {(field) => <CodeInput {...field} value={code} onChange={setCode} />}
        </GateField>
      )}
      {error && <GateAlert id={errorId}>{error}</GateAlert>}
      <PrimaryButton busy={busy} busyLabel="Checking…" disabled={enroll && !offer}>
        {enroll ? 'Turn on and sign in' : 'Sign in'}
      </PrimaryButton>
      {!enroll && (
        <SecondaryButton
          icon={<ShieldCheck size={16} aria-hidden="true" />}
          onClick={() => {
            setUseRecovery(!useRecovery);
            setError(null);
            setWrong(false);
          }}
        >
          {useRecovery ? 'Use a code from the app' : 'Use a recovery code'}
        </SecondaryButton>
      )}
    </form>
  );
}
