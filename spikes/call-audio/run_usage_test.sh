#!/usr/bin/env bash
# Which scrcpy sources hear a downlink played with USAGE_VOICE_COMMUNICATION (native VoIP apps)
# versus USAGE_MEDIA? No call, no Chrome: voip-player/ plays the stimulus as the shell user.
#   ./run_usage_test.sh <serial> <outdir> [repeats]
set -uo pipefail
serial=$1 out=$2 reps=${3:-2}
mkdir -p "$out"
voip-player/build.sh >/dev/null
ffmpeg -loglevel error -y -i web/stimulus.wav -f s16le -ac 1 -ar 48000 "$out/stimulus.pcm"
adb -s "$serial" push voip-player/build/voip-player.jar "$out/stimulus.pcm" /data/local/tmp/ >/dev/null
for r in $(seq 1 "$reps"); do
  for usage in voice_communication voice_communication_nocapture media; do
    for s in output playback voice-call voice-call-downlink voice-performance mic; do
      f="$out/rep$r-$usage-$s.wav"
      ./capture_android.sh "$serial" "$s" 11 "$f" & cap=$!
      ok=
      for _ in $(seq 1 16); do [ "$(stat -f %z "$f" 2>/dev/null || echo 0)" -gt 4096 ] && { ok=1; break; }; sleep 0.5; done
      if [ -z "$ok" ]; then kill $cap 2>/dev/null; pkill -f "scrcpy -s $serial"; echo start_failed > "${f%.wav}.failed"; continue; fi
      sleep 1.5
      adb -s "$serial" shell CLASSPATH=/data/local/tmp/voip-player.jar app_process / VoipPlayer \
        /data/local/tmp/stimulus.pcm "$usage" > "${f%.wav}.player" 2>&1
      wait $cap
    done
  done
done
