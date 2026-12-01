# ADR-0049: Spike S8 result — shaping a real Android phone's app traffic through a VpnService

Status: accepted, 2026-11-30 (built: see "Built"); proposed 2026-11-29, follow-up S8b (TCP
through smoltcp) 2026-11-30. Measured on one Android 10 phone and one Android 13 emulator (S8b:
the phone only).
Code: `spikes/android-vpn-shaping/` (throwaway, constitution §18); S8b's Rust is in its `rust/`.

## Question

ADR-0032 shapes only emulators. On a real phone, `3G` only slows commands (`appTraffic: none`). Its
Consequences leave a later slice: "a VPN in the Android agent, so traffic never crosses the lab"
(CFG-006, CFG-007; XEN-133). Five questions had to be answered on hardware before that is designed:

1. Can the Node grant VPN consent from adb, with no dialog?
2. Can the Node tell that another VPN, or an always-on VPN, is already present, so it refuses?
3. What can the platform alone do? Can packets be delayed or dropped and re-injected, and what
   does a userspace forwarder need for UDP and for TCP?
4. Does traffic to `127.0.0.1` (the `adb reverse` path of tunnels and capture, ADR-0025 and
   ADR-0034) bypass the VPN?
5. Can the Node stop the VPN and check that it is gone, from the shell alone?

## Method

- **Devices:**
  - Samsung Galaxy S9+ SM-G965F, Android 10 (SDK 29), on Wi-Fi to the Mac's LAN. It may be a
    personal phone.
  - A headless Pixel 6 Pro emulator, Android 13 (SDK 33), started for the spike with
    `-read-only -no-snapshot-save` and killed afterwards.
- **App:** a spike app (`dev.xenon.spike.vpnshaping`, Kotlin, no dependencies, built offline). It
  is driven by `am start-foreground-service` with extras and logs `R key=value` lines (tag
  `XSPIKE`).
- **Scope of the VPN:** `addAllowedApplication(ownPackage)` on every `establish()`, so only the
  spike's own uid was ever inside the VPN. All test traffic came from inside the app; no other app
  on the phone was routed.
- **Second VPN app:** a second build (`.other`) played "another VPN app". It was used on the
  emulator only.
- **Mac side:** a Python UDP echo on `:9999` that counts datagrams per source, and a TCP line echo
  on `127.0.0.1:18766` for the `adb reverse` check.
- **Before and after:** each device was snapshotted before the APK was installed and again after
  it was removed. The snapshot covered the settings, `ip link`, `ip rule`, VPN entries in
  `dumpsys connectivity`, `adb reverse --list` and appops. Exact commands and the helper scripts are in `spikes/android-vpn-shaping/`.

## Results

### 1. Consent from adb: yes, on both

| Step                                                      | Android 10 | Android 13 |
| --------------------------------------------------------- | ---------- | ---------- |
| `appops get <pkg> ACTIVATE_VPN` after install             | `ignore`   | `ignore`   |
| `VpnService.prepare()` returns null before appops         | no         | no         |
| `appops set <pkg> ACTIVATE_VPN allow`                     | accepted   | accepted   |
| `prepare()` returns null afterwards (no dialog)           | yes        | yes        |
| `establish()` succeeds                                    | yes        | yes        |
| `establish()` time                                        | 15–105 ms  | 8–1093 ms  |
| `appops set ... default` makes `prepare()` non-null again | —          | yes        |

The 1093 ms `establish()` was the first one after boot; the rest were under 260 ms.

**Starting the service from adb.** A `VpnService` must be guarded by `BIND_VPN_SERVICE`. On
Android 10 the shell cannot start it:

```
am start-foreground-service -n <pkg>/.ShapingVpnService
Error: Requires permission android.permission.BIND_VPN_SERVICE
```

On Android 13 the shell can start it. The product needs an unguarded entry point, such as an
exported control service or the agent's own protocol, that starts the VPN service from inside the
app.

### 2. Detecting an existing VPN, and a hazard

**`prepare()` by a pre-consented app revokes another app's VPN.** On the emulator:

1. `.other` held a VPN.
2. The spike app, with `ACTIVATE_VPN allow`, called `VpnService.prepare()` only. It did not call
   `establish()`.
3. `.other` received `onRevoke()` at once.

With the spike app's appops back at `default`, `prepare()` returned an intent and `.other` kept
its VPN. Granting the appop is therefore silent permission to tear down a tester's own VPN.

**The product must look before it prepares,** and refuse if any VPN is present. Each of these
signals worked without calling `prepare()`:

| Signal                                   | Android 10                          | Android 13                                                                                          |
| ---------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| `ip link` shows `tunN` (shell)           | `tun0` while up, gone after         | same                                                                                                |
| `dumpsys connectivity` agent             | `ni{[type: VPN[], state: CONNECTED` | `ni{VPN CONNECTED`, `Transports: WIFI\|VPN`, `Uids: <{…}>`                                          |
| `ip rule` uid ranges                     | `uidrange 10338-10338 lookup <tun>` | `10180` and `20180` (the second is probably the app's SDK-sandbox uid, 20000 + app id; not checked) |
| `dumpsys vpn_management`                 | (service absent)                    | `VPNs: 0: <package>`, **stale**: still listed after uninstall                                       |
| In-app, any network with `TRANSPORT_VPN` | 1 while up                          | 1, also seen by an app **outside** the VPN's uids                                                   |
| `settings get secure always_on_vpn_app`  | `null` (none set)                   | `null`                                                                                              |

In the `vpn_management` row, the stale record means the package name was still listed after
uninstall, so it shows which app last prepared, not that a VPN is up.

An always-on VPN could not be set up from the shell, so its behaviour was not measured.
`always_on_vpn_app` and `always_on_vpn_lockdown` are readable from the shell; the product should
refuse when either is set.

### 3. What the platform alone does

**Writing to the tun delivers to the phone, not to the network.** The spike routed the Mac's
address into the tun and sent 20 UDP datagrams from the app. The reader then wrote each packet
back into the tun.

| Write-back                     | Device     | Tun saw | Mac received | App received |
| ------------------------------ | ---------- | ------- | ------------ | ------------ |
| unchanged                      | Android 10 | 20      | 0            | 0            |
| src/dst and ports swapped      | Android 10 | 20      | 0            | 20           |
| unchanged (200–2000 ms settle) | Android 13 | 20      | 0            | 0            |
| swapped                        | Android 13 | 20      | 0            | 20           |

So delaying or dropping packets and writing them back cannot shape traffic: the tun is a dead end
towards the network. Everything that must leave has to be re-originated from **protected
sockets** (`VpnService.protect`) by a userspace forwarder.

**Routing lags `establish()`.** Datagrams sent right after `establish()` returned left by Wi-Fi
directly instead of entering the tun:

- **Android 13, no wait:** 20 and 9 of 20 leaked.
- **Android 13, after waiting for the app's `activeNetwork` to report `TRANSPORT_VPN`:** that
  took 30–60 ms, and 11, 3, 5 and 0 of 20 still leaked.
- **Android 13, with a further settle:** one run each at 200, 500, 1000 and 2000 ms; none
  leaked. 200 ms was the smallest settle tried.
- **Android 10:** without the wait, 1 of 20 leaked in each of two runs. With it, 0 leaked in two
  runs. That is too few runs to call the wait sufficient there.

The product must confirm that shaping is in effect, for example with a probe packet seen on the tun,
before it answers `appTraffic: shaped`.

**A UDP relay is small.** A forwarder of about 150 lines kept one protected, connected
`DatagramSocket` per flow and rebuilt IPv4/UDP headers with checksums for replies. It added
per-direction delay, random loss, a rate limit and a 256-packet queue. The client was a ping of
100 × 64 B and a 10 s flood of 1200 B datagrams with 64 in flight. CPU is the whole process's
(`Process.getElapsedCpuTime`), client included, as % of one core.

| Device, path                              | RTT p50 / p99 (ms) | Ping loss | Goodput (Mbps) | pps  | CPU  |
| ----------------------------------------- | ------------------ | --------- | -------------- | ---- | ---- |
| Android 10, direct                        | 6.8 / 17.1         | 0         | 36.2           | 3774 | 82%  |
| Android 10, relay unshaped                | 9.7 / 34.9         | 0         | 32.9           | 3429 | 122% |
| Android 10, relay +50 ms each way         | 111.4 / 122.2      | 0         | 10.7           | 1111 | 124% |
| Android 10, relay 50 ms + 1000 kbps       | 110.7 / 118.3      | 0         | 1.06           | 111  | 68%  |
| Android 10, relay 5% loss each way        | 8.9 / 14.4         | 11%       | 9.8            | 1018 | 85%  |
| Android 13 (emu), direct                  | 1.5 / 12.8         | 0         | 24.5           | 2547 | 54%  |
| Android 13 (emu), relay unshaped          | 3.3 / 121.8        | 0         | 15.2           | 1580 | 88%  |
| Android 13 (emu), relay +50 ms each way   | 108.2 / 139.7      | 0         | 9.4            | 979  | 51%  |
| Android 13 (emu), relay 50 ms + 1000 kbps | 111.5 / 168.0      | 0         | 1.06           | 110  | 28%  |
| Android 13 (emu), relay 5% loss each way  | 3.3 / 35.2         | 11%       | 9.6            | 1004 | 55%  |

How to read the table:

- **Delay** is accurate: +100 ms configured round trip gave +101 to +105 ms at p50.
- **Loss** is as expected: 5% each way should lose 9.75% of round trips, and 11% were lost;
  flood loss was 9.6% and 9.7%.
- **Rate:** the 1000 kbps limit gave 1.06 Mbps of payload counted over the 10 s send window,
  with a 1 s drain after it. That is within about 10%.
- **Delayed rows:** the client's 64-datagram window limits their throughput. They measure the
  window, not the relay.
- **Relay cost:** an unshaped relay cost about 40 points of one core more than direct, on the
  phone at 3.4 kpps.
- **Emulator:** throughput fell 38% there, and its p99 rose to 122 ms. Its user-mode networking
  is the bottleneck, and its figures are not a phone's.

**TCP has no one to answer.** With the Mac's address routed into the tun, `Socket.connect` timed
out after 5 s on both devices. The tun saw `[SYN, SYN, SYN]`: the original SYN and two
retransmits. Shaping TCP therefore needs the forwarder to **terminate** each connection on the
phone and open a protected socket to the real destination. Termination means the handshake,
sequence and acknowledgement numbers, a receive window that applies back-pressure, FIN and RST,
and retransmission only towards the app. This is a userspace TCP/IP stack, or a TCP-only
terminator. The tun link is local and does not lose packets on its own, which makes a minimal
terminator plausible: in-order only, no SACK, no congestion control towards the app. That is a
reasoned estimate, not a measurement. The spike did not build it.

### 4. `127.0.0.1` and `adb reverse` bypass the VPN

With routes `0.0.0.0/0` and `::/0` for the spike's uid and `adb reverse tcp:18766 tcp:18766`:

- A TCP connection to `127.0.0.1:18766` from inside the VPN reached the Mac's listener and got its
  reply. The tun saw 0 IPv4 packets, in 3 of 3 runs on each device.
- As a control, one UDP datagram to a non-loopback address appeared on the tun each time.

`ip rule` priority 0 (`lookup local`) is ahead of every VPN rule. This cuts both ways:

- The `http_proxy` path of tunnels and capture (ADR-0025, ADR-0034) keeps working beside an
  app-scoped VPN.
- Anything an app sends to a proxy on `127.0.0.1` never enters the tun, so the VPN cannot shape
  it. For proxied HTTP(S) that is a platform limit.

### 5. Stopping it from the shell

`am force-stop <pkg>` ends the app's process, and the VPN goes with its file descriptor:

- `tun0` was gone 176 ms later on Android 10 and 126 ms later on Android 13;
- the VPN agent was gone from `dumpsys connectivity`, and `ip rule` had no `tun0` rule;
- `appops set <pkg> ACTIVATE_VPN default` puts the consent back.

Android 13's `dumpsys vpn_management` keeps listing the last prepared package, even after
uninstall. This is harmless, but it is not a "VPN up" signal.

**Devices restored.** After uninstalling:

- the Samsung's snapshot was identical to its baseline: settings, `ip link`, `ip rule`, VPN
  entries, reverse list, packages;
- `dev.xenon.agent` and its test APK were untouched;
- the emulator's diff was only its Wi-Fi network's id in two `fwmark` rules (netId 113 to 116);
  that Wi-Fi network's agent was created at 15:12Z, before the first spike VPN at 17:03Z, so
  the renumbering is not the spike's. The emulator was read-only and has
  been killed.

## Follow-up S8b: TCP terminated on the phone by smoltcp

The owner approved this spike as "Spike smoltcp first". It tested only smoltcp; the in-house
terminator was not built.

### What was built

- **Rust:** a `cdylib` (`rust/`, its own Cargo workspace, so the root workspace never builds it)
  on smoltcp `=0.14.0`. Features: `std`, `medium-ip`, `proto-ipv4`, `socket-tcp`.
- **Handover:** Kotlin detaches the tun fd and calls `SmolTerm.run(vpn, fd, delayMs, rateKbps)`
  on its own thread. The call blocks, so that thread's `JNIEnv` stays valid for the
  `VpnService.protect(int)` callback.
- **Interface:** one smoltcp interface over the fd (`Medium::Ip`, MTU 1500) at 10.111.0.1/24,
  with `set_any_ip(true)` and a default route through its own address.
- **Accepting connections:** smoltcp only answers a SYN that a listening socket already matches.
  The loop therefore reads the tun itself, and for each new SYN it:
  1. holds the SYN;
  2. opens a non-blocking socket, protects it, and connects it to the original destination;
  3. when the connect succeeds, adds a socket listening on that exact address and port, then
     hands the SYN to smoltcp.

  The app's connect therefore takes the real connect time. A refused upstream becomes a RST:
  the SYN is handed over with no listener. Each smoltcp socket has 512 KiB buffers, Nagle off.

- **Relay:** one `poll` loop moves bytes both ways.
  - Back-pressure: at most 1 MiB is queued per direction per connection. Reading from upstream
    stops when the queue is full, and taking from smoltcp stops when upstream would block.
  - Closing: the app's FIN becomes `shutdown(SHUT_WR)` once the queue has drained. Upstream EOF
    becomes `close()` after draining. An upstream error becomes `abort()`.
- **Shaping on the relay:**
  - Delay: each chunk is held `delayMs`, each way. The held SYN waits 2 × `delayMs`.
  - Rate: a link-wide limit per direction, released in grants of 10 ms of the rate.
- **UDP is not relayed in S8b.** The Rust loop owns the tun and drops anything but IPv4 TCP. Only
  the test server's /32 was routed into the tun, so DNS and everything else stayed direct. The
  Kotlin UDP relay from S8 was not combined with it.
- **Client:** experiment `exp https` in the same app. It downloads with `Connection: close` and a
  fresh `SSLContext` per run, so there is no reuse or TLS resumption. It times TCP connect, TLS
  and first byte separately over a plain `Socket` plus `SSLSocket`; that is also the only way to
  plain HTTP under targetSdk 33. A second case uses `HttpsURLConnection`.
- **Server:** the Mac's LAN address (`scripts/serve.py`): HTTPS on :8443, HTTP on :8080, and
  random files. Not `adb reverse`, because loopback bypasses the VPN.
- **Certificate:** self-signed RSA 2048 with an IP SAN, trusted only by that connection's
  context; hostname checking stayed on. A P-256 certificate made by the Mac's LibreSSL failed
  the TLS handshake on the phone (direct, so not smoltcp) and with LibreSSL clients on the Mac
  under TLS 1.3; the RSA one, made by OpenSSL 3, worked. The cause was not looked into.
- **Build:** the APK was a debug (debuggable) build, so the client's Java CPU is inflated in
  direct and VPN rows alike.

### Method

- **Device and order:** the S9+ (SM-G965F, Android 10) on Wi-Fi, by itself. The 14 cases ran
  interleaved, in 5 repetitions (`scripts/https-matrix.sh`); the figures below are medians of 5.
- **CPU:** the process's (`Process.getElapsedCpuTime`, client included, as in S8), plus the
  relay thread's own (`RUSAGE_THREAD`).
- **Proof of path:** each VPN run logged the Rust counters (connections, tun packets, relayed
  bytes), so it is known to have gone through smoltcp.

### Results (S9+, medians of 5)

| Case                             | Mbps  | Connect ms     | TLS ms | TTFB ms | CPU ms/MB (process) | Relay thread ms/MB | CPU % of a core |
| -------------------------------- | ----- | -------------- | ------ | ------- | ------------------- | ------------------ | --------------- |
| HTTPS 64 MiB direct              | 136.5 | 10.2           | 16.3   | 9.4     | 13.7                | —                  | 23              |
| HTTPS 64 MiB smoltcp unshaped    | 131.1 | 15.2           | 21.9   | 14.8    | 41.6                | 27.3               | 72              |
| HTTP 64 MiB direct               | 157.4 | 9.6            | —      | 5.6     | 8.2                 | —                  | 16              |
| HTTP 64 MiB smoltcp unshaped     | 159.2 | 15.8           | —      | 8.8     | 39.4                | 24.4               | 82              |
| HTTPS 1 MiB direct               | 42.5  | 8.0            | 13.4   | 8.4     | 40.1                | —                  | 21              |
| HTTPS 1 MiB smoltcp unshaped     | 37.9  | 17.5           | 24.1   | 12.5    | 133.5               | 80                 | 57              |
| HTTPS 1 MiB smoltcp +50 ms/way   | 15.4  | 116.0          | 164.3  | 123.1   | 179.3               | 99                 | 35              |
| HTTPS 1 MiB smoltcp 1000 kbps    | 0.99  | 16.6           | 29.1   | 13.7    | 973.7               | 660                | 12              |
| HTTPS 4 MiB smoltcp 5000 kbps    | 4.95  | 16.6           | 24.5   | 10.5    | 523.1               | 324                | 32              |
| HttpsURLConnection 8 MiB direct  | 110.4 | 30.2 (TCP+TLS) | —      | 16.1    | 31.0                | —                  | 37              |
| HttpsURLConnection 8 MiB smoltcp | 94.0  | 52.2 (TCP+TLS) | —      | 17.5    | 64.7                | 34                 | 72              |
| 8 × 8 MiB HTTPS at once, direct  | 114.4 | 10.8           | 16.5   | 11.4    | 16.7                | —                  | 25              |
| 8 × 8 MiB HTTPS at once, smoltcp | 106.4 | 29.1           | 32.8   | 13.8    | 66.1                | 31                 | 91              |
| Refused port through smoltcp     | —     | RST, 16 ms     | —      | —       | —                   | —                  | —               |

Per-run Mbps varied a lot on Wi-Fi: HTTPS 64 MiB direct ran 97.7–168.8, and through smoltcp
128.7–155.4.

**What this shows**

- **HTTPS works through smoltcp:** all 75 transfers through it (70 HTTPS, 5 plain HTTP)
  completed, with no errors.
  - Every byte arrived: `bytes_down` matched the file plus headers.
  - There were no tun write failures (`tun_tx_eagain=0`) and no upstream errors.
  - Every connection had closed by the time the loop stopped (`open_at_stop=0`), so FIN handling
    worked both ways.
  - A refused port gave the app `ECONNREFUSED` in 16 ms, through smoltcp's RST.
- **Throughput:** unshaped throughput was within Wi-Fi noise of direct: −4% for HTTPS and −0%
  for HTTP on 64 MiB, and −7% with 8 connections at once. The Wi-Fi link, not the relay, was
  the limit at about 130–160 Mbps. The relay's own ceiling was not reached and is not known.
- **Rate limit:** accurate. 1000 kbps gave 0.99 Mbps and 5000 kbps gave 4.95 Mbps, each within
  1% and steady across runs.
- **Added delay** (+50 ms each way, so +100 ms per round trip):
  - **Connect:** +98.5 ms against unshaped smoltcp; the held SYN does this.
  - **First byte:** +110.6 ms.
  - **TLS 1.3 handshake:** +140 ms against an expected +100, for its one round trip. The extra
    40 ms was not explained; probably the server's flights cross the shaper as separate chunks.
  - **Caveat:** the delay sits in the relay's queues. The real upstream connection sees the
    phone's real round trip, and only what the app sees is delayed. Throughput under delay is
    bounded by the 1 MiB queue and by the app's window. It is not a faithful long-fat-pipe model.
- **CPU against the UDP relay of S8**, converted to ms of CPU per MB, process-wide, client
  included:

  | Path               | UDP relay (S8) ms/MB | smoltcp TCP ms/MB |
  | ------------------ | -------------------- | ----------------- |
  | Direct             | 181                  | 14 (HTTPS)        |
  | Relay, unshaped    | 297                  | 42 (HTTPS)        |
  | Added by the relay | +116                 | +28               |
  | Relay, 1000 kbps   | 5130                 | 974               |

  TCP through smoltcp added about a quarter of what the UDP relay added per MB, but the two are
  not like for like:
  - the S8 flood was an echo, so each payload byte crossed the relay twice and the client both
    sent and received;
  - the S8 relay moved 1200-byte datagrams through a Kotlin thread per flow, while TCP moves
    16 KiB chunks in Rust.

  Read it as "TCP through smoltcp is not more expensive than the UDP relay", not as a ratio.

- **Where the CPU goes:** at full speed, about 72% of one core against 23% direct.
  - Per-phase thread CPU puts 80–87% of the relay thread in smoltcp's egress at full speed, and
    about half when rate-limited. Egress is mostly the `write()` to the tun; the kernel
    probably delivers each segment to the app's socket inside that syscall (not checked).
  - If so, that cost belongs to any tun design, not to smoltcp.
  - Rate-limited runs cost far more per MB, and why is not known. A tun write cost about ten
    times as much per packet as at full speed. Making the rate grants 4× larger cut wake-ups from
    4369 to 1647, but the thread's CPU only from 1468 to 1360 ms. The one CPU frequency reading
    taken (1.69–1.79 GHz) does not support an idle-core explanation.
- **Many connections:** 8 at once worked.
  - `syn_dup` was 2 in each run: the app retransmitted SYNs while they were held, so some
    upstream connects took over 1 s. A guess, not checked: the Mac's Python server has a listen
    backlog of 5. Per-connection connect times on the direct runs were not examined.
  - At most 7 to 8 connections were open at once.
- **Window and back-pressure:** in downloads, no stall and no tun drop were seen, and the relay's
  own rate limit held the queues. With 512 KiB buffers, smoltcp's window scaling kept up with
  Wi-Fi. Every case was a download, with about 400 bytes going up, so the upload direction was
  not tested.
- **Licence:**
  - smoltcp 0.14.0: **0BSD** (`LICENSE-0BSD.txt`).
  - Its dependencies on aarch64-linux-android: managed 0.8.0 (0BSD), heapless 0.9.4,
    hash32 0.3.1, stable_deref_trait 1.2.1, bitflags 1.3.2 and cfg-if 1.0.5 (each MIT OR
    Apache-2.0), and byteorder 1.5.0 (Unlicense OR MIT).
  - The glue adds jni-sys 0.3.0 and libc 0.2.174 (each MIT OR Apache-2.0).
  - Nothing is copyleft.
- **Size:**
  - `libsmolterm.so`, arm64-v8a, release, LTO, stripped, with the spike's profiling counters:
    335,304 bytes (327 KiB), or 177 KiB under gzip -9.
  - With `minSdk 26` the library is stored uncompressed in the APK, so the APK grows by its
    size: the measured entry delta was 332,416 bytes, on an earlier build.
  - The file size of a debug APK is no guide here: incremental packaging leaves holes in it.
  - Only arm64-v8a was built; the other ABIs were not, because only that Rust target is
    installed. How much of the size is Rust's std and how much is smoltcp was not measured.
- **Code:**
  - Rust glue: 733 lines (`rust/src/lib.rs` after rustfmt), 642 of them neither blank nor
    comment. That covers the device, SYN holding, relay, shaping, JNI and counters.
  - Kotlin: 18 lines for `SmolTerm`, and about 140 for the experiment and its client.
  - Compare the S8 estimate of "a few thousand lines plus fuzzing" for an in-house terminator.
- **IPv6:** not exercised. The crate was built without `proto-ipv6` and only an IPv4 /32 was
  routed.

**Phone restored.** The baseline snapshot was taken before the install. Afterwards: `am
force-stop`, `appops set … ACTIVATE_VPN default`, uninstall, and a second snapshot. The two
were identical: settings, `ip link`, `ip rule`, VPN entries, reverse list, spike packages and
appops. `dev.xenon.agent` and its test APK were untouched.

## Decision (recommendation)

**Build with smoltcp, after the owner's approval of the dependency.**

- **TCP path:** a smoltcp-based TCP terminator in the Android agent, beside the UDP relay.
- **Licence:** 0BSD (smoltcp), with only permissive licences beneath it.
- **Size:** about 330 KiB uncompressed for arm64-v8a, the only ABI built.
- **Code:** about 650 lines of glue.
- **Results:** HTTPS through it ran at Wi-Fi speed, with accurate rate limits and connect and
  first-byte delays.

UDP alone would not be worth shipping as "throttling", because HTTPS is most app traffic; with
this TCP path it is. Build it as designed here: TCP and UDP in one Rust loop that owns the tun
(the S8 relay ported to Rust), so there is one reader.

**Fall back to the in-house terminator** only if the owner rejects the dependency. Nothing
measured argues for it.

**Do not build** if the owner rejects both. Then ADR-0032's "delay only, `none`" stands.

### Design

- **Where:** a `VpnService` in the Android agent APK, which the Node already installs. Its
  `prepare()` and `establish()` run only after the Node has:
  1. found no `tun` interface, no VPN agent in `dumpsys connectivity`, and no
     `always_on_vpn_app` or `always_on_vpn_lockdown`;
  2. set `appops ACTIVATE_VPN allow` for the agent.

  Anything else means refusal with `appTraffic: none` and a reason. The tester's own VPN is never
  revoked: `prepare()` by a pre-consented app does exactly that.

- **Scope:** `addAllowedApplication(<app under test>)` only. The phone's other apps, the
  tester's own on a personal phone included, are never inside it. The VPN takes a whole uid, so
  an app with a system uid (below 10000; Settings runs as system_server's 1000) or a
  `sharedUserId` is refused `system_app`, by the Node before anything is installed and by the
  agent again.
- **Traffic stays on the phone:** every packet leaves by the phone's own network through
  protected sockets. ADR-0032's rule, "a real phone's app traffic is never routed through the
  lab", holds. The Node stays out of the data path.
- **Tunnels and capture:** loopback is not captured, so `xenon:networkTunnel` and
  `xenon:networkCapture` (which use `127.0.0.1` and `adb reverse`) still work beside the VPN.
  However, the traffic they carry, everything the app sends through the system `http_proxy`,
  bypasses the VPN and cannot be shaped by it. A session asking for both a shaped profile and a
  tunnel or capture must say `appTraffic: none` for that traffic, or be refused. It must never
  answer `shaped`.
- **Putting it back:** cleanup force-stops the agent's VPN, checks that `tun` and the agent are
  gone, and sets the appop back to `default`. This is recorded at the grant like the radios
  (ADR-0032).
- **Saying what happened:** answer `appTraffic: shaped` only after a probe packet was seen on the
  tun, because routing lags `establish()`.

### UDP and DNS

The measured S8 relay, rewritten in the same Rust loop as TCP, so one reader owns the tun:

- IPv4 and IPv6;
- flow expiry and fd limits;
- non-blocking I/O instead of a thread per flow.

If TCP were dropped from the plan, TCP from the app under test would be passed unshaped and
reported as `appTraffic: none`.

### TCP (smoltcp, needs the owner)

This needs a userspace TCP/IP stack or a TCP terminator. S8b measured smoltcp. lwIP and gVisor's
netstack were not evaluated.

**Build it on S8b's shape:**

- hold each SYN until the protected upstream connect finishes, then listen on that exact
  endpoint;
- shape on the relay's queues;
- bound the queues per connection.

**Work the spike did not do:**

- IPv6 (`proto-ipv6`);
- connection limits and idle expiry;
- a cap on SYNs held at once;
- refusing non-TCP/UDP packets explicitly;
- fuzzing the packet parsing in front of smoltcp;
- Rust builds for armeabi-v7a and x86_64 if the agent ships them.

**The in-house terminator** stays the fallback: in-order only, with no SACK, over the lossless
tun. The estimate is a few thousand lines, plus fuzzing.

### Cost

- the agent gains a service;
- the Node gains the pre-checks and cleanup;
- the protocol gains a `network.shaping` capability for real phones;
- device runs on Android 10 to current, on a phone whose VPN state is known;
- a Rust and NDK build step in the agent APK and in CI, with one `.so` for each ABI shipped
  (about 330 KiB for arm64-v8a).

### If the owner declines smoltcp

Build the in-house terminator in its place (see the Decision). If the owner declines that too, do
not build: keep ADR-0032's "delay only, `none`" on real phones, and users who need throttling
use emulators.

## Built (2026-11-30)

The owner approved smoltcp. The product is built as designed above, with these decisions and
departures.

### Where the code is

- `crates/xenon-shaper`: the engine, a root-workspace crate tested on the host by `cargo test`
  (the app's side played by a second smoltcp over a datagram socketpair, against loopback
  servers). One `poll` loop owns the tun: TCP terminated by smoltcp 0.14 (IPv4 and IPv6), UDP
  relayed by its own code, the probe recognised, everything else dropped and counted.
- The agent's main APK (`native/android-agent/agent/src/main`, empty before): a control service,
  a status provider and the `VpnService`; Gradle builds `libxenon_shaper.so` with `cargo ndk`
  (root profile `android-shaper`, `panic = "abort"`).
- The Node: `vpn_shaping.rs` (checks, record, start, verify, teardown), `android_agent.rs`
  (install by digest, shared with `run-test`), and the hooks in `network_profile.rs`,
  `cleanup.rs` and `automation.rs`.

### Decisions

- **The guard.** The Node's only way in is an exported control service and a status provider,
  both guarded by `INTERACT_ACROSS_USERS_FULL`. Measured (M0, C1) on the Android 10 phone and an
  Android 13 emulator: the shell starts the service and reads the provider; an app that declares
  the permission (not granted to it) is refused on the control service (foreground and plain
  starts), the VPN service, the provider's `query` and its `call`; `run-as` of the debuggable
  test APK is refused on the control service with "Requires permission
  android.permission.INTERACT_ACROSS_USERS_FULL". No Appium package holds it. Anything with the
  shell's identity passes, as adb itself does. The provider also checks the caller is root or the
  shell. Every request carries an id the status row echoes: the row lagged a start by over a
  second once on the phone, and a Node must never read an older request's answer.
- **The agent is inside the VPN too**, beside the app under test, so its probe proves the routing
  (the design above said "app under test only"). Its own relay sockets are protected; it has no
  other traffic. Measured: the app's uid and the agent's are installed together; on Android 13
  adjacent uids are merged into one `uidrange`.
- **The app comes from `automation.start`'s `app_package`** (`appium:appPackage`), already sent
  and checked. A session without one answers `no_app_package`. The agent refuses `dev.xenon.*`,
  `io.appium.*` and the shell as apps under test.
- **Latency is added round trip**, half each way; the held SYN waits one full latency, so connect
  grows by one round trip.
- **One rate bucket per direction**, shared by TCP and UDP (they take turns pumping first, or a
  busy TCP download starves UDP: found in the host tests).
- **TCP loss is not offered.** After termination the relay carries a byte stream: dropping bytes
  corrupts it rather than modelling loss, and dropping segments towards the app would model
  smoltcp's retransmission, not a real server's. UDP loss is in the engine (parts per million,
  seeded), exposed since 2026-12-01 as `xenon:packetLoss` (below).
- **What `shaped` means:** connections and datagrams after the answer. Measured (C11, Android 10,
  twice): a TCP download the app had open before the VPN came up is aborted ("Software caused
  connection abort"), neither migrated nor left direct. Set the profile at session start.
  Amended 2026-12-01: a profile asked for at session start is applied before Appium launches the
  app (below), so "connections after the answer" includes the app's first ones.
- **Lazy install:** the Node installs the agent at the first shaping `device.network` on a
  device (both APKs, by digest), bounded at 30 s; an install signed by another machine's key is
  replaced (measured on the emulator: 3.1 s to `shaped` including the reinstall). Node release
  archives carry the APKs and the installer sets `XENON_ANDROID_AGENT` (ADR-0021, amended
  2026-11-30).
- **`run-test` and shaping force-stop each other:** `run-test` force-stops the agent at start and
  end, and `install -r` kills a running VPN. `run-test` is not Hub-driven and never shares a
  device with a session.
- **IPv6** is routed (`::/0`) only when the underlying network has a global IPv6 address;
  otherwise it is left unconfigured, which the platform blocks for the VPN's apps
  (`::/0 unreachable` in the VPN's routes, measured).
- **Connect timeout 10 s** for a held SYN, then RST. Against a server whose listen backlog (5)
  dropped SYNs, 32 parallel connects failed more often through the relay (8 to 17 of 32) than
  direct (3 to 6 of 32, with the client's own 15 s timeout); with a backlog of 256 none failed
  either way.

### Licences (root lock)

smoltcp 0.14.0 (0BSD), managed 0.8.0 (0BSD), heapless 0.9.4, hash32 0.3.1, stable_deref_trait
1.2.1, bitflags 1.3.2, cfg-if, jni-sys 0.3.0 and socket2 0.6.5 (MIT OR Apache-2.0), byteorder
1.5.0 (Unlicense OR MIT), libc 0.2.191 (MIT OR Apache-2.0). The lock also lists defmt (an
optional dependency of heapless and smoltcp, MIT OR Apache-2.0), which is never built. Nothing is
copyleft. `libxenon_shaper.so` for arm64-v8a: 443,592 bytes.

### Device runs (SM-G965F, Android 10, Wi-Fi; Android 13 arm64 emulator)

Through the Node's own code (`examples/vpn_shaping.rs`), the measuring client a copy of the spike
app under another package name, the server the Mac on the same LAN.

| Check                                     | Android 10 phone                                                                                                                                                             | Android 13 emulator                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| C2 no consent                             | `no_consent`, no dialog, no VPN                                                                                                                                              | same                                         |
| Start to `shaped` (Node, checks included) | 1.25–1.49 s (probe 26–41 ms); a reshape 0.8–0.9 s                                                                                                                            | 2.5–2.7 s                                    |
| C3 another VPN up                         | —                                                                                                                                                                            | `vpn_present` in 242 ms; it was not revoked  |
| C4 leaks right after `shaped`             | 0 of 900 datagrams in 10 runs                                                                                                                                                | 0 of 950 in 10 runs                          |
| C5 HTTPS 64 MiB unshaped                  | 149–151 Mbps (direct 152–158)                                                                                                                                                | —                                            |
| C5 4G (15 Mbps), 16 MiB                   | 14.75 Mbps over the whole transfer; connect +25 ms                                                                                                                           | —                                            |
| C5 3G (2 Mbps), 1 MiB                     | 1.99 Mbps after the handshake; connect 113 ms, first byte 119 ms                                                                                                             | —                                            |
| C5 Edge (250 kbps), 1 MiB                 | 0.250 Mbps after the handshake; connect 414 ms                                                                                                                               | —                                            |
| C6 UDP RTT (direct 5.8 ms p50)            | 4G 29.5 ms, 3G 110.7 ms; 4G flood at the 7.5 Mbps up rate (4.74 MB in 5 s); the 3G flood read 1.18 Mbps by the client's 5 s divisor, its 764 KB took the 1 Mbps rate's 6.1 s | 3G 105–107 ms                                |
| C7 DNS                                    | relayed; a failed lookup took 131–145 ms at 3G against 26–37 ms direct                                                                                                       | —                                            |
| C9 32 connections at once                 | unshaped 121 Mbps (direct 124), no errors; 4G 14.85 Mbps for all 32                                                                                                          | —                                            |
| C9 relay CPU                              | 22 ms per MB at 193 Mbps (about half a core); about 500 ms per MB at 3G                                                                                                      | —                                            |
| C10 capture with 3G                       | —                                                                                                                                                                            | `none` / `proxied`, no VPN (through the Hub) |
| C12 mid-session (through the Hub)         | 3G → Edge 1.07 s → Normal 0.58 s (VPN gone) → 3G 1.69 s                                                                                                                      | → Offline (VPN gone, radios off) → 3G 3.05 s |
| C13 teardown                              | 1.2 s; record lost but agent live: torn down; agent killed first: 0.48 s; consent default                                                                                    | same path                                    |
| C14 install                               | —                                                                                                                                                                            | clean 2.3 s; another key replaced, 3.1 s     |
| C15 Hub session on `/wd/hub`              | created in 7.3 s with `xe:networkProfile: 3G`; timeline "3G: app traffic shaped (on-phone VPN)"; cleanup clean                                                               | —                                            |

TLS 1.3's handshake under added latency took about 1.6 round trips (180 ms at 3G, 470 ms at
Edge), as S8b saw. Android 10 does keep a record of the last prepared package: the phone's log
said "Vpn: Switched from dev.xenon.spike.vpnshaping to dev.xenon.agent".

The phone's snapshot after the runs matched the one before, except the agent's app-op text: it
read "No operations. / Default mode: ignore" before and "ACTIVATE_VPN: default; time=…" after.
Both mean the default mode; the history entry stays until the package is uninstalled.

### After review (2026-11-30)

- **One answer per request.** The agent sets a request's id together with its first state
  (`starting`, `reshaping`, `stopping`, or the refusal) under one lock, and the status provider
  reads them together. A reshape is `shaped` only once the engine took the figures. Before, a new
  id could be read beside the previous request's `shaped`.
- **Consent is read, not inferred.** The agent reads its ACTIVATE_VPN app-op itself before
  `prepare()`, which can also answer yes for the last prepared package. Measured on the S9+
  after a teardown: the app-op read not allowed and `prepare()` was non-null as well, so the
  consent claim held on Android 10; the direct read keeps it from depending on that.
- **The VPN follows the network.** A start waits up to 8 s for a validated network (5 s more for
  Wi-Fi that is switched on); none is `no_network`. While shaping, a lost underlying network, a
  DNS change, or Wi-Fi validating while the VPN sits on mobile data builds the VPN again on the
  new network (connections end, as they do on any network change); with none left it stops.
  Measured on the emulator: Offline then 3G shaped in 6.1–6.3 s; Wi-Fi off moved the VPN to
  mobile data and Wi-Fi on moved it back, downloads unaffected after each.
- **Bounded.** All of `device.network`, a failure's teardown included, ends within 45 s; the
  checks run before the lazy install; an unreadable record starts nothing; cleanup takes back an
  `allow` even without a record; a record that survived a restart is torn down when the session's
  app is unknown.
- **Airplane mode** (ADR-0032 amendment of 2026-11-29): the VPN is stopped before airplane mode
  goes on, and a shaping profile under the session's airplane mode answers `airplane_on`. The
  airplane answer carries `shaping_stopped` then, so the Hub stops reporting app traffic shaped,
  and it asks for the profile again once the session turns airplane mode off (ADR-0032).
- **Stop:** only the first `automation.stop` of a session the Node ran, with no other session
  live on the device, ends the device's shaping VPN, so a duplicate or late stop cannot end the
  next session's.
- **Engine:** TimeWait keeps no upstream and does not count against the connection cap, but
  at most 32 TimeWait connections are kept (each still holds smoltcp's two buffers), the oldest
  ended early beyond that; a DNS flow closes with its answer. A listener the app reset in
  SynReceived (smoltcp takes it back to Listen) or that has not finished its handshake 10 s
  after its SYN is ended with its upstream, so a cancelled connect cannot hold back later SYNs
  to the same endpoint; a SYN held back that long by another listener is dropped (the app's
  retransmission starts afresh).
- After these changes the S9+ shaped HTTPS again at 3G (1.75–1.83 Mbps over the whole 1 MiB
  transfer, connect 113–187 ms) and reshaped to Edge in 0.9 s.

### Not verified (Built)

- QUIC through the VPN; IPv6 on a device (the phone's network had no global IPv6 address on
  either day, so only "IPv6 left unconfigured and blocked" was seen). Uploads of 16 MiB, 30
  minutes of short connections, a slow reader, a session ending under a continuing SDK lease
  and a tunnel with a profile were run on 2026-12-01 (above).
- The x86_64 `.so`, the CI `android-agent` job, Android 11, 12 and 14+ (and targetSdk 34's
  foreground-service type there), other OEMs, a Play Protect dialog, an always-on VPN set by a
  real app, Wi-Fi-to-mobile handover.
- A VPN that dies mid-session is not reported until cleanup (security.md, gap 23).
- Changes made after the device runs, checked on the host only: the loop ends when the tun
  reports an error or hang-up (it would otherwise spin), the Node bounds the whole agent install
  at 30 s, and cleanup asks the agent only on devices adb discovered.

## Device runs (2026-12-01): the Hub, a real app, and shaping before Appium

On the S9+ (SM-G965F, Android 10, Wi-Fi), through a real Hub and Node on `/wd/hub`, with Chrome
(`com.android.chrome`, `appium:noReset`) as the app under test, not the spike's client. It loaded
a page from the Mac's LAN address (never `adb reverse`, which bypasses the VPN) that timed each
transfer in the browser and reported back. Times are the client's: the server's are meaningless
under shaping, since the phone's socket buffers took a whole 1 MiB from it in 0.06 s at Edge.

On main's build (before the fix below):

| Check                                                 | Result                                                                                                                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Normal (no VPN)                                       | down 120–153 Mbps, up 124 Mbps (16 MiB)                                                                                             |
| 4G                                                    | down 14.75 Mbps (8 and 16 MiB), up 7.40 Mbps (16 MiB uploads, first on a device); slow reader got all 4 MiB                         |
| Edge, then 3G mid-session                             | Edge 0.219 Mbps (1 MiB, connect included); the switch 0.93 s; 3G down 1.93, up 0.97 Mbps                                            |
| 3G straight after the previous session's end          | shaped, 1.93 Mbps; still shaped 5 s later                                                                                           |
| SDK lease: a 3G session ends, an Edge session follows | the first VPN stopped at its session's end while the lease held; the second shaped (0.245 Mbps); nothing up after release           |
| 30 minutes of short connections at 4G                 | 19,703 HTTP/1.0 requests, none failed; 19,708 connections, none refused, timed out or errored; TimeWait held at 32, at most 35 open |
| The app's traffic during the create                   | **not shaped**: Chrome reloads its last tab as Appium launches it, at 63–92 Mbps every time, before the Hub asked for the profile   |

The last row is a gap the earlier runs could not see (the spike's client sent nothing until told):
the Hub applied the profile with `device.network` only after Appium had created the session, by
which time the app was running. A test of an app's start under 3G ran its start unshaped, and
any connection open when the VPN came up was cut (C11).

**Fixed (2026-12-01):** `automation.start` carries `network_profile` to a Node that lists
`automation.network_profile`, and the Node applies it as `device.network` would, after noting
the session's app and before Appium starts (`AutomationStartResult.network`). A refused profile
starts no Appium (`network_profile_failed`, the session not created, as before); a start that
fails after shaping takes the profile back itself, since no `automation.stop` follows it and,
under an SDK lease, no cleanup. The Hub does not send it when Appium may install the app during
the create (`appium:app`, `appium:fullReset`): a fresh install can get a uid other than the one
the VPN was built for. An `app_not_installed` answer, an older Node and iOS keep the old path
(`device.network` after the start). A stop that ended a session now takes the device before it
answers, so the next start's profile waits for the old VPN's teardown; before, the teardown was
spawned after the answer and could, in principle, run after the next session's VPN came up and
take it down (a host test shows it does, given the chance).

On the fixed build:

| Check                                        | Result                                                                                                                                                                                                                                  |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The app's traffic during the create          | shaped: Chrome's restored tab at 1.935 Mbps at 3G (69.5 Mbps on main's build, same session), 0.213 Mbps at Edge; create ~10 s as before                                                                                                 |
| 4G, Edge → 3G, back-to-back 3G, SDK lease    | shaped as above; with the restored tab now shaped too, it shares the profile's one rate bucket with the page the probe opened (two 8 MiB downloads at 4G summed to ~15 Mbps), so single-transfer figures from these sessions read lower |
| SDK lease                                    | 3G 1.873 Mbps, then Edge 0.243 Mbps in the next session; VPN down between them and after release                                                                                                                                        |
| A tunnel session asking for 3G               | `proxied`: commands delayed 100 ms, app traffic not shaped (165 Mbps through the tunnel), no VPN                                                                                                                                        |
| iPhone 17 Pro (iOS 27.2.1), 3G, Edge, Normal | delay only, `not_applied` `ios`; a command took ~260, ~590 and ~150 ms; Offline and airplane mode refused 400 at create and mid-session                                                                                                 |
| After every session                          | the agent's row `state=stopped`, consent back to default                                                                                                                                                                                |

The phone's snapshot after the runs matched the one before, apart from the app-op's timestamps
and the agent's reinstall (the new build's digest; the lazy install replaced it). `http_proxy`
read `:0`, the value the tunnel's restore writes to turn the global proxy off.

Not verified on a device by these runs: airplane mode with shaping (the S9+ is Android 10;
`network.airplane` needs 11), Offline at create through the new path (host and Postgres tests
only), a refused profile before Appium on a device, and the Appium failure after shaping (host
test only). IPv6 again: no global IPv6 address on the network.

## UDP packet loss (2026-12-01)

**Asking.** `xenon:packetLoss` (Xenon's own; the plugin has no loss) is a percent above 0 and at
most 50, beside `xenon:networkProfile` `4G`, `3G` or `Edge`; with no profile, `Normal` or
`Offline` the create is refused 400 before any lease. `xenon: setNetworkProfile` takes
`packetLoss` too: given, it replaces the session's loss (0 clears it); left out, a shaping profile
keeps the session's loss and `Normal` or `Offline` ends it. Airplane mode's end asks for it again
with the profile.

**Carrying it.** `device.network` `loss_ppm` and `automation.start` `network_loss_ppm`, sent only
to a Node that lists `network.loss`, which passes it to the agent as `--ei loss_ppm` (the agent
already took it, 0 to 500,000) on start and on a reshape. 50 % is the agent's own limit.

**Answering.** Loss is what the agent reports running in its status row (`shape=…/loss50000`),
never the request: the Node answers `loss_ppm`, and `loss_not_applied {reason, message}` when that
is not the loss asked (`console` on an emulator's console, which has no loss; `ios`; the
profile's own reason, such as `proxied`; else `not_confirmed`). The Hub reports
`packetLoss: {percent, protocol: "udp"}` or `packetLossNotApplied`, and `node` for a Node that
does not list `network.loss` (never sent there: it would apply the profile alone). The timeline
note reads `3G: app traffic shaped (on-phone VPN), UDP loss 2%, …`.

**What it drops.** UDP datagrams, each way, independently, from a seeded generator: DNS, QUIC
(most of Chrome's traffic to servers that speak it) and WebRTC. TCP is never dropped (above), so
an app's plain HTTPS is only slowed and delayed. The agent's own probe is recognised before the
loss decision, so loss never fails a start.

**Device run (S9+, Android 10, Wi-Fi), through a real Hub and Node.** The app under test was a
throwaway probe app (its own uid, inside the VPN) sending 2,000 numbered 110-byte datagrams 5 ms
apart to an echo server on the Mac's LAN address (never `adb reverse`), then 50 to 100 HTTP
fetches from the same server as the TCP control. "Phone → Mac" is what the server counted;
"Mac → phone" the replies the app got of those.

| Profile and loss                | Phone → Mac lost      | Mac → phone lost | Round trip lost (expected) | TCP fetches |
| ------------------------------- | --------------------- | ---------------- | -------------------------- | ----------- |
| Normal (no VPN)                 | 0 %                   | 1.05 %           | 1.05 %                     | 100 of 100  |
| 4G                              | 0 %                   | 0 %              | 0 %                        | 100 of 100  |
| 4G, 5 % (four runs)             | 4.9, 4.05, 5.2, 4.9 % | 4.5, 5.5 %       | 9.2, 10.4 % (9.75)         | all         |
| 3G, 20 % set mid-session (two)  | 20.4, 20.4 %          | 17.3, 18.7 %     | 34.2, 35.3 % (36)          | 50 of 50    |
| 4G, `packetLoss: 0` mid-session | 0 %                   | 0 %              | 0 %                        | 100 of 100  |

The agent's row read `loss50000`, `loss200000` and `loss0` as asked, and the Hub answered
`packetLoss` 5 and 20 % and none. After every session the VPN was stopped and consent back to
`default`. (The return counts of two 5 % runs were lost to the harness, not the phone: their
server counts are above.)

**Not verified:** loss on an emulator under `XENON_ANDROID_VPN_EMULATORS=1`, loss through airplane
mode's end on a device (the S9+ is Android 10), and QUIC or WebRTC apps under loss (only the
probe's datagrams).

## Not verified (spike)

- The S8b terminator's review fixes, made after the device runs and not measured on the phone: a
  10 s limit on held SYNs (then RST), one listener per endpoint at a time, rate grants refunded
  for bytes not written, TimeWait sockets kept until Closed, and the stop flag cleared before the
  loop starts. They were built and checked with clippy only.
- Android 11, 12, 14 and later, and other OEM builds; only one real phone was measured.
- An always-on or lockdown VPN, and a real third-party VPN app. The "other VPN" was the spike's
  own second package (`.other`), installed on the Android 13 emulator only. The finding that
  `prepare()` revokes another VPN comes from that emulator alone.
- Whether Android 10 keeps a stale record of the last prepared package, as Android 13's
  `vpn_management` does. Android 10 has no shell view of it. The phone was not rebooted to clear
  one.
- Work profiles and secondary users: only user 0.
- QUIC throughput, and TCP through anything but smoltcp (S8b). lwIP, gVisor's netstack and an
  in-house terminator were not built.
- **S8b, smoltcp:**
  - Only one phone (Android 10), on one Wi-Fi network, against one server. Throughput was capped
    by Wi-Fi, so the relay's own ceiling is unknown.
  - Lossy or mobile networks upstream.
  - IPv6.
  - UDP and TCP together in one loop.
  - Uploads: bulk traffic from the app to upstream, its back-pressure, and rate and delay in that
    direction.
  - An app that reads slowly.
  - An upstream connect that times out rather than being refused. In the spike, its SYN would
    stay held for ever.
  - Why rate-limited runs cost so much CPU per MB.
  - More than 8 concurrent connections, long-lived connections, idle timeouts, and many
    short-lived connections over time (TIME_WAIT growth).
  - What happens when the app resets a connection mid-transfer, or upstream resets.
  - Delay combined with a rate limit.
  - Any ABI but arm64-v8a.
  - Battery and thermal effects of the extra CPU (about 50 points of one core at 130 Mbps).
  - A real app other than the spike's own client.
  - Whether the extra 40 ms on the TLS handshake under added delay comes from the shaper.
- Battery, thermal and long sessions.
- Wi-Fi to mobile handover under the VPN.
- Combining with `svc` Offline (ADR-0032).
- What the VPN key icon and notification look like to a person holding the phone.
