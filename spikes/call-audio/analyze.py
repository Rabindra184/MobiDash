#!/usr/bin/env python3
"""Validate a captured WAV against the stimulus, three ways, and print one JSON line.

  python3 analyze.py <captured.wav> [--whisper-model PATH] [--ref-chirp web/chirp.wav]

1. Energy VAD (model-free): 20 ms frames, adaptive noise floor, speech when a frame is
   > floor + 12 dB for >= 3 frames, ends after 300 ms below. Reports segments and onsets.
2. Marker chirp: normalised cross-correlation (FFT) against the 250 ms 1->4 kHz chirp.
   Peak > 0.3 means the stimulus reached this recording; its position is the arrival time.
3. DTMF: Goertzel on 40 ms frames to read the digit sequence back (one-way audio check that
   survives codecs that mangle speech).
4. Speech-to-text: whisper.cpp (`whisper-cli`), keyword match and word error rate against
   the phrase in web/stimulus.json.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile

import numpy as np
from scipy.io import wavfile
from scipy.signal import fftconvolve, resample_poly

HERE = os.path.dirname(os.path.abspath(__file__))
SR = 48000
DTMF_LO = [697, 770, 852, 941]
DTMF_HI = [1209, 1336, 1477]
KEYS = [["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"], ["*", "0", "#"]]


def load(path):
    sr, x = wavfile.read(path)
    if np.issubdtype(x.dtype, np.integer):
        x = x.astype(np.float32) / float(np.iinfo(x.dtype).max + 1)
    x = x.astype(np.float32)
    if x.ndim == 2:
        x = x.mean(axis=1)
    if sr != SR:
        x = resample_poly(x, SR, sr).astype(np.float32)
    return x


def dbfs(x):
    return 20 * np.log10(np.sqrt(np.mean(x ** 2)) + 1e-12)


def vad(x, frame_ms=20, margin_db=12, min_frames=3, hang_ms=300):
    n = int(SR * frame_ms / 1000)
    frames = x[: len(x) // n * n].reshape(-1, n)
    e = 10 * np.log10(np.mean(frames ** 2, axis=1) + 1e-12)
    floor = np.percentile(e, 10)
    thr = max(floor + margin_db, -60)
    active = e > thr
    segs, i, hang = [], 0, hang_ms // frame_ms
    while i < len(active):
        if active[i:i + min_frames].all() and i + min_frames <= len(active):
            j, quiet = i, 0
            while j < len(active) and quiet < hang:
                quiet = 0 if active[j] else quiet + 1
                j += 1
            segs.append([round(i * frame_ms / 1000, 3), round((j - quiet) * frame_ms / 1000, 3)])
            i = j
        else:
            i += 1
    return {"floor_db": round(float(floor), 1), "threshold_db": round(float(thr), 1),
            "segments_s": segs}


def chirp_xcorr(x, ref):
    ref = ref - ref.mean()
    c = fftconvolve(x, ref[::-1], mode="valid")
    # normalise by local energy so the score is a correlation coefficient in [-1, 1]
    win = np.ones(len(ref))
    rn2 = float(np.sum(ref ** 2))
    # floor the window energy so near-silent stretches cannot produce huge scores
    local = np.sqrt(np.maximum(fftconvolve(x ** 2, win, mode="valid"), 1e-4 * rn2))
    ncc = c / (local * np.sqrt(rn2))
    k = int(np.argmax(np.abs(ncc)))
    return {"peak": round(float(abs(ncc[k])), 3), "at_s": round(k / SR, 4)}


def goertzel(frame, f):
    w = 2 * np.pi * f / SR
    s1 = s2 = 0.0
    coeff = 2 * np.cos(w)
    for v in frame:
        s1, s2 = v + coeff * s1 - s2, s1
    return s1 * s1 + s2 * s2 - coeff * s1 * s2


def dtmf(x, frame_ms=40):
    n = int(SR * frame_ms / 1000)
    # Only look where there is energy, to keep Goertzel in pure Python affordable.
    seq, last = [], None
    energy_thr = 10 ** (max(dbfs(x) - 6, -55) / 10)
    for i in range(0, len(x) - n, n // 2):
        fr = x[i:i + n]
        if np.mean(fr ** 2) < energy_thr:
            last = None
            continue
        fr = fr * np.hanning(n)
        lo = [goertzel(fr, f) for f in DTMF_LO]
        hi = [goertzel(fr, f) for f in DTMF_HI]
        li, hi_i = int(np.argmax(lo)), int(np.argmax(hi))
        tot = np.sum(fr ** 2) * n / 2 + 1e-12
        # both tones must dominate their group and carry most of the frame's energy
        if (lo[li] > 4 * sorted(lo)[-2] and hi[hi_i] > 4 * sorted(hi)[-2]
                and (lo[li] + hi[hi_i]) / tot > 0.5):
            k = KEYS[li][hi_i]
            if k != last:
                seq.append([k, round(i / SR, 3)])
            last = k
        else:
            last = None
    return seq


def wer(ref, hyp):
    r, h = ref.split(), hyp.split()
    d = np.zeros((len(r) + 1, len(h) + 1), dtype=int)
    d[:, 0] = np.arange(len(r) + 1)
    d[0, :] = np.arange(len(h) + 1)
    for i in range(1, len(r) + 1):
        for j in range(1, len(h) + 1):
            d[i, j] = min(d[i - 1, j] + 1, d[i, j - 1] + 1,
                          d[i - 1, j - 1] + (r[i - 1] != h[j - 1]))
    return d[len(r), len(h)] / max(len(r), 1)


def norm(s):
    return " ".join(re.sub(r"[^a-z0-9 ]", " ", s.lower()).split())


def whisper(x, model):
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "a.wav")
        wavfile.write(p, 16000, (resample_poly(x, 1, 3) * 32767).clip(-32768, 32767).astype(np.int16))
        r = subprocess.run(["whisper-cli", "-m", model, "-f", p, "-nt", "-l", "en", "-np"],
                           capture_output=True, text=True)
        return r.stdout.strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("wav")
    ap.add_argument("--whisper-model", default=os.path.expanduser("~/.cache/whisper-ggml/ggml-base.en.bin"))
    ap.add_argument("--ref-chirp", default=os.path.join(HERE, "web", "chirp.wav"))
    ap.add_argument("--no-whisper", action="store_true")
    a = ap.parse_args()
    meta = json.load(open(os.path.join(HERE, "web", "stimulus.json")))
    x = load(a.wav)
    res = {"file": os.path.relpath(a.wav, HERE), "dur_s": round(len(x) / SR, 2),
           "rms_dbfs": round(float(dbfs(x)), 1),
           "peak_dbfs": round(float(20 * np.log10(np.max(np.abs(x)) + 1e-12)), 1)}
    res["silent"] = res["peak_dbfs"] < -60
    res["vad"] = vad(x)
    res["chirp"] = chirp_xcorr(x, load(a.ref_chirp))
    res["chirp"]["found"] = res["chirp"]["peak"] > 0.3
    res["dtmf"] = "".join(k for k, _ in dtmf(x))
    res["dtmf_ok"] = meta["dtmf"] in res["dtmf"]
    if not a.no_whisper and not res["silent"]:
        t = whisper(x, a.whisper_model)
        res["transcript"] = t
        res["wer"] = round(wer(norm(meta["phrase"]), norm(t)), 3)
        heard = [k for k in meta["keywords"] if k in norm(t).split()]
        res["keywords_heard"] = f"{len(heard)}/{len(meta['keywords'])}"
    print(json.dumps(res))


if __name__ == "__main__":
    sys.exit(main())
