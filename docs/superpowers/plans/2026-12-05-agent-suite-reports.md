# Agent Suite Reports Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two read-only MCP tools (`xenon_build_report`, `xenon_session_report`) so an AI agent that ran a suite on its own machine can read how the run went and why sessions failed.

**Architecture:** Pure report builders in `packages/hub/src/mcp/runReports.ts` take narrow reader interfaces (run history, timeline, crashes, artifacts, healing, visibility, the `Session` row) and the caller's principal; `mcp/tools.ts` wraps them as tools, listed only when their readers are wired. Agents signed in through OAuth may be granted `artifacts:read`. `xenon-acceptance` takes its build name from `XENON_BUILD`.

**Tech Stack:** TypeScript, zod (tool params), Prisma raw SQL readers that already exist, mocha + chai, Postgres for the `*.pg.spec.ts`.

**Spec:** `docs/superpowers/specs/2026-12-05-agent-suite-reports-design.md`

## Global Constraints

- `xenon_build_report` permission `devices:read`; `xenon_session_report` permission `artifacts:read`.
- Crash and ANR counts in the build report only when the caller holds `artifacts:read`; otherwise the field is absent (never 0).
- Sessions in a build: exact build name, newest first, at most 200, `truncated: true` when cut.
- Failure detail on at most the 20 newest failed or errored sessions; `failuresTruncated: true` when more exist.
- Every free-text field (reason, likely cause, error, crash summary) cut at 1,000 characters.
- Session report: last 30 timeline entries, plus the first failed entry named separately even when older.
- Never return capabilities or any URL; artifacts by id, kind, name, size, createdAt only; `network_capture` only to a caller holding `devices:control` (`hiddenKindsFor`).
- Another organisation's session or build, or one hidden by team pools (`TeamVisibility`; the creator still sees their own), answers exactly like a missing one: `ToolRefusal('not_found', …)`.
- No new REST route, no OpenAPI change, no audit record (reads).
- `OAUTH_SCOPES` becomes `['devices:read', 'reservations:own', 'sessions:create', 'artifacts:read']`; a grant stays role ∩ consented scopes.

## Review Focus

- A build name shared by two organisations: each caller sees only their own sessions and totals (Task 4 pg test).
- A session of a build on a team-pool device the caller may not see, created by someone else: absent from the build report's list and totals, `not_found` from the session report (Task 4 pg test).
- A build still running: `complete: false`, `running > 0`, failed sessions' category and cause may be null and are returned as null, not omitted (Task 2 test).
- A session with more than 30 timeline entries whose first failure is entry 3: `firstFailure` is entry 3 and `recent` holds the last 30 (Task 2 test).
- A caller with `devices:read` only (an old agent grant): `xenon_session_report` is not listed, and the build report has no `crashes` field (Task 3 test).

---

### Task 1: Agents may be granted `artifacts:read`

**Files:**
- Modify: `packages/hub/src/auth/principal.ts` (`OAUTH_SCOPES`, ~line 130)
- Modify: `packages/hub/web/src/screens/OAuthConsent.tsx` (scope label map, ~line 16)
- Modify: `packages/hub/test/oauth/rules.spec.ts:161` (expected `scopes_supported`)
- Modify: `docs/adr/0045-*.md` (amendment), `AGENTS.md` (Agent sign-in paragraph: the scope list)
- Test: `packages/hub/test/oauth/rules.spec.ts`

**Interfaces:**
- Produces: `OAUTH_SCOPES` including `'artifacts:read'`.

- [ ] **Step 1: Update the test** — in `rules.spec.ts`, the metadata expectation becomes `scopes_supported: ['devices:read', 'reservations:own', 'sessions:create', 'artifacts:read']`; add `it('grants artifacts:read to an agent only when the role holds it')`: the function that intersects consented scopes with the role (`oauth/rules.ts:~167`) given `['artifacts:read']` returns `['artifacts:read']` for `viewer` and `engineer`, and given no scopes asked, `scopesFor([])` includes `'artifacts:read'`.
- [ ] **Step 2: Run, expect FAIL** — `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit test/oauth/rules.spec.ts`
- [ ] **Step 3: Add `'artifacts:read'` last in `OAUTH_SCOPES`**; consent label `'artifacts:read': 'Read results of runs: failures, crashes, logs and screenshots'`. Grep `test/` for other pinned scope lists (`grep -rn "sessions:create'\]" packages/hub/test`) and update them.
- [ ] **Step 4: ADR-0045 amendment** "Amendment, 2026-12-05: agents may read run results": `artifacts:read` offered; new grants asking for nothing get it (as `scopesFor` gives every offered scope); existing grants keep theirs until the agent asks again; never more than the role. AGENTS.md: add `artifacts:read` to "role read every use ∩ scopes (…)".
- [ ] **Step 5: Run the OAuth tests, expect PASS** — `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit 'test/oauth/*.spec.ts'`
- [ ] **Step 6: Commit** `feat(oauth): agents may be granted artifacts:read (ADR-0045 amended)`

### Task 2: Report builders

**Files:**
- Create: `packages/hub/src/mcp/runReports.ts`
- Modify: `packages/hub/src/session/RunHistory.ts` only if `list` cannot be reused as below
- Test: `packages/hub/test/mcp/run-reports.spec.ts`

**Interfaces:**
- Consumes: `RunHistory.build(orgId, name, scope)` → `BuildSummary | null`; `RunHistory.list(orgId, { build, scope, limit: 200 })` → `{ sessions: SessionSummary[]; nextBefore }` (`nextBefore !== null` ⇒ truncated); `TeamVisibility.runScope(p)`, `.sessionHidden(p, id)`; `CommandTimeline.list(orgId, id, { after, limit })` → `{ items: TimelineView[]; next } | null`; `SessionCrashService.list(orgId, id)` → `SessionCrashRow[]`; `ArtifactService.list(orgId, { sessionId, hidden, limit })` → `ArtifactView[]`; healing `events(orgId, { sessionId, limit: 200 })`; `hiddenKindsFor(p)`; `can(p, perm)`.
- Produces:
  ```ts
  export interface ReportReaders {
    runs: Pick<RunHistory, 'build' | 'list'>;
    visibility: Pick<TeamVisibility, 'runScope' | 'sessionHidden'>;
    sessions: { find(orgId: string, id: string): Promise<{ status: string; failureReason: string | null; failureCategory: string | null; aiAnalysis: string | null; startTime: Date; endTime: Date | null; build: string | null } | null> };
    timeline: Pick<CommandTimeline, 'list'>;
    crashes: Pick<SessionCrashService, 'list'>;
    artifacts: Pick<ArtifactService, 'list'>;
    healing?: { events(orgId: string, o: { sessionId: string; limit: number }): Promise<{ events: any[] }> } | null;
  }
  export function buildReport(r: ReportReaders, p: Principal, build: string): Promise<BuildReport>;
  export function sessionReport(r: ReportReaders, p: Principal, sessionId: string): Promise<SessionReport>;
  export const TEXT_MAX = 1_000, SESSIONS_MAX = 200, FAILURE_DETAIL_MAX = 20, RECENT_COMMANDS = 30;
  ```
  `BuildReport`: `{ build, totals (as BuildSummary's counts, plus started, lastActivity), running, complete, devices, sessions: [{ id, name, device: {name, platform}, status, startedAt, durationMs|null, failure?: { reason, category, likelyCause, crashes?: {crash, anr} } }], truncated, failuresTruncated }`.
  `SessionReport`: `{ id, build, status, startedAt, endedAt, failure: { reason, category, likelyCause }, firstFailure: Command|null, recent: Command[], crashes: [{kind, process, app, at, summary}], heals: [{selector, strategy, tier, healedSelector}], artifacts: [{id, kind, name, sizeBytes, createdAt}] }` with `Command = { seq, at, name, method, path, status, durationMs, error, message }`.

- [ ] **Step 1: Write failing tests** in `run-reports.spec.ts` with in-memory fakes of `ReportReaders`:
  - `buildReport`: unknown build → throws `ToolRefusal` with `error === 'not_found'`.
  - 25 failed sessions → `failure` on the 20 newest only, `failuresTruncated === true`; `list` reporting `nextBefore` → `truncated === true`.
  - A 1,500-char `aiAnalysis` → `likelyCause.length === 1000`.
  - Caller without `artifacts:read` → no session has `failure.crashes` (`expect(s.failure).to.not.have.property('crashes')`); with it → `crashes: { crash: 2, anr: 1 }` from two crash rows and one ANR row.
  - A running session in the build → `running === 1`, `complete === false`; a failed session with null category and cause → `category === null`, `likelyCause === null` (present, not omitted).
  - `runScope` result is passed to both `runs.build` and `runs.list` (assert the fake received it).
  - `sessionReport`: `sessions.find` null, or `visibility.sessionHidden` true → `not_found`.
  - 40 timeline entries, entry seq 3 has `error` set → `firstFailure.seq === 3`, `recent.length === 30`, `recent[0].seq === 11`.
  - Artifacts call receives `hidden: hiddenKindsFor(p)`; returned artifacts have exactly the keys `id, kind, name, sizeBytes, createdAt`.
  - No key named `capabilities`, `url` or `desiredCapabilities` anywhere in either report (walk the JSON).
- [ ] **Step 2: Run, expect FAIL** — `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit test/mcp/run-reports.spec.ts`
- [ ] **Step 3: Implement `runReports.ts`.** A timeline entry counts as failed when `error` is non-null or `status >= 400`. To find the first failure, page `timeline.list` with `limit: 1000` until `next` is null (sessions rarely exceed a few thousand entries); keep the first failed and the last 30. Crash counts per failed session come from `crashes.list` (only when `can(p, 'artifacts:read')`). `durationMs` from `endedAt - startedAt`, null while running. Truncate text with one helper `cut(s: string | null): string | null`. `ToolRefusal` comes from `./tools` — if that import is circular, move `ToolRefusal` to `mcp/refusal.ts` and re-export it from `tools.ts`.
- [ ] **Step 4: Run, expect PASS** (same command).
- [ ] **Step 5: Commit** `feat(mcp): build and session run reports`

### Task 3: The two MCP tools and their guidance

**Files:**
- Modify: `packages/hub/src/mcp/tools.ts` (`McpToolDeps`, `makeMcpTools`, the instructions' steps list ~line 934–975)
- Modify: `packages/hub/src/server.ts` (~line 930, the `makeMcpTools({...})` call)
- Modify: `AGENTS.md` (SDK leases and MCP paragraph: the two tools)
- Test: `packages/hub/test/mcp/session-tools.spec.ts` (or a new `test/mcp/report-tools.spec.ts`)

**Interfaces:**
- Consumes: Task 2's `ReportReaders`, `buildReport`, `sessionReport`.
- Produces: `McpToolDeps.reports?: ReportReaders | null`; tools `xenon_build_report { authToken?, build: string (1..200 chars) }` and `xenon_session_report { authToken?, sessionId: string }`, both `readOnlyHint: true, destructiveHint: false`, served only when `deps.reports` is set.

- [ ] **Step 1: Failing tests**: with `reports` wired, `makeMcpTools` includes both names with permissions `devices:read` and `artifacts:read`; without `reports`, neither. Through the endpoint's listing (as `mcp-endpoint.spec.ts` lists tools for a principal), a principal with scopes `['devices:read']` sees `xenon_build_report` but not `xenon_session_report`. The instructions text contains `XENON_BUILD`, `xenon_build_report` and `complete`.
- [ ] **Step 2: Run, expect FAIL** — `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit test/mcp/*.spec.ts`
- [ ] **Step 3: Implement.** Tool descriptions say what they return and the bounds (200 sessions, 20 failure details, 30 commands). Guidance step (only when the tools are served): "To run a suite: choose a unique build name, run the suite with `XENON_BUILD=<name>` (the suite must put it in `xenon:build`), then call `xenon_build_report`; when `complete` is false, wait and call again. For each failed session call `xenon_session_report` and summarise for the person: what failed, the likely cause, crashes, and the session and artifact ids to open on the dashboard." In `server.ts`, pass `reports` built from the existing `RunHistory`, `TeamVisibility`, `timeline`, `sessionCrashes`, `artifactService` and `selectorHealth` instances; `sessions.find` reads `db.session.findFirst({ where: { id, organizationId }, select: … build: { select: { name: true } } })`. If `timeline` or `sessionCrashes` is block-scoped below the MCP mount, hoist it to a `let` declared before both, as `artifactService` is; when any reader is missing, pass `reports: null`.
- [ ] **Step 4: Run, expect PASS**, then `npx tsc --noEmit -p packages/hub` and `pnpm lint`.
- [ ] **Step 5: AGENTS.md**: in the SDK leases and MCP paragraph add one sentence naming `xenon_build_report` (`devices:read`) and `xenon_session_report` (`artifacts:read`), read as the caller, bounded, no URLs.
- [ ] **Step 6: Commit** `feat(mcp): xenon_build_report and xenon_session_report`

### Task 4: Isolation against Postgres

**Files:**
- Create: `packages/hub/test/integration/mcp-run-reports.pg.spec.ts`

**Interfaces:**
- Consumes: Task 2's builders with real readers over the test database (as other `*.pg.spec.ts` set up orgs, devices, sessions and team pools — copy the setup helpers from `test/integration/isolation-matrix.pg.spec.ts`).

- [ ] **Step 1: Write the tests**: (a) build `b1` in org A (2 sessions) and org B (1 session): A's report totals 2 and lists only A's ids; B's totals 1. (b) A team pool in org A hides device D from engineer E (not in the team); a failed session of build `b1` on D created by someone else is absent from E's report (list and totals) and `sessionReport` for it is `not_found`; a session on D created by E is present. (c) `sessionReport` for org B's session id by an org A principal is `not_found`.
- [ ] **Step 2: Run against a throwaway Postgres**, then remove it:
  ```bash
  docker run -d --rm --name xenon-test-pg-reports -e POSTGRES_PASSWORD=test -p 54332:5432 postgres:16-alpine
  XENON_TEST_DATABASE_URL=postgresql://postgres:test@localhost:54332/postgres pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit test/integration/mcp-run-reports.pg.spec.ts
  docker stop xenon-test-pg-reports
  ```
  Expected: all pass.
- [ ] **Step 3: Commit** `test(mcp): run reports respect organisations and team pools`

### Task 5: `xenon-acceptance` takes its build name from `XENON_BUILD`

**Files** (repository `~/Workspace/XAenon/xenon-acceptance`, its own branch and PR):
- Modify: `src/caps.ts:45`
- Modify: `README.md` (environment table)
- Test: `test/unit/caps.spec.ts`

- [ ] **Step 1: Failing test** in `caps.spec.ts`: with `process.env.XENON_BUILD = 'agent-run-7'`, the capabilities' `'xenon:build'` is `'agent-run-7'`; with it unset, it still starts with `'acceptance-'`. Restore the env after each test.
- [ ] **Step 2: Run, expect FAIL** — `npx mocha test/unit/caps.spec.ts` (in that repo; check `.mocharc` for the right invocation).
- [ ] **Step 3: Implement**: `'xenon:build': process.env.XENON_BUILD?.trim() || \`acceptance-${…as now}\``. README: `XENON_BUILD` — the build name every session of the run carries; set it to find the run with `xenon_build_report`.
- [ ] **Step 4: Run `npm test` and `npm run typecheck`, expect PASS.**
- [ ] **Step 5: Commit** `feat: take the build name from XENON_BUILD`
