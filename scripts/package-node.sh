#!/usr/bin/env bash
# Builds the release archive that scripts/install-node.sh downloads (docs/node-install.md).
#
#   scripts/package-node.sh <platform> [out-dir]      -> <out-dir>/xenon-node-<platform>.tar.gz
#
# Platforms and what the archive holds (top directory xenon-node-<platform>/):
#   linux-x86_64     xenon-node (static, x86_64-unknown-linux-musl)
#   linux-aarch64    xenon-node (static, aarch64-unknown-linux-musl)
#   macos-universal  xenon-node (arm64 + x86_64) and XenonCapture.app (native/ios-capture)
# Each also carries install-node.sh and VERSION.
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

build() {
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
