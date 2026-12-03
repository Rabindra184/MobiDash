# Crash and ANR Detection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** While an Appium session runs, notice when an app crashes or stops responding (ANR), record it on the session, let it decide the failure category, and show it on the session page (DBG-007, DBG-008, XEN-137).

**Architecture:** The Node already copies the session's logcat to a spool file (`evidence.rs`). A line scanner (`crash_watch.rs`) reads the same stream and recognises Java crashes, native crashes and ANRs. Each detection goes to the Hub as a new optional Node→Hub message `session.crash`. On a real iPhone the crash reports already collected at the session's end (`crash_reports.rs`) are reported the same way. The Hub stores them in `session_crashes`, uses a crash of the session's own app to file a failed session under `APP_CRASH` or a new `APP_NOT_RESPONDING`, serves them at `GET /xenon/api/v1/sessions/:id/crashes`, and puts them in the bug report. The dashboard's session page shows a Crashes section.

**Tech Stack:** Rust (xenon-node, xenon-proto, tokio), protocol v1 JSON Schema with generated TS, TypeScript Hub (Express, Prisma + raw SQL on Postgres 16, mocha), React dashboard.

**Spec:** none written: the person opted out of design questions ("just dive in"). The design below is the controller's, and every call in it is a ruling recorded in the ledger. ADR-0058 is written from it in Task 7.

## Design (controller's calls)

- **When:** only for an Appium session the Hub names (`automation.start` `session_id`) with device logs on (`evidence.device_logs`, default true), and only when the Hub asks with `evidence.crashes: true`. An older Node ignores the flag; a Node that does not see it sends nothing, so an older Hub never receives the new message.
- **Android (live):** the scanner sees every logcat line the spool sees (`threadtime`, `-v year -v UTC`). It recognises:
  - Java crash: tag `AndroidRuntime`, line `FATAL EXCEPTION: <thread>`, then `Process: <name>, PID: <pid>`, then the exception and stack lines of the same pid and tag.
  - Native crash: tag `libc`, `Fatal signal <n> (<SIGNAME>) ... pid <pid> (<name>)`; the following `DEBUG`/`crash_dump` backtrace lines of the same crash are added while they arrive.
  - ANR: tag `ActivityManager`, line `ANR in <name>` (optionally ` (<component>)`), then the `PID:`, `Reason:` and load lines that follow from the same pid and tag.
  A detection is continued by later lines of the same pid and tag (and, for a native crash, by `DEBUG`/`crash_dump` lines, whatever their pid); other lines are skipped, never ending it, since logcat interleaves processes. It is finished at 60 lines or 8 KiB, 2 s after its last line, when a new detection starts, and at the end of the capture. `at` is the first line's own UTC timestamp, else the Node's clock.
- **iPhone (at the end):** each crash report the Node stores as an artifact (`crash_reports.rs`) is also reported: process from the `.ips` header (`app_name`, else `procName`, else the file name's prefix), `at` from its timestamp, kind `anr` when its termination code is the watchdog's `0x8badf00d`, else `crash`, summary = the exception type, termination reason and the first lines of the crashed thread (8 KiB at most), `artifact` = the report's file name. Simulators: nothing (no crash reports are collected there).
- **Message `session.crash`** (Node→Hub, optional): `{ type, session_id, kind: "crash" | "anr", process, pid?, at (ms, UTC), summary, source: "logcat" | "ios_crash_report", artifact? }`. `summary` ≤ 8192 bytes (cut at a line), `process` ≤ 256. At most 50 per session (the Node stops sending after that and says so once in its log).
- **Hub:**
  - Table `session_crashes (id bigserial, organization_id, session_id, kind, process, pid int null, app boolean, at timestamp(3), summary text, source, artifact text null, created_at)`, index `(session_id, at)`. `app` is true when `process` is the session's own app: its `app_package` or `appium:bundleId`, or the process name starting with that package followed by `:` (Android sub-process). When the session names no app, `app` is null.
  - Believed only from the device's own Node for a session holding (or that just ended, within 2 minutes) the device's lease, by the rule `SessionMetricsService` already uses. More than 50 per session: dropped.
  - Failure category: when a v1 session fails, or a crash arrives for a session that has already failed, a crash of the session's app (or, with no app known, any crash) inside the session's span files it under `APP_CRASH` (kind crash) or `APP_NOT_RESPONDING` (kind anr, new category with its own runbook text) — unless the session was filed by one of the Hub's own end reasons (`HUB_*`/lease ends), which still win. The earliest such crash decides. A session that passed is never re-filed.
  - `GET /xenon/api/v1/sessions/:id/crashes` → `{ crashes: [...] }` oldest first; `artifacts:read` and the session's visibility (the existing `router.param('sessionId')`); summaries included. Bug report ZIP gains `crashes.json`.
  - No webhook, no live event, no audit (nothing a person did).
  - Retention: rows go with their session, like `session_commands` (mirror whatever deletes those).
- **Dashboard:** the session page gets a "Crashes" section above the device log: one row per crash with time, the word "Crash" or "Not responding", the process (Mono), "app" when `app` is true, the first summary line, expandable to the whole summary, and a link to the crash report artifact for iPhone rows.

## Global Constraints

- Protocol: edit `proto/node-v1/protocol.schema.json`, run `pnpm --filter @xenon/core proto:gen`, update `crates/xenon-proto`, add fixtures; never edit `v1.generated.ts` by hand; the new message and the new `evidence.crashes` field are optional.
- Nothing from a log line is logged by the Hub or the Node's tracing beyond counts; summaries are stored only in `session_crashes` and the bug report.
- New `/xenon/api/v1` route: OpenAPI operation with `x-xenon-permissions`, isolation-matrix row, route inventory green.
- Schema change: migration + empty drift check.
- Failure category names are a contract: add `APP_NOT_RESPONDING`, rename nothing.
- Rust: `cargo fmt`, `cargo clippy --all-targets -- -D warnings`, `cargo test -p xenon-node`.
- UI: `docs/spec/design-system.md` (tokens only, colour only beside a word, Geist Mono only for identifiers).
- Commits `type(scope): summary` with a body; no attribution lines. ADR number: 0058.

## Review Focus

1. A logcat line split across two read chunks must still be recognised (the scanner works on whole lines). → Task 3 test.
2. A crash of another app (or system_server) during the session is recorded with `app: false` and never re-files the session. → Task 5 test.
3. A crash arriving after the session ended and was filed (iPhone reports come ~4 s later) re-files it when it is the app's. → Task 5 test.
4. A message naming a session the sending Node's device does not hold is dropped. → Task 4 test.
5. A flood of crashes (a crash loop) stops at 50 per session on both sides. → Tasks 3 and 4 tests.

---

### Task 1: Protocol

**Files:** `proto/node-v1/protocol.schema.json`; generated `packages/core/src/protocol/v1.generated.ts` (via `proto:gen`); `crates/xenon-proto/src/*`; `proto/node-v1/fixtures/` (valid `session.crash` messages: logcat crash, anr, iOS report with artifact; invalid: missing kind, unknown kind, summary over 8192). Document `evidence.crashes` in the automation.start description and the message in `docs/spec/node-protocol.md`.

**Produces:** TS type `SessionCrash` (generated); Rust `SessionCrash { session_id: String, kind: CrashKind, process: String, pid: Option<i64>, at: u64, summary: String, source: CrashSource, artifact: Option<String> }`, `CrashKind { Crash, Anr }` (`"crash"`, `"anr"`), `CrashSource { Logcat, IosCrashReport }` (`"logcat"`, `"ios_crash_report"`), as a variant of the Node→Hub message enum.

- [ ] Fixtures first (failing core/proto tests), then schema, `proto:gen`, Rust types; `pnpm --filter @xenon/core test` and `cargo test -p xenon-proto` green. Commit `feat(proto): session.crash and evidence.crashes (XEN-137)`.

### Task 2: Android crash and ANR scanner (pure)

**Files:** create `crates/xenon-node/src/crash_watch.rs` (+ `mod` in `lib.rs`).

**Produces:**
- `pub struct CrashScanner` with `pub fn new(now: impl Fn() -> u64) -> Self`, `pub fn line(&mut self, line: &str) -> Vec<Detected>`, `pub fn tick(&mut self, now_ms: u64) -> Vec<Detected>` (finishes one idle ≥ 2 s), `pub fn finish(self) -> Vec<Detected>`.
- `pub struct Detected { pub kind: CrashKind, pub process: String, pub pid: Option<i64>, pub at: u64, pub summary: String }`.
- Limits as constants: `MAX_LINES = 60`, `MAX_SUMMARY = 8192`, `IDLE_MS = 2000`.

- [ ] Unit tests with real-looking `threadtime -v year -v UTC` lines: Java crash with stack (process, pid, at from the line's timestamp, summary starts with `FATAL EXCEPTION`), native crash (`Fatal signal 11 (SIGSEGV)` with `pid 1234 (com.example)`), ANR (`ANR in com.example (com.example/.Main)` + `PID:` + `Reason:`), interleaved lines of other processes are skipped without ending a detection, `DEBUG`/`crash_dump` lines continue a native crash, a new `FATAL EXCEPTION` finishes the previous detection, `tick` finishes one idle 2 s, limits (61st line and 8193rd byte cut), a line without a parseable timestamp uses `now`, garbage lines ignored. Then implement; `cargo test -p xenon-node crash_watch`; clippy/fmt. Commit `feat(node): recognise crashes and ANRs in logcat (XEN-137)`.

### Task 3: Node wiring (Android live, iPhone at the end)

**Files:** `crates/xenon-node/src/evidence.rs` (tee lines from `spool`'s stream to the scanner when asked; whole lines across chunks), `crates/xenon-node/src/automation.rs` (read `evidence.crashes`), `crates/xenon-node/src/crash_reports.rs` (parse `.ips` header/body for process, time, watchdog code, summary), the Node's outbound message path (as `metrics.rs` sends `session.metrics`).

**Consumes:** Task 1 types, Task 2 scanner. **Produces:** `session.crash` messages: at most 50 per session (a counter in the capture; once at 50, one `warn!` with the count only).

- [ ] Tests: chunk-split line still detected (feed `spool`-style chunks through the tee); `evidence.crashes` false/absent → nothing sent; the 51st detection not sent; `.ips` parsing of a fixture report (create a small redacted fixture under `crates/xenon-node/tests/fixtures/` or inline) → process, `at`, kind `anr` for `0x8badf00d`; iPhone reports sent with `artifact` = file name. `cargo test -p xenon-node`, clippy -D warnings, fmt. Commit `feat(node): report crashes and ANRs of an Appium session (XEN-137)`.

### Task 4: Hub storage, intake and the crashes route

**Files:** `packages/core/prisma/schema.prisma` + migration `20261202130000_session_crashes`; create `packages/hub/src/session/SessionCrashService.ts`; `packages/hub/src/node-gateway/NodeGateway.ts` (dispatch `session.crash` like `session.metrics`); `packages/hub/src/automation/AutomationService.ts` (send `evidence.crashes: true` when device logs are on); `packages/hub/src/routers/v1-session.router.ts` (`GET /:sessionId/crashes`); `packages/cli/openapi/xenon-v1.yaml`; isolation matrix; server wiring.

**Produces:** `class SessionCrashService { record(nodeId: string, msg: SessionCrash): Promise<boolean>; list(orgId: string, sessionId: string): Promise<SessionCrashRow[]>; forSession(sessionId: string): Promise<SessionCrashRow[]> }`, `SessionCrashRow { id, kind, process, pid, app, at (ms), summary, source, artifact }`; an `onRecorded(sessionId)` hook Task 5 uses.

- [ ] pg tests with `FakeNode`: a crash from the device's Node during the session is stored with `app` true/false/null correctly (package, `package:sub`, other app, no app named); from another Node → dropped; for a session whose lease ended > 2 min ago → dropped; 51st → dropped; route returns oldest first, 404 for another org / hidden, needs `artifacts:read`; `automation.start` carries `evidence.crashes: true`. OpenAPI + route inventory + isolation specs green; drift empty. Commit `feat(hub): store a session's crashes and ANRs (XEN-137)`.

### Task 5: Failure category and bug report

**Files:** `packages/hub/src/failures/failureCategories.ts` (add `APP_NOT_RESPONDING` with its runbook text), the classification path (`SessionHistory.onFailed` / the failure service), `SessionCrashService` hook (re-file on late arrival), `packages/hub/src/failures/BugReportService.ts` (`crashes.json`).

- [ ] pg tests: a failed session with an app crash in its span → `APP_CRASH`; with an app ANR → `APP_NOT_RESPONDING`; the earliest decides; a crash of another app → category unchanged; a Hub end reason still wins; a passed session never re-filed; a crash arriving after the failure was filed re-files it; bug report ZIP has `crashes.json`. Commit `feat(failures): file a session under its app's crash or ANR (XEN-137)`.

### Task 6: Dashboard Crashes section

**Files:** the session evidence screen (`packages/hub/web/src/screens/SessionEvidence.tsx` or where the device log section lives), `web/src/api.ts`/`types.ts`, category label for `APP_NOT_RESPONDING` wherever categories are named; unit test under `packages/hub/test/dashboard/web-crashes.spec.ts` for any pure helper (first line, kind word).

- [ ] Build, web tsc, lint; browser check if possible (375/768, light/dark). Commit `feat(web): show a session's crashes and ANRs (XEN-137)`.

### Task 7: Docs, full checks, real device run

**Files:** `docs/adr/0058-crash-and-anr-detection.md`; `docs/spec/feature-catalogue.md` (DBG-007, DBG-008 with what is built and limits; recount summary rows); `docs/spec/tasks.md` (XEN-137 row); `docs/spec/api-contracts.md`; `docs/spec/node-protocol.md` (if Task 1 did not finish it); `CHANGELOG.md`; `AGENTS.md` (one sentence in the WebDriver/evidence paragraph).

- [ ] Docs; `pnpm lint`; `pnpm test`; Postgres suites; drift check; `cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --all --check`. Real device: a run on the connected Android phone and iPhone is done by the controller after this task (crash an app on purpose) and recorded in the ADR. Commit `docs: crash and ANR detection (ADR-0058, DBG-007/008) (XEN-137)`.
