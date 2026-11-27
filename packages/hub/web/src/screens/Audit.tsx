// Audit log (ADR-0014): the organisation's append-only record of who did what. Read-only.
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Btn,
  EmptyState,
  FieldError,
  Panel,
  Skeleton,
  Status,
  IconAlert,
  IconDownload,
} from '../primitives';
import { Page, errText, fieldStyle, sectionStyle } from './Account';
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
      ['reservation.create', 'Reserved'],
      ['reservation.extend', 'Reservation extended'],
      ['reservation.release', 'Reservation released'],
      ['sdk_lease.create', 'Lease taken'],
      ['sdk_lease.extend', 'Lease extended'],
      ['sdk_lease.release', 'Lease released'],
      ['sdk_lease.end', 'Lease ended'],
      ['selector.mark_fixed', 'Selector marked fixed'],
      ['selector.cancel_verification', 'Selector verification cancelled'],
      ['selector.mute', 'Selector muted'],
      ['selector.unmute', 'Selector unmuted'],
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
    'Access',
    [
      ['permission.denied', 'Permission denied'],
      ['legacy.access', 'Legacy route used'],
      ['audit.export', 'Audit exported'],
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

const fmtTime = (iso: string): string => {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}:${pad(d.getSeconds())}`;
};

/** A local date (yyyy-mm-dd) as the ISO start of that day; `nextDay` for an exclusive end. */
const dayStart = (day: string, nextDay = false): string | undefined => {
  if (!day) return undefined;
  const d = new Date(`${day}T00:00:00`);
  if (nextDay) d.setDate(d.getDate() + 1);
  return d.toISOString();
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

/** A filter control with its label beside it: one 32px row for the whole bar. */
const InlineFilter = ({ label, children }: { label: string; children: ReactNode }) => (
  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{label}</span>
    {children}
  </label>
);
const filterStyle = { ...fieldStyle, height: 32, padding: '0 8px', fontSize: 13 };

/** An identifier cut to 8 characters on one line (a UUID's first block); the whole of it is the tooltip. */
const Short = ({ children }: { children: string }) => (
  <span className="mono" title={children}>
    {children.length > 10 ? `${children.slice(0, 8)}…` : children}
  </span>
);

/** An IPv4 address whole (its last digits matter); only a long IPv6 one is cut. */
const Address = ({ ip }: { ip: string }) =>
  ip.length <= 15 ? <span className="mono">{ip}</span> : <Short>{ip}</Short>;

/** Details on one line; "More" opens the rest, by click or keyboard (not hover alone). */
function Detail({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (!text) return <>—</>;
  // The column is only as wide as the table leaves it, so anything past a short phrase may be cut.
  const long = text.length > 30;
  return (
    <span style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
      <span
        title={open ? undefined : text}
        style={
          open
            ? { overflowWrap: 'anywhere' }
            : { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }
        }
      >
        {text}
      </span>
      {long && (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="hover:underline"
          style={{ color: 'var(--text-primary)', flex: 'none', fontSize: 12 }}
        >
          {open ? 'Less' : 'More'}
        </button>
      )}
    </span>
  );
}

export const AuditScreen = () => {
  const [action, setAction] = useState('');
  const [outcome, setOutcome] = useState<'' | 'success' | 'failure'>('');
  const [actorId, setActorId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [rows, setRows] = useState<AuditRecord[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportErr, setExportErr] = useState<string | null>(null);

  const filter: AuditFilter = {
    action,
    outcome,
    actorId: actorId.trim(),
    from: dayStart(from),
    to: dayStart(to, true),
  };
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

  const filtered = Boolean(action || outcome || actorId.trim() || from || to);
  const clear = () => {
    setAction('');
    setOutcome('');
    setActorId('');
    setFrom('');
    setTo('');
  };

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
    >
      <Panel
        title="Records"
        subtitle={loading ? 'Loading…' : `${rows.length}${next ? '+' : ''} shown, newest first`}
        style={sectionStyle}
        noPad
        right={
          <Btn
            variant="secondary"
            size="sm"
            icon={<IconDownload size={16} />}
            disabled={exporting}
            onClick={exportAll}
            title="Download the filtered records as NDJSON"
          >
            {exporting ? 'Exporting…' : 'Export'}
          </Btn>
        }
      >
        <div
          role="search"
          aria-label="Filter audit records"
          style={{
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            flexWrap: 'wrap',
            padding: '10px 16px',
            borderBottom: '1px solid var(--line)',
          }}
        >
          <InlineFilter label="Action">
            <select value={action} onChange={(e) => setAction(e.target.value)} style={filterStyle}>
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
          </InlineFilter>
          <InlineFilter label="Outcome">
            <select
              value={outcome}
              onChange={(e) => setOutcome(e.target.value as typeof outcome)}
              style={filterStyle}
            >
              <option value="">Any</option>
              <option value="success">Succeeded</option>
              <option value="failure">Refused or failed</option>
            </select>
          </InlineFilter>
          <InlineFilter label="Actor">
            <input
              value={actorId}
              onChange={(e) => setActorId(e.target.value)}
              placeholder="user or service account id"
              className="mono"
              style={{ ...filterStyle, width: 220 }}
            />
          </InlineFilter>
          <InlineFilter label="From">
            <input
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              style={filterStyle}
            />
          </InlineFilter>
          <InlineFilter label="To">
            <input
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              style={filterStyle}
            />
          </InlineFilter>
          {filtered && (
            <Btn variant="ghost" size="sm" onClick={clear}>
              Clear filters
            </Btn>
          )}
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
        {!loading && !error && rows.length === 0 && (
          <EmptyState
            title={filtered ? 'No records match these filters' : 'No records yet'}
            note={
              filtered
                ? 'Clear or widen the filters to see more.'
                : 'Sign-ins, key and member changes, sessions and device changes appear here.'
            }
          />
        )}
        {rows.length > 0 && <AuditTable rows={rows} onActor={setActorId} />}
        {next && (
          <div style={{ padding: 16, display: 'flex', justifyContent: 'center' }}>
            <Btn variant="secondary" disabled={more} onClick={loadMore}>
              {more ? 'Loading…' : 'Load older records'}
            </Btn>
          </div>
        )}
      </Panel>
    </Page>
  );
};

function AuditTable({
  rows,
  onActor,
}: {
  rows: AuditRecord[];
  /** Filters the log to one actor. */
  onActor: (id: string) => void;
}) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="ds-table">
        <thead>
          <tr>
            <th scope="col" style={{ width: 150 }}>
              Time
            </th>
            <th scope="col">Action</th>
            <th scope="col">Actor</th>
            <th scope="col">Target</th>
            <th scope="col">Outcome</th>
            <th scope="col">Address</th>
            {/* Details takes the width that is left (at least 120px), cut with "More". */}
            <th scope="col" style={{ width: '100%', minWidth: 120 }}>
              Details
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td style={{ whiteSpace: 'nowrap' }}>
                <span className="mono tabnum" title={r.occurredAt} style={{ fontSize: 12 }}>
                  {fmtTime(r.occurredAt)}
                </span>
              </td>
              <td style={{ whiteSpace: 'nowrap' }}>
                <span style={{ color: 'var(--text-primary)' }} title={r.action}>
                  {ACTION_LABEL[r.action] ?? r.action}
                </span>
              </td>
              <td style={{ whiteSpace: 'nowrap' }}>
                {actorKind(r.actor).label}
                {actorKind(r.actor).showId && (
                  <span style={{ fontSize: 12, marginLeft: 6 }}>
                    <button
                      type="button"
                      onClick={() => onActor(r.actor.id)}
                      title={`Show only ${r.actor.id}`}
                      className="hover:underline"
                      style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer' }}
                    >
                      <Short>{r.actor.id}</Short>
                    </button>
                  </span>
                )}
              </td>
              <td>
                {r.target ? (
                  <span style={{ whiteSpace: 'nowrap' }}>
                    {r.target.type.replace('_', ' ')}{' '}
                    <span style={{ fontSize: 12 }}>
                      <Short>{r.target.id}</Short>
                    </span>
                  </span>
                ) : (
                  '—'
                )}
              </td>
              <td style={{ whiteSpace: 'nowrap' }}>
                {r.outcome === 'success' ? (
                  <Status tone="ok" size="sm">
                    Succeeded
                  </Status>
                ) : (
                  <Status tone="error" size="sm">
                    Refused
                  </Status>
                )}
              </td>
              <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                {r.ip ? <Address ip={r.ip.replace(/^::ffff:/, '')} /> : '—'}
              </td>
              <td
                style={{
                  fontSize: 12,
                  lineHeight: '16px',
                  color: 'var(--text-secondary)',
                  maxWidth: 0,
                  minWidth: 120,
                }}
              >
                <Detail text={detailText(r)} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
