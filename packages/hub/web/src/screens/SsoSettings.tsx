// Single sign-on with Microsoft Entra or another OpenID Connect provider (ADR-0054) for this organisation (`sso:manage`). The client secret is
// typed here once, goes to the Hub only when it changes, and is never shown again: the form keeps
// the last four characters the Hub reports. SSO can be turned on only after a test sign-in with
// the saved settings has worked, and the Hub refuses to turn local passwords off while no active
// admin is break-glass; this screen says both before the Hub has to.

import { useCallback, useEffect, useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import { Btn, ErrorBanner, Field, FieldError, Skeleton, Switch, controlStyle } from '../primitives';
import { disableSso, enableSso, fetchSsoConfig, saveSsoConfig, testSso } from '../adminApi';
import { fetchMembers } from '../api';
import { useMe } from '../LoginGate';
import { Page, errText, sectionStyle } from './Account';
import { relTime } from '../format';
import {
  KEY_DAYS,
  SESSION_MINUTES,
  buildSavePayload,
  emptySsoForm,
  formOfConfig,
  hasBreakGlassAdmin,
  isSafeSsoRedirect,
  rememberSsoProvider,
  secretHint,
  ssoErrorText,
  validateSsoForm,
  type SsoConfigView,
  type SsoForm,
} from '../ssoModel';
import { tabStore } from '../consentReturn';

const body: CSSProperties = { fontSize: 14, lineHeight: '20px', color: 'var(--text-secondary)' };

/** The Hub names a failure by code in `message`; say it in words. */
const failText = (err: unknown): string => ssoErrorText(errText(err));

export function SsoSettingsScreen() {
  const { can } = useMe();
  const allowed = can('sso:manage');
  const [view, setView] = useState<SsoConfigView | null | undefined>(undefined);
  const [form, setForm] = useState<SsoForm | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | 'toggle' | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [copied, setCopied] = useState(false);
  // From the Hub (XENON_PUBLIC_URL), never from the address this page happens to be open on.
  const [uri, setUri] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    Promise.all([
      fetchSsoConfig(),
      // Without members:manage the list is refused; then break-glass cannot be judged here.
      fetchMembers().catch(() => null),
    ])
      .then(([{ config: cfg, redirectUri }, members]) => {
        const glass = members ? hasBreakGlassAdmin(members) : true;
        setUri(redirectUri);
        setView(cfg);
        setForm(cfg ? formOfConfig(cfg, glass) : { ...emptySsoForm(), hasBreakGlassAdmin: glass });
      })
      .catch((e) => setError(e));
  }, []);
  useEffect(() => {
    if (allowed) load();
  }, [allowed, load]);

  if (!allowed) {
    return (
      <Page title="Single sign-on">
        <p style={body}>Only organisation admins can manage single sign-on.</p>
      </Page>
    );
  }
  if (error) {
    return (
      <Page title="Single sign-on">
        <ErrorBanner error={error} onRetry={load} />
      </Page>
    );
  }
  if (view === undefined || !form) {
    return (
      <Page title="Single sign-on">
        <Skeleton height={240} />
      </Page>
    );
  }

  const base = view ? formOfConfig(view, form.hasBreakGlassAdmin) : null;
  const dirty =
    !base ||
    form.clientSecret !== '' ||
    (
      [
        'provider',
        'tenantId',
        'issuer',
        'rolesClaim',
        'displayName',
        'clientId',
        'roleAdmin',
        'roleEngineer',
        'roleViewer',
        'localPasswords',
      ] as const
    ).some((k) => form[k] !== base[k]) ||
    form.sessionMaxMinutes !== base.sessionMaxMinutes ||
    form.apiKeyMaxDays !== base.apiKeyMaxDays;
  const set = (patch: Partial<SsoForm>) => {
    setForm({ ...form, ...patch });
    setProblems([]);
    setFailure(null);
    setNotice(null);
  };

  const tested = view?.testedAt ? Date.parse(view.testedAt) : null;
  const enabled = !!view?.enabled;
  const providerName =
    form.provider === 'oidc' ? form.displayName.trim() || 'single sign-on' : 'Microsoft';
  // A stored secret belongs to the provider and tenant (or issuer) it was saved for: changing
  // either needs a new one, which the Hub insists on.
  const identityChanged =
    !!base &&
    (form.provider !== base.provider ||
      (form.provider === 'entra'
        ? form.tenantId.trim().toLowerCase() !== base.tenantId.toLowerCase()
        : form.issuer.trim() !== base.issuer));
  const showSecretField = !form.hasSecret || replacing || identityChanged;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const found = validateSsoForm(identityChanged ? { ...form, hasSecret: false } : form);
    setProblems(found);
    if (found.length) return;
    setBusy('save');
    setFailure(null);
    setNotice(null);
    try {
      const next = await saveSsoConfig(buildSavePayload(form));
      setView(next);
      setForm(formOfConfig(next, form.hasBreakGlassAdmin));
      setReplacing(false);
      setNotice(
        next.testedAt
          ? 'Saved.'
          : 'Saved. Run a test sign-in with these settings before you turn single sign-on on.',
      );
    } catch (err) {
      setFailure(failText(err));
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy('test');
    setFailure(null);
    try {
      const { redirectUrl } = await testSso();
      if (!isSafeSsoRedirect(redirectUrl)) {
        setFailure('The Hub sent an unexpected sign-in address, so Xenon did not open it.');
        setBusy(null);
        return;
      }
      // The provider's page replaces this one; the Hub brings the browser back to #/sso-test.
      rememberSsoProvider(tabStore(), providerName);
      window.location.assign(redirectUrl);
    } catch (err) {
      setFailure(failText(err));
      setBusy(null);
    }
  };

  const toggle = async () => {
    setBusy('toggle');
    setFailure(null);
    setNotice(null);
    try {
      const next = await (enabled ? disableSso() : enableSso());
      setView(next);
      setForm(formOfConfig(next, form.hasBreakGlassAdmin));
      setNotice(
        next.enabled
          ? `Single sign-on is on. People can now sign in with ${providerName}.`
          : 'Single sign-on is off.',
      );
    } catch (err) {
      setFailure(failText(err));
    } finally {
      setBusy(null);
    }
  };

  const copy = async () => {
    if (!uri) return;
    try {
      await navigator.clipboard.writeText(uri);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* the address is on screen to select */
    }
  };

  const num = (
    v: string,
    k: 'sessionMaxMinutes' | 'apiKeyMaxDays',
    label: string,
    help: string,
  ) => (
    <Field label={label} help={help}>
      <input
        inputMode="numeric"
        value={v}
        onChange={(e) => set({ [k]: e.target.value } as Partial<SsoForm>)}
        style={{ ...controlStyle, width: 160 }}
      />
    </Field>
  );

  return (
    <Page
      title="Single sign-on"
      subtitle="Let people sign in to this organisation with their work account at Microsoft Entra or another OpenID Connect provider. Applies to this whole organisation."
    >
      <form onSubmit={save} style={{ display: 'contents' }}>
        <section
          aria-label="Status"
          className="overflow-hidden rounded-card border border-line bg-raised"
          style={sectionStyle}
        >
          <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <h2 className="m-0 text-[17px] font-semibold leading-6 text-ink">
                  {form.provider === 'oidc'
                    ? form.displayName.trim() || 'OpenID Connect'
                    : 'Microsoft Entra'}
                </h2>
                <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink">
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full"
                    style={{ background: enabled ? 'var(--state-ok)' : 'var(--state-off)' }}
                  />
                  {enabled ? 'On' : 'Off'}
                </span>
              </div>
              <p className="m-0 mt-1 text-[13px] text-text-secondary">
                {!view
                  ? 'Not set up yet. Fill in the details below and save.'
                  : tested
                    ? `Last successful test sign-in ${relTime(tested)}.`
                    : 'Not tested yet. A successful test sign-in is needed before it can be turned on.'}
              </p>
            </div>
            {view && (
              <div className="flex flex-wrap gap-2">
                <Btn
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void test()}
                  disabled={busy !== null || dirty}
                  title={
                    dirty ? 'Save your changes first: the test uses the saved settings' : undefined
                  }
                >
                  {busy === 'test' ? `Opening ${providerName}…` : 'Test sign-in'}
                </Btn>
                <Btn
                  type="button"
                  variant={enabled ? 'danger' : 'primary'}
                  size="sm"
                  onClick={() => void toggle()}
                  disabled={busy !== null || (!enabled && (!tested || dirty))}
                  title={
                    !enabled && !tested
                      ? 'Run a successful test sign-in first'
                      : !enabled && dirty
                        ? 'Save your changes first'
                        : undefined
                  }
                >
                  {busy === 'toggle' ? 'Working…' : enabled ? 'Turn off' : 'Turn on'}
                </Btn>
              </div>
            )}
          </div>
        </section>

        <section
          aria-label="Configuration"
          className="overflow-hidden rounded-card border border-line bg-raised"
          style={sectionStyle}
        >
          <Block
            title={form.provider === 'oidc' ? 'OpenID Connect application' : 'Entra application'}
            description={
              form.provider === 'oidc'
                ? 'Register Xenon as a web application (authorization code with PKCE) at your provider, such as Okta, Ping, Auth0 or Keycloak, then copy these values from it.'
                : 'Register Xenon in Microsoft Entra (App registrations), then copy these values from it.'
            }
          >
            <div style={{ display: 'grid', gap: 20 }}>
              <Field
                label="Identity provider"
                help="Changing it clears the test and turns single sign-on off until a new test passes."
              >
                <select
                  value={form.provider}
                  onChange={(e) => set({ provider: e.target.value as SsoForm['provider'] })}
                  style={{ ...controlStyle, width: '100%' }}
                >
                  <option value="entra">Microsoft Entra ID</option>
                  <option value="oidc">Other OpenID Connect provider</option>
                </select>
              </Field>
              <div>
                <div className="text-[14px] font-medium text-ink">Redirect URI to register</div>
                <p className="m-0 mt-1 text-xs text-text-muted">
                  Add this as a Web redirect URI of the app registration. It must be exactly this.
                </p>
                {uri ? (
                  <div className="mt-2 flex gap-2">
                    <code
                      id="sso-redirect-uri"
                      className="mono block min-w-0 flex-1 break-all rounded-control bg-canvas px-3 py-2 text-[13px] text-ink"
                    >
                      {uri}
                    </code>
                    <Btn type="button" variant="outline" size="sm" onClick={() => void copy()}>
                      {copied ? 'Copied' : 'Copy'}
                    </Btn>
                  </div>
                ) : (
                  <p id="sso-redirect-uri" className="m-0 mt-2 text-xs text-text-secondary">
                    Not known yet: it is built from the Hub's public address, and XENON_PUBLIC_URL
                    is not set. Set it to the https address people use, then restart the Hub.
                  </p>
                )}
              </div>
              {form.provider === 'entra' ? (
                <Field label="Tenant ID" help="The directory (tenant) ID: a GUID.">
                  <input
                    value={form.tenantId}
                    onChange={(e) => set({ tenantId: e.target.value })}
                    autoComplete="off"
                    spellCheck={false}
                    className="mono"
                    style={{ ...controlStyle, width: '100%' }}
                  />
                </Field>
              ) : (
                <>
                  <Field
                    label="Issuer"
                    help="Exactly as the provider's discovery document names it, trailing slash included (for example https://acme.okta.com)."
                  >
                    <input
                      value={form.issuer}
                      onChange={(e) => set({ issuer: e.target.value })}
                      autoComplete="off"
                      spellCheck={false}
                      className="mono"
                      style={{ ...controlStyle, width: '100%' }}
                    />
                  </Field>
                  <Field
                    label="Roles claim"
                    help="The ID token claim whose values the role names below are matched against (roles, or groups for Okta). Values not listed grant nothing."
                  >
                    <input
                      value={form.rolesClaim}
                      onChange={(e) => set({ rolesClaim: e.target.value })}
                      autoComplete="off"
                      spellCheck={false}
                      className="mono"
                      style={{ ...controlStyle, width: '100%' }}
                    />
                  </Field>
                  <Field
                    label="Button name"
                    help="Shown as “Sign in with …” on the sign-in page; “single sign-on” when empty."
                  >
                    <input
                      value={form.displayName}
                      onChange={(e) => set({ displayName: e.target.value })}
                      maxLength={60}
                      style={{ ...controlStyle, width: '100%' }}
                    />
                  </Field>
                </>
              )}
              <Field label="Client ID" help="The application (client) ID.">
                <input
                  value={form.clientId}
                  onChange={(e) => set({ clientId: e.target.value })}
                  autoComplete="off"
                  spellCheck={false}
                  className="mono"
                  style={{ ...controlStyle, width: '100%' }}
                />
              </Field>
              {showSecretField ? (
                <>
                  <Field
                    label="Client secret"
                    help={
                      form.hasSecret
                        ? `Saving replaces the stored secret ${secretHint(view?.clientSecretHint ?? null)}.`
                        : 'The secret value from Certificates & secrets. It is encrypted before it is stored and cannot be read back.'
                    }
                  >
                    <input
                      type="password"
                      value={form.clientSecret}
                      onChange={(e) => set({ clientSecret: e.target.value })}
                      autoComplete="new-password"
                      spellCheck={false}
                      style={{ ...controlStyle, width: '100%' }}
                    />
                  </Field>
                  {replacing && (
                    <div className="mt-2">
                      <Btn
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setReplacing(false);
                          set({ clientSecret: '' });
                        }}
                      >
                        Cancel replacing the secret
                      </Btn>
                    </div>
                  )}
                </>
              ) : (
                <div>
                  <div className="text-[14px] font-medium text-ink">Client secret</div>
                  <div
                    className="mt-1.5 flex flex-wrap items-center gap-3 rounded-control px-3.5 py-3"
                    style={{ boxShadow: 'inset 0 0 0 1px var(--line-control)' }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="mono text-[13px] text-ink">
                        {secretHint(view?.clientSecretHint ?? null)}
                      </div>
                      <div className="text-xs text-text-muted">Stored encrypted</div>
                    </div>
                    <Btn
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setReplacing(true)}
                    >
                      Replace secret
                    </Btn>
                  </div>
                </div>
              )}
            </div>
          </Block>

          <Block
            title="Roles"
            description="The app role values you created in Entra and assigned to people. The highest one a person holds decides their role in Xenon; a person with none is refused."
          >
            <div className="grid gap-5 sm:grid-cols-3">
              <Field label="Admin">
                <input
                  value={form.roleAdmin}
                  onChange={(e) => set({ roleAdmin: e.target.value })}
                  spellCheck={false}
                  className="mono"
                  style={{ ...controlStyle, width: '100%' }}
                />
              </Field>
              <Field label="Engineer">
                <input
                  value={form.roleEngineer}
                  onChange={(e) => set({ roleEngineer: e.target.value })}
                  spellCheck={false}
                  className="mono"
                  style={{ ...controlStyle, width: '100%' }}
                />
              </Field>
              <Field label="Viewer">
                <input
                  value={form.roleViewer}
                  onChange={(e) => set({ roleViewer: e.target.value })}
                  spellCheck={false}
                  className="mono"
                  style={{ ...controlStyle, width: '100%' }}
                />
              </Field>
            </div>
          </Block>

          <Block
            title="Passwords"
            description={`Whether people can still sign in with an email and password beside ${providerName}.`}
          >
            <div
              className="flex items-start gap-4 rounded-control px-4 py-3.5"
              style={{ boxShadow: 'inset 0 0 0 1px var(--line-control)' }}
            >
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-ink">Allow local passwords for people</div>
                <p className="m-0 mt-0.5 text-[13px] leading-relaxed text-text-muted">
                  When off, only {providerName} works, except for members marked break-glass on the
                  Organisation page. At least one active admin must be break-glass first.
                </p>
              </div>
              <Switch
                on={form.localPasswords}
                label="Allow local passwords for people"
                onChange={(v) => set({ localPasswords: v })}
              />
            </div>
          </Block>

          <Block
            title="Limits"
            description="How long a single sign-on session and the API keys of its users may last."
          >
            <div className="flex flex-wrap gap-x-8 gap-y-5">
              {num(
                form.sessionMaxMinutes,
                'sessionMaxMinutes',
                'Session maximum (minutes)',
                `${SESSION_MINUTES.min} to ${SESSION_MINUTES.max}.`,
              )}
              {num(
                form.apiKeyMaxDays,
                'apiKeyMaxDays',
                'API key maximum (days)',
                `${KEY_DAYS.min} to ${KEY_DAYS.max}.`,
              )}
            </div>
          </Block>
        </section>

        {problems.length > 0 && (
          <ul className="m-0 list-none space-y-1 p-0">
            {problems.map((p) => (
              <li key={p}>
                <FieldError>{p}</FieldError>
              </li>
            ))}
          </ul>
        )}
        {failure && <FieldError>{failure}</FieldError>}
        {notice && !dirty && (
          <div role="status" aria-live="polite" className="text-[13px] text-text-secondary">
            {notice}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <Btn type="submit" variant="primary" size="lg" disabled={busy !== null || !dirty}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </Btn>
          {view && dirty && (
            <Btn
              type="button"
              variant="secondary"
              size="lg"
              onClick={() => {
                setForm(formOfConfig(view, form.hasBreakGlassAdmin));
                setReplacing(false);
                setProblems([]);
                setFailure(null);
              }}
            >
              Discard
            </Btn>
          )}
        </div>
      </form>
    </Page>
  );
}

function Block({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-x-12 gap-y-4 border-t border-line px-5 py-6 first:border-t-0 lg:grid-cols-[240px_minmax(0,1fr)]">
      <div className="min-w-0">
        <h3 className="m-0 text-sm font-semibold text-ink">{title}</h3>
        <p className="m-0 mt-1 text-[13px] leading-relaxed text-text-muted">{description}</p>
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
