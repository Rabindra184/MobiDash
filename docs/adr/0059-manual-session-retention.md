# ADR-0059: Manual control sessions become history only when the tester keeps them

Status: accepted, 2026-12-05; deciders: the user. Catalogue: CTRL-017 (new), CTRL-009, CTRL-012.
Related: ADR-0014 and ADR-0028 (both amended), ADR-0051 (retention, legal hold). Design:
`docs/superpowers/specs/2026-12-05-manual-session-retention-design.md`.

## Context

A person who takes control of a phone on the dashboard is usually exploring: checking a build,
reproducing something, looking at a screen. That left the same record as an automated run, kept
forever: a `Session` row, `session_started` and `session_stopped` webhooks to every integration, a
line in Sessions and a failure in the lab's totals (a closed tab lets the lease lapse, so most end
`failed`, `lease expired`). Clutter for the organisation, noise for integrations, wrong numbers,
and for people in the EU monitoring of an employee's activity nobody asked for.

The farm must still answer "who held this phone, when and from where" for every manual session: a
shared lab needs it when a device is broken or wiped, and auditors ask for it. That answer lives
in the audit log and the lease, not in session history.

## Decision

**An operational record always; session history only when the tester keeps it.** A manual
session is hidden and silent from the start, and purged a grace period after it ends unless its
tester keeps it.

### Which sessions are manual

- `POST /xenon/api/v1/sessions` takes `manual: true`. Only a single-device lease-only request from
  a person may: a `user` actor signed in by cookie or by a key they own (`mayStartManual`). Refused
  400 `manual_not_allowed` before anything is queued: service accounts, OAuth agents (whose tokens never reach this route: 401 outside `/xenon/mcp`), the
  bootstrap key, a principal without `via`, `/wd/hub` (no way to ask), a session naming
  `xenon:lease`, and a body with `manual: true` on `POST /session-groups` or the SDK lease create
  route (both prefixes). A refusal on `POST /sessions` leaves a failed `session.create` record.
- The dashboard's take control sends it only for such a person (`manualSessionModel.ts`
  `mayStartManual`). The bootstrap key, open dev mode and service-account keys take control as
  before, as test sessions. The Apps page's install dialog uses the same rule, so a person's
  install sessions are manual too.
- `manual` with `xenon:record: true` starts kept (`kept_reason` `recording`): asking for a
  recording is asking to keep evidence. No `session.keep` record (`session.create` is audited).
- Stored as `session_requests.manual` and `Session.origin` (`test` or `manual`). `Session` gains
  `kept_at`, `kept_by_type`, `kept_by_id` and `kept_reason` (`keep`, `recording`, `screenshot`,
  `mark`, `bookmark`, `backfill`). Unkept means `origin = 'manual' AND kept_at IS NULL`, one SQL
  fragment (`UNKEPT_MANUAL_SQL`, `session/manualSessions.ts`) spliced in by every reader. Partial
  index `session_unkept_manual_idx (organization_id, "endTime")` on unkept rows, for the sweep.
- Migration backfill: rows named `Manual control` whose request is a kind `session` with no group
  and that have no `session_commands` (a `/wd/hub` run always has some) become manual, kept at
  their end, `kept_reason` `backfill`. They leave the default lists and totals and are never
  purged.

### What a manual session does not do

- **Webhooks.** A manual session, kept or not, queues no `session_started`, `session_failed` or
  `session_stopped` (`SessionHistory.started`, `ended`, `recoverOrphans`, decided in the row's own
  transaction). Keeping sends nothing retroactively.
- **Failure analysis.** `onFailed` (categories, AI diagnosis) never runs for one: a lapsed lease
  or a Hub restart ending it is not a test failure.
- **History** (`RunHistory`). Unkept rows are in no list, summary, export, build, copied-failed
  list, failure-category count, `runningNow` or performance trend, for anyone, the creator
  included. `origin` (`test` default, `manual`, `all`; anything else 400) on `GET /sessions`,
  `/summary`, `/export` and `/sessions/performance-trends` brings in kept manual rows. A manual row
  is never passed, failed or running: it counts in `total` under `other`, the `status=` filters
  treat it so, and the CSV's `result` says `other`. Its stored `status` is unchanged (usually
  `failed`, `lease expired`) and is what the API's `status` field answers; the dashboard shows
  "Ended" or "Running". Builds and the build page are test runs only, whatever the `origin`. Each
  listed session carries `origin`; the CSV appends an `origin` column.
- **Lab.** Session status counts, the Prometheus running count and last-24h statuses, and the
  per-device session, passed and failed counts in utilisation are test runs only. Utilisation's
  time shares come from `device_events` and are unchanged: a held device still shows in use.
- **Live events.** An unkept session's `session.started` / `session.ended` reach only its
  creator's streams. Both events carry `origin`. Once kept, what follows reaches everyone allowed;
  a start said privately is not said again.
- **Telemetry.** A manual session's end writes no `xenon.session` span and is not counted in
  `xenon.sessions.ended` (ADR-0040): it never passed or failed. Its `xenon.session.create` span
  and `xenon.sessions.started` count stay, since they record how the request settled. The MCP
  `xenon_session_report` gives it `origin: manual` and a `status` of only `running` or `ended`.
- **Not hidden from single-session reads.** `GET /sessions/:id`, the routes under it, bug reports
  and proof bundles answer under their existing rules, so an admin investigating a held device is
  not blocked. Downloading is not keeping. `GET /sessions/:id` answers from `session_requests`,
  so it still answers after the purge; only the reads of the history row and of what is filed
  under it depend on the `Session` row.

### Keeping

- `POST /xenon/api/v1/sessions/:sessionId/keep` (`sessions:create`): the session's creator only,
  while it runs or after it ends, until it is purged. 200 `{ kept, keptReason, keptAt }` with the
  stored reason and time (repeats answer the same); 403 `not_session_creator` for anyone else, an
  org admin holding `devices:maintain` included (admins may watch, control and end it, never keep
  it); 404 unknown, another organisation's or hidden by team visibility; 409 `not_manual` for the
  creator's test session. Audited `session.keep` when it sets the row. There is no time check:
  past the grace it still works until the sweep claims the row; a keep arriving after that
  answers 404.
- `GET /xenon/api/v1/sessions/recent-manual`: the caller's own unkept sessions, running or ended
  within the grace, newest first, at most 100, each with `purgeAt` (null while running), and
  `graceHours`. Nobody else's, whatever their role. `Cache-Control: no-store`.
- **Storing keeps.** A screenshot, a recording start, a mark or a bookmark keeps the session
  (`ManualSessions.beforeStore`), called inside `ScreenshotService`, `RecordingControl` (start
  only) and `RecordingMarks`, so the MCP recording tools and `xenon: startRecording` are covered.
  The existing permission and ownership checks run first, so an unauthorised caller gets the 403
  or 404 it got before and learns nothing. Then the creator keeps it with that reason; anyone else
  is refused 409 `manual_not_kept` ("the tester has not kept this session"), nothing is stored or
  kept, and a refused screenshot or recording start is audited as a failed one. Marks and
  bookmarks keep in their insert's transaction (a refused insert keeps nothing). Screenshots and
  recordings keep before the command goes to the Node, outside any transaction, since the Node
  stores them: a capture the Node then fails leaves the session kept. A request the Hub refuses
  itself (Node offline, not supported, a recording limit) keeps nothing.
- **Upload guard.** The Hub refuses `artifact.upload_request` for an unkept manual session, and
  for a purged one (its request says manual, its row is gone; the lease outlives it), with
  `manual_not_kept`. The Rust Node drops a refused screenshot, device log or capture, but its
  recording spool does not list `manual_not_kept` among the permanent refusals
  (`PERMANENT_REFUSALS`, `recording.rs`), so a refused recording part stays spooled and is offered
  again at the next reconnect or finished recording until the spool drops it after a day; every
  try is refused the same. Nothing is stored under an unkept session.

### Purging

`ManualSessionSweeper` (`retention/`), on every Hub: first run a minute after start, then every
10 minutes, batches of 100, at most 50 batches a run. Each batch is one transaction under the
shared legal-hold lock (`HOLD_LOCK`, as the artifact sweep takes it):

1. Claim unkept rows not `running` whose `"endTime"` is older than the database's now minus the
   grace, of organisations not on legal hold, `FOR UPDATE SKIP LOCKED`.
2. Delete those `Session` rows, re-checking unkept on the locked row; a keep that committed first
   wins.
3. For the rows deleted, by `(organization_id, session_id)`: delete `session_commands`,
   `session_crashes`, `session_metric_batches`, `session_performance`, `recording_marks`,
   `recording_bookmarks` and `healing_events`, and set their artifacts' `expires_at` to now, so the
   artifact sweep deletes the object, then the row.

`session_requests`, `device_leases`, `device_events` and audit records are never touched. One
`session.manual_purge` record per organisation per run, `system` actor, counts only. An
organisation changing its artifact retention does not restamp a purged session's artifacts. A
mark or bookmark racing the purge answers 404 and stores nothing.

Grace: `XENON_MANUAL_SESSION_GRACE_HOURS`, whole hours 0 to 168, default 24; any other value
refuses to start. Every Hub should use the same value.

### The access record

For every manual session, kept or purged, under audit retention: `session.create` (the actor, the
address, and the device's udid when it was granted at once; `udid: null` when the request was
queued, and then the lease and `device_events` identify the device), `session.end` (the person ending it, or the `system` actor with
`lease expired` when the lease lapses, the usual end of a closed tab), `control.take` /
`control.release` per viewer once input is accepted (ADR-0014), `session.keep`; the
`device_leases` row, the device's `device_events` and the `session_requests` row (creator,
capabilities, `manual`).

### Dashboard

Remote control, while a person holds a manual session: "Not kept. Deleted 24 hours after you
finish." (the configured grace, from `recent-manual`) and Keep; then "Kept by you", or "Kept:
screenshot taken" after a screenshot. Screenshot's tooltip says "Keeps this session." while
unkept. Record, marks and bookmarks are not on Remote control; their pages open only listed (kept)
sessions. Sessions: an Origin filter (Tests by default, Manual, All) and, for the signed-in person
only, "Recent manual sessions" with Keep and the time left. Manual rows say "Manual" and "Ended" or
"Running", never passed or failed; the session page shows no failure analysis for one; Overview's
live activity says "Session … ended".

## Alternatives rejected

- **Delete at the moment it ends.** A session ends by release, lapse, orphan recovery and crash; a
  crash still leaves rows, so a sweeper is needed anyway, without the tester's safety net.
- **Mark and hide, delete nothing.** The data stays forever, which is what this change exists to
  stop.
- **No `Session` row until kept.** Recording, screenshots, marks, bug reports and team visibility
  look the session up by that row while it runs.
- **Admins may keep someone's session.** Keeping is the tester's choice; an admin keeping it would
  be the monitoring this avoids. An organisation-wide policy is "Later".
- **Machines may start manual sessions.** Service accounts, agents and the bootstrap key run tests;
  a manual flag from them would be a way to hide test runs.

## Known limits

- A keep that arrives after the sweep claimed the row waits on the lock, finds the row gone and
  answers 404.
- Kept state on the dashboard is per tab: a keep from Sessions or another tab is not shown on an
  open Remote control until control is taken again; nothing adopts a held session after a reload.
- Bootstrap-key, service-account and open-dev-mode sign-ins take control as test sessions, as
  before: they send webhooks and stay in history.
- Sessions opened by the Apps page's install dialog are manual too: a person's install session
  leaves history after the grace unless kept. `app.install` and the access record stay.
- The sweep's cutoff compares the database's clock with `"endTime"`, which `SessionHistory.ended`
  stamps with the Hub's clock (orphan recovery uses the database's); skew moves the purge by that
  much. `recent-manual` makes the same comparison.
- A session kept while running sends no `session.started` live event to others; they see its end.
- `medianDurationMs` with `origin=all` includes manual sessions.
- A `session.keep` record can stand for a mark or bookmark whose transaction then rolled back.
- A Hub stopping between a batch's commit and the run's audit loses that run's
  `session.manual_purge` record (the purge itself committed).
- The keep route's 403 carries no `message`.
- Not covered: the live inspector's own `/wd/hub` session; retention of kept sessions, of any
  other `Session` row and of `session_requests` (all kept forever, a separate gap).

## Later

- An organisation setting "keep every manual session", applied at create as `kept_reason`
  `policy`, with its own retention; the `kept_*` columns and the one unkept fragment are where it
  plugs in.
- Optional webhooks for kept manual sessions (`manual_session_kept`), if an integration asks.

## Verification

Real-Postgres suites: `manual-sessions`, `manual-session-sweeper` (grace, legal hold, running,
kept, a keep racing the sweep, two sweepers, untouched access record, one audit per organisation,
restamp), `session-history` (no webhooks, no `onFailed`, refusals), `run-history`, `lab`,
`live-events`, `recording-marks`, `session-screenshot`, `on-demand-recording`, `retention`,
`artifacts` and the isolation matrix. The dashboard was checked in a browser (Remote control's
line and Keep, the tooltip, the recent list, Keep, Origin Manual, 375 px without sideways scroll)
during the build, signed in as a person. No device I/O changed, so no real-device run.

## Consequences

- Integrations hear only test runs; history and the lab's numbers show only test runs by default.
- A take-control session that nobody keeps is gone a day after it ends; who held the device stays
  in the audit log and the lease.
- Every new reader of `"Session"` that lists or counts must splice `UNKEPT_MANUAL_SQL` and treat
  `origin = 'manual'` as no verdict; every new route that stores under a session must call
  `beforeStore` after its own checks.
