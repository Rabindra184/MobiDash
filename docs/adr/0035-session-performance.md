# ADR-0035: CPU and memory per session (XEN-138)

Status: accepted, 2026-11-28

## Context

The Xenon plugin samples every Appium session's CPU and memory and shows them beside the run
(`GET /sessions/:id/metrics`):

- **Android:** one `adb shell` every 2 s reads `/proc/stat`, `/proc/meminfo` and, for the app
  under test, `/proc/<pid>/stat` and `VmRSS`. The app is `appium:appPackage`, else the foreground
  app from `dumpsys activity activities`, rechecked every 10 s.
- **iOS:** device CPU only, from `ios sysmontap` (go-ios).
- At most 900 samples are kept in memory; sampling gives up after 5 failures in a row.

The orchestrator had no equivalent (PERF-004/005).

## Decision

### Asking for it

On by default for every `/wd/hub` session, like failure screenshots (ADR-0026). Turned off with
`xenon:metrics: false`; the plugin has no switch and always samples.

`automation.start` carries `metrics { app_package? }`, but only to a Node that lists
`session.metrics` in `supported_commands`. The Node's batches are a message type an older Hub
would refuse, so a Node sends them only when the Hub asked. `app_package` is
`appium:appPackage` only when it is a Java package name; the Node checks the same pattern again
before anything reaches the device's shell, including a name read from `dumpsys`.

### On the Node: `metrics.rs`

**Android** is the plugin's sampler, ported:

- device CPU % = `1 − Δidle / Δtotal` (the first 8 fields of `cpu`; idle + iowait);
- app CPU % = `Δ(utime + stime) / Δtotal`, a share of the whole device, only while the pid is
  unchanged: a restarted app gives no figure for that sample, never a spike;
- memory in MB: device used = `MemTotal − MemAvailable`, app = `VmRSS`;
- clamped to 0–100, rounded to 0.1; the first sample has no CPU.

**iOS** reads the instruments `sysmontap` service (idevice, on a thread of its own like
`ios_instruments.rs`): `SystemCPUUsage.CPU_TotalLoad` divided by the row's `EnabledCPUs`, else
the phone's `numberOfCpus`; no count, no figure. The rows are read directly: idevice's
`next_sample` keeps one row of each message, and on the test phone (iOS 26) that was usually not
the CPU row. No memory or app figures, as in the plugin.

**Sending.** Samples go to the Hub as `session.metrics` every 5 samples (10 s), with `sent_at`, and
once more with `final: true` when the session ends. While the Hub is unreachable they are kept, at
most 900 (30 minutes), oldest dropped first. The sampler takes no device lock, is stopped first on
every end path, and never fails the session; 5 failed reads in a row stop it.

### On the Hub: `SessionMetricsService`

**Believed only from the device's Node.** The organisation is the Node's, never the message's;
the device must be attached to that Node; the session must hold (or have held, for at most
2 minutes after it ended, for the last batch) that device's ownership lease. Anything else is
dropped.

**Stored** one row per batch (`session_metric_batches`, JSONB samples in the plugin's field
names), moved onto the Hub's clock by `now − sent_at`. At most 2000 batches a session (about 5.5
hours). Stored off the gateway's message queue; a connection with 8 batches being stored drops the
next rather than queue it. Kept `XENON_METRICS_RETENTION_DAYS` (30; 0 forever), swept hourly in
chunks.

**What it reveals.** Without `appPackage`, each sample names the foreground app, so on a personal
phone the stored figures say which apps were open during the session, readable by the session's
organisation. A session that names its app records only that app's figures.

**Read** at `GET /xenon/api/v1/sessions/:id/metrics?after=<epoch ms>`, in the plugin's shape
(`platform`, `intervalMs`, `appId`, `series`, `recording`, `samples`). Readable like the session's
commands: by its organisation, a viewer too. CPU and memory figures are not sensitive the way a
capture is. Another organisation's session is 404.

**Dashboard.** The session's evidence panel has a Performance section: latest, peak and average
beside a line of the run, polled while the session runs.

## Consequences

- Sampling costs one short `adb shell` every 2 s on Android, and one held instruments
  connection on an iPhone.
- Not built:
  - thresholds and assertions (PERF-011);
  - trends across runs (PERF-012);
  - frame rate, network usage, battery;
  - app figures on iOS;
  - sampling outside `/wd/hub` sessions (native runtime, manual control);
  - the plugin's REST path `/xenon/api/sessions/:id/metrics`.
