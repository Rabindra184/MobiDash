// Account → Two-step sign-in (ADR-0052): turn an authenticator app on, new recovery codes, off.
// Shown only to a person in their own browser session: the Hub refuses keys here.

import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Btn, Field, FieldError, Panel, Status, controlStyle } from '../primitives';
import {
  beginMfaEnrollment,
  confirmMfaEnrollment,
  disableMfa,
  fetchOwnMfa,
  regenerateRecoveryCodes,
  type MfaEnrollment,
  type MfaStatus,
} from '../api';
import { CodeInput, EnrollmentPanel, RecoveryCodes } from '../MfaStep';
import type { ApiError } from '../api';

// Kept here rather than imported from Account, which imports this panel.
const errText = (err: unknown): string =>
  (err as ApiError)?.detail ?? (err as ApiError)?.message ?? String(err);
const fmtDate = (v: string | null): string =>
  v ? new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';

type Mode = 'idle' | 'password' | 'enrolling' | 'codes' | 'regenerate' | 'disable';

export function TwoStepPanel() {
  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [mode, setMode] = useState<Mode>('idle');
  const [offer, setOffer] = useState<MfaEnrollment | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    fetchOwnMfa()
      .then(setStatus)
      .catch((err) => setError(errText(err)));
  }, []);
  useEffect(load, [load]);

  const reset = () => {
    setMode('idle');
    setOffer(null);
    setCode('');
    setPassword('');
    setError(null);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errText(err));
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  // The password first: a session cookie alone must not install someone else's authenticator.
  const start = (e: FormEvent) => {
    e.preventDefault();
    if (!password) return;
    void run(async () => {
      setOffer(await beginMfaEnrollment(password));
      setPassword('');
      setMode('enrolling');
    });
  };

  const confirm = (e: FormEvent) => {
    e.preventDefault();
    if (code.length !== 6) return;
    void run(async () => {
      const res = await confirmMfaEnrollment(code);
      setCodes(res.recoveryCodes);
      setOffer(null);
      setCode('');
      setMode('codes');
      load();
    });
  };

  const regenerate = (e: FormEvent) => {
    e.preventDefault();
    if (code.length !== 6) return;
    void run(async () => {
      setCodes((await regenerateRecoveryCodes(code)).recoveryCodes);
      setCode('');
      setMode('codes');
      load();
    });
  };

  const turnOff = (e: FormEvent) => {
    e.preventDefault();
    if (!password || code.length !== 6) return;
    void run(async () => {
      await disableMfa(password, { code });
      reset();
      load();
    });
  };

  const required = !!status && (status.required || status.requiredElsewhere);
  const subtitle = !status
    ? 'Loading…'
    : status.enabled
      ? `On since ${fmtDate(status.enabledAt)} · ${status.recoveryCodesLeft} recovery codes left`
      : 'A code from an authenticator app after your password';

  return (
    <Panel title="Two-step sign-in" subtitle={subtitle} style={{ flex: 'none' }}>
      <div className="space-y-4">
        {status && !status.available && !status.enabled && (
          <Status tone="off">
            This Hub cannot store a second factor yet (its administrator sets XENON_SECRETS_KEY).
          </Status>
        )}
        {status?.enabled && mode === 'idle' && (
          <div className="flex flex-wrap items-center gap-3">
            <Status tone="ok">On</Status>
            {required && (
              <span className="text-[13px] text-text-muted">
                Required by{' '}
                {status.required ? 'this organisation' : 'another organisation of yours'}
              </span>
            )}
            <span className="flex-1" />
            <Btn type="button" variant="outline" onClick={() => setMode('regenerate')}>
              New recovery codes
            </Btn>
            {!required && (
              <Btn type="button" variant="danger" onClick={() => setMode('disable')}>
                Turn off
              </Btn>
            )}
          </div>
        )}
        {status && !status.enabled && status.available && mode === 'idle' && (
          <div className="flex flex-wrap items-center gap-3">
            <Status tone="off">Off</Status>
            {required && (
              <span className="text-[13px] text-text-muted">
                Required: you will be asked to set it up at your next sign-in
              </span>
            )}
            <span className="flex-1" />
            <Btn type="button" variant="primary" onClick={() => setMode('password')}>
              Set up
            </Btn>
          </div>
        )}

        {mode === 'password' && (
          <form onSubmit={start} className="flex flex-wrap items-end gap-3">
            <Field label="Your password">
              <input
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                style={{ ...controlStyle, width: 220 }}
              />
            </Field>
            <Btn variant="primary" size="lg" disabled={busy || !password}>
              {busy ? 'Preparing…' : 'Continue'}
            </Btn>
            <Btn type="button" variant="outline" size="lg" onClick={reset}>
              Cancel
            </Btn>
          </form>
        )}

        {mode === 'enrolling' && offer && (
          <form onSubmit={confirm} className="space-y-4">
            <EnrollmentPanel offer={offer} />
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Code from the app">
                <div style={{ width: 180 }}>
                  <CodeInput value={code} onChange={setCode} />
                </div>
              </Field>
              <Btn variant="primary" size="lg" disabled={busy || code.length !== 6}>
                {busy ? 'Checking…' : 'Turn on'}
              </Btn>
              <Btn type="button" variant="outline" size="lg" onClick={reset}>
                Cancel
              </Btn>
            </div>
          </form>
        )}

        {mode === 'codes' && codes && (
          <div className="space-y-3">
            <p className="m-0 text-[13px] text-text-secondary">
              Save these recovery codes somewhere safe. Each signs you in once if you lose your
              phone. They are shown only now.
            </p>
            <RecoveryCodes codes={codes} />
            <Btn
              type="button"
              variant="primary"
              onClick={() => {
                setCodes(null);
                reset();
              }}
            >
              I have saved them
            </Btn>
          </div>
        )}

        {mode === 'regenerate' && (
          <form onSubmit={regenerate} className="flex flex-wrap items-end gap-3">
            <Field label="Code from the app">
              <div style={{ width: 180 }}>
                <CodeInput value={code} onChange={setCode} />
              </div>
            </Field>
            <Btn variant="primary" size="lg" disabled={busy || code.length !== 6}>
              {busy ? 'Checking…' : 'Make new codes'}
            </Btn>
            <Btn type="button" variant="outline" size="lg" onClick={reset}>
              Cancel
            </Btn>
          </form>
        )}

        {mode === 'disable' && (
          <form onSubmit={turnOff} className="flex flex-wrap items-end gap-3">
            <Field label="Password">
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                style={{ ...controlStyle, width: 220 }}
              />
            </Field>
            <Field label="Code from the app">
              <div style={{ width: 180 }}>
                <CodeInput value={code} onChange={setCode} autoFocus={false} />
              </div>
            </Field>
            <Btn variant="danger" size="lg" disabled={busy || !password || code.length !== 6}>
              {busy ? 'Checking…' : 'Turn off'}
            </Btn>
            <Btn type="button" variant="outline" size="lg" onClick={reset}>
              Cancel
            </Btn>
          </form>
        )}

        {error && <FieldError>{error}</FieldError>}
      </div>
    </Panel>
  );
}
