#!/usr/bin/env bash
# Builds XenonCapture.app, the iOS screen capture helper the Node launches (docs/adr/0006).
#
#   native/ios-capture/build-app.sh            -> native/ios-capture/build/XenonCapture.app
#   XENON_CAPTURE_BUNDLE_ID=com.acme.capture native/ios-capture/build-app.sh
#
# It must run as its own app (started through LaunchServices) so macOS gives it its own camera
# permission. The first stream on a host shows a camera prompt that an operator must allow once.
#
# Signing (XENON_CODESIGN_IDENTITY): macOS ties the camera permission to the code signature. An
# ad-hoc signature names the exact binary, so every rebuild is a new app and prompts again; a
# certificate's signature names the bundle id and the certificate, so the permission survives
# rebuilds and upgrades. The free "Apple Development" certificate Xcode makes for any Apple ID is
# enough (it lasts a year).
#   unset or "auto"   the first Apple Development certificate in the keychain, else ad hoc
#   "-"               ad hoc
#   anything else     passed to codesign (a certificate name or SHA-1)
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
identity="${XENON_CODESIGN_IDENTITY:-auto}"
if [ "$identity" = "auto" ]; then
  # The SHA-1, not the name: the name holds the Apple ID's email address.
  identity="$(security find-identity -v -p codesigning 2>/dev/null | awk '/"Apple Development: / { print $2; exit }')"
  identity="${identity:--}"
fi
if [ "$identity" = "-" ]; then
  echo "note: signing ad hoc: macOS will ask for camera permission again after every rebuild (see XENON_CODESIGN_IDENTITY above)" >&2
fi
# The identifier is fixed so the signature's requirement does not depend on the file name.
if ! codesign --force --sign "$identity" --identifier "$bundle_id" "$app" >/dev/null 2>&1; then
  [ "$identity" != "-" ] || { echo "error: codesign failed" >&2; exit 1; }
  echo "warning: could not sign with the certificate (locked keychain?); signing ad hoc instead" >&2
  codesign --force --sign - --identifier "$bundle_id" "$app" >/dev/null
fi
echo "$app"
