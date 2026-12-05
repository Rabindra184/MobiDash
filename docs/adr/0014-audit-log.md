# ADR-0014: Organisation-scoped audit log

Status: accepted, 2026-11-22; amended 2026-12-05 (manual sessions, ADR-0059)

## Context

Since ADR-0011 every request resolves a `Principal` naming an organisation and an actor, but
nothing records what those actors did. Organisation admins need to answer "who took this device,
who created that key, who signed in from where" (catalogue IAM-013, SEC-006, SEC-016, CTRL-012;
`docs/spec/security.md` gap 4). The record must be trustworthy, so it cannot be edited through the
product, and it must respect tenancy exactly like every other v1 resource.

## Decision

### What is audited

One record per action, `success` or `failure`:

| Action                                                                                                                    | Emitted by                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `auth.sign_in` (success; failure for a known account)                                                                     | `UserSessionService.create`, `UserService.verifyCredentials`                               |
| `auth.sign_out`, `auth.password_change`, `auth.password_reset`                                                            | `UserSessionService.revoke`, `UserService.setPassword`                                     |
| `auth.reset_link` (an admin or the CLI handing out a reset link)                                                          | `UserTokenService.createReset`                                                             |
| `api_key.create`, `api_key.revoke`                                                                                        | `ApiKeyService`                                                                            |
| `service_account.create`, `service_account.update`                                                                        | `UserService`                                                                              |
| `member.invite`, `member.join`, `member.role_change`, `member.remove`                                                     | `UserTokenService.createInvite`, `UserService`                                             |
| `session.create`, `session.end`, `session.screenshot` (XEN-113)                                                           | `LeasedSessionService` (covers v1 and `/wd/hub`)                                           |
| `device.maintenance_enter`, `device.maintenance_exit`, `device.quarantine`, `device.unquarantine`                         | `DeviceAdminService` (automatic quarantine after failed grants too, as the `system` actor) |
| `reservation.create`, `reservation.extend`, `reservation.release`                                                         | `ReservationManager`                                                                       |
| `pool.create`, `pool.update`, `pool.delete`, `group.create`, `group.update`, `group.delete` (XEN-103)                     | `DeviceSetService`                                                                         |
| `device.metadata_update` (XEN-103)                                                                                        | `routers/v1-device.router.ts`                                                              |
| `control.take`, `control.release`                                                                                         | `StreamRelay`                                                                              |
| `session.keep` (a manual session kept by its tester, ADR-0059)                                                            | `ManualSessions`                                                                           |
| `session.manual_purge` (`system` actor, counts only, ADR-0059)                                                            | `ManualSessionSweeper`                                                                     |
| `stream.share` (a share link minted, ADR-0015; never the token)                                                           | `routers/stream-token.router.ts`                                                           |
| `app.upload`, `app.delete`, `app.install`, `app.uninstall`, `app.launch`, `app.terminate` (XEN-111; never the signed URL) | `AppLibraryService`                                                                        |
| `legacy.access`                                                                                                           | `auth/legacyGuard.ts`                                                                      |
| `permission.denied`                                                                                                       | `requirePermission` (the one place a 403 is decided)                                       |
| `audit.export`                                                                                                            | `AuditService.export`                                                                      |
| `node_enrollment_token.create`, `node_enrollment_token.revoke`, `node.enroll` (ADR-0016)                                  | `NodeEnrollmentService`                                                                    |
| `node.certificate_pin`, `node.certificate_mismatch` (actor `node`, ADR-0016)                                              | `NodeGateway`                                                                              |

Failures are the refusals a service decides: a wrong password for an existing account, a device
in the wrong state, a reservation held by someone else, a missing permission. A failed sign-in for
an email no account has is **not** recorded: no organisation owns it, and storing typed emails
would collect other people's addresses. The rate limiter still throttles it. The failure record for
a known account is written without being awaited, so a wrong password on a real account answers
as fast as an unknown email (ADR-0011's same-work rule). A change to a user that no one
organisation owns (a failed sign-in, a password change or reset, a reset link) is recorded in every
organisation the user belongs to; a successful sign-in only in the organisation it starts in.
Failure reasons keep the first line of the Hub's own error message; a database error is reduced to
its code, since its message carries paths and query fragments.

Remote control is audited as transitions, never per input: `control.take` when a viewer's first
input is accepted under a session's lease (or refused, once, as a failure), `control.release` when
a viewer that had control leaves. Legacy use and permission denials are de-duplicated in the Hub
process to one record per organisation, actor, key, method and masked route every 10 minutes, so a polling
dashboard does not flood the table.

### Record shape

`audit_events`: `id`, `organization_id`, `occurred_at`, `actor_type` (`user`, `service_account`,
`bootstrap`, `system`, `anonymous`), `actor_id`, `key_id` (which API key acted, by id), `action`,
`target_type`, `target_id`, `outcome`, `reason` (at most 300 characters), `ip`, `detail` (a small
flat JSON object: at most 12 keys of short strings, numbers or booleans).

- No foreign keys: records outlive the users, keys, devices and organisations they name, and the
  `Session` table is the precedent for inline references.
- Never secrets: keys, tokens, passwords, cookies, capability bodies and query strings are never
  passed to the audit service. Routes are recorded with id-like segments masked, as in failed-
  request logs. Tests search the stored rows for the key secret and the password.
- The IP is the trust-proxy-aware client address (`XENON_TRUST_PROXY`), stored in clear: an audit
  trail without the source address cannot answer "from where". It is personal data, which is one
  reason retention is bounded.

### Append-only

The API has no update or delete route for audit records. In the database a trigger refuses
`UPDATE` and `TRUNCATE` always, and `DELETE` unless the transaction has set
`xenon.audit_purge = 'on'`, which only the retention sweep does. Someone with direct database
access can still drop the trigger; that is outside what the Hub can prevent.

### Where events are emitted

One `AuditService` (`packages/hub/src/audit/`). Services call `audit.record({orgId, action,
target, outcome, ...})` next to the change they make; routers do not emit. The actor and IP come
from an `AsyncLocalStorage` context that the Hub sets for every `/xenon/api` request (anonymous
before authentication, the principal after) and for `/wd/hub`; code that runs outside a request
(stream sockets, sweeps, automatic quarantine) passes its actor explicitly or is the `system`
actor. A service built without an audit sink records nothing, so tests prove each action through
`createHubServer`.

Records are written after the change succeeds, awaited, and a write failure is logged, never
thrown: a device change that happened must not answer 500. The log line names the action, so a
missing record is visible in the Hub's logs.

### Reading, retention and export

- `GET /xenon/api/v1/audit` (newest first, cursor pagination, filters: `action`, `actorId`,
  `targetType`, `targetId`, `outcome`, `from`, `to`) and `GET /xenon/api/v1/audit/export`
  (NDJSON, one record per line, same filters, at most 100 000 records per export; when the cap is
  reached a last line `{"next": "<cursor>"}` says where to continue, since a streamed response
  cannot set a header at the end). Both need the new `audit:read` permission, held by
  `org_admin` (and so platform admins); both read the caller's organisation only, so another
  organisation's records are never visible (they are simply not in the list).
- Retention: `XENON_AUDIT_RETENTION_DAYS`, default 365, swept hourly; `0` keeps records forever.
  Per-organisation policies come with XEN-067.

## Prior art

The original plugin (`xenon`, read-only reference) had an `EventLogService` (an append log of
dashboard events, with a `prune(retentionDays)`) and `POST /audit/events`, where a gateway
authenticated with an `admin`-scoped key shipped batches of MCP tool-call records (`subject`,
`tool`, `decision`, `latencyMs`, `correlationId`). Taken from it: a write never fails the action
it records, and retention is a day count swept by the Hub. Not taken: its rows had an optional
`teamId` and a free JSON payload, could be deleted by the prune like any other row, and could be
written by any client holding the right key. Here the organisation is required, `detail` is a
small flat object, only the Hub's own services write (there is no ingestion route), and the
database refuses deletes outside the sweep. A per-request correlation id is worth adding with
tracing (XEN-073).

## Alternatives rejected

- **Emitting in routers or an Express "after response" hook.** Easy to bolt on, but every path to a
  service (v1, `/wd/hub`, the CLI, background sweeps) would need its own hook, and a router would
  record what it asked for rather than what happened.
- **Passing an actor argument to every service method.** Explicit, but it changes dozens of
  signatures that sibling branches are also changing; the request context gives the same answer
  with one-line emit calls.
- **Writing the record in the same transaction as the change.** The strongest guarantee, but the
  changes span Prisma transactions, raw SQL in `LeaseService` and calls to Nodes; doing it right
  means reworking each. Revisit if a record ever goes missing in practice.
- **CSV export.** Spreadsheet formula injection needs escaping and nested `detail` does not fit;
  NDJSON is what log pipelines and SIEMs ingest.
- **An `organizations` relation.** A cascading foreign key fights the no-delete trigger and would
  erase the trail with the organisation.

## Consequences

- A new service that changes security-relevant state takes an optional `audit` and calls it; the
  action names live in one union type (`audit/AuditService.ts`).
- Failed sign-ins for unknown emails and reservations ended by their sweep are not recorded yet.
  A session whose lease lapses is: whoever closes it writes `session.end` as the `system` actor
  with `lease expired` (`LeasedSessionService.closeLapsed`); the lease's own expiry has no record
  beyond that.
- De-duplication and the request context are per Hub process, like rate limiting (XEN-072).
- The CLI writes as the `system` actor `cli`; it has no principal. Records by the `system` actor
  never carry an address, even when a request triggered them.
- Not recorded: switching the organisation of a sign-in, creating organisations (platform admins),
  and `/wd/hub` WebDriver commands other than opening and ending a session.
- Control auditing is verified against the fake Node in tests; a run on a real device was not part
  of this change.

## Amendment, 2026-12-05: manual sessions (ADR-0059)

- The record of who held a device during manual control is the audit log and the lease, not
  session history. A manual session (the dashboard's take control) leaves history only when its
  tester keeps it, and is purged a grace period after it ends otherwise; its `session.create`
  (actor, address, and the device's udid when it was granted at once; `udid: null` when the
  request was queued, and then the lease and `device_events` name the device), `session.end` (the
  `system` actor with `lease expired` when the lease lapses), `control.take` / `control.release`
  and `session.keep` records stay, under audit retention, as do its `device_leases` row,
  `device_events` and `session_requests` row.
- New actions: `session.keep` (with `detail.reason`; written when it sets the row, also when a
  screenshot, recording start, mark or bookmark keeps it) and `session.manual_purge` (one per
  organisation per sweep run that purged something, `system` actor, target the organisation,
  counts only). The purge never deletes audit records.
