// The organisation's AI provider (docs/adr/0043): which model writes the likely cause of a failed
// session and reads screenshots for the vision commands, and the key it uses. The key is typed
// here once, goes to the Hub, and is never shown again; this screen keeps it only in the field.

import { useCallback, useEffect, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import {
  Btn,
  ErrorBanner,
  Field,
  FieldError,
  Panel,
  Skeleton,
  Status,
  Toggle,
  controlStyle,
} from '../primitives';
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

const caption: CSSProperties = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' };
const body: CSSProperties = { fontSize: 14, lineHeight: '20px', color: 'var(--text-secondary)' };

type Notice = { tone: 'ok' | 'error'; text: string } | null;

interface Form {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  diagnosis: boolean;
  sendScreenshots: boolean;
}

const formOf = (v: AiSettingsView): Form => ({
  provider: v.provider ?? 'anthropic',
  model: v.model ?? '',
  baseUrl: v.baseUrl ?? '',
  apiKey: '',
  diagnosis: v.diagnosis,
  sendScreenshots: v.sendScreenshots,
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
      });
      setView(next);
      setForm(formOf(next));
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
      setNotice({ tone: 'ok', text: 'Removed. The Hub’s own setting applies again.' });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(null);
    }
  };

  const keyHelp = view.key.set
    ? view.key.from === 'organisation'
      ? `A key ending ${view.key.hint ?? '····'} is stored. Type a new one to replace it.`
      : 'The Hub has a key in its environment. Type one here to use your own instead.'
    : info?.keyRequired
      ? 'Required. It is encrypted before it is stored and cannot be read back.'
      : 'Optional. Only needed when a proxy in front of the provider asks for one.';

  return (
    <Page
      title="AI settings"
      subtitle="Which model explains failed sessions and reads screenshots for visual checks."
    >
      <form onSubmit={save} style={{ display: 'contents' }}>
        <Panel
          title="Provider"
          style={sectionStyle}
          right={
            view.effective ? (
              <Status tone="ok">
                On · {view.effective.provider} · {view.effective.model}
              </Status>
            ) : (
              <Status tone="off">Off</Status>
            )
          }
        >
          <div style={{ display: 'grid', gap: 16, maxWidth: 640 }}>
            {view.off && <p style={{ ...body, margin: 0 }}>{view.off}</p>}
            <Field label="Provider" help={info?.note}>
              <select
                value={form.provider}
                onChange={(e) => {
                  // A model name or address from one provider means nothing to another.
                  set({ provider: e.target.value, model: '', baseUrl: '' });
                }}
                style={{ ...controlStyle, width: '100%' }}
              >
                {view.providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field
              label="Model"
              help={
                <>
                  Leave empty for {info?.defaultModel}. Any model name the provider accepts works
                  {info && info.models.length > 0 ? `, such as ${info.models.join(', ')}` : ''}.
                </>
              }
              error={fieldError?.field === 'model' ? fieldError.text : undefined}
            >
              <input
                value={form.model}
                list="ai-models"
                onChange={(e) => set({ model: e.target.value })}
                placeholder={info?.defaultModel}
                autoComplete="off"
                spellCheck={false}
                style={{ ...controlStyle, width: '100%' }}
              />
              <datalist id="ai-models">
                {info?.models.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </Field>
            {info?.baseUrl.allowed && (
              <Field
                label="Address"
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
                  style={{ ...controlStyle, width: '100%' }}
                />
              </Field>
            )}
            <Field
              label="API key"
              help={keyHelp}
              error={fieldError?.field === 'apiKey' ? fieldError.text : undefined}
            >
              <input
                type="password"
                value={form.apiKey}
                onChange={(e) => set({ apiKey: e.target.value })}
                placeholder={
                  view.key.set ? '••••••••••••' : info?.keyRequired ? 'Paste your key' : ''
                }
                autoComplete="new-password"
                spellCheck={false}
                disabled={!view.canStoreKey}
                style={{ ...controlStyle, width: '100%' }}
              />
            </Field>
            {!view.canStoreKey && (
              <p style={{ ...caption, margin: 0 }}>
                This Hub cannot store a key: its operator sets XENON_SECRETS_KEY (32 characters or
                more) and restarts it, or puts the key in the Hub’s own environment.
              </p>
            )}
            {dropsKey && (
              <p style={{ ...caption, margin: 0 }}>
                Changing the provider or address removes the stored key, so type the key again.
              </p>
            )}
          </div>
        </Panel>

        <Panel title="What the AI may do" style={sectionStyle}>
          <div style={{ display: 'grid', gap: 12, maxWidth: 640 }}>
            <div>
              <Toggle
                checked={form.diagnosis}
                onChange={(v) => set({ diagnosis: v })}
                label="Explain failed sessions"
              />
              <p style={{ ...caption, margin: '4px 0 0 36px' }}>
                Sends the platform, the end reason and the last ten commands, with secrets, emails
                and card numbers masked. Never typed text, screenshots, logs or capabilities.
              </p>
            </div>
            <div>
              <Toggle
                checked={form.sendScreenshots}
                onChange={(v) => set({ sendScreenshots: v })}
                label="Send screenshots for visual checks"
              />
              <p style={{ ...caption, margin: '4px 0 0 36px' }}>
                Lets visual tap, text and icon finds, screen analysis and visual assertions send a
                phone screenshot to the provider. A session can still opt out with xenon:aiVision.
                {form.provider === 'ollama' &&
                  ' Use a vision model such as llama3.2-vision or llava.'}
              </p>
            </div>
          </div>
        </Panel>

        <div
          style={{
            ...sectionStyle,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <Btn type="submit" variant="primary" disabled={busy !== null}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </Btn>
          <Btn variant="outline" onClick={test} disabled={busy !== null}>
            {busy === 'test' ? 'Testing…' : 'Test connection'}
          </Btn>
          {view.source === 'organisation' && (
            <Btn variant="ghost" onClick={reset} disabled={busy !== null}>
              Use the Hub’s setting
            </Btn>
          )}
          <span aria-live="polite" style={{ ...caption, marginLeft: 4 }}>
            {notice && (notice.tone === 'ok' ? notice.text : null)}
          </span>
        </div>
        {tested && (
          <div
            role="status"
            style={{ ...sectionStyle, display: 'flex', alignItems: 'center', gap: 8 }}
          >
            <Status tone={tested.ok ? 'ok' : 'error'}>{tested.ok ? 'Connected' : 'Failed'}</Status>
            <span style={body}>
              {tested.ok
                ? `${tested.model} answered “${tested.message}” in ${tested.latencyMs} ms.`
                : tested.message}
            </span>
          </div>
        )}
        {fieldError && !fieldError.field && <FieldError>{fieldError.text}</FieldError>}
      </form>
    </Page>
  );
}
