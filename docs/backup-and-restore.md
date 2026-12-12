# Back up and restore a Xenon Hub

The runbook for ADR-0050. It covers the two supported deployments: `docker/docker-compose.yml` on
one machine (`docs/deployment-single-mac-mini.md`) and the production compose file of
`docs/deployment-enterprise-mac-mini.md` (`/opt/xenon/compose.yml`). Commands below use the
enterprise paths, with the repository checked out at `/opt/xenon/src`; for the single Mac mini, use `docker/docker-compose.yml` with
`--env-file docker/.env`, run from the repository checkout.

## Targets

| Target                    | Value                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| Recovery point, database  | the backup interval: **1 hour** with the schedule below                                    |
| Recovery point, artifacts | continuous with bucket replication; otherwise the copy's interval (daily below)            |
| Recovery time             | **about 1 hour** on one host with the dump and the secrets at hand; most of it is the host |

The restore itself takes seconds for the database sizes the drill uses; time it on a copy of your
own database at the first drill and write the figure down here for your install.

## What you need to keep

| What                                                 | Where it lives                    | Without it                                                                                                                                                                       |
| ---------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database dumps                                       | `/backups/xenon` (and S3)         | no recovery                                                                                                                                                                      |
| `XENON_SECRETS_KEY`                                  | secrets manager                   | AI keys and SSO client secrets must be entered again; SSO sign-in is down until they are; authenticator-app codes stop working (recovery codes still sign in; `admin reset-mfa`) |
| `MINIO_KMS_SECRET_KEY`                               | secrets manager, apart from dumps | a MinIO data directory or volume snapshot cannot be read                                                                                                                         |
| `XENON_STREAM_TOKEN_SECRET`                          | secrets manager                   | share links, stream tokens and WebDriver URLs stop working (they are re-issued)                                                                                                  |
| `DB_PASSWORD`, `MINIO_ROOT_PASSWORD`                 | secrets manager                   | set new ones                                                                                                                                                                     |
| Node listener certificate and key (`/opt/xenon/tls`) | your CA                           | re-issue from the same CA; Nodes need nothing                                                                                                                                    |
| Artifact bucket                                      | its own copy, below               | recordings, logs and app builds are gone; their rows remain                                                                                                                      |

Node machines are not backed up: a Node enrolled before the dump reconnects on its own, and any
other Node is re-enrolled.

## Set up backups

### The database

`scripts/backup/xenon-backup.sh` dumps the database inside its own container, verifies the dump,
writes a checksum and metadata file beside it, and prunes old dumps (14 days, never fewer than the
newest 7). Run it once by hand first:

```bash
sudo mkdir -p /backups/xenon && sudo chown xenon /backups/xenon
/opt/xenon/src/scripts/backup/xenon-backup.sh --dir /backups/xenon \
  --compose /opt/xenon/compose.yml --env-file /opt/xenon/.env
ls -l /backups/xenon
```

Then every hour. On a Linux host, the `xenon` user's crontab (`crontab -e`):

```cron
17 * * * * /opt/xenon/src/scripts/backup/xenon-backup.sh --dir /backups/xenon --compose /opt/xenon/compose.yml --env-file /opt/xenon/.env --status-file /var/lib/node_exporter/textfile/xenon_backup.prom >>/var/log/xenon-backup.log 2>&1
```

On a Mac, a launchd agent for the user that runs Docker or Colima,
`~/Library/LaunchAgents/dev.xenon.backup.plist` (load it with
`launchctl load ~/Library/LaunchAgents/dev.xenon.backup.plist`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.xenon.backup</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/xenon/xenon-lab/scripts/backup/xenon-backup.sh</string>
    <string>--dir</string><string>/Users/xenon/backups/xenon</string>
    <string>--compose</string><string>/Users/xenon/xenon-lab/docker/docker-compose.yml</string>
    <string>--env-file</string><string>/Users/xenon/xenon-lab/docker/.env</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>StartInterval</key><integer>3600</integer>
  <key>StandardOutPath</key><string>/Users/xenon/backups/backup.log</string>
  <key>StandardErrorPath</key><string>/Users/xenon/backups/backup.log</string>
</dict>
</plist>
```

Keep a copy off the machine. Either add `--s3 s3://your-backup-bucket/xenon` (the `aws` CLI with
its own credentials; for a non-AWS store set `AWS_ENDPOINT_URL`), or copy `/backups/xenon` with
your usual backup agent. Give the off-site bucket versioning and an object lock or lifecycle rule
of its own, so a compromised Hub host cannot delete its history.

The dumps hold the audit trail, people's emails and hashed credentials: keep the directory mode
0700 (the script sets it) and the bucket private and encrypted.

**Alert when backups stop.** With `--status-file` on a host that runs node_exporter's textfile
collector, alert on:

```promql
time() - xenon_backup_last_success_timestamp_seconds > 2 * 3600
```

Without Prometheus, have cron or your scheduler mail a non-zero exit. The Hub itself does not know
when the last backup ran.

### The artifact bucket

A dump's artifact rows all have their objects in a bucket copy that **finished after** the dump
was taken. With hourly dumps and a daily copy, the newest dump is usually newer than the copy: when
the bucket is lost too, restore the newest dump taken before the copy finished (losing the hours
since), or restore the newest dump and accept that artifacts uploaded after the copy list but do
not download. Bucket replication removes the choice.

- **AWS S3 or a store with versioning and replication:** turn on bucket versioning, a lifecycle
  rule that expires non-current versions after your retention, and replication to a bucket in
  another region or account. Nothing else is needed.
- **The bundled MinIO:** copy the bucket daily to a second disk or store, without deleting what
  the Hub deleted (so a restore never lacks an object a dump still names):

  ```bash
  AWS_ACCESS_KEY_ID=xenon AWS_SECRET_ACCESS_KEY="$MINIO_ROOT_PASSWORD" \
    aws s3 sync s3://xenon-artifacts /backups/xenon-artifacts --endpoint-url http://127.0.0.1:9000
  ```

  A snapshot of the `minio-data` volume also works, but it is encrypted with
  `MINIO_KMS_SECRET_KEY`: keep that key with the backup's records, not on the same disk.

### The secrets

Put every value in the table above into the secrets manager when you create it and again when you
rotate it. A restore with a different `XENON_SECRETS_KEY` works, but every organisation's AI key
and SSO client secret has to be entered again, and no one's authenticator app (two-step sign-in,
ADR-0052) works any more: people sign in with a recovery code, which is hashed rather than sealed,
or an admin clears their factor with `admin reset-mfa --email`, and they set it up again.

## Restore

Use this when the database is lost or corrupt, or when moving the Hub to a new host. Write down
the time the dump was taken (its name is UTC: `xenon-20261201T021700Z.dump`); call it **T**.

1. **Stop the Hub** so nothing writes while you work:

   ```bash
   cd /opt/xenon
   docker compose -f compose.yml --env-file .env stop hub   # the service is `xenon` in docker/docker-compose.yml
   ```

2. **Put the secrets back** in `/opt/xenon/.env` (mode 0600), the same values as before the loss.

3. **Give Postgres an empty database.** The restore refuses one that has tables. On a new host,
   the first start creates it. On the old host, remove the database volume first (this deletes
   what is in it; make sure it is the broken one):

   ```bash
   docker compose -f compose.yml --env-file .env rm -sf postgres
   docker volume ls | grep pg-data          # xenon_pg-data; docker_xenon-pg-data on a single Mac mini
   docker volume rm xenon_pg-data
   docker compose -f compose.yml --env-file .env up -d postgres
   ```

4. **Restore the dump.** Copy the dump and its `.sha256` from the off-site copy if the local one
   is gone. The script checks the checksum, restores in one transaction, then runs `after-restore.sql`:
   every lease's fencing token and the token sequence move forward so Nodes accept the Hub's
   commands, and every device is marked as owing a cleanup:

   ```bash
   /opt/xenon/src/scripts/backup/xenon-restore.sh /backups/xenon/xenon-20261201T021700Z.dump \
     --compose /opt/xenon/compose.yml --env-file /opt/xenon/.env
   ```

5. **Restore the bucket** if it was lost too (and pick the dump in step 4 by the rule in "The
   artifact bucket" above). For MinIO, start it with the same
   `MINIO_KMS_SECRET_KEY`, then copy the objects back, encrypted as the Hub expects:

   ```bash
   docker compose -f compose.yml --env-file .env up -d minio
   AWS_ACCESS_KEY_ID=xenon AWS_SECRET_ACCESS_KEY="$MINIO_ROOT_PASSWORD" \
     aws s3 sync /backups/xenon-artifacts s3://xenon-artifacts --sse AES256 \
     --endpoint-url http://127.0.0.1:9000
   ```

   (Create the bucket first if the Hub has not: `aws s3 mb s3://xenon-artifacts --endpoint-url ...`.)
   For S3, fail over to the replica or restore versions with your provider's tools.

6. **Start the Hub.** Its entrypoint applies any migrations newer than the dump:

   ```bash
   docker compose -f compose.yml --env-file .env up -d
   docker compose -f compose.yml logs -f hub      # migrations, then listening
   ```

7. **Check it.**
   - `curl -fsS https://xenon.corp.example/xenon/health` answers.
   - Sign in; the Devices and Nodes pages list what you expect. Nodes reconnect within a minute or
     two (they retry on their own).
   - Open a recent recording older than **T**: it downloads.
   - Every device goes through one cleanup as its Node reconnects (the restore marked them all,
     since any may have been used after **T**); none is handed out before. Watch the Devices
     page: devices pass through Cleanup to Available (or Reserved). A device that ends in
     Quarantined failed its cleanup: check it as after any failed cleanup.

8. **Undo what the restore brought back.** Everything after **T** is gone from the database,
   including revocations. From the audit export in your SIEM (SEC-016) for the window from **T** to
   the loss, redo every `api_key.revoke`, `member.remove`, `oauth.grant_revoke` and
   `node_enrollment_token.revoke`, and any other access you took away (a role lowered, a user
   disabled). If you cannot tell what happened in that window, revoke and
   re-issue the API keys used by automation, and revoke outstanding Node enrollment tokens.
   Rotating `XENON_STREAM_TOKEN_SECRET` ends every share link and WebDriver URL issued before.

9. **Re-enroll Nodes that do not come back.** A Node enrolled or re-enrolled after **T** is unknown
   to the restored database: on the Nodes page, issue a new token and re-enroll it under the same
   name (`docs/node-install.md`).

10. Note the incident: **T**, when the restore finished, and what step 8 changed.

Restoring a dump into an older Hub than the one that wrote it is not supported: migrations only
go forward. The dump's `.meta` names its newest migration (`migration=`): use a Hub release whose
`packages/core/prisma/migrations/` contains that directory.

## Drill

`scripts/backup/restore-drill.sh` runs on every CI build. It backs up a seeded database with
`xenon-backup.sh`, restores it into a fresh Postgres with `xenon-restore.sh`, and checks row
counts, migrations, the audit trail's append-only trigger, Node credentials and pins, the fencing
sequence and pruning, then starts a production Hub on the restored database and calls it with an
API key minted before the backup. To run it yourself (needs Docker):

```bash
pnpm install && pnpm --filter @xenon-device-management/core build && pnpm --filter @xenon-device-management/hub build:server
scripts/backup/restore-drill.sh
```

Once a month, also restore your real newest dump into a scratch Postgres and a scratch Hub (not
the live one), download one artifact, and record how long it took. That is the only test of your
own dumps, secrets and bucket copy.
