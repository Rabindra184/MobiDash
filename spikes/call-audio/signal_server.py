#!/usr/bin/env python3
"""Minimal WebRTC test "VoIP app": serves web/ and a polling mailbox for SDP/ICE.

Two phones open web/call.html (Android Chrome reaches it at http://localhost:8765 after
`adb reverse tcp:8765 tcp:8765`, which keeps getUserMedia in a secure context). The page
joins a room as caller or callee; the server relays offer/answer/candidates and records the
page's event log (with the phone's Date.now()) to results/events.jsonl.

  python3 signal_server.py [--port 8765]
  POST /msg/<room>/<to>   body = JSON message for peer <to>
  GET  /msg/<room>/<me>   -> JSON list of queued messages (drained)
  POST /log               body = JSON event, appended with the server's receive time
  POST /cmd/<room>/<to>   same mailbox, used by the driver (e.g. {"type":"play"})
  GET  /time              server clock, for the page's offset estimate
  POST /upload/<room>/<n> raw float32 PCM from the callee's downlink tap -> results/uploads/
"""
import argparse
import json
import os
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
BOXES = {}
LOCK = threading.Lock()
LOG = os.path.join(HERE, "results", "events.jsonl")


class H(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=os.path.join(HERE, "web"), **k)

    def log_message(self, *a):
        pass

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def _json(self, obj, code=200):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        p = self.path.split("?")[0].strip("/").split("/")
        if p[0] == "time":
            return self._json({"server_ms": time.time() * 1000})
        if p[0] == "msg" and len(p) == 3:
            with LOCK:
                q = BOXES.pop((p[1], p[2]), [])
            return self._json(q)
        return super().do_GET()

    def do_POST(self):
        p = self.path.split("?")[0].strip("/").split("/")
        if p[0] == "upload" and len(p) == 3:
            # raw little-endian float32 PCM from the page's downlink tap
            n = int(self.headers.get("Content-Length") or 0)
            d = os.path.join(HERE, "results", "uploads")
            os.makedirs(d, exist_ok=True)
            name = os.path.basename(p[1] + "-" + p[2])
            with open(os.path.join(d, name), "wb") as f:
                f.write(self.rfile.read(n))
            return self._json({"ok": True})
        body = self._body()
        if p[0] in ("msg", "cmd") and len(p) == 3:
            with LOCK:
                BOXES.setdefault((p[1], p[2]), []).append(body)
            return self._json({"ok": True})
        if p[0] == "log":
            body["server_ms"] = time.time() * 1000
            with LOCK, open(LOG, "a") as f:
                f.write(json.dumps(body) + "\n")
            print("event", json.dumps(body), flush=True)
            return self._json({"ok": True})
        return self._json({"error": "not found"}, 404)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    a = ap.parse_args()
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    print(f"serving on :{a.port}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", a.port), H).serve_forever()
