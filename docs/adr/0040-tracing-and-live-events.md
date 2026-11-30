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
- Not built:
  - spans for the Rust Node;
  - spans on lease-only sessions;
  - heal and recording metrics beyond the heal counter.
- The session poll reads from its cursor inclusive and remembers what it already said about each
  session, so an update written in the cursor's millisecond is neither lost nor repeated. The heal
  poll does the same for heals, by id, over its 5 s window.
