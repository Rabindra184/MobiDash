// How long this organisation keeps its artifacts and audit records, and its legal hold
// (ADR-0051). Everyone who may read artifacts sees what applies; only `retention:manage` (org
// admins) changes it. An empty box takes the Hub's value; 0 keeps forever.

import { useCallback, useEffect, useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import { Btn, ErrorBanner, Field, Skeleton, Switch, controlStyle } from '../primitives';
import {
  RETAINED_KINDS,
  fetchRetention,
  saveRetention,
  type RetainedKind,
  type RetentionSettings,
  type RetentionUpdate,
  type RetentionValue,
} from '../api';
import { useMe } from '../LoginGate';
import { Page, errText, sectionStyle } from './Account';
import { relTime } from '../format';

const KIND_LABEL: Record<RetainedKind, { label: string; help: string }> = {
  screenshot: { label: 'Screenshots', help: 'Failure screenshots and step shots.' },
  video: { label: 'Recordings', help: 'Session videos, often the largest files.' },
  device_log: { label: 'Device logs', help: 'Logcat, iOS syslog and Appium server logs.' },
  network_capture: { label: 'Network captures', help: 'HAR files of captured traffic.' },
  other: { label: 'Other files', help: 'Anything else a Node uploads for a session.' },
};

const MAX_DAYS = 3650;
const MAX_AUDIT_DAYS = 36500;

const days = (n: number) => (n === 0 ? 'forever' : n === 1 ? '1 day' : `${n} days`);

/** What the box shows for a value: the organisation's own days, or empty for the Hub's. */
const boxOf = (v: RetentionValue) => (v.days === null ? '' : String(v.days));

interface Form {
  artifacts: Record<RetainedKind, string>;
  audit: string;
  legalHold: boolean;
  reason: string;
}

const formOf = (s: RetentionSettings): Form => ({
  artifacts: Object.fromEntries(RETAINED_KINDS.map((k) => [k, boxOf(s.artifacts[k])])) as Record<
    RetainedKind,
    string
  >,
  audit: boxOf(s.audit),
  legalHold: s.legalHold,
  reason: s.legalHoldReason ?? '',
});

/** A box's value: null for empty (the Hub's), a whole number, or a problem to show. */
function parseDays(raw: string, max: number): number | null | string {
  const t = raw.trim();
  if (t === '') return null;
  if (!/^\d+$/.test(t) || Number(t) > max) return `a whole number from 0 to ${max}`;
  return Number(t);
}

export function RetentionScreen() {
  const { can } = useMe();
  const allowed = can('retention:manage');
  const [view, setView] = useState<RetentionSettings | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    fetchRetention()
      .then((s) => {
        setView(s);
        setForm(formOf(s));
      })
      .catch((e) => setError(e));
  }, []);
  useEffect(() => load(), [load]);

  const title = 'Data retention';
  const subtitle =
    'How long this organisation keeps session evidence and its audit trail. App-library builds are kept until they are deleted.';
  if (error) {
    return (
      <Page title={title} subtitle={subtitle}>
        <ErrorBanner error={error} onRetry={load} />
      </Page>
    );
  }
  if (!view || !form) {
    return (
      <Page title={title} subtitle={subtitle}>
        <Skeleton height={240} />
      </Page>
    );
  }

  const set = (patch: Partial<Form>) => {
    setForm({ ...form, ...patch });
    setFailure(null);
    setNotice(null);
  };

  const problems: string[] = [];
  const update: RetentionUpdate = {};
  const base = formOf(view);
  for (const k of RETAINED_KINDS) {
    if (form.artifacts[k] === base.artifacts[k]) continue;
    const v = parseDays(form.artifacts[k], MAX_DAYS);
    if (typeof v === 'string') problems.push(`${KIND_LABEL[k].label}: ${v}.`);
    else (update.artifacts ??= {})[k] = v;
  }
  if (form.audit !== base.audit) {
    const v = parseDays(form.audit, MAX_AUDIT_DAYS);
    const hub = view.audit.hubDefault;
    if (typeof v === 'string') problems.push(`Audit records: ${v}.`);
    else if (typeof v === 'number' && v !== 0 && (hub === 0 || v < hub))
      problems.push(
        hub === 0
          ? 'Audit records: this Hub keeps them forever; leave it empty or 0.'
          : `Audit records: at least the Hub's ${hub} days, or 0 to keep forever.`,
      );
    else update.auditDays = v;
  }
  if (form.legalHold !== base.legalHold) update.legalHold = form.legalHold;
  if (form.reason.trim() !== base.reason) update.legalHoldReason = form.reason.trim() || null;
  const dirty = Object.keys(update).length > 0 || problems.length > 0;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (problems.length || !dirty) return;
    // A shorter period deletes what is already older at the next sweep.
    const shorter = RETAINED_KINDS.filter((k) => {
      const next = update.artifacts?.[k];
      if (next === undefined) return false;
      const after = next ?? view.artifacts[k].hubDefault;
      const before = view.artifacts[k].effective;
      return after !== 0 && (before === 0 || after < before);
    });
    if (
      shorter.length &&
      !window.confirm(
        `${shorter.map((k) => KIND_LABEL[k].label).join(', ')} older than the new period will be deleted within ten minutes, and cannot be recovered. Continue?`,
      )
    ) {
      return;
    }
    setBusy(true);
    setFailure(null);
    setNotice(null);
    try {
      const next = await saveRetention(update);
      setView(next);
      setForm(formOf(next));
      setNotice('Saved.');
    } catch (err) {
      setFailure(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const dayBox = (
    value: string,
    onChange: (v: string) => void,
    label: string,
    help: string,
    current: RetentionValue,
  ) => (
    <Field
      label={label}
      help={`${help} Now: ${days(current.effective)}${current.days === null ? " (the Hub's default)" : ''}.`}
    >
      <span className="inline-flex items-center gap-2">
        <input
          inputMode="numeric"
          value={value}
          placeholder={`Hub: ${days(current.hubDefault)}`}
          onChange={(e) => onChange(e.target.value)}
          disabled={!allowed || busy}
          aria-label={`${label}, days`}
          style={{ ...controlStyle, width: 160 }}
        />
        <span className="text-[13px] text-text-secondary">days</span>
      </span>
    </Field>
  );

  return (
    <Page title={title} subtitle={subtitle}>
      <form onSubmit={save} style={{ display: 'contents' }}>
        <section
          aria-label="Legal hold"
          className="overflow-hidden rounded-card border border-line bg-raised"
          style={sectionStyle}
        >
          <Block
            title="Legal hold"
            description="While on, nothing this organisation has stored is deleted by age: no artifact and no audit record. What expires during the hold goes once it is lifted."
          >
            <div style={{ display: 'grid', gap: 16 }}>
              <div className="flex items-center gap-3">
                <Switch
                  on={form.legalHold}
                  onChange={(v) => set({ legalHold: v })}
                  label="Legal hold"
                  disabled={!allowed || busy}
                />
                <span className="text-[14px] font-medium text-ink">
                  {form.legalHold ? 'On' : 'Off'}
                </span>
              </div>
              <Field label="Reason" help="Optional, at most 500 characters. Kept with the setting.">
                <input
                  value={form.reason}
                  maxLength={500}
                  onChange={(e) => set({ reason: e.target.value })}
                  disabled={!allowed || busy}
                  style={{ ...controlStyle, width: '100%' }}
                />
              </Field>
            </div>
          </Block>
        </section>

        <section
          aria-label="Retention periods"
          className="overflow-hidden rounded-card border border-line bg-raised"
          style={sectionStyle}
        >
          <Block
            title="Session evidence"
            description="Days a file is kept after it is stored. Leave a box empty for the Hub's default; 0 keeps forever. A change applies to files already stored."
          >
            <div style={{ display: 'grid', gap: 20 }}>
              {RETAINED_KINDS.map((k) => (
                <div key={k}>
                  {dayBox(
                    form.artifacts[k],
                    (v) => set({ artifacts: { ...form.artifacts, [k]: v } }),
                    KIND_LABEL[k].label,
                    KIND_LABEL[k].help,
                    view.artifacts[k],
                  )}
                </div>
              ))}
            </div>
          </Block>
          <Block
            title="Audit records"
            description="An organisation may keep its audit trail longer than the Hub does, never shorter."
          >
            {dayBox(
              form.audit,
              (v) => set({ audit: v }),
              'Audit records',
              view.audit.hubDefault === 0
                ? 'This Hub keeps them forever.'
                : `At least ${view.audit.hubDefault}, or 0 to keep forever.`,
              view.audit,
            )}
          </Block>
          {allowed ? (
            <div className="flex flex-wrap items-center gap-3 border-t border-line px-5 py-4">
              <Btn type="submit" variant="primary" size="sm" disabled={busy || !dirty}>
                {busy ? 'Saving…' : 'Save'}
              </Btn>
              {problems.length > 0 && (
                <p role="alert" className="m-0 text-[13px] text-text-secondary">
                  {problems.join(' ')}
                </p>
              )}
              {failure && (
                <p role="alert" className="m-0 text-[13px] text-text-secondary">
                  {failure}
                </p>
              )}
              {notice && (
                <p role="status" className="m-0 text-[13px] text-text-secondary">
                  {notice}
                </p>
              )}
              {view.updatedAt && (
                <span className="ml-auto text-xs text-text-muted">
                  Changed {relTime(Date.parse(view.updatedAt))}
                </span>
              )}
            </div>
          ) : (
            <p style={note} className="border-t border-line px-5 py-4">
              Only organisation admins can change retention.
            </p>
          )}
        </section>
      </form>
    </Page>
  );
}

const note: CSSProperties = { margin: 0, fontSize: 13, color: 'var(--text-secondary)' };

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
        <p className="m-0 mt-1 text-[12.5px] leading-relaxed text-text-muted">{description}</p>
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
