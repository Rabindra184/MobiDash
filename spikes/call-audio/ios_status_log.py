#!/usr/bin/env python3
"""Log ios-call-app's status stream (device port 8302, one JSON line per second) to a file.

  iproxy 18302:8302 -u <udid> &   then   python3 ios_status_log.py <out.jsonl> --seconds 60
Reconnects when the USB link drops (it does when a CoreMediaIO capture starts or stops).
"""
import argparse
import socket
import time

ap = argparse.ArgumentParser()
ap.add_argument("out")
ap.add_argument("--seconds", type=float, default=60)
ap.add_argument("--port", type=int, default=18302)
a = ap.parse_args()
end = time.time() + a.seconds
with open(a.out, "w") as f:
    while time.time() < end:
        try:
            s = socket.create_connection(("127.0.0.1", a.port), timeout=3)
            s.settimeout(3)
            while time.time() < end:
                d = s.recv(65536)
                if not d:
                    break
                f.write(d.decode(errors="replace"))
                f.flush()
        except OSError:
            time.sleep(0.5)
