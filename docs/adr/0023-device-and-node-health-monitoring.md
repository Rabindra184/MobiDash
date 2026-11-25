# ADR-0023: Device and Node health monitoring

Status: accepted, 2026-11-25 (XEN-105)

## Context

The catalogue asks for a device's battery, storage, memory and temperature (DEV-006), a Node's
host resources (NOD-007) and a `degraded` Node state between online and offline (NOD-006). Until
now the Hub knew whether a device was connected and whether a Node had a socket open, nothing
else; the dashboard guessed "degraded" from a late heartbeat on its own. The legacy `Device`
columns `batteryLevel`, `thermalStatus` and `storageFree` were filled only by the legacy path.

Two constraints shape it: protocol v1 changes must be optional both ways (`node-protocol.md`), and
iOS may be read only through usbmuxd and lockdown, never `xcrun devicectl` (ADR-0006).

## What a device gives up

Measured on a Galaxy S9+ (Android 10) and an iPhone 17 Pro Max (iOS 27.2.1), 2026-11-25:

| Metric                   | Android (one `adb shell`)                      | iOS (lockdown only)                                            |
| ------------------------ | ---------------------------------------------- | -------------------------------------------------------------- |
| Battery level, charging  | `dumpsys battery` level/scale, status, powered | `com.apple.mobile.battery`: capacity, charging, external       |
| Battery temperature      | `dumpsys battery` temperature (tenths of °C)   | **not readable**                                               |
| Battery condition        | `dumpsys battery` health                       | not read (cycle count exists in `diagnostics_relay`; unused)   |
| Storage (data partition) | `df -k /data`                                  | `com.apple.disk_usage`: TotalDataCapacity, AmountDataAvailable |
| Memory                   | `/proc/meminfo` MemTotal, MemAvailable         | **not readable**                                               |
| Thermal status           | `dumpsys thermalservice` (Android 10+)         | **not readable**                                               |

On iOS 27 the `diagnostics_relay` `AppleSmartBattery` registry entry has no `Temperature` key
(older iOS had one), MobileGestalt answers `MobileGestaltDeprecated`, and no lockdown domain
reports memory or a thermal state. The Node therefore reports `unsupported: ["memory",
"temperature", "thermal"]` for iOS, and the dashboard says "Not readable on iOS" rather than
leaving a blank (catalogue rule: unsupported is reported, never faked).

## Decision

### Health rides on the heartbeat

`node.heartbeat`'s payload, `{}` until now, gains an optional `health`: `sampled_at`, `host`
(`cpu_count`, `load_1m`, memory total and available, total and free disk of the file system
holding the Node's state) and `devices[]` (per udid: `battery`, `storage`, `memory`, `thermal`,
`unsupported`, `error`; at most 256). Every metric is optional: absent means "not read this time".

- Not a new message type: a Hub that does not know a Node-sent type closes the connection, so a
  new Node would be shut out by an older Hub.
- Not inventory: inventory is a full snapshot reconciled in a transaction and drives connection
  state; a battery dropping 1% must not rewrite the device list.
- An older Hub ignores the field (unknown properties are ignored); an older Node never sends it.

The Node samples in a background task every 60 s (`XENON_HEALTH_INTERVAL_S`, 5 to 240, `0` off),
each device with a 15 s limit, and puts the newest sample on the next heartbeat only, once per
connection. A slow `adb` or lockdown call therefore never delays a heartbeat. A malformed sample is
an invalid message like any other: the Hub closes the connection.

### The Hub keeps the newest sample only

`nodes.host_health` and `Device.health` (JSONB) with `health_reported_at` (the Hub's clock). Written
with raw SQL by the gateway, so a sample does not touch `updatedAt` (cleanup claims are ordered by
it) or the `device_events` trigger (state columns only). A device's sample is written only to the
row of the Node that reported it (`node_id` and `udid`), never to a same-udid row on another Node.
Values are range-checked again on the Hub. No history table: trends and health scoring (DEV-017)
need retention and organisation scoping, a separate decision.

### `degraded` is worked out when read, and informs only

`GET /xenon/api/v1/nodes` returns `status`: `offline` without a live connection on this Hub;
`degraded` when connected and any of

| Reason            | Rule                                                       |
| ----------------- | ---------------------------------------------------------- |
| `host_disk_low`   | less than 5 GiB free where the Node keeps state            |
| `host_memory_low` | less than 5% of memory available                           |
| `host_overloaded` | one-minute load above 2 per CPU                            |
| `health_stale`    | the last sample is older than 5 min (sampling has stopped) |

otherwise `online`, including a Node that never sends samples (older agent, sampling off). The
host sample is cleared when a Node says hello, so a Node restarted without sampling, or back after
an outage, is judged only on what it reports on this connection. The status is not stored: `nodes.status` is written at hello and close and would lag a crash, and a
stored verdict would go stale as soon as thresholds change. Free disk is absolute, not a share:
5% of a 1 TB disk is 50 GB, more than enough, while a recording can take 1 GiB.

Degraded changes no decision: leases, queueing and selection treat its devices as before. Draining
or deprioritising a degraded Node is NOD-010 / NOD-016.

### Device warnings

`GET /xenon/api/v1/devices` returns `health`, `healthReportedAt` and `healthWarnings`, computed by
the Hub: `battery_low` (under 20% and not charging), `battery_hot` (45 °C or more),
`battery_failing` (condition other than good), `storage_low` (under 1 GiB free), `memory_low`
(under 5% available), `thermal_throttling` (moderate or worse), `health_unreadable`. Shown beside
the values in the dashboard (not for a device that is not connected, whose sample is history);
never used to choose or refuse a device. `batteryLevel` and
`thermalStatus` now come from the sample, falling back to the legacy columns.

### Host metrics without a new dependency

`libc` (`getloadavg`, `statvfs`) plus `/proc/meminfo` on Linux and `sysctl hw.memsize` with
`vm_stat` on macOS (free + inactive + speculative + purgeable pages as available). `sysinfo` would
have covered Windows too, at the cost of a large dependency for six numbers; Windows Nodes report
CPU count and nothing else for now.

## Consequences

- The dashboard shows battery, temperature, thermal status, storage and memory in a device's
  Details dialog, a warning line on the device card, and host CPU, memory and free disk plus the
  degraded reasons on the Nodes screen. Its own heartbeat-age guess remains only for an older Hub.
- A device row is written once a minute per device, without a transaction or history; at hundreds
  of devices per Hub this is a few writes a second.
- Not verified: Linux and Windows hosts, Android below 10 (no thermal status), the Pixel 9 Pro XL
  (not attached), and whether lockdown sampling disturbs a live iPhone capture. On the test iPhone
  the capture helper found and opened the device but never got a first frame, with sampling on and
  then off; the off run came after sampling on the same plug-in, so it is not a clean control. The
  devicectl failure of ADR-0006 looks different (the device drops about 10 s into a working
  capture). To check: phone awake and unlocked, a stream open with `XENON_HEALTH_INTERVAL_S=0`,
  then with `10`, across at least three samples, watching for the stream ending.
