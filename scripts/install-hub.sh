#!/usr/bin/env bash
# Installs the Xenon Lab Hub with PostgreSQL and MinIO from published images, with Docker Compose.
#
#   curl -fsSL https://raw.githubusercontent.com/Rabindra184/xenon-lab/main/scripts/install-hub.sh | bash
#
# It puts docker-compose.yml and a mode 0600 .env of generated secrets in one directory
# (~/xenon-lab), starts the stack and prints the URL. Secrets are never printed or passed on a
# command line. Running it again upgrades: the compose file is replaced, the .env is kept.
#
# Written for bash 3.2 (macOS /bin/bash). Never add `set -x`: it would print the secrets.
set -euo pipefail
umask 077

REPO="Rabindra184/xenon-lab"
IMAGE_REPO="ghcr.io/rabindra184/xenon-lab/hub"

log() { printf 'xenon-lab install: %s\n' "$*" >&2; }
die() {
  printf 'xenon-lab install: error: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: install-hub.sh [options]

  --version TAG        release to install, e.g. v0.4.0 (default: the latest release)
  --dir DIR            where docker-compose.yml and .env live (default: ~/xenon-lab)
  --host NAME          host name or address that browsers and Nodes reach this machine by
                       (default: localhost, so only this machine can use it fully)
  --port N             Hub port (default 4723)
  --minio-port N       artifact storage port (default 9000)
  --project NAME       Docker Compose project name (default: xenon-lab)
  --image REF          Hub image to run instead of the release's published one
  --compose-file FILE  use this compose file instead of downloading the release's

Your own settings go in docker-compose.override.yml beside the installed compose file: it is
applied on every run. docker-compose.yml itself is replaced (the old one is kept as
docker-compose.yml.previous).
  --dry-run            print what would be done; writes, downloads and starts nothing
  -h, --help

--host, --port, --minio-port and --project are settings of the first install: afterwards they
are in the .env, which is never rewritten, so change them there.
USAGE
}

random_hex() { head -c "$1" /dev/urandom | od -An -v -tx1 | tr -d ' \n'; }

# The value of KEY in the .env (last one wins, as for compose), without quotes.
env_value() {
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | tr -d "\"'\r"
}

# Compose lets the caller's environment override the .env: a DB_PASSWORD left in a shell would
# silently replace the stored one, so none of the file's variables are passed through.
# $1 is the base compose file; naming one turns off Compose's own search for an override file.
compose() {
  local files
  files=(-f "$1")
  shift
  [ ! -f "$DIR/docker-compose.override.yml" ] || files+=(-f "$DIR/docker-compose.override.yml")
  env -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u XENON_HUB_IMAGE -u XENON_HUB_PORT -u MINIO_PORT \
    -u DB_PASSWORD -u XENON_API_KEY -u XENON_NODE_TOKEN -u NODE_ENV -u MINIO_ROOT_USER \
    -u MINIO_ROOT_PASSWORD -u MINIO_KMS_SECRET_KEY -u XENON_SECRETS_KEY \
    -u XENON_STREAM_TOKEN_SECRET -u XENON_PUBLIC_URL -u XENON_S3_PUBLIC_ENDPOINT \
    -u XENON_WEBHOOK_ALLOW_PRIVATE \
    docker compose --project-directory "$DIR" "${files[@]}" --env-file "$ENV_FILE" "$@"
}

# Something already answers on this port of this machine.
port_in_use() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

check_port() {
  case "$2" in
    '' | *[!0-9]*) die "$1 must be a number" ;;
  esac
  [ "$2" -ge 1 ] && [ "$2" -le 65535 ] || die "$1 must be between 1 and 65535"
}

check_word() {
  case "$2" in
    '' | -* | *[!a-zA-Z0-9._/:@-]*) die "$1 has characters it may not have" ;;
  esac
}

write_env() {
  local host="$HOST" tmp="$DIR/.env.new"
  # Hex only for the passwords: DB_PASSWORD is placed inside a connection URL.
  local api_key db_password minio_password kms_key secrets_key stream_secret
  api_key="$(random_hex 32)"
  db_password="$(random_hex 24)"
  minio_password="$(random_hex 24)"
  kms_key="$(head -c 32 /dev/urandom | base64 | tr -d '\n')"
  secrets_key="$(random_hex 32)"
  stream_secret="$(random_hex 32)"
  [ "${#api_key}" -eq 64 ] && [ "${#db_password}" -eq 48 ] && [ "${#stream_secret}" -eq 64 ] ||
    die "could not read random bytes"

  rm -f "$tmp"
  cat >"$tmp" <<EOF
# Written by scripts/install-hub.sh. Keep it private and back it up: without
# MINIO_KMS_SECRET_KEY the stored artifacts cannot be read, and without XENON_SECRETS_KEY the
# AI keys, SSO secrets and two-step sign-in factors the Hub stores cannot.
COMPOSE_PROJECT_NAME=$PROJECT
XENON_HUB_PORT=$PORT
MINIO_PORT=$MINIO_PORT_N
XENON_PUBLIC_URL=http://$host:$PORT
XENON_S3_PUBLIC_ENDPOINT=http://$host:$MINIO_PORT_N
NODE_ENV=production

# The bootstrap credential: sign in with it under "Use an API key instead".
XENON_API_KEY=$api_key
DB_PASSWORD=$db_password
MINIO_ROOT_PASSWORD=$minio_password
MINIO_KMS_SECRET_KEY=xenon-key:$kms_key
XENON_SECRETS_KEY=$secrets_key
XENON_STREAM_TOKEN_SECRET=$stream_secret
EOF
  mv "$tmp" "$ENV_FILE"
}

main() {
  local version="" compose_source="" image="" dry_run=0 host_set=0
  DIR="" HOST="localhost" PORT=4723 MINIO_PORT_N=9000 PROJECT="xenon-lab"

  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) dry_run=1 ;;
      -h | --help)
        usage
        return 0
        ;;
      --version | --dir | --host | --port | --minio-port | --project | --image | --compose-file)
        [ $# -ge 2 ] || die "$1 needs a value"
        case "$1" in
          --version) version="$2" ;;
          --dir) DIR="$2" ;;
          --host)
            HOST="$2"
            host_set=1
            ;;
          --port)
            PORT="$2"
            host_set=1
            ;;
          --minio-port)
            MINIO_PORT_N="$2"
            host_set=1
            ;;
          --project)
            PROJECT="$2"
            host_set=1
            ;;
          --image) image="$2" ;;
          --compose-file) compose_source="$2" ;;
        esac
        shift
        ;;
      *) die "unknown option: $1 (see --help)" ;;
    esac
    shift
  done

  if [ -z "$DIR" ]; then
    [ -n "${HOME:-}" ] || die "HOME is not set; pass --dir"
    DIR="$HOME/xenon-lab"
  fi
  ENV_FILE="$DIR/.env"
  check_port --port "$PORT"
  check_port --minio-port "$MINIO_PORT_N"
  [ "$PORT" != "$MINIO_PORT_N" ] || die "--port and --minio-port must differ"
  case "$HOST" in
    '' | *[!a-zA-Z0-9.:_\[\]-]*) die "--host is a host name or address, without http:// or a path" ;;
  esac
  # A bare IPv6 address needs brackets inside a URL; any other colon is a port, which would be
  # written into the URLs for good.
  case "$HOST" in
    \[*:*\]) ;;
    *\[* | *\]*) die "--host: brackets only go around an IPv6 address" ;;
    *:*:*)
      case "$HOST" in *[!0-9a-fA-F:.]*) die "--host is not an IPv6 address" ;; esac
      HOST="[$HOST]"
      ;;
    *:*) die "--host takes no port; use --port" ;;
  esac
  case "$PROJECT" in
    '' | [!a-z0-9]* | *[!a-z0-9_-]*) die "--project: lowercase letters, digits, - and _" ;;
  esac
  [ -z "$image" ] || check_word --image "$image"
  [ -z "$compose_source" ] || [ -f "$compose_source" ] || die "no such file: $compose_source"
  if [ -n "$version" ]; then
    case "$version" in
      v[0-9]*.[0-9]*.[0-9]*) check_word --version "$version" ;;
      *) die "--version is a release tag such as v0.4.0" ;;
    esac
    case "$version" in */* | *:* | *@*) die "--version is a release tag such as v0.4.0" ;; esac
  fi
  [ -f "$ENV_FILE" ] && [ "$host_set" -eq 1 ] &&
    log "keeping $ENV_FILE: --host, --port, --minio-port and --project are not applied"

  if [ "$dry_run" -eq 1 ]; then
    local release="${version:-the latest release}"
    log "dry run: nothing is written, downloaded or started"
    printf 'directory:    %s\n' "$DIR"
    if [ -n "$compose_source" ]; then
      printf 'compose file: copy of %s\n' "$compose_source"
    else
      printf 'compose file: from %s of %s\n' "$release" "$REPO"
    fi
    printf 'Hub image:    %s\n' "${image:-$IMAGE_REPO:<$release>}"
    if [ -f "$ENV_FILE" ]; then
      printf 'secrets:      kept, %s\n' "$ENV_FILE"
    else
      printf 'secrets:      generated into %s (mode 0600)\n' "$ENV_FILE"
      printf 'project:      %s\n' "$PROJECT"
      printf 'URL:          http://%s:%s/xenon/\n' "$HOST" "$PORT"
      printf 'storage:      http://%s:%s\n' "$HOST" "$MINIO_PORT_N"
    fi
    return 0
  fi

  command -v curl >/dev/null 2>&1 || die "curl is needed"
  command -v docker >/dev/null 2>&1 || die "Docker is needed: https://docs.docker.com/get-docker/"
  docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin is needed"
  docker info >/dev/null 2>&1 ||
    die "cannot talk to Docker: start it, or check that this user may use it"

  if [ -z "$version" ] && { [ -z "$compose_source" ] || [ -z "$image" ]; }; then
    local latest
    latest="$(curl -fsS -o /dev/null -w '%{redirect_url}' "https://github.com/$REPO/releases/latest")" ||
      die "cannot reach GitHub to find the latest release; pass --version"
    version="${latest##*/tag/}"
    case "$version" in
      v[0-9]*.[0-9]*.[0-9]*) check_word version "$version" ;;
      *) die "cannot tell the latest release; pass --version" ;;
    esac
  fi
  [ -n "$image" ] || image="$IMAGE_REPO:$version"

  mkdir -p "$DIR"
  DIR="$(cd "$DIR" && pwd)"
  ENV_FILE="$DIR/.env"

  # New secrets cannot open an existing database, so never generate them over one.
  if [ ! -f "$ENV_FILE" ] && docker volume inspect "${PROJECT}_xenon-pg-data" >/dev/null 2>&1; then
    die "the Docker volume ${PROJECT}_xenon-pg-data already holds a database, but $ENV_FILE is missing.
Put that install's .env back (or pass its --dir). To start a separate install, pass --project."
  fi

  # Checked now because these go into the .env, which is never rewritten.
  if [ ! -f "$ENV_FILE" ]; then
    ! port_in_use "$PORT" || die "port $PORT is in use; pass --port with a free one"
    ! port_in_use "$MINIO_PORT_N" || die "port $MINIO_PORT_N is in use; pass --minio-port"
  fi

  # Fetch and check the compose file before anything is written beside it.
  local next="$DIR/docker-compose.yml.new"
  if [ -n "$compose_source" ]; then
    cp "$compose_source" "$next"
  else
    log "downloading the compose file of $version"
    curl -fsSL -o "$next" "https://raw.githubusercontent.com/$REPO/$version/docker/docker-compose.yml" ||
      die "could not download the compose file of $version"
  fi
  # shellcheck disable=SC2016 # compose's own syntax, not the shell's
  grep -q '\${XENON_HUB_IMAGE:-[^}]*}' "$next" || {
    rm -f "$next"
    die "${version:-that compose file} is from before published Hub images; pass a later --version,
or build from source (see the README)"
  }
  # Make this release's image the file's own default, so later `docker compose` commands in the
  # directory run the same one.
  sed "s|\${XENON_HUB_IMAGE:-[^}]*}|\${XENON_HUB_IMAGE:-$image}|" "$next" >"$next.pinned"
  mv "$next.pinned" "$next"

  if [ -f "$ENV_FILE" ]; then
    chmod 600 "$ENV_FILE"
    log "keeping the secrets in $ENV_FILE"
    PORT="$(env_value XENON_HUB_PORT)"
    PORT="${PORT:-4723}"
    check_port XENON_HUB_PORT "$PORT"
  else
    write_env
    log "wrote new secrets to $ENV_FILE"
  fi

  log "fetching images"
  local services=""
  # An image already here (--image with a local build) has nowhere to be pulled from.
  ! docker image inspect "$image" >/dev/null 2>&1 || services="postgres minio"
  # shellcheck disable=SC2086 # two service names, or none for all of them
  compose "$next" pull $services || {
    rm -f "$next"
    die "could not fetch the images. Is $image published and public? Nothing was upgraded."
  }
  local current="$DIR/docker-compose.yml"
  if [ -f "$current" ] && ! cmp -s "$current" "$next"; then
    cp "$current" "$current.previous"
  fi
  mv "$next" "$current"
  log "starting"
  compose "$current" up -d --no-build ||
    die "the stack did not start; see: cd \"$DIR\" && docker compose logs"

  log "waiting for the Hub"
  local tries=0
  until curl -fsS -o /dev/null --max-time 5 "http://localhost:$PORT/xenon/health" 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 90 ] || die "the Hub did not answer within 3 minutes; see: cd \"$DIR\" && docker compose logs xenon"
    sleep 2
  done

  local url
  url="$(env_value XENON_PUBLIC_URL)"
  url="${url:-http://localhost:$PORT}"
  cat <<EOF

Xenon Lab is running: ${url%/}/xenon/

  Sign in under "Use an API key instead" with XENON_API_KEY from
    $ENV_FILE
  Then create your own administrator:
    cd "$DIR" && docker compose exec xenon node packages/hub/dist/index.js admin create-user \\
      --email you@example.com --org org_default --role org_admin --platform-admin

  Logs: cd "$DIR" && docker compose logs -f xenon      Stop: docker compose stop
  Back up $ENV_FILE with your data.
EOF
}

# The whole script is read before any of it runs, so a cut-off download does nothing.
main "$@"
