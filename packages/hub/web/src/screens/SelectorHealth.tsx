/**
 * Selector Health (docs/adr/0031): the locators self-healing had to rescue, so a team can fix
 * them in the test before they break for good. One tab per decision: to fix, verifying (marked
 * fixed, waiting for three clean builds), fixed and muted.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Copy, Search, Send, X } from 'lucide-react';
import {
  Btn,
  EmptyState,
  FieldError,
  Skeleton,
  Status,
  Switch,
  useEscapeToClose,
} from '../primitives';
import { CODE_LANGUAGES, locatorCode } from '../inspector/source';
import type { CodeLanguage } from '../inspector/source';
import { copyWithToast, toast } from '../toast';
import { useMe } from '../LoginGate';
import type { StateTone } from '../primitives';
import { Page, compactFieldStyle, errText, sectionStyle } from './Account';
import { relTime } from '../format';
import {
  actOnSelector,
  fetchHealingSettings,
  fetchHealingSummary,
  fetchSelectorDetail,
  fetchSelectors,
  saveHealingSettings,
  sendSelectorDigest,
} from '../api';
import type {
  HealingSettings,
  HealingSummary,
  SelectorAction,
  SelectorDetail,
  SelectorItem,
  SelectorList,
  SelectorStateView,
  SelectorTab,
} from '../api';

const TABS: [SelectorTab, string, StateTone][] = [
  ['fix', 'To fix', 'warn'],
  ['verifying', 'Verifying', 'busy'],
  ['fixed', 'Fixed', 'ok'],
  ['muted', 'Muted', 'off'],
];
const WINDOWS = [7, 30, 90];

const STATE: Record<SelectorStateView['status'], [StateTone, string]> = {
  active: ['warn', 'To fix'],
  pending: ['busy', 'Verifying'],
  resolved: ['ok', 'Fixed'],
  muted: ['off', 'Muted'],
};

const ACTIONS: Record<SelectorStateView['status'], [SelectorAction, string][]> = {
  active: [
    ['mark_fixed', 'Mark fixed'],
    ['mute', 'Mute'],
  ],
  pending: [
    ['cancel_verification', 'Cancel verification'],
    ['mute', 'Mute'],
  ],
  resolved: [
    ['mark_fixed', 'Mark fixed again'],
    ['mute', 'Mute'],
  ],
  muted: [['unmute', 'Unmute']],
};

const fmtSpent = (ms: number) =>
  ms < 1000
    ? `${ms} ms`
    : ms < 60_000
      ? `${(ms / 1000).toFixed(1)} s`
      : `${Math.round(ms / 60_000)} min`;

const ago = (iso: string | null | undefined) => (iso ? relTime(Date.parse(iso)) : '—');
const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const keyOf = (i: { appId: string; strategy: string; selector: string }) =>
  `${i.appId} ${i.strategy} ${i.selector}`;

function StateWord({ state }: { state: SelectorStateView | null }) {
  const [tone, word] = STATE[state?.status ?? 'active'];
  return (
    <Status tone={tone} size="sm">
      {word}
      {state?.status === 'pending' ? ` · ${state.cleanBuilds} of 3 builds` : ''}
    </Status>
  );
}

function StrategyChip({ s }: { s: string }) {
  return (
    <span className="flex-none whitespace-nowrap rounded border border-line bg-inset px-1.5 text-xs font-medium text-text-secondary">
      {s || 'unknown'}
    </span>
  );
}

function WindowSwitch({ days, onChange }: { days: number; onChange: (d: number) => void }) {
  return (
    <div
      role="group"
      aria-label="Window"
      className="flex h-8 items-center rounded-control bg-inset p-0.5"
    >
      {WINDOWS.map((d) => (
        <button
          key={d}
          type="button"
          aria-pressed={days === d}
          onClick={() => onChange(d)}
          className={`h-full whitespace-nowrap rounded px-3 text-xs font-medium transition-colors duration-150 ${
            days === d ? 'bg-ink text-on-primary' : 'text-text-muted hover:text-ink'
          }`}
        >
          {d} days
        </button>
      ))}
    </div>
  );
}

/**
 * Whether sessions that do not send `xenon:selfHealing` heal: the organisation's own default,
 * else the Hub's. Everyone sees what applies; only `healing:manage` (org admins) changes it.
 */
function HealingDefault() {
  const { can } = useMe();
  const allowed = can('healing:manage');
  const [view, setView] = useState<HealingSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetchHealingSettings()
      .then((v) => live && setView(v))
      .catch((err) => live && setError(errText(err)));
    return () => {
      live = false;
    };
  }, []);

  const save = async (enabled: boolean | null) => {
    setBusy(true);
    setError(null);
    try {
      setView(await saveHealingSettings(enabled));
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  if (!view && !error) return <Skeleton height={56} />;
  const source = !view
    ? ''
    : view.enabled === null
      ? `the Hub's default (${view.hubDefault ? 'on' : 'off'})`
      : `set for this organisation; the Hub's default is ${view.hubDefault ? 'on' : 'off'}`;
  return (
    <section
      aria-label="Self-healing default"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card border border-line bg-raised px-5 py-3.5"
      style={sectionStyle}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink">
          Self-healing for new sessions
          {view && (
            <Status tone={view.effective ? 'ok' : 'off'} size="sm">
              {view.effective ? 'On' : 'Off'}
            </Status>
          )}
        </div>
        <p className="m-0 mt-0.5 text-[13px] leading-relaxed text-text-muted">
          {view && (
            <>
              Applies to sessions that do not send <span className="mono">xenon:selfHealing</span>:{' '}
              {source}.{' '}
            </>
          )}
          A session&apos;s own choice always wins.
        </p>
        {error && <FieldError>{error}</FieldError>}
      </div>
      {allowed && view && (
        <div className="flex flex-none items-center gap-3">
          {view.enabled !== null && (
            <Btn size="sm" disabled={busy} onClick={() => void save(null)}>
              Use Hub default
            </Btn>
          )}
          <Switch
            on={view.effective}
            onChange={(v) => void save(v)}
            label="Self-healing for new sessions"
            disabled={busy}
          />
        </div>
      )}
    </section>
  );
}

/**
 * Sends the digest of selectors still to fix, over the page's window, to the organisation's
 * webhooks that subscribe to `selector_health_digest`. Only for who manages webhooks.
 */
function SendDigest({ days, onError }: { days: number; onError: (e: string | null) => void }) {
  const [sending, setSending] = useState(false);
  const send = async () => {
    setSending(true);
    onError(null);
    try {
      const r = await sendSelectorDigest(days);
      toast(
        r.sent === 0
          ? 'Nothing was queued: no webhook subscribes to the digest, or its backlog is full.'
          : `Digest of ${r.hotspotsIncluded} ${r.hotspotsIncluded === 1 ? 'selector' : 'selectors'} sent to ${r.sent} ${r.sent === 1 ? 'webhook' : 'webhooks'}`,
      );
    } catch (err) {
      onError(errText(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <Btn
      type="button"
      variant="outline"
      icon={<Send size={14} aria-hidden="true" />}
      disabled={sending}
      onClick={() => void send()}
      title={`Send the selectors to fix over the last ${days} days to the webhooks that subscribe to the digest`}
    >
      {sending ? 'Sending…' : 'Send digest now'}
    </Btn>
  );
}

export const SelectorHealthScreen = () => {
  const { can } = useMe();
  const [digestError, setDigestError] = useState<string | null>(null);
  const [tab, setTab] = useState<SelectorTab>('fix');
  const [days, setDays] = useState(30);
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [list, setList] = useState<SelectorList | null>(null);
  const [summary, setSummary] = useState<HealingSummary | null>(null);
  const [fixFirst, setFixFirst] = useState<SelectorItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<SelectorItem | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [l, s, f] = await Promise.all([
        fetchSelectors({ tab, days, q: q.trim(), page }),
        fetchHealingSummary(days),
        fetchSelectors({ tab: 'fix', days, q: '', page: 1 }),
      ]);
      setList(l);
      setSummary(s);
      setFixFirst(f.items);
    } catch (err) {
      setError(errText(err));
    } finally {
      setLoading(false);
    }
  }, [tab, days, q, page]);

  useEffect(() => {
    const t = setTimeout(() => void load(), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;
  const top = [...(fixFirst ?? [])].sort((a, b) => b.heals - a.heals).slice(0, 3);
  const topHeals = top.reduce((n, x) => n + x.heals, 0);
  const total = summary?.current.totalHeals ?? 0;
  const prior = summary?.prior.totalHeals ?? 0;
  const delta = total - prior;
  const pct = prior > 0 ? Math.round((Math.abs(delta) / prior) * 100) : null;
  const maxHeals = Math.max(1, ...(list?.items.map((i) => i.heals) ?? [1]));

  return (
    <Page
      title="Selector health"
      subtitle="Locators that self-healing had to rescue on /wd/hub. A healed find is a test about to break: fix the locator in the test, then let three clean builds confirm it."
      right={
        <div className="flex flex-wrap items-center gap-2">
          {can('webhooks:manage') && <SendDigest days={days} onError={setDigestError} />}
          <WindowSwitch
            days={days}
            onChange={(d) => {
              setDays(d);
              setPage(1);
            }}
          />
        </div>
      }
    >
      <HealingDefault />
      {digestError && <FieldError>The digest was not sent: {digestError}</FieldError>}
      <section
        aria-label="Overview"
        className="grid overflow-hidden rounded-card border border-line bg-raised lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]"
        style={sectionStyle}
      >
        <div className="min-w-0 p-5">
          <div className="text-sm font-medium text-text-secondary">Heals · last {days} days</div>
          {summary ? (
            <>
              <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="tabnum text-[40px] font-semibold leading-none tracking-[-0.03em] text-ink">
                  {total}
                </span>
                {prior > 0 && delta !== 0 ? (
                  <Status tone={delta < 0 ? 'ok' : 'warn'} size="sm">
                    {delta < 0 ? '−' : '+'}
                    {pct}%
                  </Status>
                ) : null}
                <span className="text-xs text-text-muted">
                  {prior === 0
                    ? `None in the ${days} days before`
                    : delta === 0
                      ? `Same as the ${days} days before`
                      : `${Math.abs(delta)} ${delta < 0 ? 'fewer' : 'more'} than the ${days} days before (${prior})`}
                </span>
              </div>
              <DailyBars trend={summary.trend} days={days} />
              <dl className="m-0 mt-6 grid grid-cols-2 gap-y-5 border-t border-line pt-5 sm:grid-cols-4 sm:divide-x sm:divide-line">
                {[
                  ['Selectors', String(summary.current.distinctSelectors), 'healed'],
                  ['Sessions touched', String(summary.current.sessionsTouched), ''],
                  ['Time spent healing', fmtSpent(summary.current.timeSpentMs), ''],
                  ['Verifying', String(summary.pendingCount), 'waiting on builds'],
                ].map(([k, v, n], i) => (
                  <div key={k} className={i === 0 ? 'sm:pr-5' : 'sm:px-5'}>
                    <dt className="text-xs text-text-muted">{k}</dt>
                    <dd className="m-0 mt-1 flex items-baseline gap-1.5">
                      <span className="tabnum text-xl font-semibold text-ink">{v}</span>
                      {n && <span className="text-xs text-text-muted">{n}</span>}
                    </dd>
                  </div>
                ))}
              </dl>
            </>
          ) : (
            <div className="mt-3">
              <Skeleton height={96} />
            </div>
          )}
        </div>

        <div className="flex min-w-0 flex-col border-t border-line bg-canvas lg:border-l lg:border-t-0">
          <div className="flex items-baseline justify-between px-5 pb-2 pt-5">
            <h2 className="m-0 text-sm font-semibold text-ink">Fix these first</h2>
            <span className="text-xs text-text-muted">most heals</span>
          </div>
          <ol className="m-0 flex-1 list-none px-2 pb-2">
            {top.map((x, i) => (
              <li key={keyOf(x)}>
                <button
                  type="button"
                  onClick={() => setOpen(x)}
                  className="group flex w-full items-center gap-3 rounded-control px-3 py-2.5 text-left transition-colors duration-150 hover:bg-raised"
                >
                  <span className="tabnum grid h-6 w-6 flex-none place-items-center rounded border border-line bg-raised text-xs font-semibold text-text-secondary">
                    {i + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="mono block truncate text-[13px] font-medium text-ink">
                      {x.selector}
                    </span>
                    <span className="mt-1.5 flex items-center gap-2">
                      <span className="h-1 flex-1 overflow-hidden rounded-full bg-line">
                        <span
                          className="block h-full rounded-full"
                          style={{
                            width: `${(x.heals / Math.max(1, topHeals)) * 100}%`,
                            background: 'var(--state-warn)',
                          }}
                        />
                      </span>
                    </span>
                  </span>
                  <span className="tabnum w-8 text-right text-sm font-semibold text-ink">
                    {x.heals}
                  </span>
                  <ChevronRight size={16} className="text-text-faint" aria-hidden="true" />
                </button>
              </li>
            ))}
            {fixFirst && top.length === 0 && (
              <li className="px-3 py-6 text-sm text-text-muted">
                Nothing to fix. A heal appears here as soon as a find on /wd/hub needs one.
              </li>
            )}
            {!fixFirst && (
              <li className="px-3 py-3">
                <Skeleton height={60} />
              </li>
            )}
          </ol>
          {top.length > 0 && total > 0 && (
            <div className="border-t border-line px-5 py-3 text-xs text-text-muted">
              Fixing {top.length === 1 ? 'this one' : `these ${top.length}`} removes{' '}
              <span className="font-medium text-ink">{topHeals}</span> of {total} heals.
            </div>
          )}
        </div>
      </section>

      <section
        aria-label="Selectors"
        className="min-w-0 overflow-hidden rounded-card border border-line bg-raised"
        style={sectionStyle}
      >
        <div className="flex flex-wrap items-center gap-x-3 border-b border-line px-3 sm:px-4">
          <div
            role="tablist"
            aria-label="Selector state"
            className="-mb-px flex flex-1 gap-1 overflow-x-auto"
          >
            {TABS.map(([key, label, tone]) => {
              const active = tab === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setTab(key);
                    setPage(1);
                  }}
                  className={`flex h-11 flex-none items-center gap-2 whitespace-nowrap px-2.5 text-sm font-medium transition-colors duration-150 ${active ? 'text-ink' : 'text-text-muted hover:text-ink'}`}
                  style={{
                    borderBottom: `2px solid ${active ? 'var(--text-primary)' : 'transparent'}`,
                    marginBottom: -1,
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full"
                    style={{ background: `var(--state-${tone})` }}
                  />
                  {label}
                  <span className="tabnum text-xs text-text-muted">{list?.counts[key] ?? '–'}</span>
                </button>
              );
            })}
          </div>
          <label className="my-2 flex h-8 w-full items-center gap-2 rounded-control border border-line bg-raised px-2.5 text-text-faint focus-within:border-brand sm:w-64">
            <Search size={14} aria-hidden="true" />
            <input
              aria-label="Search selectors"
              placeholder="Search selector or app"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(1);
              }}
              className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-text-placeholder"
              style={{ height: 'auto', padding: 0 }}
            />
          </label>
        </div>
        {error && (
          <div style={{ padding: '12px 20px' }}>
            <FieldError>Failed to load: {error}</FieldError>
          </div>
        )}
        {loading && !list && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        )}
        {list && list.items.length === 0 && !error && (
          <EmptyState
            title={q ? 'No selectors match' : tab === 'fix' ? 'Nothing to fix' : 'None here'}
            note={
              tab === 'fix'
                ? 'When a find on /wd/hub heals, its locator appears here.'
                : 'Selectors move here when someone marks them fixed or mutes them.'
            }
          />
        )}
        {list && list.items.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table" style={{ minWidth: 820 }}>
              <thead>
                <tr>
                  <th scope="col">Selector → healed to</th>
                  <th scope="col">App</th>
                  <th scope="col">Heals</th>
                  <th scope="col">Last healed</th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((item) => (
                  <tr
                    key={keyOf(item)}
                    onClick={() => setOpen(item)}
                    style={{
                      cursor: 'pointer',
                      background:
                        open && keyOf(open) === keyOf(item) ? 'var(--brand-soft)' : undefined,
                    }}
                  >
                    <td style={{ minWidth: 260, maxWidth: 380 }}>
                      <div className="flex min-w-0 items-center gap-2">
                        <StrategyChip s={item.strategy} />
                        <span
                          className="mono truncate text-[13px] font-medium"
                          title={item.selector}
                        >
                          {item.selector}
                        </span>
                      </div>
                      {item.suggestion && (
                        <div className="mt-1 flex min-w-0 items-center gap-1.5 text-text-secondary">
                          <span aria-hidden="true" style={{ color: 'var(--state-ok-text)' }}>
                            →
                          </span>
                          <span className="mono truncate text-xs" title={item.suggestion.selector}>
                            {item.suggestion.selector}
                          </span>
                        </div>
                      )}
                    </td>
                    <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                      {item.appId || '—'}
                    </td>
                    <td>
                      <span className="flex items-center gap-2.5">
                        <span className="tabnum w-7 text-right font-semibold">{item.heals}</span>
                        <span className="h-1.5 w-14 overflow-hidden rounded-full bg-inset">
                          <span
                            className="block h-full rounded-full bg-ink opacity-40"
                            style={{ width: `${(item.heals / maxHeals) * 100}%` }}
                          />
                        </span>
                      </span>
                      <span className="mt-0.5 block text-xs text-text-muted">
                        {item.sessions} {item.sessions === 1 ? 'session' : 'sessions'}
                      </span>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>{ago(item.lastHealedAt)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <StateWord state={item.state} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list && list.total > 0 && (
          <div className="flex items-center justify-between gap-3 border-t border-line px-4 py-2.5 text-xs text-text-muted">
            <span className="tabnum">
              Showing {list.items.length} of {list.total}
            </span>
            {pages > 1 && (
              <span className="flex items-center gap-2">
                <Btn
                  variant="secondary"
                  size="sm"
                  disabled={page <= 1}
                  onClick={() => setPage(page - 1)}
                >
                  Previous
                </Btn>
                <span className="tabnum">
                  Page {page} of {pages}
                </span>
                <Btn
                  variant="secondary"
                  size="sm"
                  disabled={page >= pages}
                  onClick={() => setPage(page + 1)}
                >
                  Next
                </Btn>
              </span>
            )}
          </div>
        )}
      </section>
      {open && (
        <SelectorDrawer
          item={open}
          days={days}
          onClose={() => setOpen(null)}
          onChanged={() => void load()}
        />
      )}
    </Page>
  );
};

/** Heals per day over the window, every day drawn (a day with none is a stub), oldest first. */
function DailyBars({ trend, days }: { trend: { t: string; heals: number }[]; days: number }) {
  const byDay = new Map(trend.map((r) => [r.t.slice(0, 10), r.heals]));
  const bars = Array.from({ length: days }, (_, i) => {
    const day = new Date(Date.now() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    return { day, heals: byDay.get(day) ?? 0 };
  });
  const max = Math.max(1, ...bars.map((b) => b.heals));
  const label = (day: string) =>
    new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
  return (
    <div className="mt-6">
      <div
        role="img"
        aria-label={`Heals per day over the last ${days} days`}
        className="flex h-16 items-end gap-[3px]"
      >
        {bars.map((b) => (
          <span
            key={b.day}
            title={`${label(b.day)}: ${b.heals} ${b.heals === 1 ? 'heal' : 'heals'}`}
            className="flex-1 rounded-t-[2px]"
            style={{
              height: b.heals ? `${Math.max(6, (b.heals / max) * 100)}%` : 2,
              background: b.heals ? 'var(--text-primary)' : 'var(--line-strong)',
              opacity: b.heals ? 0.75 : 1,
            }}
          />
        ))}
      </div>
      <div className="mt-1.5 flex justify-between text-xs text-text-muted tabnum">
        <span>{label(bars[0].day)}</span>
        <span>Days in UTC</span>
        <span>Today</span>
      </div>
    </div>
  );
}

/** The client languages a healed-to locator can be copied in. */
const COPY_AS: [CodeLanguage, string][] = CODE_LANGUAGES;

function SelectorDrawer({
  item,
  days,
  onClose,
  onChanged,
}: {
  item: SelectorItem;
  days: number;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<SelectorDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [lang, setLang] = useState<CodeLanguage>('java');

  useEscapeToClose(onClose);

  // A slower answer for a selector that is no longer open is dropped.
  const current = useRef(`${days} ${item.appId} ${item.strategy} ${item.selector}`);
  current.current = `${days} ${item.appId} ${item.strategy} ${item.selector}`;
  const load = useCallback(() => {
    const mine = current.current;
    fetchSelectorDetail(item, days)
      .then((d) => mine === current.current && setDetail(d))
      .catch((err) => mine === current.current && setError(errText(err)));
  }, [item, days]);
  useEffect(() => {
    setDetail(null);
    setError(null);
    load();
  }, [load]);

  const act = async (action: SelectorAction) => {
    setBusy(true);
    setError(null);
    try {
      await actOnSelector(item, action, reason.trim() || undefined);
      setReason('');
      load();
      onChanged();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const state = detail?.state ?? item.state;
  const actions = ACTIONS[state?.status ?? 'active'];
  const best = detail?.suggestions[0] ?? null;
  const langName = COPY_AS.find(([l]) => l === lang)?.[1] ?? '';
  const code = best ? locatorCode({ ...best, label: best.selector }, lang) : '';

  return (
    <aside
      aria-label="Selector"
      className="fixed bottom-0 right-0 top-14 z-30 flex w-full flex-col overflow-hidden border-l border-line bg-raised sm:w-[520px]"
      style={{ boxShadow: 'var(--shadow-menu)' }}
    >
      <header className="flex-none border-b border-line px-5 py-5">
        <div className="flex items-center gap-2">
          <StrategyChip s={item.strategy} />
          <span className="mono min-w-0 flex-1 truncate text-xs text-text-muted">
            {item.appId || 'app not known'}
          </span>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="grid h-8 w-8 flex-none place-items-center rounded-control text-text-secondary transition-colors duration-150 hover:bg-inset"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <h2 className="mono m-0 mt-2 break-all text-[17px] font-semibold leading-6 text-ink">
          {item.selector}
        </h2>
        <div className="mt-3">
          <StateWord state={state} />
        </div>
      </header>

      <div className="flex-1 overflow-y-auto">
        <dl className="m-0 grid grid-cols-3 divide-x divide-line border-b border-line">
          {[
            ['Heals', String(detail?.heals ?? item.heals), `in ${days} days`],
            [
              'Sessions',
              String(detail?.sessions ?? item.sessions),
              `last ${ago(item.lastHealedAt)}`,
            ],
            ['Confidence', best ? `${Math.round(best.averageConfidence * 100)}%` : '—', 'average'],
          ].map(([k, v, n]) => (
            <div key={k} className="px-5 py-4">
              <dt className="text-xs text-text-muted">{k}</dt>
              <dd className="tabnum m-0 mt-1 text-xl font-semibold text-ink">{v}</dd>
              <dd className="m-0 truncate text-xs text-text-muted">{n}</dd>
            </div>
          ))}
        </dl>

        <div className="space-y-7 px-5 py-5">
          {!detail && !error && <Skeleton height={120} />}
          {detail && best && (
            <section>
              <h3 className="m-0 text-sm font-semibold text-ink">Suggested fix</h3>
              <p className="m-0 mt-0.5 text-xs text-text-muted">
                {detail.suggestions.length === 1
                  ? 'Every heal resolved to the same element. Replace the locator in your test.'
                  : `Heals resolved to ${detail.suggestions.length} different locators; the most common is below.`}
              </p>
              <div className="mt-3 overflow-hidden rounded-control border border-line">
                <div className="mono divide-y divide-line text-xs">
                  <div
                    className="flex gap-3 px-3 py-2"
                    style={{ background: 'color-mix(in srgb, var(--state-error) 8%, transparent)' }}
                  >
                    <span aria-hidden="true">−</span>
                    <span className="break-all">{item.selector}</span>
                  </div>
                  <div
                    className="flex gap-3 px-3 py-2"
                    style={{ background: 'color-mix(in srgb, var(--state-ok) 10%, transparent)' }}
                  >
                    <span aria-hidden="true">+</span>
                    <span className="break-all">{best.selector}</span>
                  </div>
                </div>
                <div className="border-t border-line">
                  <div className="flex items-center gap-1 border-b border-line bg-canvas px-2 py-1.5">
                    {COPY_AS.map(([l, name]) => (
                      <button
                        key={l}
                        type="button"
                        onClick={() => setLang(l)}
                        className={`h-7 whitespace-nowrap rounded px-2 text-xs font-medium transition-colors duration-150 ${
                          lang === l ? 'bg-raised text-ink' : 'text-text-muted hover:text-ink'
                        }`}
                        style={
                          lang === l
                            ? { boxShadow: 'inset 0 0 0 1px var(--line-control)' }
                            : undefined
                        }
                      >
                        {name}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => void copyWithToast(code, `the ${langName} locator`)}
                      className="ml-auto inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded px-2 text-xs font-medium text-text-secondary transition-colors duration-150 hover:bg-inset"
                    >
                      <Copy size={14} aria-hidden="true" />
                      Copy
                    </button>
                  </div>
                  <pre className="mono m-0 overflow-x-auto bg-raised px-3 py-3 text-xs leading-relaxed text-ink">
                    <code>{code}</code>
                  </pre>
                </div>
              </div>
              {detail.suggestions.length > 1 && (
                <ul className="m-0 mt-3 list-none divide-y divide-line p-0 text-xs">
                  {detail.suggestions.map((s) => (
                    <li key={s.selector} className="flex gap-3 py-2">
                      <span className="tabnum w-10 text-text-muted">
                        {Math.round(s.share * 100)}%
                      </span>
                      <span className="mono min-w-0 flex-1 break-all">{s.selector}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {detail && detail.recent.length > 0 && (
            <section>
              <h3 className="m-0 text-sm font-semibold text-ink">Recent heals</h3>
              <table className="mt-2 w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs text-text-muted">
                    <th className="py-2 font-medium">Session</th>
                    <th className="py-2 font-medium">Device</th>
                    <th className="py-2 text-right font-medium">Confidence</th>
                    <th className="py-2 text-right font-medium">When</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.recent.slice(0, 8).map((r) => (
                    <tr key={r.id} className="border-b border-line last:border-b-0">
                      <td className="mono py-2 text-xs">{r.sessionId.slice(0, 8)}</td>
                      <td className="mono py-2 text-xs text-text-secondary">
                        {r.deviceUdid.slice(0, 12)}
                      </td>
                      <td className="tabnum py-2 text-right text-text-secondary">
                        {Math.round(r.confidence * 100)}%
                      </td>
                      <td className="py-2 text-right text-xs text-text-muted">
                        {ago(r.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {detail && detail.activity.length > 0 && (
            <section>
              <h3 className="m-0 text-sm font-semibold text-ink">Activity</h3>
              <ol className="relative m-0 mt-3 list-none space-y-4 p-0 pl-5 before:absolute before:bottom-1 before:left-[3px] before:top-1 before:w-px before:bg-line">
                {detail.activity.slice(0, 8).map((a) => (
                  <li key={a.at + a.action} className="relative">
                    <span className="absolute -left-5 top-1.5 h-[7px] w-[7px] rounded-full border border-line-strong bg-raised" />
                    <div className="text-sm text-ink">
                      {a.action.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())}
                      {a.reason && <span className="text-text-secondary"> · “{a.reason}”</span>}
                    </div>
                    <div className="text-xs text-text-muted">{when(a.at)}</div>
                  </li>
                ))}
              </ol>
            </section>
          )}
          {error && <FieldError>{error}</FieldError>}
        </div>
      </div>

      {detail?.canAct && (
        <footer className="flex-none border-t border-line bg-canvas px-5 py-4">
          <input
            aria-label="Reason"
            placeholder="Reason (optional)"
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            style={{ ...compactFieldStyle, width: '100%', height: 36 }}
          />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {actions.map(([action, label], i) => (
              <Btn
                key={action}
                variant={i === 0 ? 'primary' : 'secondary'}
                disabled={busy}
                onClick={() => void act(action)}
              >
                {label}
              </Btn>
            ))}
            <span className="ml-auto text-xs text-text-muted">Verified after 3 clean builds</span>
          </div>
        </footer>
      )}
    </aside>
  );
}
