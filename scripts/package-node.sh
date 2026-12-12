#!/usr/bin/env bash
# Builds the release archive that scripts/install-node.sh downloads (docs/node-install.md).
#
#   scripts/package-node.sh <platform> [out-dir]      -> <out-dir>/xenon-node-<platform>.tar.gz
#
# Platforms and what the archive holds (top directory xenon-node-<platform>/):
#   linux-x86_64     xenon-node (static, x86_64-unknown-linux-musl)
#   linux-aarch64    xenon-node (static, aarch64-unknown-linux-musl)
#   macos-universal  xenon-node (arm64 + x86_64) and XenonCapture.app (native/ios-capture)
# Each also carries install-node.sh, VERSION and the Xenon Android agent
# (android-agent/agent-debug.apk and agent-debug-androidTest.apk, native/android-agent, with the
# on-phone shaper of ADR-0049). The archive layout is the installer's contract (ADR-0021).
#
# The agent APKs are built once per release, not per platform (release.yml), and taken from
# XENON_ANDROID_AGENT_APKS: a directory holding both, directly or as Gradle's build output
# (debug/, androidTest/debug/). Unset, the repository's own build output is used. Packaging fails
# when they are missing; XENON_ANDROID_AGENT_APKS=none packages without them, and a Node installed
# from that archive advertises no shaping for real phones.
#
# The iOS input runner is not included: it is built from a WebDriverAgent fork and signed with
# the lab's own Apple team (native/ios-input-runner/build.sh).
#
# XENON_VERSION overrides the version written to VERSION (default: git describe).
# Cross-linking linux-aarch64 on x86_64 needs CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
platform="${1:?usage: package-node.sh <linux-x86_64|linux-aarch64|macos-universal> [out-dir]}"
out="${2:-$root/dist}"
target_dir="${CARGO_TARGET_DIR:-$root/target}"
version="${XENON_VERSION:-$(git -C "$root" describe --tags --always --dirty 2>/dev/null || echo unknown)}"

stage="$(mktemp -d "${TMPDIR:-/tmp}/xenon-package.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
dir="$stage/xenon-node-$platform"
mkdir -p "$dir" "$out"

# Before the slow builds, so a missing agent fails at once.
agent_src="${XENON_ANDROID_AGENT_APKS:-$root/native/android-agent/agent/build/outputs/apk}"
find_apk() {
  local f
  for f in "$agent_src/$1" "$agent_src/debug/$1" "$agent_src/androidTest/debug/$1"; do
    if [ -f "$f" ]; then
      printf '%s' "$f"
      return 0
    fi
  done
  return 1
}
if [ "$agent_src" = none ]; then
  echo "packaging without the Android agent (XENON_ANDROID_AGENT_APKS=none)" >&2
else
  if ! app_apk="$(find_apk agent-debug.apk)" || ! test_apk="$(find_apk agent-debug-androidTest.apk)"; then
    echo "no Android agent APKs under $agent_src: build them (gradle -p native/android-agent assembleDebug assembleDebugAndroidTest), point XENON_ANDROID_AGENT_APKS at them, or set it to none" >&2
    exit 1
  fi
  mkdir -p "$dir/android-agent"
  cp "$app_apk" "$dir/android-agent/agent-debug.apk"
  cp "$test_apk" "$dir/android-agent/agent-debug-androidTest.apk"
  chmod 644 "$dir/android-agent/"*.apk
fi

# The version the Node reports (crates/xenon-node/src/lib.rs VERSION): v0.4.1 reports 0.4.1. Only
# a release tag: a checkout between tags (v0.4.1-3-gabc1234), dirty or untagged keeps the crate's.
node_version=""
case "$version" in
  *-dirty | *-[0-9]*-g[0-9a-f]*) ;;
  v[0-9]*.[0-9]*.[0-9]*) node_version="${version#v}" ;;
esac

build() {
  XENON_NODE_VERSION="$node_version" \
    cargo build --release --locked -p xenon-node --target "$1" --manifest-path "$root/Cargo.toml" >&2
  printf '%s' "$target_dir/$1/release/xenon-node"
}

case "$platform" in
  linux-x86_64) cp "$(build x86_64-unknown-linux-musl)" "$dir/xenon-node" ;;
  linux-aarch64) cp "$(build aarch64-unknown-linux-musl)" "$dir/xenon-node" ;;
  macos-universal)
    arm="$(build aarch64-apple-darwin)"
    intel="$(build x86_64-apple-darwin)"
    lipo -create -output "$dir/xenon-node" "$arm" "$intel"
    codesign --force --sign - "$dir/xenon-node" >/dev/null
    # Ad hoc on purpose: an archive must not carry whichever personal certificate the machine
    # that packaged it happens to hold. The installer signs the helper on the Node's Mac
    # (--codesign-identity, ADR-0022).
    app="$(XENON_CAPTURE_UNIVERSAL=1 XENON_CODESIGN_IDENTITY="${XENON_CODESIGN_IDENTITY:--}" "$root/native/ios-capture/build-app.sh")"
    cp -R "$app" "$dir/XenonCapture.app"
    ;;
  *)
    echo "unknown platform $platform" >&2
    exit 1
    ;;
esac

chmod 755 "$dir/xenon-node"
cp "$root/scripts/install-node.sh" "$dir/install-node.sh"
printf '%s\n' "$version" >"$dir/VERSION"
archive="$out/xenon-node-$platform.tar.gz"
# COPYFILE_DISABLE keeps macOS tar from adding ._ resource-fork files.
COPYFILE_DISABLE=1 tar -czf "$archive" -C "$stage" "xenon-node-$platform"
echo "$archive"
