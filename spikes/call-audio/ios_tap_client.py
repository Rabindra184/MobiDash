#!/usr/bin/env python3
"""Record ios-call-app's downlink tap over USB and write a WAV.

  iproxy 8301:8301 -u <udid> &          # Mac 127.0.0.1:8301 -> device port 8301
  python3 ios_tap_client.py <out.wav> [--seconds 40] [--port 8301]

Retries the connection until the app is listening (it starts the listener at launch), reads the
JSON header line, then float32 PCM until --seconds have been received or the app closes.
Prints one JSON line: header, samples, connect time, and bytes per second as a health check.
"""
import argparse
import json
import socket
import sys
import time

import numpy as np
from scipy.io import wavfile


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--seconds", type=float, default=40)
    ap.add_argument("--port", type=int, default=8301)
    ap.add_argument("--connect-timeout", type=float, default=120)
    a = ap.parse_args()
    deadline = time.time() + a.connect_timeout
    while True:
        try:
            s = socket.create_connection(("127.0.0.1", a.port), timeout=5)
            # iproxy accepts locally even before the device listens: an immediately closed
            # socket means "not yet". Otherwise keep this connection and wait for the header,
            # which the app sends with its first rendered buffer (after mic permission, CallKit).
            s.settimeout(max(1.0, deadline - time.time()))
            first = s.recv(1)
            if not first:
                raise ConnectionError("closed")
            break
        except (OSError, ConnectionError):
            if time.time() > deadline:
                print(json.dumps({"error": "no tap listener"}))
                return 2
            time.sleep(0.5)
    connected = time.time()
    buf = bytearray(first)
    while b"\n" not in buf:
        chunk = s.recv(4096)
        if not chunk:
            break
        buf += chunk
    line, _, rest = bytes(buf).partition(b"\n")
    hdr = json.loads(line)
    need = int(a.seconds * hdr["sr"]) * 4
    pcm = bytearray(rest)
    s.settimeout(15)
    try:
        while len(pcm) < need:
            chunk = s.recv(65536)
            if not chunk:
                break
            pcm += chunk
    except socket.timeout:
        pass
    s.close()
    x = np.frombuffer(bytes(pcm[: len(pcm) // 4 * 4]), dtype="<f4")
    wavfile.write(a.out, int(hdr["sr"]), (np.clip(x, -1, 1) * 32767).astype(np.int16))
    took = time.time() - connected
    print(json.dumps({"header": hdr, "samples": int(len(x)), "seconds_received": round(len(x) / hdr["sr"], 2),
                      "wall_seconds": round(took, 2), "connected_mac_s": connected}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
