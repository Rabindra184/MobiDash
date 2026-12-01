# ADR-0051: Data retention and the artifact lifecycle (XEN-067, SEC-007, ART-006, ART-007)

Status: accepted, 2026-12-01

## Context

Artifacts (ADR-0012) are rows in `artifacts` with bytes in one bucket. Nothing ever deletes them:
`artifacts.expires_at` was reserved for this work and left null, so screenshots, recordings,
device logs and HAR files pile up for as long as the lab runs. An upload a Node or a person starts
and never completes stays `PENDING` forever (the object, if any bytes arrived, too), and a `FAILED`
row is never removed.

Other data already has Hub-wide retention from the environment: audit records
(`XENON_AUDIT_RETENTION_DAYS`, 365), heals (`XENON_HEALING_RETENTION_DAYS`, 90), session CPU and
memory (`XENON_METRICS_RETENTION_DAYS`, 30) and finished webhook deliveries
(`XENON_WEBHOOK_RETENTION_DAYS`, 7). A lab serving several organisations needs each one to choose
how long its own evidence is kept, and an organisation under a legal obligation needs to stop
deletion altogether for a while.

App-library builds (`kind = 'app'`) are different: `library_apps.artifact_id` references them
(`ON DELETE RESTRICT`), cleanup reinstall (ADR-0013) offers an old build to a Node whenever an
iPhone still has that version installed, and a session installs them by id. A build's age says
nothing about whether it is still needed.

## Decision

### What expires

`artifacts.expires_at` is when a row and its object may be deleted. Its meaning follows the row's
status:

| Status      | `expires_at`                                                                          |
| ----------- | ------------------------------------------------------------------------------------- |
| `PENDING`   | the last upload URL's expiry plus a one-hour grace: after it, the upload is abandoned |
| `AVAILABLE` | `completed_at` plus the organisation's retention for the kind; null keeps it          |
| `FAILED`    | seven days after it failed (`FAILED_KEEP_DAYS`), long enough to read why              |

Every time the Hub issues an upload URL for a `PENDING` row (the Node's first request, its retry
with the same `request_id`, a fresh app-library PUT), it moves `expires_at` to that URL's expiry
plus the grace, so a row is never abandoned while a URL for it still works.

Retention is per kind, for the kinds Nodes produce: `screenshot`, `video`, `device_log`,
`network_capture` and `other`. **`app` never expires by age**: an app build is kept until someone
deletes it from the library (its `expires_at` stays null). Expiry by last use (a `last_used_at`
bumped on install and on a reinstall offer) is possible later; creation age is the wrong anchor,
because an old build can be the one cleanup needs tomorrow. The sweep also never deletes a row a
`library_apps` row references, whatever its `expires_at` says.

### Where the numbers come from

- **The Hub's default**, from the environment: `XENON_ARTIFACT_RETENTION_DAYS` for every kind,
  and `XENON_ARTIFACT_RETENTION_<KIND>_DAYS` (`SCREENSHOT`, `VIDEO`, `DEVICE_LOG`,
  `NETWORK_CAPTURE`, `OTHER`) for one kind. 0 keeps forever and is the default, so an upgrade
  deletes nothing an operator did not ask to delete.
- **The organisation's own value**, per kind, in `retention_settings` (one row per organisation,
  a nullable column per kind): null takes the Hub's default, 0 keeps forever, otherwise 1 to
  3650 days. Org admins set it (new permission `retention:manage`) through
  `GET|PUT /xenon/api/v1/retention` and the dashboard's Data retention page (account menu, admin
  group); anyone with `artifacts:read` may read it.

`expires_at` is stamped when a row becomes `AVAILABLE`, from the policy at that moment. When an
organisation changes a kind's value, the same transaction restamps that organisation's
`AVAILABLE` rows of the kind (`completed_at + days`, or null for keep-forever), including rows
stored before this ADR, so "keep 30 days" means what it says for everything already stored. A
change to the Hub's environment applies to artifacts stored from then on only: the Hub does not
rewrite every organisation's rows at start, and an operator who wants that sets the organisation's
value.

### Audit records

`retention_settings.audit_days` lets an organisation keep its audit trail **longer** than the
Hub's `XENON_AUDIT_RETENTION_DAYS`, never shorter: the trail is how its admins are held to
account, so they may not shorten it. Null takes the Hub's value; 0 keeps forever; a number must be
at least the Hub's. When the Hub keeps forever (0), an organisation may only choose null or 0. If
the Hub's period later grows past an organisation's, the longer one applies (`GREATEST`), so an
operator's floor always holds. The audit sweep stays one Hub-wide job, now with a cutoff per organisation (still under
`SET LOCAL xenon.audit_purge`, ADR-0014).

Heals, session metrics and webhook deliveries keep their Hub-wide environment retention: they are
operational data the Hub needs to bound its own database, and no organisation has asked to keep
them differently.

### Legal hold

`retention_settings.legal_hold` (with an optional `legal_hold_reason`, at most 500 characters) is
set by the same permission. While it is on, the sweep deletes none of the organisation's
`AVAILABLE` artifacts and the audit sweep none of its records. It is enforced in the sweeps'
`WHERE`, never by clearing `expires_at`; turning a hold on takes an advisory lock every sweep
batch holds shared, so it waits for batches in flight and none deletes past it, so lifting the hold resumes the policy as it was: what
expired during the hold goes at the next sweep. Abandoned `PENDING` uploads and `FAILED` rows hold
no evidence and are still removed. A hold is per organisation; a hold on one session's evidence is
left for later. Turning it on or off is audited (`retention.settings_update`, with the hold before
and after).

### The sweep

`ArtifactRetentionSweeper` runs on every Hub (first run a minute after start, then every 10
minutes) and is safe to run on several at once:

1. **Abandon**: one `UPDATE` moves `PENDING` rows whose `expires_at` (or, for rows from before
   this ADR, `created_at` plus the upload TTL and grace) has passed to `FAILED`
   (`failure_reason = 'upload abandoned'`) with `expires_at = now() + FAILED_KEEP_DAYS`. No new URL
   is issued for a `FAILED` row (one issued in the same instant expires within the hour, long
   before the row's seven days end and its key is deleted); a late `artifact.upload_complete` gets
   the failure. `FAILED` rows from before this ADR get `completed_at` plus seven days.
2. **Delete**, in batches of 100 until none are left (bounded per run): a transaction locks
   expired rows with `FOR UPDATE SKIP LOCKED` (so two Hubs take different rows), skipping rows of
   organisations on legal hold (for `AVAILABLE` only) and rows a `library_apps` row references,
   deletes each row's object from the bucket, then deletes the rows whose object is gone
   (`DELETE … RETURNING organization_id, kind, status, size_bytes`). A failed object delete keeps
   its row for the next run, and a batch whose every delete failed ends the run (the bucket is
   down); a crash after the bucket delete leaves a row whose object is gone,
   deleted again (S3 delete is idempotent) next time. Times are the database's `now()`, never the
   Hub's clock.
3. **Audit**: one `artifact.retention_purge` record per organisation per run, actor `system`,
   with counts and bytes per kind and the number of abandoned uploads; never a key, URL or id
   list.

A row stays readable until the sweep deletes it (at most one interval after it expires); readers
already answer a missing artifact as not found (proof bundles and bug reports skip it, the command
timeline's screenshot link becomes absent).

A partial index on `artifacts (expires_at) WHERE expires_at IS NOT NULL` keeps the sweep's look
cheap.

## Consequences

- Operators get the same knobs as before plus `XENON_ARTIFACT_RETENTION[_<KIND>]_DAYS`; nothing is
  deleted after an upgrade until one of them, or an organisation, says so.
- An organisation can keep less than the Hub's default (artifacts only) or more, and its admins
  can freeze deletion with a legal hold. They cannot shorten the audit trail.
- App builds never vanish under a live reference: by kind and by the `library_apps` check.
- Abandoned uploads and failed rows no longer pile up.
- Not done: per-session legal hold, expiry of app builds by last use, per-organisation retention of
  heals, metrics and webhook deliveries, bucket lifecycle rules (the Hub cannot know an
  organisation's policy from the bucket).
