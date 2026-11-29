# ADR-0040: OpenTelemetry traces and live events on the v1 path (XEN-188)

Status: accepted, 2026-11-27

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

**Metrics.** The counters and histograms carry no id as an attribute:

- `xenon.sessions.started` and `xenon.sessions.ended` (platform, outcome or result);
- `xenon.session.start_ms`;
- `xenon.commands` and `xenon.command.duration_ms` (status class);
- `xenon.healing.heals`.

Prometheus at `/xenon/api/v1/metrics` (ADR-0033) is unchanged.

**Not traced:**

- `POST /v1/sessions` leases without Appium;
- the Rust Node, which has no OpenTelemetry;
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
- Not built:
  - spans for the Rust Node;
  - spans on lease-only sessions;
  - heal and recording metrics beyond the heal counter;
  - OTLP logs;
  - healing events in the live stream.
- The session poll reads from its cursor inclusive and remembers what it already said about each
  session, so an update written in the cursor's millisecond is neither lost nor repeated.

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
