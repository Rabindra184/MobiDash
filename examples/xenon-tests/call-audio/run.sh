#!/usr/bin/env bash
# Runs the two-phone call-audio example (call-audio-webrtc.yaml): serves the stand-in VoIP app,
# reverses its port to both phones, runs the test, then removes the reverses and stops the server.
#   examples/xenon-tests/call-audio/run.sh <caller-serial> <callee-serial> [out-dir]
# Environment: XENON_NODE (xenon-node binary, default target/release/xenon-node),
# XENON_ANDROID_AGENT (agent APKs), XENON_WHISPER_MODEL (default ~/.cache/whisper-ggml/ggml-base.en.bin
# when present; without a model the speech check reports unsupported).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
caller=${1:?caller serial}
callee=${2:?callee serial}
out=${3:-$root/xenon-results/call-audio-$(date +%Y%m%d-%H%M%S)}
node=${XENON_NODE:-$root/target/release/xenon-node}
# The page's origin must stay http://localhost:8765: Chrome keeps the microphone grant per origin.
port=8765
model=$HOME/.cache/whisper-ggml/ggml-base.en.bin
if [ -z "${XENON_WHISPER_MODEL:-}" ] && [ -f "$model" ]; then export XENON_WHISPER_MODEL=$model; fi

mkdir -p "$out"
python3 "$here/fixtures/server.py" --port "$port" >"$out/server.log" 2>&1 &
server=$!
cleanup() {
  kill "$server" 2>/dev/null || true
  for d in "$caller" "$callee"; do adb -s "$d" reverse --remove "tcp:$port" 2>/dev/null || true; done
}
trap cleanup EXIT
for _ in $(seq 1 20); do
  curl -sf "http://127.0.0.1:$port/stimulus.json" >/dev/null && break
  sleep 0.2
done
for d in "$caller" "$callee"; do adb -s "$d" reverse "tcp:$port" "tcp:$port" >/dev/null; done

status=0
"$node" run-test "$here/call-audio-webrtc.yaml" --device "caller=$caller" --device "callee=$callee" \
  --out "$out" || status=$?
echo "results in $out (page events in server.log)"
exit $status
