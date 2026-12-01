// Organisation → Sign-in rules (`security:manage`, ADR-0052): whether a local password sign-in
// into this organisation needs a second factor. SSO sign-ins follow the identity provider's MFA.

import { useEffect, useState } from 'react';
import { FieldError, Panel, Status, Switch } from '../primitives';
import {
  fetchSecuritySettings,
  saveSecuritySettings,
  type ApiError,
  type SecuritySettings,
} from '../api';

const errText = (err: unknown): string => (err as ApiError)?.message ?? String(err);

export function SignInRulesPanel() {
  const [settings, setSettings] = useState<SecuritySettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetchSecuritySettings()
      .then(setSettings)
      .catch((err) => setError(errText(err)));
  }, []);

  const setRequired = async (value: boolean) => {
    if (
      value &&
      !window.confirm(
        'Require two-step sign-in? People signed in with a password and no second factor are signed out now, and set one up at their next sign-in.',
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setSettings(await saveSecuritySettings({ mfaRequired: value }));
    } catch (err) {
      const e = err as ApiError;
      setError(
        e.code === 'enroll_first'
          ? 'Turn on two-step sign-in for your own account first (Account → Two-step sign-in).'
          : errText(err),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Sign-in rules"
      subtitle="Applies to password sign-in, break-glass accounts included; Microsoft sign-in uses Entra's own MFA"
      style={{ flex: 'none' }}
    >
      <div className="space-y-3">
        <div className="flex items-center gap-4">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-ink">Require two-step sign-in</div>
            <div className="text-[13px] text-text-muted">
              A code from an authenticator app after the password
            </div>
          </div>
          <Switch
            label="Require two-step sign-in"
            on={settings?.mfaRequired === true}
            disabled={!settings || busy || (!settings.mfaAvailable && !settings.mfaRequired)}
            onChange={(v) => void setRequired(v)}
          />
        </div>
        {settings && !settings.mfaAvailable && (
          <Status tone="off">
            Needs XENON_SECRETS_KEY on the Hub, which stores each person's authenticator key.
          </Status>
        )}
        {error && <FieldError>{error}</FieldError>}
      </div>
    </Panel>
  );
}
