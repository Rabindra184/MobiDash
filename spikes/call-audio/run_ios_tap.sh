#!/usr/bin/env bash
# Record ios-call-app's downlink tap (no CoreMediaIO capture). Start this, then launch the app
# through WDA with the mode under test; the client connects as soon as the app listens.
#   ./run_ios_tap.sh <udid> <name> [seconds]
set -uo pipefail
udid=$1 name=$2 secs=${3:-45}
out=results/ios
iproxy 8301:8301 -u "$udid" >/dev/null 2>&1 &
ip=$!
iproxy 18302:8302 -u "$udid" >/dev/null 2>&1 &
ip2=$!
python3 ios_status_log.py "$out/$name.status.jsonl" --seconds "$((secs + 30))" &
python3 ios_tap_client.py "$out/$name.wav" --seconds "$secs" > "$out/$name.json"
kill $ip $ip2 2>/dev/null
python3 analyze.py "$out/$name.wav" > "$out/$name.analysis.json"
