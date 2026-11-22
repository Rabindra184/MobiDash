#!/usr/bin/env bash
# Baseline outside a call: Chrome plays stimulus.wav as ordinary media while scrcpy records
# each audio source in turn.   ./run_media_baseline.sh <serial> <outdir> [sources...]
set -euo pipefail
serial=$1 out=$2; shift 2
sources=${*:-output playback mic mic-voice-communication voice-call voice-call-downlink voice-call-uplink voice-performance}
mkdir -p "$out"
for s in $sources; do
  ./capture_android.sh "$serial" "$s" 10 "$out/media-$s.wav" &
  cap=$!
  sleep 1
  adb -s "$serial" shell am start -a android.intent.action.VIEW -n com.android.chrome/com.google.android.apps.chrome.Main \
    -d "http://localhost:8765/media.html?t=$RANDOM" >/dev/null
  sleep 2
  read -r w h < <(adb -s "$serial" shell wm size | tail -1 | sed -E 's/.*: ([0-9]+)x([0-9]+).*/\1 \2/')
  adb -s "$serial" shell input tap $((w / 2)) $((h / 2))
  wait $cap || true
  adb -s "$serial" shell input keyevent KEYCODE_HOME
  sleep 1
done
