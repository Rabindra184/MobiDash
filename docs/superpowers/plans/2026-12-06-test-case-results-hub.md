# Test cases and build traceability (Hub and CLI) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Hub stores a build's origin and its test cases (verdict, attempts, variant, linked sessions), fed by capabilities, `xenon: startTest`/`endTest` and a JUnit or JSON report, and serves them over `/xenon/api/v1` and the `xenon` CLI.

**Architecture:** New module `packages/hub/src/testcases/`: pure readers (`identity.ts`, `junit.ts`, `ciEnv` lives in the CLI) and one service (`TestCaseService`) that owns three new tables and is called from `SessionHistory` (session start and end), `LeasedSessionService` (a request that settles without a grant), `AutomationService` (the two scripts) and two routers. Reads extend `RunHistory`. Nothing touches leases.

**Tech Stack:** TypeScript, Prisma + raw SQL on Postgres, Express, mocha/chai (`*.pg.spec.ts` with `createTestDb`), the `xenon` CLI package.

**Spec:** `docs/superpowers/specs/2026-12-06-test-case-results-design.md`. This plan is delivery step 1 of the spec. The dashboard (step 2) and `xenon-acceptance` (step 3) get their own plans.

## Global Constraints

- A suite that sets none of this behaves exactly as today. A bad `xenon:testCase`, `xenon:suite`, `xenon:role`, `xenon:testVariant` or `xenon:buildInfo` never fails a session's start: the value is dropped and the drop is said on the timeline.
- Nothing here grants, renews or ends a lease.
- Test id at most 512 characters; suite 200; variant 100; role 40; failure text cut to 4000 and never logged or audited.
- Verdicts: `passed`, `failed`, `skipped`, `not_run`, `running`, `unknown`. A window closed without `endTest` is never `passed`.
- The report's verdict wins over a derived one for the attempts it names; a report never changes a `Session` row.
- A failed `endTest` ends its session `failed` with reason `test_failed`, unless the test set the session's own verdict (`xenon: status` / `setSessionStatus`), which always stands.
- Manual sessions (`origin = 'manual'`) are never test cases.
- Bounds: 200 windows per session, 20 000 test cases per build, 5000 tests per JSON report, 10 MiB per JUnit document. Over a bound the write is refused whole.
- Build info: `commit` 7 to 64 hex; `branch` at most 200; `pullRequest` a positive integer; `repository` at most 200; `runUrl` https only, at most 2000; `provider` at most 40. The Hub never fetches `runUrl`.
- Every row carries `organization_id`; another organisation's build is 404. Team visibility: a link to a hidden session is left out; a test case all of whose links are hidden is left out; one with no link is shown to whoever may see the build.
- Writing needs `sessions:create`; reading is as for sessions. No new permission or OAuth scope.
- Every new `/xenon/api/v1` route gets an OpenAPI operation with `x-xenon-permissions`, an isolation-matrix row and route-inventory coverage in the same task that adds it.
- Commit messages `type(scope): summary`, no attribution lines. Never point tests at the deployed `docker-postgres-1` / `docker-minio-1`; use private containers and remove them afterwards.

## Review Focus

- Two sessions of one test start at the same instant (the two phones of a messaging test): they must land in one attempt, not two. Test in Task 3 (concurrent `link`).
- The same test id on Android and iOS in one build: two variants, neither marked flaky. Test in Task 3.
- A report holding only the final attempt of a retried test: lands on the newest attempt, the earlier failure stays, flaky is set. Test in Task 7.
- A JUnit document with a DTD, an entity bomb or 10 MiB + 1 byte: 400 or 413, nothing stored, the Hub stays responsive. Tests in Tasks 6 and 7.
- A session that crashes with a test window open: that test is `failed`, later windows never opened, the session's own failure reason is unchanged. Test in Task 4.

---

### Task 1: Schema

**Files:**
- Modify: `packages/core/prisma/schema.prisma`
- Create: `packages/core/prisma/migrations/20261206100000_test_cases/migration.sql`

**Interfaces:**
- Produces (snake_case columns, mapped in Prisma):
  - `Build` gains nullable `commit_sha`, `branch`, `pull_request` (int), `repository`, `run_url`, `ci_provider`.
  - `test_cases`: `id` uuid pk, `organization_id`, `build_id` (nullable, FK `Build.id`), `suite` (nullable), `test_id`, `variant` (text, `''` when none), `attempt` int, `status`, `source` (`session` | `report`), `started_at`, `ended_at` (nullable), `duration_ms` (nullable), `failure_message` (nullable), `report_id` (nullable), `created_at`. Unique `(organization_id, build_id, test_id, variant, attempt)`; index `(organization_id, build_id, status)`.
  - `test_case_sessions`: `id` uuid pk, `organization_id`, `test_case_id` FK cascade, `session_id` (no FK, as `Session` has none inbound), `role` (nullable), `from_at` (nullable), `to_at` (nullable), `status` (nullable: the `endTest` verdict of this window). Index `(organization_id, session_id)`, `(test_case_id)`.
  - `test_reports`: `id` uuid pk, `organization_id`, `build_id`, `sha256`, `format` (`junit` | `json`), `variant`, `tests` int, `created_by_type`, `created_by_id`, `created_at`. Unique `(organization_id, build_id, sha256)`.

- [ ] **Step 1:** Edit the schema and write the migration by hand (additive only, no backfill).
- [ ] **Step 2:** Run `pnpm --filter @xenon/core exec prisma generate` and the drift check from `AGENTS.md` against a private Postgres. Expected: no drift.
- [ ] **Step 3:** `pnpm --filter @xenon/core test`. Expected: pass.
- [ ] **Step 4:** Commit `feat(core): tables for test cases and build information`.

### Task 2: Reading what a test says about itself

**Files:**
- Create: `packages/hub/src/testcases/identity.ts`
- Test: `packages/hub/test/testcases/identity.spec.ts`

**Interfaces:**
- Produces:
  - `interface TestRef { testCase: string; suite: string | null; role: string | null; variant: string | null }`
  - `testRefOf(caps: Record<string, unknown>): { ref: TestRef | null; dropped: string[] }` reads `xenon:testCase`, `xenon:suite`, `xenon:role`, `xenon:testVariant` at the top level and inside `appium:options` / `xenon:options` (options first, as `session/sessionApp.ts` `ownValue` does). `dropped` names each capability whose value was unusable. No `testCase`: `ref` is null and the other three are ignored without being "dropped".
  - `testRefFromArgs(arg: unknown): TestRef | string` for `startTest` (`{ testCase, suite?, role?, variant? }`, or a bare string); a string is the refusal message.
  - `endVerdictFromArgs(arg: unknown): { status: 'passed' | 'failed' | 'skipped'; message: string | null } | string` (`{ status, message? }` or a bare status; message cut to 4000).
  - `interface BuildInfo { commit?: string; branch?: string; pullRequest?: number; repository?: string; runUrl?: string; provider?: string }`
  - `buildInfoOf(value: unknown): { info: BuildInfo; refused: string[] }` with the bounds from Global Constraints; a refused field is left out, the rest kept.
  - `defaultVariant(platform: string | null): string` → `android`, `ios` or `''`.

- [ ] **Step 1: Write the failing tests.** Cover: all four capabilities read from top level and from options; a 513-character test id dropped; a non-string suite dropped while the test id is kept; `testRefFromArgs('A#b')`; `testRefFromArgs({})` is a string; `endVerdictFromArgs({ status: 'FAILED' })` refuses (lower case only); a 5000-character message cut to 4000; `buildInfoOf({ commit: 'abc1234', runUrl: 'http://x' })` keeps the commit and refuses `runUrl`; `pullRequest: '12'` refused, `12` kept; `defaultVariant('iOS') === 'ios'`.
- [ ] **Step 2:** Run `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register test/testcases/identity.spec.ts`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement `identity.ts`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit `feat(testcases): read a test's identity and a build's information`.

### Task 3: TestCaseService: links, attempts, verdicts

**Files:**
- Create: `packages/hub/src/testcases/TestCaseService.ts`
- Test: `packages/hub/test/integration/test-cases.pg.spec.ts`

**Interfaces:**
- Consumes: `TestRef`, `defaultVariant` (Task 2); the tables (Task 1).
- Produces:
  - `new TestCaseService({ db })`
  - `linkSession(tx, at: { orgId: string; sessionId: string; buildId: string | null; platform: string | null }, ref: TestRef): Promise<{ testCaseId: string }>`: a whole-session link (no window). Takes the caller's transaction.
  - `openWindow(orgId: string, sessionId: string, ref: TestRef, now?: Date): Promise<{ testCaseId: string } | { refused: 'too_many' | 'unknown_session' | 'manual' }>`: closes the session's open window (status null) first.
  - `closeWindow(orgId: string, sessionId: string, verdict: { status: 'passed' | 'failed' | 'skipped'; message: string | null } | null, now?: Date): Promise<{ testCaseId: string; failed: boolean } | null>`: null when no window is open.
  - `sessionEnded(tx, orgId: string, sessionId: string, result: 'success' | 'failed', now: Date): Promise<void>`: closes an open window (`failed` when `result` is failed, else `unknown`) and settles every test case the session is linked to.
  - `notRun(orgId: string, buildName: string | null, platform: string | null, ref: TestRef): Promise<void>`
  - `hasFailedTest(orgId: string, sessionId: string): Promise<boolean>` (a window of this session closed `failed`).
- Grouping rule (the algorithm the signature does not give): inside one transaction take `pg_advisory_xact_lock(hashtext(orgId || build || testId || variant))`; the newest attempt for that key joins if its status is `running`, else insert `attempt = max + 1`. Variant is `ref.variant ?? defaultVariant(platform)`. With `buildId` null the key uses the session id in place of the build, so the test case stands alone.
- Settling a test case (one SQL statement, used by `closeWindow` and `sessionEnded`): a `source = 'report'` row is never changed; else `failed` if any link status is `failed` or any whole-session link's session failed; else `running` if any linked session is running or any window is open; else `skipped` if every link says skipped; else `passed` if every link has a `passed` verdict (window) or its session passed (whole-session); else `unknown`.

- [ ] **Step 1: Write the failing pg tests** (seed `Build` and `Session` rows directly): one session, one whole link, session passes → `passed`; two sessions with the same test id linked concurrently (`Promise.all`) → one test case, attempt 1, two links with their roles; same test id on an `android` and an `ios` session → two rows, variants `android` and `ios`, both attempt 1; a second run of the same key after the first settled → attempt 2; windows: `openWindow` A, `closeWindow` passed, `openWindow` B, `closeWindow` failed → A passed, B failed, `hasFailedTest` true; `openWindow` A then `openWindow` B without closing → A `unknown`; `sessionEnded(failed)` with a window open → that test `failed`; `sessionEnded(success)` with a window open → `unknown`; the 201st window on a session → `too_many`, nothing written; a manual session → `manual`; another organisation's session id → `unknown_session`; `notRun` writes a `not_run` attempt with no link; no build → the test case has `build_id` null and a second session with the same test id does not join it.
- [ ] **Step 2:** Run with `XENON_TEST_DATABASE_URL` set to a private Postgres: `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit test/integration/test-cases.pg.spec.ts`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement the service.
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(testcases): group sessions into test cases with attempts and verdicts`.

### Task 4: Sessions feed test cases

**Files:**
- Modify: `packages/hub/src/session/SessionHistory.ts` (`started`, `ended`), `packages/hub/src/session/LeasedSessionService.ts` (where a request settles without a grant: timed out, refused, cancelled), `packages/hub/src/server.ts` (construct one `TestCaseService`, pass it to both)
- Test: `packages/hub/test/integration/test-cases-sessions.pg.spec.ts`

**Interfaces:**
- Consumes: `testRefOf`, `buildInfoOf` (Task 2); `linkSession`, `sessionEnded`, `notRun` (Task 3).
- Produces: `SessionHistory` takes an optional `testCases?: TestCaseService` (its existing constructor shape extended; absent means today's behaviour). In `started`, inside the existing transaction and only when the insert wrote the row and it is not manual: `linkSession` when `testRefOf(capabilities).ref` is set, and a merge of `xenon:buildInfo` into the build row (given fields replace, others kept). In `ended`, inside its transaction after the row closes: `sessionEnded`. `LeasedSessionService` calls `notRun` for a settled-without-grant request whose stored capabilities name a test case (kind `session` only, never `sdk_lease`).
- Session groups (ADR-0022): a member with no `xenon:role` takes its group role (`session_requests.group_role`) as its role.
- Dropped values: `started` returns nothing new; the caller that has a timeline (`AutomationService`) records one `status`-kind entry `test identity ignored: <names>` when `testRefOf(...).dropped` is non-empty. Lease-only sessions have no timeline; a `log.info` with the session id and the capability names only.

- [ ] **Step 1: Write the failing pg tests** through `SessionHistory`/`LeasedSessionService` with `FakeNode` (as `test/integration/session-history.pg.spec.ts` does): a `/v1/sessions` request with `xenon:testCase` and `xenon:build` → one test case linked to the session, `passed` after `DELETE`; ended with `?result=failed` → `failed`; `xenon:buildInfo` on two sessions of one build merges (commit from the first, branch from the second); a request that times out in the queue → `not_run`; a manual session with `xenon:testCase` → no test case; a session group of two members with roles `sender` and `receiver` and one `xenon:testCase` → one test case, two links with those roles; a session with no test capability → no rows in either table; a 600-character `xenon:testCase` → the session starts, no test case.
- [ ] **Step 2:** Run the spec. Expected: FAIL.
- [ ] **Step 3:** Implement the wiring.
- [ ] **Step 4:** Run this spec and `test/integration/session-history.pg.spec.ts`, `test/integration/run-history.pg.spec.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(session): sessions that name a test become test cases`.

### Task 5: `xenon: startTest` / `endTest`, script and REST

**Files:**
- Modify: `packages/hub/src/automation/pluginCompat.ts` (`XENON_SCRIPT_KINDS` adds `startTest`, `endTest`), `packages/hub/src/automation/AutomationService.ts` (`mark`, the quit's result near the `declared` read, an option `testCases`), `packages/hub/src/failures/failureCategories.ts` (`HUB_REASONS.test_failed`: category `ASSERTION_FAILED` if the table has it, else the category `failed_by_test` resolves to today), `packages/hub/src/routers/v1-session.router.ts`, `packages/hub/src/server.ts`, `packages/cli/openapi/xenon-v1.yaml`, `packages/hub/test/integration/isolation-matrix.pg.spec.ts`
- Test: `packages/hub/test/integration/automation-test-cases.pg.spec.ts`, `packages/hub/test/plugin-compat.spec.ts` (or the file that tests `xenonScriptKind`)

**Interfaces:**
- Consumes: `testRefFromArgs`, `endVerdictFromArgs` (Task 2); `openWindow`, `closeWindow`, `hasFailedTest` (Task 3).
- Produces:
  - Scripts answered by the Hub with `{ value: { testCaseId } }`; a bad argument or `too_many` is `invalid argument`; `endTest` with no open window is `invalid argument` (`no test is open on this session`). Each writes a timeline entry of kind `test` (`name`: the test id on start, the verdict on end).
  - On quit (`DELETE /session/:id`): result is `declared` when set; else `failed` with reason `test_failed` when `hasFailedTest`; else as today. A lease that lapses or a device that is lost keeps its own reason.
  - `POST /xenon/api/v1/sessions/:sessionId/test-cases/start` (body as `startTest`) and `/end` (body as `endTest`): `sessions:create`, the session's creator or a role that may act on others' (`auth/sessionOwnership.ts`), only while the session is `running`; 409 `not_running` otherwise. Answers `{ testCaseId }`. A lease-only session ended later with `DELETE ...?result=` keeps the caller's result; with no `result` given and a failed test, `failed` / `test_failed` (same rule as the quit).
  - Both scripts are in the one list `/wd/hub` and `xenon_execute_script` share, so the MCP tool runs them too.
  - Plugin spellings: before choosing names for `pluginCompat.ts`, search the sibling `xenon` checkout (read-only) for a capability or script the plugin already has for a test's name or suite; translate one that exists to these, and record in the ADR that none exists otherwise.

- [ ] **Step 1: Write the failing tests.** pg, through `automation.newSession` and `command` with `FakeNode` (as `automation-library-app.pg.spec.ts`): start A, end passed, start B, end failed, quit → session `failed`, `failureReason` `test_failed`, A passed, B failed, timeline has four `test` entries; the same with `xenon: status passed` before quit → session `success`, B still failed; `endTest` with nothing open → 400; `startTest {}` → 400; `xe: startTest` (plugin prefix) works; REST start/end on a lease-only session by its creator → 200, by another engineer → 403, another organisation → 404, after its end → 409. Unit: `xenonScriptKind('xenon: startTest') === 'startTest'`.
- [ ] **Step 2:** Run both. Expected: FAIL.
- [ ] **Step 3:** Implement; add the two operations to the OpenAPI document and the isolation matrix.
- [ ] **Step 4:** Run the two specs plus `test/openapi/openapi-routes.spec.ts`, `test/auth/route-inventory.spec.ts`, `test/failures/failureCategories.spec.ts`, `test/integration/isolation-matrix.pg.spec.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(automation): tests mark their start and end inside a session`.

### Task 6: Reading a JUnit document

**Files:**
- Create: `packages/hub/src/testcases/junit.ts`
- Test: `packages/hub/test/testcases/junit.spec.ts`, fixtures under `packages/hub/test/fixtures/junit/` (`wdio.xml`, `surefire-rerun.xml`, `pytest.xml`, `nested-testsuites.xml`)

**Interfaces:**
- Produces:
  - `interface ReportedTest { testCase: string; suite: string | null; status: 'passed' | 'failed' | 'skipped'; startedAt: Date | null; durationMs: number | null; message: string | null }`
  - `parseJUnit(xml: string): ReportedTest[]`, throwing `ReportError(code: 'not_junit' | 'too_many' | 'too_deep', message)`.
- Rules: test id `classname#name` (`name` alone when there is no `classname`); suite from the nearest `testsuite@name`; `failure`/`error` → `failed` with the element's `message` attribute, else its text, cut to 4000; `skipped` → `skipped`; `time` seconds → ms; `startedAt` from `testcase@timestamp`, else the suite's `timestamp`; Surefire `flakyFailure`/`flakyError`/`rerunFailure`/`rerunError` children become earlier `failed` entries, in order, before the testcase's own entry; more than 5000 testcases → `too_many`; nesting deeper than 16 → `too_deep`; a document whose root is neither `testsuites` nor `testsuite` → `not_junit`.
- XML library: use one already in the lockfile if it can refuse DTDs and entity expansion (check `pnpm why fast-xml-parser` and `sax`); otherwise add `fast-xml-parser` within the supply-chain rules of `AGENTS.md`. Whatever is used: a document containing `<!DOCTYPE` or `<!ENTITY` is refused `not_junit` before parsing.

- [ ] **Step 1: Write the fixtures and the failing tests**: each fixture's expected list; a `<!DOCTYPE` document; a billion-laughs document (refused in under 100 ms); 5001 testcases; depth 17; an empty `<testsuites/>` → `[]`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(testcases): read JUnit XML reports`.

### Task 7: Reports and build information over REST

**Files:**
- Modify: `packages/hub/src/testcases/TestCaseService.ts`, `packages/hub/src/routers/v1-build.router.ts`, `packages/hub/src/server.ts` (the service into the router; `/xenon/api/v1/builds/test-results` skips the global JSON parser as `/wd/hub` does and reads its own body: XML as text at 10 MiB, JSON at 10 MiB), `packages/cli/openapi/xenon-v1.yaml`, `packages/hub/test/integration/isolation-matrix.pg.spec.ts`
- Test: `packages/hub/test/integration/test-reports.pg.spec.ts`

**Interfaces:**
- Consumes: `parseJUnit`, `ReportedTest` (Task 6); `buildInfoOf` (Task 2).
- Produces:
  - `report(p: Principal, buildName: string, input: { format: 'junit' | 'json'; sha256: string; variant: string | null; tests: Array<ReportedTest & { variant?: string | null; attempt?: number }> }): Promise<{ stored: number; matched: number; created: number; repeated: boolean }>`, one transaction, the build row upserted and locked `FOR UPDATE`.
  - `setBuildInfo(p: Principal, buildName: string, info: BuildInfo): Promise<BuildInfo>` (merge; upserts the build).
  - `POST /xenon/api/v1/builds/test-results?name=&variant=`: `sessions:create`; 400 `not_junit` / bad JSON; 413 over a bound; 409 `ambiguous_variant` with `testCase`; 200 with the counts.
  - `PUT /xenon/api/v1/builds/info?name=`: `sessions:create`; 400 naming the refused fields (nothing stored when any field is refused); 200 with the stored info.
- Matching (the algorithm): for each reported test, in the report's order, among attempts of the same build, test id and variant with `report_id` null: when `startedAt` is given, the attempt whose `started_at` is nearest and within `max(durationMs, 60 s)`; else the newest. Matched: set `status`, `duration_ms`, `failure_message`, `source = 'report'`, `report_id`. None left: insert a new attempt (`attempt = max + 1`, `source = 'report'`, no link). Variant: the test's own, else the upload's `variant`, else the only variant that test id has in the build, else `''` when it has none, else 409.
- Both writes are audited (`build.report`, `build.info`) with the build name, format and counts only; never failure text or `runUrl`.

- [ ] **Step 1: Write the failing pg tests** over the router with a real `Principal`: a JUnit upload onto a build with matching session-made test cases sets their verdicts and reports `matched`; a session-derived `passed` becomes `failed` when the report says so, and the `Session` row is unchanged; a retried test (two attempts, failed then passed) with a report naming it once, passed → attempt 2 is the report's, attempt 1 stays failed; a report-only test (skipped) is created with no link; the same bytes again → `repeated: true`, row counts unchanged; two different reports add up; `?variant=ios` on a build with android and ios variants touches only ios; no variant with two variants present → 409 and nothing stored; 5001 JSON tests → 413; a DTD document → 400, nothing stored; a build that has no session yet is created by the upload; `PUT info` merges and refuses `runUrl: 'http://…'` with 400; viewer role → 403; another organisation reading it back → 404.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement, with the OpenAPI operations and matrix rows.
- [ ] **Step 4:** Run this spec plus the openapi, route-inventory and isolation-matrix specs. Expected: PASS.
- [ ] **Step 5:** Commit `feat(builds): upload test reports and build information`.

### Task 8: Reading test cases

**Files:**
- Modify: `packages/hub/src/session/RunHistory.ts` (`BuildSummary` gains `info: BuildInfo | null` and `tests: { total, passed, failed, skipped, notRun, running, unknown, flaky } | null`; a build with no sessions but test cases or info is still found by `build()`), `packages/hub/src/routers/v1-build.router.ts`, `packages/hub/src/routers/v1-session.router.ts`, `packages/hub/src/mcp/runReports.ts` (`buildReport` adds the counts and up to 50 failed test ids), `packages/cli/openapi/xenon-v1.yaml`, the isolation matrix
- Create: `packages/hub/src/testcases/TestCaseReads.ts`
- Test: `packages/hub/test/integration/test-case-reads.pg.spec.ts`, `packages/hub/test/integration/mcp-run-reports.pg.spec.ts`

**Interfaces:**
- Produces:
  - `TestCaseReads.forBuild(orgId, buildName, opts: { status?: string; q?: string; limit?: number; cursor?: string; scope: RunScope | null }): Promise<{ tests: TestRow[]; next: string | null }>` where `TestRow = { testCase, suite, variants: Array<{ variant, status, flaky, attempts: Array<{ id, attempt, status, source, startedAt, durationMs, message, sessions: Array<{ sessionId, role, device: { name, platform }, from, to, status }> }> }> }`. One row per test id; ordered failed first, then `unknown`/`not_run`, then by test id; `limit` default 50, at most 200. A variant's `status` is its newest attempt's; `flaky` when an earlier attempt failed and a later one passed.
  - `TestCaseReads.forSession(orgId, sessionId, scope)`: that session's links in order of `from_at`, each with its test case's id, test id, suite, variant, attempt and status.
  - `GET /xenon/api/v1/builds/test-cases?name=&status=&q=&limit=&cursor=` and `GET /xenon/api/v1/sessions/:sessionId/test-cases` (under the existing `sessionId` param check, so team visibility and tenancy are the route family's).
- Visibility: `scope` filters links exactly as `RunHistory` filters sessions (reuse its `Where` builder); a test case left with no visible link, but which has hidden ones, is omitted and not counted.

- [ ] **Step 1: Write the failing pg tests**: counts on `by-name` and the list; a build with only a report (no sessions) is found and listed; ordering and paging over 60 tests with a cursor; `status=failed`; `q` matches the test id; flaky set for failed-then-passed and not for android-failed/ios-passed; a two-session test case returns both sessions with roles; team visibility: a member outside the pool's team sees neither the hidden session's link nor a test case made only of hidden sessions, while a report-only test case is still listed; `forSession` in window order; `xenon_build_report` carries the counts; a build with no test cases answers `tests: null` and is otherwise byte-for-byte what it was (compare with a snapshot taken before the change).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement, with OpenAPI and matrix rows.
- [ ] **Step 4:** Run this spec plus `run-history.pg.spec.ts`, `mcp-run-reports.pg.spec.ts`, openapi, route-inventory, isolation-matrix. Expected: PASS.
- [ ] **Step 5:** Commit `feat(builds): list a build's test cases`.

### Task 9: CLI

**Files:**
- Modify: `packages/cli/src/client.ts` (`OPERATIONS`: `putBuildInfo`, `postBuildTestResults`, `listBuildTestCases`, `listSessionTestCases`), `packages/cli/src/commands.ts`, `docs/cli.md`
- Create: `packages/cli/src/ciEnv.ts`
- Test: `packages/cli/test/ciEnv.spec.ts`, `packages/cli/test/commands.spec.ts`

**Interfaces:**
- Produces:
  - `ciBuildInfo(env: NodeJS.ProcessEnv): BuildInfo & { provider?: string }`: GitHub Actions (`GITHUB_ACTIONS`, `GITHUB_SHA`, `GITHUB_HEAD_REF` else `GITHUB_REF_NAME`, PR number from `GITHUB_REF` `refs/pull/<n>/merge`, `GITHUB_REPOSITORY`, run URL `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`); GitLab (`GITLAB_CI`, `CI_COMMIT_SHA`, `CI_COMMIT_REF_NAME`, `CI_MERGE_REQUEST_IID`, `CI_PROJECT_PATH`, `CI_PIPELINE_URL`); Jenkins (`JENKINS_URL`, `GIT_COMMIT`, `GIT_BRANCH`, `CHANGE_ID`, `BUILD_URL`); Azure DevOps (`TF_BUILD`, `BUILD_SOURCEVERSION`, `BUILD_SOURCEBRANCHNAME`, `SYSTEM_PULLREQUEST_PULLREQUESTNUMBER`, `BUILD_REPOSITORY_NAME`, `${SYSTEM_COLLECTIONURI}${SYSTEM_TEAMPROJECT}/_build/results?buildId=${BUILD_BUILDID}`). No CI detected: `{}`.
  - `xenon builds info --build <name> [--commit --branch --pr --repository --run-url --provider] [--from-ci]`: flags win over `--from-ci`; nothing to send is a usage error (exit 2).
  - `xenon builds report <file>... --build <name> [--variant <v>]`: `.json` files as JSON, anything else as JUnit XML; one request per file; prints matched/created per file; a refused file exits 1 after trying the rest.
  - `xenon builds tests --build <name> [--status <s>] [--all] [--json]`: a table of test id, variant, verdict, attempts, devices; exit 1 when any test's newest attempt is `failed` (so a CI step can gate on it), 0 otherwise.
  - `--build` defaults to `XENON_BUILD` for all three.

- [ ] **Step 1: Write the failing tests**: `ciBuildInfo` for each provider's variables and for none; `builds info --from-ci --branch x` sends the flag's branch; `builds report a.xml b.json` sends two requests with the right content types and never follows a redirect (the client's existing rule); `builds tests` exit codes; each new operation is in the OpenAPI document (`test/spec.spec.ts` already checks `OPERATIONS`).
- [ ] **Step 2:** Run `pnpm --filter @xenon/cli test`. Expected: FAIL.
- [ ] **Step 3:** Implement; add a "Test results" section to `docs/cli.md` and the two lines to its CI job example.
- [ ] **Step 4:** Run `pnpm --filter @xenon/cli test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(cli): send build information and test reports, list a build's tests`.

### Task 10: Documents and the full check

**Files:**
- Create: `docs/adr/0061-test-cases-and-build-traceability.md`
- Modify: `AGENTS.md` (one paragraph under "How the current system fits together": the module, its three ways in, the report's precedence, the failed-test rule, what must be asked of `TeamVisibility`), `docs/spec/feature-catalogue.md` (INT-016 🟡 with what is left: dashboard, CI wrappers), `CHANGELOG.md`

- [ ] **Step 1:** Write the ADR from the spec: the decisions (A and B together, variant, a failed test fails its session, report precedence, grouping rule and its shard limit), what was rejected, what is not verified.
- [ ] **Step 2:** Run `pnpm lint`, `pnpm build`, `pnpm test`, and the whole Hub suite against private Postgres and MinIO containers as `AGENTS.md` shows. Expected: all pass. Remove the containers.
- [ ] **Step 3:** Run `cargo test` only if a Rust file changed (none should).
- [ ] **Step 4:** Commit `docs(testcases): ADR-0061, working notes, catalogue`.
- [ ] **Step 5:** Run `/code-review`, fix what it finds, push, open the PR. Say in it that nothing ran against a real device (no device I/O changes) and that the dashboard and `xenon-acceptance` follow.
