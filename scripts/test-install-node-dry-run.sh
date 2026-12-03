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
# CI runners export these themselves; every case below sets the ones it means to be present.
unset ANDROID_HOME ANDROID_SDK_ROOT JAVA_HOME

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

  if [ "$os" = linux ]; then agent_dir=/usr/local/share/xenon/android-agent; else agent_dir="$home/.xenon/android-agent"; fi
  printf '%s\n' "$config" | grep -qx "XENON_ANDROID_AGENT='$agent_dir'" || fail "$os config: no XENON_ANDROID_AGENT for a release install"
  case "$out" in *"android   $agent_dir, if the release carries the agent APKs"*) ;; *) fail "$os dry run does not say where the agent goes" ;; esac
  pass "$os: a release install puts the agent APKs in $agent_dir and points XENON_ANDROID_AGENT there"

  # A local archive: the dry run lists its contents (without unpacking) and says what it holds.
  if [ "$os" = linux ]; then platform=linux-x86_64; else platform=macos-universal; fi
  for with in yes no; do
    pkg="$work/pkg-$with/xenon-node-$platform"
    mkdir -p "$pkg"
    printf 'stand-in\n' >"$pkg/xenon-node"
    if [ "$with" = yes ]; then
      mkdir -p "$pkg/android-agent"
      printf 'apk\n' >"$pkg/android-agent/agent-debug.apk"
      printf 'apk\n' >"$pkg/android-agent/agent-debug-androidTest.apk"
    fi
    tar -czf "$work/archive-$with.tar.gz" -C "$work/pkg-$with" "xenon-node-$platform"
    out="$(XENON_INSTALL_OS="$os" HOME="$home" bash "$installer" --dry-run --hub-url http://hub:4723 --name lab-01 \
      --enrollment-token-file "$work/token" --archive "$work/archive-$with.tar.gz" 2>&1 </dev/null)" || fail "$os dry run of an archive"
    if [ "$with" = yes ]; then
      case "$out" in *"android   $agent_dir (agent-debug.apk, agent-debug-androidTest.apk)"*) ;; *) fail "$os archive dry run does not list the agent" ;; esac
      printf '%s\n' "$out" | grep -qx "XENON_ANDROID_AGENT='$agent_dir'" || fail "$os archive dry run: no XENON_ANDROID_AGENT"
    else
      case "$out" in *"no agent APKs: real Android phones get no on-phone network shaping"*) ;; *) fail "$os archive without the agent: no warning" ;; esac
      printf '%s\n' "$out" | grep -q '^XENON_ANDROID_AGENT=' && fail "$os archive without the agent still sets XENON_ANDROID_AGENT"
    fi
  done
  pass "$os: a dry run of a local archive shows whether it carries the agent, and sets XENON_ANDROID_AGENT only if so"

  out="$(XENON_INSTALL_OS="$os" HOME="$home" bash "$installer" --dry-run --hub-url http://hub:4723 --name lab-01 \
    --enrollment-token-file "$work/token" --binary "$work/archive-yes.tar.gz" 2>&1 </dev/null)" || fail "$os dry run of a bare binary"
  printf '%s\n' "$out" | grep -q '^XENON_ANDROID_AGENT=' && fail "$os: a bare --binary claims an agent"
  out="$(XENON_INSTALL_OS="$os" HOME="$home" bash "$installer" --dry-run --hub-url http://hub:4723 --name lab-01 \
    --enrollment-token-file "$work/token" --binary "$work/archive-yes.tar.gz" --android-agent "$work/pkg-yes/xenon-node-$platform/android-agent" 2>&1 </dev/null)" ||
    fail "$os dry run with --android-agent"
  printf '%s\n' "$out" | grep -qx "XENON_ANDROID_AGENT='$agent_dir'" || fail "$os: --android-agent not configured"
  if XENON_INSTALL_OS="$os" HOME="$home" bash "$installer" --dry-run --hub-url http://hub:4723 --name lab-01 \
    --binary "$work/archive-yes.tar.gz" --android-agent "$work/pkg-no" >/dev/null 2>&1 </dev/null; then
    fail "$os: --android-agent without the APKs accepted"
  fi
  pass "$os: a bare --binary has an agent only with --android-agent, which must hold both APKs"

  out="$(XENON_INSTALL_OS="$os" HOME="$home" bash "$installer" --dry-run --uninstall --purge 2>&1 </dev/null)" ||
    fail "$os dry-run uninstall"
  case "$out" in *"Would stop and remove"*) ;; *) fail "$os dry-run uninstall says nothing" ;; esac
  printf '%s\n' "$out" | grep -qxF "  $agent_dir" || fail "$os dry-run uninstall does not list the agent APKs"
  pass "$os: dry-run uninstall lists what it would delete, the agent APKs too"
done

# ANDROID_HOME, ANDROID_SDK_ROOT and JAVA_HOME reach the macOS service: snapshot from the installer's
# shell into the wrapper, --env into node.env (loaded after the wrapper, so it wins).
out="$(XENON_INSTALL_OS=macos HOME="$home" ANDROID_HOME="/sdk dir" JAVA_HOME=/jdk-shell bash "$installer" \
  --dry-run --hub-url http://hub:4723 --name lab-01 --enrollment-token-file "$work/token" 2>&1 </dev/null)" ||
  fail "dry run with SDK variables in the environment"
wrapper="$(section "$out" "$home/.xenon/bin/xenon-node-service")"
printf '%s\n' "$wrapper" | grep -qx "ANDROID_HOME='/sdk dir'" || fail "wrapper lacks the ANDROID_HOME snapshot"
printf '%s\n' "$wrapper" | grep -qx "export ANDROID_HOME" || fail "wrapper does not export ANDROID_HOME"
printf '%s\n' "$wrapper" | grep -qx "JAVA_HOME='/jdk-shell'" || fail "wrapper lacks the JAVA_HOME snapshot"
printf '%s\n' "$wrapper" | grep -q '^ANDROID_SDK_ROOT=' && fail "wrapper sets an ANDROID_SDK_ROOT nobody had"
printf '%s\n' "$wrapper" >"$work/wrapper.sh"
sh -n "$work/wrapper.sh" || fail "wrapper with SDK variables is not valid sh"
pass "macos: ANDROID_HOME and JAVA_HOME in the installer's shell are exported by the wrapper"

out="$(XENON_INSTALL_OS=macos HOME="$home" JAVA_HOME=/jdk-shell bash "$installer" --dry-run \
  --hub-url http://hub:4723 --name lab-01 --enrollment-token-file "$work/token" \
  --env ANDROID_HOME=/opt/sdk --env ANDROID_SDK_ROOT=/opt/sdk --env JAVA_HOME=/opt/jdk 2>&1 </dev/null)" ||
  fail "dry run with --env SDK variables"
config="$(section "$out" "$home/.xenon/node.env")"
for want in "ANDROID_HOME='/opt/sdk'" "ANDROID_SDK_ROOT='/opt/sdk'" "JAVA_HOME='/opt/jdk'"; do
  printf '%s\n' "$config" | grep -qxF "$want" || fail "config lacks $want"
done
case "$out" in *"$token"*) fail "SDK dry run printed the token" ;; esac
pass "--env ANDROID_HOME, ANDROID_SDK_ROOT and JAVA_HOME land in node.env (loaded after the wrapper, so they win)"

for bad in 'PATH=/evil' 'LD_PRELOAD=/x' 'ANDROID_HOME_X=/x'; do
  if XENON_INSTALL_OS=macos HOME="$home" bash "$installer" --dry-run --hub-url http://hub:4723 --name lab-01 \
    --enrollment-token-file "$work/token" --env "$bad" >/dev/null 2>&1 </dev/null; then
    fail "--env $bad accepted"
  fi
done
if XENON_INSTALL_OS=macos HOME="$home" bash "$installer" --dry-run --hub-url http://hub:4723 --name lab-01 \
  --enrollment-token-file "$work/token" --env "JAVA_HOME=/it's" >/dev/null 2>&1 </dev/null; then
  fail "--env JAVA_HOME with a quote accepted"
fi
out="$(XENON_INSTALL_OS=macos HOME="$home" ANDROID_HOME="/bad'dir" JAVA_HOME=/jdk bash "$installer" --dry-run \
  --hub-url http://hub:4723 --name lab-01 --enrollment-token-file "$work/token" 2>&1 </dev/null)" ||
  fail "a quote in the shell's ANDROID_HOME killed the dry run"
case "$out" in *"ANDROID_HOME in this shell has a quote"*) ;; *) fail "no warning for the unsafe ANDROID_HOME" ;; esac
section "$out" "$home/.xenon/bin/xenon-node-service" | grep -q '^ANDROID_HOME=' && fail "unsafe ANDROID_HOME reached the wrapper"
section "$out" "$home/.xenon/bin/xenon-node-service" | grep -qx "JAVA_HOME='/jdk'" || fail "JAVA_HOME dropped with it"
pass "--env still refuses other non-XENON keys and unsafe values; the token stays out of --env"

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


# macOS: no SDK location from the shell or --env warns that Android sessions will fail; one silences it.
out="$(env -u ANDROID_HOME -u ANDROID_SDK_ROOT XENON_INSTALL_OS=macos HOME="$home" bash "$installer" --dry-run \
  --hub-url http://hub:4723 --name lab-01 --enrollment-token-file "$work/token" 2>&1 </dev/null)" || fail "dry run without SDK variables"
case "$out" in *"Android sessions will fail"*) ;; *) fail "no warning when ANDROID_HOME is missing" ;; esac
out="$(XENON_INSTALL_OS=macos HOME="$home" ANDROID_HOME=/sdk bash "$installer" --dry-run --hub-url http://hub:4723 \
  --name lab-01 --enrollment-token-file "$work/token" 2>&1 </dev/null)"
case "$out" in *"Android sessions will fail"*) fail "warned although ANDROID_HOME is in the shell" ;; esac
out="$(XENON_INSTALL_OS=macos HOME="$home" bash "$installer" --dry-run --hub-url http://hub:4723 \
  --name lab-01 --enrollment-token-file "$work/token" --env ANDROID_SDK_ROOT=/sdk 2>&1 </dev/null)"
case "$out" in *"Android sessions will fail"*) fail "warned although --env ANDROID_SDK_ROOT is given" ;; esac
out="$(env -u ANDROID_HOME -u ANDROID_SDK_ROOT XENON_INSTALL_OS=linux HOME="$home" bash "$installer" --dry-run --hub-url http://hub:4723 --name lab-01 --enrollment-token-file "$work/token" 2>&1 </dev/null)"
case "$out" in *"Android sessions will fail"*) fail "linux warned about the macOS wrapper" ;; esac
pass "macos warns that Android sessions will fail without ANDROID_HOME or ANDROID_SDK_ROOT; --env or the shell silences it"
echo "all dry-run checks passed"
