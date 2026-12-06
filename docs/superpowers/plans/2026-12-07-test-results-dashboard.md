# Test results on the History page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A build's page on the dashboard shows where the build came from and its test results (a Tests list with verdicts, attempts and flaky marks, each test opening its sessions at the moment it began), and the Builds list also shows builds that have only test results.

**Architecture:** One small Hub change (`RunHistory.builds` lists session-less builds) and dashboard work in `packages/hub/web`: two pure view-model modules tested with the Hub's mocha (`testResultsModel.ts`, `timelineModel.ts`), two new components (`screens/BuildSource.tsx`, `screens/BuildTests.tsx`) placed by `BuildView` in `screens/History.tsx`, and an `at` moment threaded through `SessionTable` → `SessionEvidence` (timeline) and `Player` (recording). No new route, no schema change.

**Tech Stack:** React 18 + Tailwind (Vite), TypeScript, mocha/chai with ts-node (`test/dashboard/web-*.spec.ts`), raw SQL on Postgres (`*.pg.spec.ts`), OpenAPI YAML.

**Spec:** `docs/superpowers/specs/2026-12-07-test-results-dashboard-design.md` (this step), which implements the Dashboard bullet of `docs/superpowers/specs/2026-12-06-test-case-results-design.md`; ADR-0061 for the Hub's rules.

## Global Constraints

- UI follows `docs/spec/design-system.md`: chrome ink and grey; colour only for data or state and always beside a word or shape (`StatusDot` + word, or `Status`); tokens only (`var(--state-*)`, `--state-*-text` for coloured words), never hex; Geist Mono only for identifiers (test ids, commits, branches, repositories, variants, session ids); weights 400/500/600; sizes not below 12px; borders before shadows; no gradients, pills for labels, eyebrows or nested cards; motion at most 150 ms ease-out.
- No sideways page scroll at 375 and 768 px (AGENTS.md "Wide tables"): no `sr-only` inside a table cell; long text wraps (`break-words`/`break-all`) or is cut with its full text in `title`.
- A build whose `tests` is `null` (or absent, an older Hub) renders exactly as today and sends no `GET /builds/test-cases`.
- Failure messages and the run URL are rendered as React text only (never `dangerouslySetInnerHTML`); messages cut at 4000 characters; the run URL is a link only when `https:`, parseable and without user or password, opened with `target="_blank" rel="noopener noreferrer"`.
- Verdicts are the Hub's: `passed`, `failed`, `skipped`, `not_run`, `running`, `unknown` (shown "No verdict"). Flaky is a mark, never a verdict, never summed with them. Search text at most 100 characters (`TEST_QUERY_MAX`).
- Build visibility (ADR-0061): a build with no test session at all and with test cases or information is visible to any member of its organisation; a build whose sessions are all hidden from the caller is invisible whatever its reports say; another organisation's build never appears.
- AGENTS.md route rules: any change to what `/xenon/api/v1/builds` answers updates `packages/cli/openapi/xenon-v1.yaml` and keeps its isolation-matrix row meaningful, in the same task.
- Commit messages `type(scope): summary`, body says what was not verified, no attribution lines; hooks on. Never point tests at the deployed `docker-postgres-1`; use a private container and remove it afterwards.

## Review Focus

- A 512-character test id, a 4000-character multi-line message and six side-by-side sessions at 375 px: the page must not scroll sideways and nothing overlaps. Browser check in Task 6 against seeded data (Task 5 owns the CSS).
- A test whose verdict changes while the engineer presses "Show more" comes back on the next page: it must be shown once. Test `mergeTestPages` in Task 2.
- A stored run URL that is `http:`, `javascript:` or carries credentials (an older Hub row): no link, no text of it. Test `safeRunUrl` in Task 2.
- A test whose id is literally `failed` (and an end while two starts happened): the timeline must not show a failed verdict for a start. Tests of `testEntryLabels` in Task 3.
- A build whose sessions are all on team-hidden devices but that has a report: it must not appear in the outsider's Builds list (while a truly session-less build does). Test in Task 1.

---

### Task 1: The Builds list includes builds with only test results or information

**Files:**
- Modify: `packages/hub/src/session/RunHistory.ts` (`builds()`, ~line 608-674, and its doc comment)
- Modify: `packages/cli/openapi/xenon-v1.yaml` (`listBuilds`, ~line 3095: description and the `since` parameter)
- Test: `packages/hub/test/integration/test-case-reads.pg.spec.ts` (describe `the build summary`)
- Test: `packages/hub/test/integration/isolation-matrix.pg.spec.ts` (the `GET ${V1}/builds` row, ~line 1176)
- Modify: `docs/adr/0061-test-cases-and-build-traceability.md` (known gap "`GET /builds` omits builds with only reports or information")
- Modify: `CHANGELOG.md` (Unreleased, Behaviour changes, the "Build reads gain `info` and `tests`" bullet)

**Interfaces:**
- Consumes: `visibleTestCases`, `infoByBuild`, `testsByBuild`, `buildOf`, `INFO_COLUMNS` (all in `RunHistory.ts`).
- Produces: `RunHistory.builds(orgId, { q?, since?, limit?, before?, beforeName?, scope? })` unchanged in signature and answer shape; its page may now hold session-less builds: `total`/`passed`/`failed`/`running`/`other`/`overLimit` 0, `status: 'other'`, `startedAt`/`lastActivityAt` as `RunHistory.build()` answers them for that build, `info` and `tests` filled as for any build.

Decisions the SQL must follow:
- One query: the existing per-`Build` aggregation over sessions (branch A) `UNION ALL` a branch B of `Build` rows of the organisation for which **no** `"Session"` with `origin = 'test'` exists under **any** `Build` row of the same organisation and name (unscoped, as `sessionless()` checks), and which have a `test_cases` row or a non-null info column. `ORDER BY key DESC, name DESC LIMIT limit + 1` outside the union.
- Each branch yields `build_id, name, started, key, last_activity` and the `COUNTS` columns (branch B: zeros). Branch A's `key` is `max(s."startTime")` as today. Branch B's `key` is `coalesce(max(tc.started_at), b."createdAt")`; `started` is `coalesce(min(tc.started_at), b."createdAt")`; `last_activity` is `greatest(started, max(coalesce(tc.ended_at, tc.started_at)), b."updatedAt")`, matching `sessionless()`. All are `TIMESTAMP(3)`, so the millisecond cursor is exact.
- `q` (`name ILIKE`), `since` (`key >= since`) and the cursor (`(key, name) < (before, beforeName)`, or `key < before` alone) apply to both branches through one outer `WHERE`; `nextBefore` is the last row's `key`.
- Branch A keeps its scope and origin filters exactly; branch B takes no scope (a session-less build has no link to hide). So a build whose sessions are all hidden is in neither branch for the outsider.

- [ ] **Step 1: Write the failing tests** in `test-case-reads.pg.spec.ts`, `describe('the build summary')`, using its `service.report`, `setBuildInfo`, `session`, `testCase`, `ensureBuild`, `plain()` and `scopeOf` helpers:

```ts
it('lists a build that has only a report or information, with no sessions, as by-name reads it', async () => {
  await plain();
  const service = new TestCaseService({ db });
  await service.report(teammate, 'report-only', {
    format: 'json', sha256: 'b'.repeat(64), variant: null,
    tests: [{ testCase: 'Api#ok', suite: 'Api', status: 'passed',
      startedAt: at(30), durationMs: 5, message: null }],
  });
  await service.setBuildInfo(teammate, 'info-only', { branch: 'release' });
  const { builds } = await runs.builds(A, { scope: await scopeOf(outsider) });
  expect(builds.map((b) => b.name)).to.deep.equal(['info-only', 'report-only', 'plain']);
  const { devices: _d, ...one } = (await runs.build(A, 'report-only'))!;
  expect(builds[1]).to.deep.equal(one);
  expect(builds[1]).to.include({ total: 0, status: 'other' });
  expect(builds[0].info).to.deep.equal({ branch: 'release' });
  expect(builds[0].tests).to.equal(null);
  expect((await runs.builds(B)).builds.map((b) => b.name)).to.not.include('report-only');
});

it('keeps out a build whose sessions are all hidden, whatever its reports say, and an empty row', async () => {
  await session('only-hidden', { build: 'secret', udid: HIDDEN, minute: 0 });
  await testCase({ build: 'secret', testId: 'S#reported', status: 'passed' });
  await ensureBuild(A, 'empty');
  const names = async (p: Principal) =>
    (await runs.builds(A, { scope: await scopeOf(p) })).builds.map((b) => b.name);
  const seen = await names(outsider);
  expect(seen).to.not.include('secret');
  expect(seen).to.not.include('empty');
  expect((await names(teammate)).filter((n) => n === 'secret')).to.have.length(1);
});

it('pages and filters session-less builds and the others by one key', async () => {
  // Same three builds as the first test.
  const seen: string[] = [];
  let cursor: { before?: Date; beforeName?: string } = {};
  for (let i = 0; i < 4; i++) {
    const page = await runs.builds(A, { limit: 1, ...cursor });
    seen.push(...page.builds.map((b) => b.name));
    if (!page.nextBefore) break;
    cursor = { before: new Date(page.nextBefore), beforeName: page.nextBeforeName! };
  }
  expect(seen).to.deep.equal(['info-only', 'report-only', 'plain']);
  expect((await runs.builds(A, { q: 'report' })).builds.map((b) => b.name)).to.deep.equal(['report-only']);
  expect((await runs.builds(A, { since: at(31) })).builds.map((b) => b.name)).to.deep.equal(['info-only']);
});
```

(Factor the three builds of the first test into a `threeKinds()` helper used by the first and third.) In `isolation-matrix.pg.spec.ts`, extend the `GET ${V1}/builds` row's `check`: `PUT ${V1}/builds/info?name=matrix-build-info` as `asA` with `{ branch: 'main' }` (expect 200), then `names(asA)` includes `matrix-build-info` and `names(asB)` does not.

- [ ] **Step 2: Run them to see them fail.** Start a private Postgres (`docker run -d --rm --name xenon-testdash-pg -e POSTGRES_PASSWORD=test -p 54331:5432 postgres:16-alpine`), then
  `XENON_TEST_DATABASE_URL=postgresql://postgres:test@localhost:54331/postgres pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit test/integration/test-case-reads.pg.spec.ts`
  Expected: the three new tests fail (`report-only`/`info-only` missing from the list).

- [ ] **Step 3: Implement the union in `RunHistory.builds`** per the decisions above, and rewrite its doc comment ("Builds with at least one session, or with none but test cases or information, most recently active first; ...").

- [ ] **Step 4: Run `test-case-reads.pg.spec.ts` and `run-history.pg.spec.ts` again.** Expected: all pass, including `reads a build with no test case exactly as before` (byte-equal `PLAIN_LIST_ITEM`) and `counts thousands of test cases quickly`. Then run the isolation matrix: same env, `test/integration/isolation-matrix.pg.spec.ts`. Expected: pass.

- [ ] **Step 5: Update the documents.** OpenAPI `listBuilds`: replace "only builds with at least one session" with "builds with at least one session, and builds with none that have test cases or build information (status `other`, zero counts; visible to any member)"; `since`: "Builds active at or after this time: a session started then, or, for a build with no session, its newest test case started (else it was created)". Run `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register test/openapi/openapi-routes.spec.ts` (expected: pass). ADR-0061: delete the "`GET /builds` omits builds..." gap line and add to "Reads" one sentence: the list also holds session-less builds, ordered by their newest test case's start (else creation). CHANGELOG: append to the "Build reads gain `info` and `tests`" bullet "`GET /builds` now also lists them, ordered by their newest test case's start."

- [ ] **Step 6: Commit** `feat(builds): list builds that have only test results or information`, then stop and remove the container (`docker rm -f xenon-testdash-pg`) unless the next task runs right away.

### Task 2: Test result types, client call and view model

**Files:**
- Modify: `packages/hub/web/src/types.ts` (after `TimelineEntry`, ~line 268)
- Modify: `packages/hub/web/src/api.ts` (after `fetchV1Build`, ~line 1137)
- Create: `packages/hub/web/src/testResultsModel.ts`
- Modify: `packages/hub/web/src/screens/Overview.tsx` (`BuildRow`, ~line 672)
- Test: `packages/hub/test/dashboard/web-test-results.spec.ts`

**Interfaces:**
- Consumes: `BuildInfo`, `TestCounts` from `web/src/runModel.ts`; `Tone` from `web/src/enrollmentModel.ts` (same values as `StateTone`; avoids importing `primitives.tsx` into a mocha-tested module).
- Produces (types.ts), matching `packages/hub/src/testcases/TestCaseReads.ts` field for field:
  - `interface TestSessionLink { sessionId: string; role: string | null; device: { name: string | null; platform: string | null }; from: string | null; to: string | null; status: string }`
  - `interface TestAttempt { id: string; attempt: number; status: string; source: string; startedAt: string; durationMs: number | null; message: string | null; sessions: TestSessionLink[] }`
  - `interface TestVariant { variant: string; status: string; flaky: boolean; attempts: TestAttempt[] }` (attempts oldest first)
  - `interface TestRow { testCase: string; suite: string | null; variants: TestVariant[] }`
  - `interface TestPage { tests: TestRow[]; next: string | null }`
- Produces (api.ts): `fetchBuildTests(name: string, opts: { status?: string; q?: string; cursor?: string | null; limit?: number }): Promise<TestPage>` → `GET /v1/builds/test-cases` with the name and only the non-empty options in a `URLSearchParams`.
- Produces (testResultsModel.ts):
  - `TEST_QUERY_MAX = 100`; `testQuery(raw: string): string` (trimmed, cut to 100)
  - `verdictOf(status: string): { word: string; tone: Tone }`
  - `TEST_STATUS_FILTERS: [string, string][]`
  - `testCountParts(t: TestCounts): { key: keyof TestCounts; count: number; word: string; tone: Tone }[]`; `testTotalWord(total: number): string`
  - `safeRunUrl(raw: unknown): string | null`; `runLinkText(provider?: string): string`
  - `shortCommit(sha: string): string`; `sourceParts(info: BuildInfo | null | undefined): { key: 'branch' | 'commit' | 'pullRequest' | 'repository'; text: string; title?: string; mono: boolean }[]`
  - `mergeTestPages(shown: TestRow[], page: TestRow[]): TestRow[]`
  - `newestAttempt(v: TestVariant): TestAttempt | null`; `attemptsWord(n: number): string | null`
  - `noSessionWord(a: TestAttempt): string | null`; `boundedMessage(m: string | null): string | null`

- [ ] **Step 1: Write the failing tests** in `web-test-results.spec.ts` (copy the header style of `web-runs.spec.ts`; small `row(testCase)`, `variant(...)`, `attempt(...)` builders):

```ts
it('words every Hub verdict, with an unknown one in its own words', () => {
  expect(verdictOf('passed')).to.deep.equal({ word: 'Passed', tone: 'ok' });
  expect(verdictOf('failed')).to.deep.equal({ word: 'Failed', tone: 'error' });
  expect(verdictOf('skipped')).to.deep.equal({ word: 'Skipped', tone: 'off' });
  expect(verdictOf('not_run')).to.deep.equal({ word: 'Not run', tone: 'warn' });
  expect(verdictOf('running')).to.deep.equal({ word: 'Running', tone: 'busy' });
  expect(verdictOf('unknown')).to.deep.equal({ word: 'No verdict', tone: 'off' });
  expect(verdictOf('new_word')).to.deep.equal({ word: 'New word', tone: 'off' });
});
it('filters by the Hub verdicts only, failed first, no flaky', () => {
  expect(TEST_STATUS_FILTERS.map(([k]) => k)).to.deep.equal(
    ['', 'failed', 'unknown', 'not_run', 'running', 'skipped', 'passed']);
});
it('names the non-zero counts in header order, flaky apart from the verdicts', () => {
  const parts = testCountParts({ total: 12, passed: 7, failed: 2, skipped: 1, notRun: 0,
    running: 0, unknown: 2, flaky: 1 });
  expect(parts.map((p) => `${p.count} ${p.word}`)).to.deep.equal(
    ['2 failed', '1 flaky', '7 passed', '1 skipped', '2 no verdict']);
  expect(parts.find((p) => p.key === 'flaky')!.tone).to.equal('warn');
  expect(testTotalWord(1)).to.equal('1 test result');
  expect(testTotalWord(12)).to.equal('12 test results');
});
it('links only a well-formed https run URL without credentials', () => {
  expect(safeRunUrl('https://ci.example.com/runs/1')).to.equal('https://ci.example.com/runs/1');
  for (const bad of ['http://ci.example.com/r', 'javascript:alert(1)', 'https://u:p@ci.example.com/r',
    'not a url', undefined, 42, `https://ci.example.com/${'a'.repeat(2001)}`]) {
    expect(safeRunUrl(bad), String(bad)).to.equal(null);
  }
  expect(runLinkText()).to.equal('CI run');
  expect(runLinkText('GitHub Actions')).to.equal('GitHub Actions run');
});
it('shows branch, short commit, pull request and repository only when given', () => {
  expect(shortCommit('a1b2c3d4e5f6')).to.equal('a1b2c3d');
  expect(sourceParts({ branch: 'main', commit: 'a1b2c3d4e5f6', pullRequest: 184, repository: 'acme/app',
    provider: 'github', runUrl: 'https://ci.example.com/r' })).to.deep.equal([
    { key: 'branch', text: 'main', mono: true },
    { key: 'commit', text: 'a1b2c3d', title: 'a1b2c3d4e5f6', mono: true },
    { key: 'pullRequest', text: '#184', mono: false },
    { key: 'repository', text: 'acme/app', mono: true },
  ]);
  expect(sourceParts(null)).to.deep.equal([]);
  expect(sourceParts({ provider: 'github' })).to.deep.equal([]);
});
it('keeps the first copy of a test that comes back on a later page', () => {
  const b = row('B');
  const merged = mergeTestPages([row('A'), b], [row('B'), row('C')]);
  expect(merged.map((r) => r.testCase)).to.deep.equal(['A', 'B', 'C']);
  expect(merged[1]).to.equal(b);
});
it('reads the newest attempt as the last one, and counts attempts only past one', () => {
  expect(newestAttempt(variant([attempt({ attempt: 1 }), attempt({ attempt: 2, durationMs: null })]))!.attempt).to.equal(2);
  expect(newestAttempt(variant([]))).to.equal(null);
  expect(attemptsWord(1)).to.equal(null);
  expect(attemptsWord(3)).to.equal('3 attempts');
});
it('says why an attempt has no session', () => {
  expect(noSessionWord(attempt({ sessions: [link()] }))).to.equal(null);
  expect(noSessionWord(attempt({ sessions: [], source: 'report', status: 'failed' }))).to.equal('From the report only');
  expect(noSessionWord(attempt({ sessions: [], source: 'session', status: 'not_run' }))).to.equal('Never got a device');
  expect(noSessionWord(attempt({ sessions: [], source: 'session', status: 'unknown' }))).to.equal('No session');
});
it('cuts a failure message at 4000 characters and leaves markup as text', () => {
  expect(boundedMessage(null)).to.equal(null);
  const cut = boundedMessage('x'.repeat(5000))!;
  expect(cut).to.have.length(4001);
  expect(cut.endsWith('…')).to.equal(true);
  expect(boundedMessage('<b>bold</b>')).to.equal('<b>bold</b>');
});
it("trims the search and cuts it to the Hub's 100 characters", () => {
  expect(testQuery('  Login ')).to.equal('Login');
  expect(testQuery('a'.repeat(150))).to.have.length(100);
});
```

- [ ] **Step 2: Run it to see it fail:** `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit test/dashboard/web-test-results.spec.ts`. Expected: FAIL, cannot find module `testResultsModel`.

- [ ] **Step 3: Add the types to `types.ts`, `fetchBuildTests` to `api.ts`, and write `testResultsModel.ts`.** `safeRunUrl` repeats the Hub's `buildInfoOf` rule (`packages/hub/src/testcases/identity.ts`: at most 2000 characters, `new URL`, `https:`, empty `username` and `password`). A module comment says why it is pure (tested in `test/dashboard/web-test-results.spec.ts`).

- [ ] **Step 4: Run the spec again.** Expected: PASS. Then `pnpm --filter @xenon/hub exec tsc -p web/tsconfig.json --noEmit` (expected: no errors).

- [ ] **Step 5: Overview's `BuildRow`**: when `build.total === 0` (a build with only test results, now in the list) show `—` instead of the rate and leave the bar empty (no error share). Checked in the browser in Task 6.

- [ ] **Step 6: Commit** `feat(dashboard): test result types, client call and view model`.

### Task 3: Session evidence opens at a moment and labels test entries

**Files:**
- Create: `packages/hub/web/src/timelineModel.ts`
- Modify: `packages/hub/web/src/screens/SessionEvidence.tsx` (`failed`, `Result`, the Command cell ~line 808, the component's props and initial tab)
- Modify: `packages/hub/web/src/screens/RecordingPlayer.tsx` (`Player` props; first-load seek)
- Modify: `packages/hub/web/src/screens/History.tsx` (`SessionTable` props, ~line 458-525)
- Test: `packages/hub/test/dashboard/web-timeline.spec.ts`

**Interfaces:**
- Consumes: `TimelineEntry` (types.ts), `Tone` (enrollmentModel.ts), `verdictOf` (Task 2, `testResultsModel.ts`).
- Produces:
  - `timelineModel.ts`: `TEST_VERDICTS = ['passed', 'failed', 'skipped'] as const`; `interface TestEntryLabel { phase: 'start' | 'end'; testCase: string | null; suite: string | null; verdict: 'passed' | 'failed' | 'skipped' | null }`; `testEntryLabels(entries: TimelineEntry[]): Map<string, TestEntryLabel>` (keyed by entry id, only `kind: 'test'` entries); `isVerdictEntry(e: TimelineEntry): boolean`; `entryIndexAt(entries: TimelineEntry[], at: string | null): number`; `partAt(parts: { startedAt: string }[], at: string): { index: number; offset: number } | null` (the last part starting at or before `at`, else part 0; `offset` in seconds, never below 0; `null` for no parts), which `Player.seek` then uses too.
  - `SessionEvidence` prop `at?: string | null`: opens on the Timeline tab when set; the row at `entryIndexAt(entries, at)` gets `aria-current="true"` and the `--surface-inset` background, and is scrolled into view once (`block: 'center'`, instant, like the crash report's existing `scrollIntoView` in the same panel) when entries first load, not on later polls.
  - `Player` prop `startAt?: string | null`: once `view` has at least one part, applies `partAt(view.parts, startAt)` once. `seek` alone does not work on first load (before metadata it sets `seekTo` and `setPart` to the same index, which re-runs nothing), so: set `resumeAt.current` and `seekTo.current` to the offset and `setPart(index)` (a new part's file effect carries `seekTo` into `resumeAt`; the same part's `onLoadedMetadata` applies `resumeAt`); if the video's metadata is already loaded (`readyState >= 1`), set `currentTime` directly. Nothing when `parts` is empty or `startAt` is null.
  - `SessionTable` prop `openAt?: string | null`: passed to `SessionEvidence` as `at` and to `Player` as `startAt`; `SessionEvidence` is keyed `${open.id}@${openAt ?? ''}` so a new moment on the same session remounts it.

Rules for `testEntryLabels`: walk entries in `seq` order with one "open test" (id and suite). A test entry is an **end** only when a test is open and its name is a `TEST_VERDICTS` word: it gets the open test's id and suite and closes it. Otherwise it is a **start**: `testCase` its name, `suite` its `detail`, and it becomes the open test (a start while one is open replaces it, as `startTest` closes the open one). So a test named `failed` that starts with nothing open is a start. `isVerdictEntry` is true only for `kind: 'status'` named `passed` or `failed` (a test's end is the test's verdict, not the session's; a `note` is never one).

- [ ] **Step 1: Write the failing tests** in `web-timeline.spec.ts` with an `entry(seq, kind, name, detail?, atMinute?)` builder:

```ts
it('reads a test entry as a start and the next verdict-named one as its end, with its id', () => {
  const labels = testEntryLabels([entry(0, 'test', 'Login#signsIn', 'Login'), entry(1, 'command', 'click'),
    entry(2, 'test', 'passed')]);
  expect(labels.get('e0')).to.deep.equal({ phase: 'start', testCase: 'Login#signsIn', suite: 'Login', verdict: null });
  expect(labels.get('e2')).to.deep.equal({ phase: 'end', testCase: 'Login#signsIn', suite: 'Login', verdict: 'passed' });
  expect(labels.has('e1')).to.equal(false);
});
it('reads a test named like a verdict as a start when no test is open', () => {
  const labels = testEntryLabels([entry(0, 'test', 'failed'), entry(1, 'test', 'skipped')]);
  expect(labels.get('e0')).to.include({ phase: 'start', testCase: 'failed', verdict: null });
  expect(labels.get('e1')).to.include({ phase: 'end', testCase: 'failed', verdict: 'skipped' });
});
it('gives an end to the newest of two starts', () => {
  const labels = testEntryLabels([entry(0, 'test', 'A#one'), entry(1, 'test', 'B#two'), entry(2, 'test', 'failed')]);
  expect(labels.get('e2')).to.include({ phase: 'end', testCase: 'B#two', verdict: 'failed' });
});
it('never reads a note, or a test end, as the session verdict', () => {
  expect(isVerdictEntry(entry(0, 'note', 'failed'))).to.equal(false);
  expect(isVerdictEntry(entry(0, 'test', 'failed'))).to.equal(false);
  expect(isVerdictEntry(entry(0, 'status', 'failed'))).to.equal(true);
  expect(isVerdictEntry(entry(0, 'status', 'session ended'))).to.equal(false);
});
it('points a moment at the first entry at or after it', () => {
  const list = [entry(0, 'command', 'a', null, 0), entry(1, 'command', 'b', null, 2), entry(2, 'command', 'c', null, 4)];
  const iso = (m: number) => new Date(T0 + m * 60_000).toISOString();
  expect(entryIndexAt(list, iso(1))).to.equal(1);
  expect(entryIndexAt(list, iso(2))).to.equal(1);
  expect(entryIndexAt(list, iso(-1))).to.equal(0);
  expect(entryIndexAt(list, iso(9))).to.equal(2);
  expect(entryIndexAt(list, null)).to.equal(-1);
  expect(entryIndexAt([], iso(1))).to.equal(-1);
});
it('finds the recording part and offset that show a moment', () => {
  const parts = [{ startedAt: '2026-12-01T10:00:00.000Z' }, { startedAt: '2026-12-01T10:05:00.000Z' }];
  expect(partAt(parts, '2026-12-01T10:01:30.000Z')).to.deep.equal({ index: 0, offset: 90 });
  expect(partAt(parts, '2026-12-01T10:06:00.000Z')).to.deep.equal({ index: 1, offset: 60 });
  expect(partAt(parts, '2026-12-01T09:59:00.000Z')).to.deep.equal({ index: 0, offset: 0 });
  expect(partAt([], '2026-12-01T10:00:00.000Z')).to.equal(null);
});
```

- [ ] **Step 2: Run it to see it fail:** `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit test/dashboard/web-timeline.spec.ts`. Expected: FAIL, cannot find module `timelineModel`.

- [ ] **Step 3: Write `timelineModel.ts`.** Run the spec. Expected: PASS.

- [ ] **Step 4: Use it in `SessionEvidence.tsx`.** `failed(e)` uses `isVerdictEntry(e) && e.name === 'failed'` for the status part. Compute `labels = useMemo(() => testEntryLabels(entries ?? []), [entries])` over all entries (not the filtered `shown`). For a `test` entry the Command cell shows "Test started" or "Test ended", then the test id in mono (`break-all`, cut with `title` past one line), and the suite in muted text. The Result cell shows, for an end, `<Status tone>` with `verdictOf(verdict).word` (import from `testResultsModel.ts`), and for a start the muted word "Test". Notes keep "Note". Add the `at` prop as specified; `useState(at ? 'timeline' : 'summary')` for the initial tab.

- [ ] **Step 5: `Player` `startAt`** and **`SessionTable` `openAt`** as specified. `seek` uses `partAt` and returns when it answers `null` (no parts) as well as when `view` is null.

- [ ] **Step 6: Check:** both dashboard specs pass, `tsc -p web/tsconfig.json --noEmit` is clean, and `pnpm lint` passes. Behaviour in the browser is checked in Task 6.

- [ ] **Step 7: Commit** `feat(dashboard): a session opens at a moment, and test entries read as tests`.

### Task 4: Build header: source and test counts

**Files:**
- Create: `packages/hub/web/src/screens/BuildSource.tsx`
- Modify: `packages/hub/web/src/screens/History.tsx` (`BuildView`, between the back button ~line 1767 and the Progress section ~line 1775)

**Interfaces:**
- Consumes: `sourceParts`, `safeRunUrl`, `runLinkText`, `testCountParts`, `testTotalWord`, `verdictOf` (Task 2); `BuildSummary` (`info?`, `tests?`); `StatusDot`, `STATE_COLOR` from `primitives.tsx`.
- Produces: `export function BuildSource({ info, tests }: { info: BuildInfo | null | undefined; tests: TestCounts | null | undefined }): JSX.Element | null`: `null` when both are empty, so a build without either renders as today.

- [ ] **Step 1: Write `BuildSource`.** One `<section aria-label="Source and tests">`, no card: a first line (flex-wrap, `gap-x-3 gap-y-1`, caption size, `text-text-secondary`) with each `sourceParts` item (mono where `mono`, `title` where given, separated by `·` in `text-text-faint`, `aria-hidden`), then the run link when `safeRunUrl(info.runUrl)` is non-null: `<a href target="_blank" rel="noopener noreferrer">` in `var(--focus)` (inline links are the only `--focus` text), text `runLinkText(info.provider)`. A second line when `tests` is non-null: `testTotalWord(tests.total)`, then each `testCountParts` item as `StatusDot` (`STATE_COLOR[tone]`, size 8) + `count word`, the failed count's text in `--state-error-text` when non-zero. Long branch or repository names `break-all`, never widening the page.

- [ ] **Step 2: Place it** in `BuildView`: `{build && <BuildSource info={build.info} tests={build.tests} />}`.

- [ ] **Step 3: Check:** `tsc -p web/tsconfig.json --noEmit` clean, `pnpm lint` passes; `pnpm --filter @xenon/hub build:web` builds.

- [ ] **Step 4: Commit** `feat(dashboard): a build shows its source and test counts`.

### Task 5: The Tests list, opening sessions at the test's window

**Files:**
- Create: `packages/hub/web/src/screens/BuildTests.tsx`
- Modify: `packages/hub/web/src/screens/History.tsx` (`BuildView`: open-session state, `TestsPanel` above the sessions grid ~line 1841, `SessionTable` linked mode)

**Interfaces:**
- Consumes: `fetchBuildTests` and the `Test*` types (Task 2); `verdictOf`, `TEST_STATUS_FILTERS`, `testQuery`, `mergeTestPages`, `newestAttempt`, `attemptsWord`, `noSessionWord`, `boundedMessage` (Task 2); `SessionTable` `openId`/`openAt`/`onOpenChange` (Task 3); `FilterPill` (`screens/Sessions.tsx`), `Input`, `Panel`, `Btn`, `Status`, `StatusDot`, `Platform`, `Skeleton`, `EmptyState`, `LoadError` (`primitives.tsx`); `formatDur`, `relTime` (`format.ts`).
- Produces: `export function TestsPanel({ build, onOpenSession }: { build: string; onOpenSession: (sessionId: string, at: string | null) => void }): JSX.Element`.

- [ ] **Step 1: The page hook** `useTestPages(build: string, status: string, q: string)` in `BuildTests.tsx`, shaped like `useRunPages` (`History.tsx` ~line 388): a call counter drops answers to an older filter; `more()` fetches with the last `next` and appends through `mergeTestPages`; a filter change clears the rows and loads page one. `q` is debounced 300 ms (as `BuildView`'s search) and passed through `testQuery`; `status` `''` sends none.

- [ ] **Step 2: `TestsPanel`.** A `Panel noPad` headed "Tests" (`subhead`), with a toolbar row: `FilterPill` (label `verdict`, options `TEST_STATUS_FILTERS`) and an `Input` with `IconSearch`, placeholder "Search test id". Below it a `<ul>` (not a table) of rows; each row is a `<button aria-expanded aria-controls>` spanning the row with:
  - the test id in mono, `min-w-0`, one line cut with `title` while closed, `break-all` when open; the suite under it as caption text;
  - per variant (Hub order): `StatusDot` + `verdictOf(v.status).word`, the variant in mono when non-empty, the newest attempt's `formatDur(durationMs)` or `—`, `attemptsWord(v.attempts.length)`, and, when `v.flaky`, a warn dot + the word "Flaky". These wrap (`flex-wrap`) under the id below 768 px.
  - Loading: skeleton rows; error: `LoadError`; empty: `EmptyState` compact, "No tests match" with "Try another verdict or clear the search."; "Show more" (`Btn` secondary) while `next` is set.

- [ ] **Step 3: The expanded row** (`id` for `aria-controls`), per variant (a caption heading with the variant when there are several):
  - the newest attempt's sessions as tiles in `grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3`, each bordered (`border-line`, `rounded-control`): role (or "Session" when `null`), `Platform` badge + device name (or the session id in mono), the link's `verdictOf(status)` dot + word, the window ("From hh:mm:ss" with `title` the full time; "Whole session" when `from` is null), and a secondary `Btn` "Open at test start" (`from` set) or "Open session" that calls `onOpenSession(sessionId, from)`;
  - `noSessionWord(attempt)` in muted text when it has no session;
  - the newest attempt's `boundedMessage` in a `<pre>` (mono caption, `whitespace-pre-wrap break-words`, `max-h-48 overflow-auto`, `bg-inset`, `rounded-control`), as text;
  - when there are earlier attempts, a `<details>` "Earlier attempts (n)", closed, listing each newest-first: "Attempt k", verdict dot + word, `relTime(startedAt)`, duration, its message `<pre>` as above, and its session tiles' open buttons.

- [ ] **Step 4: Wire `BuildView`.** State `open: { id: string; at: string | null } | null`; `onOpenChange = useCallback((id) => setOpen(id ? { id, at: null } : null), [])`; pass `openId={open?.id ?? null}`, `openAt={open?.at ?? null}`, `onOpenChange` to the build's `SessionTable` (its `useLinkedRun` finds a session that is not on the loaded page, and closes the panel for one the viewer cannot see). Render `{build?.tests ? <TestsPanel build={name} onOpenSession={(id, at) => setOpen({ id, at })} /> : null}` between the Progress section and the sessions grid, so a build with `tests` null or absent mounts nothing and requests nothing.

- [ ] **Step 5: Check:** `tsc -p web/tsconfig.json --noEmit` clean, `pnpm lint`, both dashboard specs, `pnpm --filter @xenon/hub build:web`. Behaviour in the browser is Task 6.

- [ ] **Step 6: Commit** `feat(dashboard): a build's Tests list, opening each session at its test`.

### Task 6: Seed, browser verification and documents

**Files:**
- Create: `packages/hub/test/support/seedTestResults.ts` (a script, not a spec: mocha never runs it)
- Modify: `AGENTS.md` (the **Session history** paragraph, the one about the Sessions and Builds pages)
- Modify: `CHANGELOG.md` (Unreleased: Added; and the "Test cases and build traceability" bullet's "No dashboard yet;")
- Modify: `docs/spec/feature-catalogue.md` (row INT-016, ~line 417)
- Modify: `docs/adr/0061-test-cases-and-build-traceability.md` (first "Not verified" bullet)
- Not committed: an entry in the main checkout's `.claude/launch.json`

**Interfaces:**
- Consumes: `FakeNode` and `ALL_COMMANDS` (`test/support/FakeNode.ts`), `CommandTimeline` (`src/automation/CommandTimeline.ts`, `record` then `flush()`), `getDbClient` (`@xenon/core`), and the public routes `POST /xenon/api/v1/sessions`, `POST .../sessions/:id/test-cases/start|end`, `DELETE .../sessions/:id`, `POST .../builds/test-results`, `PUT .../builds/info`.
- Produces: `seedTestResults.ts`, run as `pnpm --filter @xenon/hub exec ts-node test/support/seedTestResults.ts`, reading `XENON_HUB` (e.g. `http://localhost:4793`), `XENON_API_KEY`, `XENON_NODE_TOKEN`, `DATABASE_URL`; prints the build names it made and exits.

- [ ] **Step 1: Write the seed.** A `FakeNode` on `ws://…/ws/nodes` enrolls with `XENON_NODE_TOKEN`, supports `ALL_COMMANDS`, reports an Android (`seed-pixel`) and an iPhone (`seed-iphone`) and heartbeats every 30 s while the script runs. Then, with `x-xenon-access-key: $XENON_API_KEY`:
  - **`demo-tests`**: `PUT /builds/info` with a 12-hex commit, `branch: main`, `pullRequest: 184`, `repository: acme/app`, `runUrl: https://ci.example.com/runs/1`, `provider: GitHub Actions`. One Android lease-only session (`xenon:build`) with REST windows `Login#signsIn` passed, `Login#rejectsBadPassword` failed (a three-line message), `Cart#addsItem` failed then again passed (flaky); for each REST start and end, a matching `test` timeline row through `CommandTimeline` at the same instant (REST writes none), plus a `note` named `failed` and a test literally named `failed` started and ended `skipped`. Two sessions for `Chat#sendsAndReceives` (`xenon:testCase`, `xenon:role` `sender` on the Android, `receiver` on the iPhone), ended normally. A JSON report with `?variant=android`: `Login#signsIn` passed, `Api#health` skipped, `Api#version` failed with a message, and one 512-character test id failed with a 4000-character multi-line message.
  - **`demo-report-only`**: only `PUT /builds/info` (`branch: release`) and a JSON report of three tests: no session.
  - **`demo-plain`**: one session with `xenon:build` and no test case.
  A device holds one session at a time: end each session (`DELETE`) and wait until its device is `AVAILABLE` again (`GET /xenon/api/v1/devices`, after cleanup) before the next session on it. Disconnect the node at the end.

- [ ] **Step 2: Run a scratch Hub** (never the deployed one on 4723):
  ```bash
  docker run -d --rm --name xenon-testdash-pg -e POSTGRES_PASSWORD=test -p 54331:5432 postgres:16-alpine
  export DATABASE_URL=postgresql://postgres:test@localhost:54331/postgres
  export XENON_API_KEY=xk_$(openssl rand -hex 16) XENON_NODE_TOKEN=$(openssl rand -hex 16)
  pnpm --filter @xenon/core exec prisma migrate deploy && pnpm build
  XENON_PORT=4793 node packages/hub/dist/index.js   # in the background
  XENON_HUB=http://localhost:4793 pnpm --filter @xenon/hub exec ts-node test/support/seedTestResults.ts
  ```
  Add to the main checkout's `.claude/launch.json` (not committed) an entry `dashboard-testdash`: `sh -c "cd <this worktree> && XENON_DEV_HUB=http://localhost:4793 pnpm --filter @xenon/hub exec vite --config web/vite.config.ts --port 5176 --strictPort"`, port 5176; `preview_start` it and open `http://localhost:5176/xenon/#/builds`; sign in with "Use an API key instead" and the generated key.

- [ ] **Step 3: Check in the built-in browser**, at desktop width, 768 and 375 px (`resize_window`), in light and dark (`colorScheme`), comparing `document.documentElement.scrollWidth` with the viewport each time (must be equal):
  - Builds list: `demo-report-only` is listed as "No verdict" with zero sessions and pass rate `—`; Overview's recent builds show `—` for it, no red bar.
  - `demo-tests`: the header line shows `main`, `a1b2c3d…` (mono), `#184`, `acme/app` and "GitHub Actions run" opening a new tab; the counts line names failed, flaky, passed, skipped. The Tests list puts failed first; `Cart#addsItem` shows Passed + Flaky + "2 attempts"; the filter (Failed, Skipped) and search (`Login`) narrow it; the long test id and message wrap without widening the page; `Chat#sendsAndReceives` expands to two tiles, sender (Android) and receiver (iPhone), side by side from 768 px and stacked at 375 px.
  - "Open at test start" on `Login#rejectsBadPassword` opens the evidence panel on Timeline with the test's start row marked; the timeline reads "Test started" + id and "Test ended" + Failed, the `failed`-named test as a start ended Skipped, and the `note` named `failed` as "Note". A report-only test reads "From the report only".
  - `demo-plain` looks as before, and the network panel (`read_network_requests`, filter `test-cases`) shows no `GET /builds/test-cases` for it.
  - Keyboard: rows expand with Enter/Space, focus rings show, Escape closes the evidence panel.
  - Run the design system's "Checklist for every UI change" (`docs/spec/design-system.md`, last section) over the header, the Tests list and the timeline rows, and note each item as passed.

- [ ] **Step 4: Update the documents.** AGENTS.md Session history paragraph, one sentence: "A build's page shows its source (`info`) and, when `tests` is not null, a Tests list read from `GET /xenon/api/v1/builds/test-cases`, each test opening its sessions at its window (`SessionEvidence` `at`); `GET /builds` also lists builds with only test cases or information." CHANGELOG Added: "**Test results on the History page** (INT-016): a build's page shows its commit, branch, pull request, repository and CI run, its test counts and a Tests list (verdict per variant, attempts, flaky, suite; filter, search, paging); a test expands to its sessions side by side by role, each opening the session's timeline at the test's start; earlier attempts with their failure text. Timeline entries of kind `test` read as a test's start and end." and drop "No dashboard yet;" from the test-cases bullet. Catalogue INT-016: `Hub, REST, CLI, dashboard (ADR-0061); CI wrapper (xenon-acceptance hooks), real-device run ⬜`. ADR-0061 first "Not verified" bullet: the dashboard is done (`docs/superpowers/plans/2026-12-07-test-results-dashboard.md`), checked against seeded data only; the `xenon-acceptance` run remains the acceptance check.

- [ ] **Step 5: Final checks:** `pnpm lint`, `pnpm test`, the Postgres suites of Task 1 against the private container, `cargo` untouched. Then stop the Hub and the preview, and `docker rm -f xenon-testdash-pg` (and any volume it left).

- [ ] **Step 6: Commit** `docs(dashboard): test results on the History page, seed and verification`, its body saying what was not verified: the recording seek (seeded sessions have no recordings), `not_run` in the browser (only in unit tests), and any real device.
