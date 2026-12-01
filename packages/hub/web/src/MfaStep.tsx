// Two-step sign-in (ADR-0052) on the dashboard: the second step after a right password, enrolling
// an authenticator app (at sign-in or from Account), and showing recovery codes once.
//
// The secret and the codes live only in this component's state: never in localStorage, a URL or a
// log. The QR code is drawn in the browser (`qrcode`), never by an outside service.

import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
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
      <div className="grid h-[176px] w-[176px] flex-none place-items-center rounded-lg bg-white">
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
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-3">
      <ol
        className="mono m-0 grid list-none grid-cols-2 gap-x-6 gap-y-1.5 rounded-card bg-canvas p-4 text-[13px] text-ink"
        style={{ boxShadow: 'inset 0 0 0 1px var(--line)' }}
      >
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ol>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard?.writeText(codes.join('\n')).then(() => setCopied(true));
        }}
        className="inline-flex items-center gap-1.5 text-[13px] font-medium text-text-secondary transition-colors duration-150 hover:text-ink"
      >
        <Copy size={14} aria-hidden="true" />
        {copied ? 'Copied' : 'Copy codes'}
      </button>
    </div>
  );
}

/** A one-time-code input: digits only, the browser's one-time-code autofill allowed. */
export function CodeInput({
  value,
  onChange,
  autoFocus = true,
}: {
  value: string;
  onChange: (v: string) => void;
  autoFocus?: boolean;
}) {
  return (
    <input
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
  const [busy, setBusy] = useState(false);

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
      {error && <GateAlert>{error}</GateAlert>}
      {enroll && !offer && !error && <GateNotice>Preparing your key…</GateNotice>}
      {enroll && offer && <EnrollmentPanel offer={offer} />}
      {useRecovery ? (
        <GateField label="Recovery code">
          <input
            autoFocus
            required
            autoComplete="off"
            spellCheck={false}
            placeholder="XXXX-XXXX-XXXX-XXXX"
            value={recovery}
            onChange={(e) => setRecovery(e.target.value)}
            className={`${gateInput} mono`}
          />
        </GateField>
      ) : (
        <GateField label={enroll ? 'Code from the app' : 'Code'}>
          <CodeInput value={code} onChange={setCode} />
        </GateField>
      )}
      <PrimaryButton busy={busy} busyLabel="Checking…" disabled={enroll && !offer}>
        {enroll ? 'Turn on and sign in' : 'Sign in'}
      </PrimaryButton>
      {!enroll && (
        <SecondaryButton
          icon={<ShieldCheck size={16} aria-hidden="true" />}
          onClick={() => {
            setUseRecovery(!useRecovery);
            setError(null);
          }}
        >
          {useRecovery ? 'Use a code from the app' : 'Use a recovery code'}
        </SecondaryButton>
      )}
    </form>
  );
}
