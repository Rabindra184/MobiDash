# ADR-0035: CPU and memory per session (XEN-138)

Status: accepted, 2026-11-28; thresholds, trends and iOS app figures 2026-11-29; the session's
app in any spelling, or a library app, 2026-12-06 (ADR-0060)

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
would refuse, so a Node sends them only when the Hub asked. `app_package` is the session's app
(`session/sessionApp.ts`: the test's `appPackage` in any spelling Appium reads, bare or prefixed,
at the top level or inside `appium:options` or `options`, else the library app it names in
`appium:app`, ADR-0060) only when it is a Java package name; the Node checks the same pattern
again before anything reaches the device's shell, including a name read from `dumpsys`.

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
the CPU row. App figures came later (below); the plugin reads none.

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

**What it reveals.** Without an app (`appPackage` or a library app), each sample names the
foreground app, so on a personal phone the stored figures say which apps were open during the
session, readable by the session's organisation. A session that names its app records only that
app's figures.

**Read** at `GET /xenon/api/v1/sessions/:id/metrics?after=<epoch ms>`, in the plugin's shape
(`platform`, `intervalMs`, `appId`, `series`, `recording`, `samples`). Readable like the session's
commands: by its organisation, a viewer too. CPU and memory figures are not sensitive the way a
capture is. Another organisation's session is 404.

**Dashboard.** The session's evidence panel has a Performance section: latest, peak and average
beside a line of the run, polled while the session runs.

### Thresholds and assertions (PERF-011, 2026-11-29)

**Names.** The plugin has none to keep: its design (`2026-10-02-session-performance-design.md`)
lists threshold alerts and comparing sessions as out of scope, and its `xenon:minBatteryLevel` and
`xenon:maxThermalStatus` are allocation gates on a device's health, not limits on a run. So the
names are Xenon's own, and the figures are the read's sample fields: `appCpu`, `appMemMb`,
`deviceCpu`, `deviceMemMb`.

**Asking for it.** `xenon:performanceThresholds` is an object of figure to a number (its `max`) or
to `{ max?, avg?, p95? }` over the session, e.g. `{ "appCpu": { "max": 80, "avg": 40 }, "appMemMb":
400 }`. It is checked before any device is leased: anything else is refused 400, as is asking for it
with `xenon:metrics: false`. `appCpu` and `appMemMb` limits need the session to name its app
(`appPackage` on Android, `bundleId` on iOS, in any spelling, or a library app in `appium:app`):
without one, an Android Node follows whatever app is in front and an iPhone records no app, so an
app limit would judge other apps' figures or none. A session whose Node does not list
`session.metrics` is not started (500 `session not created`): limits with nothing to judge them by
would read as a pass. The limits are stored once Appium has the session (below), so a Hub restart
keeps them; a row the sweep already made from early batches gets them too, and is judged again at
its roll-up.

**Rolled up once per session.** `session_performance` has one row per session: for each series
its count, sum, peak and 95th percentile (`percentile_cont` over `jsonb_array_elements` of its
batches), its app and platform, and its verdict. The app is the one sampled most: a session
following the app in front may sample others now and then (a camera, a system dialog), and only
the chosen app's samples count as the app's figures; the device's figures count every sample. It is written when the session's `final` batch
is stored, off the gateway's queue as the batch itself is. A session whose last batch never comes
(its Node died, its connection was lost) is rolled up by a sweep every minute once its batches
have been quiet for 2 minutes, and again if more arrive later (`summarized_at` is the newest batch
it read, on the database's clock, as are the sweep's "quiet" and its window: `received_at` is
stamped by Postgres, and a Hub whose clock ran ahead would otherwise skip batches not yet
stored); the sweep reads only the batches received since its last complete
run (the last day after a Hub start), looks at each of those sessions through its own index, and
takes 50 sessions a run. A session with limits that ended with no batch at all is judged `no_data`.

**The verdict.** `breached` if any limit is over (a value equal to its limit passes); else
`no_data` if a limit had no samples (an iPhone has no device memory figures; a session without its app
none for it); else `passed`. `none` for a session without limits, `pending` until rolled up.

**It flags, it never fails the session.** The last batch arrives after the lease has ended, when
the session's result, its failure filing (ADR-0036) and its webhooks are already committed;
rewriting the result then would contradict all three. The verdict is shown beside the result:
`performance` on each session of `GET /sessions` and its export (a last CSV column), `overLimit`
counts on the summary and on builds, an `overLimit=true` filter, and the limits with each value in
the session's metrics read (`performance`).

**Failing a test.** `xenon: assertPerformance` (Hub-answered, like `xenon: step`) checks the
limits given (`{ appCpu: { max: 80 } }`), else the session's own, against the samples stored so
far. Over a limit it answers a WebDriver error (`unknown error`, "Performance over its limit:
appCpu max 92.1 > 80"), so the test fails where it asked. Batches arrive every 10 s, so the newest
seconds are not counted; with nothing to judge by it answers `{ verdict: "no_data" }` rather than
fail or pass. Each assertion is a timeline step (`performance: passed`, ...). It is in the one list
of Hub-answered scripts, so `xe: assertPerformance` and the MCP `xenon_execute_script` answer it
too.

### Trends (PERF-012, 2026-11-29)

`GET /xenon/api/v1/sessions/performance-trends?by=day|build&app=&platform=` plus the session
listing's filters. It reads `session_performance` joined to `Session`, never the raw batches, so a
month of trend is one row per session and survives the batches' 30-day retention; the rows are
kept as long as the organisation. Per day (UTC; 30 days unless asked, 92 at most) or per build
(the 30 most recent): sessions, sessions over their limits, and for each figure the
sample-weighted mean, the mean of the sessions' own 95th percentiles, and the peak. App CPU is a
share of the device and memory varies by phone, so a trend means something for one app on one
platform; the answer lists the apps and platforms the filter has figures for, and the dashboard
draws the commonest unless one is chosen; on a build's page, the app that build ran. Sessions on devices hidden from the caller (ADR-0038)
are left out of every figure, except the caller's own, through the listing's own scope. App names
are readable to the organisation's members as the session read already makes them.

The dashboard draws it on the Sessions page (per day, the page's filters) and on each build (per
build, the build marked), as an average and a p95 line on one zero-based scale with a table of the
same figures.

### App figures on iOS (2026-11-29)

Built and checked on an iPhone (iPhone18,2, iOS 27.2.1) with `examples/ios_app_metrics.rs`, which
runs the Node's sampler and prints what it would send.

- **Asking for it.** The Hub sends `metrics.app_bundle_id` for an iOS session whose app (its
  `bundleId` in any spelling, else a library app it names) is a bundle id; both sides check it.
  Without it the iPhone sampler asks the phone for what it did before (`procAttrs` `[pid]`) and
  records device CPU only.
- **Which process.** Instruments' process control answers `processIdentifierForBundleIdentifier:`
  with the app's pid (0 when it is not running). It is asked every 2 s until the app runs, then
  every 10 s, so a restarted app is picked up. A second instruments connection over the same
  tunnel fails ("device socket io failed"), so process control and the tap share one connection;
  a channel handle borrows its connection, so the two are addressed by channel number, read from
  the handle's debug form (idevice keeps it private). When that number cannot be read, or process
  control does not open, the session is sampled without app figures.
- **What the phone sends.** With `procAttrs` `[pid, cpuUsage, physFootprint]`, a `Processes` row
  keyed by pid, separate from the `SystemCPUUsage` row: a sample waits for the processes row after
  its load row. The sum of every process's `cpuUsage` matched `CPU_TotalLoad` to within about two
  points over seven samples, so it is summed over the cores the same way: app CPU % =
  `cpuUsage / EnabledCPUs`, a share of the device as on Android. `physFootprint` is bytes (what
  Xcode's memory gauge shows). A process's first `cpuUsage` is an archived null: no figure.
- **A suspended app.** A row lists only the processes that ran in its interval: Settings in the
  background was in the first row and none after, SpringBoard in every one. A missing pid may also
  be an app that died, so its sample has no app figures and process control is asked again at
  once. Once it answers the same pid, the app is suspended: 0 % CPU with its last footprint for
  that pid, never one of an earlier pid.
- **Pairing rows.** Each load row's end falls inside its processes row's interval
  (`StartMachAbsTime`, `EndMachAbsTime`; the processes row ends some tens of milliseconds later),
  so the two are paired by that, whichever comes first; without stamps, in the order they come. A
  load row with no processes row is sent without app figures, also when the session stops or the
  connection drops. The channel number is read from idevice's `Channel` debug form; a test pins
  that against idevice's own type, so an upgrade that changes it fails the build's tests rather
  than turning app figures off.
- **Found on the way.** Asking for the system attribute `vmPageSize` stops the tap, so it is never
  asked. The first load row of a connection is not a load over an interval (it read 100 %, or 0
  over one core), so it is skipped, as Android's first sample has no CPU.
- **Not read: device memory on iOS.** `physMemSize` and `vmFreeCount` come in pages and the page
  size cannot be asked for (above); a guessed page size is not a figure.

## Consequences

- Sampling costs one short `adb shell` every 2 s on Android, and one held instruments
  connection on an iPhone.
- One `session_performance` row per session, kept with the organisation; rolling a session up
  reads at most its 2000 batches once.
- Not built:
  - frame rate, network usage, battery;
  - device memory on iOS (above);
  - limits or trends per organisation by default (limits are per session);
  - sampling outside `/wd/hub` sessions (native runtime, manual control);
  - the plugin's REST path `/xenon/api/sessions/:id/metrics`.
