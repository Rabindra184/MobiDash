# ADR-0050: Backup and restore of a Hub (XEN-072, OPS-005, OPS-006, SEC-018)

Status: accepted, 2026-12-01

## Context

A Hub's durable state lives in three places:

- **Postgres** holds everything that decides or records something: devices and their state
  history, leases and their fencing tokens, the session queue, sessions, audit events, users,
  memberships, API keys, OAuth grants, Node credentials and certificate pins, enrollment tokens,
  webhooks and their outbox, pools, teams, healing data and settings. Secrets in it are hashed
  (keys, Node credentials, tokens) or sealed with `XENON_SECRETS_KEY` (an organisation's AI
  provider key and SSO client secret, ADR-0043, ADR-0044).
- **The artifact bucket** (ADR-0012) holds recordings, logs, screenshots, HARs and app builds
  under `orgs/<org>/artifacts/<id>`. Each object has an `artifacts` row; the row is the only way
  to reach it.
- **The Hub's environment**: `XENON_SECRETS_KEY`, `XENON_STREAM_TOKEN_SECRET`, the Node listener's
  TLS certificate and key, the database and object-store passwords, and, for the bundled MinIO,
  `MINIO_KMS_SECRET_KEY`, without which MinIO's own data directory cannot be decrypted.

The Hub keeps nothing else: its process memory (stream relay, rate limits, live-event pollers)
is rebuilt at start, and a Node's own state (its credential and the newest fencing token per
device) lives on the Node.

Until now the deployment guide said "nightly `pg_dump`" and nothing tested that a dump restores
into a working Hub. Hub HA and database failover (OPS-007, OPS-008) are separate: they keep a Hub
running through a failure, while this ADR is about getting one back after losing it.

## Decision

### What is backed up, and how

| State           | How                                                                                                                                     | Restores                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Postgres        | `scripts/backup/xenon-backup.sh`: a custom-format `pg_dump` on a schedule, verified, checksummed, pruned, optionally copied to S3       | whole, with `scripts/backup/xenon-restore.sh`   |
| Artifact bucket | the object store's own tools: bucket versioning plus replication (S3), or `mc mirror` to a second location (MinIO); not copied by Xenon | by the same tools                               |
| Secrets         | the operator's secrets manager, once, and again on every rotation                                                                       | by putting the same values back in the env file |
| Node state      | not backed up                                                                                                                           | a Node that cannot reconnect is re-enrolled     |

Logical dumps, not volume snapshots or WAL archiving: a dump restores into any Postgres of the
same or a newer major version, is checked by reading it back (`pg_restore --list`), and needs
nothing from the database host except Docker or the client tools. A Xenon database is small
compared with its artifacts, so a dump every hour is cheap. Point-in-time recovery (WAL
archiving, pgBackRest) remains the operator's choice for a lower RPO and is not shipped.

The tools run the Postgres client inside the database's own container (`--compose` or
`--container`), because neither supported deployment puts `pg_dump` on the host and the
container's tools always match the server. A host with client tools can use them instead
(standard `PG*` variables). Passwords never go on a command line.

The backup writes to a hidden partial file, checks that `pg_restore` can read it and that it
holds the Xenon tables, then renames it with a `.sha256` and a `.meta` (time, database, newest
migration, server version, size). Old dumps are pruned only after a new one is verified, and the
newest `--keep-min` are never pruned. A `--status-file` writes
`xenon_backup_last_success_timestamp_seconds` for node_exporter's textfile collector, so a
backup that stopped is an alert, not a surprise during an outage.

### What a restore restores

A restore is whole and into an empty database: schema, data, triggers and sequences in one
transaction, owned by the target's role (`--no-owner --no-acl`). It is never data-only and never
merged into a live database: the audit trail's append-only trigger, the `device_events` trigger
and the webhook outbox function are part of the schema, and a merge would mix two histories. The
restore refuses a database that already has tables. The Hub's entrypoint then applies any newer
migrations, so a dump from an older release restores into a newer Hub; the reverse is not
supported (migrations are not reversible).

**Fencing tokens are moved forward.** `device_leases.fencing_token` comes from a Postgres
sequence, and each Node persists the newest token it has seen per device and refuses anything
older (ADR-0004). A dump rewinds both the sequence and the leases to the time it was taken; every
lease granted after that had a higher token. Without a correction the restored Hub's new leases on
those devices would be refused as `stale_fencing_token`, and so would the cleanup it sends when a
restored lease ends (cleanup fences on the device's highest lease token), so the device would be
quarantined and stay there. The restore therefore adds `max(last_value, max(fencing_token)) +
1,000,000,000` (`--fencing-gap`) to every restored lease's token, keeping their order, and moves
the sequence past the result. Tokens are 64-bit integers (`bigint` in the Hub, `u64` on the Node),
and no route takes one from a client (an allocated session's answer only shows it), so the shift
breaks nothing outside the Hub and Nodes.

Everything else in the database comes back as it was at the dump. What that means:

- **Leases and devices.** Ownership leases live at the dump expire at the Hub's sweep once past
  their expiry, and their devices go through cleanup (ADR-0013) under the shifted tokens.
  Reservations still in date stand. Sessions running at the time of the loss are gone; their
  clients see errors. Nothing in the dump says which devices were used after it, so the restore
  marks **every** device as owing a cleanup (`cleanup_id` set, SEC-009); no lease is granted on
  one until it is clean. The Hub's cleanup sweep moves a free or reserved device that owes one
  into `CLEANUP` through the state machine (`CLEANUP_REQUIRED`, which now also leaves
  `RESERVED`; a cleaned reserved device returns to its reservation), and every other state gets
  there on its way back (a lease's end, leaving maintenance or quarantine). The lab is usable
  again device by device, as each Node reconnects and cleans; a device whose Node never returns
  stays out of use.
- **Revocations made after the dump are undone.** A key, user, OAuth grant, sign-in session or
  enrollment token revoked or disabled after the dump is valid again; one created after it is
  gone. The audit trail for that window is lost from the database (the SIEM's copy from the audit
  export, SEC-016, is the record). The runbook replays revocations from that copy.
- **Nodes.** Credentials and certificate pins are in Postgres, so a Node enrolled before the dump
  reconnects on its own. A Node enrolled or re-enrolled after it is unknown (or holds a credential
  the database does not) and must be re-enrolled with a new token. A pin first taken after the
  dump is taken again at the Node's next mutual-TLS connection.
- **Webhooks.** Deliveries queued after the dump are lost; ones pending in it may be sent again.
  Receivers already have to tolerate repeats (ADR-0028).
- **Artifacts.** A dump's rows all have their objects in a bucket copy that finished after the
  dump. With a daily copy and hourly dumps, restoring the newest dump against the last copy leaves
  the rows of artifacts uploaded in between without objects; the runbook has the operator choose
  between an older dump and those missing objects (replication avoids the choice). Objects
  uploaded after the dump become orphans: harmless, invisible, removable by hand. A row whose
  object is missing still lists, but its presigned download fails; nothing else depends on it.

### Secrets

`XENON_SECRETS_KEY` must be restored with the database: without the same value (or a rotation
list that contains it) every organisation's AI key and SSO client secret is unreadable and must be
entered again, and SSO sign-in stops until an admin with a password does so. The same is true of
`MINIO_KMS_SECRET_KEY` for a MinIO data directory restored from a volume backup. A lost
`XENON_STREAM_TOKEN_SECRET` only ends share links, stream tokens and WebDriver URLs, which are
re-issued. The Node listener's certificate can be re-issued by the same CA without touching
Nodes.

### Targets

Recovery point: the backup interval for the database (hourly by default in the runbook, so at most
an hour), and the bucket copy's interval for artifacts (continuous with replication, else daily).
Recovery time: about an hour for one host with a dump and secrets at hand, dominated by
provisioning, not by the restore (the drill's backup and restore of a seeded database take
seconds; a production-sized database has not been measured).

### Tested

`scripts/backup/after-restore.sql` is the one statement of the post-restore fix (tokens, sequence,
owed cleanups): `xenon-restore.sh` runs it, and the Hub's device-cleanup Postgres suite runs the
same file against `FakeNode` to prove that a free device is cleaned before it is granted, a
reserved one returns to its reservation, and a lease the Node has outlived (it saw 50 newer
tokens) ends with a cleanup the Node accepts, followed by a lease it accepts too.

`scripts/backup/restore-drill.sh` runs in CI (the `postgres-suites` job): it seeds a migrated
database through the Hub's own admin CLI and SQL, backs it up with the shipped script, restores it
into a second, fresh Postgres, and checks that every table's row count matches, `prisma migrate
deploy` has nothing to apply, `audit_events` refuses an `UPDATE`, a Node's credential and pin
survived, every lease token and the sequence moved past the dump's maximum, a restore over a populated database
is refused, pruning keeps the newest dumps, and a production-mode Hub starts on the restored
database and accepts an API key minted before the backup.

## Consequences

- An operator has one supported way to back up and restore a Hub, and CI proves it still works
  with every migration.
- The bucket is not backed up by Xenon. The guides give the commands, but a mirror's restore is
  not drilled.
- The Hub does not report the age of the last backup: the backup runs outside it, and Postgres
  has no record of a dump. Alerting is through the textfile metric or the scheduler's exit status.
  Showing it in `lab/health` would need the backup to write a row, a follow-up.
- A restore undoes revocations made after the dump; the runbook's replay step is manual.
- Every device is cleaned once after a restore, also those nobody used: a restore costs each
  phone one cleanup round, and a device whose cleanup fails is quarantined as after any session.
- The token shift and the owed cleanups are tested against `FakeNode`, which applies the Node's
  fencing rule, in the Hub's Postgres suite; not yet against a real Node and phone.
- No point-in-time recovery, no encrypted dumps (the files are as sensitive as the database and
  rely on the directory's permissions and the bucket's encryption), no restore of a single
  organisation.
