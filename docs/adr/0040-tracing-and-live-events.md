# ADR-0040: OpenTelemetry traces and live events on the v1 path (XEN-188)

Status: accepted, 2026-11-27

Extended 2026-11-29 (XEN-188): lease-only sessions are traced too ("Lease-only sessions" below).

Superseded in part by XEN-070 (2026-11-29): the Socket.io live activity is gone;
`/xenon/api/v1/events` is the dashboard's only live feed and also carries `node.online` /
`node.offline`.

Amended 2026-11-29 (XEN-188): the Rust Node exports spans too, joined to the Hub's traces (see
"Node spans").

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
  `Session.trace_id` is that trace. A manual session (ADR-0059) writes no `xenon.session` and is
  not counted in `xenon.sessions.ended`: it has no result. Its create span and start count stay.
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

- a lease-only session's commands (screenshots, device config, app installs);
- recordings.

### OTLP logs (`packages/core/src/telemetry`, XEN-188, 2026-11-29)

The Hub's log lines can go to the same collector as its spans, but only when asked for twice:
`otlp` in `OTEL_LOGS_EXPORTER` (a comma-separated list) and an OTLP endpoint. The endpoint is
`OTEL_EXPORTER_OTLP_ENDPOINT` only; `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` is not read. An endpoint
alone still exports traces and metrics only. Log lines leave the machine, so this is off by
default.

- **Redaction (console and export alike):** `redactSecrets` in `logger.ts` replaces what it
  recognises, by pattern: `Authorization` values with or without a scheme, `Bearer`/`Basic`
  credentials, JWTs, the lab's own `xk_`, `xne_`, `xwd1.` and `xst1.` tokens, values of
  `key: value`, `key=value` and JSON pairs whose key names a secret (`token`, `leaseToken`,
  `password`, `x-xenon-access-key`, ...), URL userinfo, URL fragments (the `/xenon/#/watch/...`
  share link), emails, phone numbers and card numbers. It is linear in a line's length.
- **Export only, on top:** every URL query string is replaced: from a `?` whose query has a `=`
  to the next whitespace, any other `?k=v` or `&k=v` pair, and their percent-encoded forms
  (`%3F`, `%26`, `%3D`). The console keeps its query strings.
- **What is not guaranteed:** redaction is pattern-based. A secret in a shape none of these
  patterns knows (a bare random string, a header the lab does not name) is exported as it is
  logged.
- **What is sent:** that text, without the timestamp and level prefix, cut to 8 KiB; severity
  (`DEBUG`, `INFO`, `WARN`, `ERROR`); the logger's scope as the instrumentation scope; the active
  span's trace and span id; the same resource as traces (service name and version, then
  `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, process and host, detected once). The logger's
  arguments are never sent as attributes.
- **Who can write:** the Hub's own `LoggerProvider`, not the global one, fed only by the logger's
  sink; a library emitting through the OpenTelemetry logs API reaches nothing. OpenTelemetry's
  own diagnostics are not bridged to the logger, so an export failure never reaches the sink.
- **Bounded:** a batch processor with 2048 queued records at most (512 per export, every 1 s,
  3 s timeout); past that, records are dropped and counted, and the console says how many at
  most once a minute and at shutdown (never exported). A failing export never breaks a log line.
- **Shutdown:** the log provider and the SDK shut down side by side and never reject. The Hub
  arms its 10 s exit fallback before it waits, and waits at most 5 s for telemetry, also when it
  refuses to start or startup fails.
- **Off switch:** `OTEL_SDK_DISABLED=true` stops log export as it stops the SDK's traces and
  metrics.
- **Where it starts:** `initTelemetry` only, called by the Hub's `main`; the `admin` CLI never
  calls it, so it exports nothing whatever the environment says.

A line carries a trace and span id only when it is logged while a span is the active context.
The Hub's session and command spans are started with explicit parents and never made active
(`telemetry/tracing.ts`), so today's Hub lines mostly carry none; making those spans active is
left for later.

Checked with an in-memory exporter (`packages/core/test/telemetry/logs.spec.ts`), not against a
real collector.

### Node spans (`crates/xenon-node/src/telemetry.rs`)

**Opt-in, outbound only.** A Node exports spans only when its operator sets
`OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`), over OTLP
HTTP/protobuf to that collector, as a client like everything else the Node does (constitution
rule 4). Unset, or with `OTEL_SDK_DISABLED=true`, there is no exporter and no layer. A Node run by
a customer therefore exports only where that customer points it; the Hub never asks for or
receives a Node's spans. `xenon-node run-test` never exports.

**Joined to the Hub.** The Hub hands the Node the W3C context of its spans (protocol v1, optional):

- `automation.start` carries `trace` of `xenon.session.create` (the `xenon.session` span only
  starts after Appium has answered);
- each tunnel request carries `trace` of its `xenon.command` span.

It is sent only to Nodes, never to a client, and only when the span has a valid context. The Node
reads it with the SDK's W3C propagator, under the Hub's bounds (256 and 512 characters); anything
unreadable starts a trace of its own.

**Spans:**

- `xenon.node.automation.start`, a child of the create, with `xenon.node.appium.start` and
  `xenon.node.wda.start` under it. A failed start is an error, carrying only its code.
- `xenon.node.command <route>` for each tunnelled request, under the command's span, else under the
  session's start. Named by its route without ids, as the Hub names its own. Carries method,
  status and W3C error code.
- `xenon.node.session.stop` around a session's teardown, under its start. It lasts until the
  session's log uploads, started during the teardown, have ended.
- `xenon.node.cleanup`, a trace of its own, since no context comes with `device.cleanup`.
- `xenon.node.artifact.upload`, under whatever span is current: kind, size, session.

**Attributes:** the Hub's names (`xenon.session_id`, `xenon.device.udid`,
`xenon.device.platform`, `xenon.command`, `http.request.method`, `http.response.status_code`,
`xenon.webdriver.error`), plus `xenon.artifact.kind` and `xenon.artifact.size_bytes`. Each is set
one by one, never from a command's params.

**Never on a span:**

- a credential, lease token or signed URL;
- a body, or Appium's error message;
- a lease's end reason, which a person may have written.

**Only these spans are exported.** They have their own target, `xenon_node::otel`, and a per-layer
filter admits nothing else: no log line becomes a span event, and no dependency's span is sent.
They never appear in the log, and `RUST_LOG` filters only the log.

**Resource:** `service.name` is `xenon-node` unless `OTEL_SERVICE_NAME` or `service.name` in
`OTEL_RESOURCE_ATTRIBUTES` says otherwise. It also carries `service.version`, `host.name`,
`process.pid` and `os.type`, then whatever `OTEL_RESOURCE_ATTRIBUTES` holds.

**Bounded:**

- the Tokio batch processor holds at most 2048 spans and drops more;
- batches are 512 spans, each export at most 5 s;
- shutdown waits at most 3 s for the last batch.

A failed export is not logged: the SDK's internal logs are off.

**Crates** (owner approved 2026-11-29), all `default-features = false`:

- `opentelemetry` 0.31.0;
- `opentelemetry_sdk` 0.31.0 (`trace`, `rt-tokio`, and the async-runtime batch processor);
- `opentelemetry-otlp` 0.31.1 (`trace`, `http-proto`, `reqwest-client`);
- `tracing-opentelemetry` 0.32.1.

The 0.31 line sends through reqwest 0.12, the Node's own client (rustls, OS roots, no redirects).
Later lines move to reqwest 0.13, a second HTTP stack. `tonic` comes in with its `codegen` feature
only, for the protobuf message types; there is no gRPC transport and no OpenSSL.

### Live events (`events/LiveEvents.ts`, `GET /xenon/api/v1/events`)

`GET /xenon/api/v1/events` (`devices:read`) is a streamed NDJSON response. It is a stream rather
than a WebSocket, so it goes through the normal authentication.

- **Lines:** `{"type":"hello"}` first, then events, with `{"type":"ping"}` every 15 s:
  - `device.state`: a `device_events` row, with the device's udid, name, platform and host;
  - `session.started` and `session.ended`: from the `Session` table;
  - `node.online` and `node.offline` (`node: {id, name}`): a Node's up or down by `nodeIsUp`
    (row `ONLINE` and a heartbeat within 2 minutes, the lab's rule, ADR-0033). A stale heartbeat
    changes no row, so these come from state, not a cursor: each organisation's poll remembers
    every Node's up or down, from a baseline taken when the poll starts, and sends only flips;
  - `healing.healed`: a `healing_events` row (ADR-0031) with its session, udid, platform, command,
    both locators and the confidence; never a fingerprint or a typed value. Read from `created_at`
    inclusive, `HEAL_LAG_MS` (5 s) behind the newest heal read, skipping ids already said: a heal is
    stamped inside its transaction but visible only at its commit, so another heal committing in
    between must not move the cursor past it. The newest heal moves the window no later than the
    read that saw it, so a heal stamped in the future (another Hub's clock ahead, a clock stepped
    back) does not skip the heals stamped before it. A heal stamped before the poll began is not
    announced; one that commits more than 5 s after its stamp can be missed, when other heals moved
    the window past it meanwhile.
- **Source:** read from Postgres, so a viewer sees what every Hub process did. There is one poll per
  organisation with viewers, every second, and none without.
- **Who sees what:**
  - Each viewer gets only its organisation's events.
  - Through `HiddenDevices`, it gets only what it may see: team pools (ADR-0038) through
    `TeamVisibility`, and a viewer's own sessions (and their heals) always show. Node events are
    not filtered: team pools hide devices, not Nodes, as `GET /v1/nodes` lists them all.
- **Ending:** the credential is resolved again every 10 s, so a revoked key, an ended sign-in or a
  lost permission ends the stream. A viewer that cannot keep up (1 MiB queued) is dropped.
- **Dashboard:** follows the stream and shows its events in the live activity feed, under the
  event names the feed already reads (device online and offline, state changes, sessions started
  and ended, Nodes connected and disconnected), and heals (`session_healed`) with their locators.

## Consequences

- Session and command spans were checked through the fake Node with an in-memory exporter, and the
  test's trace id was kept on the session.
- Node spans were checked with an in-memory exporter (the start's parent, a command's parent and
  attributes, nothing but the Node's spans exported) and by exporting to a local listener. They
  were not checked against a real collector or with a real device.
- Lease-only spans were checked against a real Postgres with an in-memory exporter
  (`test/session/lease-session-tracing.pg.spec.ts`): ends by DELETE, the lease-expiry sweep and
  startup recovery from another service instance, a queued request served after a "restart",
  timeouts, cancels, groups, an unreadable header, grants refused by the Node, a claim requeued by
  another Hub (no span from the loser) and a DELETE racing the sweep (one session span).
- Not built:
  - spans of the native agents and the `run-test` runtime;
  - heal and recording metrics beyond the heal counter.
- The session poll reads from its cursor inclusive and remembers what it already said about each
  session, so an update written in the cursor's millisecond is neither lost nor repeated. The heal
  poll does the same for heals, by id, over its 5 s window.

## Amended 2026-11-30

Heal and recording metrics are built (XEN-186). The text above stands as it was decided. The new
names are in `METRIC`, and like the others they carry no id:

- `xenon.healing.attempts` (`outcome` `healed`, `none` or `error`, `tier`: the tier that healed,
  or `none`) and `xenon.healing.duration_ms` (same attributes). `error` is a heal that threw, ran
  out of its budget or whose client left. A heal is counted only when a tier actually ran, or when
  it broke. A find no tier reached is not counted: a locator never learnt, one cooling down, an
  unchanged page, or an organisation that allows no tier. So a wait polling an absent element is
  not counted on every poll. `xenon.healing.heals` (by strategy) is unchanged.
- `xenon.recordings.parts` (`outcome` `stored` or `rejected`, `timing` `exact` or `approximate`:
  whether the Node sent the part's first-frame time, ADR-0037) and `xenon.recordings.bytes`
  (`timing`, stored parts only). They are counted by the `artifact.upload_complete` that moves a
  `video` artifact out of pending, so a repeated or concurrent completion is not counted twice. A
  part the Node never completes is not counted.
- Prometheus at `/xenon/api/v1/metrics` (ADR-0033) is still unchanged: it is built from Postgres
  per organisation, and these are process counters.
- No longer "not built": heal and recording metrics.
