#!/usr/bin/env bash
# Tests scripts/install-hub.sh with stand-in docker and curl: no daemon, no network. The real
# install runs in .github/workflows/docker.yml.
set -euo pipefail

cd "$(dirname "$0")/.."
SCRIPT=scripts/install-hub.sh
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

mkdir "$WORK/bin"
cat >"$WORK/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $* [DB_PASSWORD=${DB_PASSWORD-unset}]" >>"$STUB_LOG"
case "$1 $2" in
  "volume inspect") [ -n "${STUB_VOLUME:-}" ] ;;
  "image inspect") false ;;
  "compose --project-directory") [ -z "${STUB_PULL_FAILS:-}" ] || [[ "$*" != *" pull"* ]] ;;
esac
EOF
cat >"$WORK/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >>"$STUB_LOG"
out=""
previous=""
for a in "$@"; do
  [ "$previous" = "-o" ] && out="$a"
  previous="$a"
done
case "$*" in
  *releases/latest*) printf '%s' "https://github.com/Rabindra184/xenon-lab/releases/tag/v9.8.7" ;;
  *raw.githubusercontent.com*) cp "${STUB_COMPOSE:-docker/docker-compose.yml}" "$out" ;;
esac
EOF
chmod +x "$WORK/bin/docker" "$WORK/bin/curl"
export PATH="$WORK/bin:$PATH" STUB_LOG="$WORK/calls.log"
: >"$STUB_LOG"

run() { bash "$SCRIPT" --dir "$WORK/install" "$@"; }
# Ports of the test's own, so a Hub already running on this machine is not in the way.
spare=(--port 14731 --minio-port 14732)

# A dry run writes, downloads and starts nothing.
out="$(run --dry-run --host lab.example 2>&1)"
[ ! -e "$WORK/install" ] || fail "dry run created the directory"
[ ! -s "$STUB_LOG" ] || fail "dry run called docker or curl"
grep -q 'http://lab.example:4723/xenon/' <<<"$out" || fail "dry run does not show the URL"

# A first install. A secret in the caller's shell must not reach compose.
out="$(DB_PASSWORD=from-the-shell run --host lab.example --port 14741 --minio-port 14742 2>&1)" ||
  fail "install failed: $out"
env_file="$WORK/install/.env"
mode="$(stat -c %a "$env_file" 2>/dev/null || stat -f %Lp "$env_file")"
[ "$mode" = 600 ] || fail ".env is mode $mode"
grep -q '^XENON_PUBLIC_URL=http://lab.example:14741$' "$env_file" || fail "public URL"
grep -q '^XENON_S3_PUBLIC_ENDPOINT=http://lab.example:14742$' "$env_file" || fail "storage address"
# shellcheck disable=SC2016 # compose's own syntax, not the shell's
grep -q '\${XENON_HUB_IMAGE:-ghcr.io/rabindra184/xenon-lab/hub:v9.8.7}' \
  "$WORK/install/docker-compose.yml" || fail "the compose file is not pinned to the release"
grep -q 'xenon-lab/v9.8.7/docker/docker-compose.yml' "$STUB_LOG" || fail "compose file ref"
grep -q 'compose --project-directory .* up -d --no-build \[DB_PASSWORD=unset\]' "$STUB_LOG" ||
  fail "the stack was not started, or a shell variable reached compose"
for key in XENON_API_KEY DB_PASSWORD MINIO_ROOT_PASSWORD MINIO_KMS_SECRET_KEY XENON_SECRETS_KEY \
  XENON_STREAM_TOKEN_SECRET; do
  value="$(sed -n "s/^$key=//p" "$env_file")"
  value="${value#xenon-key:}"
  [ "${#value}" -ge 32 ] || fail "$key is missing or short"
  if grep -qF -- "$value" <<<"$out"; then fail "$key was printed"; fi
  if grep -qF -- "$value" "$STUB_LOG"; then fail "$key was passed on a command line"; fi
done

# A re-run keeps the .env byte for byte, on its own port, and takes the version asked for.
cp "$env_file" "$WORK/env.first"
: >"$STUB_LOG"
run --version v9.9.0 --port 5000 >/dev/null 2>&1 || fail "re-run failed"
cmp "$WORK/env.first" "$env_file" || fail "re-run changed the .env"
grep -q 'hub:v9.9.0}' "$WORK/install/docker-compose.yml" || fail "re-run did not upgrade"
grep -q 'localhost:14741/xenon/health' "$STUB_LOG" || fail "re-run ignored the port in the .env"

# A failed pull leaves the installed compose file as it was.
if STUB_PULL_FAILS=1 run --version v9.9.1 >/dev/null 2>&1; then fail "a failed pull succeeded"; fi
grep -q 'hub:v9.9.0}' "$WORK/install/docker-compose.yml" || fail "a failed pull upgraded the file"
[ ! -e "$WORK/install/docker-compose.yml.new" ] || fail "a failed pull left its file behind"

# The operator's override is applied, and the replaced compose file is kept.
echo 'services: {}' >"$WORK/install/docker-compose.override.yml"
: >"$STUB_LOG"
run --version v9.9.2 >/dev/null 2>&1 || fail "upgrade with an override failed"
grep -q 'install/docker-compose.override.yml .* up -d' "$STUB_LOG" || fail "override not applied"
grep -q 'hub:v9.9.0}' "$WORK/install/docker-compose.yml.previous" || fail "no previous compose file"

# A taken port stops a first install before the .env fixes it in place.
python3 -c 'import socket,time
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 14733)); s.listen(); time.sleep(30)' &
listener=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if (exec 3<>/dev/tcp/127.0.0.1/14733) 2>/dev/null; then break; fi
  sleep 0.3
done
if out="$(bash "$SCRIPT" --dir "$WORK/busy" --port 14733 --minio-port 14732 2>&1)"; then
  fail "installed on a taken port"
fi
kill "$listener"; wait "$listener" 2>/dev/null || true
grep -q 'port 14733 is in use' <<<"$out" || fail "did not say the port is taken: $out"
[ ! -e "$WORK/busy/.env" ] || fail "wrote a .env for a taken port"

# An IPv6 address is bracketed.
grep -q 'http://\[fd00::1\]:4723/' <<<"$(bash "$SCRIPT" --dir "$WORK/v6" --host fd00::1 --dry-run 2>&1)" ||
  fail "IPv6 host"

# As the README runs it: bash reads the script from a pipe.
bash -s -- --dir "$WORK/piped" "${spare[@]}" <"$SCRIPT" >/dev/null 2>&1 || fail "piped install failed"
[ -f "$WORK/piped/.env" ] || fail "piped install wrote no .env"

# A second install has secrets of its own.
bash "$SCRIPT" --dir "$WORK/other" "${spare[@]}" >/dev/null 2>&1 || fail "second install failed"
[ "$(grep '^DB_PASSWORD=' "$env_file")" != "$(grep '^DB_PASSWORD=' "$WORK/other/.env")" ] ||
  fail "two installs share a password"

# An existing database without its .env is left alone.
if out="$(STUB_VOLUME=1 bash "$SCRIPT" --dir "$WORK/lost" "${spare[@]}" 2>&1)"; then
  fail "generated secrets over an existing database"
fi
[ ! -e "$WORK/lost/.env" ] || fail "wrote a .env over an existing database"

# A release from before published images is refused, and nothing is left behind.
printf 'services:\n  xenon:\n    image: xenon/hub:latest\n' >"$WORK/old.yml"
if STUB_COMPOSE="$WORK/old.yml" bash "$SCRIPT" --dir "$WORK/old" --version v0.3.0 "${spare[@]}" >/dev/null 2>&1; then
  fail "accepted an old compose file"
fi
[ -z "$(ls -A "$WORK/old" 2>/dev/null)" ] || fail "left files behind for an old release"

# Values that could break out of the .env, a URL or the sed expression.
for bad in "--host http://x" "--host lab:4723" "--host [lab]" "--host a|b" "--port 0" "--port x" "--version main" \
  "--version v1.0.0/../x" "--image a|b" "--project Bad" "--nope"; do
  # shellcheck disable=SC2086
  if run --dry-run $bad >/dev/null 2>&1; then fail "accepted $bad"; fi
done

echo "install-hub tests passed"
