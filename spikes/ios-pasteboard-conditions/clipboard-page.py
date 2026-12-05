"""Two taps on the phone: an app's copy read by the Mac, then the Mac's write pasted into the app.

python3 clipboard-page.py <lan-ip> <udid> <path to the built ios-pb-cond>

Serves port 8766, exits after the paste or after 15 minutes. Prints only matches, types and sizes.
"""
import http.server, os, secrets, subprocess, sys, threading, time, urllib.parse

IP, UDID, BIN = sys.argv[1:4]
FROM_APP = f"xenon-from-app-{secrets.token_hex(3)} ✓ नमस्ते 🎉"
TO_APP = f"xenon-to-app-{secrets.token_hex(3)} ✓ नमस्ते 🎉"
wrote = False

PAGE = """<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Xenon clipboard test</title><body style="font:18px -apple-system;padding:16px">
<h3>Xenon clipboard test</h3>
<button id=c style="font-size:22px;padding:16px;width:100%">1. Copy test text</button>
<p id=o></p>
<textarea id=p style="font-size:18px;width:100%;height:120px;display:none" placeholder="2. Press and hold here, then tap Paste"></textarea>
<script>
const text = "__FROM__";
c.onclick = async () => {
  const t = document.createElement('textarea'); t.value = text; t.readOnly = true; document.body.appendChild(t);
  t.select(); t.setSelectionRange(0, text.length); const ok = document.execCommand('copy'); t.remove();
  o.textContent = 'Checking…';
  const r = await (await fetch('/copied?ok=' + ok)).text();
  o.textContent = r; p.style.display = 'block'; c.disabled = true;
};
p.addEventListener('paste', async e => {
  const got = e.clipboardData.getData('text/plain'), want = await (await fetch('/want')).text();
  await fetch('/pasted?match=' + (got === want) + '&length=' + got.length);
  o.textContent = 'Done. You can close this tab.';
});
</script>""".replace("__FROM__", FROM_APP)

def tool(*args):
    r = subprocess.run([BIN, UDID, *args], capture_output=True, text=True, timeout=60)
    return (r.stdout + r.stderr).strip()

def say(line):
    print(time.strftime("%H:%M:%S"), line, flush=True)

def finish():
    if wrote:
        say("clear: " + tool("set", ""))
    os._exit(0)

class H(http.server.BaseHTTPRequestHandler):
    def reply(self, body, kind="text/plain"):
        data = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", kind + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        global wrote
        u = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(u.query)
        if u.path == "/":
            say("page opened")
            self.reply(PAGE, "text/html")
        elif u.path == "/copied":
            say(f"app copy: execCommand={q.get('ok')} mac read: {tool('expect', FROM_APP)}")
            say("mac write: " + tool("set", TO_APP))
            wrote = True
            self.reply("Step 1 recorded. Now paste into the box below.")
        elif u.path == "/want":
            self.reply(TO_APP)
        elif u.path == "/pasted":
            say(f"app paste: match={q.get('match')} length={q.get('length')} expected_length={len(TO_APP.encode('utf-16-le')) // 2}")
            self.reply("ok")
            threading.Timer(1, finish).start()
        else:
            self.send_error(404)

    def log_message(self, *a):
        pass

threading.Timer(900, lambda: (say("timed out"), finish())).start()
say("serving")
http.server.ThreadingHTTPServer((IP, 8766), H).serve_forever()
