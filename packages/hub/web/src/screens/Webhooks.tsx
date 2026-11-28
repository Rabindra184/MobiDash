// Webhooks of this organisation (v1, ADR-0028): list, add, change, turn on or off, test, rotate
// the signing secret, delete, and read one webhook's deliveries. Needs `webhooks:manage`.
// A webhook's address and its signing secret are secrets: the Hub shows the address as
// `scheme://host/…` and the secret once, and this screen keeps neither anywhere but its state.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import {
  Btn,
  Dialog,
  EmptyState,
  ErrorBanner,
  Field,
  FieldError,
  IconAlert,
  IconMore,
  IconPlus,
  IconRefresh,
  Menu,
  Skeleton,
  Status,
  StatusDot,
  Toggle,
  controlStyle,
} from '../primitives';
import { ChevronDown, ChevronRight, Copy, Search, X } from 'lucide-react';
import { useResource, type ApiError } from '../api';
import { relTime } from '../format';
import { copyWithToast } from '../toast';
import {
  createV1Webhook,
  deleteV1Webhook,
  fetchDeliveries,
  fetchV1Webhooks,
  fetchWebhookEvents,
  plainFailure,
  redeliver,
  rotateWebhookSecret,
  testV1Webhook,
  updateV1Webhook,
} from '../adminApi';
import {
  FORMATS,
  MAX_NAME,
  canRedeliver,
  createBody,
  deliveryResponse,
  deliveryStatus,
  emptyForm,
  errorWords,
  bodyLabel,
  formOf,
  formProblems,
  hasProblems,
  patchBody,
  templateFields,
  testSummary,
  webhookStatus,
  type DeliveryView,
  type WebhookEventInfo,
  type WebhookForm,
  type WebhookView,
} from '../webhookModel';
import { useMe } from '../LoginGate';
import { Page, RevealOnce, fmtDate, sectionStyle } from './Account';

const caption: CSSProperties = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' };
const body: CSSProperties = { fontSize: 14, lineHeight: '20px', color: 'var(--text-secondary)' };
const strong: CSSProperties = { color: 'var(--text-primary)', fontWeight: 500 };

type Notice = { tone: 'ok' | 'error'; text: string } | null;
type Open =
  | { kind: 'create' }
  | { kind: 'edit'; webhook: WebhookView }
  | { kind: 'off'; webhook: WebhookView }
  | { kind: 'rotate'; webhook: WebhookView }
  | { kind: 'delete'; webhook: WebhookView }
  | null;

const statusOf = (err: unknown): number | undefined => (err as ApiError | null)?.status;

/** A failed action in words; a 404 means someone else deleted the webhook meanwhile. */
const actionFailure = (err: unknown): string =>
  statusOf(err) === 404 ? 'That webhook no longer exists.' : plainFailure(err, 'webhooks');

export const WebhooksScreen = () => {
  const { me, can } = useMe();
  const allowed = can('webhooks:manage');
  const {
    data: webhooks,
    loading,
    error,
    refetch,
  } = useResource(fetchV1Webhooks, { enabled: allowed, pollMs: 10_000 });
  const {
    data: events,
    error: eventsError,
    refetch: refetchEvents,
  } = useResource(fetchWebhookEvents, { enabled: allowed, pollMs: 0 });
  const [open, setOpen] = useState<Open>(null);
  // A signing secret just created or rotated: shown once, dropped when its dialog closes.
  const [secret, setSecret] = useState<{ title: string; value: string } | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const selected = webhooks.find((w) => w.id === selectedId) ?? null;
  const [filter, setFilter] = useState<'all' | 'attention' | 'off'>('all');
  const [q, setQ] = useState('');
  const [catalog, setCatalog] = useState(false);
  const needsAttention = (w: WebhookView) =>
    webhookStatus(w).tone !== 'ok' && w.active ? true : !w.active && w.disabledReason === 'failing';
  const flagged = webhooks.filter(needsAttention);
  const counts = {
    all: webhooks.length,
    attention: flagged.length,
    off: webhooks.filter((w) => !w.active).length,
  };
  const rows = webhooks.filter(
    (w) =>
      (filter === 'all' || (filter === 'attention' ? needsAttention(w) : !w.active)) &&
      `${w.name} ${w.url} ${w.events.join(' ')}`.toLowerCase().includes(q.trim().toLowerCase()),
  );
  const waiting = webhooks.reduce((n, w) => n + w.backlog.waiting, 0);
  const lastOk = webhooks.reduce<{ at: string; name: string } | null>(
    (best, w) =>
      w.health.lastSuccessAt && (!best || w.health.lastSuccessAt > best.at)
        ? { at: w.health.lastSuccessAt, name: w.name }
        : best,
    null,
  );

  if (!allowed) {
    return (
      <div style={{ flex: 1, display: 'grid', placeItems: 'center' }}>
        <EmptyState
          icon={IconAlert}
          title="Needs an organisation administrator"
          note="A webhook’s address is a credential of the service it posts to, so only administrators of this organisation manage webhooks."
        />
      </div>
    );
  }

  const act = async (w: WebhookView, fn: () => Promise<Notice>) => {
    setBusyId(w.id);
    setNotice(null);
    try {
      setNotice(await fn());
    } catch (err) {
      setNotice({ tone: 'error', text: actionFailure(err) });
    } finally {
      setBusyId(null);
      refetch();
    }
  };

  const turnOn = (w: WebhookView) =>
    act(w, async () => {
      await updateV1Webhook(w.id, { active: true });
      return { tone: 'ok', text: `${w.name} is on. It starts with nothing queued.` };
    });

  const sendTest = (w: WebhookView) =>
    act(w, async () => {
      const result = testSummary(w.name, await testV1Webhook(w.id));
      return { tone: result.ok ? 'ok' : 'error', text: result.text };
    });

  const missing = statusOf(error) === 404;

  return (
    <Page
      title="Webhooks"
      subtitle={`Device, session and lab events of ${me.organization?.name ?? 'this organisation'}, signed and posted to your services.`}
      right={
        <>
          <Btn type="button" variant="outline" size="sm" onClick={() => setCatalog(true)}>
            Event catalog
          </Btn>
          <Btn
            type="button"
            variant="primary"
            size="sm"
            icon={<IconPlus size={16} />}
            disabled={missing}
            onClick={() => {
              setNotice(null);
              setOpen({ kind: 'create' });
            }}
          >
            New webhook
          </Btn>
        </>
      }
    >
      {error &&
        (missing ? (
          <ErrorBanner
            title="Webhooks are not available"
            error="This Hub answered 404 for its webhook routes: it is not running the v1 path."
          />
        ) : (
          <ErrorBanner
            title="Could not load webhooks"
            error={plainFailure(error, 'webhooks')}
            onRetry={refetch}
          />
        ))}
      {notice && !selected && (
        <div>
          {notice.tone === 'ok' ? (
            <Status tone="ok" size="sm">
              {notice.text}
            </Status>
          ) : (
            <FieldError style={{ fontSize: 14, lineHeight: '20px' }}>{notice.text}</FieldError>
          )}
        </div>
      )}

      {webhooks.length > 0 && (
        <section
          aria-label="Overview"
          className="grid overflow-hidden rounded-card border border-line bg-raised lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]"
          style={sectionStyle}
        >
          <dl className="m-0 grid grid-cols-2 gap-y-6 p-5">
            {[
              [
                'Endpoints on',
                String(webhooks.filter((w) => w.active).length),
                `of ${webhooks.length}`,
              ],
              ['Waiting to send', String(waiting), waiting === 1 ? 'event' : 'events'],
              [
                'Need attention',
                String(flagged.length),
                flagged.length ? 'failing or off' : 'all delivering',
              ],
              [
                'Last delivered',
                lastOk ? ago(lastOk.at) : '—',
                lastOk ? lastOk.name : 'nothing yet',
              ],
            ].map(([k, v, n]) => (
              <div key={k}>
                <dt className="text-xs text-text-muted">{k}</dt>
                <dd className="m-0 mt-1 flex flex-wrap items-baseline gap-x-2">
                  <span className="tabnum text-[28px] font-semibold leading-9 tracking-[-0.02em] text-ink">
                    {v}
                  </span>
                  <span className="text-xs text-text-muted">{n}</span>
                </dd>
              </div>
            ))}
          </dl>
          <div className="flex min-w-0 flex-col border-t border-line bg-canvas lg:border-l lg:border-t-0">
            <div className="flex items-baseline justify-between gap-3 px-5 pb-2 pt-5">
              <h2 className="m-0 text-sm font-semibold text-ink">Needs attention</h2>
              <span className="text-xs text-text-muted">
                {flagged.length} of {webhooks.length}
              </span>
            </div>
            {flagged.length === 0 ? (
              <div className="flex flex-1 items-center gap-2 px-5 pb-5 text-sm text-text-secondary">
                <StatusDot color="var(--state-ok)" />
                Every endpoint is delivering.
              </div>
            ) : (
              <ul className="m-0 flex-1 list-none px-2 pb-2">
                {flagged.map((w) => {
                  const s = webhookStatus(w);
                  return (
                    <li key={w.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedId(w.id)}
                        className="group flex w-full items-center gap-3 rounded-control px-3 py-2.5 text-left transition-colors duration-150 hover:bg-raised"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-ink">
                            {w.name}
                          </span>
                          <Status tone={s.tone} size="sm">
                            {s.label}
                            {s.detail ? ` · ${s.detail}` : ''}
                          </Status>
                        </span>
                        <span className="text-right">
                          <span className="tabnum block text-sm font-semibold text-ink">
                            {w.backlog.waiting}
                          </span>
                          <span className="block text-[11px] text-text-muted">waiting</span>
                        </span>
                        <ChevronRight size={16} className="text-text-faint" aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="border-t border-line px-5 py-3 text-xs text-text-muted">
              After 72 hours of failures the Hub turns an endpoint off.
            </div>
          </div>
        </section>
      )}

      <section
        aria-label="Endpoints"
        className="min-w-0 overflow-hidden rounded-card border border-line bg-raised"
        style={sectionStyle}
      >
        <div className="flex flex-wrap items-center gap-x-3 border-b border-line px-3 sm:px-4">
          <div
            role="tablist"
            aria-label="Show"
            className="-mb-px flex flex-1 gap-1 overflow-x-auto"
          >
            {(
              [
                ['all', 'All endpoints'],
                ['attention', 'Needs attention'],
                ['off', 'Off'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={filter === k}
                onClick={() => setFilter(k)}
                className={`flex h-11 flex-none items-center gap-2 whitespace-nowrap px-2.5 text-sm font-medium transition-colors duration-150 ${filter === k ? 'text-ink' : 'text-text-muted hover:text-ink'}`}
                style={{
                  borderBottom: `2px solid ${filter === k ? 'var(--text-primary)' : 'transparent'}`,
                  marginBottom: -1,
                }}
              >
                {label}
                <span className="tabnum text-xs text-text-muted">{counts[k]}</span>
              </button>
            ))}
          </div>
          <label className="my-2 flex h-8 w-full items-center gap-2 rounded-control border border-line bg-raised px-2.5 text-text-faint focus-within:border-brand sm:w-72">
            <Search size={14} aria-hidden="true" />
            <input
              aria-label="Search webhooks"
              placeholder="Search name, address or event"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-text-faint"
              style={{ height: 'auto', padding: 0 }}
            />
          </label>
        </div>
        {loading && webhooks.length === 0 ? (
          <div
            aria-busy="true"
            aria-label="Loading webhooks"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
          >
            {[0, 1].map((i) => (
              <Skeleton key={i} height={40} />
            ))}
          </div>
        ) : webhooks.length === 0 ? (
          !error && (
            <EmptyState
              icon={IconPlus}
              title="No webhooks yet"
              note="Add one to have device, session and lab events posted to a service of yours, or to a Slack channel."
              action={
                <Btn
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setOpen({ kind: 'create' })}
                >
                  New webhook
                </Btn>
              }
            />
          )
        ) : rows.length === 0 ? (
          <EmptyState compact title="No webhooks match" note="Change the tab or the search." />
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table" style={{ minWidth: 860 }}>
              <thead>
                <tr>
                  <th scope="col">Endpoint</th>
                  <th scope="col">Status</th>
                  <th scope="col">Events</th>
                  <th scope="col">Last delivered</th>
                  <th scope="col" className="num">
                    Waiting
                  </th>
                  <th scope="col">On</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((w) => {
                  const status = webhookStatus(w);
                  const busy = busyId === w.id;
                  return (
                    <tr
                      key={w.id}
                      onClick={() => setSelectedId(w.id)}
                      style={{
                        cursor: 'pointer',
                        background: w.id === selectedId ? 'var(--brand-soft)' : undefined,
                      }}
                    >
                      <td style={{ minWidth: 220, maxWidth: 320 }}>
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate font-medium text-ink">{w.name}</span>
                          <span className="flex-none rounded border border-line bg-inset px-1.5 text-[11px] font-medium text-text-secondary">
                            {bodyLabel(w)}
                          </span>
                        </div>
                        <div className="mono truncate text-xs text-text-muted" title={w.url}>
                          {w.url}
                        </div>
                      </td>
                      <td style={{ minWidth: 150 }}>
                        <Status tone={status.tone} size="sm">
                          {status.label}
                        </Status>
                        {status.detail && <div style={caption}>{status.detail}</div>}
                        {w.health.lastFailureAt && status.tone !== 'ok' && (
                          <div style={caption}>last failed {ago(w.health.lastFailureAt)}</div>
                        )}
                      </td>
                      <td style={{ maxWidth: 240 }}>
                        <div className="flex min-w-0 items-center gap-1">
                          <span className="mono truncate rounded border border-line bg-canvas px-1.5 text-[11.5px] text-text-secondary">
                            {w.events[0] ?? '—'}
                          </span>
                          {w.events.length > 1 && (
                            <span className="flex-none px-1 text-xs text-text-muted">
                              +{w.events.length - 1}
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{ago(w.health.lastSuccessAt)}</td>
                      <td className="num">
                        <span className={w.backlog.full ? 'font-semibold' : undefined}>
                          {w.backlog.waiting}
                        </span>
                        {w.backlog.full && (
                          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                            <Status tone="warn" size="sm">
                              Queue full
                            </Status>
                          </div>
                        )}
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <Toggle
                          checked={w.active}
                          disabled={busy}
                          onChange={(next) => {
                            if (next) void turnOn(w);
                            else setOpen({ kind: 'off', webhook: w });
                          }}
                          title={w.active ? `Turn ${w.name} off` : `Turn ${w.name} on`}
                        />
                      </td>
                      <td className="actions" onClick={(e) => e.stopPropagation()}>
                        <Menu
                          label={`Actions for ${w.name}`}
                          icon={<IconMore size={16} />}
                          items={[
                            { label: 'Deliveries', onSelect: () => setSelectedId(w.id) },
                            {
                              label: 'Send test',
                              disabled: busy,
                              onSelect: () => void sendTest(w),
                            },
                            {
                              label: 'Edit',
                              onSelect: () => setOpen({ kind: 'edit', webhook: w }),
                            },
                            {
                              label: 'Rotate secret',
                              onSelect: () => setOpen({ kind: 'rotate', webhook: w }),
                            },
                            {
                              label: 'Delete',
                              danger: true,
                              onSelect: () => setOpen({ kind: 'delete', webhook: w }),
                            },
                          ]}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {webhooks.length > 0 && (
          <div className="flex items-center justify-between gap-3 border-t border-line px-4 py-2.5 text-xs text-text-muted">
            <span className="tabnum">
              Showing {rows.length} of {webhooks.length}
            </span>
            <span className="hidden sm:inline">
              Requests are signed in the{' '}
              <span className="mono text-text-secondary">X-Xenon-Signature</span> header
            </span>
          </div>
        )}
      </section>

      {selected && (
        <WebhookDrawer
          key={selected.id}
          webhook={selected}
          busy={busyId === selected.id}
          notice={notice}
          onClose={() => setSelectedId(null)}
          onGone={() => {
            setSelectedId(null);
            refetch();
          }}
          onTest={() => void sendTest(selected)}
          onEdit={() => setOpen({ kind: 'edit', webhook: selected })}
          onRotate={() => setOpen({ kind: 'rotate', webhook: selected })}
          onDelete={() => setOpen({ kind: 'delete', webhook: selected })}
        />
      )}
      {catalog && (
        <EventCatalog
          events={events}
          error={eventsError}
          onRetry={refetchEvents}
          onClose={() => setCatalog(false)}
        />
      )}

      {(open?.kind === 'create' || open?.kind === 'edit') && (
        <WebhookFormDialog
          webhook={open.kind === 'edit' ? open.webhook : null}
          events={events}
          eventsError={eventsError}
          onLoadEvents={refetchEvents}
          onClose={() => setOpen(null)}
          onSaved={(saved, createdSecret) => {
            setOpen(null);
            refetch();
            if (createdSecret) {
              setSecret({ title: `Signing secret of ${saved.name}`, value: createdSecret });
            } else {
              setNotice({ tone: 'ok', text: `${saved.name} saved` });
            }
          }}
        />
      )}
      {open?.kind === 'off' && (
        <ConfirmDialog
          title="Turn webhook off?"
          confirm="Turn off"
          busyLabel="Turning off…"
          onClose={() => setOpen(null)}
          run={() => updateV1Webhook(open.webhook.id, { active: false })}
          onDone={() => {
            setNotice({ tone: 'ok', text: `${open.webhook.name} is off` });
            setOpen(null);
            refetch();
          }}
        >
          No event is sent to <span style={strong}>{open.webhook.name}</span> while it is off.
          {open.webhook.backlog.waiting > 0
            ? ` The ${open.webhook.backlog.waiting} waiting ${open.webhook.backlog.waiting === 1 ? 'delivery is' : 'deliveries are'} given up, `
            : ' Anything still queued is given up, '}
          and events from while it is off are not sent later.
        </ConfirmDialog>
      )}
      {open?.kind === 'rotate' && (
        <ConfirmDialog
          title="Rotate signing secret?"
          confirm="Rotate secret"
          busyLabel="Rotating…"
          onClose={() => setOpen(null)}
          run={() => rotateWebhookSecret(open.webhook.id)}
          onDone={(rotated) => {
            setSecret({
              title: `New signing secret of ${open.webhook.name}`,
              value: rotated.secret,
            });
            setOpen(null);
          }}
        >
          Deliveries to <span style={strong}>{open.webhook.name}</span> are signed with the new
          secret at once. A receiver that still checks the old one will refuse them until it is
          updated.
        </ConfirmDialog>
      )}
      {open?.kind === 'delete' && (
        <ConfirmDialog
          title="Delete webhook?"
          confirm="Delete webhook"
          busyLabel="Deleting…"
          onClose={() => setOpen(null)}
          run={() => deleteV1Webhook(open.webhook.id)}
          onDone={() => {
            setNotice({ tone: 'ok', text: `${open.webhook.name} deleted` });
            if (selectedId === open.webhook.id) setSelectedId(null);
            setOpen(null);
            refetch();
          }}
        >
          Events stop going to <span style={strong}>{open.webhook.name}</span> (
          <span className="mono">{open.webhook.url}</span>) and its delivery records are deleted
          with it. This cannot be undone.
        </ConfirmDialog>
      )}
      {secret && (
        // `busy`: only Done closes it, so a stray click cannot lose a secret shown once.
        <Dialog title="Signing secret" width={600} onClose={() => setSecret(null)} busy>
          <RevealOnce
            title={secret.title}
            value={secret.value}
            note="Copy it now: it is not shown again. Rotate the secret if it is lost."
            onDone={() => setSecret(null)}
          />
          <div style={body}>
            Every delivery carries{' '}
            <span className="mono">
              X-Xenon-Signature: t=&lt;unix seconds&gt;,v1=&lt;hex HMAC-SHA256(secret,
              &quot;&lt;t&gt;.&lt;body&gt;&quot;)&gt;
            </span>
            . Check it in your receiver before trusting the body.
          </div>
        </Dialog>
      )}
    </Page>
  );
};

/** A confirming dialog around one request; the filled red button appears only here. */
function ConfirmDialog<T>({
  title,
  confirm,
  busyLabel,
  children,
  run,
  onDone,
  onClose,
}: {
  title: string;
  confirm: string;
  busyLabel: string;
  children: ReactNode;
  run: () => Promise<T>;
  onDone: (result: T) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      onDone(await run());
    } catch (e) {
      setErr(actionFailure(e));
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={title}
      width={440}
      onClose={onClose}
      busy={busy}
      actions={
        <>
          <Btn type="button" variant="outline" size="lg" onClick={onClose} disabled={busy}>
            Cancel
          </Btn>
          <Btn
            type="button"
            variant="destructive"
            size="lg"
            onClick={() => void go()}
            disabled={busy}
          >
            {busy ? busyLabel : confirm}
          </Btn>
        </>
      }
    >
      <div style={body}>{children}</div>
      {err && <FieldError>{err}</FieldError>}
    </Dialog>
  );
}

const checkbox: CSSProperties = { accentColor: 'var(--text-primary)', width: 16, height: 16 };

function WebhookFormDialog({
  webhook,
  events,
  eventsError,
  onLoadEvents,
  onClose,
  onSaved,
}: {
  /** Null to add one. */
  webhook: WebhookView | null;
  events: readonly WebhookEventInfo[];
  eventsError: Error | null;
  /** Asks for the event list again: it is fetched once, and that one request can fail. */
  onLoadEvents: () => void;
  onClose: () => void;
  onSaved: (saved: WebhookView, secret?: string) => void;
}) {
  const mode = webhook ? 'edit' : 'create';
  const [form, setForm] = useState<WebhookForm>(() => (webhook ? formOf(webhook) : emptyForm()));
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const problems = formProblems(form, mode);
  const set = (patch: Partial<WebhookForm>) => setForm((f) => ({ ...f, ...patch }));

  // An event this webhook already has but the Hub no longer lists stays visible and removable.
  // Only once the list is here: before that every event would look withdrawn.
  const known = new Set(events.map((e) => e.name));
  const extra = events.length > 0 ? (webhook?.events ?? []).filter((e) => !known.has(e)) : [];
  useEffect(() => {
    if (events.length === 0) onLoadEvents();
    // Once, when the form opens.
  }, []);
  const choices: WebhookEventInfo[] = [
    ...events,
    ...extra.map((name) => ({ name, when: 'No longer offered by this Hub', fields: [] })),
  ];
  const fields = templateFields(events, form.events);

  const toggle = (name: string) =>
    set({
      events: form.events.includes(name)
        ? form.events.filter((e) => e !== name)
        : [...form.events, name],
    });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (busy || hasProblems(problems)) return;
    setBusy(true);
    setErr(null);
    try {
      if (webhook) {
        const patch = patchBody(webhook, form);
        onSaved(Object.keys(patch).length ? await updateV1Webhook(webhook.id, patch) : webhook);
      } else {
        const created = await createV1Webhook(createBody(form));
        onSaved(created.webhook, created.secret);
      }
    } catch (e2) {
      setErr(actionFailure(e2));
      setBusy(false);
    }
  };

  const format = FORMATS.find((f) => f.value === form.format);

  return (
    <Dialog
      title={webhook ? `Edit ${webhook.name}` : 'New webhook'}
      width={560}
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      actions={
        <>
          <Btn type="button" variant="outline" size="lg" onClick={onClose} disabled={busy}>
            Cancel
          </Btn>
          <Btn type="submit" variant="primary" size="lg" disabled={busy}>
            {busy ? 'Saving…' : webhook ? 'Save changes' : 'Add webhook'}
          </Btn>
        </>
      }
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
          maxHeight: 'calc(100vh - 220px)',
          overflowY: 'auto',
          // Room for the focus ring of the controls at the edges.
          padding: 4,
          margin: -4,
        }}
      >
        <Field
          label="Name"
          help={webhook ? undefined : 'Optional. Left empty, the address’s host is used.'}
          error={touched ? problems.name : undefined}
        >
          <input
            value={form.name}
            maxLength={MAX_NAME}
            placeholder="CI notifications"
            onChange={(e) => set({ name: e.target.value })}
            style={{ ...controlStyle, width: '100%' }}
          />
        </Field>
        <Field
          label={webhook ? 'New address' : 'Address'}
          help={
            webhook ? (
              <>
                Now <span className="mono">{webhook.url}</span>. The Hub does not show the rest;
                leave this empty to keep it.
              </>
            ) : (
              'An http:// or https:// URL. After saving, only its host is shown.'
            )
          }
          error={touched || form.url.trim() ? problems.url : undefined}
        >
          <input
            className="mono"
            value={form.url}
            autoComplete="off"
            spellCheck={false}
            placeholder={
              webhook ? 'Leave empty to keep the address' : 'https://ci.example.com/hooks/xenon'
            }
            onChange={(e) => set({ url: e.target.value })}
            style={{ ...controlStyle, width: '100%' }}
          />
        </Field>
        <Field label="Format" help={format?.help}>
          <select
            value={form.format}
            onChange={(e) => set({ format: e.target.value })}
            style={{ ...controlStyle, width: '100%' }}
          >
            {FORMATS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
            {!format && <option value={form.format}>{form.format}</option>}
          </select>
        </Field>
        <fieldset
          style={{
            border: 0,
            margin: 0,
            padding: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <legend
            style={{
              fontSize: 14,
              lineHeight: '20px',
              fontWeight: 500,
              letterSpacing: '-0.28px',
              color: 'var(--text-primary)',
              marginBottom: 6,
              padding: 0,
            }}
          >
            Events
          </legend>
          {choices.length === 0 &&
            (eventsError ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <FieldError>
                  Could not load the events this Hub sends: {eventsError.message}
                </FieldError>
                <Btn type="button" variant="secondary" size="sm" onClick={onLoadEvents}>
                  Retry
                </Btn>
              </div>
            ) : (
              <span style={caption}>Loading the events this Hub sends…</span>
            ))}
          {choices.map((ev) => (
            <label key={ev.name} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
              <input
                type="checkbox"
                checked={form.events.includes(ev.name)}
                onChange={() => toggle(ev.name)}
                style={{ ...checkbox, marginTop: 2, flex: 'none' }}
              />
              <span>
                <span className="mono" style={{ fontSize: 13, color: 'var(--text-primary)' }}>
                  {ev.name}
                </span>
                <span style={{ ...caption, display: 'block' }}>{ev.when}</span>
              </span>
            </label>
          ))}
          {touched && choices.length > 0 && problems.events && (
            <FieldError>{problems.events}</FieldError>
          )}
        </fieldset>
        <Field
          label="Template"
          help={
            <>
              Optional. When set, this text is the body instead of the format’s, with{' '}
              <span className="mono">{'{{name}}'}</span> filled from the event:{' '}
              <span className="mono">{fields.join(', ')}</span>.
            </>
          }
          error={problems.template}
        >
          <textarea
            className="mono"
            value={form.template}
            rows={3}
            spellCheck={false}
            placeholder={'{"text": "{{eventType}} on {{udid}}"}'}
            onChange={(e) => set({ template: e.target.value })}
            style={{
              ...controlStyle,
              width: '100%',
              height: 'auto',
              padding: '8px 12px',
              fontSize: 13,
              lineHeight: '20px',
              resize: 'vertical',
            }}
          />
        </Field>
      </div>
      {/* Outside the scrolling area, so a refusal is seen without scrolling. */}
      {err && <FieldError>{err}</FieldError>}
    </Dialog>
  );
}

const PAGE = 25;
const ago = (iso: string | null | undefined) => (iso ? relTime(Date.parse(iso)) : '—');

/** Every event the Hub can send, with when it fires and the fields a template may use. */
function EventCatalog({
  events,
  error,
  onRetry,
  onClose,
}: {
  events: readonly WebhookEventInfo[];
  error: Error | null;
  onRetry: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog title="Event catalog" width={600} onClose={onClose}>
      {events.length === 0 && error && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <FieldError>Could not load the events this Hub sends: {error.message}</FieldError>
          <Btn type="button" variant="secondary" size="sm" onClick={onRetry}>
            Retry
          </Btn>
        </div>
      )}
      {events.length === 0 && !error && <Skeleton height={80} />}
      <ul
        className="m-0 list-none divide-y divide-line p-0"
        style={{ maxHeight: '60vh', overflowY: 'auto' }}
      >
        {events.map((e) => (
          <li key={e.name} className="py-3">
            <div className="mono text-[13px] font-medium text-ink">{e.name}</div>
            <div style={body}>{e.when}</div>
            {e.fields.length > 0 && (
              <div className="mono mt-1 text-xs text-text-muted">{e.fields.join(', ')}</div>
            )}
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

/** One webhook: its deliveries, newest first, and its settings. */
function WebhookDrawer({
  webhook,
  busy,
  notice,
  onClose,
  onGone,
  onTest,
  onEdit,
  onRotate,
  onDelete,
}: {
  webhook: WebhookView;
  busy: boolean;
  notice: Notice;
  onClose: () => void;
  onGone: () => void;
  onTest: () => void;
  onEdit: () => void;
  onRotate: () => void;
  onDelete: () => void;
}) {
  const [tab, setTab] = useState<'deliveries' | 'settings'>('deliveries');
  const status = webhookStatus(webhook);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <aside
      aria-label={webhook.name}
      className="fixed bottom-0 right-0 top-14 z-30 flex w-full flex-col overflow-hidden border-l border-line bg-raised sm:w-[560px]"
      style={{ boxShadow: 'var(--shadow-menu)' }}
    >
      <header className="flex-none px-5 pt-5">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="m-0 truncate text-[17px] font-semibold leading-6 text-ink">
                {webhook.name}
              </h2>
              <span className="flex-none rounded border border-line bg-inset px-1.5 text-[11px] font-medium text-text-secondary">
                {bodyLabel(webhook)}
              </span>
            </div>
            <div className="mono truncate text-xs text-text-muted">{webhook.url}</div>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="grid h-8 w-8 flex-none place-items-center rounded-control text-text-secondary transition-colors duration-150 hover:bg-inset"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Status tone={status.tone} size="sm">
            {status.label}
          </Status>
          {status.detail && <span className="text-xs text-text-muted">{status.detail}</span>}
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <Btn type="button" variant="primary" size="sm" disabled={busy} onClick={onTest}>
            Send test event
          </Btn>
          <Btn type="button" variant="secondary" size="sm" onClick={onEdit}>
            Edit
          </Btn>
        </div>
        {notice && (
          <div className="mt-3">
            {notice.tone === 'ok' ? (
              <Status tone="ok" size="sm">
                {notice.text}
              </Status>
            ) : (
              <FieldError>{notice.text}</FieldError>
            )}
          </div>
        )}
        <dl className="-mx-5 m-0 mt-5 grid grid-cols-3 divide-x divide-line border-y border-line">
          {[
            ['Waiting', String(webhook.backlog.waiting)],
            ['Last delivered', ago(webhook.health.lastSuccessAt)],
            ['Failures in a row', String(webhook.health.consecutiveFailures)],
          ].map(([k, v]) => (
            <div key={k} className="px-5 py-3">
              <dt className="text-xs text-text-muted">{k}</dt>
              <dd className="tabnum m-0 mt-0.5 text-lg font-semibold text-ink">{v}</dd>
            </div>
          ))}
        </dl>
        <div role="tablist" className="-mx-5 flex gap-1 border-b border-line px-4">
          {(['deliveries', 'settings'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={`h-11 px-2.5 text-sm font-medium capitalize transition-colors duration-150 ${tab === t ? 'text-ink' : 'text-text-muted hover:text-ink'}`}
              style={{
                borderBottom: `2px solid ${tab === t ? 'var(--text-primary)' : 'transparent'}`,
                marginBottom: -1,
              }}
            >
              {t}
            </button>
          ))}
        </div>
      </header>
      <div className="flex-1 overflow-y-auto">
        {tab === 'deliveries' ? (
          <DeliveryList webhook={webhook} onGone={onGone} />
        ) : (
          <div className="divide-y divide-line">
            <SettingRow
              label="Address"
              hint="Only the host is shown; the Hub keeps the rest secret."
            >
              <span className="mono break-all text-[12.5px]">{webhook.url}</span>
            </SettingRow>
            <SettingRow label="Events" hint={`${webhook.events.length} subscribed`}>
              <div className="flex flex-wrap gap-1">
                {webhook.events.map((e) => (
                  <span
                    key={e}
                    className="mono rounded border border-line bg-canvas px-1.5 text-[11.5px] text-text-secondary"
                  >
                    {e}
                  </span>
                ))}
              </div>
            </SettingRow>
            <SettingRow label="Signing secret" hint="Shown once, when created or rotated.">
              <div style={body}>
                Check <span className="mono">X-Xenon-Signature</span> on every request. Lost it?
                Rotate the secret.
              </div>
              <div className="mt-2">
                <Btn type="button" variant="secondary" size="sm" onClick={onRotate}>
                  Rotate secret
                </Btn>
              </div>
            </SettingRow>
            <SettingRow label="Retries" hint="When a delivery fails.">
              <span style={body}>
                The Hub retries, then turns the webhook off if it keeps failing for 72 hours.
              </span>
            </SettingRow>
            <div className="px-5 py-5">
              <Btn type="button" variant="outline" size="sm" onClick={onDelete}>
                Delete webhook
              </Btn>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}

function SettingRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-2 px-5 py-4 sm:grid-cols-[140px_minmax(0,1fr)] sm:gap-5">
      <div>
        <div className="text-sm font-medium text-ink">{label}</div>
        <div className="text-xs text-text-muted">{hint}</div>
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** One webhook's deliveries, newest first, with a finished one queued again on request. */
function DeliveryList({ webhook, onGone }: { webhook: WebhookView; onGone: () => void }) {
  const [status, setStatus] = useState('');
  const [rows, setRows] = useState<DeliveryView[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Answers that arrive after the filter changed are dropped.
  const request = useRef(0);

  const load = useCallback(
    async (before?: string) => {
      const mine = ++request.current;
      setLoading(true);
      setError(null);
      try {
        const page = await fetchDeliveries(webhook.id, {
          status: status || undefined,
          before,
          limit: PAGE,
        });
        if (mine !== request.current) return;
        setRows((old) => (before ? [...old, ...page.deliveries] : page.deliveries));
        setNextBefore(page.nextBefore);
      } catch (err) {
        if (mine !== request.current) return;
        if (statusOf(err) === 404) return onGone();
        setError(plainFailure(err, 'webhooks'));
      } finally {
        if (mine === request.current) setLoading(false);
      }
    },
    // `onGone` is a new function each render; the webhook and filter are what matter.
    [webhook.id, status],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // While something is queued or being sent, look again, as long as only the first page is
  // showing (older pages would be thrown away by a reload).
  const inFlight = rows.some((d) => d.status === 'pending' || d.status === 'sending');
  const firstPageOnly = rows.length <= PAGE;
  useEffect(() => {
    if (!inFlight || !firstPageOnly) return undefined;
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [inFlight, firstPageOnly, load]);

  const again = async (d: DeliveryView) => {
    setBusyId(d.id);
    setRowError(null);
    try {
      const queued = await redeliver(webhook.id, d.id);
      // A refresh still on its way holds the row as it was: drop its answer. The row is now in
      // flight, so the next refresh comes by itself.
      request.current += 1;
      setLoading(false);
      setRows((old) => old.map((r) => (r.id === queued.id ? queued : r)));
    } catch (err) {
      setRowError(actionFailure(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div>
      <div className="flex flex-wrap items-center gap-1 px-5 py-3">
        {[
          ['', 'All'],
          ['delivered', 'Delivered'],
          ['failed', 'Failed'],
          ['pending', 'Queued or retrying'],
        ].map(([s, label]) => (
          <button
            key={s}
            type="button"
            aria-pressed={status === s}
            onClick={() => setStatus(s)}
            className={`h-7 whitespace-nowrap rounded px-2.5 text-xs font-medium transition-colors duration-150 ${
              status === s ? 'bg-inset text-ink' : 'text-text-muted hover:text-ink'
            }`}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          aria-label="Refresh deliveries"
          title="Refresh"
          disabled={loading}
          onClick={() => void load()}
          className="ml-auto grid h-7 w-7 place-items-center rounded text-text-secondary hover:bg-inset disabled:opacity-50"
        >
          <IconRefresh size={14} />
        </button>
      </div>
      {rowError && (
        <div className="px-5 pb-2">
          <FieldError style={{ fontSize: 14, lineHeight: '20px' }}>{rowError}</FieldError>
        </div>
      )}
      {error ? (
        <div style={{ padding: 16 }}>
          <ErrorBanner
            title="Could not load deliveries"
            error={error}
            onRetry={() => void load()}
          />
        </div>
      ) : loading && rows.length === 0 ? (
        <div
          aria-busy="true"
          aria-label="Loading deliveries"
          style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
        >
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} height={20} />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          compact
          title={status ? 'No deliveries with this status' : 'Nothing has been sent yet'}
          note={
            status
              ? 'Choose another status.'
              : 'A delivery appears when one of the webhook’s events happens. Send test checks the address without recording a delivery.'
          }
        />
      ) : (
        <ul className="m-0 list-none p-0">
          {rows.map((d) => {
            const s = deliveryStatus(d);
            const response = deliveryResponse(d);
            const open = expanded === d.id;
            return (
              <li key={d.id} className="border-t border-line">
                <button
                  type="button"
                  onClick={() => setExpanded(open ? null : d.id)}
                  aria-expanded={open}
                  className="flex w-full items-center gap-3 px-5 py-3 text-left transition-colors duration-150 hover:bg-canvas"
                >
                  <div className="min-w-0 flex-1">
                    <div className="mono truncate text-[12.5px] font-medium text-ink">
                      {d.event}
                    </div>
                    <div className="truncate text-xs text-text-muted">
                      {ago(d.createdAt)} · {d.attempts} {d.attempts === 1 ? 'attempt' : 'attempts'}
                      {response ? ` · ${response}` : ''}
                    </div>
                  </div>
                  <Status tone={s.tone} size="sm">
                    {s.label}
                  </Status>
                  <ChevronDown
                    size={16}
                    aria-hidden="true"
                    className={`flex-none text-text-faint transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
                  />
                </button>
                {open && (
                  <div className="space-y-3 bg-canvas px-5 pb-4 pt-2">
                    {d.nextAttemptAt && (
                      <div className="text-xs text-text-muted">
                        Next try {fmtDate(d.nextAttemptAt)}
                      </div>
                    )}
                    {d.error && (
                      <div className="text-xs text-text-secondary">{errorWords(d.error)}</div>
                    )}
                    <div className="flex items-center justify-between text-xs text-text-muted">
                      <span>Request body</span>
                      <span className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() =>
                            void copyWithToast(
                              JSON.stringify(d.payload, null, 2),
                              'the request body',
                            )
                          }
                          className="inline-flex items-center gap-1 font-medium text-text-secondary hover:text-ink"
                        >
                          <Copy size={14} aria-hidden="true" />
                          Copy
                        </button>
                        {(d.status === 'delivered' || d.status === 'failed') && (
                          <span
                            title={
                              webhook.active
                                ? undefined
                                : 'Turn the webhook on before sending again'
                            }
                          >
                            <Btn
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={busyId === d.id || !canRedeliver(webhook, d)}
                              onClick={() => void again(d)}
                            >
                              {busyId === d.id ? 'Queuing…' : 'Send again'}
                            </Btn>
                          </span>
                        )}
                      </span>
                    </div>
                    <pre className="mono m-0 max-h-64 overflow-auto rounded-control border border-line bg-raised p-3 text-xs leading-relaxed">
                      {JSON.stringify(d.payload, null, 2)}
                    </pre>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {nextBefore && !error && (
        <div style={{ padding: 12, borderTop: '1px solid var(--line)', textAlign: 'center' }}>
          <Btn
            type="button"
            variant="secondary"
            size="sm"
            disabled={loading}
            onClick={() => void load(nextBefore)}
          >
            {loading ? 'Loading…' : 'Load older'}
          </Btn>
        </div>
      )}
    </div>
  );
}
