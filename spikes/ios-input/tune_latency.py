import json, time, urllib.request
def call(port, method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data, method=method, headers={"Content-Type": "application/json"})
    t = time.time()
    with urllib.request.urlopen(req, timeout=25) as r:
        payload = json.loads(r.read())
    return (time.time() - t) * 1000, payload
B = 8200
sb = call(B, "GET", "/status")[1]["sessionId"]
def drags(n, dur):
    v = []
    for i in range(n):
        a, b = (330, 110) if i % 2 == 0 else (110, 330)
        v.append(round(call(B, "POST", f"/session/{sb}/wda/dragfromtoforduration", {"fromX": a, "fromY": 700, "toX": b, "toY": 700, "duration": dur})[0]))
    return v
def w3c(n):
    v = []
    for i in range(n):
        a, b = (330, 110) if i % 2 == 0 else (110, 330)
        acts = {"actions": [{"type": "pointer", "id": "f", "parameters": {"pointerType": "touch"}, "actions": [
            {"type": "pointerMove", "duration": 0, "x": a, "y": 700}, {"type": "pointerDown"},
            {"type": "pointerMove", "duration": 80, "x": b, "y": 700}, {"type": "pointerUp"}]}]}
        v.append(round(call(B, "POST", f"/session/{sb}/actions", acts)[0]))
    return v
print("default settings, drag 0.1s:", drags(6, 0.1))
call(B, "POST", f"/session/{sb}/appium/settings", {"settings": {"waitForIdleTimeout": 0, "animationCoolOffTimeout": 0, "snapshotMaxDepth": 1}})
print("tuned, drag 0.1s:          ", drags(8, 0.1))
print("tuned, W3C actions 80ms:   ", w3c(8))
call(B, "POST", "/wda/homescreen", {})
