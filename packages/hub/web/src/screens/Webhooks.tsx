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
  Panel,
  Skeleton,
  Status,
  Toggle,
  controlStyle,
} from '../primitives';
import { useResource, type ApiError } from '../api';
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
  DELIVERY_STATUSES,
  FORMATS,
  MAX_NAME,
  canRedeliver,
  createBody,
  deliveryResponse,
  deliveryStatus,
  emptyForm,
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
import { Page, RevealOnce, compactFieldStyle, fmtDate, sectionStyle } from './Account';

const caption: CSSProperties = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' };
const body: CSSProperties = { fontSize: 14, lineHeight: '20px', color: 'var(--text-secondary)' };
const strong: CSSProperties = { color: 'var(--text-primary)', fontWeight: 500 };
const dash = <span style={{ color: 'var(--text-faint)' }}>—</span>;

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
      subtitle={`Device, session and lab events of ${me.organization?.name ?? 'this organisation'}, posted to your services`}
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
      <Panel
        title="Endpoints"
        subtitle={
          loading
            ? 'Loading…'
            : `${webhooks.length} ${webhooks.length === 1 ? 'webhook' : 'webhooks'}`
        }
        style={sectionStyle}
        noPad
        right={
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
        }
      >
        {notice && (
          <div style={{ padding: '12px 20px', borderBottom: '1px solid var(--line)' }}>
            {notice.tone === 'ok' ? (
              <Status tone="ok" size="sm">
                {notice.text}
              </Status>
            ) : (
              <FieldError style={{ fontSize: 14, lineHeight: '20px' }}>{notice.text}</FieldError>
            )}
          </div>
        )}
        {loading && webhooks.length === 0 ? (
          <div
            aria-busy="true"
            aria-label="Loading webhooks"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 20 }}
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
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Status</th>
                  <th scope="col">Events</th>
                  <th scope="col">Format</th>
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
                {webhooks.map((w) => {
                  const status = webhookStatus(w);
                  const busy = busyId === w.id;
                  return (
                    <tr
                      key={w.id}
                      style={
                        w.id === selectedId ? { background: 'var(--surface-inset)' } : undefined
                      }
                    >
                      <td style={{ minWidth: 200 }}>
                        <div style={strong}>{w.name}</div>
                        <div className="mono" style={{ ...caption, wordBreak: 'break-all' }}>
                          {w.url}
                        </div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <Status tone={status.tone} size="sm">
                          {status.label}
                        </Status>
                        {status.detail && <div style={caption}>{status.detail}</div>}
                        {w.health.lastFailureAt && status.tone !== 'ok' && (
                          <div style={caption}>last failed {fmtDate(w.health.lastFailureAt)}</div>
                        )}
                      </td>
                      <td>
                        <div
                          className="mono"
                          style={{ fontSize: 13, display: 'flex', flexDirection: 'column' }}
                        >
                          {w.events.map((e) => (
                            <span key={e}>{e}</span>
                          ))}
                        </div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{bodyLabel(w)}</td>
                      <td className="tabnum" style={{ whiteSpace: 'nowrap' }}>
                        {w.health.lastSuccessAt ? fmtDate(w.health.lastSuccessAt) : dash}
                      </td>
                      <td className="num">
                        {w.backlog.waiting}
                        {w.backlog.full && (
                          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                            <Status tone="warn" size="sm">
                              Full: new events are dropped
                            </Status>
                          </div>
                        )}
                      </td>
                      <td>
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
                      <td className="actions">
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
      </Panel>

      {selected && (
        <DeliveriesPanel
          key={selected.id}
          webhook={selected}
          onClose={() => setSelectedId(null)}
          onGone={() => {
            setSelectedId(null);
            refetch();
          }}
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

/** One webhook's deliveries, newest first, with a finished one queued again on request. */
function DeliveriesPanel({
  webhook,
  onClose,
  onGone,
}: {
  webhook: WebhookView;
  onClose: () => void;
  onGone: () => void;
}) {
  const [status, setStatus] = useState('');
  const [rows, setRows] = useState<DeliveryView[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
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
    <Panel
      title={`Deliveries to ${webhook.name}`}
      subtitle="Newest first. The Hub deletes finished deliveries after its retention period."
      style={sectionStyle}
      noPad
      right={
        <>
          <select
            aria-label="Delivery status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            style={compactFieldStyle}
          >
            <option value="">All statuses</option>
            {DELIVERY_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s === 'pending'
                  ? 'Queued or retrying'
                  : deliveryStatus({ status: s, attempts: 0 }).label}
              </option>
            ))}
          </select>
          <Btn
            type="button"
            variant="secondary"
            size="sm"
            icon={<IconRefresh size={16} />}
            disabled={loading}
            onClick={() => void load()}
          >
            Refresh
          </Btn>
          <Btn type="button" variant="ghost" size="sm" onClick={onClose}>
            Close
          </Btn>
        </>
      }
    >
      {rowError && (
        <div style={{ padding: '12px 20px', borderBottom: '1px solid var(--line)' }}>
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
          style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 20 }}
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
        <div style={{ overflowX: 'auto' }}>
          <table className="ds-table">
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">Event</th>
                <th scope="col">Response</th>
                <th scope="col" className="num">
                  Attempts
                </th>
                <th scope="col">Queued</th>
                <th scope="col">Last attempt</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => {
                const s = deliveryStatus(d);
                return (
                  <tr key={d.id}>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <Status tone={s.tone} size="sm">
                        {s.label}
                      </Status>
                      {d.nextAttemptAt && (
                        <div style={caption}>next try {fmtDate(d.nextAttemptAt)}</div>
                      )}
                    </td>
                    <td className="mono primary">{d.event}</td>
                    <td className="tabnum">{deliveryResponse(d) || dash}</td>
                    <td className="num">{d.attempts}</td>
                    <td className="tabnum" style={{ whiteSpace: 'nowrap' }}>
                      {fmtDate(d.createdAt)}
                    </td>
                    <td className="tabnum" style={{ whiteSpace: 'nowrap' }}>
                      {d.lastAttemptAt ? fmtDate(d.lastAttemptAt) : dash}
                    </td>
                    <td className="actions">
                      {(d.status === 'delivered' || d.status === 'failed') && (
                        // A disabled button shows no tooltip, so the reason sits on the wrapper.
                        <span
                          title={
                            webhook.active ? undefined : 'Turn the webhook on before sending again'
                          }
                          style={{ display: 'inline-flex' }}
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
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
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
    </Panel>
  );
}
