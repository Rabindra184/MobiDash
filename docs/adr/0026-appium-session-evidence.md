# ADR-0026: Evidence of Appium sessions: timeline, failure screenshots, device logs

Status: accepted, 2026-11-25

Superseded in part by XEN-070 (2026-11-29): the legacy session view and the routes it read are
removed; the dashboard's session page reads v1 only.

Amended by ADR-0062 (2026-12-06): with `xenon:actionEffect` a command's timeline entry also carries
`effect`, whether a tap or typing changed the screen (`changed`, `no_effect`, `unknown`, a reason
and, after typing, whether the field held the text), and the reply carries `X-Xenon-Effect`. Only
result words are stored, never a body or typed text.

## Context

When a test run through `/wd/hub` (ADR-0008) fails, the tester gets the WebDriver error and
nothing else. There is no record of what the session did, no picture of the screen when it
failed, and no device log. XEN-123 ("timeline and evidence") was planned for native-runtime
executions (XEN-122), which are not being built now. This ADR applies it to Appium sessions, which
are the main goal.

These facts shape the design:

- Every WebDriver command passes through `AutomationService` on the Hub, then the Node's tunnel,
  then Appium. The Hub sees the method, path, status and body of each one.
- A failing test usually quits at once. `DELETE /session` stops Appium and the lease ends, so any
  capture after the reply races the session's end. The existing `device.screenshot` command
  captures and uploads in one command of up to 60 s.
- An Appium session on an iPhone has no input runner unless a stream of the phone is open, so the
  iOS still path of `device.screenshot` (XEN-113) has nothing to ask. The session does have its own
  WebDriverAgent (XEN-051), which answers `GET /screenshot` without a session.
- Explicit waits poll `find element` and get `no such element` many times a second.
- Artifacts (ADR-0012) accept a file for a session after its lease has ended, as recordings
  already rely on (ADR-0018).
- `xenon:record` already works through `/wd/hub`: `LeasedSessionService.create` reads it from the
  merged capabilities, as for any v1 session.

## Decision

### Command timeline (DBG-014), on the Hub

- `AutomationService` records each command in a new table, `session_commands`. Each row is keyed
  by the v1 session id (`session_requests.id`, the id artifacts use) and carries `organization_id`.
  It holds the method, the path below `/session/:id`, a readable name (`find element`, `click`,
  `execute mobile: swipe`), the status, the duration, and the W3C error code and message
  (truncated to 1000 characters) on failure.
- The one detail kept is what helps a reader: the locator of a find, the name of a `mobile:`
  script, an attribute name. Request and response bodies, typed text, other script bodies, URLs
  and stacktraces are never stored. A failed send-keys keeps only its error code, because the
  message could repeat the text.
- The session's creation is entry 0, including a creation that failed. When the client did not
  end the session itself, the end is an entry with its reason (lease lost, device connection
  lost, lease expired).
- Writes are queued and batched off the command path. A slow or failing database never delays a
  reply; at worst it loses timeline rows. A session keeps at most its first 20 000 entries.
- `GET /xenon/api/v1/sessions/:sessionId/commands?after=<seq>&limit=` reads a session's timeline.
  Any member of the session's organisation may read it, like the session itself; another
  organisation's session answers 404. Failure screenshots are joined in by request id (below).

### Correlation ids (DBG-018)

- Each reply carries `X-Xenon-Command-Id` (the row id) and `X-Xenon-Session-Id` (the v1 session).
- Each row keeps Appium's session id, the tunnel id and the tunnel request id, plus the client's
  own `X-Request-Id`, `X-Correlation-Id` or `traceparent` if it sent a plain token.
- The Hub's log line for a failed command names the command id and `tunnel#request`. The Node's
  log names the same tunnel and request id for the screenshot it took.

### Steps and verdicts (AUT-027, DBG-003)

- `executeScript('xenon: step', [{ name, screenshot? }])` marks a step on the timeline. With
  `screenshot: true` the Hub sends `device.screenshot` under the session's lease and links the
  artifact to the step.
- `executeScript('xenon: status', [{ status: 'passed' | 'failed', reason }])` records the test's
  own verdict. A quit then ends the session with that result, so a test that failed and then quit
  cleanly is no longer recorded as `success`.
- The Hub answers both itself; Appium never sees them. They are ordinary W3C `executeScript`
  calls, so every client library can send them without a plugin.

### Failure screenshots (DBG-001, DBG-017), on the Node, before the reply

- `automation.start` gains optional `session_id` and `evidence { failure_screenshots,
device_logs }`, both on by default. A client turns them off with `xenon:failureScreenshots:
false` or `xenon:deviceLogs: false`. An older Node ignores both fields; an older Hub sends
  neither, and nothing is collected.
- When Appium answers a forwarded request with status 400 or above, the Node captures the screen
  before it sends the reply back: `adb exec-out screencap -p` on Android, the session's own
  WebDriverAgent on iOS. Only the capture holds the reply, bounded at 5 s. The upload runs on its
  own task, with request id `failure:<tunnel>:<request>`, which is what the timeline joins on.
- A run of identical failures is one failure. An explicit wait polls the same request (same
  method, path and body), and an identical failure less than 30 s after the last one shares its
  screenshot, so a wait of any length costs one capture and one delay.
- Every distinct failure gets a screenshot from a budget of 20 per session, refilled one every
  30 s. A suite's many waits cannot spend the budget, and the failure that ends a long session is
  still captured, while storage stays bounded.
- `DELETE`, `/screenshot`, session creation and `invalid session id` failures are never captured.
- `device.screenshot` on an iPhone uses that WebDriverAgent when no stream's input runner is
  running. It is tried before the instruments screenshot service (ADR-0019), which covers the
  case with neither a stream nor a session.

### Device logs (DBG-004, DBG-005, DBG-006), on the Node

- From `automation.start` until the session's process tree stops, the Node runs
  `adb -s <udid> logcat -v threadtime -v year -v UTC -T 1` (Android) or
  `idevicesyslog -u <udid> --no-colors` (iOS; never `xcrun devicectl`, ADR-0006). It spools the
  output to `<state>.device-logs/`. A log longer than `XENON_DEVICE_LOG_MAX_BYTES` (default
  64 MiB) keeps its **end**, because that is where a failure usually is: the spool is written in
  two halves, the newer replacing the older, and the file starts with a note saying how much was
  dropped. An iPhone's syslog runs at about 1 MB/s (measured below), so keeping the start would
  lose the failure within a minute. The capture starts before Appium does, so a session that
  fails to start still has its log.
- The capture stops wherever the session's tree stops: quit, a Hub-ended lease, a lost tunnel, a
  cleanup or Node shutdown. It therefore stops before a cleanup acts, and the log never shows the
  device being wiped.
- The file is uploaded as a `device_log` artifact (`logcat.txt`, `ios-syslog.txt`) on its own
  task, outside the device stop and the cleanup. It is retried for 10 minutes while the Hub is
  unreachable, and dropped at once when the Hub refuses it.
- **Typed text is cut out before the upload.** The phone's own automation writes it into the
  system log, whatever the test asks for: on iOS, `testmanagerd` logs every string it types,
  secure fields included (`Typing '...'` and three related lines); on Android, the on-device
  Appium server logs its replies, so a field's text read back sits in logcat
  (`AppiumResponse: {..."value":"..."}`). The Node replaces the text on those lines with
  `[hidden]` and keeps every line; a log it cannot mask is not uploaded. Only these known lines
  are touched: what an app logs itself stays, as does any line a later iOS or Appium version
  words differently, so a device log is still sensitive. Seen on real phones on 2026-12-07 (an
  iPhone password field in the syslog; an Android password field was not logged, a plain field's
  read-back was). The live log view (ADR-0029) is not masked, and logs already stored are not
  rewritten. `xenon:deviceLogs: false` keeps none at all.
- The log child dies with the Node: `kill_on_drop`, and a dead Node closes its pipe.
- **An iPhone's crash reports (DBG-006).** After the log upload, on the same task, the Node reads
  the crash reports the phone wrote between the capture's start and the session's end
  (`crash_reports.rs`) and stores each as a `device_log` artifact named like the phone's file
  (`Preferences-2026-12-02-005759.ips`; the dashboard calls it a crash report and still opens the
  syslog first). It uses `com.apple.crashreportcopymobile` over lockdown through the `idevice`
  crate, not `idevicecrashreport`, which has no filter and copied all 175 reports (40 MB) of the
  measured phone in 27 s. Only files changed since the start are read, each is placed by the
  `timestamp` in its `.ips` header (else the file's time) and kept only inside the session's span,
  never after its end, so the next lease's crash is not this session's. At most 20 reports of 8
  MiB each; nothing is removed from the phone. Real phones only, behind `xenon:deviceLogs`.
  The Node waits 4 s after the end (on the task's own time, never the session's) so a crash in
  the last moments is written first; the span still ends at the session's end. A session id over
  64 characters is hashed into the artifact's request id and file name.
  The reports are the phone's, not the app's: anything that crashed during the span is kept,
  including apps outside the test, and the `.ips` text is stored as the phone wrote it, not
  redacted (it holds process and library paths and the app's state at the crash). Anyone
  with `artifacts:read` on the session sees them, like its syslog.
- The log of a session open when the Node stops is lost. On SIGTERM the capture stops with the
  session, but the upload task ends with the process. After `kill -9` nothing is uploaded at all.
  The spool is deleted at the next start rather than uploaded, because the session is over and its
  id is not kept. Keeping it would need the spool retry ADR-0018 has for recordings.

### Recording stays opt-in (DBG-002, STR-010)

Video is not turned on by default for Appium sessions. A client asks for it with
`xenon:record: true`, which `/wd/hub` passes through like any v1 session; verified on the Galaxy
S9+ (see the real-device run).

| For recording by default                            | Against                                                                                                   |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| The most complete evidence of a failure             | No retention yet (XEN-067): every session's video would accumulate in storage                             |
| Testers would not need to know about `xenon:record` | Android at scrcpy's bitrate reaches 1 GiB in under 15 minutes (ADR-0018); suites run hundreds of sessions |
|                                                     | It doubles the encoding work on a device that is also viewed, and adds a capture to every session         |
|                                                     | A video shows everything on screen, passwords included, for runs nobody looks at                          |

A screenshot at the moment of failure, the timeline and the device log answer most "why did it
fail" questions at a few hundred kilobytes a session. Revisit when retention exists. The likely
next step is to record every session and keep the video only for failed ones, which needs a way
to tell the Node to discard a recording.

## Consequences

- Timeline rows, screenshots and logs are now stored unasked, which ADR-0018 avoided for video. They
  are bounded per session (20 000 rows, 20 screenshots, 64 MiB of log), and the client can turn the
  Node-side ones off.
- Device logs and screenshots are as sensitive as recordings: logcat can carry personal data and
  tokens an app logs. They are organisation-scoped artifacts behind `artifacts:read`, with no share
  links.
- A failed command answers later by the capture's time, measured at about 2.1 s on a Galaxy S9+
  (`screencap` of a 1080×2220 PNG) and 0.24 s on an iPhone 17 Pro Max (WebDriverAgent). This is
  once per distinct failure, not once per poll of a wait.
- logcat lines carry UTC with the year, which lines up with the timeline. iOS syslog lines carry
  the phone's local time without a year (`Nov 25 23:39:18`), as `idevicesyslog` prints them.
- Logs and screenshots accumulate until retention exists (XEN-067), like recordings.
- The Appium server log is not collected by default. It records request bodies, typed text included; see "Later: a screenshot at each step, and Appium's log" for the opt-in.
- The dashboard's Recordings screen becomes **Runs**: any session opens to its timeline, its
  screenshots, its device log and, if recorded, its video.

## Real-device run (2026-11-25)

Scratch Hub (this branch) on its own Postgres and MinIO, and a Node with `XENON_CLEANUP_KEEP='*'`,
on one Mac. Appium 3.1.1. Each session was driven through `/wd/hub` with plain W3C HTTP calls:
step, page source, a find that works, the deliberate failure (a find by accessibility id of a
button that does not exist) twice in a row, a step with a screenshot, `xenon: status` failed, quit.

- **Samsung SM-G965F (Android 10):** session in 5.5 s. The timeline held all 9 entries with the
  locator and the W3C error, and the client's `X-Request-Id` on entry 0.
  - The first failed find took 2229 ms with its screenshot; the second, 0.2 s later, took 166 ms
    and had none, so the rate limit worked.
  - With the identical-failure rule, rerun with 16 identical failing finds in 1.6 s: one
    screenshot. The 15 repeats answered in 75–178 ms, and a different failure right after got its
    own screenshot.
  - `failure-3.png` (1080×2220) was stored before the quit and joined to the failed entry. It
    showed the home screen: Appium had not brought Settings to the front, which is the kind of
    thing the screenshot is for.
  - The step screenshot was linked to its step. `logcat.txt` (103 KB, 759 lines, UTC) started 3 s
    before the session and ended at the quit.
  - The session was recorded `failed` with the test's reason.
- **iPhone 17 Pro Max (iOS 27.2.1):** session in 10.5 s, Settings by bundle id.
  - The failure screenshot (1320×2868, WebDriverAgent, no stream open) added 240 ms.
  - The step screenshot came through `device.screenshot`'s WebDriverAgent fallback.
  - `ios-syslog.txt` was 13.9 MB for a 14 s session (CommCenter about a third of the lines).
  - Rerun with `XENON_DEVICE_LOG_MAX_BYTES=4000000`: about 12 MB in, the last 3.4 MB kept behind
    the note.
- **Dashboard (Chromium, light and dark):**
  - Runs lists the sessions.
  - A session opens to its timeline: the failed command's message, its screenshot inline, the
    step marked, the verdict as a dot and a word.
  - The device log is offered for download.
  - A failed command shows its command id as text.
  - A recorded session shows the Recording section; with no file, its empty-state message.
- **Recording through `/wd/hub`:** at first, sessions with `xenon:record: true` ended with
  `parts=0`, as did a plain v1 session.
  - Cause: Android recordings had been empty since scrcpy-server 5.0.1 (the recorder read the old
    packet framing; ADR-0018 has the details). Fixed in this change.
  - After the fix, a 14 s session that opened the notification shade gave one 622×1280 H.264
    file: 139 frames, 13.7 s, decodable by ffmpeg. It was stored beside the session's failure
    screenshot and logcat, and the Runs view played it from its signed link.
- **iPhone recording:** not tried; this Node had no `XENON_IOS_CAPTURE_APP`.
- **After the runs:** stopping the Node left no Appium, `xcodebuild`, `iproxy`, `idevicesyslog`
  or `logcat`. The Samsung was back on its home screen with its proxy setting unchanged.

## Not verified

- Crash reports: a crash the phone writes more than 4 s after the session's end is not collected. Only the top level of the phone's folder is read, so reports
  under its subfolders (Retired, Assistant) are not. Listing 170 entries took 10 s, so a phone
  with thousands would take minutes (the 90 s limit then drops them, with a warning).
- A device log upload while the Hub is unreachable (the 10-minute retry), and a Node killed
  mid-session (its spool is deleted at the next start). Both were checked by reading the code
  only.
- The screenshot budget running out on a device (unit test only).
- The iPhone's end state after the runs: it was left showing Settings, which the sessions opened.
  Its settings were not compared before and after.
- A session longer than a few seconds on a real device. The rotation was proven at a 4 MB cap,
  not at the default 64 MiB.
- Step screenshots and verdicts sent from a real client library (Java, Python); the run used raw
  W3C calls, which is what those libraries send for `executeScript`.

## Later: reading the evidence on the page (2026-11-28)

Compared with the plugin dashboard's session view, the session page added:

- **Summary tiles:** result and length, commands and how many failed, self-heals, and the slowest
  command.
- **Why it failed:**
  - the first failed command in one line (request, status, error, message);
  - a Copy button that puts the category, reason, that command, its id and the likely cause into
    one text for a ticket;
  - a note naming what turns AI analysis on when the Hub has it off (ADR-0036).
- **Screenshots:** a gallery of every screenshot of the session, failures and steps alike.
- **Device log on the page:**
  - read through `GET /xenon/api/v1/artifacts/:id/log`, which returns a `device_log`'s last 2 MiB
    as text, cut at a line start (`X-Xenon-Log-Size`, `X-Xenon-Log-From`);
  - `artifacts:read` like the download; any other kind answers 404 as an unknown id;
  - a search, a level filter (all, warnings and errors, errors), and on Android "Near the
    failure": the lines from 10 s before the first failed command to 5 s after it, by logcat's
    UTC time;
  - the whole log is still the download.
- **Details:** the session id, build, device, UDID, platform and times. Never its capabilities,
  which may carry secrets.

Checked on a Galaxy S9 through a review Hub: a session failing a find left its timeline, failure
screenshot, video, metrics, a stored logcat (572 KB, 3,756 lines, 209 errors), a bug report and
a likely cause. The likely cause came from a local stand-in for the provider, not from Claude.

That run also found that the device log is sometimes empty. When the grant's
`adb logcat -c` is still running (slow, then failing) as the session's log reader starts, the
reader writes nothing, and the Node drops the empty file without a word. It happened in 2 of 4
sessions. Fixing it in the Node is separate work.

## Later: a screenshot at each step, and Appium's log (2026-11-28)

**Decided with the user, 2026-11-28:** both are opt-in per session, so storage and latency do not
grow for tests that do not want them.

### A screenshot at each step (`xenon:screenshotOnEveryCommand`)

The plugin's `xe:screenshotOnEveryCommand` was ignored; it is now translated. It is the Hub's work
alone (no Node change): after a command that can change the screen has succeeded, the Hub asks
the Node for `device.screenshot` (the call `xenon: captureEvidence` already uses) and files the
artifact on that command's timeline entry (`CommandTimeline.attachScreenshot`).

- **Which commands:** a tap, typing, clear, an action sequence, navigation, an alert answered, a
  `mobile:` script (`changesScreen`). Finds and reads never change the screen; a failed command
  already has the Node's failure screenshot.
- **After the reply**, never before: a test's commands are not slower. Shots are taken one at a time
  in order, so one shows the screen a moment after its command. At most 8 wait; a step beyond that
  has no screenshot instead of the queue growing. At most 200 per session.
- The session page's timeline shows each one beside its command, and Screenshots lists them all.

### Appium's log (`xenon:debugLog`)

The plugin's debug log tab. The Node already wrote Appium's output to a file for start-up errors;
with `evidence.debug_log` in `automation.start` it now reads that file after Appium has stopped
(its last 16 MiB, `XENON_APPIUM_LOG_MAX_BYTES`), masks it and uploads it as a `device_log`
artifact named `appium-server.log` (request id `appium-log:<tunnel>`), also when the session
failed to start. No new artifact kind: the page tells the two logs apart by name.

What is masked (`redact_appium_log`, `crates/xenon-node/src/evidence.rs`), line by line so the
order of events stays:

- the body that follows a request that can carry typed text or a script (`/value`, `/keys`,
  `/actions`, `/execute/`, `/alert/text`, `/clipboard`);
- the arguments of driver commands that take typed text or scripts (`setValue`, `keys`, …);
- the answers that are the screen's content (`getPageSource`, `getText`, `getAttribute`, …);
- anywhere on a line: JSON pairs, `key=value` and `key: value` whose key names a password, token,
  secret, API key or credential; bearer and basic credentials; the lab's own keys and tokens.

Locators and element ids stay, since they are what a tester debugs with. This is a
best-effort mask: a test that prints a secret in a plain log line the patterns do not know is not
covered, which is why the log is off unless the test asks.

Checked on a real Android phone (2026-12-07, UiAutomator2): the UiAutomator2 driver also logs the
on-device server's reply itself (`Got response with status 200: {...}`), which held a field's
read-back text. The mask now hides that reply after a proxied read of the screen (ADR-0062).
Not verified: an iPhone's log, and any Appium version other than the one on that Node.

Found on real iPhones (2026-12-08): WebDriverAgent's page source is asked for with a query
(`/source?format=xml&scope=AppiumAUT`), which that mask did not match, so the start of the screen's
source (Appium cuts a logged reply at about 1 KB) was uploaded. The query is now ignored when the
path is matched. Logs stored before are unchanged.

The same review found two older gaps, closed with it: the reply to a proxied script
(`/execute/sync`) was never hidden, because its request line carries a body, and the drivers' own
clipboard calls (`get_clipboard`, `getPasteboard` and the two that set it) were not matched. Found
in the code and the drivers' sources, not seen in a stored log.

A script's result (2026-12-08): the `driver.execute*()` line keeps it only when it is `true`,
`false`, `null` or a plain number, and shows `result: [hidden]` for anything else, since text, a
list or an object can hold what is on the screen, the clipboard or a command's output. Every
on-device server reply logged while a script runs is hidden too: a `mobile:` script is proxied to
paths of its own (`/appium/device/info`, `/wda/activeAppInfo`), which no path list names. The
simple values are kept because they say whether a step worked, so **a script that returns a
sensitive number (a balance read in a web view) still logs it**. Real log lines of UiAutomator2
and XCUITest scripts, captured on a real phone of each, were run through the new mask. Not
checked: a script in a web view context, and what a failed script's error message or a driver's
own other lines (such as shell output) can hold; those are not masked beyond the credential rules.

## Not in this change

- Native-runtime executions (XEN-122) and their timeline.
- Live, filtered log viewing while the session runs (catalogue: "live, filtered device logs per
  session"). The page shows the stored log once the session ends.
- iOS crash reports and sysdiagnose (DBG-006 beyond the syslog).
- Screenshots before every command (DBG-003 "every step"). Steps get one only when they ask for it.
- The legacy session view (`SessionDetail.tsx`), which reads legacy routes.

## Later: the Summary leads with the evidence (2026-12-06)

A design critique of the session panel found the Summary and the timeline in the way of the
evidence. What changed:

- **Summary line, not tiles.** The four tiles are one line: the result, how long the session took,
  its commands and how many failed, and its self-heals when there were any. The slowest command
  is gone (it was `new session` in every session looked at). A count of failed commands or
  self-heals opens the timeline at the first of them, marked and focused.
- **The first failed command carries its evidence.** Under it on the Summary: "Show in timeline",
  and its failure screenshot, open until hidden.
- **The timeline fits its panel.** Result sits beside Time; the command column wraps, so a long
  locator no longer pushes Result and Took off the side; the screenshot control is under its
  command (the Evidence column is gone), and a failed command's error name is there too. Below
  640 px the # and Took columns fold away and each command says how long it took.
