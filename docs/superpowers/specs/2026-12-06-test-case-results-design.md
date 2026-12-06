# Test cases and build traceability: design

Date: 2026-12-06. Status: draft for approval. Catalogue: INT-016 (build-to-execution
traceability), the base for INT-004 to INT-007 (CI integrations) and DBG-020/021 (flaky tests,
run comparison). ADR to write with the implementation: 0061.

## Why

An automation engineer thinks in tests: "did `sendsAndReceives` pass on this commit?". Xenon
answers in sessions: a build is a name, and under it is a flat list of sessions. Nothing says which
test a session ran, that two sessions on two phones were one messaging test, that a session ran
five tests in a row, or which commit the build was. After a red CI run the engineer matches names
by hand.

The engineer must see their results the same way whatever framework runs the tests (WebdriverIO,
JUnit, TestNG, pytest, anything that speaks Appium). So Xenon may not depend on a plugin per
framework.

## Goals

- A build knows where it came from: commit, branch, pull request, CI run.
- A build lists its **test cases**, each with a verdict, and under each the session or sessions it
  used, side by side when there are several devices.
- It works with any Appium client through three things every framework already has: capabilities,
  `execute script`, and a JUnit XML report.
- A test that never opened a session (skipped, or failed before a device was granted) still shows.
- A retried test shows every attempt.

## Non-goals

- Running tests, sharding or retrying them: the test runner does that (the native engine stays set
  aside, Appium first).
- A reporter plugin per framework. The REST API below is what one would call; none is built here.
- History across builds ("failed in 3 of the last 20 runs"), run comparison, quarantine of flaky
  tests. This design only stores what those need.
- Posting to pull requests, a GitHub Action, Jenkins/GitLab/Azure wrappers. They come next and are
  built from this design's CLI calls.
- New webhook events. The plugin's event names are a contract; nothing is added in this change.

## Anti-goals

- A test case shown as passed because its sessions ended cleanly while the test's assertion
  failed. When the framework's verdict is known it always wins.
- A second, different list of "what ran" that disagrees with the Sessions page. Test cases point at
  the existing `Session` rows; they never copy them.
- Anything that makes a suite that sets none of this behave differently from today.

## What exists today

- `Build` (`packages/core/prisma/schema.prisma`): `id` (`build:<name>` or
  `build@<org>:<name>`), `name`, `status`, times. Created by `SessionHistory` at a session's
  start from `xenon:build`. No commit, branch or link.
- `Session`: `build_id`, `name` (`xenon:name`), `status`, `tags`, `origin` (`test` or `manual`).
  Status is read through `STATUS_BUCKETS` (`session/RunHistory.ts`).
- Session groups (ADR-0022) tie several devices of one request together (`group_id`, a role per
  member), but only for `POST /session-groups`; two plain `/wd/hub` sessions are unrelated.
- `xenon: setSessionStatus` / `xenon: status` and `xenon: step` scripts are answered by the Hub
  (`automation/pluginCompat.ts`, `CommandTimeline`).
- Reads: `GET /xenon/api/v1/builds`, `/builds/by-name?name=`, `/sessions?build=`; the dashboard's
  History page; `xenon_build_report` (MCP); the `xenon` CLI.
- The first consumer, `xenon-acceptance` (WebdriverIO 9 + Mocha): **one session per spec file**,
  several Mocha tests in it; some specs open extra sessions (`openSession`); wdio writes JUnit
  XML to `reports/`; the build name is `acceptance-<commit or timestamp>`.

That last point shapes the design: in most frameworks a session is not a test. One session often
serves many tests (a spec file, a test class), and one test may use many sessions.

## The model

```
Build            + commit, branch, pull request, CI run URL, repository
 └─ Test case    one attempt of one test: suite, test id, attempt, verdict, times, failure text
     └─ link ×N  to a Session, with a role and the time window of the session the test used
```

- A **test id** is the test's stable name as the framework knows it, chosen by the suite, at most
  512 characters. Recommended form: `<class or file>#<test name>`, which is what a JUnit report's
  `classname` and `name` give.
- A **suite** is an optional label (at most 200 characters).
- A **variant** says which flavour of the test this is, so the same test on Android and on iOS in
  one build is two results, not two attempts (decided with the user, 2026-12-06). It defaults to
  the platform of the test case's sessions (`android`, `ios`); a suite may set its own with
  `xenon:testVariant` or `variant` in `startTest` (at most 100 characters, for example
  `android-14-tablet`). A test is identified in a build by test id and variant; attempts and the
  flaky mark are counted per variant. The Tests list shows one row per test id with a verdict per
  variant. A link that names no variant joins a running attempt of its test id in the build
  under another variant when its own platform has none running (the second phone of a test, on
  another platform; Grouping below). (Controller's ruling, 2026-12-06.)
- A **test case** is one attempt. The same test id again in the same build is attempt 2, 3, ...
  in order of start.
- A **link** says "this test case used this session, as this role, from T1 to T2". A whole-session
  link has no window. The window is what lets the dashboard open the session's command timeline
  and video at the test's own start.
- Verdicts: `passed`, `failed`, `skipped`, `not_run` (asked for a device and never got one),
  `running`, and `unknown` (it ran and nothing said how it went). `unknown` counts as neither
  passed nor failed and is shown as "no verdict".
- A build shows a test id as **flaky** when, within that build, an attempt failed and a later one
  passed. Nothing else is derived.

## Approaches considered

- **A. Capabilities and scripts only.** Any client, live, nothing to install; but blind to tests
  without a session, and the verdict depends on the test reporting it.
- **B. Upload the framework's JUnit XML.** The real verdict and every test, from a file nearly
  every framework writes; but only at the end of the run, and it needs the test id to find the
  sessions.
- **C. A reporter plugin per framework.** Best per framework, one to maintain for each.

Chosen with the user on 2026-12-06: **A and B together**, over one REST API a reporter (C) could
use later.

## How a test tells Xenon (A)

Three ways, all optional, all usable from any Appium client.

1. **At the session's start**, for a session that serves one test:
   `xenon:testCase` (the test id), `xenon:suite`, `xenon:role`, `xenon:testVariant`. The whole
   session is linked.
   The two phones of a messaging test each set the same `xenon:testCase` and their own
   `xenon:role` (`sender`, `receiver`). Read for `/wd/hub` and for lease-only sessions
   (`POST /v1/sessions`, `/session-groups`) alike. In a session group, the members' group roles are
   the default roles.
2. **During the session**, for a session that serves many tests: the scripts
   `xenon: startTest {testCase, suite?, role?}` and
   `xenon: endTest {status: passed|failed|skipped, message?}`, answered by the Hub like
   `xenon: step`. They open and close a window on that session. A `startTest` while one is open
   closes the open one with no verdict of its own. The session's end closes an open one.
   The same pair exists as REST for sessions without Appium:
   `POST /xenon/api/v1/sessions/:id/test-cases/start|end`.
3. **For a second device joining a running test**: the second session sets `xenon:testCase` (or
   calls `startTest`) with the same test id; see "Grouping" below.

### Grouping

Sessions and windows become one test case when they are in the same build, have the same test id
and variant, and overlap in time or start within the same open attempt. Precisely: a new link joins the newest
attempt of that test id in the build if that attempt is still `running`; otherwise it starts the
next attempt. No build (`xenon:build` absent): the test case stands alone under no build and is
reachable from its session only.

A link that names no variant (no `xenon:testVariant`, no `variant` in `startTest`) first looks
for a running attempt of its test id in the build: its own platform's if one runs, else the only
other variant running, whose attempt it joins and whose variant it takes; else its platform's
default as above. So an Android and an iPhone used by one messaging test are one test case.
The cost: two platforms running the same test id at the same time in one build, each naming no
variant, become one attempt. A suite that runs its platforms side by side names the variant
(`xenon:testVariant`). (Controller's ruling, 2026-12-06.)

### Verdict without a report

In order: the `endTest` status; else for a whole-session link the session's own result (its
`xenon: status` verdict or how it ended); else `running` while any linked session runs. A test case
with several sessions fails if any link says failed.

A window that closes without `endTest` (the next `startTest`, or the session's end) is `failed`
when the session ended failed while it was open (a crash, a lost lease, a lost device), else
`unknown`. Never `passed`: a suite that omits `endTest` gets "no verdict", not a false pass.
(Builder's call, 2026-12-06.) A window still open when the session ends `failed` only because an
earlier test said `failed` (the implicit `test_failed` end below) closes `unknown`: the failing
test is a different one. (Controller's ruling, 2026-12-06.)

### A failed test fails its session

Decided with the user, 2026-12-06. A session in which a test's last `endTest` said `failed` ends
as failed (reason `test_failed`, in `HUB_REASONS`), unless the test set the session's own verdict
(`xenon: status` / `setSessionStatus`), which always stands. "Last" is per test id and variant:
the newest of that test's closed windows in this session that carries a verdict. A test that
failed and then passed on a retry in the same session does not fail it; one test failing and
another passing does; a test that passed and then failed does; a retry closed with no verdict
leaves the earlier failure standing. (Controller's ruling, 2026-12-06.) So failure filing, the likely cause,
bug reports and the session webhooks work for it as for any failed session, and a build never reads
"sessions all passed, tests failed" for tests that reported during the session. A window closed
without a verdict changes nothing about its session. A report uploaded later never changes a
session: it sets test verdicts only.

### `not_run`

A session request that names `xenon:testCase` and settles without a grant (timed out in the queue,
refused, cancelled) leaves a `not_run` attempt with no link, written where the request settles. A
request still waiting shows nothing. A later grant for the same test is the next attempt.
(Builder's call.)

The `not_run` is written only when nothing is running for the test case key (build, test id,
variant) and no attempt of that key ended after the request began waiting; otherwise the request
was part of that attempt and nothing is written. A request that named no platform (and no
variant) takes the variant its test id already has in the build when it has exactly one, else
none (`''`), so it does not add a `''` variant a later report could not choose from. Like a link,
a request that names no variant belongs to a running attempt of its test id on another platform
when its own platform has none running, so nothing is written for it then. So the two phones of one test that never get a
device are one `not_run`, a group's members count once, and a request asked for after the last
attempt settled is the next attempt. With no build nothing is written: no list or bound could reach it.

## The report (B)

`POST /xenon/api/v1/builds/test-results?name=<build>` with either

- `Content-Type: application/xml`: one JUnit XML document (10 MiB at most), or
- `Content-Type: application/json`: `{ suite?, tests: [{ testCase, suite?, status, startedAt?,
durationMs?, message? }] }` (5000 tests at most), the form a reporter would send.

Both take `&variant=` (CLI `--variant`): the variant of every test in that upload that names none.
Without it, a reported test joins the only variant its test id has in the build. A test with
several to choose from is left out, nothing of it stored, and named in the answer's `ambiguous`
(at most 50 test ids, with `ambiguousCount` giving how many there were); every other test of the upload is stored, and `stored` counts only those.
The CLI prints the ambiguous ids, says to upload one file per platform with `--variant <name>` from the start (to finish a partial
upload, send a file holding only the listed tests: sending the whole file again with `--variant`
stores the tests the first upload already stored as new attempts, since the report differs and
those attempts are no longer free), and exits 1. (Controller's
ruling, 2026-12-06: before, the whole upload was refused 409.)

**A build that ran on more than one platform uploads once per platform, with `--variant`**
(`android`, `ios`, or the suite's own variant names). With WebdriverIO, give each platform's
reports their own file names with the JUnit reporter's `outputFileFormat` (for example
`junit-android-*.xml` and `junit-ios-*.xml`) and send each set with its variant.

The CLI wraps it: `xenon builds report <file.xml>... --build <name>`.

- JUnit reading: `testsuite@name` is the suite; a `testcase` is `classname#name`; `failure` and
  `error` are `failed`, `skipped` is `skipped`, none is `passed`; `time` is the duration. Surefire's
  `flakyFailure` / `rerunFailure` children and repeated `testcase` entries are earlier attempts.
  Parsed with DTDs and entities off, depth and size bounded; a document that does not parse is 400
  and stores nothing.
- Matching: a reported test joins an existing attempt of the same build, test id and variant that
  no report has yet named: by its own `timestamp` when the report gives one (the attempt whose
  start is nearest, within the test's duration or a minute, whichever is longer: report times are
  the framework's clock), else from the newest attempt backwards, so a report that
  holds only the final attempt of a retried test lands on the last one and the earlier failure
  stays. Only a `testcase`'s own `timestamp` (or a JSON test's `startedAt`) is matched: a suite's
  timestamp is carried apart and never matched (every test of the suite would carry it, and a
  retried test's final pass would land on its first, failed try), so a test with only its suite's
  joins from the newest backwards; a test case the report creates for it starts at the suite's
  timestamp. A rerun child keeps its testcase's own timestamp only. A test whose timestamp finds
  no attempt inside its window (a zone-less time read as UTC, clock skew) joins from the newest
  attempt backwards like one without. (Controller's ruling, 2026-12-06.) Only when no attempt is left to join is a test case with no
  session created; that is how skipped and never-started tests appear. (Builder's call.) When a
  report lists a test more often than it has free attempts, the extra entries become new, higher
  attempts, so attempt numbers can run against time for that test: a read of a test's current
  verdict reads its newest attempt.
- **The report's verdict wins** over anything derived, for the attempts it names. A test case the
  report does not name keeps its derived verdict.
- Uploading the same report again changes nothing: each report is remembered per build by the
  SHA-256 of its upload variant (`?variant=`, '' when none), a NUL and its bytes, so the same file
  sent for two variants is two reports, and a known one is answered 200 with what it stored the first time. Several different
  reports for one build (one per wdio worker, one per shard, one per platform) add up.
- A build need not have a session yet: the upload creates the build row.
- The body is read only after the caller's permission is checked, in UTF-8 only (another charset
  is 415), bounded while it streams; uploads are limited per organisation (30 a minute, per Hub, 429) and JUnit documents are read one at a time per Hub.
- Failure text (`message`, the body of `failure`) is kept, cut to 4000 characters, and is never
  logged or audited. It is a test's own output, shown to whoever may see the build.

## Build information

`commit` (7 to 64 hex characters), `branch`, `pullRequest` (a number), `repository`
(`owner/name`, at most 200), `runUrl` (https only, at most 2000), `provider` (free text, at most
40). Set by either:

- `PUT /xenon/api/v1/builds/info?name=<build>` (CLI: `xenon builds info --build <name>
--commit ... | --from-ci`). `--from-ci` reads the usual variables of GitHub Actions, GitLab CI,
  Jenkins and Azure DevOps; this is all the "integration" the first version has.
- the capability `xenon:buildInfo` (the same object) on any session of the build, so a suite with
  no CI step can still send it. Best effort: skipped, with a log line, when a report or another
  writer holds the build at that instant; the session and its test link never wait for it.

Fields merge: a value given replaces the stored one, a field not given is kept. `runUrl` is only
ever rendered as a link (`rel="noopener noreferrer"`); the Hub never fetches it.

## Reading

- `GET /xenon/api/v1/builds/by-name?name=` and the list gain `info` and test counts
  (`tests: { total, passed, failed, skipped, notRun, running, unknown, flaky }`, one per test id
  and variant by its newest attempt; `null` when the build has no test case the caller may see).
  A build with no session but test cases or information is found by name.
- `GET /xenon/api/v1/builds/test-cases?name=&status=&q=&cursor=`: the build's test cases, failed
  first, each with its attempts and each attempt's links (session id, role, device name and
  platform, window).
- `GET /xenon/api/v1/sessions/:id/test-cases`: the test cases a session served, in order, so the
  session page can mark where each began.
- CLI: `xenon builds tests --build <name> [--status failed] [--json]`.
- Dashboard (History): a build's header shows commit, branch, pull request and a link to the CI
  run; a **Tests** list sits above its sessions: one row per test id with verdict, duration,
  attempts and a flaky mark, expanding to its sessions side by side by role, each opening the
  session at the test's window. A build with no test cases looks exactly as it does today.
  Follows `docs/spec/design-system.md`: the verdict is a word beside its colour.
- `xenon_build_report` (MCP) adds the test counts and failed test ids; nothing else changes.

## Rules that must hold

- **Tenancy and visibility.** Every row carries the organisation; another organisation's build is 404. Team visibility (ADR-0038): a link to a session the viewer may not see is left out, and a
  test case all of whose links are hidden is left out too; one with no session at all is shown to
  anyone who may see the build (a build is visible when the viewer may see one of its sessions, as
  today, or when it has no sessions and the viewer is a member).
- **Permissions.** Writing (report, info, start/end over REST) needs `sessions:create`; the script
  form runs as the session's creator like any command. A report or build information for a build
  that has sessions needs the caller to be able to read the build, else it is 404 like the read
  (a build whose sessions are all on team-hidden devices); a new build, or one with no session, is
  writable by anyone with the permission. (Controller's ruling, 2026-12-06.) Reading is as for
  sessions today. An OAuth agent grant gets no new scope.
- **Manual sessions** (ADR-0059) are never test cases: the capabilities and scripts are ignored
  for them.
- **Nothing here grants, renews or ends a lease**, and a refused or malformed `xenon:testCase`
  never fails a session's start: a bad value is dropped and said so in the timeline. The scripts
  answer `invalid argument` for a bad one, and REST 400; a test id, suite or role holding NUL is
  such a value. A failure message has NUL removed, lone surrogates replaced and is cut at 4000
  without splitting a pair, as the report readers do, so it never costs the verdict it explains.
- **A test case never holds up a session.** The session paths' test-case step (at the start, at
  the end, and closing an open test before a failed test's end) waits at most 2 s for a lock
  (`lock_timeout`); past that it is rolled back to its savepoint, logged, and the session's row
  still commits. The test case is left to recovery.
- **Bounds.** At most 200 test-case windows per session and 20 000 test cases per build (a soft
  bound: counted under the test key, not the build). Over that, the write is refused (the script
  answers an error, REST 409 `too_many`, the report 413) and nothing partial is kept; a session's
  whole-session link and a `not_run` past the build's bound are skipped with a log line, never
  failing the session.
- **Storage.** Two new tables (`test_cases`, `test_case_sessions`) and new nullable columns on
  `Build`; a migration, no backfill. A session's purge (manual retention aside, sessions are not
  purged today) removes its links, not the test case.
- New `/xenon/api/v1` routes get their OpenAPI operations, `x-xenon-permissions`, isolation-matrix
  rows and CLI `OPERATIONS` entries.
- The plugin's spellings: if the Xenon plugin already has capability or script names for a test
  name or suite, `pluginCompat.ts` translates them to these; the builder checks the sibling
  `xenon` checkout before choosing "ignore".

## `xenon-acceptance` (its own repository and PR)

- `wdio.conf.ts`: `beforeTest` sends `xenon: startTest` with `<spec file>#<full title>` and the
  suite's name; `afterTest` sends `xenon: endTest` with the verdict. `openSession` takes the
  current test id and a role, and sets `xenon:testCase` and `xenon:role`.
- The workflow, after the suite (also when it failed): `xenon builds info --from-ci` and
  `xenon builds report reports/junit-*.xml`.
- The hook's test id must be exactly what `@wdio/junit-reporter` writes as `classname#name` (it
  uses the test's own title, sanitised, not the full title), so the hook copies the reporter's
  rule and not the other way round; a unit test in that repository pins the two together.

## Delivery

1. **Hub and CLI**: tables, the three ways in, the report, build information, reads, OpenAPI.
   Postgres suites for grouping, attempts, report matching, visibility and tenancy.
2. **Dashboard**: the build header and the Tests list.
3. **`xenon-acceptance`**: hooks and workflow; the first real run is the acceptance check of 1
   and 2, on the Android phone and one iPhone, including a spec with a second session.

## Left to the builder

- Table and column names, index choices, and whether attempts are a column or rows of their own.
- The exact JUnit dialect handling beyond what is stated (nested `testsuites`, `system-out`).
- How the Tests list pages and filters, within the design system.
- Whether `startTest` also writes a `xenon: step`-style timeline entry (it should be visible on the
  session's timeline one way or another).

## Open risks

- A suite whose hook and report disagree on the test id gets every test twice (one with a session
  and no report verdict, one with a verdict and no session). The acceptance repository pins them;
  the docs must say it plainly, and the Tests list shows unlinked report-only tests distinctly so
  the mismatch is visible, not silent.
- Grouping by "newest running attempt" mislabels two shards that run the same test id at the same
  time in one build. Accepted for now: shards of one build normally split tests, not repeat them.
