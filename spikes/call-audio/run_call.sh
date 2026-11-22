#!/usr/bin/env bash
# Drive one WebRTC call between two Android phones and record the callee with scrcpy.
#   ./run_call.sh <caller-serial> <callee-serial> <file|mic> <outdir> [sources...]
# file : the caller page sends stimulus.wav itself (app-side debug audio source)
# sources: scrcpy --audio-source names, or "tap" for the callee page's own downlink recording
# mic  : the caller sends its microphone; this Mac plays stimulus.wav through its speaker
#        (put the caller phone next to the Mac's speaker: acoustic injection)
set -euo pipefail
caller=$1 callee=$2 mode=$3 out=$4; shift 4
sources=${*:-output playback voice-call voice-call-downlink voice-call-uplink mic mic-voice-communication}
room="r$RANDOM"
extra=${EXTRA_QUERY:-}   # e.g. EXTRA_QUERY="\&proc=0"
mkdir -p "$out"
open_page() { # serial role
  adb -s "$1" shell am start -a android.intent.action.VIEW -n com.android.chrome/com.google.android.apps.chrome.Main \
    -d "http://localhost:8765/call.html?role=$2\&room=$room\&source=$mode$extra" >/dev/null
  sleep 3
  read -r w h < <(adb -s "$1" shell wm size | tail -1 | sed -E 's/.*: ([0-9]+)x([0-9]+).*/\1 \2/')
  adb -s "$1" shell input tap $((w / 2)) $((h / 2))
}
# fresh Chrome each run: leftover tabs keep calls and AudioContexts alive and starve the tap
for d in "$caller" "$callee"; do adb -s "$d" shell am force-stop com.android.chrome; done
open_page "$callee" callee
open_page "$caller" caller
for _ in $(seq 1 30); do
  grep -q "\"room\": \"$room\".*pc_connected" results/events.jsonl 2>/dev/null && break
  sleep 0.5
done
grep "\"room\": \"$room\"" results/events.jsonl | grep -q pc_connected || { echo "call did not connect" >&2; exit 1; }
echo "room $room connected"
for s in $sources; do
  if [ "$s" = tap ]; then
    # app-side downlink tap in the callee page instead of scrcpy (see web/call.html)
    curl -s -X POST "localhost:8765/cmd/$room/callee" -d "{\"type\":\"record\",\"seconds\":11,\"name\":\"tap-$mode\"}" >/dev/null
    [ "$mode" = mic ] && curl -s -X POST "localhost:8765/cmd/$room/caller" -d "{\"type\":\"record\",\"seconds\":11,\"name\":\"local-$mode\"}" >/dev/null
    sleep 13 & cap=$!
  else
    ./capture_android.sh "$callee" "$s" 12 "$out/call-$mode-$s.wav" &
    cap=$!
    # Play only once scrcpy is really recording (its WAV is growing; its log is block-buffered); a capture that never starts is recorded as a
    # failed start, and nothing is played (so the next capture cannot hear a stale stimulus).
    started=
    for _ in $(seq 1 16); do
      [ "$(stat -f %z "$out/call-$mode-$s.wav" 2>/dev/null || echo 0)" -gt 4096 ] && { started=1; break; }
      sleep 0.5
    done
    if [ -z "$started" ]; then
      if [ -n "${STRICT_START:-}" ]; then
        kill $cap 2>/dev/null || true; pkill -f "scrcpy -s $callee" 2>/dev/null || true
        echo "start_failed" > "$out/call-$mode-$s.failed"
        continue
      fi
      # Some sources (voice-call-downlink) emit nothing until the downlink carries audio, so
      # the WAV only appears once the stimulus plays. Each call is fresh, so playing is safe.
      echo "late_start" > "$out/call-$mode-$s.note"
    fi
  fi
  # what Android thinks the call is: audio mode and the usages of Chrome's active players
  { adb -s "$callee" shell dumpsys audio | grep -m1 "Actual mode"
    adb -s "$callee" shell dumpsys audio | grep "state:started" | grep -o "usage=[A-Z_]*" | sort | uniq -c
  } > "$out/call-$mode-$s.audiostate" 2>/dev/null || true
  sleep 2
  if [ "$mode" = file ]; then
    curl -s -X POST "localhost:8765/cmd/$room/caller" -d '{"type":"play"}' >/dev/null
  else
    curl -s -X POST localhost:8765/log -d "{\"room\":\"$room\",\"type\":\"mac_afplay\",\"phone_ms\":$(python3 -c 'import time;print(int(time.time()*1000))')}" >/dev/null
    afplay web/stimulus.wav
  fi
  wait $cap || true
done
curl -s -X POST "localhost:8765/cmd/$room/callee" -d '{"type":"stats"}' >/dev/null
sleep 1
echo "$room" > "$out/room-$mode.txt"
