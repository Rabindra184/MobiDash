#!/usr/bin/env python3
"""Turn a callee downlink tap into a WAV, validate it, and compute mouth-to-ear latency.

  python3 latency.py <room> <file|mic>

Clocks: both pages estimated their offset to the Mac's clock (min-RTT of 10 round trips over
adb reverse), so stimulus_start (caller) and the tap's first sample (callee) are both in Mac
time. In mic mode the reference is the chirp in the caller page's own mic recording, so the
figure is caller-mic -> callee-decoded; afplay start-up and the air gap are reported apart.
latency = (tap first sample + chirp position in tap) - (stimulus start + chirp offset)
"""
import argparse
import json
import os
import subprocess
import sys

import numpy as np
from scipy.io import wavfile

HERE = os.path.dirname(os.path.abspath(__file__))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("room")
    ap.add_argument("mode")
    a = ap.parse_args()
    ev = [json.loads(l) for l in open(os.path.join(HERE, "results", "events.jsonl"))]
    ev = [e for e in ev if e.get("room") == a.room]
    meta = json.load(open(os.path.join(HERE, "web", "stimulus.json")))
    tap = [e for e in ev if e["type"] == "tap_saved" and e["role"] == "callee"][-1]
    clocks = {e["role"]: e for e in ev if e["type"] == "clock"}
    raw = np.fromfile(os.path.join(HERE, "results", "uploads", f"{a.room}-tap-{a.mode}.f32"),
                      dtype="<f4")
    wav = os.path.join(HERE, "results", "android", f"tap-{a.room}-{a.mode}.wav")
    os.makedirs(os.path.dirname(wav), exist_ok=True)
    wavfile.write(wav, 48000, (np.clip(raw, -1, 1) * 32767).astype(np.int16))
    r = json.loads(subprocess.run([sys.executable, os.path.join(HERE, "analyze.py"), wav],
                                  capture_output=True, text=True, check=True).stdout)
    if a.mode == "file":
        ref = [e for e in ev if e["type"] == "stimulus_start"][-1]["start_mac_ms"]
        chirp_sent = ref + meta["chirp"]["start_s"] * 1000
    else:
        # acoustic: the caller page recorded its own mic; find the chirp there (Mac clock)
        loc = [e for e in ev if e["type"] == "tap_saved" and e["role"] == "caller"][-1]
        lraw = np.fromfile(os.path.join(HERE, "results", "uploads", f"{a.room}-local-mic.f32"), dtype="<f4")
        lwav = os.path.join(HERE, "results", "android", f"local-{a.room}-mic.wav")
        wavfile.write(lwav, 48000, (np.clip(lraw, -1, 1) * 32767).astype(np.int16))
        lr = json.loads(subprocess.run([sys.executable, os.path.join(HERE, "analyze.py"), lwav],
                                       capture_output=True, text=True, check=True).stdout)
        r["caller_mic"] = lr
        chirp_sent = loc["first_sample_mac_ms"] + lr["chirp"]["at_s"] * 1000
        afplay = [e for e in ev if e["type"] == "mac_afplay"][-1]["phone_ms"]
        r["afplay_to_caller_mic_ms"] = round(chirp_sent - afplay - meta["chirp"]["start_s"] * 1000, 1)
    if r["chirp"]["found"]:
        r["mouth_to_ear_ms"] = round(tap["first_sample_mac_ms"] + r["chirp"]["at_s"] * 1000 - chirp_sent, 1)
        # speech onset: first VAD segment that starts after the chirp
        speech = [s for s in r["vad"]["segments_s"] if s[0] > r["chirp"]["at_s"] + 0.3]
        if speech:
            r["speech_onset_after_chirp_s"] = round(speech[0][0] - r["chirp"]["at_s"], 3)
    r["clock_rtt_ms"] = {k: v["rtt_ms"] for k, v in clocks.items()}
    print(json.dumps(r))


if __name__ == "__main__":
    main()
