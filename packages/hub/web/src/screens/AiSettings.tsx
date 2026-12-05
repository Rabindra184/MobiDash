// The organisation's AI provider (docs/adr/0043): which model writes the likely cause of a failed
// session and reads screenshots for the vision commands, and the key it uses. The key is typed
// here once, goes to the Hub, and is never shown again; this screen keeps it only in the field.

import { useCallback, useEffect, useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import { ChevronDown, KeyRound, ShieldCheck } from 'lucide-react';
import { Btn, ErrorBanner, Field, FieldError, Skeleton, controlStyle } from '../primitives';
import {
  fetchAiSettings,
  resetAiSettings,
  saveAiSettings,
  testAiSettings,
  type AiProviderInfo,
  type AiSettingsView,
  type AiTestResult,
} from '../adminApi';
import { useMe } from '../LoginGate';
import { Page, errText, sectionStyle } from './Account';
import { relTime } from '../format';

const body: CSSProperties = { fontSize: 14, lineHeight: '20px', color: 'var(--text-secondary)' };

type Notice = { tone: 'ok' | 'error'; text: string } | null;

interface Form {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  diagnosis: boolean;
  sendScreenshots: boolean;
  sendPageSource: boolean;
}

const formOf = (v: AiSettingsView): Form => ({
  provider: v.provider ?? 'anthropic',
  model: v.model ?? '',
  baseUrl: v.baseUrl ?? '',
  apiKey: '',
  diagnosis: v.diagnosis,
  sendScreenshots: v.sendScreenshots,
  sendPageSource: v.sendPageSource,
});

export function AiSettingsScreen() {
  const { can } = useMe();
  const allowed = can('ai:manage');
  const [view, setView] = useState<AiSettingsView | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | 'reset' | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [fieldError, setFieldError] = useState<{ field?: string; text: string } | null>(null);
  const [tested, setTested] = useState<AiTestResult | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  const load = useCallback(() => {
    setError(null);
    fetchAiSettings()
      .then((v) => {
        setView(v);
        setForm(formOf(v));
      })
      .catch((e) => setError(e));
  }, []);
  useEffect(() => {
    if (allowed) load();
  }, [allowed, load]);

  if (!allowed) {
    return (
      <Page title="AI settings">
        <p style={body}>Only organisation admins can choose the AI provider.</p>
      </Page>
    );
  }
  if (error)
    return (
      <Page title="AI settings">
        <ErrorBanner error={error} onRetry={load} />
      </Page>
    );
  if (!view || !form) {
    return (
      <Page title="AI settings">
        <Skeleton height={240} />
      </Page>
    );
  }

  const info: AiProviderInfo | undefined = view.providers.find((p) => p.id === form.provider);
  const set = (patch: Partial<Form>) => {
    setForm({ ...form, ...patch });
    setNotice(null);
    setFieldError(null);
    setTested(null);
  };
  // The Hub drops a stored key when the provider or the address changes; say so before it happens.
  const dropsKey =
    view.key.from === 'organisation' &&
    !form.apiKey &&
    (form.provider !== view.provider || form.baseUrl.trim() !== (view.baseUrl ?? ''));

  const payload = (withKey: boolean) => ({
    provider: form.provider,
    model: form.model.trim(),
    ...(info?.baseUrl.allowed ? { baseUrl: form.baseUrl.trim() } : {}),
    ...(withKey && form.apiKey ? { apiKey: form.apiKey.trim() } : {}),
  });

  const fail = (e: unknown) => {
    setFieldError({ field: (e as { field?: string }).field, text: errText(e) });
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('save');
    setNotice(null);
    setFieldError(null);
    try {
      const next = await saveAiSettings({
        ...payload(true),
        diagnosis: form.diagnosis,
        sendScreenshots: form.sendScreenshots,
        sendPageSource: form.sendPageSource,
      });
      setView(next);
      setForm(formOf(next));
      setReplacing(false);
      setNotice({ tone: 'ok', text: 'Saved. The next call uses these settings.' });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy('test');
    setTested(null);
    setFieldError(null);
    try {
      setTested(await testAiSettings(payload(true)));
    } catch (err) {
      fail(err);
    } finally {
      setBusy(null);
    }
  };

  const reset = async () => {
    setBusy('reset');
    try {
      const next = await resetAiSettings();
      setView(next);
      setForm(formOf(next));
      setConfirmReset(false);
      setNotice({ tone: 'ok', text: 'Removed. The Hub’s own setting applies again.' });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(null);
    }
  };

  const base = formOf(view);
  const providerChanged = form.provider !== base.provider;
  const dirtyParts = [
    providerChanged && 'Provider',
    (form.model !== base.model || form.baseUrl !== base.baseUrl) && 'Model',
    form.apiKey !== '' && 'API key',
    (form.diagnosis !== base.diagnosis ||
      form.sendScreenshots !== base.sendScreenshots ||
      form.sendPageSource !== base.sendPageSource) &&
      'Data sharing',
  ].filter(Boolean) as string[];
  const dirty = dirtyParts.length > 0;
  const live = view.effective
    ? view.providers.find((p) => p.id === view.effective!.provider)
    : null;
  const keyStored = view.key.set;
  const keyKept = keyStored && !dropsKey;

  const keyHelp = view.key.set
    ? view.key.from === 'organisation'
      ? `Saving replaces the key ending ····${view.key.hint ?? '····'}.`
      : 'The Hub has a key in its environment. Type one here to use your own instead.'
    : info?.keyRequired
      ? 'Required to turn the AI features on. It is encrypted before it is stored and cannot be read back.'
      : 'Optional. Only needed when a proxy in front of the provider asks for one.';

  return (
    <Page
      title="AI settings"
      subtitle="Choose the model that explains failed sessions and reads screenshots for visual checks. Applies to this whole organisation."
    >
      <form onSubmit={save} style={{ display: 'contents' }}>
        <section
          aria-label="In effect now"
          className="overflow-hidden rounded-card border border-line bg-raised"
          style={sectionStyle}
        >
          <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center">
            <div className="flex min-w-0 flex-1 items-center gap-4">
              <span
                aria-hidden="true"
                className="grid h-12 w-12 flex-none place-items-center rounded-card text-[15px] font-semibold"
                style={
                  live
                    ? { background: 'var(--text-primary)', color: 'var(--on-primary)' }
                    : {
                        boxShadow: 'inset 0 0 0 1px var(--line-strong)',
                        color: 'var(--text-faint)',
                      }
                }
              >
                {live ? live.name[0] : '—'}
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <h2 className="m-0 text-[17px] font-semibold leading-6 text-ink">
                    {live ? live.name : 'AI features are off'}
                  </h2>
                  <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink">
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 rounded-full"
                      style={{
                        background: !live
                          ? 'var(--state-off)'
                          : busy === 'test'
                            ? 'var(--state-warn)'
                            : tested
                              ? tested.ok
                                ? 'var(--state-ok)'
                                : 'var(--state-error)'
                              : 'var(--state-off)',
                      }}
                    />
                    {!live
                      ? 'Off'
                      : busy === 'test'
                        ? 'Testing'
                        : tested
                          ? tested.ok
                            ? 'Connected'
                            : 'Connection failed'
                          : 'Not tested'}
                  </span>
                </div>
                <p className="m-0 mt-1 text-[13px] text-text-secondary">
                  {live && view.effective ? (
                    <span className="mono text-[13px]">{view.effective.model}</span>
                  ) : (
                    (view.off ??
                    'Choose a provider and add its key below to turn on failure explanations and visual checks.')
                  )}
                </p>
              </div>
            </div>
            <Btn
              variant="outline"
              size="sm"
              onClick={test}
              disabled={busy !== null}
              title="Tests what is in the form below, saved or not"
            >
              {busy === 'test' ? 'Testing…' : 'Test connection'}
            </Btn>
          </div>
          {tested && !tested.ok && (
            <div
              role="alert"
              className="border-t border-line px-5 py-3 text-[13px] text-ink"
              style={{
                background: 'color-mix(in srgb, var(--state-error) 8%, var(--surface-raised))',
              }}
            >
              {tested.message}
            </div>
          )}
          <dl className="m-0 grid grid-cols-2 gap-px border-t border-line bg-line sm:grid-cols-4">
            {[
              [
                'Last test',
                tested
                  ? tested.ok
                    ? `Answered in ${tested.latencyMs} ms`
                    : 'Failed'
                  : 'Not since opening',
              ],
              [
                'API key',
                keyStored
                  ? view.key.from === 'organisation'
                    ? `Stored, ending ····${view.key.hint ?? ''}`
                    : 'From the Hub’s environment'
                  : info?.keyRequired
                    ? 'Missing'
                    : 'Not needed',
              ],
              [
                'Applies from',
                view.source === 'organisation'
                  ? 'This organisation'
                  : view.source === 'environment'
                    ? 'The Hub’s environment'
                    : '—',
              ],
              ['Last changed', view.updatedAt ? relTime(Date.parse(view.updatedAt)) : '—'],
            ].map(([k, v]) => (
              <div key={k} className="min-w-0 bg-raised px-5 py-3">
                <dt className="text-xs text-text-muted">{k}</dt>
                <dd className="m-0 mt-1 truncate text-[13px] font-medium text-ink">{v}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section
          aria-label="Configuration"
          className="overflow-hidden rounded-card border border-line bg-raised"
          style={sectionStyle}
        >
          <Block
            title="Provider"
            description="The service that runs the model. Requests go only to the provider chosen here."
          >
            <div role="radiogroup" aria-label="Provider" className="grid gap-2.5 sm:grid-cols-2">
              {view.providers.map((p) => {
                const on = form.provider === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => set({ provider: p.id, model: '', baseUrl: '' })}
                    className="flex items-start gap-3 rounded-control p-3.5 text-left transition-colors duration-150 hover:bg-canvas"
                    style={{
                      boxShadow: on
                        ? '0 0 0 1.5px var(--text-primary)'
                        : 'inset 0 0 0 1px var(--line-control)',
                    }}
                  >
                    <span
                      className="grid h-8 w-8 flex-none place-items-center rounded text-xs font-semibold"
                      style={
                        on
                          ? { background: 'var(--text-primary)', color: 'var(--on-primary)' }
                          : { background: 'var(--surface-inset)', color: 'var(--text-secondary)' }
                      }
                    >
                      {p.name[0]}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-ink">{p.name}</span>
                      <span className="mt-0.5 block text-xs leading-snug text-text-muted">
                        {p.note}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
            {providerChanged && view.key.from === 'organisation' && !form.apiKey && (
              <p className="m-0 mt-3 text-[13px] text-ink">
                Saving a different provider removes the stored key. Add the new provider’s key
                below.
              </p>
            )}
          </Block>

          {info && (
            <Block
              title="Model"
              description="Any model name the provider accepts. Leave it empty to use the default."
            >
              <div style={{ display: 'grid', gap: 20 }}>
                <Field
                  label="Model name"
                  error={fieldError?.field === 'model' ? fieldError.text : undefined}
                >
                  <input
                    value={form.model}
                    onChange={(e) => set({ model: e.target.value })}
                    placeholder={info.defaultModel}
                    autoComplete="off"
                    spellCheck={false}
                    className="mono"
                    style={{ ...controlStyle, width: '100%' }}
                  />
                  {info.models.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <span className="mr-0.5 text-xs text-text-muted">Suggested</span>
                      {info.models.map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => set({ model: m === info.defaultModel ? '' : m })}
                          className="mono inline-flex h-6 items-center gap-1 rounded px-2 text-xs transition-colors duration-150 hover:bg-inset"
                          style={{
                            boxShadow: 'inset 0 0 0 1px var(--line-control)',
                            background:
                              (form.model || info.defaultModel) === m
                                ? 'var(--surface-inset)'
                                : undefined,
                          }}
                        >
                          {m}
                          {m === info.defaultModel && (
                            <span className="font-sans text-xs text-text-muted">default</span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </Field>
                {info.baseUrl.allowed && (
                  <Field
                    label="Endpoint"
                    help={
                      <>
                        Leave empty for {info.baseUrl.default}.
                        {info.id === 'openai' &&
                          ' Point it at any server with an OpenAI-style chat API, ending in /v1.'}
                        {!view.allowPrivate &&
                          ' This Hub only calls public addresses; a local or private one needs XENON_AI_ALLOW_PRIVATE=1.'}
                      </>
                    }
                    error={fieldError?.field === 'baseUrl' ? fieldError.text : undefined}
                  >
                    <input
                      value={form.baseUrl}
                      onChange={(e) => set({ baseUrl: e.target.value })}
                      placeholder={info.baseUrl.default}
                      autoComplete="off"
                      spellCheck={false}
                      inputMode="url"
                      className="mono"
                      style={{ ...controlStyle, width: '100%' }}
                    />
                  </Field>
                )}
              </div>
            </Block>
          )}

          {info && (
            <Block
              title="Credentials"
              description="Keys are encrypted before they are stored and can never be read back, only replaced."
            >
              {!info.keyRequired && !keyStored ? (
                <p className="m-0 flex items-center gap-2 rounded-control bg-canvas px-3.5 py-3 text-[13px] text-text-secondary">
                  <KeyRound size={16} aria-hidden="true" />
                  This provider needs no key unless a proxy in front of it asks for one.
                </p>
              ) : keyKept && !replacing && !form.apiKey && view.key.from === 'organisation' ? (
                <div
                  className="flex flex-wrap items-center gap-3 rounded-control px-3.5 py-3"
                  style={{ boxShadow: 'inset 0 0 0 1px var(--line-control)' }}
                >
                  <ShieldCheck
                    size={18}
                    aria-hidden="true"
                    style={{ color: 'var(--state-ok-text)' }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="mono text-[13px] text-ink">
                      ···· ···· {view.key.hint ?? '····'}
                    </div>
                    <div className="text-xs text-text-muted">Stored encrypted</div>
                  </div>
                  <Btn type="button" variant="outline" size="sm" onClick={() => setReplacing(true)}>
                    Replace key
                  </Btn>
                </div>
              ) : (
                <Field
                  label="API key"
                  help={keyHelp}
                  error={fieldError?.field === 'apiKey' ? fieldError.text : undefined}
                >
                  <div className="flex gap-2">
                    <input
                      type="password"
                      value={form.apiKey}
                      onChange={(e) => set({ apiKey: e.target.value })}
                      placeholder={info.keyRequired ? 'Paste your key' : ''}
                      autoComplete="new-password"
                      spellCheck={false}
                      disabled={!view.canStoreKey}
                      style={{ ...controlStyle, flex: 1, minWidth: 0 }}
                    />
                    {replacing && (
                      <Btn
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setReplacing(false);
                          set({ apiKey: '' });
                        }}
                      >
                        Cancel
                      </Btn>
                    )}
                  </div>
                </Field>
              )}
              {!view.canStoreKey && (
                <p className="m-0 mt-3 text-xs text-text-muted">
                  This Hub cannot store a key: its operator sets XENON_SECRETS_KEY (32 characters or
                  more) and restarts it, or puts the key in the Hub’s own environment.
                </p>
              )}
            </Block>
          )}

          <Block
            title="Data sharing"
            description="What Xenon may send to the provider. Secrets, emails and card numbers are masked first."
          >
            <div
              className="divide-y divide-line rounded-control"
              style={{ boxShadow: 'inset 0 0 0 1px var(--line-control)' }}
            >
              <Permission
                on={form.diagnosis}
                onChange={(v) => set({ diagnosis: v })}
                label="Explain failed sessions"
                note="Writes a likely cause on each failed session."
                sent={['The platform', 'Why the session ended', 'The last ten commands, masked']}
                never={['Typed text', 'Screenshots', 'Device logs', 'Capabilities']}
              />
              <Permission
                on={form.sendScreenshots}
                onChange={(v) => set({ sendScreenshots: v })}
                label="Send screenshots for visual checks and healing"
                note={`Powers visual taps, icon finds, screen analysis, visual assertions and Visual AI healing (tier 4). Text finds and OCR healing read the screen on the Hub and need no provider.${
                  form.provider === 'ollama'
                    ? ' Use a vision model such as llama3.2-vision or llava.'
                    : ''
                }`}
                sent={[
                  'A phone screenshot for each visual check or Visual AI heal',
                  'With page source on, the screenshot beside the page for an LLM heal, when the session also runs tier 4',
                ]}
                never={['Sessions that set xenon:aiVision to false']}
              />
              <Permission
                on={form.sendPageSource}
                onChange={(v) => set({ sendPageSource: v })}
                label="Send page source for LLM healing"
                note="A session that lists healing tier 5 may have the provider suggest a new locator from the app's page source when one breaks. Only an element of the same type is used."
                sent={[
                  "The app's page source: element types, ids, labels and positions, masked",
                  'The broken locator, masked',
                ]}
                never={[
                  'Values, typed text, or the labels of fields people type into',
                  'Sessions that do not list tier 5',
                  'Sessions that set xenon:aiVision to false',
                ]}
              />
            </div>
          </Block>

          {view.source === 'organisation' && (
            <Block
              title="Inheritance"
              description="This organisation overrides the Hub’s own setting."
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="m-0 max-w-md text-[13px] text-text-secondary">
                  Remove this override to fall back to the Hub’s own setting.
                </p>
                {confirmReset ? (
                  <span className="inline-flex gap-1">
                    <Btn
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => setConfirmReset(false)}
                    >
                      Keep
                    </Btn>
                    <Btn
                      type="button"
                      variant="danger"
                      size="sm"
                      disabled={busy !== null}
                      onClick={reset}
                    >
                      {busy === 'reset' ? 'Removing…' : 'Remove override'}
                    </Btn>
                  </span>
                ) : (
                  <Btn
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setConfirmReset(true)}
                  >
                    Use the Hub’s setting
                  </Btn>
                )}
              </div>
            </Block>
          )}
        </section>

        {notice?.tone === 'ok' && !dirty && (
          <div role="status" aria-live="polite" className="text-[13px] text-text-secondary">
            {notice.text}
          </div>
        )}
        {fieldError && !fieldError.field && <FieldError>{fieldError.text}</FieldError>}

        {dirty && (
          <div
            className="sticky bottom-4 z-10 flex flex-wrap items-center gap-3 rounded-card px-4 py-3 sm:px-5"
            style={{
              background: 'var(--text-primary)',
              color: 'var(--on-primary)',
              boxShadow: 'var(--shadow-menu)',
            }}
          >
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">Unsaved changes</div>
              <div className="truncate text-xs" style={{ opacity: 0.65 }}>
                {dirtyParts.join(' · ')}
              </div>
            </div>
            <Btn
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                setForm(formOf(view));
                setReplacing(false);
                setFieldError(null);
                setTested(null);
              }}
              style={{ color: 'inherit' }}
            >
              Discard
            </Btn>
            <Btn type="submit" variant="secondary" size="sm" disabled={busy !== null}>
              {busy === 'save' ? 'Saving…' : 'Save changes'}
            </Btn>
          </div>
        )}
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

function Permission({
  on,
  onChange,
  label,
  note,
  sent,
  never,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
  note: string;
  sent: string[];
  never: string[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-4 py-3.5">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-ink">{label}</div>
          <p className="m-0 mt-0.5 text-[13px] leading-relaxed text-text-muted">{note}</p>
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-text-secondary hover:text-ink"
          >
            What is sent
            <ChevronDown
              size={14}
              aria-hidden="true"
              className={`transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
            />
          </button>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={label}
          onClick={() => onChange(!on)}
          className="relative mt-0.5 h-5 w-9 flex-none rounded-full transition-colors duration-150"
          style={{ background: on ? 'var(--text-primary)' : 'var(--line-strong)' }}
        >
          <span
            className="absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white transition-transform duration-150"
            style={{ transform: on ? 'translateX(16px)' : undefined }}
          />
        </button>
      </div>
      {open && (
        <div className="mt-3 grid gap-4 rounded-control bg-canvas p-3.5 sm:grid-cols-2">
          {[
            ['Sent', sent],
            ['Never sent', never],
          ].map(([title, items]) => (
            <div key={title as string}>
              <div className="text-xs font-medium text-ink">{title as string}</div>
              <ul className="m-0 mt-1.5 list-none space-y-1 p-0 text-xs text-text-secondary">
                {(items as string[]).map((i) => (
                  <li key={i} className="flex gap-2">
                    <span className="mt-[7px] h-1 w-1 flex-none rounded-full bg-text-faint" />
                    {i}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
