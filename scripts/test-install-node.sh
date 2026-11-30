#!/usr/bin/env bash
# shellcheck disable=SC2016 # single-quoted strings are commands run inside the container
# Exercises scripts/install-node.sh on Linux inside a container that boots systemd:
# install -> service running and restarting -> upgrade -> uninstall -> reinstall -> purge.
# No Hub is involved; the Node points at a closed local port and keeps retrying.
#
#   scripts/test-install-node.sh <xenon-node-linux-<arch>.tar.gz> [image]
#
# The archive must match the Docker host's architecture (scripts/package-node.sh builds it) and
# carry the Android agent APKs (stand-ins will do: the installer only copies them).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
archive="$(cd "$(dirname "${1:?usage: test-install-node.sh <archive> [base-image]}")" && pwd)/$(basename "$1")"
base="${2:-ubuntu:24.04}"
image="xenon-node-install-test"
name="xenon-node-install-test-$$"

docker build -q -t "$image" - >/dev/null <<DOCKERFILE
FROM $base
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd ca-certificates curl >/dev/null \
  && rm -rf /var/lib/apt/lists/*
STOPSIGNAL SIGRTMIN+3
CMD ["/lib/systemd/systemd"]
DOCKERFILE

docker run -d --name "$name" --privileged --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock \
  -v "$root/scripts/install-node.sh:/opt/xenon/install-node.sh:ro" \
  -v "$archive:/opt/xenon/archive.tar.gz:ro" \
  "$image" >/dev/null
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

ctr() { docker exec "$name" bash -c "$1"; }
pass() { printf 'ok   %s\n' "$*"; }
fail() {
  printf 'FAIL %s\n' "$*" >&2
  ctr 'journalctl -u xenon-node --no-pager -n 30' >&2 || true
  exit 1
}

for _ in $(seq 1 30); do
  state="$(ctr 'systemctl is-system-running 2>/dev/null' || true)"
  case "$state" in running | degraded) break ;; esac
  sleep 1
done
pass "systemd up ($state)"

# A token that is easy to find if it leaks anywhere.
token="xtok-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')-leakcheck"
printf '%s\n' "$token" | docker exec -i "$name" bash -c 'umask 077; cat > /root/token'
# An existing credential, as a Node that already enrolled would have.
ctr 'mkdir -p /var/lib/xenon-node && echo "{\"credential\":\"pre-seeded\"}" > /var/lib/xenon-node/node-lab-01.json'
state_sum="$(ctr 'sha256sum /var/lib/xenon-node/node-lab-01.json')"

install_out="$(ctr 'bash /opt/xenon/install-node.sh --archive /opt/xenon/archive.tar.gz --hub-url http://127.0.0.1:9 --enrollment-token-file /root/token 2>&1')" ||
  { printf '%s\n' "$install_out"; fail "install"; }
printf '%s\n' "$install_out" | sed 's/^/     | /'
case "$install_out" in *"$token"*) fail "token printed by the installer" ;; esac
pass "install"

ctr 'test -f /etc/systemd/system/xenon-node.service' || fail "unit file missing"
ctr 'systemd-analyze verify /etc/systemd/system/xenon-node.service' || fail "systemd-analyze verify"
pass "unit file present and verified"
[ "$(ctr 'stat -c "%a %U" /etc/xenon/xenon-node.env')" = "600 root" ] || fail "config not 0600 root"
[ "$(ctr 'stat -c "%a" /etc/xenon')" = "700" ] || fail "config dir not 0700"
ctr "grep -q \"^XENON_ENROLLMENT_TOKEN='\" /etc/xenon/xenon-node.env" || fail "token not in config"
ctr "grep -q \"^XENON_NODE_NAME='lab-01'\" /etc/xenon/xenon-node.env" || fail "existing credential's name not adopted"
ctr "grep -q \"^XENON_NODE_STATE='/var/lib/xenon-node/node-lab-01.json'\" /etc/xenon/xenon-node.env" || fail "state path"
pass "config 0600 root, token stored, existing identity adopted"
[ "$(ctr 'stat -c "%a %U" /var/lib/xenon-node')" = "700 xenon" ] || fail "state dir not 0700 xenon"
ctr 'test -f /etc/udev/rules.d/51-xenon-adb.rules' || fail "udev rule missing"
ctr 'command -v adb >/dev/null' || fail "adb not installed"
pass "state dir 0700 xenon, udev rule, adb installed"

agent=/usr/local/share/xenon/android-agent
ctr "grep -qx \"XENON_ANDROID_AGENT='$agent'\" /etc/xenon/xenon-node.env" || fail "XENON_ANDROID_AGENT not configured"
for apk in agent-debug.apk agent-debug-androidTest.apk; do
  [ "$(ctr "stat -c '%a %U' $agent/$apk")" = "644 root" ] || fail "$apk not 0644 root"
  # What the Node does with it: the service user must read it, or shaping is silently off.
  ctr "runuser -u xenon -- cat $agent/$apk >/dev/null" || fail "the xenon user cannot read $apk"
done
pass "agent APKs in $agent, readable by the service user, XENON_ANDROID_AGENT set"

ctr 'systemctl is-enabled --quiet xenon-node' || fail "not enabled at boot"
sleep 3
ctr 'systemctl is-active --quiet xenon-node' || fail "not running"
[ "$(ctr 'ps -o user= -p "$(systemctl show -p MainPID --value xenon-node)"')" = xenon ] || fail "not running as xenon"
pass "enabled, running as xenon"
ctr 'tr "\0" "\n" < /proc/"$(systemctl show -p MainPID --value xenon-node)"/environ' |
  grep -qx "XENON_ANDROID_AGENT=$agent" || fail "the running Node has no XENON_ANDROID_AGENT"
pass "the running Node sees XENON_ANDROID_AGENT"

pid="$(ctr 'systemctl show -p MainPID --value xenon-node')"
ctr "kill -9 $pid"
sleep 8
pid2="$(ctr 'systemctl show -p MainPID --value xenon-node')"
[ "$pid2" != 0 ] && [ "$pid2" != "$pid" ] || fail "not restarted after SIGKILL ($pid -> $pid2)"
pass "restarted after a crash ($pid -> $pid2)"

ctr 'journalctl -u xenon-node --no-pager' | grep -q "starting Xenon Node" || fail "no start line in the journal"
if ctr 'journalctl --no-pager' | grep -qF "$token"; then fail "token in the journal"; fi
if ctr 'grep -rlF "$(cat /root/token)" /etc/systemd /var/lib/xenon-node /usr/local 2>/dev/null'; then fail "token outside the config"; fi
pass "token absent from the journal, unit and state"

[ "$(ctr 'sha256sum /var/lib/xenon-node/node-lab-01.json')" = "$state_sum" ] || fail "state changed by install"

out="$(ctr 'bash /opt/xenon/install-node.sh --upgrade --archive /opt/xenon/archive.tar.gz 2>&1 </dev/null')" ||
  { printf '%s\n' "$out"; fail "upgrade"; }
ctr "grep -q \"^XENON_ENROLLMENT_TOKEN='\" /etc/xenon/xenon-node.env" || fail "upgrade dropped the token"
ctr "grep -q \"^XENON_HUB_URL='http://127.0.0.1:9'\" /etc/xenon/xenon-node.env" || fail "upgrade dropped the Hub URL"
[ "$(ctr 'grep -c "^XENON_SERVICE_USER=" /etc/xenon/xenon-node.env')" = 1 ] || fail "duplicate keys after upgrade"
sleep 2
ctr 'systemctl is-active --quiet xenon-node' || fail "not running after upgrade"
[ "$(ctr 'grep -c "^XENON_ANDROID_AGENT=" /etc/xenon/xenon-node.env')" = 1 ] || fail "upgrade duplicated XENON_ANDROID_AGENT"
ctr "test -f $agent/agent-debug.apk" || fail "upgrade lost the agent APKs"
[ "$(ctr 'sha256sum /var/lib/xenon-node/node-lab-01.json')" = "$state_sum" ] || fail "state changed by upgrade"
pass "upgrade keeps config and credential, service running"

out="$(ctr 'bash /opt/xenon/install-node.sh --uninstall 2>&1')" || { printf '%s\n' "$out"; fail "uninstall"; }
ctr 'test ! -e /etc/systemd/system/xenon-node.service' || fail "unit left behind"
ctr 'test ! -e /usr/local/bin/xenon-node' || fail "binary left behind"
ctr 'test ! -e /etc/xenon/xenon-node.env' || fail "config (with token) left behind"
ctr 'test ! -e /etc/udev/rules.d/51-xenon-adb.rules' || fail "udev rule left behind"
ctr "test ! -e $agent" || fail "agent APKs left behind"
ctr 'test ! -e /usr/local/share/xenon' || fail "/usr/local/share/xenon left behind"
if ctr 'systemctl is-active --quiet xenon-node'; then fail "still running"; fi
[ "$(ctr 'sha256sum /var/lib/xenon-node/node-lab-01.json')" = "$state_sum" ] || fail "uninstall touched the credential"
pass "uninstall removes service, binary, config, agent APKs; keeps the credential"

# Reinstall with no token and no terminal: the kept credential is enough.
out="$(ctr 'bash /opt/xenon/install-node.sh --archive /opt/xenon/archive.tar.gz --hub-url http://127.0.0.1:9 --no-deps 2>&1 </dev/null')" ||
  { printf '%s\n' "$out"; fail "reinstall without a token"; }
ctr 'grep -q "^XENON_ENROLLMENT_TOKEN=" /etc/xenon/xenon-node.env' && fail "token appeared from nowhere"
ctr "grep -q \"^XENON_NODE_NAME='lab-01'\" /etc/xenon/xenon-node.env" || fail "reinstall lost the identity"
pass "reinstall reuses the kept credential without a token"

# No credential, no token, no terminal: refuse rather than install a Node that cannot enroll.
ctr 'bash /opt/xenon/install-node.sh --uninstall --purge >/dev/null 2>&1'
ctr 'test ! -e /var/lib/xenon-node/node-lab-01.json' || fail "purge kept the credential"
if ctr 'bash /opt/xenon/install-node.sh --archive /opt/xenon/archive.tar.gz --hub-url http://127.0.0.1:9 --no-deps >/dev/null 2>&1 </dev/null'; then
  fail "installed with neither credential nor token"
fi
pass "purge deletes the credential; a fresh install then requires a token"

if ctr 'bash /opt/xenon/install-node.sh --enrollment-token abc >/dev/null 2>&1'; then fail "accepted a token on the command line"; fi
pass "refuses a token on the command line"

# The default path: download from a release tree (served from file:// here) and check SHA256SUMS.
ctr 'set -e
  for d in /opt/rel/latest/download /opt/rel/download/v9.9.9 /opt/bad/latest/download; do mkdir -p $d; done
  arch=$(uname -m); case $arch in x86_64) p=linux-x86_64;; *) p=linux-aarch64;; esac
  for d in /opt/rel/latest/download /opt/rel/download/v9.9.9 /opt/bad/latest/download; do cp /opt/xenon/archive.tar.gz $d/xenon-node-$p.tar.gz; done
  (cd /opt/rel/latest/download && sha256sum xenon-node-$p.tar.gz > SHA256SUMS && cp SHA256SUMS ../../download/v9.9.9/)
  echo "0000000000000000000000000000000000000000000000000000000000000000  xenon-node-$p.tar.gz" > /opt/bad/latest/download/SHA256SUMS'
if ctr 'bash /opt/xenon/install-node.sh --release-base-url file:///opt/bad --hub-url http://127.0.0.1:9 --enrollment-token-file /root/token --no-deps >/dev/null 2>&1'; then
  fail "installed an archive whose checksum does not match"
fi
ctr 'test ! -e /usr/local/bin/xenon-node' || fail "checksum failure still installed the binary"
pass "refuses an archive with a wrong checksum, before changing anything"
out="$(ctr 'bash /opt/xenon/install-node.sh --release-base-url file:///opt/rel --version v9.9.9 --hub-url http://127.0.0.1:9 --enrollment-token-file /root/token --no-deps 2>&1')" ||
  { printf '%s\n' "$out"; fail "install from a release by version"; }
out="$(ctr 'bash /opt/xenon/install-node.sh --upgrade --release-base-url file:///opt/rel --no-deps 2>&1')" ||
  { printf '%s\n' "$out"; fail "upgrade from the latest release"; }
sleep 2
ctr 'systemctl is-active --quiet xenon-node' || fail "not running after a downloaded install"
pass "installs a pinned release and upgrades to the latest, checksums checked"

# Init restart as a stand-in for a reboot: the enabled unit must come back by itself.
docker restart "$name" >/dev/null
for _ in $(seq 1 30); do
  state="$(ctr 'systemctl is-system-running 2>/dev/null' || true)"
  case "$state" in running | degraded) break ;; esac
  sleep 1
done
sleep 2
ctr 'systemctl is-active --quiet xenon-node' || fail "not running after the container restarted"
[ "$(ctr 'ps -o user= -p "$(systemctl show -p MainPID --value xenon-node)"')" = xenon ] || fail "not xenon after restart"
pass "back by itself after systemd restarts (container restart, not a real reboot)"
ctr 'bash /opt/xenon/install-node.sh --uninstall >/dev/null 2>&1'

# A non-default prefix: directories the service user walks through must not be root-only.
out="$(ctr 'bash /opt/xenon/install-node.sh --archive /opt/xenon/archive.tar.gz --prefix /opt/xenon-node --hub-url http://127.0.0.1:9 --enrollment-token-file /root/token --no-deps 2>&1')" ||
  { printf '%s\n' "$out"; fail "install with --prefix"; }
sleep 3
ctr 'systemctl is-active --quiet xenon-node' || fail "not running with --prefix /opt/xenon-node"
[ "$(ctr 'stat -c "%a" /opt/xenon-node/bin')" = 755 ] || fail "prefix bin dir not 0755"
ctr 'runuser -u xenon -- cat /opt/xenon-node/share/xenon/android-agent/agent-debug.apk >/dev/null' ||
  fail "the xenon user cannot read the agent under --prefix"
ctr "grep -qx \"XENON_ANDROID_AGENT='/opt/xenon-node/share/xenon/android-agent'\" /etc/xenon/xenon-node.env" ||
  fail "XENON_ANDROID_AGENT does not follow --prefix"
ctr 'bash /opt/xenon/install-node.sh --uninstall --prefix /opt/xenon-node >/dev/null 2>&1'
ctr 'test ! -e /opt/xenon-node/bin/xenon-node' || fail "uninstall with --prefix left the binary"
pass "install with --prefix runs as xenon and can read the agent APKs"

echo "all install checks passed"
