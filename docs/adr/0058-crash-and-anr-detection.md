# ADR-0058: Crashes and ANRs of an Appium session are detected on the Node and filed by the Hub

Status: accepted, 2026-12-02. Catalogue: DBG-007 (crash detection), DBG-008 (ANR detection), with
DBG-016 and DBG-017. Related: ADR-0026 (session evidence), ADR-0035 (session metrics, whose intake
rule is reused), ADR-0036 (failure categories).

## Context

A session's device log and an iPhone's crash reports were stored (ADR-0026) but nobody read them:
a failed test whose app crashed or stopped responding was filed under whatever the WebDriver error
looked like. People had to open the log and search it.

## Decision

**The Node recognises crashes and ANRs; the Hub stores them and uses them to file a failed
session.** Only for an Appium session the Hub names, with device logs on, and only when the Hub
asks: `automation.start` `evidence.crashes: true`. A Node that does not see the flag sends
nothing, so an older Hub never receives the new message.

- **Android, live.** `crash_watch.rs` scans every logcat line the spool writes (`threadtime`,
  `-v year -v UTC`, whole lines across read chunks) for a Java crash (`AndroidRuntime`,
  `FATAL EXCEPTION`, `Process:`), a native crash (`libc` `Fatal signal`, continued by
  `DEBUG`/`crash_dump` lines) and an ANR (`ActivityManager`, `ANR in`, with `PID:`, `Reason:` and
  load lines). Interleaved lines of other processes are skipped without ending a detection. A
  detection ends at 60 lines or 8 KiB, 2 s after its last line, when another starts, and at the
  end of the capture.
- **iPhone, at the end.** Each crash report the Node stores as an artifact (ADR-0026) is also
  reported, but only reports of `bug_type` 309 and 109 are crashes; spindumps and jetsam reports
  stay artifacts only. The process is the report's `bundleID` (so it matches the session's app),
  else its app name, process name or file-name prefix. A termination code `0x8badf00d` (the
  watchdog) is an ANR. Simulators write no reports, so report nothing.
- **Message `session.crash`** (Node to Hub, optional): `session_id`, `kind` (`crash`/`anr`),
  `process` (at most 256 bytes), `pid?`, `at` (epoch ms, UTC), `summary` (at most 8192 bytes, cut at
  a line), `source` (`logcat`/`ios_crash_report`), `artifact?`. At most 50 per session, counted on
  both sides; the Node says so once, with the count only.
- **Storage.** `session_crashes` (one row each, index `(session_id, at)`), kept like
  `session_commands`: no retention sweep, bounded by the 50 per session. `app` is true when the
  process is the session's own app (its `appPackage` or `bundleId`, else the library app it names
  in `appium:app`, ADR-0060; or an Android sub-process `<package>:<name>`), false for another
  process, null when the session names no app.
- **Intake rule.** The Hub believes a crash only from the device's own Node, for a session holding
  its lease or whose lease ended within **15 minutes** (an iPhone's reports are sent after
  uploads that retry for up to 10 minutes). The organisation comes from the Node's row. More than
  50, an oversize summary or process, or an unknown session: dropped. Nothing a crash says is
  ever logged or audited; no webhook, no live event.
- **Filing.** When a v1 session fails, or a crash arrives for a session already failed, the earliest
  crash of the session's app files it under `APP_CRASH` (crash) or the new `APP_NOT_RESPONDING`
  (ANR, its own runbook text). When the session names no app (`app` null: only `appium:app` given,
  with a URL or path rather than a library app), no crash files it: Play services, a system app or
  Appium's own server crash often enough to misfile it; the crashes are still recorded and shown.
  Every crash the Hub attributed to the session counts; the phone's own clock only orders them, so a
  skewed phone cannot move a crash outside the session. A session that passed is never re-filed. The
  Hub's own end reasons (`HUB_*`, lease ends) keep their category: they say why the Hub ended it.
  Re-filing runs under the same lock as the first filing, so a late report cannot leave a stale
  category; the listener never waits on the AI path.
- **Reading.** `GET /xenon/api/v1/sessions/:id/crashes` (`artifacts:read`, the session's
  visibility), `crashes.json` in the bug report ZIP, and a Crashes section on the dashboard's
  session page above the device log: time, the word "Crash" or "Not responding", the process, "app"
  when it is the session's, the first summary line, expandable, and a link to the crash report
  for iPhone rows.

## Alternatives rejected

- **Parsing the stored device log at the end.** It would miss the moment, cannot be cut off at the
  Hub's size limit, and makes the Hub read app text it otherwise never sees.
- **A phone-clock window for re-filing.** Phones drift; the Hub already decided which crashes
  belong to the session when it accepted them.
- **A retention sweep for the rows.** Capped at 50 per session and consistent with
  `session_commands`; retention can follow both together.

## Known limits

- An iPhone's reports arrive after the session ends (about 4 s after, up to the upload retry
  time); a session filed as another failure is re-filed when the app's report arrives, within 15
  minutes.
- A crash during a lease timeout shows as the timeout (Hub end reasons win).
- A spool write or rename error, or the 5 s stop timeout when the capture ends, can lose a
  detection still open.
- A session naming its app only by a URL or path in `appium:app` (no `appPackage` / `bundleId`)
  is never filed by a crash, even its app's own; the crash is still shown. A library app named
  there (ADR-0060) is the session's app. A crash of another app is recorded with `app: false`
  and never files the session.
- An Android process renamed away from the package or `package:name` is `app: false`.
- A crash in an unusual iPhone report type (not 309/109) is missed.
- An ANR detection can be continued by unrelated `ActivityManager` lines for up to 2 s.
- A crash from a stale Node within 15 minutes of a session's end is accepted (still only from the
  device's own Node).
- The Node does not scan the native runtime's tests, only Appium sessions.
- The Node's outgoing message queue is 32 deep: a crash dropped there in a burst (or with the Hub
  away) is lost, and it still counts toward the Node's 50 for the session.
- A native crash's process comes from the `Fatal signal` line, which carries `/proc/self/comm`
  (at most 15 characters, the tail of a long package name), until the DEBUG / crash_dump
  backtrace header (`>>> name <<<`, the full command line) arrives for the same pid and replaces
  it. A crash whose header never arrives within the detection keeps the short name and may be
  `app: false`.

## Real device run

2026-12-02, Samsung Galaxy S9+ (Android 10, over USB), a local Hub and Node from this branch,
Appium 3.1.1 with UiAutomator2, no artifact storage. During an Appium session on
`com.android.settings`, `adb shell am crash com.android.settings` was stored by the Hub about
2.5 s later (the 2 s quiet period plus transport): kind `crash`, process `com.android.settings`
with its pid, `app: true`, source `logcat`, a 10-line summary starting `FATAL EXCEPTION: main`.
The session, ended as failed through `xenon: setSessionStatus`, was filed `APP_CRASH`, and the
dashboard's Logs tab showed the crash in its Crashes section. Neither the Hub's nor the Node's
log held any crash text.

Not run on a device: an ANR, a native crash, iPhone crash reports, a crash of another process
(`app: false`) and a crash re-filing a session already filed under another category; those paths
are covered by unit and Postgres tests only.

## Consequences

- Failed sessions are filed under what happened to the app, and the evidence is one click away.
- One more table and one more Node message, both optional for older peers.
