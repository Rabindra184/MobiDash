// Audit log (ADR-0014): the organisation's append-only record of who did what. Read-only.
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileDown,
  KeyRound,
  LogIn,
  Search,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  UserPlus,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Btn, EmptyState, FieldError, Skeleton, IconAlert, useEscapeToClose } from '../primitives';
import { Page, errText, sectionStyle } from './Account';
import { relTime } from '../format';
import { copyWithToast } from '../toast';
import { downloadAuditExport, fetchAuditPage } from '../api';
import type { ApiError, AuditFilter, AuditRecord } from '../api';

/** Every audited action with its sentence-case label, grouped as in the filter. */
const ACTION_GROUPS: [string, [string, string][]][] = [
  [
    'Sign-in and accounts',
    [
      ['auth.sign_in', 'Sign-in'],
      ['auth.sign_out', 'Sign-out'],
      ['auth.password_change', 'Password changed'],
      ['auth.password_reset', 'Password reset'],
      ['auth.reset_link', 'Reset link issued'],
    ],
  ],
  [
    'Keys and members',
    [
      ['api_key.create', 'API key created'],
      ['api_key.revoke', 'API key revoked'],
      ['service_account.create', 'Service account created'],
      ['service_account.update', 'Service account changed'],
      ['member.invite', 'Member invited'],
      ['member.join', 'Member joined'],
      ['member.role_change', 'Role changed'],
      ['member.remove', 'Member removed'],
    ],
  ],
  [
    'Devices and sessions',
    [
      ['session.create', 'Session started'],
      ['session.end', 'Session ended'],
      ['control.take', 'Control taken'],
      ['control.release', 'Control released'],
      ['session.device_log_view', 'Device log followed'],
      ['session.clipboard_read', 'Clipboard read'],
      ['session.inspector_attach', 'Inspector attached'],
      ['session.network_live_view', 'Network traffic followed'],
      ['build.report', 'Test report uploaded'],
      ['build.info', 'Build information set'],
      ['reservation.create', 'Reserved'],
      ['reservation.extend', 'Reservation extended'],
      ['reservation.release', 'Reservation released'],
      ['booking.create', 'Device booked'],
      ['booking.cancel', 'Booking cancelled'],
      ['booking.start', 'Booking started'],
      ['booking.delay', 'Booking late'],
      ['booking.miss', 'Booking missed'],
      ['booking.end', 'Booking ended'],
      ['sdk_lease.create', 'Lease taken'],
      ['sdk_lease.extend', 'Lease extended'],
      ['sdk_lease.release', 'Lease released'],
      ['sdk_lease.end', 'Lease ended'],
      ['selector.mark_fixed', 'Selector marked fixed'],
      ['selector.cancel_verification', 'Selector verification cancelled'],
      ['selector.mute', 'Selector muted'],
      ['selector.unmute', 'Selector unmuted'],
      ['selector.digest_sent', 'Selector Health digest sent'],
      ['lab.alert_settings', 'Lab alert settings changed'],
      ['session.network_capture', 'Session traffic captured'],
      ['device.maintenance_enter', 'Maintenance started'],
      ['device.maintenance_exit', 'Maintenance ended'],
      ['device.quarantine', 'Quarantined'],
      ['device.unquarantine', 'Quarantine cleared'],
    ],
  ],
  [
    'Nodes',
    [
      ['node_enrollment_token.create', 'Enrollment token issued'],
      ['node_enrollment_token.revoke', 'Enrollment token revoked'],
      ['node.enroll', 'Node enrolled'],
      ['node.certificate_pin', 'Node certificate pinned'],
      ['node.certificate_mismatch', 'Node certificate refused'],
    ],
  ],
  [
    'Integrations and settings',
    [
      ['webhook.create', 'Webhook created'],
      ['webhook.disable', 'Webhook turned off'],
      ['webhook.test', 'Webhook tested'],
      ['webhook.redeliver', 'Delivery sent again'],
      ['app.upload', 'App uploaded'],
      ['app.delete', 'App deleted'],
      ['team.create', 'Team created'],
      ['team.update', 'Team changed'],
      ['team.delete', 'Team deleted'],
      ['team.member_add', 'Team member added'],
      ['team.member_remove', 'Team member removed'],
      ['ai_settings.update', 'AI provider changed'],
      ['ai_settings.test', 'AI provider tested'],
      ['healing.settings_update', 'Self-healing default changed'],
      ['retention.settings_update', 'Retention changed'],
      ['artifact.retention_purge', 'Expired artifacts deleted'],
      ['stream.share', 'Stream shared'],
    ],
  ],
  [
    'Access',
    [
      ['permission.denied', 'Permission denied'],
      ['legacy.access', 'Legacy route used'],
      ['audit.export', 'Audit exported'],
      ['oauth.consent', 'Agent sign-in answered'],
      ['oauth.grant_revoke', 'Agent signed out'],
      ['oauth.refresh_reuse', 'Agent token reused'],
    ],
  ],
];
const ACTION_LABEL: Record<string, string> = Object.fromEntries(
  ACTION_GROUPS.flatMap(([, items]) => items),
);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTOR_LABEL: Record<string, string> = {
  user: 'User',
  service_account: 'Service account',
  bootstrap: 'Bootstrap key',
  node: 'Node',
};

/** The actor's kind; the Hub's own and the admin CLI's work have no id worth showing. */
const actorKind = (a: AuditRecord['actor']): { label: string; showId: boolean } => {
  if (a.type === 'system') return { label: a.id === 'cli' ? 'Admin CLI' : 'Hub', showId: false };
  if (a.type === 'anonymous') return { label: 'Anonymous', showId: false };
  return { label: ACTOR_LABEL[a.type] ?? a.type, showId: true };
};

const detailText = (r: AuditRecord): string => {
  const parts: string[] = [];
  // The key a person acted through lives here, not under Actor, so every row keeps one line.
  if (r.actor.keyId) parts.push(`via key ${r.actor.keyId.slice(0, 8)}…`);
  if (r.reason) parts.push(r.reason);
  for (const [k, v] of Object.entries(r.detail ?? {})) {
    // A value the reason already says (the permission of a denial) is not repeated.
    if (v === null || v === '' || (r.reason && r.reason.includes(String(v)))) continue;
    const text = String(v);
    parts.push(`${k} ${UUID.test(text) ? `${text.slice(0, 8)}…` : text}`);
  }
  return parts.join(' · ');
};

const ICON: Record<string, LucideIcon> = {
  auth: LogIn,
  api_key: KeyRound,
  service_account: KeyRound,
  member: UserPlus,
  session: Smartphone,
  control: Smartphone,
  reservation: Smartphone,
  sdk_lease: Smartphone,
  booking: Smartphone,
  device: Smartphone,
  permission: ShieldAlert,
  audit: FileDown,
};
const iconOf = (action: string): LucideIcon => ICON[action.split('.')[0]] ?? ShieldCheck;

type Range = '24h' | '7d' | '30d' | '90d';
const RANGE_HOURS: Record<Range, number> = { '24h': 24, '7d': 168, '30d': 720, '90d': 2160 };
const sinceOf = (r: Range) => new Date(Date.now() - RANGE_HOURS[r] * 3_600_000).toISOString();

const pad = (n: number) => String(n).padStart(2, '0');
const clock = (iso: string) => {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(new Date()) - day(d)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};
const ago = (iso: string) => relTime(Date.parse(iso));

function OutcomeWord({ o }: { o: AuditRecord['outcome'] }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] font-medium text-ink">
      <span
        aria-hidden="true"
        className="h-1.5 w-1.5 rounded-full"
        style={{ background: o === 'success' ? 'var(--state-ok)' : 'var(--state-error)' }}
      />
      {o === 'success' ? 'Succeeded' : 'Refused'}
    </span>
  );
}

function ActionIcon({ r, size = 28 }: { r: AuditRecord; size?: number }) {
  const A = iconOf(r.action);
  const bad = r.outcome === 'failure';
  return (
    <span
      className="grid flex-none place-items-center rounded-control border"
      style={{
        width: size,
        height: size,
        borderColor: bad
          ? 'color-mix(in srgb, var(--state-error) 30%, var(--line))'
          : 'var(--line)',
        background: bad
          ? 'color-mix(in srgb, var(--state-error) 8%, var(--surface-raised))'
          : 'var(--surface-inset)',
        color: bad ? 'var(--state-error-text)' : 'var(--text-secondary)',
      }}
    >
      <A size={size > 30 ? 16 : 14} strokeWidth={1.75} aria-hidden="true" />
    </span>
  );
}

const FILTER_SELECT =
  'h-8 appearance-none rounded-control border border-line-control bg-raised pl-2.5 pr-8 text-[13px] text-text-secondary outline-none transition-colors duration-150 hover:bg-inset hover:border-line-control-strong focus:border-brand';

const Chip = ({ label, onRemove }: { label: string; onRemove: () => void }) => (
  <span className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-control border border-line bg-canvas pl-2 pr-1 text-xs font-medium text-text-secondary">
    {label}
    <button
      type="button"
      aria-label={`Remove ${label}`}
      onClick={onRemove}
      className="grid h-5 w-5 place-items-center rounded text-text-muted hover:bg-inset hover:text-ink"
    >
      <X size={12} aria-hidden="true" />
    </button>
  </span>
);

type Signal = { label: string; count: string; note: string; bad?: boolean; set: () => void };

export const AuditScreen = () => {
  const [action, setAction] = useState('');
  const [outcome, setOutcome] = useState<'' | 'success' | 'failure'>('');
  const [actorId, setActorId] = useState('');
  const [q, setQ] = useState('');
  const [range, setRange] = useState<Range>('7d');
  const [rows, setRows] = useState<AuditRecord[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportErr, setExportErr] = useState<string | null>(null);
  const [open, setOpen] = useState<AuditRecord | null>(null);
  const [signals, setSignals] = useState<{
    refused: AuditRecord[];
    refusedMore: boolean;
    keys: AuditRecord[];
    keysMore: boolean;
    invites: AuditRecord[];
    invitesMore: boolean;
  } | null>(null);

  // `from` is taken once per range choice, so the request key is stable between renders.
  const from = useMemo(() => sinceOf(range), [range]);
  const filter: AuditFilter = { action, outcome, actorId: actorId.trim(), from };
  const key = JSON.stringify(filter);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await fetchAuditPage(JSON.parse(key));
      setRows(page.events);
      setNext(page.next);
    } catch (err) {
      setError(err as ApiError);
      setRows([]);
      setNext(null);
    } finally {
      setLoading(false);
    }
  }, [key]);

  useEffect(() => {
    // Typing an actor id should not query on every keystroke.
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  // The three things worth a look, counted over the chosen range (a page of 100 at most).
  useEffect(() => {
    let live = true;
    Promise.all([
      fetchAuditPage({ outcome: 'failure', from }),
      fetchAuditPage({ action: 'api_key.create', from }),
      fetchAuditPage({ action: 'member.invite', from }),
    ])
      .then(([a, b, c]) => {
        if (live)
          setSignals({
            refused: a.events,
            refusedMore: Boolean(a.next),
            keys: b.events,
            keysMore: Boolean(b.next),
            invites: c.events,
            invitesMore: Boolean(c.next),
          });
      })
      .catch(() => live && setSignals(null));
    return () => {
      live = false;
    };
  }, [from]);

  const loadMore = async () => {
    if (!next) return;
    setMore(true);
    try {
      const page = await fetchAuditPage(filter, next);
      setRows((r) => [...r, ...page.events]);
      setNext(page.next);
    } catch (err) {
      setError(err as ApiError);
    } finally {
      setMore(false);
    }
  };

  const exportAll = async () => {
    setExporting(true);
    setExportErr(null);
    try {
      await downloadAuditExport(filter);
    } catch (err) {
      setExportErr(errText(err));
    } finally {
      setExporting(false);
    }
  };

  const actionLabel = ACTION_LABEL[action];
  const filtered = Boolean(action || outcome || actorId.trim() || q.trim());
  const clear = () => {
    setAction('');
    setOutcome('');
    setActorId('');
    setQ('');
  };

  // Text search runs over the records already loaded: the Hub filters by action, actor, outcome and time only.
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter((r) =>
      `${ACTION_LABEL[r.action] ?? r.action} ${r.action} ${r.actor.id} ${r.target?.id ?? ''} ${r.ip ?? ''} ${detailText(r)}`
        .toLowerCase()
        .includes(needle),
    );
  }, [rows, q]);
  const days = useMemo(() => {
    const out: { day: string; items: AuditRecord[] }[] = [];
    for (const r of shown) {
      const day = dayLabel(r.occurredAt);
      const g = out.find((d) => d.day === day);
      if (g) g.items.push(r);
      else out.push({ day, items: [r] });
    }
    return out;
  }, [shown]);

  const top = (list: AuditRecord[]) => {
    const n = new Map<string, number>();
    for (const r of list) n.set(r.action, (n.get(r.action) ?? 0) + 1);
    const best = [...n.entries()].sort((a, b) => b[1] - a[1])[0];
    return best ? (ACTION_LABEL[best[0]] ?? best[0]) : '';
  };
  const signalList: Signal[] = signals
    ? [
        {
          label: 'Refused attempts',
          count: `${signals.refused.length}${signals.refusedMore ? '+' : ''}`,
          note: signals.refused.length ? `Mostly “${top(signals.refused)}”` : 'None in this range',
          bad: signals.refused.length > 0,
          set: () => {
            clear();
            setOutcome('failure');
          },
        },
        {
          label: 'API keys created',
          count: `${signals.keys.length}${signals.keysMore ? '+' : ''}`,
          note: signals.keys[0]
            ? `Latest ${ago(signals.keys[0].occurredAt)}`
            : 'None in this range',
          set: () => {
            clear();
            setAction('api_key.create');
          },
        },
        {
          label: 'Members invited',
          count: `${signals.invites.length}${signals.invitesMore ? '+' : ''}`,
          note: signals.invites[0]
            ? `Latest ${ago(signals.invites[0].occurredAt)}`
            : 'None in this range',
          set: () => {
            clear();
            setAction('member.invite');
          },
        },
      ]
    : [];

  if (error?.status === 403) {
    return (
      <Page title="Audit log">
        <EmptyState
          icon={IconAlert}
          title="Needs an organisation admin"
          note="Reading the audit log needs the audit:read permission, which organisation admins hold. Ask one of them for access."
        />
      </Page>
    );
  }

  return (
    <Page
      title="Audit log"
      subtitle="Who did what in this organisation. Records cannot be changed or removed."
      right={
        <>
          <div
            role="group"
            aria-label="Time range"
            className="flex h-8 items-center rounded-control bg-inset p-0.5"
          >
            {(['24h', '7d', '30d', '90d'] as const).map((r) => (
              <button
                key={r}
                type="button"
                aria-pressed={range === r}
                onClick={() => setRange(r)}
                className={`h-full whitespace-nowrap rounded px-3 text-xs font-medium transition-colors duration-150 ${
                  range === r ? 'bg-ink text-on-primary' : 'text-text-muted hover:text-ink'
                }`}
              >
                {r}
              </button>
            ))}
          </div>
          <Btn
            variant="secondary"
            size="sm"
            icon={<Download size={16} />}
            disabled={exporting}
            onClick={exportAll}
            title="Download the filtered records as NDJSON"
          >
            {exporting ? 'Exporting…' : 'Export'}
          </Btn>
        </>
      }
    >
      {signalList.length > 0 && (
        <section
          aria-label="Signals"
          className="grid overflow-hidden rounded-card border border-line bg-raised md:grid-cols-3 md:divide-x md:divide-line"
          style={sectionStyle}
        >
          {signalList.map((s, i) => (
            <button
              key={s.label}
              type="button"
              onClick={s.set}
              className={`group flex min-w-0 items-center gap-4 px-5 py-4 text-left transition-colors duration-150 hover:bg-canvas ${
                i > 0 ? 'border-t border-line md:border-t-0' : ''
              }`}
            >
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span
                    className="tabnum text-[22px] font-semibold leading-none tracking-[-0.02em]"
                    style={{ color: s.bad ? 'var(--state-error-text)' : 'var(--text-primary)' }}
                  >
                    {s.count}
                  </span>
                  <span className="truncate text-sm font-medium text-ink">{s.label}</span>
                </span>
                <span className="mt-1 block truncate text-xs text-text-muted">{s.note}</span>
              </span>
              <ChevronRight size={16} className="flex-none text-text-faint" aria-hidden="true" />
            </button>
          ))}
        </section>
      )}

      <section
        aria-label="Records"
        className="min-w-0 overflow-hidden rounded-card border border-line bg-raised"
        style={sectionStyle}
      >
        <div
          role="tablist"
          aria-label="Outcome"
          className="flex gap-1 overflow-x-auto border-b border-line px-3 sm:px-4"
        >
          {(
            [
              ['', 'All records', null],
              ['success', 'Succeeded', 'var(--state-ok)'],
              ['failure', 'Refused or failed', 'var(--state-error)'],
            ] as const
          ).map(([k, label, dot]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={outcome === k}
              onClick={() => setOutcome(k)}
              className={`flex h-11 flex-none items-center gap-2 whitespace-nowrap px-2.5 text-sm font-medium transition-colors duration-150 ${
                outcome === k ? 'text-ink' : 'text-text-muted hover:text-ink'
              }`}
              style={{
                borderBottom: `2px solid ${outcome === k ? 'var(--text-primary)' : 'transparent'}`,
                marginBottom: -1,
              }}
            >
              {dot && (
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ background: dot }}
                />
              )}
              {label}
            </button>
          ))}
        </div>

        <div
          role="search"
          aria-label="Filter audit records"
          className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-3 sm:px-4"
        >
          <label className="flex h-8 w-full items-center gap-2 rounded-control border border-line-control bg-raised px-2.5 text-text-faint focus-within:border-brand sm:w-80">
            <Search size={14} aria-hidden="true" />
            <input
              aria-label="Search loaded records"
              placeholder="Search loaded records"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-text-placeholder"
              style={{ height: 'auto', padding: 0 }}
            />
          </label>
          <span className="relative">
            <select
              value={action}
              onChange={(e) => setAction(e.target.value)}
              aria-label="Action"
              className={FILTER_SELECT}
            >
              <option value="">All actions</option>
              {ACTION_GROUPS.map(([group, items]) => (
                <optgroup key={group} label={group}>
                  {items.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <ChevronDown
              size={14}
              aria-hidden="true"
              className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted"
            />
          </span>
          {filtered && (
            <div className="flex flex-wrap items-center gap-1.5">
              {outcome && (
                <Chip
                  label={outcome === 'success' ? 'Succeeded' : 'Refused or failed'}
                  onRemove={() => setOutcome('')}
                />
              )}
              {action && <Chip label={actionLabel ?? action} onRemove={() => setAction('')} />}
              {actorId.trim() && (
                <Chip label={`Actor ${actorId.slice(0, 8)}…`} onRemove={() => setActorId('')} />
              )}
              {q.trim() && (
                <Chip
                  label={`“${q.length > 18 ? `${q.slice(0, 18)}…` : q}”`}
                  onRemove={() => setQ('')}
                />
              )}
              <button
                type="button"
                onClick={clear}
                className="whitespace-nowrap px-1.5 text-xs font-medium text-text-muted hover:text-ink"
              >
                Clear all
              </button>
            </div>
          )}
          <span className="ml-auto whitespace-nowrap text-xs text-text-muted">
            {loading ? 'Loading…' : `${shown.length}${next ? '+' : ''} shown, newest first`}
          </span>
        </div>

        {exportErr && (
          <div style={{ padding: '12px 20px', borderBottom: '1px solid var(--line)' }}>
            <FieldError>Export failed: {exportErr}</FieldError>
          </div>
        )}
        {error && (
          <div style={{ padding: '12px 20px' }}>
            <FieldError>Failed to load: {error.message}</FieldError>
          </div>
        )}
        {loading && rows.length === 0 && !error && (
          <div
            aria-busy="true"
            aria-label="Loading audit records"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
          >
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        )}
        {!loading && !error && shown.length === 0 && (
          <EmptyState
            title={filtered ? 'No records match these filters' : 'No records in this range'}
            note={
              filtered
                ? 'Clear or widen the filters to see more.'
                : 'Sign-ins, key and member changes, sessions and device changes appear here.'
            }
          />
        )}
        {shown.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table" style={{ minWidth: 900 }}>
              <thead>
                <tr>
                  <th scope="col" style={{ width: 110 }}>
                    Time
                  </th>
                  <th scope="col">Event</th>
                  <th scope="col">Actor</th>
                  <th scope="col">Target</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Address</th>
                </tr>
              </thead>
              <tbody>
                {days.map((g) => (
                  <Fragment key={g.day}>
                    <tr>
                      <td colSpan={6} className="bg-canvas px-4 py-2 text-xs">
                        <span className="font-semibold text-text-secondary">{g.day}</span>
                        <span className="ml-2 text-text-muted">
                          {g.items.length} {g.items.length === 1 ? 'record' : 'records'}
                        </span>
                      </td>
                    </tr>
                    {g.items.map((r) => {
                      const a = actorKind(r.actor);
                      const sum = detailText(r);
                      return (
                        <tr
                          key={r.id}
                          onClick={() => setOpen(r)}
                          style={{
                            cursor: 'pointer',
                            background: open?.id === r.id ? 'var(--brand-soft)' : undefined,
                          }}
                        >
                          <td style={{ whiteSpace: 'nowrap' }}>
                            <div
                              className="mono tabnum text-xs text-text-secondary"
                              title={r.occurredAt}
                            >
                              {clock(r.occurredAt)}
                            </div>
                            <div className="text-xs text-text-muted">{ago(r.occurredAt)}</div>
                          </td>
                          <td style={{ maxWidth: 340 }}>
                            <div className="flex min-w-0 items-center gap-2.5">
                              <ActionIcon r={r} />
                              <span className="min-w-0">
                                <span
                                  className="block truncate font-medium text-ink"
                                  title={r.action}
                                >
                                  {ACTION_LABEL[r.action] ?? r.action}
                                </span>
                                {sum && (
                                  <span
                                    className="block truncate text-xs text-text-muted"
                                    title={sum}
                                  >
                                    {sum}
                                  </span>
                                )}
                              </span>
                            </div>
                          </td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            <div className="text-ink">{a.label}</div>
                            {a.showId && (
                              <div className="mono text-xs text-text-muted" title={r.actor.id}>
                                {r.actor.id.slice(0, 8)}…
                              </div>
                            )}
                          </td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            {r.target ? (
                              <>
                                <div className="text-xs text-text-muted">
                                  {r.target.type.replace('_', ' ')}
                                </div>
                                <div
                                  className="mono text-xs text-text-secondary"
                                  title={r.target.id}
                                >
                                  {r.target.id.length > 14
                                    ? `${r.target.id.slice(0, 8)}…`
                                    : r.target.id}
                                </div>
                              </>
                            ) : (
                              <span className="text-text-muted">—</span>
                            )}
                          </td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            <OutcomeWord o={r.outcome} />
                          </td>
                          <td
                            className="mono text-xs text-text-secondary"
                            style={{ whiteSpace: 'nowrap' }}
                          >
                            {r.ip ? (
                              r.ip.replace(/^::ffff:/, '')
                            ) : (
                              <span className="font-sans text-text-muted">Internal</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {shown.length > 0 && (
          <div className="flex items-center justify-between gap-3 border-t border-line px-4 py-2.5 text-xs text-text-muted">
            <span className="tabnum">
              Showing {shown.length}
              {next ? ' so far' : ''}
            </span>
            {next && (
              <Btn variant="secondary" size="sm" disabled={more} onClick={loadMore}>
                {more ? 'Loading…' : 'Load older records'}
              </Btn>
            )}
          </div>
        )}
      </section>
      {open && (
        <RecordDrawer
          r={open}
          onClose={() => setOpen(null)}
          onActor={(id) => {
            setActorId(id);
            setOpen(null);
          }}
        />
      )}
    </Page>
  );
};

function KV({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-3 px-3 py-2.5">
      <dt className="text-xs text-text-muted">{k}</dt>
      <dd className="m-0 min-w-0 text-[13px]">{children}</dd>
    </div>
  );
}

function RecordDrawer({
  r,
  onClose,
  onActor,
}: {
  r: AuditRecord;
  onClose: () => void;
  onActor: (id: string) => void;
}) {
  const [raw, setRaw] = useState(false);
  useEscapeToClose(onClose);
  const a = actorKind(r.actor);
  const json = JSON.stringify(r, null, 2);
  const fields = Object.entries(r.detail ?? {}).filter(([, v]) => v !== null && v !== '');

  return (
    <aside
      aria-label="Audit record"
      className="fixed bottom-0 right-0 top-14 z-30 flex w-full flex-col overflow-hidden border-l border-line bg-raised sm:w-[520px]"
      style={{ boxShadow: 'var(--shadow-menu)' }}
    >
      <header className="flex-none border-b border-line px-5 pb-5 pt-5">
        <div className="flex items-start gap-3">
          <ActionIcon r={r} size={36} />
          <div className="min-w-0 flex-1">
            <h2 className="m-0 text-[17px] font-semibold leading-6 text-ink">
              {ACTION_LABEL[r.action] ?? r.action}
            </h2>
            <div className="mono text-xs text-text-muted">{r.action}</div>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="grid h-8 w-8 flex-none place-items-center rounded-control text-text-secondary hover:bg-inset"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-[13px]">
          <OutcomeWord o={r.outcome} />
          <span className="text-text-muted">
            {dayLabel(r.occurredAt)} at {clock(r.occurredAt)}
          </span>
        </div>
        {r.reason && (
          <div
            className="mt-3 flex gap-2.5 rounded-control px-3 py-2.5 text-[13px] text-ink"
            style={{
              background: 'color-mix(in srgb, var(--state-error) 8%, var(--surface-raised))',
            }}
          >
            <ShieldAlert
              size={16}
              className="mt-0.5 flex-none"
              style={{ color: 'var(--state-error-text)' }}
              aria-hidden="true"
            />
            {r.reason}
          </div>
        )}
      </header>
      <div className="flex-1 overflow-y-auto">
        <section className="px-5 py-5">
          <h3 className="m-0 mb-3 text-sm font-semibold text-ink">Actor</h3>
          <dl className="m-0 divide-y divide-line rounded-control border border-line">
            <KV k="Kind">
              {a.label}
              {a.showId && (
                <button
                  type="button"
                  onClick={() => onActor(r.actor.id)}
                  className="mt-1 block text-xs font-medium text-brand-ink hover:underline"
                >
                  Show only this actor
                </button>
              )}
            </KV>
            {a.showId && (
              <KV k="Actor id">
                <span className="mono break-all text-xs">{r.actor.id}</span>
              </KV>
            )}
            {r.actor.keyId && (
              <KV k="Through key">
                <span className="mono break-all text-xs">{r.actor.keyId}</span>
              </KV>
            )}
          </dl>
        </section>
        <section className="px-5 pb-5">
          <h3 className="m-0 mb-3 text-sm font-semibold text-ink">Context</h3>
          <dl className="m-0 divide-y divide-line rounded-control border border-line">
            <KV k="Target">
              {r.target ? (
                <>
                  {r.target.type.replace('_', ' ')}{' '}
                  <span className="mono break-all text-xs text-text-secondary">{r.target.id}</span>
                </>
              ) : (
                <span className="text-text-muted">None</span>
              )}
            </KV>
            <KV k="IP address">
              <span className="mono text-xs">
                {r.ip ? r.ip.replace(/^::ffff:/, '') : 'Internal'}
              </span>
            </KV>
            <KV k="Time">
              <span className="mono text-xs">{r.occurredAt}</span>
            </KV>
            {fields.map(([k, v]) => (
              <KV key={k} k={k}>
                <span className="mono break-all text-xs">{String(v)}</span>
              </KV>
            ))}
            <KV k="Record">
              <span className="mono break-all text-xs text-text-muted">{r.id}</span>
            </KV>
          </dl>
        </section>
        <div className="px-5 pb-6">
          <div className="overflow-hidden rounded-control border border-line">
            <div className="flex items-center justify-between bg-canvas px-3 py-2">
              <button
                type="button"
                onClick={() => setRaw(!raw)}
                aria-expanded={raw}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary hover:text-ink"
              >
                <ChevronRight
                  size={14}
                  aria-hidden="true"
                  className={`transition-transform duration-150 ${raw ? 'rotate-90' : ''}`}
                />
                Raw record
              </button>
              <button
                type="button"
                onClick={() => void copyWithToast(json, 'the record')}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary hover:text-ink"
              >
                <Copy size={14} aria-hidden="true" />
                Copy JSON
              </button>
            </div>
            {raw && (
              <pre className="mono m-0 max-h-72 overflow-auto border-t border-line bg-raised p-3 text-xs leading-relaxed">
                {json}
              </pre>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
