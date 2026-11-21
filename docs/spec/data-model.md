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
| `organization_id`                                    | FK → `organizations`, default `org_default`                                 |

### `Device` (legacy table, extended)

Primary key `(udid, host)` (legacy). v1 code addresses devices by the unique `id`.

| Column                                                                                       | Notes                                                                             |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `id`                                                                                         | uuid, unique; what leases reference                                               |
| `udid`, `host`, `node_id`                                                                    | `host` is the Node name                                                           |
| `platform`, `sdk` (OS version), `name`, `deviceType`, `realDevice`, `tags` (JSON array text) | from inventory                                                                    |
| `lifecycle_state`                                                                            | a `DeviceState` (`docs/spec/device-lifecycle.md`)                                 |
| `state_reason`                                                                               | why it is in `MAINTENANCE` / `QUARANTINED`                                        |
| `reported_ready`                                                                             | the Node's last report: attached and usable                                       |
| `grant_failures`                                                                             | consecutive grants that failed on the device; reset on success                    |
| `last_leased_at`                                                                             | for least-recently-used allocation                                                |
| `organization_id`                                                                            | FK → `organizations`, default `org_default`                                       |
| `busy`, `offline`, `userBlocked`, `sessionId`, `reservedBy`, `reservedUntil`, …              | legacy; `userBlocked` is mirrored for old queries, the rest are not written by v1 |

Index: `(lifecycle_state, platform)`.

### `device_leases` (`DeviceLease`)

| Column                                                                     | Notes                                                                                                            |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `id`                                                                       | uuid                                                                                                             |
| `device_id`                                                                | FK → `Device.id`, cascade delete                                                                                 |
| `kind`                                                                     | `OWNERSHIP` (a session is using it), `RESERVATION` (set aside for an owner), `CONTROL` (reserved for future use) |
| `state`                                                                    | `ACTIVE`, `RELEASED`, `EXPIRED`, `REVOKED`                                                                       |
| `fencing_token`                                                            | `BIGSERIAL`, unique, monotonic across all leases                                                                 |
| `owner_type`, `owner_id`                                                   | e.g. `session` + session id, `reservation` + user name                                                           |
| `acquired_at`, `renewed_at`, `expires_at`, `released_at`, `release_reason` |                                                                                                                  |
| `note`                                                                     | free text, e.g. reservation reason                                                                               |
| `organization_id`                                                          | FK → `organizations`, required, no default (the caller's organisation)                                           |

Constraints:

- **Partial unique index** `device_leases_one_active_per_device_kind` on `(device_id, kind) WHERE
state = 'ACTIVE'` — at most one active lease of each kind per device. Defined only in migration SQL
  (Prisma cannot express it).
- Indexes on `(state, expires_at)`, `(device_id, state)`, `(owner_type, owner_id)`.

Invariants (enforced by `LeaseService`):

- A device is granted only from `AVAILABLE`, or from `RESERVED` to that reservation's owner.
- Release and renew require the exact `(id, fencing_token)` and an `ACTIVE`, unexpired lease.
- Expiry is applied inside `acquire` as well as by the sweep, so an overdue lease never blocks a grant.

### `session_requests` (`SessionRequest`)

The persisted queue and the record of every v1 session request. `id` is the session id and the
lease's `owner_id`.

| Column                                 | Notes                                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------------------- |
| `state`                                | `QUEUED`, `DISPATCHING`, `ALLOCATED`, `FAILED`, `TIMED_OUT`, `CANCELLED`, `ENDED`, `EXPIRED` |
| `capabilities`                         | JSONB as requested                                                                           |
| `priority`                             | higher served first; ties by `queued_at`, then `id`                                          |
| `lease_ttl_ms`, `deadline_at`          | lease length once granted; give-up time while queued                                         |
| `attempts`, `failure_reason`           | failed grants (3 → `FAILED`)                                                                 |
| `lease_id`, `claimed_at`, `settled_at` | `claimed_at` older than 60 s with `DISPATCHING` = abandoned by a dead Hub                    |
| `organization_id`                      | FK → `organizations`, required, no default                                                   |
| `created_by_type`, `created_by_id`     | the principal that made the request (nullable)                                               |

Index: `(state, priority, queued_at)`.

### `Session` (legacy dashboard table, written by v1)

One row per allocated v1 session (`SessionHistory`): device fields inline, `status` `running` →
`success` / `failed`, `failure_reason`, `desired_capabilities`, `session_capabilities` (Appium's
reply for automation sessions), `build_id` from `xenon:build`, `name` from `xenon:name`.

## Identity and tenancy

`organizations` (id, name, slug unique), `users` (email unique, case-folded; `password_hash`,
`status` `active`/`disabled`, `platform_admin`), `memberships` (`(user_id, organization_id)` key,
`role`), `service_accounts`, `api_keys` (`prefix` unique, `hash` = SHA-256 hex of the whole key,
`scopes` text[], owner `user`/`service_account`), `user_sessions` (`token_hash` unique,
`csrf_token`), `user_tokens` (invite / password_reset, `token_hash` unique). Design:
`docs/superpowers/specs/2026-11-21-identity-and-tenancy-design.md`.

Every tenant-scoped table has a required `organization_id` FK and index: `Device`, `nodes`,
`device_leases`, `session_requests`, `Session`, `App`, `Build`, `WebhookConfig`. The migration
creates the default organisation `org_default` ("Default") and moves existing rows into it. Tables
legacy code writes default to `org_default`; `device_leases` and `session_requests` have no
default.

## Planned entities

| Table               | Purpose                                                                     |
| ------------------- | --------------------------------------------------------------------------- |
| `teams`, `projects` | finer tenancy inside an organisation                                        |
| `audit_events`      | who did what to which resource                                              |
| `executions`        | a test run grouping sessions and evidence                                   |
| `artifacts`         | video, screenshots, logs in object storage (key, size, checksum, retention) |
| `node_heartbeats`   | health history (CPU, memory, USB)                                           |
| `policies`          | allocation and access rules                                                 |

Every new table carries `organization_id` from the start.

## Legacy tables

`Build`, `SessionLog`, `Log`, `Profiling`, `App`, `PendingSession`, `CLIArgs`, `WebhookConfig`,
`WebhookDelivery`, `WebConfig`, `LocatorEtalon` belong to the earlier path and the AI healing stack.
`PendingSession` is superseded by `session_requests`.

## Migrations

| Migration                                | Adds                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------- |
| `20260419000000_init`                    | legacy schema                                                                   |
| `20261121000000_nodes_and_device_leases` | `nodes`, `device_leases`, Device `id` / lifecycle columns, partial unique index |
| `20261121010000_session_requests`        | `session_requests`                                                              |
| `20261121020000_lease_note`              | `device_leases.note`                                                            |
| `20261121030000_device_admin_state`      | `state_reason`, `reported_ready`, `grant_failures`                              |
| `20261122000000_identity_and_tenancy`    | identity tables, default organisation, required `organization_id` + backfill    |

Rules: never edit an applied migration; every schema change ships a migration and a clean drift
check; backfill in the migration when a column becomes required.
