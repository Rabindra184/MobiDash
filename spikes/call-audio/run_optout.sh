#!/usr/bin/env bash
# Do apps' capture opt-outs block scrcpy's audio sources? optout-app/ plays the stimulus with
# USAGE_VOICE_COMMUNICATION in MODE_IN_COMMUNICATION, holding the mic, under its own uid.
#   ./run_optout.sh <serial> <outdir> [repeats] [variants...] 
# variants: all | system | none (track policy, manifest allows capture) |
#           manifest (allowAudioPlaybackCapture=false, track policy left unset)
#           app-none (AudioManager.setAllowedCapturePolicy(NONE), track policy unset)
#           media-all | media-none (controls: USAGE_MEDIA, no call mode, no mic)
# Repeats are the outer loop so controls (all) interleave with opt-outs. One fresh app launch
# per run, force-stopped after. Installs both APKs and uninstalls them on exit.
set -uo pipefail
serial=$1 out=$2 reps=${3:-3}; shift 3 2>/dev/null || shift $#
variants=${*:-all system none manifest}
sources=${SOURCES:-voice-call-downlink voice-call playback output mic voice-performance}
P=dev.xenon.spike.optout
mkdir -p "$out"
adb() { command adb -s "$serial" "$@"; }
cleanup() {
  adb shell am force-stop $P; adb shell am force-stop $P.nocap
  [ -n "${KEEP_APP:-}" ] || { adb uninstall $P >/dev/null; adb uninstall $P.nocap >/dev/null; }
  pkill -f "scrcpy -s $serial" 2>/dev/null || true
}
trap cleanup EXIT
optout-app/build.sh >/dev/null
adb install -g -r optout-app/build/$P.apk >/dev/null && adb install -g -r optout-app/build/$P.nocap.apk >/dev/null
for r in $(seq 1 "$reps"); do
  for v in $variants; do
    pkg=$P extra="--ez mic true"
    case $v in
      manifest) pkg=$P.nocap policy=default ;;
      app-none) policy=default extra="$extra --es app_policy none" ;;
      media-*) policy=${v#media-} extra="--ez mic false --ez call false --es usage media" ;;
      *) policy=$v ;;
    esac
    for s in $sources; do
      f="$out/rep$r-$v-$s.wav"
      adb shell am force-stop $P; adb shell am force-stop $P.nocap; adb logcat -c
      adb shell am start -W -n $pkg/$P.CallActivity --es policy $policy $extra >/dev/null
      sleep 1.5
      ./capture_android.sh "$serial" "$s" 12 "$f" & cap=$!
      # scrcpy's log is block-buffered: a capture is running once its WAV grows
      ok=
      for _ in $(seq 1 12); do [ "$(stat -f %z "$f" 2>/dev/null || echo 0)" -gt 4096 ] && { ok=1; break; }; sleep 0.5; done
      [ -n "$ok" ] || echo late_start > "${f%.wav}.note"
      sleep 1
      adb shell am broadcast -a $P.PLAY -p $pkg >/dev/null
      sleep 2   # sample the audio state while the stimulus plays
      adb shell dumpsys audio > "${f%.wav}.dumpsys" 2>/dev/null
      d="${f%.wav}.dumpsys"
      { grep -m1 "Actual mode" "$d"
        grep "type:android.media.AudioTrack" "$d" | grep "state:started" | sed -E 's/^ +//'
        grep -m1 "Active communication device" "$d" | sed -E 's/^ +//; s/ name:.*//'
        grep -A12 -- "- STREAM_VOICE_CALL:" "$d" | grep -m1 -E "^ +Current:" | sed -E 's/^ +/voice_call_volume /'
      } > "${f%.wav}.audiostate"
      wait $cap
      adb logcat -d -s XenonOptout > "${f%.wav}.applog"
      echo "rep$r $v $s $(stat -f %z "$f" 2>/dev/null || echo 0)B"
    done
  done
done
