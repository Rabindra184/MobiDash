#!/usr/bin/env python3
"""Build the stimulus the spike plays into a call.

Layout (48 kHz mono, 16-bit):
  0.00 s  silence 1.0 s
  1.00 s  marker chirp, 1->4 kHz linear, 250 ms   (cross-correlation anchor)
  1.25 s  silence 0.75 s
  2.00 s  spoken phrase (macOS `say`)              (VAD onset + whisper)
  ...     silence 0.5 s
  ...     DTMF "1 5 9 #", 100 ms tones, 100 ms gaps (Goertzel decode)
  ...     silence 1.0 s

Writes stimulus.wav and stimulus.json (offsets the analyzer needs).
"""
import json
import os
import subprocess
import sys
import tempfile

import numpy as np
from scipy.io import wavfile
from scipy.signal import chirp, resample_poly

SR = 48000
# Not a pangram: whisper has seen "the quick brown fox" so often that it fills it in from
# fragments. A name and an uncommon word make keyword checks honest.
PHRASE = "Ingrid Okafor will meet the courier near the station on Thursday"
KEYWORDS = ["ingrid", "okafor", "courier", "station", "thursday"]
DTMF = {
    "1": (697, 1209), "2": (697, 1336), "3": (697, 1477),
    "4": (770, 1209), "5": (770, 1336), "6": (770, 1477),
    "7": (852, 1209), "8": (852, 1336), "9": (852, 1477),
    "*": (941, 1209), "0": (941, 1336), "#": (941, 1477),
}
DIGITS = "159#"


def marker_chirp():
    t = np.arange(int(0.25 * SR)) / SR
    c = chirp(t, f0=1000, f1=4000, t1=t[-1], method="linear")
    return (c * np.hanning(len(c)) ** 0.25).astype(np.float32)


def speech(phrase):
    with tempfile.TemporaryDirectory() as d:
        aiff = os.path.join(d, "p.aiff")
        wav = os.path.join(d, "p.wav")
        subprocess.run(["say", "-o", aiff, phrase], check=True)
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", aiff, "-ac", "1", "-ar",
                        str(SR), wav], check=True)
        _, s = wavfile.read(wav)
    s = s.astype(np.float32) / 32768.0
    return s / (np.max(np.abs(s)) + 1e-9) * 0.7


def dtmf(digits):
    out = []
    t = np.arange(int(0.1 * SR)) / SR
    for d in digits:
        lo, hi = DTMF[d]
        out.append(0.35 * (np.sin(2 * np.pi * lo * t) + np.sin(2 * np.pi * hi * t)))
        out.append(np.zeros(int(0.1 * SR)))
    return np.concatenate(out).astype(np.float32)


def main(out_dir):
    z = lambda s: np.zeros(int(s * SR), dtype=np.float32)
    parts, meta, cursor = [], {}, 0

    def add(name, arr):
        nonlocal cursor
        meta[name] = {"start_s": cursor / SR, "dur_s": len(arr) / SR}
        parts.append(arr)
        cursor += len(arr)

    add("lead", z(1.0))
    add("chirp", marker_chirp() * 0.8)
    add("gap1", z(0.75))
    add("speech", speech(PHRASE))
    add("gap2", z(0.5))
    add("dtmf", dtmf(DIGITS))
    add("tail", z(1.0))
    sig = np.concatenate(parts)
    wavfile.write(os.path.join(out_dir, "stimulus.wav"), SR, (sig * 32767).astype(np.int16))
    wavfile.write(os.path.join(out_dir, "chirp.wav"), SR, (marker_chirp() * 32767).astype(np.int16))
    meta.update({"sample_rate": SR, "phrase": PHRASE, "keywords": KEYWORDS, "dtmf": DIGITS,
                 "total_s": len(sig) / SR})
    with open(os.path.join(out_dir, "stimulus.json"), "w") as f:
        json.dump(meta, f, indent=2)
    print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "web"))
