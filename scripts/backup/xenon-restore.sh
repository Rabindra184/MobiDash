#!/usr/bin/env bash
# Restore a Xenon Hub database from a xenon-backup.sh dump (ADR-0050, docs/backup-and-restore.md).
#
# Restores into an EMPTY database only (a fresh Postgres, or a dropped and recreated database),
# whole: schema, data, triggers and sequences together, in one transaction. Then
# after-restore.sql moves every restored lease's fencing token, and the sequence, far past
# anything the dump knew (Nodes refuse tokens older than the newest they saw), and marks every
# device as owing a cleanup (any may have been used after the dump). Start the Hub afterwards;
# its entrypoint applies any newer migrations and its cleanup sweep wipes each device.
#
#   xenon-restore.sh /backups/xenon/xenon-20261201T020000Z.dump --compose /opt/xenon/compose.yml
#   xenon-restore.sh FILE --container NAME
#   PGHOST=... PGUSER=... xenon-restore.sh FILE              # host pg_restore and psql
#
# Options:
#   --compose FILE / --env-file FILE / --service NAME / --container NAME / --user / --database
#                         as for xenon-backup.sh
#   --fencing-gap N       how far past the restored maximum the fencing tokens move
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

# Shift every restored lease's fencing token and the sequence past anything Nodes have seen,
# and mark every device as owing a cleanup: after-restore.sql says why. One transaction.
AFTER="$(cd "$(dirname "$0")" && pwd)/after-restore.sql"
if ! FENCING=$(pg_tool psql -X -q -t -A -v ON_ERROR_STOP=1 -v gap="$GAP" \
  -U "$PG_USER" -d "$PG_DATABASE" <"$AFTER"); then
  log "the data is restored, but $AFTER did NOT run. Before starting the Hub, run it once in"
  log "database $PG_DATABASE (psql -v gap=$GAP -f $AFTER), or Nodes will refuse its leases"
  log "and devices used after the dump will not be cleaned."
  exit 1
fi
log "fencing tokens shifted (sequence at $(printf '%s' "$FENCING" | tr -d '[:space:]')); every device owes a cleanup"

log "restored. Next: start the Hub (it applies newer migrations), then follow the runbook's"
log "after-restore checks: revocations made since the backup, Nodes enrolled since it."
