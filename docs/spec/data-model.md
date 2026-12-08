# Data model

PostgreSQL 16, managed by Prisma (`packages/core/prisma/schema.prisma`, migrations in
`packages/core/prisma/migrations/`). Ownership-critical writes use raw SQL in `LeaseService`,
`SessionQueue` and `DeviceAdminService` so they can use row locks and the database clock.

All timestamps are UTC. Times that decide ownership (lease expiry, queue deadlines) are computed by
Postgres (`now() AT TIME ZONE 'utc'`), never by a Hub process clock.

## v1 entities (Built)

### `nodes` (`Node`)

| Column                                               | Notes                                                                       |
| ---------------------------------------------------- | --------------------------------------------------------------------------- |
| `id`                                                 | uuid, primary key                                                           |
| `name`                                               | unique; re-enrolling a name replaces its credential                         |
| `credential_hash`                                    | SHA-256 hex of the Node's credential; the credential itself is never stored |
| `status`                                             | `ONLINE` / `OFFLINE`                                                        |
| `host_platform`, `agent_version`, `protocol_version` | from `node.hello`                                                           |
| `last_heartbeat_at`                                  | updated on every heartbeat                                                  |
| `supported_commands`                                 | `command_type`s from `node.hello`; empty: the original six (ADR-0013)       |
| `organization_id`                                    | FK → `organizations`, default `org_default`                                 |

### `Device` (from the original schema, extended)

Primary key `(udid, host)` (legacy). v1 code addresses devices by the unique `id`.

| Column                                                                                       | Notes                                                                                      |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `id`                                                                                         | uuid, unique; what leases reference                                                        |
| `udid`, `host`, `node_id`                                                                    | `host` is the Node name                                                                    |
| `platform`, `sdk` (OS version), `name`, `deviceType`, `realDevice`, `tags` (JSON array text) | from inventory                                                                             |
| `lifecycle_state`                                                                            | a `DeviceState` (`docs/spec/device-lifecycle.md`)                                          |
| `connection_state`, `connection_changed_at`                                                  | a `ConnectionState`; when it last changed (set by a trigger)                               |
| `state_reason`                                                                               | why it is in `MAINTENANCE` / `QUARANTINED`                                                 |
| `reported_ready`                                                                             | the Node's last report: attached and usable                                                |
| `reported_capabilities`                                                                      | JSON array of what the Node will attempt on the device (ADR-0019); null from an older Node |
| `model`, `manufacturer`                                                                      | from inventory (ADR-0020); null when the Node did not report them                          |
| `metadata`                                                                                   | JSONB object of strings set by people over the v1 API; never written by an inventory       |
| `grant_failures`                                                                             | consecutive grants that failed on the device; reset on success                             |
| `cleanup_id`                                                                                 | set while a session's data has not been wiped; id of the cleanup round (ADR-0013)          |
| `cleanup_not_before`, `cleanup_attempts`                                                     | claim / retry time of the round's command; inconclusive answers in a row                   |
| `last_leased_at`                                                                             | for least-recently-used allocation                                                         |
| `organization_id`                                                                            | FK → `organizations`, default `org_default`                                                |
| `sessionId`, `reservedBy`, `reservedUntil`, …                                                | from the retired legacy path; not written by v1                                            |

Index: `(lifecycle_state, platform)`.

### `device_events` (`DeviceStateEvent`)

History of both device states (DEV-010), one row per change, written by the `device_state_history`
trigger on `Device`. Columns: `id` (bigserial), `organization_id`, `device_id` (FK → `Device.id`,
cascade), `occurred_at`, `kind` (`lifecycle` / `connection`), `from_state`, `to_state`, `event`,
`cause`, `actor_type`, `actor_id`, `ref`, `reason`. Indexes `(device_id, id)`,
`(organization_id, id)`. No retention yet.

### `device_leases` (`DeviceLease`)

| Column                                                                     | Notes                                                                                                            |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `id`                                                                       | uuid                                                                                                             |
| `device_id`                                                                | FK → `Device.id`, cascade delete                                                                                 |
| `kind`                                                                     | `OWNERSHIP` (a session is using it), `RESERVATION` (set aside for an owner), `CONTROL` (reserved for future use) |
| `state`                                                                    | `ACTIVE`, `RELEASED`, `EXPIRED`, `REVOKED`                                                                       |
| `fencing_token`                                                            | `BIGSERIAL`, unique, monotonic across all leases                                                                 |
| `owner_type`, `owner_id`                                                   | e.g. `session` + session id, `reservation` + the reserving actor's id, `sdk_lease` + the SDK lease's id          |
| `acquired_at`, `renewed_at`, `expires_at`, `released_at`, `release_reason` |                                                                                                                  |
| `note`                                                                     | free text, e.g. reservation reason                                                                               |
| `organization_id`                                                          | FK → `organizations`, required, no default (the caller's organisation)                                           |
| `group_id`                                                                 | shared by the leases of one multi-device grant (ADR-0022); null otherwise; indexed                               |
| `team_id`                                                                  | the team the device is charged to while the lease is live (ADR-0046); null for none; set at the grant only       |

Constraints:

- **Partial unique index** `device_leases_one_active_per_device_kind` on `(device_id, kind) WHERE
state = 'ACTIVE'` — at most one active lease of each kind per device. Defined only in migration SQL
  (Prisma cannot express it).
- **Partial index** `device_leases_team_id_active_idx` on `(team_id) WHERE state = 'ACTIVE'`, for
  a team's device count (ADR-0046). Also migration SQL only.
- Indexes on `(state, expires_at)`, `(device_id, state)`, `(owner_type, owner_id)`.

Invariants (enforced by `LeaseService`):

- A device is granted only from `AVAILABLE`, or from `RESERVED` to that reservation's owner.
- Release and renew require the exact `(id, fencing_token)` and an `ACTIVE`, unexpired lease.
- Expiry is applied inside `acquire` as well as by the sweep, so an overdue lease never blocks a grant.
- The leases of one `group_id` are created in one transaction and renewed and ended together; a
  lease whose group has lost a member is not live, and the sweep ends it (`group_member_ended`).
- A grant charged to a team with `max_devices` takes the team's advisory lock and counts the
  team's live devices in the same transaction; it never takes the team over its limit (ADR-0046).

### `session_requests` (`SessionRequest`)

The persisted queue and the record of every v1 session request. `id` is the session id and the
lease's `owner_id`.

| Column                                  | Notes                                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| `state`                                 | `QUEUED`, `DISPATCHING`, `ALLOCATED`, `FAILED`, `TIMED_OUT`, `CANCELLED`, `ENDED`, `EXPIRED` |
| `capabilities`                          | JSONB as requested                                                                           |
| `priority`                              | higher served first; ties by `queued_at`, then `id`                                          |
| `lease_ttl_ms`, `deadline_at`           | lease length once granted; give-up time while queued                                         |
| `attempts`, `failure_reason`            | failed grants (3 → `FAILED`)                                                                 |
| `end_result`                            | `success` or `failed` as the end of an `ENDED` request said                                  |
| `lease_id`, `claimed_at`, `settled_at`  | `claimed_at` older than 60 s with `DISPATCHING` = abandoned by a dead Hub                    |
| `organization_id`                       | FK → `organizations`, required, no default                                                   |
| `created_by_type`, `created_by_id`      | the principal that made the request (nullable)                                               |
| `group_id`, `group_index`, `group_role` | a multi-device request is one row per member sharing `group_id` (ADR-0022); index 0 leads    |
| `held_device_id`                        | the free device a waiting group would take for this member; refused to requests behind it    |
| `held_team_id`                          | the team this member of a group waiting on its team's limit would be charged to (ADR-0046)   |
| `kind`                                  | `session`, or `sdk_lease`: a waiting SDK lease's place in line (ADR-0030); never a session   |
| `traced`                                | the queue writes its spans: a lease-only session (ADR-0040); false on `/wd/hub`              |
| `trace_parent`                          | its inbound W3C `traceparent`, normalised (nullable); `tracestate` is not kept               |
| `manual`                                | a manual session (the dashboard's take control, ADR-0059); never a group or `/wd/hub`        |

Index: `(state, priority, queued_at)`, `held_device_id`; unique `(group_id, group_index)` and
`(group_id, group_role)`. A group's members always share state, priority, queue time and deadline.

### `sdk_leases` (`SdkLease`, ADR-0030)

One SDK lease: `id` (also its devices' reservation `owner_id` and `group_id`, and its place in
line), `organization_id` (cascade), `token_hash` (SHA-256 hex; the token is shown once),
`created_by_type` / `created_by_id`, `members` (JSONB `[{ filters, deviceId? }]`, the device ids
once granted), `heartbeat_seconds`, `heartbeat_free` (an agent's lease, set only through
`/xenon/mcp`), `duration_ms`, `reason`, `build_id`, `state` (`WAITING`, `GRANTED`, `ENDED`),
`end_reason`, `created_at`, `heartbeat_at`, `wait_until`, `granted_at`, `ends_at` (never more than
24 h after the grant), `ended_at`, `grant_id` (the agent's OAuth grant it was taken under, ADR-0045;
revoking the grant ends the lease). Indexes: `organization_id`, `state`, `grant_id`. Its devices'
reservations expire at the nearer of `ends_at` and the last heartbeat plus three intervals.

### Agent sign-in (ADR-0045)

- `oauth_clients` (`OAuthClient`): `id`, `name`, `redirect_uris` (text[]), `created_at`,
  `last_used_at`. **Global, no `organization_id`** (like `users`): registered anonymously before
  any organisation consents; holds no organisation's data. At most 500; forgotten after 30 days
  unused.
- `oauth_authorizations` (`OAuthAuthorization`): a pending sign-in. `client_id`, `redirect_uri`,
  `code_challenge` (S256), `scopes`, `state`, `resource`, `expires_at` (10 minutes);
  `organization_id` (nullable, cascade) and `user_id`, null until a signed-in person opens the
  consent page; `decision`, `decided_at`, `granted_scopes`, `code_hash` (unique, SHA-256),
  `code_expires_at` (60 s), `used_at`, `grant_id`. Indexes: `expires_at`, `organization_id`.
- `oauth_grants` (`OAuthGrant`): `id`, `organization_id` (cascade), `user_id`, `client_id`,
  `scopes`, `refresh_hash` (unique, SHA-256 of the current refresh token), `rotated_from` (null
  for the grant; a spent refresh token's row names its grant), `created_at`, `last_used_at` (last
  refresh), `expires_at`, `revoked_at`, `revoke_reason`. Indexes: `(organization_id, user_id)`,
  `rotated_from`.
- `oauth_access_tokens` (`OAuthAccessToken`): `token_hash` (primary key, SHA-256), `grant_id`,
  `organization_id` (cascade), `scopes` (the grant's, or fewer after a narrowing refresh),
  `created_at`, `expires_at` (an hour at most). Indexes: `grant_id`,
  `expires_at`.

### Self-healing (ADR-0031)

- `locator_fingerprints` (`LocatorFingerprint`): unique `(organization_id, app_id, platform,
strategy, selector)`; `node_name`, `attributes` (JSONB: identity attributes and the rounded
  rect; never `value` or an editable field's text).
- `healing_events` (`HealingEvent`): one heal: `session_id`, `command_id`, `app_id`, `platform`,
  `device_udid`, `command`, `strategy`, `selector`, `healed_strategy`, `healed_selector`,
  `confidence`, `tier`, `duration_ms`, `created_at`. Kept `XENON_HEALING_RETENTION_DAYS` (90).
- `selector_states` (`SelectorState`): unique `(organization_id, app_id, strategy, selector)`;
  `status` (`active`, `pending`, `resolved`, `muted`), who fixed or muted it and when,
  `mute_reason`, `regression_count`.
- `selector_events` (`SelectorEvent`): a state's changes, cascade.
- `selector_finds` (`SelectorFind`): `(state_id, build_id)`, a build that found a `pending`
  selector with no heal.
- `healing_settings` (`HealingSettings`): one row per organisation (`organization_id` primary key,
  cascade), `enabled`, `updated_by`, `updated_at`. This is the organisation's self-healing
  default. With no row, `XENON_SELF_HEALING` applies.

### Lab alerts (ADR-0033)

- `lab_alert_settings` (`LabAlertSettings`): one row per organisation, `node_offline_minutes`
  (5), `device_offline_minutes` (30), `queue_wait_minutes` (15); 0 turns a rule off.
- `lab_alerts` (`LabAlert`): unique `(organization_id, kind, subject_id)`; `kind`
  (`node_offline`, `device_offline`, `queue_stalled`), `subject_type`, `subject_name`, `state`
  (`open`, `resolved`), `detail`, `opened_at`, `resolved_at`, `occurrences`. Opened by a
  conditional upsert and resolved in place, so concurrent sweeps change a row once.

### `Session` (the original dashboard table, written by v1)

One row per allocated v1 session (`SessionHistory`): device fields inline, `status` `running` →
`success` / `failed`, `failure_reason`, `desired_capabilities`, `session_capabilities` (Appium's
reply for automation sessions), `build_id` from `xenon:build`, `name` from `xenon:name` or the
test's `xenon: setSessionName`, `tags` a JSON list filled by `xenon: addTag` (ADR-0027).
`trace_id` is the session's trace (ADR-0040); `trace_parent` is, for a lease-only session, the
`traceparent` its `xenon.session` span is parented by when it ends: the request's own, else its
`xenon.session.create` span. Null on `/wd/hub`, whose spans live in the process running Appium.
`origin` is `test` or `manual` (ADR-0059); a manual row has `kept_at`, `kept_by_type`,
`kept_by_id` and `kept_reason` (`keep`, `recording`, `screenshot`, `mark`, `bookmark`, `backfill`)
once its tester keeps it. Unkept (`origin = 'manual' AND kept_at IS NULL`, `UNKEPT_MANUAL_SQL`) it
is listed nowhere but its tester's recent list and is purged, with the rows filed under it, a
grace period after `"endTime"` (`ManualSessionSweeper`); its `session_requests` row stays. Partial
index `session_unkept_manual_idx (organization_id, "endTime")` on unkept rows (migration SQL only).

### `session_commands` (`SessionCommand`, ADR-0026)

The timeline of a session run through `/wd/hub`: one row per WebDriver command, `xenon: step` or
verdict, keyed by `session_id` (the v1 session, no FK) and `seq` (unique together), with
`organization_id`. Holds `method`, `path`, `name`, `detail` (locator or script name), `status`,
`error`, `message`, `started_at`, `duration_ms` and correlation ids (`appium_session_id`,
`tunnel_id`, `tunnel_request_id`, `client_request_id`), plus `screenshot_artifact_id` for a step.
Never a request or response body. Index: `(organization_id, session_id, seq)`.

## Identity and tenancy (Built)

Migration `20261122000000_identity_and_tenancy`; design in
`docs/superpowers/specs/2026-11-21-identity-and-tenancy-design.md`, decisions in ADR-0011. Every
secret is stored as SHA-256 hex (passwords as scrypt); none is stored in the clear.

### `organizations` (`Organization`)

| Column         | Notes                                                        |
| -------------- | ------------------------------------------------------------ |
| `id`           | uuid; the default organisation is the fixed id `org_default` |
| `name`, `slug` | `slug` unique (`default` for the default organisation)       |
| `created_at`   |                                                              |

### `users` (`User`)

| Column                                 | Notes                                                                              |
| -------------------------------------- | ---------------------------------------------------------------------------------- |
| `id`                                   | uuid                                                                               |
| `email`                                | unique; stored case-folded by the application (the index itself is case-sensitive) |
| `name`                                 |                                                                                    |
| `password_hash`                        | `scrypt$N$r$p$salt$hash`; null until the password is set from an invite            |
| `status`                               | `active` / `disabled`                                                              |
| `platform_admin`                       | the platform-admin flag; not a membership role                                     |
| `password_changed_at`, `last_login_at` |                                                                                    |

### `memberships` (`Membership`)

Primary key `(user_id, organization_id)`; `role` `org_admin` / `engineer` / `viewer`. Both foreign
keys cascade on delete. Index on `organization_id`.

### `service_accounts` (`ServiceAccount`)

`id`, `organization_id` (FK, cascade), `name`, `role` (as memberships), `created_by` (the creating
actor's id), `disabled_at` (set → its keys stop working).

### `api_keys` (`ApiKey`)

| Column                                                                                           | Notes                                                                        |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `id`                                                                                             | uuid                                                                         |
| `organization_id`                                                                                | FK, cascade; a key belongs to exactly one organisation                       |
| `owner_type`, `owner_id`                                                                         | `user` or `service_account` + that row's id (no FK; checked on every verify) |
| `prefix`                                                                                         | unique; the 8 characters after `xk_`, used for lookup                        |
| `hash`                                                                                           | SHA-256 hex of the whole key, compared in constant time                      |
| `scopes`                                                                                         | text[] of permissions, or `{*}` for all of the owner's role                  |
| `name`, `expires_at`, `revoked_at`, `last_used_at` (written at most once a minute), `created_at` |                                                                              |

Indexes on `organization_id` and `(owner_type, owner_id)`.

### `user_sessions` (`UserSession`)

`id`, `user_id` (FK, cascade), `organization_id` (the organisation selected for this browser
session), `token_hash` (unique), `csrf_token`, `created_at`, `last_seen_at` (written at most once a
minute), `expires_at` (absolute, 7 days), `revoked_at`, `user_agent`, `ip_hash`. Idle timeout is 12 h
from `last_seen_at`.

### `user_tokens` (`UserToken`)

`id`, `user_id` (FK, cascade), `purpose` (`invite` / `password_reset`), `token_hash` (unique),
`organization_id` + `role` (invites only), `expires_at` (7 days / 1 hour), `used_at` (single use).

### `audit_events` (`AuditEvent`)

Append-only trail (ADR-0014). `id` (bigserial, also the page cursor), `organization_id` (no FK:
records outlive what they name), `occurred_at`, `actor_type` / `actor_id`, `key_id` (the API key
that acted, by id), `action`, `target_type` / `target_id`, `outcome` (`success` / `failure`),
`reason` (≤ 300 characters), `ip` (client address, trust-proxy aware), `detail` (small flat JSON).
A trigger refuses `UPDATE` and `TRUNCATE`, and `DELETE` unless the transaction set
`xenon.audit_purge = 'on'` (the retention sweep, `XENON_AUDIT_RETENTION_DAYS`, default 365).

### `organization_id` on existing tables

Every tenant-scoped table has a required `organization_id` FK and index: `Device`, `nodes`,
`device_leases`, `session_requests`, `Session`, `Build` (and `App`, `WebhookConfig` until they were
dropped). The migration creates `org_default` ("Default") and moves every existing row into it
(`identity-upgrade.pg.spec.ts` serves such a database with only `XENON_API_KEY`). Tables that the retired
legacy code wrote default to `org_default`; `device_leases` and `session_requests` have no default, so v1
code must always say which organisation. `session_requests` also gains `created_by_type` /
`created_by_id`, the principal that made the request.

`session_requests.recording` (text, null unless the request sent `xenon:record: true`): `on`, or
`unavailable:<reason>` (`storage_not_configured`, `node_unsupported`), set at allocation (ADR-0018).

### `device_pools`, `device_pool_devices`, `device_pool_members`, `device_groups`, `device_group_devices`

ADR-0020. A pool and a group are named per organisation (`(organization_id, name)` unique). Their
devices are rows of `(organization_id, udid)`, not `Device.id`: a device that comes back under
another host gets a new `Device` row and must stay pooled. `device_pool_devices` has the key
`(organization_id, udid)`, so a device is in one pool at most; a group's key is `(group_id, udid)`.
Both reference their set by `(id, organization_id)`, so a row cannot name another organisation's
set. `device_pool_members` holds `(pool_id, actor_type, actor_id)`: who a pooled device may be
granted to. Deleting a pool or group deletes its rows.

### `teams`, `team_members` (`Team`, `TeamMember`)

ADR-0038. A team is named per organisation (`(organization_id, name)` unique) and has `members`
(`(team_id, actor_type, actor_id)`: users and service accounts). A pool member of `actor_type`
`team` names one. `max_devices` (nullable, checked `>= 0`) caps the distinct devices the team holds
at once through live leases charged to it (`device_leases.team_id`, ADR-0046); null is unlimited.

### `artifacts` (`Artifact`)

Files in object storage (ADR-0012): `id` (UUID), `organization_id` (FK, required), `kind`
(`screenshot` / `video` / `device_log` / `other`), `status` (`PENDING` while an upload URL is out,
`AVAILABLE` once the Hub verified the object, `FAILED`), `object_key` (unique,
`orgs/<organization_id>/artifacts/<id>`, built by the Hub), `content_type`, `size_bytes` (BigInt),
`sha256` (hex), `name` (display only), `session_id` (a `session_requests.id`, no FK), `device_id`
(`Device.id`), `node_id` + `node_request_id` (unique together: idempotent Node retries),
`created_by_type` / `created_by_id` (`node`, or the user / service account of an app upload; kind
`app`), `failure_reason`, `created_at`, `completed_at`,
`expires_at` (ADR-0051: a PENDING upload's abandonment, an AVAILABLE artifact's retention, a
FAILED row's removal; null keeps it, always for `app`). Bytes are only in the bucket.

### `retention_settings` (`RetentionSettings`)

An organisation's retention (ADR-0051), one row per organisation (FK, cascade): days per kind
(`screenshot_days`, `video_days`, `device_log_days`, `network_capture_days`, `other_days`; null
takes the Hub's, 0 keeps forever, CHECK 0..3650), `audit_days` (null, 0, or at least the Hub's,
checked by the service), `legal_hold`, `legal_hold_reason` (at most 500 characters),
`updated_by`, `updated_at`.

### `library_apps` (`LibraryApp`)

The v1 app library (XEN-111): `id`, `organization_id` (FK), `artifact_id` (FK, unique; the file),
`platform` (`android` / `ios`), `package_id`, `version`, `build_number` (all read from the file),
`name` (display file name), `signing` (JSONB, XEN-112: APK signature schemes or the IPA's
provisioning profile; null for older rows), `build_target` (`device` / `simulator`, default
`device`, a CHECK; XEN-188: a zipped `.app` built for the iOS simulator), `size_bytes`, `sha256` (unique per organisation: the same bytes are
stored once), `created_by_type` / `created_by_id`, `created_at`. Replaced the legacy `App` table
(dropped); deleting a row deletes its artifact row and object.

### `webhook_endpoints` (`WebhookEndpoint`), `webhook_deliveries` (`WebhookEndpointDelivery`), ADR-0028

`webhook_endpoints`: `id`, `organization_id` (FK, cascade), `name`, `url` and `secret` (bearer
secrets, stored as written), `format` (`json` / `slack`), `template`, `events` (text[]), `active`,
`disabled_reason`, and the worker's health fields `consecutive_failures`, `failing_since`,
`paused_until`, `last_success_at`, `last_failure_at`; `created_by_type` / `created_by_id`.

`webhook_deliveries`, the outbox: one row per event per endpoint (FK, cascade), `organization_id`,
`event_id` (shared by every endpoint of one event), `event`, `payload` (JSONB), `status`
(`pending` → `sending` → `delivered` / `failed`, or back to `pending` for a retry), `attempts`,
`next_attempt_at`, `claimed_until` / `claim_token` (a worker's claim), `last_attempt_at`,
`response_status`, `error` (a code), `delivered_at`, `created_at`. Rows are written only by
`xenon_webhook_enqueue(org, event, payload)`, called by the `device_events_webhooks` trigger and by
`SessionHistory` inside their own transactions; finished rows are deleted after
`XENON_WEBHOOK_RETENTION_DAYS`. The legacy `WebhookConfig` / `WebhookDelivery` tables are dropped.

## Planned entities

| Table             | Purpose                                   |
| ----------------- | ----------------------------------------- |
| `projects`        | grouping of runs inside an organisation   |
| `executions`      | a test run grouping sessions and evidence |
| `node_heartbeats` | health history (CPU, memory, USB)         |
| `policies`        | allocation and access rules               |

Every new table carries `organization_id` from the start.

## Legacy tables

`SessionLog`, `Log`, `Profiling`, `App`, `PendingSession`, `CLIArgs`, `WebhookConfig`,
`WebhookDelivery`, `WebConfig`, `LocatorEtalon`, and the columns `Session.video_recording`,
`Session.is_profiling_available`, `Device.busy`, `Device.offline` and `Device.userBlocked` belonged
to the earlier path and were dropped with it (`drop_legacy_tables`, XEN-070); their data is gone.
`Build` stays: v1 sessions name their build there. `Device.node_id` is the v1 Node's id and
`Session.video_recording_enabled` is written by `SessionHistory`.

## Migrations

| Migration                                 | Adds                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| `20260419000000_init`                     | legacy schema                                                                               |
| `20261121000000_nodes_and_device_leases`  | `nodes`, `device_leases`, Device `id` / lifecycle columns, partial unique index             |
| `20261121010000_session_requests`         | `session_requests`                                                                          |
| `20261121020000_lease_note`               | `device_leases.note`                                                                        |
| `20261121030000_device_admin_state`       | `state_reason`, `reported_ready`, `grant_failures`                                          |
| `20261122000000_identity_and_tenancy`     | identity tables, default organisation, required `organization_id` + backfill                |
| `20261122010000_artifacts`                | `artifacts`                                                                                 |
| `20261122100000_device_cleanup`           | Device `cleanup_*` columns, `nodes.supported_commands`                                      |
| `20261122200000_audit_events`             | `audit_events`                                                                              |
| `20261122300000_app_library`              | `library_apps`                                                                              |
| `20261122310000_device_connection_state`  | Device `connection_state` + backfill, `device_events` and its triggers                      |
| `20261122400000_app_signing`              | `library_apps.signing`                                                                      |
| `20261122500000_session_recording`        | `session_requests.recording`                                                                |
| `20261122600000_device_capabilities`      | Device `reported_capabilities`                                                              |
| `20261122700000_device_pools_and_groups`  | Device `model`, `manufacturer`, `metadata`; pool and group tables                           |
| `20261125100000_session_groups`           | `device_leases.group_id`; `session_requests` group and hold columns                         |
| `20261125300000_session_commands`         | `session_commands`                                                                          |
| `20261126200000_sdk_leases`               | `sdk_leases`; `session_requests.kind`                                                       |
| `20261127100000_self_healing`             | fingerprints, heals, selector states, events and finds                                      |
| `20261127200000_lab_operations`           | `lab_alert_settings`, `lab_alerts`                                                          |
| `20261127300000_network_capture`          | `nodes.capture_ca_pem`                                                                      |
| `20261128100000_ai_settings`              | `ai_settings`                                                                               |
| `20261128200000_entra_sso`                | `sso_configs`, `sso_login_states`, `user_identities`; `memberships` `break_glass`, `source` |
| `20261129093458_drop_legacy_tables`       | drops the legacy tables and columns (XEN-070, above)                                        |
| `20261129220000_team_device_limits`       | `teams.max_devices`; `device_leases.team_id` and its partial index (ADR-0046)               |
| `20261129230000_team_quota_holds`         | `session_requests.held_team_id` (ADR-0046)                                                  |
| `20261130010000_library_app_build_target` | `library_apps.build_target` (XEN-188)                                                       |
| `20261130020000_session_trace_parent`     | `session_requests.traced`, `trace_parent`; `Session.trace_parent` (ADR-0040)                |
| `20261130030000_healing_settings`         | `healing_settings` (an organisation's self-healing default, ADR-0031)                       |
| `20261205130000_manual_sessions`          | `Session` `origin`, `kept_*`; `session_requests.manual`; backfill (ADR-0059)                |

Rules: never edit an applied migration; every schema change ships a migration and a clean drift
check; backfill in the migration when a column becomes required.
