#!/usr/bin/env bash
# Latency repeats (app-side inject + tap), acoustic injection in a call, and an acoustic control
# (Pixel mic, no call, Mac speaker playing) — the runs behind the README's latency and
# injection tables.
set -uo pipefail
G=381103b720057ece P=48241FDAS000BM
out=results/android/pixel9-a17-final; mkdir -p "$out"
: > "$out/latency.jsonl"
for i in 1 2 3 4 5 6; do
  ./run_call.sh $G $P file "$out" tap >/dev/null 2>&1 || continue
  python3 latency.py "$(cat "$out/room-file.txt")" file >> "$out/latency.jsonl" 2>/dev/null
done
: > "$out/acoustic-call.jsonl"
for i in 1 2 3; do
  ./run_call.sh $G $P mic "$out" tap >/dev/null 2>&1 || continue
  python3 latency.py "$(cat "$out/room-mic.txt")" mic >> "$out/acoustic-call.jsonl" 2>/dev/null
done
for d in $G $P; do adb -s $d shell am force-stop com.android.chrome; done
: > "$out/acoustic-control.jsonl"
for i in 1 2 3; do
  f="$out/control-pixel-mic-$i.wav"
  ./capture_android.sh $P mic 11 "$f" & cap=$!
  until [ "$(stat -f %z "$f" 2>/dev/null || echo 0)" -gt 4096 ]; do sleep 0.3; done
  sleep 1; afplay web/stimulus.wav; wait $cap
  python3 analyze.py "$f" >> "$out/acoustic-control.jsonl"
done
