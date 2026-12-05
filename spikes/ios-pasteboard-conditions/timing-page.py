import http.server, time, sys, urllib.parse
BLOB = b"x" * 100_000
PAGE = b"""<!doctype html><meta name=viewport content="width=device-width"><title>Xenon probe</title><h1>Xenon network probe</h1><pre id=o></pre><script>
let n=0;
async function get(u){const c=new AbortController(),k=setTimeout(()=>c.abort(),20000);try{const t=performance.now();const r=await fetch(u+'?'+Math.random(),{cache:'no-store',signal:c.signal});await r.arrayBuffer();return Math.round(performance.now()-t)}finally{clearTimeout(k)}}
async function ext(){const c=new AbortController(),k=setTimeout(()=>c.abort(),20000);try{const t=performance.now();await fetch('https://captive.apple.com/hotspot-detect.html?'+Math.random(),{mode:'no-cors',cache:'no-store',signal:c.signal});return Math.round(performance.now()-t)}catch(e){return -1}finally{clearTimeout(k)}}
async function loop(){for(;;){n++;let line;try{const p=await get('/ping');const b=await get('/blob');const x=await ext();line=`n=${n}&ping=${p}&blob=${b}&net=${x}`}catch(e){line=`n=${n}&error=1`}
o.textContent=line+'\\n'+o.textContent.slice(0,600);fetch('/r?'+line).catch(()=>{});await new Promise(s=>setTimeout(s,1000))}}
loop()</script>"""
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        body = {"/": PAGE, "/blob": BLOB, "/ping": b"ok", "/r": b"ok"}.get(u.path)
        if body is None:
            self.send_response(404); self.send_header("Content-Length", "0"); self.end_headers(); return
        if u.path == "/r":
            print(time.strftime("%H:%M:%S"), u.query, flush=True)
        self.send_response(200)
        self.send_header("Content-Type", "text/html" if u.path == "/" else "application/octet-stream")
        self.send_header("Content-Length", str(len(body))); self.send_header("Cache-Control", "no-store")
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer((sys.argv[1], 8765), H).serve_forever()
