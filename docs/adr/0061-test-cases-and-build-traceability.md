# ADR-0061: Test cases and build traceability, from capabilities, scripts and reports

Status: accepted, 2026-12-06; deciders: the user. Catalogue: INT-016, the base for INT-004 to
INT-007 (CI integrations) and DBG-020/021 (flaky tests, run comparison). Related: ADR-0014
(audit), ADR-0022 (session groups), ADR-0026 (evidence, timeline), ADR-0027 (plugin
compatibility), ADR-0036 (failure filing), ADR-0038 (teams), ADR-0058 (crash filing), ADR-0059
(manual sessions). Design: `docs/superpowers/specs/2026-12-06-test-case-results-design.md`.

## Context

An automation engineer thinks in tests ("did `sendsAndReceives` pass on this commit?"); Xenon
answered in sessions. A build was a name over a flat list of `Session` rows: nothing said which
test a session ran, that two sessions on two phones were one messaging test, that one session ran
five tests in a row, or which commit the build was. In most frameworks a session is not a test:
one session serves a spec file or a test class, and one test may use several sessions. The
frameworks differ (WebdriverIO, JUnit, TestNG, pytest, anything that speaks Appium), so Xenon may
not depend on a plugin per framework. The first consumer, `xenon-acceptance` (WebdriverIO 9 +
Mocha), opens one session per spec file and writes JUnit XML.

The model is **Build → test case → sessions**: a `Build` gains where it came from (commit,
branch, pull request, repository, CI run URL, provider); a **test case** (`test_cases`) is one
attempt of one test (suite, test id, variant, attempt, verdict, times, failure text); a **link**
(`test_case_sessions`) says that attempt used a session, as a role, from T1 to T2 (no window for a
whole-session link). Test cases point at the existing `Session` rows; they never copy them.
Migration `20261206100000_test_cases`, additive, no backfill.

## Approaches

- **A. Capabilities and scripts only.** Any client, live, nothing to install; blind to tests that
  never opened a session, and the verdict depends on the test reporting it.
- **B. Upload the framework's JUnit XML.** The real verdict and every test, from a file nearly every
  framework writes; only at the end of the run, and it needs the test id to find the sessions.
- **C. A reporter plugin per framework.** Best per framework; one to maintain for each.

**Chosen with the user: A and B together, over one REST API** that a reporter (C) could call
later. None is built.

## Decision

All of it is in `packages/hub/src/testcases/`: `TestCaseService.ts` (links, windows, settling,
`notRun`, reports, build information), `TestCaseReads.ts` (lists), `identity.ts` (reading
capabilities and script arguments), `junit.ts` and `jsonReport.ts` (report readers). Counts live in
`session/RunHistory.ts` (`visibleTestCases`).

### A: capabilities and scripts

- **At a session's start** (`SessionHistory.started`, for `/wd/hub` and lease-only sessions alike):
  `xenon:testCase` (the test id, at most 512), `xenon:suite` (200), `xenon:role` (40),
  `xenon:testVariant` (100), read from `appium:options`, `xenon:options` and the top level. The
  whole session is linked. In a session group the member's group role is the default role. A value
  it cannot read (over its limit, not text, or holding NUL) is dropped, never fails the start, and
  is named (names only) in a timeline `note` `test identity ignored` and the log. A lone surrogate
  is stored as U+FFFD.
- **`xenon:buildInfo`** (the same object as the REST body) on any session of the build merges into
  the `Build` row: a given field replaces the stored one, an absent one is kept; a refused field is
  dropped and named on the timeline as `xenon:buildInfo.<field>`. `commit` 7 to 64 hex, `branch` and
  `repository` 200, `pullRequest` a number, `runUrl` https only, at most 2000, no user name or
  password, `provider` 40. The Hub never fetches `runUrl`.
- **During a session**: the scripts `xenon: startTest {testCase, suite?, role?, variant?}` and
  `xenon: endTest {status: passed|failed|skipped, message?}` (also under `xe:`), in
  `XENON_SCRIPT_KINDS` (`automation/pluginCompat.ts`), answered by the Hub in
  `AutomationService.testCaseScript`. They open and close a window on the session; each writes a
  timeline entry of kind `test` (the test id or the verdict, never the message). A `startTest` while
  one is open closes it with no verdict; the session's end closes an open one. A bad argument (a
  test id, suite or role holding NUL among them) or a refusal is 400 `invalid argument` with a
  `note` entry, never a 500. The `endTest` message is made storable the way the report readers
  make theirs (`testcases/text.ts`: NUL removed, cut at 4000 without splitting a surrogate pair,
  lone surrogates replaced), so a message can never cost the verdict it explains. The same pair is REST for sessions without
  Appium: `POST /xenon/api/v1/sessions/:id/test-cases/start|end` (`sessions:create`, the session's
  creator or a role acting on others'; 409 `not_running`, `manual`, `too_many`, `no_open_test`).
- **The plugin has no test-name or suite capability or script** (the sibling `xenon` checkout was
  searched; its nearest is `setSessionName`), so these are Xenon's own and nothing is translated. A
  framework sends them from a hook (`beforeTest`/`afterTest`) or the capabilities.

### B: reports

`POST /xenon/api/v1/builds/test-results?name=<build>[&variant=]` (`routers/v1-build.router.ts`,
`sessions:create`), either one JUnit XML document (`application/xml` or `text/xml`) or JSON
`{ suite?, variant?, tests: [{ testCase, suite?, variant?, status, startedAt?, durationMs?,
message? }] }`. CLI: `xenon builds report <file>... --build <name>`. The upload creates the build
row if needed. JUnit reading (`junit.ts`, `@xmldom/xmldom`): `testsuite@name` is the suite, a
`testcase` is `classname#name`, `failure`/`error` failed, `skipped` skipped, none passed, `time` the
duration; Surefire's `flakyFailure`/`rerunFailure` children and repeated entries are earlier
attempts. DOCTYPE and entities are refused on the raw text before parsing; a linear pre-scan bounds
the work before a DOM is built; a parser warning counts as broken. A document that does not parse
is 400 with a fixed message that never echoes the document, and stores nothing.

### Variant

A test is identified in a build by test id and **variant**, so the same test on Android and on iOS
in one build is two results, not two attempts. The variant defaults to the platform of the test
case's sessions (`android`, `ios`; `''` when none is known); a suite may set its own
(`xenon:testVariant`, `variant` in `startTest`, at most 100). Attempts and the flaky mark are per
variant. In a report a test's own variant wins, then the upload's (`?variant=` or the JSON body's;
both given and different is 400), then the only variant its test id has in the build. A test with
several to choose from is left out, nothing of it stored, and named in the answer's `ambiguous`
(at most 50 ids, kept in `test_reports.ambiguous` so a repeat answers them too, with
`ambiguousCount` the true number, `test_reports.ambiguous_count`; migrations
`20261206200000_test_report_ambiguous`, `20261206210000_test_report_ambiguous_count`); the rest of the upload is stored and `stored` counts only
those. The audit records how many (`ambiguous`, `ambiguousCount`), never the ids. The CLI prints the
ids (`ambiguous <n> (first 50 listed)` when the list was cut), says to upload one file per
platform with `--variant <name>` from the start, and exits 1. (Controller's ruling: the whole upload was refused 409 `ambiguous_variant` before,
which made a multi-platform build's single upload fail outright.) **A build that ran on more than
one platform uploads once per platform with `--variant`** (wdio: one file name pattern per platform
through the JUnit reporter's `outputFileFormat`).

A link that names no variant (`linkSession`, `openWindow`) joins, in a build, a running attempt of
its test id: its own platform's when one runs, else the only other variant running, taking that
variant; else its platform's default (`lockVariant`: the candidates are read, every candidate key
is locked in the same statement as the rest, and they are read again under the lock). So the
Android and iPhone of one test are one test case. A `not_run` from a request that named no platform
takes the variant its test id already has in the build when it has exactly one, else `''`. A
`not_run` naming no variant picks its variant the same way as a link (`lockVariant`), so the
iPhone of a running Android test that never got a device writes nothing.

### Grouping

Under the key (build, test id, variant): a new link joins the newest attempt if that attempt is
still `running`, else it starts attempt newest + 1. With no build the test case stands alone,
reachable from its session only. **Shard limit:** two shards running the same test id at the same
time in one build join one attempt. Accepted: shards of one build normally split tests, not repeat
them. **Platform limit:** for the same reason, two platforms running the same test id at the same
time, neither naming a variant, join one attempt (Variant above); a suite that runs its platforms
side by side names the variant.

### Verdict without a report

In order: the `endTest` status; else for a whole-session link the session's own result (through
`STATUS_BUCKETS`); else `running` while any linked session runs. Several links: any failed is
failed, then running, then all skipped, then all passed, else `unknown` ("no verdict"). A window
closed without `endTest` is `failed` when its session ended failed while it was open (a crash, a
lost lease, a lost device), else `unknown`; never `passed`.

### A failed test fails its session

Decided with the user. A session in which a test's last `endTest` said `failed` ends `failed` with
reason `test_failed` (in `HUB_REASONS`, filed `UNKNOWN`), so failure filing, the likely cause, bug reports
and session webhooks work as for any failed session. The order on the `/wd/hub` quit
(`AutomationService`) and the lease-only `DELETE /sessions/:id` (`v1-session.router.ts`):

1. the session's own declared verdict (`xenon: status` / `setSessionStatus`), or on DELETE an
   explicit `?result=`, always stands;
2. else a failed test: `failed` / `test_failed` (`TestCaseService.failedForEnd`, which locks the
   Session row, counts the test ids (per variant) whose newest closed window with a verdict in
   this session is `failed`, and closes a still-open window as `unknown`, because the failing test
   is a different one). A test that failed and then passed on a retry in the same session does not
   fail it; a retry closed with no verdict leaves the failure standing (controller's ruling);
3. else the result as before.

A read error falls back to step 3, so the end always happens. `test_failed` is the one Hub reason
crashes may still re-file (`CRASH_MAY_REFILE`, `keepsHubCategory` in
`failures/failureCategories.ts`): an app crash or ANR during it files the session `APP_CRASH` or
`APP_NOT_RESPONDING` (ADR-0058). A window closed without a verdict changes nothing about its
session.

### Report precedence

A report's verdict wins over anything derived, for the attempts it names (`source = 'report'`,
`report_id`); settling never changes those rows again. A test case the report does not name keeps
its derived verdict. **A report never changes a `Session` row**: it sets test verdicts only.

### Matching

Per (build, test id, variant), among attempts no report has named yet:

1. a test with its **own** `timestamp`/`startedAt` joins the attempt whose start is nearest within
   `max(duration, 60 s)` (report times are the framework's clock; a zone-less time is read as
   UTC). A suite's timestamp is never matched: `junit.ts` carries it apart
   (`inheritedStartedAt`), only as the start of a test case the report creates. Matching on it
   let a report holding only a retried test's final pass, near the suite's start, land on the
   first (failed) try and clear its failure (controller's ruling). A rerun child keeps its
   testcase's own timestamp only;
2. everything else, and a timed test that found no attempt in its window, joins from the newest
   free attempt backwards, walking the report's entries for that key last to first (so a rerun's
   failure lands before its final pass);
3. only when no free attempt is left is a test case with no session created (attempt `max + 1`):
   that is how skipped and never-started tests appear.

When a report lists a test more often than it has free attempts, the extras become higher attempts,
so attempt numbers can run against time for that test; every current-verdict read takes the newest
attempt by number.

### Dedupe

A report is remembered per build in `test_reports` by the SHA-256 of its upload variant (`''` when
none), a NUL and its bytes, looked up before decoding or parsing. The same bytes again answer 200
`repeated: true` with what the first upload stored; the same file for two variants is two reports;
different reports (one per worker, shard or platform) add up.

### Limits

| Bound                                      | Answer                                                    |
| ------------------------------------------ | --------------------------------------------------------- |
| Body 10 MiB (declared and while streaming) | 413 `too_large`; no `Content-Encoding`                    |
| Charset other than UTF-8                   | 415                                                       |
| 5000 tests per report                      | 413 `too_many`                                            |
| 20 000 test cases per build (soft)         | report 413; REST 409, script 400; link, `not_run` skipped |
| Test suites nested deeper than 16          | 400 `too_deep`                                            |
| 200 000 elements                           | 400 `not_junit`                                           |
| 200 test-case windows per session          | script 400, REST 409 `too_many`                           |
| 30 uploads a minute per organisation       | 429 `rate_limited`, `Retry-After`                         |
| JUnit parse concurrency 1, 10 s wait       | 429 `busy`, `Retry-After`                                 |
| Failure text                               | cut to 4000; never logged, audited, timed                 |

The body is read only after the permission is checked; `parsesOwnBody` (`http/ownBody.ts`) keeps
the global 100 kB JSON parser off this path. The rate limit and the parse gate are per Hub process.

### Locking

- Every write to a test case key takes `pg_advisory_xact_lock(hashtext('xenon.test-case'), …)` for
  every key it needs in **one sorted statement** per transaction, so two sessions swapping tests in
  one build cannot deadlock. Settling re-reads under the key, so concurrent ends never leave a test
  case `running`.
- Order: the `Build` row first (reports and build information), then `Session` and link rows, then
  the advisory keys, then `test_cases` writes. A session's start is the one exception: it links
  first (keys only) and merges `xenon:buildInfo` last, taking the `Build` row `NOWAIT` in a step of
  its own. A report holds the row and then waits for keys, so a session waiting on the row while
  holding a key would close a cycle (the deadlock detector, at 1 s, could abort the report); never
  waiting there leaves none, and a held row costs the session only its build information.
- The `Build` row is locked **`FOR NO KEY UPDATE`**, not `FOR UPDATE`: `test_cases.build_id` is a
  foreign key, so a session inserting an attempt holds its advisory key and then takes `KEY SHARE`
  on the Build row. `FOR UPDATE` conflicts with `KEY SHARE` and deadlocked a report against such a
  session (40P01, reproduced in `test-reports.pg.spec.ts`); `NO KEY UPDATE` still serialises
  reports and build information on one build.
- The session paths run their test-case step inside `SAVEPOINT test_case`, so a failure there never
  loses the Session insert or close. The step sets `lock_timeout` to 2 s (`TEST_CASE_LOCK_TIMEOUT`)
  first and puts it back after (`SET LOCAL` outlives a released savepoint), so a key another
  transaction holds fails it with 55P03 well inside the history transaction's own 5 s timeout
  instead of expiring the transaction and losing the session's end with it; the test case is left
  to recovery. `failedForEnd`'s best-effort close of an open test (`SAVEPOINT close_open_test`)
  does the same, and so does `notRun` for its whole transaction (it runs where a request settles;
  a held key skips the `not_run`, logged).

### `not_run`

A request that names `xenon:testCase` and settles without a grant (timed out in the queue,
cancelled, refused after queueing; on `/v1` and `/wd/hub`, `LeasedSessionService`) leaves a
`not_run` attempt with no link, decided once per key across a group's rows. It is written only when
nothing is running for the key and no attempt of it ended after the request began waiting
(`clock_timestamp()` in the database), so two phones of one test that never get a device are one
`not_run`. A request refused before it is queued (4xx) leaves nothing, and neither does one that
names no build (no list or bound could ever reach such a row).

### Flaky

A test id and variant is flaky in a build when some attempt failed and a later one passed, whatever
the newest says (fail, pass, fail is flaky with verdict failed). Counts and lists share one
window-function definition (`visibleTestCases`).

### Visibility and permissions

Every row carries the organisation; another organisation's build or session is 404. Team visibility
(ADR-0038): a link to a session the viewer may not see is left out; a test case all of whose links
are hidden is left out of every list and count; one with no link (a report's, a `not_run`) is shown
to whoever may see the build. A build is visible when the viewer may see one of its sessions, or
when it has no test session at all and has test cases or information. Writing (report, information,
REST start/end) needs `sessions:create`; the scripts run as the session's creator. Reading is as for
sessions. OAuth agents get no new scope. Manual sessions (ADR-0059) are never test cases.

### Reads

`GET /xenon/api/v1/builds/by-name` and `/builds` gain `info` and `tests` (`total, passed, failed,
skipped, notRun, running, unknown, flaky`, one per test id and variant by its newest visible
attempt; `null` when none visible). `GET /builds/test-cases?name=&status=&q=&limit=&cursor=`
(failed first, each test's variants, attempts and links) and `GET /sessions/:id/test-cases`.
`xenon_build_report` (MCP) adds the counts and up to 50 failed test ids, no messages or URLs. CLI:
`xenon builds info|report|tests`. Audit: `build.report` and `build.info`, never failure text, test
ids or `runUrl`.
The `/builds` list also holds session-less builds, ordered by their newest test case's start (else
their creation).

## Amendment: a build's verdict comes from its tests

A build whose test cases have a verdict takes it (`BuildSummary.status`, the Builds list, its
filter tabs and Needs attention) from their newest attempts, not from its sessions (`buildStatus`,
`RunHistory.ts`). The first real acceptance run showed why: its app-crash and failure-evidence
specs end a session as failed on purpose, so every build of passing tests was listed as failed.
The report is authoritative here as it is for a test's own verdict. Session counts (`total`,
`passed`, `failed`) stay what the sessions say. Skipped, not run and unknown tests say nothing,
so a build with only those falls back to its sessions, as a build with no test case does. `running`
is the sessions' alone, so a test attempt left running (a known gap below) cannot pin a build
there. A session that fails outside any test no longer fails a build whose tests all passed: the
price of letting a suite fail sessions on purpose. A report-only build has the verdict of its
tests too.

## Not verified, and known gaps

- **No real-device run.** No device I/O changed: no Node, protocol or Appium path. The dashboard
  (build header, Tests list) is done
  (`docs/superpowers/plans/2026-12-07-test-results-dashboard.md`), checked in a browser against seeded data
  only (375 px, 768 px and desktop, light and dark; not checked: the recording's first-load seek,
  `not_run` rows, keyboard use beyond native buttons); the `xenon-acceptance` hooks and workflow are a separate plan, and the first
  `xenon-acceptance` run remains the acceptance check.
- **`notRun` mixes clocks**: `queued_at` is the database's, attempts' `ended_at` the Hub's (or, for a
  report, the CI's). A database-stamped settle time would need a migration.
- **Team visibility on report writes**: a report or build information for a build that has
  sessions is 404 when the caller may not read the build (`runs.build` with their scope, the read
  path's rule), checked before the rate limit, the body and the repeat lookup. A build with a
  visible session and also hidden ones is writable, so a report can still set the verdict of a
  test that ran only on hidden devices of it. The check is not under the build's lock.
- **Re-sending a whole file with `--variant` after a variant-less upload** makes new session-less
  attempts for the tests the first upload already stored: the report differs (its hash covers the
  variant) and an attempt a report named is not free. Upload one file per platform with
  `--variant` from the start; to finish a partial upload, send a file holding only the listed
  tests with `--variant`.
- **Attempt numbering can invert** when a report's entries outnumber free attempts (above).
- **The rate limit and parse gate are per Hub**; several Hubs multiply them.
- **`DELETE /session-groups/:id` (`endGroup`) applies no failed-test rule**; a member's DELETE ends
  the whole group with its result.
- **REST start/end write no timeline entry** on an Appium session; only the script form does.
- **A NULL `build_id` is not deduplicated by the unique key** (Postgres treats NULLs as distinct);
  build-less attempts rely on the advisory key alone.
- **Build information from a session start can be skipped while a report is being stored**: the
  merge takes the `Build` row without waiting (see Locking), so `xenon:buildInfo` is dropped, with
  a log line, whenever a report, `PUT /builds/info` or another session's merge holds the row at
  that instant. The session and its test link are unaffected; `xenon builds info` from CI is the
  dependable way in.
- A failed `sessionEnded` inside the savepoint (a lock wait past 2 s among them), or a crash
  between orphan recovery's commit and its settle, leaves a test case `running` until something
  else touches its key.
- A suite whose hook and report disagree on the test id gets every test twice (one with a session,
  one with the verdict); `xenon-acceptance` pins the two together.

## Consequences

- Any Appium client can say what it tested, live, through capabilities or one script pair; any
  framework's JUnit file gives the real verdicts and the tests that never opened a session.
- **A failed `endTest` now ends its session `failed` (`test_failed`)** where it ended `success`
  before; a suite that sets none of this behaves as before.
- Three tables (`test_cases`, `test_case_sessions`, `test_reports`), six nullable `Build` columns,
  new routes with OpenAPI operations and
  isolation-matrix rows, CLI commands, a `test` timeline kind and two audit actions.
- No new webhook events: the plugin's names are a contract.
