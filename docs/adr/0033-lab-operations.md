# ADR-0033: Lab operations: health, utilisation, metrics and alerts

Status: accepted, 2026-11-27

Superseded in part by XEN-070 (2026-11-29): the legacy Overview is gone; every dashboard page reads
v1 routes.

## Context

The Hub runs devices and sessions, but the people who run a lab could not see it. In the feature
catalogue, operations and analytics had no item done; four of them are P0:

- ANA-014, a platform health dashboard;
- OPS-001, a status dashboard;
- OPS-003, metrics, which only the legacy path had;
- ANA-003, trends.

Nobody was told when a Node died or the queue stalled.

The data was already there:

- `device_events` holds every lifecycle and connection change of a device, written by a trigger;
- `nodes` holds each Node's status and last heartbeat;
- `session_requests` holds the queue;
- `Session` holds each run's result;
- `session_requests.lease_id` → `device_leases.device_id` ties a session to the exact device it
  ran on;
- nothing in the v1 path deletes those rows (device events cascade only when a device is
  removed).

## Decision

Everything is per organisation, read from Postgres, and needs `devices:read`. Changing alert
settings needs `devices:maintain`.

### Lab health: `GET /xenon/api/v1/lab/health`

| Field       | What it holds                                                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nodes`     | Each Node with status `online`, `degraded` or `offline`, and its counts.                                                                                       |
| `devices`   | Counts by lifecycle and by connection state.                                                                                                                   |
| `attention` | Nodes offline or degraded; devices quarantined, in maintenance, disconnected (on a Node that is online), stuck in cleanup, or with health warnings (ADR-0023). |
| `queue`     | Requests waiting and the oldest wait.                                                                                                                          |
| `last24h`   | Sessions, from `RunHistory.summary` so it agrees with the Sessions page; quarantines and cleanup failures (`cause = 'cleanup.failed'`), from `device_events`.  |
| `alerts`    | The open alerts.                                                                                                                                               |

**When a Node is offline.** One rule, the same for the page, the metrics and the alerts, and good
for several Hubs: `nodes.status <> 'ONLINE'`, or no heartbeat for `NODE_STALE_MS` (2 minutes; a
Node heartbeats every 5 s by default). Degraded is worked out from its host health as before (ADR-0023).
The Node gateway applies the same rule to Nodes not connected to it, at start and every 30 s, and
disconnects their devices (`node.silent`, `device-lifecycle.md`), so a Node whose Hub died does not
keep its devices `CONNECTED`. `nodeIsUp` and `NODE_STALE_MS` live in `node-gateway/health.ts`.

**The queue** counts requests in `QUEUED` or `DISPATCHING` whose deadline has not passed, sessions
and SDK leases alike, a group once.

### Utilisation: `GET /xenon/api/v1/lab/utilisation?days=1..90&by=device|node`

Each device's time in the window is split into exclusive shares that add up to the time the
device was known in it. The device's states at the window's start come from its last earlier
event; one timeline carries both states.

| Share         | When                                                         |
| ------------- | ------------------------------------------------------------ |
| `maintenance` | lifecycle `MAINTENANCE`                                      |
| `quarantined` | lifecycle `QUARANTINED`                                      |
| `offline`     | connection not `CONNECTED` (any other lifecycle)             |
| `inUse`       | `LEASED` or `EXECUTING`                                      |
| `reserved`    | `RESERVED`                                                   |
| `cleanup`     | `CLEANUP`                                                    |
| `available`   | `AVAILABLE` and `CONNECTED`: the Hub's own rule for leasable |
| `preparing`   | `DISCOVERED` or `REGISTERED`                                 |

**Derived from the shares:**

- `utilisation` = `inUse` / known time;
- `availability` = 1 − (`offline` + `maintenance` + `quarantined`) / known time.

**From the sessions** (`Session` → `session_requests` → `device_leases.device_id`):

- the sessions started in the window;
- failed and passed, by `STATUS_BUCKETS`;
- `failureRate`.

**By Node**, a Node sums its devices' shares and sessions. A Node's own uptime has no history yet,
so it is not reported.

### Metrics: `GET /xenon/api/v1/metrics`

Prometheus text exposition (0.0.4), scraped with an API key (`Authorization: Bearer xk_…`) for one
organisation.

- **Gauges for now:**
  - devices by `state`, `connection` and `platform`;
  - Nodes by `status`;
  - the queue's waiting requests and its oldest wait;
  - sessions running;
  - open alerts by `kind`.
- **Gauges for the last 24 hours:** sessions by `result`, quarantines, cleanup failures and
  heals.

The 24-hour figures are gauges, not counters: the rows under them can go (a removed device takes
its events; heals are kept 90 days), and a counter must never go down. No label carries a udid or
a name, so cardinality stays bounded. Each organisation's text is cached for 5 s.

### Alerts

**Settings** (`lab_alert_settings`, one row per organisation, defaults when absent):

- `nodeOfflineMinutes`, 5;
- `deviceOfflineMinutes`, 30;
- `queueWaitMinutes`, 15.

`0` turns a rule off. They are read and changed at `/xenon/api/v1/lab/alert-settings`; a change is
audited (`lab.alert_settings`).

**Rules**, checked by a sweep every 30 s:

| Kind             | Opens when                                                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node_offline`   | a Node has been offline (the rule above) for longer than its threshold                                                                                      |
| `device_offline` | a device not in maintenance has been disconnected for longer than its threshold, on a Node that is online; a dead Node raises one alert, not one per device |
| `queue_stalled`  | the oldest waiting request has waited longer than its threshold                                                                                             |

Quarantines already have their own webhook, `device_quarantined` (ADR-0028), and show on the page.

**Incidents** (`lab_alerts`) have one row per organisation, kind and subject, under a plain unique
key:

- **Opening** is a conditional upsert that turns a `resolved` row (or no row) `open` and returns it.
- **Resolving** is `UPDATE … WHERE state = 'open' RETURNING`.
- **Webhook:** only when a row comes back is the `lab_alert` event queued, through
  `xenon_webhook_enqueue`, in the same transaction.

So several Hubs sweeping at once open and resolve an incident once. The payload is
`{ alertId, kind, state, subjectType, subjectId, subjectName, openedAt, resolvedAt, detail }`.

**After a restart.** The sweep waits `ALERT_GRACE_MS` (3 minutes) after the Hub starts. Nodes need
that long to reconnect, and every heartbeat looks stale until they do. A restart therefore raises
no alert storm.

### Stream health (STR-012, 2026-11-27)

The one part not read from Postgres. The stream relay keeps, in the Hub's memory, what it saw of
device screen streams (`stream/StreamHealth.ts`): each open stream's viewers, time to its first
picture, frames and bytes over the last 5 s and last frame; and for the last hour, each start,
each start that failed (`node_refused`, `open_timeout`), each stream that stopped while someone
watched, and each viewer cut off as too slow (`1013`). Causes are the relay's own names, never
the Node's message.

- `GET /lab/health` adds `streams`: `available` (false when the Hub runs no relay), `open`, and
  `lastHour` with start quantiles, failures by cause, drops, slow viewers and the devices whose
  screens failed to start. A device hidden from the caller is left out of the lists, like
  attention items; totals keep it.
- `/metrics` adds gauges: `xenon_streams_open`, `xenon_stream_viewers`,
  `xenon_stream_starts_last_hour{outcome}`, `xenon_streams_dropped_last_hour`,
  `xenon_stream_slow_viewers_last_hour`. OpenTelemetry gets counters and a histogram
  (`xenon.streams.starts`, `xenon.stream.start_ms`, `xenon.streams.dropped`,
  `xenon.streams.slow_viewers`).
- **Per Hub, reset at restart.** Each Hub reports its own streams; scrape every Hub. No alert,
  webhook or table is built on it: alerts need Postgres so several Hubs agree.
- **Frame rate is information, not a fault.** A screen that does not change may send no frames,
  so a low rate or an old last frame raises nothing; failed starts and drops do.

### The dashboard

A **Lab** page shows all of the above, plus the alert settings for those who may change them. It
reads only v1 routes, so it is for every role. The legacy Overview stays for platform admins until
it is retired.

## Consequences

- A lab can be watched by Prometheus and told about outages through its webhooks and Slack.
- Not built:
  - per-Node uptime history, and parallel utilisation (ANA-009);
  - cost and capacity (ANA-010), and scheduled reports (ANA-012);
  - alert channels other than webhooks (email, paging);
  - traces (the T of OPS-003).
