# Manual control sessions: kept only when the tester keeps them

Status: draft for approval, 2026-12-05. Needs an ADR (proposed: ADR-0059) in the same change.

## Intent

A person who takes control of a phone on the dashboard is usually exploring: checking a build,
reproducing something, looking at a screen. Today that leaves the same record as an automated
test run, kept forever: a `Session` row with its capabilities, `session_started` and
`session_stopped` webhooks to every integration, a line in Sessions and in the lab's pass totals.
That is clutter for the organisation, noise for integrations, misleading in the numbers, and,
for people in the EU, monitoring of an employee's activity that nobody asked for.

The farm still has to answer "who held this phone, and when" for every manual session, kept or
not: a shared lab needs it when a device is broken, wiped or locked, and auditors ask for it.
That answer already lives in the audit log and the lease, not in session history.

So: **an operational record always; session history only when the tester keeps it.**

## Goals

- An unkept manual session sends no webhooks, never appears in Sessions, Builds, the summary,
  the lab's session counts or other people's live activity, and is deleted, with everything
  filed under it, a grace period after it ends.
- The tester can keep a session at any point while it runs, and for the grace period after it
  ends. Doing anything that stores evidence keeps it automatically.
- A kept manual session is a normal history entry, marked manual, readable under the existing
  rules, and still out of the pass/fail totals unless asked for.
- Who held which device, when and from where stays recorded for every manual session, under audit
  retention, whether kept or not.

## Non-goals

- An organisation setting that forces every manual session to be kept. It comes later; this
  design leaves room for it (see "Later").
- A tester's note or outcome on a kept session.
- Retention for kept sessions or for any other `Session` row: there is none today (rows are kept
  forever). That is a separate gap for all sessions, not this change.
- Retention of `session_requests` rows, which are also kept forever for every session.
- The live inspector's own `/wd/hub` session (named `Inspector`). Same question, different path.
- Recording individual taps, keystrokes or clipboard text. Never (ADR-0014, ADR-0029).

## Anti-goals (a failure even if it works)

- **A way to hide test runs.** Only a session that could not have run an automated test may be
  manual: a single-device lease-only session, never `/wd/hub`, a session group or an SDK lease.
- **Losing the access record.** Purging a manual session must never touch audit records,
  `device_events`, `device_leases` or the `session_requests` row.
- **Deleting under a legal hold.** An organisation on legal hold keeps its unkept manual
  sessions until the hold is lifted.
- **Deleting what someone kept.** Keep is checked under the row lock in the same statement that
  deletes.
- **Deleting history that exists today.** Rows written before this change are never purged.

## What exists today

- The dashboard's take control (`takeControl` in `packages/hub/web/src/api.ts`) calls
  `POST /xenon/api/v1/sessions` with `{ 'appium:udid', 'xenon:name': 'Manual control' }`, a
  120 s TTL renewed while the page holds it. The name is the only thing that marks it manual.
- `SessionHistory.started` writes the `Session` row and queues `session_started` in one
  transaction; `ended` and `recoverOrphans` queue `session_failed` / `session_stopped`.
- `RunHistory` (Sessions, Builds, summary, export), `LabService` (session status counts,
  `running` count), `LiveEvents` (session events) read `"Session"` directly.
- Tables filed by session id: `session_commands`, `session_crashes`, `session_metric_batches`,
  `session_performance`, `recording_marks`, `recording_bookmarks`, `healing_events`, `artifacts`
  (nullable `session_id`). None has a foreign key to `Session`.
- Routes on a session that store something: `POST .../screenshots`, `.../recording/start`,
  `.../marks`, `.../bookmarks`. A lease-only request may also ask for a recording at create
  (`xenon:record`, `LeasedSessionService.recordingFor`). Bug reports and proof bundles build a ZIP
  and stream it; they store nothing.
- Screenshots and recordings are stored by the Node: the Hub sends a command, the Node asks for an
  upload (`artifact.upload_request`) and PUTs to object storage. No Hub transaction covers them.
- Renew, end and control go through `mayActOnSession` (`auth/sessionOwnership.ts`): the creator,
  or an org or platform admin holding `devices:maintain`. Marks and bookmarks check no owner.
- The dashboard never ends a manual session cleanly when a tab closes: renewals stop, the lease
  lapses and `closeLapsed` ends it `failed`, `lease expired`.
- `StreamRelay` audits `control.take` / `control.release` per viewer with the session id; the
  lease and its `device_events` record the device's state changes.
- `ArtifactRetentionSweeper` (ADR-0051) is the pattern for a multi-Hub sweeper: every Hub,
  `FOR UPDATE SKIP LOCKED`, batches, one audit record per organisation per run, legal hold
  respected through `HOLD_LOCK`.

## Approaches considered

1. **Hide it, then sweep it (chosen).** Mark the session manual and unkept from the start; hide it
   everywhere and send nothing; a sweeper deletes unkept ones a grace period after they end.
   Keeping it, or storing evidence, flips it to kept. Trade-off: data lives for the grace period,
   which is also what lets a tester who forgot recover it.
2. **Delete at the moment it ends.** Cleanest for privacy, but a session ends on release, on
   expiry, through orphan recovery and through crashes; a crash still leaves rows, so the sweeper
   is needed anyway. Option 1 without the safety net, with more risk.
3. **Mark and hide, delete nothing.** Smallest change, but the data stays forever: the thing the
   change exists to stop.

Ruled out: writing no `Session` row until kept. Recording, screenshots, marks, metrics, bug
reports and team visibility all look the session up by that row while it runs.

The user chose option 1 on 2026-12-05, with keeping as the tester's choice for now and an
organisation setting later.

## Design

### Marking a session manual

- `POST /xenon/api/v1/sessions` takes an optional body field `manual: true`. The dashboard's take
  control sends it.
- Refused 400 `manual_not_allowed` on a session group, an SDK lease, or anything else that is not
  a single-device lease-only request. `/wd/hub` has no way to ask for it.
- Only a person may ask for it: a user actor, by cookie or by a key the user owns. Service
  accounts, OAuth agents and the bootstrap key are refused 400 `manual_not_allowed` (a tester's
  choice is a person's; machines run tests, and their sessions stay test sessions). *My call.*
- `manual: true` with `xenon:record: true` is kept at create, `kept_reason = 'recording'`: asking
  for a recording is asking to keep evidence. *My call.*
- Stored on the request (`session_requests.manual`) and on the history row.

### Schema (`Session`)

- `origin` text, not null, default `'test'`; `'manual'` for a manual session.
- `kept_at` timestamp, null while unkept. Ignored for `origin = 'test'`.
- `kept_by_type`, `kept_by_id`: the actor who kept it (or whose action kept it).
- `kept_reason` text: `keep`, `recording`, `screenshot`, `mark`, `bookmark`, `backfill`.
- Index on `(organization_id, origin, "endTime")` where `origin = 'manual' AND kept_at IS NULL`,
  for the sweeper.
- Migration backfill: rows named `Manual control` whose request is kind `session` with no
  `group_id` and that have no `session_commands` rows (nothing records which sessions came through
  `/wd/hub`; a WebDriver run always has commands) become `origin = 'manual'`, `kept_at = "endTime"` (or
  now), `kept_reason = 'backfill'`. They leave the totals but are never purged.

A row is **unkept** when `origin = 'manual' AND kept_at IS NULL`. Every reader below uses one SQL
fragment for this (`UNKEPT_MANUAL_SQL` in a new `session/manualSessions.ts`), the way
`STATUS_BUCKETS` is shared.

### While unkept

- **Webhooks:** `SessionHistory.started`, `ended` and `recoverOrphans` queue nothing for an
  unkept row. The decision is made in the same transaction as the row write.
- **Sessions, Builds, summary, export** (`RunHistory`): unkept rows are invisible to everyone
  except the session's creator, who sees them only through the "Recent manual sessions" list
  (below). Kept manual rows are listed, carry `origin: 'manual'`, and are left out of
  pass/fail/running counts and builds unless the request filters `origin=manual` or `origin=all`.
- **Lab** (`LabService`): manual rows, kept or not, are left out of the session status counts and
  the `running` count. Utilisation is unchanged (it comes from `device_events` and leases), so a
  held device still shows as in use.
- **Live events:** unkept rows emit session events only to their creator's streams.
- **Failure analysis, AI diagnosis:** never run for a manual session: a lapsed lease or a Hub
  restart ending one is not a test failure. `onFailed` is skipped for `origin = 'manual'`.
- **Result:** the status is stored as written today (usually `failed`, `lease expired`, since a
  closed tab lets the lease lapse), but every reader shows a manual row's result as "Ended", with
  the reason, never as passed or failed. *My call.*
- **Single-session reads** (`GET .../:sessionId` and the routes under it): unchanged rules; an
  unkept session is readable by its creator and by those who could read it today, so admins
  investigating a live device are not blocked. Being unlisted is not being secret.

### Keeping

- **Only the tester keeps** (decided 2026-12-05). The session's creator, and no one else, can
  keep it, explicitly or implicitly. This is stricter than `mayActOnSession`: org and platform
  admins may still watch, control and end someone else's manual session, and read the audit
  trail, but not keep it.
- `POST /xenon/api/v1/sessions/:sessionId/keep`: the creator only, while it runs or until it is
  purged. Anyone else in the organisation gets 403 `not_session_creator`; another organisation's
  session is 404. Idempotent: a kept session answers 200 unchanged. Audited `session.keep`.
- On an unkept manual session, anyone but its creator calling a route that would store something
  (`screenshots`, `recording/start`, `marks`, `bookmarks`) is refused 409 `manual_not_kept` with a
  message saying the tester has not kept it. Nothing is stored and nothing is kept. Once kept,
  those routes follow their existing rules.
- Implicit keep: the routes that store something (`screenshots`, `recording/start`, `marks`,
  `bookmarks`) set `kept_at` with their reason before they do anything. Marks and bookmarks do it
  in the same transaction as their insert. Screenshots and recordings do it before the command is
  sent to the Node, because the Node stores them outside any Hub transaction: a capture that then
  fails still leaves the session kept, which costs nothing. *My call.*
- Guard: the artifact service refuses an `artifact.upload_request` for an unkept manual session,
  so the rule holds even for a path that forgets to keep. The rule: **nothing is stored under an
  unkept session.**
- Bug reports and proof bundles do not keep: they store nothing, and downloading is not keeping.
  They are offered on an unkept session while it exists, like any read. *My call.*
- Keeping does not send webhooks retroactively. A kept manual session sends none at all; manual
  sessions are not test runs to integrations. (An organisation setting can change that later.)

### Purging

- `ManualSessionSweeper`, beside `ArtifactRetentionSweeper`: every Hub, every 10 min after a first
  run at 1 min, batches of 100 with `FOR UPDATE SKIP LOCKED`.
- Takes rows with `origin = 'manual' AND kept_at IS NULL AND status <> 'running' AND "endTime" <
  now() - grace`, skipping organisations on legal hold (shared `HOLD_LOCK`, as the artifact sweep
  does).
- For each batch, in one transaction: delete from `session_commands`, `session_crashes`,
  `session_metric_batches`, `session_performance`, `recording_marks`, `recording_bookmarks`,
  `healing_events`; set `expires_at = now()` on its artifacts so
  the artifact sweeper deletes object then row; delete the `Session` row. The `WHERE kept_at IS
  NULL` is re-checked on the locked row, so a keep that commits first wins.
- Leaves `session_requests`, `device_leases`, `device_events` and audit records alone.
- One `session.manual_purge` audit record per organisation per run, counts only.
- Grace: `XENON_MANUAL_SESSION_GRACE_HOURS`, default 24, 0 to 168. Every Hub should use the same
  value.

### Dashboard

- **Remote control:** a line under the controls says the session is not kept and when it will be
  deleted; a Keep button; once kept, the line says why ("Kept: recording started"). Any control
  that will keep it (Screenshot, Record, Mark, Bookmark) says so before it runs, in
  its tooltip or label, never as a surprise.
- **Sessions:** an `Origin` filter (Tests, Manual, All; default Tests). Above the table, for the
  signed-in person only, "Recent manual sessions": their unkept sessions within the grace period,
  each with Keep and the time left.
- Follows `docs/spec/design-system.md` (ink and grey chrome, no pills; "Manual" as a plain word).

### Contracts and documents to change

- ADR-0059 (new): manual sessions, keep, purge. Amend ADR-0014 (the access record is the audit
  log, not session history) and ADR-0028 (manual sessions send no session webhooks: a behaviour
  change, no event or field renamed).
- `packages/cli/openapi/xenon-v1.yaml`: `manual` on create, `origin` on session reads and list
  filters, the new `keep` route.
- `test/integration/isolation-matrix.pg.spec.ts` and the route inventory: the `keep` route.
- `docs/spec/feature-catalogue.md` (CTRL-009, CTRL-012, a new row), `data-model.md`,
  `api-contracts.md`, `CHANGELOG.md` (webhook behaviour first), AGENTS.md's session paragraph and
  environment list.

## Testing

Real Postgres (`*.pg.spec.ts`), since this touches sessions, webhooks and a sweeper:

- an unkept manual session queues no webhook on start, end or orphan recovery; a test session
  still does;
- `manual: true` on a group, SDK lease or anything but a single-device lease-only request is 400;
- unkept rows are missing from list, summary, export, builds, lab counts and others' live events,
  present in the creator's recent list;
- marks and bookmarks keep in their own transaction (rolled-back insert, not kept); screenshots
  and recordings keep before the command; an upload request under an unkept session is refused;
- `manual: true` from a service account, agent or bootstrap key is refused; with `xenon:record`
  it starts kept;
- the sweeper purges after the grace and not before, never a running session, never under a legal
  hold, never a kept one (a keep racing the sweep wins), removes every listed table's rows, expires
  artifacts, leaves request, lease, device events and audit untouched, writes one audit per org;
- two sweepers on one database purge each row once;
- the backfill marks old manual rows kept and the sweeper ignores them;
- `keep` by anyone but the creator is refused, an org admin with `devices:maintain` included
  (403; another organisation's session 404);
- an admin's or another engineer's screenshot, recording, mark or bookmark on an unkept manual
  session is refused 409 `manual_not_kept`, stores nothing and keeps nothing; after the tester
  keeps it, the same call follows its existing rules.

## Later

- Organisation setting (`org_security_settings` or its own row, `security:manage`): "keep every
  manual session", applied at create as `kept_reason = 'policy'`, with a retention period. The
  `kept_*` columns and the single unkept fragment are where it plugs in.
- Optional webhooks for kept manual sessions (`manual_session_kept`), if an integration asks.
- Retention for all `Session` and `session_requests` rows.

## Left to the builder

- Exact names of the module, sweeper and audit actions, within the ones proposed here.
- Whether the "will keep this session" notice is a tooltip, a label suffix or a one-time confirm.
- Batch sizes and the run cap, by the artifact sweeper's numbers.
