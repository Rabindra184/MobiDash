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

# A dry run writes, downloads and starts nothing.
out="$(run --dry-run --host lab.example 2>&1)"
[ ! -e "$WORK/install" ] || fail "dry run created the directory"
[ ! -s "$STUB_LOG" ] || fail "dry run called docker or curl"
grep -q 'http://lab.example:4723/xenon/' <<<"$out" || fail "dry run does not show the URL"

# A first install. A secret in the caller's shell must not reach compose.
out="$(DB_PASSWORD=from-the-shell run --host lab.example --port 14723 --minio-port 19000 2>&1)" ||
  fail "install failed: $out"
env_file="$WORK/install/.env"
mode="$(stat -c %a "$env_file" 2>/dev/null || stat -f %Lp "$env_file")"
[ "$mode" = 600 ] || fail ".env is mode $mode"
grep -q '^XENON_PUBLIC_URL=http://lab.example:14723$' "$env_file" || fail "public URL"
grep -q '^XENON_S3_PUBLIC_ENDPOINT=http://lab.example:19000$' "$env_file" || fail "storage address"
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
grep -q 'localhost:14723/xenon/health' "$STUB_LOG" || fail "re-run ignored the port in the .env"

# A second install has secrets of its own.
bash "$SCRIPT" --dir "$WORK/other" >/dev/null 2>&1 || fail "second install failed"
[ "$(grep '^DB_PASSWORD=' "$env_file")" != "$(grep '^DB_PASSWORD=' "$WORK/other/.env")" ] ||
  fail "two installs share a password"

# An existing database without its .env is left alone.
if out="$(STUB_VOLUME=1 bash "$SCRIPT" --dir "$WORK/lost" 2>&1)"; then
  fail "generated secrets over an existing database"
fi
[ ! -e "$WORK/lost/.env" ] || fail "wrote a .env over an existing database"

# A release from before published images is refused, and nothing is left behind.
printf 'services:\n  xenon:\n    image: xenon/hub:latest\n' >"$WORK/old.yml"
if STUB_COMPOSE="$WORK/old.yml" bash "$SCRIPT" --dir "$WORK/old" --version v0.3.0 >/dev/null 2>&1; then
  fail "accepted an old compose file"
fi
[ -z "$(ls -A "$WORK/old" 2>/dev/null)" ] || fail "left files behind for an old release"

# Values that could break out of the .env, a URL or the sed expression.
for bad in "--host http://x" "--host a|b" "--port 0" "--port x" "--version main" \
  "--version v1.0.0/../x" "--image a|b" "--project Bad" "--nope"; do
  # shellcheck disable=SC2086
  if run --dry-run $bad >/dev/null 2>&1; then fail "accepted $bad"; fi
done

echo "install-hub tests passed"
