#!/usr/bin/env bash
# Back up a Xenon Hub's Postgres database (ADR-0050, docs/backup-and-restore.md).
#
# Writes a verified custom-format pg_dump, its SHA-256 and a small metadata file into --dir,
# optionally copies them to S3, prunes old dumps, and optionally writes a Prometheus textfile
# for alerting on a backup that is too old. Run it from cron or launchd; a non-zero exit means
# no new backup was made.
#
#   xenon-backup.sh --dir /backups/xenon --compose /opt/xenon/compose.yml [--env-file .env]
#   xenon-backup.sh --dir /backups/xenon --container xenon-postgres-1
#   PGHOST=db PGUSER=xenon PGPASSWORD=... xenon-backup.sh --dir /backups/xenon   # host pg_dump
#
# Options:
#   --dir DIR             where dumps are kept (or XENON_BACKUP_DIR); created mode 0700
#   --compose FILE        run pg_dump in the compose file's Postgres service
#   --env-file FILE       the compose file's env file
#   --service NAME        the Postgres service in the compose file (default postgres)
#   --container NAME      run pg_dump in this running container
#   --user NAME           Postgres role (default $PGUSER or xenon)
#   --database NAME       database (default $PGDATABASE or xenon)
#   --keep-days N         delete dumps more than N days old (default 14) ...
#   --keep-min N          ... but always keep the newest N (default 7)
#   --s3 URI              also copy to s3://bucket/prefix with the aws CLI (credentials and
#                         AWS_ENDPOINT_URL from its usual environment/profile, never arguments)
#   --status-file FILE    write Prometheus textfile metrics (node_exporter textfile collector)
#
# The dump holds hashed credentials, sealed secrets, people's emails and the audit trail: keep
# the directory and the bucket as private as the database itself.
set -euo pipefail
XENON_BACKUP_TOOL=backup
# shellcheck source=lib.sh
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"

DIR=${XENON_BACKUP_DIR:-}
COMPOSE=""
ENV_FILE=""
SERVICE=postgres
PG_CONTAINER=""
PG_USER=${PGUSER:-xenon}
PG_DATABASE=${PGDATABASE:-xenon}
KEEP_DAYS=14
KEEP_MIN=7
S3_URI=""
STATUS_FILE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR=$2; shift 2 ;;
    --compose) COMPOSE=$2; shift 2 ;;
    --env-file) ENV_FILE=$2; shift 2 ;;
    --service) SERVICE=$2; shift 2 ;;
    --container) PG_CONTAINER=$2; shift 2 ;;
    --user) PG_USER=$2; shift 2 ;;
    --database) PG_DATABASE=$2; shift 2 ;;
    --keep-days) KEEP_DAYS=$2; shift 2 ;;
    --keep-min) KEEP_MIN=$2; shift 2 ;;
    --s3) S3_URI=${2%/}; shift 2 ;;
    --status-file) STATUS_FILE=$2; shift 2 ;;
    -h | --help) sed -n '2,32p' "$0"; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

[ -n "$DIR" ] || die "--dir is required"
case "$KEEP_DAYS$KEEP_MIN" in *[!0-9]*) die "--keep-days and --keep-min take whole numbers" ;; esac
[ "$KEEP_MIN" -ge 1 ] || die "--keep-min must be at least 1"
case "$S3_URI" in "" | s3://?*) ;; *) die "--s3 must be s3://bucket[/prefix]" ;; esac
if [ -n "$COMPOSE" ]; then
  [ -z "$PG_CONTAINER" ] || die "--compose and --container are exclusive"
  PG_CONTAINER=$(resolve_compose_container "$COMPOSE" "$ENV_FILE" "$SERVICE")
fi
export PG_CONTAINER PG_USER

umask 077
mkdir -p "$DIR"
chmod 700 "$DIR"

# One backup at a time: a slow dump must not be overlapped by the next scheduled one. The lock
# holds the owner's PID, so a run killed outright (reboot, OOM) does not block every later one.
LOCK="$DIR/.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  owner=$(cat "$LOCK/pid" 2>/dev/null || true)
  if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
    die "another backup (pid $owner) is running"
  fi
  log "removing a stale lock left by pid ${owner:-unknown}"
  rm -rf "$LOCK"
  mkdir "$LOCK" 2>/dev/null || die "could not take $LOCK"
fi
echo $$ >"$LOCK/pid"
# Partial dumps of runs that were killed before their own cleanup.
find "$DIR" -maxdepth 1 -type f -name '.xenon-*.dump.partial' -exec rm -f {} +
PARTIAL=""
cleanup() {
  [ -z "$PARTIAL" ] || rm -f "$PARTIAL"
  rm -rf "$LOCK"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
NAME="xenon-$STAMP.dump"
PARTIAL="$DIR/.$NAME.partial"

log "dumping database $PG_DATABASE"
# Custom format: compressed, restorable selectively, and verifiable with pg_restore --list.
pg_tool pg_dump -Fc -U "$PG_USER" -d "$PG_DATABASE" >"$PARTIAL"

# A dump that pg_restore cannot read, or that is not a Xenon database, is not a backup.
LISTING=$(pg_tool pg_restore --list <"$PARTIAL") || die "pg_restore cannot read the new dump"
for table in _prisma_migrations device_leases audit_events api_keys nodes; do
  grep -q "TABLE DATA public $table " <<<"$LISTING" ||
    die "the dump has no data for table $table: is $PG_DATABASE a Xenon database?"
done

MIGRATION=$(psql_value "$PG_DATABASE" \
  "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name DESC LIMIT 1")
SERVER=$(psql_value "$PG_DATABASE" "SHOW server_version")
BYTES=$(wc -c <"$PARTIAL" | tr -d ' ')
SUM=$(sha256_of "$PARTIAL")

printf '%s  %s\n' "$SUM" "$NAME" >"$DIR/$NAME.sha256"
{
  echo "created_at=$STAMP"
  echo "database=$PG_DATABASE"
  echo "migration=$MIGRATION"
  echo "server_version=$SERVER"
  echo "bytes=$BYTES"
} >"$DIR/$NAME.meta"
mv "$PARTIAL" "$DIR/$NAME"
PARTIAL=""
log "wrote $DIR/$NAME ($BYTES bytes, migration $MIGRATION)"

if [ -n "$S3_URI" ]; then
  command -v aws >/dev/null 2>&1 || die "--s3 needs the aws CLI; $DIR/$NAME was kept locally"
  for f in "$NAME" "$NAME.sha256" "$NAME.meta"; do
    aws s3 cp --only-show-errors --sse AES256 "$DIR/$f" "$S3_URI/$f" ||
      die "upload of $f to $S3_URI failed; $DIR/$NAME was kept locally"
  done
  log "copied to $S3_URI/$NAME"
fi

# Prune only now that a verified dump exists, and never the newest KEEP_MIN. Age is in whole
# minutes (find's -mtime rounds down to days, keeping files a day longer than asked). awk, not
# head: under pipefail, head closing the pipe early can fail the whole line.
KEEP=$(cd "$DIR" && ls -1 | grep -E '^xenon-.*\.dump$' | sort -r | awk -v n="$KEEP_MIN" 'NR <= n')
find "$DIR" -maxdepth 1 -type f -name 'xenon-*.dump' -mmin +$((KEEP_DAYS * 1440)) -print |
  while IFS= read -r old; do
    base=$(basename "$old")
    if grep -qxF "$base" <<<"$KEEP"; then continue; fi
    rm -f "$old" "$old.sha256" "$old.meta"
    log "pruned $base"
  done

if [ -n "$STATUS_FILE" ]; then
  tmp="$STATUS_FILE.$$"
  {
    echo '# HELP xenon_backup_last_success_timestamp_seconds When the newest verified Hub database backup finished.'
    echo '# TYPE xenon_backup_last_success_timestamp_seconds gauge'
    echo "xenon_backup_last_success_timestamp_seconds $(date -u +%s)"
    echo '# HELP xenon_backup_last_size_bytes Size of the newest Hub database backup.'
    echo '# TYPE xenon_backup_last_size_bytes gauge'
    echo "xenon_backup_last_size_bytes $BYTES"
  } >"$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$STATUS_FILE"
fi
