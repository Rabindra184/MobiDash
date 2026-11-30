#!/usr/bin/env python3
# UDP echo on :9999 (counts datagrams per source; prints count on SIGUSR1/periodically),
# TCP line echo on :18766 for the adb-reverse loopback check.
import socket, threading, time, sys, collections
counts = collections.Counter()
def udp():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 << 20)
    s.bind(("0.0.0.0", 9999))
    while True:
        d, a = s.recvfrom(65535)
        counts[a[0]] += 1
        if d.startswith(b"reinject") or d.startswith(b"control"):
            print("udp-special", a, d[:20], flush=True)
        s.sendto(d, a)
def tcp():
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", 18766)); s.listen(5)
    while True:
        c, a = s.accept()
        line = c.makefile().readline().strip()
        print("tcp", a, line, flush=True)
        c.sendall(("mac-saw:" + line + "\n").encode()); c.close()
def report():
    while True:
        time.sleep(5)
        print("counts", dict(counts), flush=True)
threading.Thread(target=udp, daemon=True).start()
threading.Thread(target=tcp, daemon=True).start()
report()
