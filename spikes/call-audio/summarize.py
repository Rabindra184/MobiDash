#!/usr/bin/env python3
"""Tabulate a run_matrix.sh directory: per source, how many repeats heard the stimulus.

  python3 summarize.py <outdir>   -> markdown table on stdout, summary.json beside the runs
"""
import glob
import json
import os
import subprocess
import sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
out = sys.argv[1]
rows = defaultdict(lambda: {"heard": 0, "silent": 0, "noise_only": 0, "start_failed": 0,
                            "wer": [], "keywords": [], "peak_dbfs": [], "mode": set()})
for rep in sorted(glob.glob(os.path.join(out, "rep*"))):
    for f in glob.glob(os.path.join(rep, "call-file-*.failed")):
        rows[os.path.basename(f)[10:-7]]["start_failed"] += 1
    for wav in glob.glob(os.path.join(rep, "call-file-*.wav")):
        src = os.path.basename(wav)[10:-4]
        r = json.loads(subprocess.run([sys.executable, os.path.join(HERE, "analyze.py"), wav],
                                      capture_output=True, text=True, check=True).stdout)
        row = rows[src]
        st = wav[:-4] + ".audiostate"
        if os.path.exists(st):
            m = [l.split("=")[-1].strip() for l in open(st) if "mode" in l]
            row["mode"].update(m)
        if r["silent"]:
            row["silent"] += 1
        elif r["chirp"]["found"] and r["dtmf_ok"]:
            row["heard"] += 1
            row["wer"].append(r.get("wer"))
            row["keywords"].append(r.get("keywords_heard"))
            row["peak_dbfs"].append(r["peak_dbfs"])
        else:
            row["noise_only"] += 1
print("| source | heard | silent | sound, no stimulus | start failed | peak dBFS | WER | keywords | mode |")
print("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
summary = {}
for src in sorted(rows):
    r = rows[src]
    r["mode"] = sorted(r["mode"])
    summary[src] = r
    peaks = f"{min(r['peak_dbfs']):.0f}…{max(r['peak_dbfs']):.0f}" if r["peak_dbfs"] else "–"
    wer = ", ".join(f"{w:.2f}" for w in r["wer"] if w is not None) or "–"
    print(f"| `{src}` | {r['heard']} | {r['silent']} | {r['noise_only']} | {r['start_failed']} | "
          f"{peaks} | {wer} | {', '.join(r['keywords']) or '–'} | {', '.join(r['mode']) or '–'} |")
json.dump(summary, open(os.path.join(out, "summary.json"), "w"), indent=1)
