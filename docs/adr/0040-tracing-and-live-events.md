# ADR-0040: OpenTelemetry traces and live events on the v1 path (XEN-188)

Status: accepted, 2026-11-27

Extended 2026-11-29 (XEN-188): lease-only sessions are traced too ("Lease-only sessions" below).

Superseded in part by XEN-070 (2026-11-29): the Socket.io live activity is gone;
`/xenon/api/v1/events` is the dashboard's only live feed and also carries `node.online` /
`node.offline`.

## Context

The Hub starts an OpenTelemetry SDK when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (`telemetry.ts`),
but the v1 path created no spans: only the legacy path did. The Xenon plugin traces each session
and each WebDriver command, joins them to the test's own W3C trace (a `traceparent` sent with the
session create or with a command), and counts sessions, commands and heals.

Separately, the dashboard's live activity comes from Socket.io events the legacy path emits. On the
v1 path, device and session events reached only webhooks.

**Decided with the user, 2026-11-27:** both spans and a live event stream.

## Decision

### Spans (`telemetry/tracing.ts`)

The names of attributes and metrics live in one place, so dashboards built on them do not drift.

- **`xenon.session.create`** (SERVER): a `/wd/hub` session create, from the request to Appium's
  answer, including the wait for a device.
- **`xenon.session`**: the running session, from Appium's answer until it ends.
  - Attributes: `xenon.session_id` (as the plugin spells it), the Appium session id, the
    organisation, the device's udid and platform.
  - At the end: `xenon.session.result` and `xenon.session.stop_reason`. A failed session is an
    error.
- **`xenon.command <route>`** (SERVER): every command, named by its route without ids
  (`/element/:id/click`).
  - Attributes: method and status. A 4xx or 5xx is an error carrying W3C's error code
    (`xenon.webdriver.error`).
  - Parented by the command's own `traceparent` when it sends one (the test's step), else by its
    session's span. Another organisation's session lends no parent.
- **Heals:** a heal is an event on the session's span.

Both the create and the session span join the request's `traceparent` and `tracestate`. These are
read with OpenTelemetry's own W3C propagator, so version `ff`, all-zero ids and malformed values are
no context. An unreadable one never refuses a request.

The session's trace id is written to `Session.trace_id`. With no SDK running, the API's no-op spans
still carry the test's own context, so the joined trace id is recorded even when nothing is
exported, as in the plugin.

### Lease-only sessions (`POST /v1/sessions`, `/v1/session-groups`)

A lease-only request may wait in the queue and be served, or ended, by another Hub process, a
sweep or a Hub after a restart. So no span is held in memory; each is written once, afterwards,
with explicit times:

- **Intake:** the routes read `traceparent` with the same helper as `/wd/hub` (`inboundContext`).
  The request row stores `traced = true` and the `traceparent` in its normalised form
  (`trace_parent`, null when unreadable or absent). `tracestate` is ignored on this path: it is
  not stored, so no span of a lease-only session carries it.
  `/wd/hub` passes no trace option, so its requests are `traced = false` and the queue writes no
  span for them: its own spans stay as above, with no duplicates.
- **`xenon.session.create`** (SERVER, `xenon.session.path = lease`): written by whoever settles
  the request, from its `queued_at` to the settle: `ALLOCATED`, `FAILED` (selectors, team, grants
  refused), `TIMED_OUT` (an error) or `CANCELLED` (not an error), in
  `xenon.session.request_outcome`. Parented by the stored context, else a new root.
- **`xenon.session`** (INTERNAL): written after the end commits, only by the call that closed the
  `Session` row (`SessionHistory.ended`, and startup recovery), from `Session.startTime` to
  `endTime`, with result and stop reason. Its parent is `Session.trace_parent`, written at the
  grant: the inbound context (so it is a sibling of the create, as on `/wd/hub`), else the create
  span itself, so a request without a header still has one trace from intake to end.
  `Session.trace_id` is that trace.
- Clocks: `queued_at` is the database's; a span never ends before it starts.

**Metrics.** The counters and histograms carry no id as an attribute:

- `xenon.sessions.started` and `xenon.sessions.ended` (platform, outcome or result, and `path`:
  `lease` or `webdriver`, added with lease-only sessions). The platform label is `android`,
  `ios` or `other`, never the client's free text. On the lease path a request refused before it
  is queued (400 or 403) is not counted, unlike a refused `/wd/hub` create, and neither is a
  cancelled one;
- `xenon.session.start_ms` (platform, `path`; on the lease path the queue wait included);
- `xenon.commands` and `xenon.command.duration_ms` (status class);
- `xenon.healing.heals`.

Prometheus at `/xenon/api/v1/metrics` (ADR-0033) is unchanged.

**Not traced:**

- the Rust Node, which has no OpenTelemetry;
- a lease-only session's commands (screenshots, device config, app installs);
- recordings;
- OTLP log export.

### Live events (`events/LiveEvents.ts`, `GET /xenon/api/v1/events`)

`GET /xenon/api/v1/events` (`devices:read`) is a streamed NDJSON response. It is a stream rather
than a WebSocket, so it goes through the normal authentication.

- **Lines:** `{"type":"hello"}` first, then events, with `{"type":"ping"}` every 15 s:
  - `device.state`: a `device_events` row, with the device's udid, name, platform and host;
  - `session.started` and `session.ended`: from the `Session` table;
  - `node.online` and `node.offline` (`node: {id, name}`): a Node's up or down by `nodeIsUp`
    (row `ONLINE` and a heartbeat within 2 minutes, the lab's rule, ADR-0033). A stale heartbeat
    changes no row, so these come from state, not a cursor: each organisation's poll remembers
    every Node's up or down, from a baseline taken when the poll starts, and sends only flips.
- **Source:** read from Postgres, so a viewer sees what every Hub process did. There is one poll per
  organisation with viewers, every second, and none without.
- **Who sees what:**
  - Each viewer gets only its organisation's events.
  - Through `HiddenDevices`, it gets only what it may see: team pools (ADR-0038) through `TeamVisibility`,
    and a viewer's own sessions always show. Node events are not filtered: team pools hide
    devices, not Nodes, as `GET /v1/nodes` lists them all.
- **Ending:** the credential is resolved again every 10 s, so a revoked key, an ended sign-in or a
  lost permission ends the stream. A viewer that cannot keep up (1 MiB queued) is dropped.
- **Dashboard:** follows the stream and shows its events in the live activity feed, under the
  event names the feed already reads (device online and offline, state changes, sessions started
  and ended, Nodes connected and disconnected).

## Consequences

- Session and command spans were checked through the fake Node with an in-memory exporter, and the
  test's trace id was kept on the session.
- Lease-only spans were checked against a real Postgres with an in-memory exporter
  (`test/session/lease-session-tracing.pg.spec.ts`): ends by DELETE, the lease-expiry sweep and
  startup recovery from another service instance, a queued request served after a "restart",
  timeouts, cancels, groups, an unreadable header, grants refused by the Node, a claim requeued by
  another Hub (no span from the loser) and a DELETE racing the sweep (one session span).
- Not built:
  - spans for the Rust Node;
  - heal and recording metrics beyond the heal counter;
  - OTLP logs;
  - healing events in the live stream.
- The session poll reads from its cursor inclusive and remembers what it already said about each
  session, so an update written in the cursor's millisecond is neither lost nor repeated.
