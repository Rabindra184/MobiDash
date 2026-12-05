# Manual Session Retention Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A dashboard take-control session leaves no session history unless its tester keeps it: hidden and webhook-free while unkept, purged a grace period after it ends.

**Architecture:** Two columns on `Session` (`origin`, `kept_at` plus who/why) and one shared SQL fragment decide "unkept manual". `ManualSessions` (new) owns keeping and the "may this caller store something here" rule; `SessionHistory`, `RunHistory`, `LabService` and `LiveEvents` consult the fragment; `ManualSessionSweeper` (new, modelled on `ArtifactRetentionSweeper`) purges.

**Tech Stack:** TypeScript, Express, Prisma + raw SQL on Postgres 16, Mocha (`*.pg.spec.ts` against a real Postgres), React dashboard (Vite).

**Spec:** `docs/superpowers/specs/2026-12-05-manual-session-retention-design.md` (approved 2026-12-05). Read it before any task.

## Global Constraints

- A row is unkept exactly when `origin = 'manual' AND kept_at IS NULL`; every reader uses `UNKEPT_MANUAL_SQL` from `packages/hub/src/session/manualSessions.ts`, never its own copy.
- Only the session's creator keeps, explicitly or implicitly. Org and platform admins are not exempt (stricter than `mayActOnSession`).
- `manual: true` only from a `user` actor via `cookie` or `key`; never `service_account`, `bootstrap` or `via: 'oauth'`. Only on `POST /xenon/api/v1/sessions` (not groups, SDK leases, `/wd/hub`). Refusal: 400 `{ error: 'manual_not_allowed' }`.
- Error codes, exact: 403 `not_session_creator` (keep by someone else), 409 `manual_not_kept` (another person storing on an unkept session), 400 `manual_not_allowed`.
- `kept_reason` values, exact: `keep`, `recording`, `screenshot`, `mark`, `bookmark`, `backfill`.
- Audit actions, exact: `session.keep`, `session.manual_purge` (counts only).
- `XENON_MANUAL_SESSION_GRACE_HOURS`: default 24, allowed 0 to 168; out of range refuses to start like other config errors.
- Unkept manual sessions queue no webhooks, ever; kept manual sessions queue none either.
- Purge never touches `session_requests`, `device_leases`, `device_events` or `audit_events`; skips organisations with `retention_settings.legal_hold`; never a `running` row.
- Manual rows (kept or not) are out of pass/fail/running counts and builds unless `origin=manual|all` is asked; readers show their result as "Ended".
- New `/xenon/api/v1` routes need an OpenAPI operation (`packages/cli/openapi/xenon-v1.yaml`), an isolation-matrix row and route-inventory coverage in the same task.
- Dashboard: `docs/spec/design-system.md` (tokens only, ink and grey, "Manual" as a plain word, no pills).

## Review Focus

1. **A keep racing the sweeper.** A tester pressing Keep in the last second must win; the sweeper re-checks `kept_at IS NULL` on the locked row (test in Task 5).
2. **An upload arriving after the session ended unkept** (a capture already in flight). Must be refused, not stored then orphaned (test in Task 3).
3. **Two Hubs sweeping one database.** Each row purged once, one audit per organisation per run per Hub (test in Task 5).
4. **The tester's own unkept session in Live activity and Remote control after a page reload.** It must still show to them, and only to them (test in Task 4).
5. **Hub restart while a manual session runs.** `recoverOrphans` must neither queue webhooks nor run failure analysis for it (test in Task 2).

---

### Task 1: Schema, backfill and the `ManualSessions` core

**Files:**
- Modify: `packages/core/prisma/schema.prisma` (`Session`, `SessionRequest`)
- Create: `packages/core/prisma/migrations/20261205120000_manual_sessions/migration.sql`
- Create: `packages/hub/src/session/manualSessions.ts`
- Test: `packages/hub/test/integration/manual-sessions.pg.spec.ts`

**Interfaces:**
- Produces:
  - Columns: `Session.origin text not null default 'test'`, `kept_at timestamp(3)`, `kept_by_type text`, `kept_by_id text`, `kept_reason text`; `session_requests.manual boolean not null default false`; partial index `session_unkept_manual_idx ON "Session"(organization_id, "endTime") WHERE origin = 'manual' AND kept_at IS NULL`.
  - `export const UNKEPT_MANUAL_SQL = (alias: string) => string` — e.g. `UNKEPT_MANUAL_SQL('s')` → `(s.origin = 'manual' AND s.kept_at IS NULL)`.
  - `export type KeptReason = 'keep' | 'recording' | 'screenshot' | 'mark' | 'bookmark' | 'backfill'`.
  - `export class ManualNotKeptError extends Error` (code `manual_not_kept`), `export class NotSessionCreatorError extends Error` (code `not_session_creator`).
  - `export class ManualSessions { constructor(db, audit?: AuditSink); keep(p: Principal, sessionId: string, reason: KeptReason, tx?): Promise<'kept' | 'already' | 'not_manual' | null>; beforeStore(p: Principal, sessionId: string, reason: Exclude<KeptReason,'keep'|'backfill'>, tx?): Promise<void>; isUnkept(sessionId: string, orgId: string): Promise<boolean> }`.
    - `keep`: `null` when the session is not in `p.orgId` (caller answers 404); throws `NotSessionCreatorError` unless `p.actor` equals the request's `created_by_*`; `UPDATE ... SET kept_at = now(), kept_by_*, kept_reason WHERE id = $1 AND origin = 'manual' AND kept_at IS NULL`; audits `session.keep` with `{ reason }` only when it set the row.
    - `beforeStore`: no-op for `origin = 'test'` or already kept; creator → `keep(...)` with the reason; anyone else → throws `ManualNotKeptError`.

- [ ] **Step 1: Write the failing tests** in `manual-sessions.pg.spec.ts`:
  - `keep sets kept_at, kept_by and reason once and audits session.keep` (second call returns `'already'`, one audit row).
  - `keep by an org admin who did not create it throws NotSessionCreatorError` (admin principal with `devices:maintain`).
  - `keep of another organisation's session returns null`.
  - `keep of a test session returns 'not_manual' and changes nothing`.
  - `beforeStore by the creator keeps with the given reason`; `beforeStore by anyone else on an unkept session throws ManualNotKeptError and keeps nothing`; `beforeStore on a kept or test session is a no-op for anyone`.
  - `backfill marks old Manual control lease-only rows without commands as manual and kept with reason backfill` and `leaves a row named Manual control that has session_commands as a test` (seed rows, then run the migration's backfill SQL, exported as `BACKFILL_SQL` from a test helper reading the migration file).
- [ ] **Step 2: Run** `XENON_TEST_DATABASE_URL=... pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register --exit test/integration/manual-sessions.pg.spec.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Write the schema change and migration.** Backfill in the migration: `UPDATE "Session" s SET origin = 'manual', kept_at = coalesce(s."endTime", now() AT TIME ZONE 'utc'), kept_reason = 'backfill' FROM session_requests r WHERE r.id = s.id AND s.name = 'Manual control' AND r.kind = 'session' AND r.group_id IS NULL AND NOT EXISTS (SELECT 1 FROM session_commands c WHERE c.session_id = s.id)`. Run `pnpm --filter @xenon/core exec prisma generate` and the drift check from AGENTS.md.
- [ ] **Step 4: Implement `manualSessions.ts`** per Interfaces. Lock the session row (`FOR UPDATE`) in `keep` so a concurrent purge (Task 5) and keep serialise.
- [ ] **Step 5: Run the spec** — Expected: PASS. Run `pnpm --filter @xenon/core test` (generated client fresh).
- [ ] **Step 6: Commit** `feat(session): manual session columns, backfill and keep rule`.

### Task 2: Creating a manual session, and silence while unkept

**Files:**
- Modify: `packages/hub/src/routers/v1-session.router.ts:319-347` (create)
- Modify: `packages/hub/src/session/LeasedSessionService.ts` (`CreateSessionOptions`, `createSession`, allocation at `:949`, group allocation at `:1079` unchanged)
- Modify: `packages/hub/src/session/SessionQueue.ts` (`EnqueueRequest.manual?: boolean`, `SessionRequest.manual: boolean`, insert and `COLUMNS`)
- Modify: `packages/hub/src/session/SessionHistory.ts` (`started` options, `ended`, `recoverOrphans`)
- Modify: `packages/cli/openapi/xenon-v1.yaml` (`manual` on the create body; `origin` on the session read)
- Test: `packages/hub/test/integration/session-history.pg.spec.ts`, `packages/hub/test/integration/manual-sessions.pg.spec.ts`

**Interfaces:**
- Consumes: Task 1 columns, `UNKEPT_MANUAL_SQL`.
- Produces: `CreateSessionOptions.manual?: boolean`; `export class ManualNotAllowedError extends Error` (code `manual_not_allowed`) in `LeasedSessionService.ts`; `SessionHistory.started(..., options: { recording?; traceParent?; manual?: boolean; keptReason?: 'recording' | null })`.

- [ ] **Step 1: Write the failing tests:**
  - `an unkept manual session queues no webhook on start, end or orphan recovery` (count `webhook_deliveries` for the session id = 0 after `started`, `ended('failed','lease expired')`, and separately after `recoverOrphans`).
  - `a test session still queues session_started and session_stopped` (guard against over-reach).
  - `a manual session never calls onFailed, from ended or recoverOrphans`.
  - `POST /sessions with manual true from a person's cookie is stored manual on the request and the row` (`session_requests.manual`, `Session.origin = 'manual'`, `kept_at IS NULL`).
  - `manual true with xenon:record true starts kept with reason recording`.
  - `manual true is refused 400 manual_not_allowed from a service account key, an OAuth agent and the bootstrap key`.
  - `the session-group and SDK-lease routes refuse a body with manual true, 400 manual_not_allowed` (never silently ignored).
- [ ] **Step 2: Run** both specs — Expected: FAIL.
- [ ] **Step 3: Implement.** Router reads `body.manual === true`, passes `manual`; maps `ManualNotAllowedError` to 400. `createSession` refuses unless `principal.actor.type === 'user'` and `principal.via` is `cookie` or `key` (widen the `principal` param's `Pick` to include `via`). The group and SDK-lease routers refuse a body with `manual: true` the same way. `started` writes `origin`, and `kept_at/kept_by_*/kept_reason = 'recording'` when `capabilities['xenon:record'] === true`; it skips `enqueueWebhook` when `manual` is true. `ended` and `recoverOrphans` skip webhooks and `onFailed` when `row.origin === 'manual'` (add `f.origin` to the recovery `RETURNING` select).
- [ ] **Step 4: Update OpenAPI**; run `pnpm --filter @xenon/hub exec mocha --no-config -r ts-node/register test/openapi/openapi-routes.spec.ts`.
- [ ] **Step 5: Run the specs** — Expected: PASS.
- [ ] **Step 6: Commit** `feat(session): manual sessions from people only, silent while unkept`.

### Task 3: Keep route, implicit keep and refusals

**Files:**
- Modify: `packages/hub/src/routers/v1-session.router.ts` (new `POST /:sessionId/keep`; `screenshots` `:623`, `recording/start` `:590`, `marks` `:501`, `bookmarks` `:529`)
- Modify: `packages/hub/src/recordings/RecordingMarks.ts` (`addMark`, `addBookmark` take an optional `tx` hook or call `beforeStore` inside their transaction)
- Modify: `packages/hub/src/artifacts/ArtifactService.ts:113` (`requestUpload` guard)
- Modify: `packages/hub/src/server.ts` (construct `ManualSessions`, pass to the session router, `RecordingMarks`, `ArtifactService`)
- Modify: `packages/cli/openapi/xenon-v1.yaml`, `packages/hub/test/integration/isolation-matrix.pg.spec.ts`, `packages/hub/test/auth/route-inventory.spec.ts` if it lists routes
- Test: `packages/hub/test/integration/manual-sessions.pg.spec.ts`, `recording-marks.pg.spec.ts`, `session-screenshot.pg.spec.ts`, `artifacts.pg.spec.ts`

**Interfaces:**
- Consumes: `ManualSessions.keep`, `beforeStore`, `isUnkept`; error classes from Task 1.
- Produces: `POST /xenon/api/v1/sessions/:sessionId/keep` → 200 `{ kept: true, keptReason, keptAt }`, 403 `not_session_creator`, 404, 409 `{ error: 'not_manual' }` for a test session. Permission: `sessions:create`.

- [ ] **Step 1: Write the failing tests:**
  - `POST keep by the creator keeps; by an org admin is 403 not_session_creator; from another organisation is 404` (isolation-matrix row too).
  - `a mark or bookmark by the creator keeps with its reason in the same transaction; a failed insert keeps nothing`.
  - `a screenshot or recording start by the creator keeps before the Node is asked` (FakeNode refuses the capture; session still kept, reason `screenshot`).
  - `an admin's screenshot, recording start, mark or bookmark on someone's unkept session is 409 manual_not_kept, sends nothing to the Node and keeps nothing`; `after the tester keeps, the admin's screenshot follows the existing rules`.
  - `an upload request for an unkept manual session is refused` (code `manual_not_kept`), including one arriving after the session ended.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** the route (map errors to the codes above, audit happens in `keep`), call `beforeStore` first in each storing route (before `mayAct`-gated work reaches the Node), and the `requestUpload` refusal through `refuse('manual_not_kept', 'the tester has not kept this session')` when `req.session_id` is set and `isUnkept`.
- [ ] **Step 4: OpenAPI, matrix, inventory**; run the OpenAPI spec and `test/auth/route-inventory.spec.ts`.
- [ ] **Step 5: Run the specs** — Expected: PASS.
- [ ] **Step 6: Commit** `feat(session): keep a manual session, only its tester`.

### Task 4: Readers — history, recent list, lab and live events

**Files:**
- Modify: `packages/hub/src/session/RunHistory.ts` (`RunFilter.origin`, `runFilterFromQuery`, `Where.filter`, `SessionSummary.origin`, summary/builds/export)
- Modify: `packages/hub/src/routers/v1-session.router.ts` (new `GET /recent-manual`, mounted before `/:sessionId`)
- Modify: `packages/hub/src/lab/LabService.ts:427-433` and the running count
- Modify: `packages/hub/src/events/LiveEvents.ts:323-337,398-430,535-552`
- Modify: `packages/cli/openapi/xenon-v1.yaml`, isolation matrix, route inventory
- Test: `run-history.pg.spec.ts`, `run-history.spec.ts`, `lab.pg.spec.ts`, `live-events.pg.spec.ts`, `manual-sessions.pg.spec.ts`

**Interfaces:**
- Consumes: `UNKEPT_MANUAL_SQL`.
- Produces: `RunFilter.origin?: 'test' | 'manual' | 'all'` (query `origin`, default `test`; any other value → `RunFilterError`); `SessionSummary.origin: 'test' | 'manual'`; `GET /xenon/api/v1/sessions/recent-manual` → `{ sessions: (SessionSummary & { purgeAt: string | null })[] }`, the caller's own unkept sessions only, `purgeAt = endTime + grace` (null while running). `ManualSessions` gains `graceMs: number` (from Task 5's config; pass `24 * 3_600_000` until then).

- [ ] **Step 1: Write the failing tests:**
  - `list, summary, export and builds leave out unkept manual rows for everyone, the creator included`.
  - `origin=test (default) leaves out kept manual rows; origin=manual lists only them; origin=all lists both; neither ever counts a manual row as passed, failed or running`.
  - `origin=bogus is 400` (unit, `run-history.spec.ts`).
  - `recent-manual lists only the caller's unkept rows with purgeAt; another engineer's and admins' calls do not see them`.
  - `lab session status counts and running count leave out manual rows; device utilisation still counts the held device`.
  - `an unkept session's events reach only its creator's live stream; after keep they reach everyone allowed`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.** `Where.filter` adds `NOT UNKEPT_MANUAL_SQL('s')` always, then `s.origin = 'test'` / `'manual'` per `origin`; status counts add `s.origin = 'test'` unless origin is `manual`/`all`. `LiveEvents` selects `s.origin, s.kept_at` and tags events `private: true` when unkept; `deliver` skips a private event unless `theirs`.
- [ ] **Step 4: OpenAPI, matrix, inventory**; run those specs.
- [ ] **Step 5: Run the specs** — Expected: PASS.
- [ ] **Step 6: Commit** `feat(session): hide unkept manual sessions from history, lab and live activity`.

### Task 5: `ManualSessionSweeper` and its config

**Files:**
- Create: `packages/hub/src/retention/ManualSessionSweeper.ts`
- Modify: `packages/hub/src/config.ts` (`manualSessionGraceHours`, from `XENON_MANUAL_SESSION_GRACE_HOURS`)
- Modify: `packages/hub/src/server.ts` (start on every Hub with a database, independent of artifact storage; `closers.push(stop)`; pass `graceMs` to `ManualSessions`)
- Test: `packages/hub/test/integration/manual-session-sweeper.pg.spec.ts`, `packages/hub/test/config.spec.ts`

**Interfaces:**
- Consumes: `UNKEPT_MANUAL_SQL`, `HOLD_LOCK` from `ArtifactRetentionSweeper.ts`, `AuditSink`, `SYSTEM_ACTOR`.
- Produces: `export class ManualSessionSweeper { constructor(o: { db; audit?: AuditSink; graceMs: number; now?: () => Date }); start(): void; stop(): Promise<void>; sweep(): Promise<{ purged: number }> }`; interval 10 min, first run after 1 min, batches of 100, at most 50 batches a run (the artifact sweeper's numbers).

- [ ] **Step 1: Write the failing tests:**
  - `purges an unkept manual session grace after it ended, with its commands, crashes, metric batches, performance, marks, bookmarks and heals`.
  - `sets expires_at to now on its artifacts and leaves deleting them to the artifact sweeper`.
  - `keeps a session still inside the grace, a running one, a kept one, a test one, and every unkept one of an organisation on legal hold`.
  - `leaves its session_requests, device_leases, device_events and audit rows untouched`.
  - `a keep that commits while the sweep waits on the row wins` (hold `FOR UPDATE` in a second connection, keep, release; row survives).
  - `two sweepers on one database purge each row once`.
  - `writes one session.manual_purge audit per organisation per run with counts only`.
  - Config: `XENON_MANUAL_SESSION_GRACE_HOURS defaults to 24, accepts 0 and 168, refuses -1, 169 and text`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** per Interfaces: per batch, take `HOLD_LOCK` shared, `SELECT ... FROM "Session" s WHERE UNKEPT_MANUAL_SQL('s') AND s.status <> 'running' AND s."endTime" < now() - grace AND NOT EXISTS (legal hold) ORDER BY s."endTime" LIMIT 100 FOR UPDATE OF s SKIP LOCKED`, delete the child tables by `session_id = ANY($1)`, `UPDATE artifacts SET expires_at = now() WHERE session_id = ANY($1)`, `DELETE FROM "Session" WHERE id = ANY($1) AND UNKEPT_MANUAL_SQL`.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(retention): purge unkept manual sessions after a grace period`.

### Task 6: Dashboard

**Files:**
- Modify: `packages/hub/web/src/api.ts` (`takeControl` sends `manual: true`; `keepSession(sessionId)`; `recentManualSessions()`; `SessionSummary.origin`)
- Modify: `packages/hub/web/src/screens/RemoteControl.tsx` (keep line and button near the controls, `:1200-1320`; notices on Screenshot, Record, Mark, Bookmark)
- Modify: `packages/hub/web/src/screens/History.tsx` (Origin filter; "Recent manual sessions"; result "Ended" for manual rows)
- Test: existing web unit tests alongside the screens, if any; otherwise the preview check below.

**Interfaces:**
- Consumes: Task 3 keep route, Task 4 `origin` filter and `recent-manual`.

- [ ] **Step 1: Write failing unit tests** for any pure helpers you add (e.g. `keepLine(session, now)` → `"Not kept: deleted 24 hours after you finish"` / `"Kept: recording started"`; `resultLabel(row)` → `"Ended"` for `origin === 'manual'`).
- [ ] **Step 2: Implement.** Copy, exact: unkept line `Not kept. Deleted {grace} after you finish.`; button `Keep`; kept line `Kept` plus the reason in words (`by you`, `recording started`, `screenshot taken`, `mark added`, `bookmark added`); storing controls' tooltip suffix `Keeps this session.`; another person's refusal shows the Hub's message. Origin filter options `Tests`, `Manual`, `All` (default `Tests`). Recent list title `Recent manual sessions`, each row with `Keep` and `Deleted in {time left}`.
- [ ] **Step 3: Verify in the preview** (`pnpm --filter @xenon/hub dev:web` via `preview_start`): take control, see the unkept line, press Keep, see Kept; reload Sessions and see the row under Manual and in no totals; check 375 px for sideways scroll (AGENTS.md gotcha).
- [ ] **Step 4: Run** `pnpm lint` and the web tests — Expected: PASS.
- [ ] **Step 5: Commit** `feat(dashboard): keep a manual session, and a Manual filter on Sessions`.

### Task 7: ADR, specs and notes

**Files:**
- Create: `docs/adr/0059-manual-session-retention.md`
- Modify: `docs/adr/0014-*.md`, `docs/adr/0028-*.md` (amendment notes), `docs/spec/feature-catalogue.md` (CTRL-009, CTRL-012, new CTRL row), `docs/spec/data-model.md`, `docs/spec/api-contracts.md`, `CHANGELOG.md` (webhook behaviour change first), `AGENTS.md` (Sessions paragraph; `XENON_MANUAL_SESSION_GRACE_HOURS` in the environment list)

- [ ] **Step 1: Write ADR-0059** from the spec's Intent, Approaches, Design and Later sections (status Accepted, 2026-12-05, deciders: the user).
- [ ] **Step 2: Amend** ADR-0014 (the access record for manual control is the audit log and lease, not session history) and ADR-0028 (manual sessions send no session webhooks; no event or field renamed).
- [ ] **Step 3: Update** catalogue, data model, API contracts, CHANGELOG, AGENTS.md.
- [ ] **Step 4: Run** `pnpm lint` (Prettier on Markdown) — Expected: PASS.
- [ ] **Step 5: Commit** `docs: ADR-0059 manual session retention`.

### Final check

- [ ] `pnpm lint`, `pnpm test`, the Postgres suites (AGENTS.md command, with MinIO for the artifact suite), `cargo test` untouched but run by the pre-push hook.
- [ ] `/code-review` before the PR (standing preference), then push and open a PR.
