# ADR-0040: OpenTelemetry traces and live events on the v1 path (XEN-188)

Status: accepted, 2026-11-27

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

**Metrics.** The counters and histograms carry no id as an attribute:

- `xenon.sessions.started` and `xenon.sessions.ended` (platform, outcome or result);
- `xenon.session.start_ms`;
- `xenon.commands` and `xenon.command.duration_ms` (status class);
- `xenon.healing.heals`.

Prometheus at `/xenon/api/v1/metrics` (ADR-0033) is unchanged.

**Not traced:**

- `POST /v1/sessions` leases without Appium;
- recordings;
- OTLP log export.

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
- Node spans were checked with an in-memory exporter (the start's parent, a command's parent and
  attributes, nothing but the Node's spans exported) and by exporting to a local listener. They
  were not checked against a real collector or with a real device.
- Not built:
  - spans of the native agents and the `run-test` runtime;
  - spans on lease-only sessions;
  - heal and recording metrics beyond the heal counter;
  - OTLP logs;
  - healing events in the live stream.
- The session poll reads from its cursor inclusive and remembers what it already said about each
  session, so an update written in the cursor's millisecond is neither lost nor repeated.
