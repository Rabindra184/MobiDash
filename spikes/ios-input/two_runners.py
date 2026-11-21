import json, sys, time, threading, urllib.request
def call(port, method, path, body=None, timeout=25):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data, method=method, headers={"Content-Type": "application/json"})
    t = time.time()
    with urllib.request.urlopen(req, timeout=timeout) as r:
        payload = json.loads(r.read())
    return (time.time() - t) * 1000, payload
def session(port):
    return call(port, "POST", "/session", {"capabilities": {"alwaysMatch": {}}})[1]["sessionId"]
A, B = 8100, 8200
sa, sb = session(A), session(B)
active = lambda: call(A, "GET", f"/session/{sa}/wda/activeAppInfo")[1]["value"]["bundleId"]
print("1. start:", active())
call(B, "POST", f"/session/{sb}/wda/apps/launch", {"bundleId": "com.apple.Preferences"}); time.sleep(1.5)
print("2. after B launches Settings, A sees:", active())
call(B, "POST", "/wda/homescreen", {}); time.sleep(1.5)
print("3. after B presses Home, A sees:", active())
def loop(name, port, sid, seconds, out):
    ms, err, i = [], 0, 0
    end = time.time() + seconds
    while time.time() < end:
        a, b = (330, 110) if i % 2 == 0 else (110, 330)
        try:
            if name == "A" and i % 2 == 1:
                d, _ = call(port, "GET", f"/session/{sid}/screenshot")
            else:
                d, _ = call(port, "POST", f"/session/{sid}/wda/dragfromtoforduration", {"fromX": a, "fromY": 500 if name == "A" else 700, "toX": b, "toY": 500 if name == "A" else 700, "duration": 0.1})
            ms.append(d)
        except Exception as e:
            err += 1; out.setdefault("first_error", repr(e)[:160])
        i += 1
    ms.sort(); out.update(n=len(ms), errors=err, p50_ms=round(ms[len(ms)//2]) if ms else None, max_ms=round(ms[-1]) if ms else None)
def run(pairs, seconds):
    res, th = {}, []
    for name, port, sid in pairs:
        res[name] = {}
        t = threading.Thread(target=loop, args=(name, port, sid, seconds, res[name])); t.start(); th.append(t)
    [t.join() for t in th]
    return res
print("4. A alone 12s:", json.dumps(run([("A", A, sa)], 12)))
print("5. B alone 12s:", json.dumps(run([("B", B, sb)], 12)))
print("6. both 25s:  ", json.dumps(run([("A", A, sa), ("B", B, sb)], 25)))
call(B, "POST", "/wda/homescreen", {})
for p in (A, B):
    print("alive", p, call(p, "GET", "/status")[1]["value"]["ready"])
