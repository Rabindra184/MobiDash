#!/usr/bin/env bash
# Checks scripts/install-node.sh --dry-run on any machine, without root, a service manager or a
# Node build: it renders both platforms' files (systemd unit, udev rule, launchd plist, wrapper,
# config), never prints the token, and creates nothing.
#
#   scripts/test-install-node-dry-run.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
installer="$root/scripts/install-node.sh"
work="$(mktemp -d "${TMPDIR:-/tmp}/xenon-install-dry.XXXXXX")"
trap 'rm -rf "$work"' EXIT

pass() { printf 'ok   %s\n' "$*"; }
fail() {
  printf 'FAIL %s\n' "$*" >&2
  exit 1
}

# A sandbox home: every macOS path derives from HOME, so nothing real is read or written.
home="$work/home"
mkdir -p "$home"
token="xtok-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')-leakcheck"
(umask 077 && printf '%s\n' "$token" >"$work/token")

# Prints the file the dry run would write at path $2 from output $1.
section() {
  printf '%s\n' "$1" | awk -v p="$2" '
    /^--- / { on = (index($0, "--- " p " (") == 1); next }
    on { print }'
}

listing() { (cd "$home" && find . | sort); }
before="$(listing)"

for os in linux macos; do
  out="$(XENON_INSTALL_OS="$os" HOME="$home" bash "$installer" --dry-run --hub-url https://hub.lab:4724 \
    --enrollment-token-file "$work/token" --name lab-01 --env RUST_LOG=info 2>&1 </dev/null)" ||
    {
      printf '%s\n' "$out"
      fail "$os dry run"
    }
  case "$out" in *"$token"*) fail "$os dry run printed the token" ;; esac
  case "$out" in *"Dry run: nothing is changed."*) ;; *) fail "$os dry run has no banner" ;; esac
  case "$out" in *"https/wss Hub URL will not connect"*) fail "$os warns against an https Hub URL" ;; esac

  if [ "$os" = linux ]; then
    config="$(section "$out" /etc/xenon/xenon-node.env)"
    unit="$(section "$out" /etc/systemd/system/xenon-node.service)"
    udev="$(section "$out" /etc/udev/rules.d/51-xenon-adb.rules)"
    for want in 'Restart=on-failure' 'EnvironmentFile=/etc/xenon/xenon-node.env' 'User=xenon' \
      'WantedBy=multi-user.target' 'ExecStart=/usr/local/bin/xenon-node' 'ReadWritePaths=/var/lib/xenon-node'; do
      printf '%s\n' "$unit" | grep -qxF "$want" || fail "unit lacks $want"
    done
    printf '%s\n' "$udev" | grep -q 'ff4201' || fail "udev rule lacks the adb interface match"
    pass "linux: unit restarts on failure, starts at boot, reads the 0600 env file"
  else
    config="$(section "$out" "$home/.xenon/node.env")"
    plist="$(section "$out" "$home/Library/LaunchAgents/dev.xenon.node.plist")"
    wrapper="$(section "$out" "$home/.xenon/bin/xenon-node-service")"
    [ -n "$plist" ] || fail "no plist in the macOS dry run"
    printf '%s\n' "$plist" | grep -q '<key>KeepAlive</key>' || fail "plist has no KeepAlive"
    printf '%s\n' "$plist" | grep -q '<key>SuccessfulExit</key><false/>' || fail "plist does not restart on failure"
    printf '%s\n' "$plist" | grep -q '<key>RunAtLoad</key><true/>' || fail "plist does not run at load"
    printf '%s\n' "$plist" | grep -q 'XENON_' && fail "plist carries settings (it is world-readable)"
    if command -v plutil >/dev/null 2>&1; then
      printf '%s\n' "$plist" >"$work/node.plist"
      plutil -lint "$work/node.plist" >/dev/null || fail "plutil rejects the plist"
    fi
    printf '%s\n' "$wrapper" >"$work/wrapper.sh"
    sh -n "$work/wrapper.sh" || fail "wrapper is not valid sh"
    printf '%s\n' "$wrapper" | grep -qF ". '$home/.xenon/node.env'" || fail "wrapper does not load node.env"
    pass "macos: plist restarts on failure and holds no settings; wrapper loads node.env"
  fi
  printf '%s\n' "$config" | grep -qx 'XENON_ENROLLMENT_TOKEN=<redacted>' || fail "$os config: token not redacted"
  printf '%s\n' "$config" | grep -qx "XENON_HUB_URL='https://hub.lab:4724'" || fail "$os config: Hub URL"
  printf '%s\n' "$config" | grep -qx "RUST_LOG='info'" || fail "$os config: --env setting"
  pass "$os: config holds the Hub URL and --env setting, token redacted"

  out="$(XENON_INSTALL_OS="$os" HOME="$home" bash "$installer" --dry-run --uninstall --purge 2>&1 </dev/null)" ||
    fail "$os dry-run uninstall"
  case "$out" in *"Would stop and remove"*) ;; *) fail "$os dry-run uninstall says nothing" ;; esac
  pass "$os: dry-run uninstall lists what it would delete"
done

# No token, no terminal, no credential: the dry run reports what a real run would refuse.
out="$(XENON_INSTALL_OS=linux HOME="$home" bash "$installer" --dry-run --hub-url http://hub:4723 --name n 2>&1 </dev/null)" ||
  fail "dry run without a token"
section "$out" /etc/xenon/xenon-node.env | grep -qx 'XENON_ENROLLMENT_TOKEN=<asked for at install>' ||
  fail "dry run without a token does not say the token would be asked for"
case "$out" in *"no enrollment token and no terminal"*) ;; *) fail "dry run without a token or terminal gives no warning" ;; esac
pass "dry run without a token says it would ask, and warns when there is no terminal"

[ "$(listing)" = "$before" ] || fail "the dry run created files in HOME"
pass "nothing created"

if XENON_INSTALL_OS=linux bash "$installer" --hub-url http://hub:4723 >/dev/null 2>&1 </dev/null; then
  fail "XENON_INSTALL_OS accepted outside a dry run"
fi
if bash "$installer" --dry-run --enrollment-token abc >/dev/null 2>&1 </dev/null; then
  fail "accepted a token on the command line"
fi
if XENON_INSTALL_OS=linux bash "$installer" --dry-run --hub-url ftp://x --name n >/dev/null 2>&1 </dev/null; then
  fail "accepted an ftp Hub URL"
fi
pass "refuses a platform override outside a dry run, a token on the command line, a bad URL"

echo "all dry-run checks passed"
