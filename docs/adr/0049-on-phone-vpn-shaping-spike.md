# ADR-0049: Spike S8 result — shaping a real Android phone's app traffic through a VpnService

Status: proposed, 2026-11-29. Measured on one Android 10 phone and one Android 13 emulator.
Code: `spikes/android-vpn-shaping/` (throwaway, constitution §18).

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

## Decision (recommendation)

**Build only if the owner approves a TCP path (below); otherwise do not build.**

UDP alone would shape DNS and QUIC but not HTTPS, which is most app traffic, so it is not worth
shipping as "throttling" by itself. With a TCP path, build it as designed here: UDP first, since
it needs no new dependency, then TCP.

**Preferred TCP path:** vendoring smoltcp, in Rust, if its licence and its size in the agent pass
review. It is the Node's language, and a small stack is easier to audit than a hand-written TCP
terminator. The in-house terminator is the fallback, if no stack is approved. A short follow-up
spike should decide between them by:

1. putting an HTTPS download through each on the S9+;
2. measuring throughput and CPU against the UDP figures above.

### Design

- **Where:** a `VpnService` in the Android agent APK, which the Node already installs. Its
  `prepare()` and `establish()` run only after the Node has:
  1. found no `tun` interface, no VPN agent in `dumpsys connectivity`, and no
     `always_on_vpn_app` or `always_on_vpn_lockdown`;
  2. set `appops ACTIVATE_VPN allow` for the agent.

  Anything else means refusal with `appTraffic: none` and a reason. The tester's own VPN is never
  revoked: `prepare()` by a pre-consented app does exactly that.

- **Scope:** `addAllowedApplication(<app under test>)` only. The phone's other apps, the
  tester's own on a personal phone included, are never inside it.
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

### UDP and DNS (no new dependency)

The measured relay, rewritten:

- IPv4 and IPv6;
- flow expiry and fd limits;
- non-blocking I/O instead of a thread per flow.

Until TCP lands, TCP from the app under test is passed unshaped and reported as `appTraffic: none`.

### TCP (needs the owner)

This needs a userspace TCP/IP stack or a TCP terminator. There are two options:

- **Vendor a stack.** Candidates the spike did not evaluate are lwIP (C, through JNI), smoltcp
  (Rust, through the NDK, in the Node's language) and gVisor's netstack (Go, through gomobile).
  Each is a third-party dependency, which needs the owner's approval and a licence and size
  review.
- **Write a minimal terminator in-house.** It would be in-order only, with no SACK, over the
  lossless tun. The estimate is a few thousand lines, plus fuzzing.

### Cost

- the agent gains a service;
- the Node gains the pre-checks and cleanup;
- the protocol gains a `network.shaping` capability for real phones;
- device runs on Android 10 to current, on a phone whose VPN state is known.

### If the owner declines a stack

Do not build. Keep ADR-0032's "delay only, `none`" on real phones. Users who need throttling use
emulators.

## Not verified

- Android 11, 12, 14 and later, and other OEM builds; only one real phone was measured.
- An always-on or lockdown VPN, and a real third-party VPN app. The "other VPN" was the spike's
  own second package (`.other`), installed on the Android 13 emulator only. The finding that
  `prepare()` revokes another VPN comes from that emulator alone.
- Whether Android 10 keeps a stale record of the last prepared package, as Android 13's
  `vpn_management` does. Android 10 has no shell view of it. The phone was not rebooted to clear
  one.
- Work profiles and secondary users: only user 0.
- TCP through any forwarder, and HTTPS or QUIC throughput.
- Battery, thermal and long sessions.
- Wi-Fi to mobile handover under the VPN.
- Combining with `svc` Offline (ADR-0032).
- What the VPN key icon and notification look like to a person holding the phone.
