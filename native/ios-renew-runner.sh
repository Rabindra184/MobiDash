#!/usr/bin/env bash
# Renews the provisioning profile of an iOS runner by rebuilding it (ADR-0022, XEN-046).
#
#   native/ios-renew-runner.sh input     # the input runner     (native/ios-input-runner)
#   native/ios-renew-runner.sh wda       # WebDriverAgent       (native/ios-wda)
#
# A free Apple team's profiles last 7 days. Xcode keeps the profile it made in a cache and a plain
# rebuild embeds the cached one again, however close to its end. So this moves the runner's cached
# profile aside first; Xcode then asks Apple for a new one, good for 7 days from now. The new build
# is made beside the current one and swapped in only when it succeeded: a failed renewal (no
# network, Xcode signed out) leaves the working runner and its profile exactly as they were.
#
# Nothing may be running from the build while it is swapped. The Node, which runs this through
# XENON_IOS_RENEW_COMMAND, waits until no runner is in use; by hand, stop iOS streams and sessions
# first.
#
# Settings (environment), besides those of the build script it calls (XENON_DEVELOPMENT_TEAM, the
# bundle id, ...):
#   XENON_INPUT_RUNNER_SOURCE  the WebDriverAgent fork the input runner is built from. Both build
#                           scripts read XENON_WDA_SOURCE, and they need different checkouts (the
#                           fork; Appium's own WebDriverAgent), so a command that renews both
#                           kinds, as the Node's does, names the fork with this instead. It is
#                           used for "input" only. By hand, XENON_WDA_SOURCE works as before.
#   XENON_RENEW_RUNNER      "input" or "wda", when not given as the argument (the Node sets it)
#   XENON_RENEW_XCTESTRUN   the xctestrun the Node is configured with (the Node sets it). If a new
#                           Xcode changed the file's name, a link with the old name is left.
#   XENON_BUILD_DIR         the runner's build directory, default native/<runner>/build
#
# Prints the xctestrun path. Needs Xcode signed in to the Apple ID, as the first build did.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
kind="${1:-${XENON_RENEW_RUNNER:-}}"
case "$kind" in
  input)
    script="$here/ios-input-runner/build.sh"
    bundle_id="${XENON_INPUT_RUNNER_BUNDLE_ID:-dev.xenon.InputAgent}"
    if [ -n "${XENON_INPUT_RUNNER_SOURCE:-}" ]; then export XENON_WDA_SOURCE="$XENON_INPUT_RUNNER_SOURCE"; fi
    ;;
  wda)
    script="$here/ios-wda/build.sh"
    bundle_id="${XENON_WDA_BUNDLE_ID:-com.xenon.WebDriverAgentRunner}"
    ;;
  *)
    echo "usage: $0 input|wda" >&2
    exit 2
    ;;
esac
build="${XENON_BUILD_DIR:-$(dirname "$script")/build}"
new="$build.renew"
aside="$build.replaced-profiles"

# The expiry date inside a profile: it is a signed envelope around a readable property list.
# Both print nothing, and still succeed, when there is no build or no profile yet (a first run).
expiry() {
  { LC_ALL=C grep -a -A1 '<key>ExpirationDate</key>' "$1" 2>/dev/null || true; } |
    LC_ALL=C sed -n 's/.*<date>\(.*\)<\/date>.*/\1/p' | head -1
}
embedded_profile() {
  { find "$1" -path '*-Runner.app/embedded.mobileprovision' 2>/dev/null || true; } | head -1
}

before=""
current="$(embedded_profile "$build")"
if [ -n "$current" ]; then before="$(expiry "$current")"; fi

# Move the cached profiles of this runner aside (the test runner app's id ends in .xctrunner).
rm -rf "$aside"
mkdir -p "$aside"
moved=0
for cache in "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles" "$HOME/Library/MobileDevice/Provisioning Profiles"; do
  [ -d "$cache" ] || continue
  for profile in "$cache"/*.mobileprovision; do
    [ -f "$profile" ] || continue
    if LC_ALL=C grep -a -q -F ".$bundle_id.xctrunner<" "$profile" || LC_ALL=C grep -a -q -F ".$bundle_id<" "$profile"; then
      mkdir -p "$aside/$moved"
      printf '%s\n' "$cache" >"$aside/$moved/from"
      mv "$profile" "$aside/$moved/"
      moved=$((moved + 1))
    fi
  done
done

restore() {
  local slot from
  for slot in "$aside"/*/; do
    [ -f "$slot/from" ] || continue
    from="$(cat "$slot/from")"
    # -n: a profile Xcode made meanwhile is the newer one and stays.
    mv -n "$slot"/*.mobileprovision "$from/" 2>/dev/null || true
  done
  rm -rf "$aside" "$new"
}

# A Node that stops ends this script with SIGTERM: leave things as they were found.
trap 'restore; exit 143' INT TERM

rm -rf "$new"
if ! built="$(XENON_BUILD_DIR="$new" "$script")"; then
  restore
  echo "error: renewal failed; the current $kind runner and its profile are unchanged" >&2
  exit 1
fi
after="$(expiry "$(embedded_profile "$new")")"
if [ -z "$after" ]; then
  restore
  echo "error: the rebuilt $kind runner has no provisioning profile; the current runner is unchanged" >&2
  exit 1
fi

trap - INT TERM
rm -rf "$build.old"
if [ -d "$build" ]; then mv "$build" "$build.old"; fi
mv "$new" "$build"
rm -rf "$build.old"
xctestrun="$build${built#"$new"}"

# The Node holds a fixed path, and the file's name carries the SDK version.
configured="${XENON_RENEW_XCTESTRUN:-}"
if [ -n "$configured" ] && [ ! -e "$configured" ]; then
  if [ "$(dirname "$configured")" = "$(dirname "$xctestrun")" ]; then
    ln -sf "$(basename "$xctestrun")" "$configured"
  else
    echo "warning: the Node uses $configured, which this did not rebuild; point it at $xctestrun" >&2
  fi
fi

echo "renewed the $kind runner: profile ${before:+was valid until $before, }now valid until $after" >&2
if [ -n "$before" ] && [ "$before" = "$after" ]; then
  echo "warning: Apple returned a profile with the same expiry; nothing was gained" >&2
fi
echo "$xctestrun"
