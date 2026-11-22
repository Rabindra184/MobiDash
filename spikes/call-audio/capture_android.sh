#!/usr/bin/env bash
# Record one scrcpy audio source from an Android phone to a WAV (raw PCM, 48 kHz stereo).
#   ./capture_android.sh <serial> <source> <seconds> <out.wav>
# Needs scrcpy >= 3.2 (voice-call sources) and Android 11+ for any audio capture.
# The scrcpy client's own log (which says whether the source was refused) goes to <out>.log.
set -euo pipefail
serial=$1 source=$2 secs=$3 out=$4
scrcpy -s "$serial" --no-video --no-playback --no-control --no-window \
  --audio-source="$source" --audio-codec=raw --record="$out" --time-limit="$secs" \
  >"$out.log" 2>&1 || echo "scrcpy exited $? (see $out.log)" >&2
