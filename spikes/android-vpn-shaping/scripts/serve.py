#!/usr/bin/env python3
"""serve.py <dir> <cert.pem> <key.pem>: the S8b download target on the Mac's LAN address.

Serves <dir> over HTTPS on :8443 and plain HTTP on :8080 (threaded, no keep-alive), so the phone
can download the same files with and without TLS. Use the LAN address, not adb reverse: loopback
bypasses the VPN (ADR-0049).
"""
import functools
import http.server
import ssl
import sys
import threading

root, cert, key = sys.argv[1:4]


class Handler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))


def serve(port, tls):
    srv = http.server.ThreadingHTTPServer(("0.0.0.0", port), functools.partial(Handler, directory=root))
    if tls:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    srv.serve_forever()


threading.Thread(target=serve, args=(8080, False), daemon=True).start()
serve(8443, True)
