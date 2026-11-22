#!/usr/bin/env python3
"""Signalling and file server for the call-audio example's stand-in VoIP app (call.html).

Phones reach it at http://localhost:<port> through `adb reverse`, which keeps the page in a secure
context for getUserMedia. Standard library only.

  python3 server.py [--port 8765]
  GET  /<file>               files next to this script
  POST /msg/<room>/<to>      queue a JSON message for page <to> (SDP, ICE)
  POST /cmd/<room>/<to>      the same mailbox, for the test's audio hook ({"type":"play",...})
  GET  /msg/<room>/<me>      drain the messages queued for <me>
  POST /log                  a page event, printed as one JSON line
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
MAX_QUEUED = 1000  # per mailbox; a page that stopped polling must not grow it forever


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=HERE, **k)

    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parts = self.path.split("?")[0].strip("/").split("/")
        if parts[0] == "msg" and len(parts) == 3:
            with LOCK:
                queued = BOXES.pop((parts[1], parts[2]), [])
            return self._json(queued)
        if parts[-1].endswith(".py"):
            return self._json({"error": "not found"}, 404)
        return super().do_GET()

    def do_POST(self):
        parts = self.path.split("?")[0].strip("/").split("/")
        n = min(int(self.headers.get("Content-Length") or 0), 1 << 20)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return self._json({"error": "body is not JSON"}, 400)
        if parts[0] in ("msg", "cmd") and len(parts) == 3:
            with LOCK:
                box = BOXES.setdefault((parts[1], parts[2]), [])
                if len(box) >= MAX_QUEUED:
                    return self._json({"error": "mailbox full"}, 503)
                box.append(body)
            if parts[0] == "cmd":
                print(json.dumps({"cmd": body, "room": parts[1], "to": parts[2], "server_ms": time.time() * 1000}), flush=True)
            return self._json({"ok": True})
        if parts[0] == "log":
            body["server_ms"] = time.time() * 1000
            print(json.dumps(body), flush=True)
            return self._json({"ok": True})
        return self._json({"error": "not found"}, 404)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    # Loopback only: adb reverse reaches it there, nothing else needs to.
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(json.dumps({"serving": args.port}), flush=True)
    server.serve_forever()
