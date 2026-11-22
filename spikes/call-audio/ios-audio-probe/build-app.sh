#!/usr/bin/env bash
# Wrap the probe in an app bundle so macOS gives it its own camera permission (ADR-0006).
#   ./build-app.sh && open -W -n build/IOSAudioProbe.app --args 10 /abs/path/out.wav \
#        --stdout /abs/path/out.json
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
app="$here/build/IOSAudioProbe.app"
swift build -c release --package-path "$here"
rm -rf "$app"; mkdir -p "$app/Contents/MacOS"
cp "$here/.build/release/ios-audio-probe" "$app/Contents/MacOS/"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>dev.xenon.spike.ios-audio-probe</string>
  <key>CFBundleName</key><string>iOS Audio Probe</string>
  <key>CFBundleExecutable</key><string>ios-audio-probe</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
  <key>NSCameraUsageDescription</key><string>Xenon spike: capture iPhone audio over USB.</string>
  <key>NSMicrophoneUsageDescription</key><string>Xenon spike: capture iPhone audio over USB.</string>
</dict></plist>
PLIST
codesign --force --sign - "$app" >/dev/null
echo "$app"
