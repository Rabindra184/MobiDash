#!/usr/bin/env bash
# One iOS call-audio app run: start the CoreMediaIO capture first, then (caller of this script)
# launches ios-call-app with the given mode through WDA and reads the app's on-screen status
# (audio mode, route, plays) during the delay before the first play.
#   ./run_ios_app.sh <udid> <name> <seconds>      # then launch the app within ~8 s
set -uo pipefail
udid=$1 name=$2 secs=$3
out=results/ios
iproxy 18302:8302 -u "$udid" >/dev/null 2>&1 &
ip2=$!
python3 ios_status_log.py "$out/$name.status.jsonl" --seconds "$secs" &
open -W -n --stdout "$PWD/$out/$name.json" --stderr /dev/null ios-audio-probe/build/IOSAudioProbe.app \
  --args "$secs" "$PWD/$out/$name.wav" --video
kill $ip2 2>/dev/null
python3 analyze.py "$out/$name.wav" > "$out/$name.analysis.json"
