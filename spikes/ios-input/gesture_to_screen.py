"""Time from sending a gesture to the iPhone screen visibly changing.

Needs: the capture helper running with `measure --no-encode --motion` and its stderr in a file,
and an input runner on a forwarded port. Run on the home screen with at least two pages.

    python3 gesture_to_screen.py <capture stderr file> <port> <mode> [trials]

mode: "direct" uses the fork's fire-and-forget /wda/swipe; "w3c" uses WebDriver /actions.
"""
import json
import sys
import time
import urllib.request

log_path, port, mode = sys.argv[1], int(sys.argv[2]), sys.argv[3]
trials = int(sys.argv[4]) if len(sys.argv) > 4 else 10
BASE = f"http://127.0.0.1:{port}"


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=25) as response:
        return json.loads(response.read())


session = None
if mode == "w3c":
    session = call("GET", "/status").get("sessionId") or call(
        "POST", "/session", {"capabilities": {"alwaysMatch": {}}})["sessionId"]
    call("POST", f"/session/{session}/appium/settings",
         {"settings": {"waitForIdleTimeout": 0, "animationCoolOffTimeout": 0}})

sent = []
for i in range(trials):
    time.sleep(1.8)  # let the previous page animation finish so the screen is still
    a, b = (330, 110) if i % 2 == 0 else (110, 330)
    t0 = time.time() * 1000
    if mode == "direct":
        call("POST", "/wda/swipe", {"startX": a, "startY": 600, "endX": b, "endY": 600, "delay": 0.1})
    else:
        call("POST", f"/session/{session}/actions", {"actions": [{
            "type": "pointer", "id": "f", "parameters": {"pointerType": "touch"},
            "actions": [{"type": "pointerMove", "duration": 0, "x": a, "y": 600},
                        {"type": "pointerDown"},
                        {"type": "pointerMove", "duration": 100, "x": b, "y": 600},
                        {"type": "pointerUp"}]}]})
    sent.append((t0, time.time() * 1000 - t0))
time.sleep(1.5)

frames = []
for line in open(log_path):
    parts = line.split()
    if len(parts) == 3 and parts[0] == "motion":
        frames.append((float(parts[1]), float(parts[2])))

to_change, round_trip = [], []
for t0, rtt in sent:
    quiet = [d for ts, d in frames if t0 - 400 <= ts < t0]
    threshold = max(quiet, default=0) * 3 + 0.5
    hit = next((ts for ts, d in frames if ts > t0 and d > threshold), None)
    round_trip.append(round(rtt))
    to_change.append(round(hit - t0) if hit else None)

valid = sorted(v for v in to_change if v is not None)
print(json.dumps({
    "mode": mode,
    "http_round_trip_ms": round_trip,
    "request_to_screen_change_ms": to_change,
    "median_ms": valid[len(valid) // 2] if valid else None,
    "max_ms": valid[-1] if valid else None,
}))
