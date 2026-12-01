# Shared by xenon-backup.sh, xenon-restore.sh and restore-drill.sh (ADR-0050). Sourced, not run.
# Portable to macOS bash 3.2 and BSD tools: no `date -d`, no `sha256sum` assumption, no arrays of
# options from the environment.

log() { printf '[xenon-%s] %s\n' "${XENON_BACKUP_TOOL:-backup}" "$*" >&2; }
die() {
  log "error: $*"
  exit 1
}

# SHA-256 of a file, hex, on GNU and BSD alike.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Where the Postgres client tools run. Exactly one of:
#   PG_CONTAINER  a running container with the server's own tools (docker exec -i); the
#                 compose and Mac mini installs have no pg_dump on the host, and the container's
#                 tools always match the server's major version.
#   (unset)       the host's pg_dump/pg_restore/psql, connecting with the standard libpq
#                 variables (PGHOST, PGPORT, PGUSER, PGDATABASE; password from PGPASSWORD or
#                 ~/.pgpass), never from an argument.
# PG_USER and PG_DATABASE name the role and database in both modes.
resolve_compose_container() {
  # $1 compose file, $2 env file (may be empty), $3 service
  local id
  if [ -n "$2" ]; then
    id=$(docker compose -f "$1" --env-file "$2" ps -q "$3") || die "docker compose ps failed"
  else
    id=$(docker compose -f "$1" ps -q "$3") || die "docker compose ps failed"
  fi
  [ -n "$id" ] || die "service '$3' of $1 is not running"
  printf '%s' "$id"
}

# Run a Postgres client tool with stdin passed through. The role and database are passed by
# the caller as -U/-d; nothing secret is ever on the command line.
pg_tool() {
  local tool=$1
  shift
  if [ -n "${PG_CONTAINER:-}" ]; then
    docker exec -i "$PG_CONTAINER" "$tool" "$@"
  else
    command -v "$tool" >/dev/null 2>&1 ||
      die "$tool not found: install the Postgres client of the server's major version, or use --container/--compose"
    "$tool" "$@"
  fi
}

psql_value() {
  # One value from one query, no headers. $1 database, $2 SQL.
  pg_tool psql -X -q -t -A -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$1" -c "$2"
}
