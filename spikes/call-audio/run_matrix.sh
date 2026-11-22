#!/usr/bin/env bash
# One fresh call per (source, repeat), so one source's capture cannot affect the next.
#   ./run_matrix.sh <caller> <callee> <outdir> <repeats> [sources...]
#   EXTRA_QUERY='\&calleemic=0' ./run_matrix.sh ...   # recv-only callee (MODE_NORMAL control)
# Then: python3 summarize.py <outdir>
set -uo pipefail
caller=$1 callee=$2 out=$3 reps=$4; shift 4
sources=${*:-output playback voice-call voice-call-downlink voice-call-uplink voice-performance mic mic-voice-communication}
for r in $(seq 1 "$reps"); do
  for s in $sources; do
    d="$out/rep$r"
    mkdir -p "$d"
    ./run_call.sh "$caller" "$callee" file "$d" "$s" >/dev/null 2>"$d/$s.err" || echo "call_failed" > "$d/call-file-$s.failed"
  done
done
