# ADR-0028: v1 webhooks: an outbox written by the change, a signed, guarded sender

Status: accepted, 2026-11-26; amended 2026-12-05 (manual sessions send no session events, ADR-0059)

Superseded in part by XEN-070 (2026-11-29): the legacy `/xenon/api/webhooks`, its
`WebhookDispatcher` and `EventBus`, and the `WebhookConfig` / `WebhookDelivery` tables are removed;
v1 webhooks are the only ones.

## Context

The Xenon plugin (2.39) posts device and session events to webhooks and Slack. Teams moving to
the Hub expect the same events, under the same names and with the same fields. The Hub's only
webhooks today are the legacy path's (`/xenon/api/webhooks`, `WebhookDispatcher`): fed by an
in-process `EventBus` that no v1 code emits to, lost on restart, unsigned, retried three times in
memory, and posting to any URL.

What shapes the design:

- Device state changes have one choke point already: the `device_state_history` trigger writes a
  `device_events` row for every change, in the transaction of the change (DEV-010). Leases,
  cleanup, the gateway and admin actions all go through it.
- Those transactions are the Hub's hottest: a lease grant must never wait on, or fail because of,
  a webhook.
- v1 session rows are written by `SessionHistory`; the legacy path writes the same `Session`
  table, so a trigger there would mix the two.
- A webhook URL is usually its own credential (a Slack incoming webhook), and a Hub that posts
  wherever an organisation admin points it is a request forgery tool aimed at its own network
  and at cloud metadata endpoints.
- More than one Hub may run against one database.

## Decision

**Outbox.** `webhook_endpoints` holds an organisation's webhooks; `webhook_deliveries` one row per
event per endpoint. `xenon_webhook_enqueue(org, event, payload)` inserts them inside the caller's
transaction, so an event is queued exactly when the change it reports commits. It only inserts,
returns at once when nothing subscribes, catches its own errors (a warning in the database log:
the event is lost, never the change), and skips an endpoint that already has 1000 deliveries
waiting. Producers:

| Event                | Producer                                   | When                                                   |
| -------------------- | ------------------------------------------ | ------------------------------------------------------ |
| `device_new`         | trigger on `device_events`                 | connection leaves DISCONNECTED (or first CONNECTED)    |
| `device_offline`     | trigger on `device_events`                 | connection becomes DISCONNECTED                        |
| `device_quarantined` | trigger on `device_events`                 | lifecycle enters QUARANTINED                           |
| `session_started`    | `SessionHistory.started`, same transaction | the row is created (once: `createMany` skips a repeat) |
| `session_failed`     | `SessionHistory.ended`, same transaction   | a running row is closed as failed                      |
| `session_stopped`    | `SessionHistory.ended`, same transaction   | a running row is closed, whatever the result           |

A phone going NOT_READY (locked, unauthorised) is neither new nor offline: it would announce every
lock and unlock. A Node that drops reports every one of its devices offline, and each again when
it returns, as the plugin did on a restart.

**Contract.** The plugin's event names and field names, unchanged, with fields only ever added; a
value not known is empty text. Three bodies: `json`, the plugin's `{ event, payload }` plus `id`
(the event id) and `occurredAt`; `slack`, an incoming-webhook message with the outcome in words
beside its color; or a template, the plugin's `{{name}}` filling (ported from its
`renderTemplate`), which wins over the format. `lab_alert` (ADR-0033) is the Hub's own event, added
beside the plugin's. `healing_event` is sent since self-healing exists, and
`selector_health_digest` when someone sends the Selector Health digest (both ADR-0031); the
digest's Slack body lists the selectors to fix instead of every field.

**Sending.** `WebhookWorker` (one per Hub) claims due rows with `FOR UPDATE SKIP LOCKED`, a claim
token and a 60 s claim, commits, then POSTs outside any transaction, at most 20 a look and 5 per
endpoint. A claim that runs out (a Hub that died mid-send) is taken again: delivery is at least
once, and `X-Xenon-Event-Id` is the same for every retry and every endpoint of one event so a
receiver can drop a repeat. Each request is signed: `X-Xenon-Signature: t=<unix s>,v1=<hex
HMAC-SHA256(secret, "<t>.<body>")>`.

- 2xx is delivered. 5xx, 408, 425, 429, timeouts and connection errors retry after about
  30 s × 2^(n−1), at most an hour, for 8 attempts. Any other answer, a redirect included, fails at
  once.
- An endpoint failing three times in a row rests 30 s, doubling to 15 minutes, so it does not
  hold the send slots; one failing for 72 hours without a success is turned off
  (`disabledReason: failing`, audited as `webhook.disable` by `system`). Turning a webhook off
  gives up what it had queued (a send in flight then ends as failed, a claim a dead Hub left is
  given up by the sweep), and it cannot be sent again while off; turning it on again starts it
  empty, with a clean record, so nothing from while it was off goes out late.
- Delivered and failed rows are deleted after `XENON_WEBHOOK_RETENTION_DAYS` (7).
- A Hub stopping drops its requests in flight without counting them against the endpoint.

**Guarding the network.** The address checked is the one connected to: names resolve through a
lookup that drops refused addresses (so DNS rebinding meets the check at connect time), and IP
literals, which Node never looks up, are checked first. Cloud metadata, link-local, unspecified
and multicast addresses are always refused; loopback and private ranges unless
`XENON_WEBHOOK_ALLOW_PRIVATE` is set (an on-prem Jenkins). No redirect is followed, no proxy
setting is read, one 10 s deadline covers the whole request, and at most 64 KB of the answer is
read and thrown away.

**Secrets.** The URL is shown as `scheme://host/…` after creation; the signing secret is shown at
creation and on rotation only. Neither is logged, audited or stored in a delivery's error, which
is a code (`http_503`, `timeout`, `refused_address`, …). Both are stored as written: the Hub needs
them to post and sign.

**API.** `/xenon/api/v1/webhooks`, every route `webhooks:manage` (org admins), organisation-scoped
(another organisation's webhook is 404): list, create, read, change, delete, rotate the secret,
send a test (status and time only, never the body), list deliveries, queue a finished one again.

## Consequences

- The legacy `/xenon/api/webhooks` stays as it is until XEN-070; the two never share rows.
- Events of one endpoint may arrive out of order; receivers order by the payload's times.
- Unlike the plugin, a Hub shutting down announces the sessions it ends: `/wd/hub` sessions it
  closes as failed (`hub shutting down`) send `session_failed` and `session_stopped`.
- An event is lost, silently, when its endpoint's backlog is full or the enqueue itself fails;
  `backlog.full` in the API shows the first.
- No Microsoft Teams or Jira format, and no Node events yet. The dashboard's Webhooks page
  (added 2026-11-27) manages v1 webhooks only; legacy webhooks have no page any more.
- Webhook URLs and secrets sit in the database in plain text (`security.md`, known gaps).

## Verified

- `webhooks-v1.pg.spec.ts`: device events queued from real state changes only for subscribers,
  none for a lock flap; a device change and a lease still succeed when every enqueue fails; the
  backlog cap; session events once each with the plugin's fields; delivery signed over the exact
  bytes; retries keep the event id; a 404 fails at once; two workers never send one claim twice
  and an expired claim is taken over; resting, turning off and turning on; redelivery; retention;
  shutdown without blame.
- `v1-webhooks.spec.ts`: refused address ranges (IPv4-in-IPv6 included), by literal and by name,
  no redirect followed, retry classes, timeout, capped answer, templates as the plugin fills them.
- The isolation matrix: every route, and a real device change of A reaching A's endpoint only.

## Not verified

No delivery to a real Slack workspace or other outside service; every receiver was a local HTTP
server. The DNS rebinding guard is exercised through `localhost`, not a name whose answer changes.
What a Node dropping and coming back sends (each of its devices offline, then new) follows from
the trigger's rule but was not run with a Node.

## Amendment, 2026-12-05: manual sessions send no session events (ADR-0059)

A manual session (the dashboard's take control, `manual: true` on `POST /xenon/api/v1/sessions`,
`Session.origin = 'manual'`) queues no `session_started`, `session_failed` or `session_stopped`,
kept or not: `SessionHistory.started`, `ended` and `recoverOrphans` decide it in the row's own
transaction. Keeping one later sends nothing. A behaviour change for integrations that counted
take-control sessions; no event or field is renamed or removed, and test sessions are unchanged.
Sessions a bootstrap key, service account or open dev mode takes control with are still test
sessions and still send them. Optional webhooks for kept manual sessions are left for later.
