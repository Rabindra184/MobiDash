#!/usr/bin/env bash
# Builds XenonCapture.app, the iOS screen capture helper the Node launches (docs/adr/0006).
#
#   native/ios-capture/build-app.sh            -> native/ios-capture/build/XenonCapture.app
#   XENON_CAPTURE_BUNDLE_ID=com.acme.capture native/ios-capture/build-app.sh
#
# It must run as its own app (started through LaunchServices) so macOS gives it its own camera
# permission. The first stream on a host shows a camera prompt that an operator must allow once.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
bundle_id="${XENON_CAPTURE_BUNDLE_ID:-dev.xenon.ios-capture}"
app="$here/build/XenonCapture.app"

# XENON_CAPTURE_UNIVERSAL=1 builds for arm64 and x86_64 (the release archive, scripts/package-node.sh).
arch_args=()
if [ "${XENON_CAPTURE_UNIVERSAL:-}" = 1 ]; then
  arch_args=(--arch arm64 --arch x86_64)
fi
swift build -c release --package-path "$here" ${arch_args[@]+"${arch_args[@]}"} >&2
bin_dir="$(swift build -c release --package-path "$here" ${arch_args[@]+"${arch_args[@]}"} --show-bin-path)"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$bin_dir/xenon-ios-capture" "$app/Contents/MacOS/xenon-ios-capture"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${bundle_id}</string>
  <key>CFBundleName</key><string>Xenon Capture</string>
  <key>CFBundleExecutable</key><string>xenon-ios-capture</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>LSUIElement</key><true/>
  <key>NSCameraUsageDescription</key><string>Xenon captures the screens of USB-connected iOS devices for remote viewing.</string>
</dict>
</plist>
PLIST
codesign --force --sign - "$app" >/dev/null
echo "$app"
