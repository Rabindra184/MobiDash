// Organisation → Sign-in rules (`security:manage`): whether a local password sign-in into this
// organisation needs a second factor (ADR-0052; SSO sign-ins follow the identity provider's MFA),
// and the IP allowlist every credential of the organisation is held to (ADR-0053).

import { useEffect, useState } from 'react';
import { Btn, FieldError, Panel, Status, Switch } from '../primitives';
import { formatAllowlist, parseAllowlistText } from '../allowlistModel';
import {
  fetchSecuritySettings,
  saveSecuritySettings,
  type ApiError,
  type SecuritySettings,
} from '../api';

const errText = (err: unknown): string =>
  (err as ApiError)?.detail ?? (err as ApiError)?.message ?? String(err);

export function SignInRulesPanel() {
  const [settings, setSettings] = useState<SecuritySettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [listText, setListText] = useState('');
  const [listOn, setListOn] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [listSaved, setListSaved] = useState(false);

  const show = (s: SecuritySettings) => {
    setSettings(s);
    setListText(formatAllowlist(s.ipAllowlist));
    setListOn(s.ipAllowlistEnabled);
  };

  useEffect(() => {
    fetchSecuritySettings()
      .then(show)
      .catch((err) => setError(errText(err)));
  }, []);

  const saveList = async () => {
    setBusy(true);
    setListError(null);
    setListSaved(false);
    try {
      show(
        await saveSecuritySettings({
          ipAllowlistEnabled: listOn,
          ipAllowlist: parseAllowlistText(listText),
        }),
      );
      setListSaved(true);
    } catch (err) {
      const e = err as ApiError;
      setListError(
        e.code === 'would_lock_out'
          ? `${errText(err)}. Saving would cut off this browser.`
          : errText(err),
      );
    } finally {
      setBusy(false);
    }
  };
  const listDirty =
    !!settings &&
    (listOn !== settings.ipAllowlistEnabled ||
      listText.trim() !== formatAllowlist(settings.ipAllowlist).trim());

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
      show(await saveSecuritySettings({ mfaRequired: value }));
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
      subtitle="Applies to password sign-in, break-glass accounts included; single sign-on uses the identity provider's own MFA"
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

        <div className="space-y-3 border-t border-line pt-4">
          <div className="flex items-center gap-4">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-ink">Allowed networks</div>
              <div className="text-[13px] text-text-muted">
                Every sign-in, API key, agent and share link of this organisation works only from
                these addresses
              </div>
            </div>
            <Switch
              label="Only allow these networks"
              on={listOn}
              disabled={!settings || busy}
              onChange={(v) => {
                setListOn(v);
                setListSaved(false);
              }}
            />
          </div>
          <textarea
            aria-label="Allowed networks, one per line"
            rows={5}
            spellCheck={false}
            value={listText}
            disabled={!settings || busy}
            placeholder={'203.0.113.0/24 Office\n2001:db8::/32 VPN'}
            onChange={(e) => {
              setListText(e.target.value);
              setListSaved(false);
            }}
            className="mono block w-full rounded-control border border-line bg-raised px-3 py-2 text-[13px] text-ink outline-none focus:border-brand"
          />
          <div className="flex flex-wrap items-center gap-3 text-[13px] text-text-muted">
            <span>
              One address or CIDR per line, then an optional label. Your address as the Hub sees it:{' '}
              <span className="mono text-ink">{settings?.yourAddress || '—'}</span>
            </span>
            <span className="flex-1" />
            <Btn
              type="button"
              variant="primary"
              disabled={!listDirty || busy}
              onClick={() => void saveList()}
            >
              {busy ? 'Saving…' : 'Save networks'}
            </Btn>
          </div>
          {listSaved && (
            <div role="status">
              <Status tone="ok">Saved</Status>
            </div>
          )}
          {listError && <FieldError>{listError}</FieldError>}
        </div>
      </div>
    </Panel>
  );
}
