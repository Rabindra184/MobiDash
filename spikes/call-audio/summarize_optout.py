#!/usr/bin/env python3
"""Tabulate run_optout.sh: per (variant, source), heard / digital silence / sound without
stimulus / no samples, plus the audio mode and player flags seen while the stimulus played.

  python3 summarize_optout.py <outdir>   -> markdown on stdout, summary.json beside the runs
"""
import glob, json, os, re, subprocess, sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
out = sys.argv[1]
VARIANTS = sys.argv[2].split(",") if len(sys.argv) > 2 else ["all", "system", "none", "manifest"]
SOURCES = ["voice-call-downlink", "voice-call", "playback", "output", "mic", "voice-performance"]
cells = defaultdict(lambda: {"heard": 0, "silent": 0, "noise": 0, "no_samples": 0,
                             "start_failed": 0, "runs": []})
flags = defaultdict(set)
modes = defaultdict(set)
# a capture that never produced a WAV at all: scrcpy hung at start (its log ends at "Device:")
for log in sorted(glob.glob(os.path.join(out, "rep*-*.wav.log"))):
    if not os.path.exists(log[:-4]):
        m = re.match(r"rep(\d+)-(all|system|none|manifest|app-none|media-all|media-none)-(.+)\.wav\.log", os.path.basename(log))
        cells[(m.group(2), m.group(3))]["start_failed"] += 1
for wav in sorted(glob.glob(os.path.join(out, "rep*-*.wav"))):
    m = re.match(r"rep(\d+)-(all|system|none|manifest|app-none|media-all|media-none)-(.+)\.wav", os.path.basename(wav))
    rep, v, s = m.groups()
    c = cells[(v, s)]
    st = wav[:-4] + ".audiostate"
    if os.path.exists(st):
        t = open(st).read()
        modes[v].update(re.findall(r"Actual mode = (\w+)", t))
        flags[v].update(re.findall(r"flags=(0x[0-9A-F]+\([^)]*\)|0x[0-9A-F]+)", t))
    if os.path.getsize(wav) <= 4096:
        c["no_samples"] += 1
        c["runs"].append({"rep": rep, "outcome": "no_samples"})
        continue
    r = json.loads(subprocess.run([sys.executable, os.path.join(HERE, "analyze.py"), wav],
                                  capture_output=True, text=True, check=True).stdout)
    if r["silent"]:
        o = "silent"
    elif r["chirp"]["found"] and r["dtmf_ok"]:
        o = "heard"
    else:
        o = "noise"
    c[o] += 1
    c["runs"].append({"rep": rep, "outcome": o, "peak_dbfs": r["peak_dbfs"],
                      "chirp": r["chirp"]["peak"], "dtmf": r["dtmf"],
                      "wer": r.get("wer"), "keywords": r.get("keywords_heard")})

def cell(c):
    n = c["heard"] + c["silent"] + c["noise"] + c["no_samples"]
    if not n and not c["start_failed"]:
        return "–"
    extra = []
    if c["silent"]: extra.append(f"{c['silent']} silent")
    if c["noise"]: extra.append(f"{c['noise']} sound, no stimulus")
    if c["no_samples"]: extra.append(f"{c['no_samples']} no samples")
    if c["start_failed"]: extra.append(f"{c['start_failed']} start failed")
    peaks = [r["peak_dbfs"] for r in c["runs"] if r["outcome"] == "heard"]
    p = f", {min(peaks):.0f}…{max(peaks):.0f} dBFS" if peaks else ""
    return f"**{c['heard']}/{n}** heard{p}" + (f" ({', '.join(extra)})" if extra else "")

print("| source | " + " | ".join(f"`{v}`" for v in VARIANTS) + " |")
print("| --- " * (len(VARIANTS) + 1) + "|")
for s in SOURCES:
    print(f"| `{s}` | " + " | ".join(cell(cells[(v, s)]) for v in VARIANTS) + " |")
print()
for v in VARIANTS:
    print(f"- `{v}`: mode {', '.join(sorted(modes[v])) or '–'}; player flags {', '.join(sorted(flags[v])) or '–'}")
json.dump({f"{v}/{s}": c for (v, s), c in cells.items()}, open(os.path.join(out, "summary.json"), "w"), indent=1)
