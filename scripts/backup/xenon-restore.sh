#!/usr/bin/env bash
# Restore a Xenon Hub database from a xenon-backup.sh dump (ADR-0050, docs/backup-and-restore.md).
#
# Restores into an EMPTY database only (a fresh Postgres, or a dropped and recreated database),
# whole: schema, data, triggers and sequences together, in one transaction. Then it moves the
# lease fencing-token sequence far past anything the dump knew, because Nodes remember the
# newest token they saw and refuse older ones. Start the Hub afterwards; its entrypoint applies
# any newer migrations.
#
#   xenon-restore.sh /backups/xenon/xenon-20261201T020000Z.dump --compose /opt/xenon/compose.yml
#   xenon-restore.sh FILE --container NAME
#   PGHOST=... PGUSER=... xenon-restore.sh FILE              # host pg_restore and psql
#
# Options:
#   --compose FILE / --env-file FILE / --service NAME / --container NAME / --user / --database
#                         as for xenon-backup.sh
#   --fencing-gap N       how far past the restored maximum the fencing sequence moves
#                         (default 1000000000: more leases than any lab grants between backups)
#   --skip-checksum       restore even without a matching FILE.sha256 beside the dump
set -euo pipefail
XENON_BACKUP_TOOL=restore
# shellcheck source=lib.sh
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"

FILE=""
COMPOSE=""
ENV_FILE=""
SERVICE=postgres
PG_CONTAINER=""
PG_USER=${PGUSER:-xenon}
PG_DATABASE=${PGDATABASE:-xenon}
GAP=1000000000
CHECKSUM=1

while [ $# -gt 0 ]; do
  case "$1" in
    --compose) COMPOSE=$2; shift 2 ;;
    --env-file) ENV_FILE=$2; shift 2 ;;
    --service) SERVICE=$2; shift 2 ;;
    --container) PG_CONTAINER=$2; shift 2 ;;
    --user) PG_USER=$2; shift 2 ;;
    --database) PG_DATABASE=$2; shift 2 ;;
    --fencing-gap) GAP=$2; shift 2 ;;
    --skip-checksum) CHECKSUM=0; shift ;;
    -h | --help) sed -n '2,22p' "$0"; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) [ -z "$FILE" ] || die "one dump file only"; FILE=$1; shift ;;
  esac
done

[ -n "$FILE" ] || die "name the dump file to restore"
[ -f "$FILE" ] || die "$FILE does not exist"
case "$GAP" in "" | *[!0-9]*) die "--fencing-gap takes a whole number" ;; esac
if [ -n "$COMPOSE" ]; then
  [ -z "$PG_CONTAINER" ] || die "--compose and --container are exclusive"
  PG_CONTAINER=$(resolve_compose_container "$COMPOSE" "$ENV_FILE" "$SERVICE")
fi
export PG_CONTAINER PG_USER

if [ "$CHECKSUM" = 1 ]; then
  [ -f "$FILE.sha256" ] || die "$FILE.sha256 is missing (copy it with the dump, or --skip-checksum)"
  want=$(awk '{print $1; exit}' "$FILE.sha256")
  [ "$(sha256_of "$FILE")" = "$want" ] || die "$FILE does not match $FILE.sha256"
  log "checksum matches"
fi
[ ! -f "$FILE.meta" ] || sed 's/^/  /' "$FILE.meta" >&2

# Never restore over a live schema: merging rows into an existing Hub database would mix two
# histories, and a data-only restore would skip the audit and device-event triggers' rules.
TABLES=$(psql_value "$PG_DATABASE" \
  "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')") ||
  die "cannot reach database $PG_DATABASE"
[ "$TABLES" = 0 ] || die "database $PG_DATABASE already has $TABLES tables: restore into an empty one \
(stop the Hub first, then drop and recreate the database, or use a fresh Postgres volume)"

log "restoring $FILE into $PG_DATABASE"
# --no-owner/--no-acl: the target's role owns everything, whatever the source's role was called.
pg_tool pg_restore --no-owner --no-acl --exit-on-error --single-transaction \
  -U "$PG_USER" -d "$PG_DATABASE" <"$FILE"

# Nodes persist the newest fencing token per device (ADR-0004) and refuse anything older.
# Leases granted after this dump was taken had tokens the restored sequence would hand out
# again, so every command to those devices would be refused as stale. Jump well past them.
FENCING_SQL="SELECT setval('device_leases_fencing_token_seq',
  GREATEST((SELECT last_value FROM device_leases_fencing_token_seq),
           COALESCE((SELECT max(fencing_token) FROM device_leases), 0)) + $GAP)"
if ! FENCING=$(psql_value "$PG_DATABASE" "$FENCING_SQL"); then
  log "the data is restored, but the fencing-token sequence was NOT moved. Before starting the"
  log "Hub, run this once in database $PG_DATABASE (psql), or Nodes will refuse its leases:"
  printf '%s;\n' "$FENCING_SQL" >&2
  exit 1
fi
log "fencing-token sequence moved to $FENCING"

log "restored. Next: start the Hub (it applies newer migrations), then follow the runbook's"
log "after-restore checks: revocations made since the backup, Nodes enrolled since it."
