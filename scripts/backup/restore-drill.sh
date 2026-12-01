#!/usr/bin/env bash
# Restore drill (ADR-0050): back up a seeded Hub database with xenon-backup.sh, restore it into a
# fresh Postgres with xenon-restore.sh, and prove the result is a working Hub, not just rows.
#
#   pnpm build && scripts/backup/restore-drill.sh
#
# Needs Docker and a built Hub (packages/hub/dist). Starts two throwaway Postgres containers of
# its own (removed on exit) and checks that:
#   - every table has the same row count after the restore,
#   - prisma migrate deploy has nothing left to apply,
#   - audit_events is still append-only (an UPDATE is refused),
#   - the Node's credential hash and certificate pin survived,
#   - every lease's fencing token, and the sequence, moved past every token the backup knew,
#   - the backup takes over a dead run's lock, deletes its partial dump, and prunes correctly,
#   - every device owes a cleanup, and the restored Hub opens it,
#   - the Hub starts in production mode against the restored database, answers /xenon/health,
#     and accepts an API key minted before the backup, listing the seeded device.
# XENON_DRILL_PG_IMAGE overrides the Postgres image (default postgres:16-alpine).
set -euo pipefail
XENON_BACKUP_TOOL=drill
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
# shellcheck source=lib.sh
. "$HERE/lib.sh"

IMAGE=${XENON_DRILL_PG_IMAGE:-postgres:16-alpine}
command -v docker >/dev/null 2>&1 || die "Docker is required"
[ -f "$ROOT/packages/hub/dist/index.js" ] || die "build the Hub first (pnpm build)"

RUN=drill-$$-$(date -u +%s)
SRC=xenon-$RUN-src
DST=xenon-$RUN-dst
WORK=$(mktemp -d "${TMPDIR:-/tmp}/xenon-drill.XXXXXX")
HUB_PID=""
cleanup() {
  [ -z "$HUB_PID" ] || kill "$HUB_PID" 2>/dev/null || true
  docker rm -f "$SRC" "$DST" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# A throwaway password, only for the drill's own loopback-bound containers.
PASS=$(openssl rand -hex 12)
start_pg() {
  docker run -d --name "$1" -e POSTGRES_USER=xenon -e POSTGRES_DB=xenon \
    -e POSTGRES_PASSWORD="$PASS" -p 127.0.0.1::5432 "$IMAGE" >/dev/null
}
wait_pg() {
  local i
  for i in $(seq 1 60); do
    # pg_isready alone answers during the image's init restart; a query on TCP does not.
    if docker exec "$1" psql -h 127.0.0.1 -U xenon -d xenon -Atc 'SELECT 1' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  die "Postgres in $1 did not start"
}
url_of() {
  local port
  port=$(docker port "$1" 5432/tcp | head -n1 | sed 's/.*://')
  printf 'postgresql://xenon:%s@127.0.0.1:%s/xenon' "$PASS" "$port"
}
q() { PG_CONTAINER=$1 PG_USER=xenon psql_value xenon "$2"; }

log "starting source and target Postgres ($IMAGE)"
start_pg "$SRC"
start_pg "$DST"
wait_pg "$SRC"
wait_pg "$DST"
SRC_URL=$(url_of "$SRC")
DST_URL=$(url_of "$DST")

log "migrating and seeding the source"
(cd "$ROOT/packages/core" && DATABASE_URL=$SRC_URL npx prisma migrate deploy >/dev/null)
hub() { node "$ROOT/packages/hub/dist/index.js" "$@"; }
KEY=$(DATABASE_URL=$SRC_URL hub admin create-key --org org_default --role org_admin --name drill)
case "$KEY" in xk_*) ;; *) die "admin create-key printed no key" ;; esac
DATABASE_URL=$SRC_URL XENON_ADMIN_PASSWORD="drill-$PASS-pw" hub admin create-user \
  --email drill@example.invalid --org org_default --role org_admin --name Drill </dev/null >/dev/null
q "$SRC" "
  INSERT INTO nodes (id, name, credential_hash, certificate_sha256, certificate_pinned_at, status,
                     updated_at)
    VALUES ('node-drill', 'drill-node', 'drill-hash', repeat('ab', 32), now(), 'OFFLINE', now());
  INSERT INTO \"Device\" (udid, host, id, name, platform, \"updatedAt\", node_id,
                          lifecycle_state, connection_state)
    VALUES ('drill-udid', 'drill-host', 'dev-drill', 'Drill phone', 'android', now(), 'node-drill',
            'AVAILABLE', 'DISCONNECTED');
  INSERT INTO device_leases (id, device_id, kind, state, owner_type, owner_id, organization_id,
                             expires_at, released_at)
    SELECT 'lease-' || g, 'dev-drill', 'OWNERSHIP', 'RELEASED', 'drill', 'drill', 'org_default',
           now(), now() FROM generate_series(1, 5) g;" >/dev/null
SRC_MAX_FENCING=$(q "$SRC" "SELECT max(fencing_token) FROM device_leases")
[ "$(q "$SRC" "SELECT count(*) FROM audit_events")" -gt 0 ] || die "seeding wrote no audit events"

COUNT_SQL="SELECT string_agg(format('%s=%s', t, (xpath('/row/c/text()',
  query_to_xml(format('SELECT count(*) AS c FROM public.%I', t), false, true, '')))[1]::text), ' '
  ORDER BY t) FROM (SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public') s"
SRC_COUNTS=$(q "$SRC" "$COUNT_SQL")
grep -q 'audit_events=[1-9]' <<<"$SRC_COUNTS" || die "row counts unreadable: $SRC_COUNTS"

# Nine stale dumps from 2020: the backup keeps the newest seven files (its own and six of these)
# and prunes the three oldest, with their checksum and metadata files.
mkdir -p "$WORK/backups"
for d in 1 2 3 4 5 6 7 8 9; do
  for f in "xenon-2020010${d}T000000Z.dump" "xenon-2020010${d}T000000Z.dump.sha256"; do
    : >"$WORK/backups/$f"
    touch -t 202001010000 "$WORK/backups/$f"
  done
done

# What a backup killed outright leaves behind: a lock naming a dead process and a partial dump.
# The next backup must take over the lock and delete the partial file.
mkdir "$WORK/backups/.lock"
echo 2147483646 >"$WORK/backups/.lock/pid"
: >"$WORK/backups/.xenon-20200101T000000Z.dump.partial"

log "backing up"
"$HERE/xenon-backup.sh" --dir "$WORK/backups" --container "$SRC" --user xenon --database xenon \
  --keep-days 14 --keep-min 7 --status-file "$WORK/backup.prom"
DUMP=$(ls "$WORK"/backups/xenon-*.dump | grep -v '/xenon-2020')
[ "$(ls "$WORK"/backups/xenon-*.dump | wc -l | tr -d ' ')" = 7 ] || die "pruning kept the wrong number of dumps"
[ ! -e "$WORK/backups/xenon-20200103T000000Z.dump.sha256" ] || die "pruning left a checksum file behind"
[ -e "$WORK/backups/xenon-20200104T000000Z.dump" ] || die "pruning removed a dump it should keep"
[ ! -e "$WORK/backups/.lock" ] || die "the backup left its lock behind"
[ ! -e "$WORK/backups/.xenon-20200101T000000Z.dump.partial" ] || die "a stale partial dump was kept"
grep -q '^xenon_backup_last_success_timestamp_seconds ' "$WORK/backup.prom" ||
  die "no status metric written"

log "restoring into the fresh Postgres"
"$HERE/xenon-restore.sh" "$DUMP" --container "$DST" --user xenon --database xenon
# A second restore over the now-populated database must be refused, not merged.
if "$HERE/xenon-restore.sh" "$DUMP" --container "$DST" --user xenon --database xenon 2>/dev/null; then
  die "a restore into a non-empty database was not refused"
fi

log "checking the restored database"
MIGRATE=$(cd "$ROOT/packages/core" && DATABASE_URL=$DST_URL npx prisma migrate deploy 2>&1)
grep -q 'No pending migrations' <<<"$MIGRATE" || die "migrate deploy had work to do: $MIGRATE"
DST_COUNTS=$(q "$DST" "$COUNT_SQL")
[ "$SRC_COUNTS" = "$DST_COUNTS" ] || die "row counts differ:
  source: $SRC_COUNTS
  target: $DST_COUNTS"
if TAMPER=$(q "$DST" "UPDATE audit_events SET action = 'tampered'" 2>&1); then
  die "audit_events accepted an UPDATE after the restore"
fi
grep -q 'audit_events is append-only' <<<"$TAMPER" ||
  die "the UPDATE failed, but not because of the append-only trigger: $TAMPER"
[ "$(q "$DST" "SELECT credential_hash || '/' || certificate_sha256 FROM nodes WHERE id = 'node-drill'")" = \
  "drill-hash/$(printf 'ab%.0s' $(seq 1 32))" ] || die "the Node's credential or pin did not survive"
# Every restored lease's token must be above any the Node could have seen since the backup,
# or cleanup under it would be refused as stale.
MIN_RESTORED=$(q "$DST" "SELECT min(fencing_token) FROM device_leases")
[ "$MIN_RESTORED" -gt $((SRC_MAX_FENCING + 1000000)) ] ||
  die "restored lease tokens not shifted (lowest $MIN_RESTORED, backup's max $SRC_MAX_FENCING)"
[ "$(q "$DST" "SELECT count(DISTINCT fencing_token) FROM device_leases")" = 5 ] ||
  die "restored lease tokens are no longer distinct"
[ "$(q "$DST" "SELECT count(*) FROM \"Device\" WHERE cleanup_id IS NULL")" = 0 ] ||
  die "the restore left a device not owing a cleanup"
NEXT=$(q "$DST" "SELECT nextval('device_leases_fencing_token_seq')")
MAX_RESTORED=$(q "$DST" "SELECT max(fencing_token) FROM device_leases")
[ "$NEXT" -gt "$MAX_RESTORED" ] ||
  die "fencing sequence not advanced (next $NEXT, backup's max $SRC_MAX_FENCING)"

log "starting the Hub on the restored database"
HUB_PORT=$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
# Production mode and no XENON_API_KEY: the Hub starts only if a usable admin key or admin user
# came back with the restore.
env -u XENON_API_KEY DATABASE_URL="$DST_URL" NODE_ENV=production XENON_PORT="$HUB_PORT" \
  XENON_DB_PROVIDER=postgresql node "$ROOT/packages/hub/dist/index.js" >"$WORK/hub.log" 2>&1 &
HUB_PID=$!
ok=""
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$HUB_PORT/xenon/health" >/dev/null 2>&1; then ok=1; break; fi
  kill -0 "$HUB_PID" 2>/dev/null || break
  sleep 1
done
[ -n "$ok" ] || { tail -n 40 "$WORK/hub.log" >&2; die "the Hub did not become healthy"; }
# The key goes in a header from a file descriptor, never on curl's command line.
DEVICES=$(curl -fsS -H @- "http://127.0.0.1:$HUB_PORT/xenon/api/v1/devices" <<<"X-Xenon-API-Key: $KEY") ||
  die "the pre-backup API key was refused by the restored Hub"
grep -q 'drill-udid' <<<"$DEVICES" || die "the restored Hub does not list the seeded device"
# The restore marked the device as owing a cleanup; the Hub's sweep opens it (ADR-0050).
state=""
for _ in $(seq 1 30); do
  state=$(q "$DST" "SELECT lifecycle_state FROM \"Device\" WHERE id = 'dev-drill'")
  [ "$state" = CLEANUP ] && break
  sleep 1
done
[ "$state" = CLEANUP ] || die "the restored Hub did not open the owed cleanup (state $state)"

log "PASS: backup, restore, migrations, audit trigger, Node pin, fencing, owed cleanup, Hub start and API key"
