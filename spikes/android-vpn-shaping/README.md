# Spike S8: shaping a real Android phone's traffic through a VpnService (XEN-133)

Throwaway (constitution §18). Results and the recommendation are in
`docs/adr/0049-on-phone-vpn-shaping-spike.md`.

The app has no dependencies and builds offline. Every `establish()` adds only the app's own uid
(`addAllowedApplication`), so no other app on the device is ever inside the VPN.

## Build

The smoltcp TCP terminator (S8b, `rust/`) is a Rust `cdylib` with its own Cargo workspace, so the
repository's root workspace never builds it. Build it first; the `.so` lands in
`app/src/main/jniLibs/` (gitignored). It needs `cargo-ndk`, `rustup target add
aarch64-linux-android` and NDK 27.1; only `arm64-v8a` is built.

```bash
spikes/android-vpn-shaping/rust/build.sh                # fmt check, clippy -D warnings, release build
ANDROID_HOME=~/Library/Android/sdk gradle -p spikes/android-vpn-shaping --offline assembleDebug
# app/build/outputs/apk/spike/debug/app-spike-debug.apk  (dev.xenon.spike.vpnshaping)
# app/build/outputs/apk/other/debug/app-other-debug.apk  (….other: "another VPN app", emulator only)
```

## Run

The VPN service is guarded by `BIND_VPN_SERVICE`, which the shell lacks on Android 10, so every
run goes through the unguarded `ControlService`. Results are `R key=value` lines under the tag
`XSPIKE`.

```bash
P=dev.xenon.spike.vpnshaping
adb install app-spike-debug.apk
adb shell appops set $P ACTIVATE_VPN allow             # consent without a dialog
run() { adb logcat -c; adb shell am start-foreground-service -n $P/.ControlService "$@"; }
# then: adb logcat -d -s XSPIKE

run --es exp probe                                     # prepare() result and the VPNs the app can see
run --es exp detect                                    # the same, without calling prepare()
run --es exp hold --ei holdMs 15000                    # hold a tun (198.18.0.0/15) to inspect from the shell
run --es exp reinject --es target <ip> --es mode same|swap --ei settleMs 300
run --es exp udp --ez direct true --es target <ip>     # baseline without the VPN
run --es exp udp --es target <ip> --ei delayMs 50 --ei rateKbps 1000 --es lossPct 5 --ei settleMs 300
run --es exp tcp --es target <ip> --ei port 18766 --ei settleMs 300
adb reverse tcp:18766 tcp:18766
run --es exp loopback --es target <ip> --ei rport 18766 --ei settleMs 300
adb reverse --remove tcp:18766
```

TCP through smoltcp (S8b): `exp https` downloads a file direct (`path direct`) or through the VPN
(`path vpn`, only `target`/32 routed into the tun, handed to Rust), optionally with `delayMs` (each
way) and `rateKbps`. `client raw` (default) times TCP connect, TLS and first byte apart over a
plain socket (also the only way to plain HTTP under targetSdk 33); `client url` uses
HttpsURLConnection. The HTTPS certificate is trusted for that connection only (`certB64`, the DER
in base64); hostname checking stays on. UDP is not relayed in this experiment: the Rust loop owns
the tun and drops anything but IPv4 TCP.

```bash
# On the Mac (LAN address, never adb reverse: loopback bypasses the VPN), an RSA certificate with
# an IP SAN (LibreSSL clients failed TLS 1.3 with a P-256 one), and random files f1m f4m f8m f64m:
openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 3 \
  -subj /CN=<mac ip> -addext subjectAltName=IP:<mac ip>
openssl x509 -in cert.pem -outform der | base64 | tr -d '\n' > cert.b64
python3 scripts/serve.py <dir with files> cert.pem key.pem    # HTTPS :8443, HTTP :8080
run --es exp https --es path vpn --es target <mac ip> --ei settleMs 300 --es certB64 "$(cat cert.b64)" \
  --es url https://<mac ip>:8443/f8m --ei rateKbps 5000 --ei delayMs 50 [--ei par 8] [--es client url]
scripts/https-matrix.sh <serial> <mac ip> cert.b64 5          # the S8b table, interleaved
```

Each run logs `R https path=...` (bytes, seconds, Mbps, connect/TLS/TTFB ms, process CPU) and
`R smolterm ...` (the Rust loop's counters, its own thread CPU and per-phase CPU).

On the Mac, `scripts/echo.py` ran a UDP echo on `:9999` and a TCP line echo on
`127.0.0.1:18766`; these were the targets. From the emulator, the Mac is `10.0.2.2`. The other
helpers used:

- `scripts/run.sh` starts one experiment and prints its results.
- `scripts/udp-matrix.sh` runs the relay table.
- `scripts/snap.sh` takes a device's before and after snapshot. Diff the two snapshots.

Shell checks while a VPN is up:

```bash
adb shell 'ip link | grep tun; ip rule | grep -E "tun|uidrange"'
adb shell 'dumpsys connectivity | grep -E "type: VPN|ni\{VPN"'   # Android 10 | 13
adb shell 'settings get secure always_on_vpn_app; settings get secure always_on_vpn_lockdown'
adb shell dumpsys vpn_management                                  # Android 13; stale after uninstall
```

Teardown and restore:

```bash
adb shell am force-stop $P        # tun0 gone in 126–176 ms
adb shell appops set $P ACTIVATE_VPN default
adb uninstall $P
```

## Results in one table

| Question                                      | Android 10 (SM-G965F)                             | Android 13 (emulator)                  |
| --------------------------------------------- | ------------------------------------------------- | -------------------------------------- |
| appops grants consent, no dialog              | yes                                               | yes                                    |
| shell can start the VPN service               | no (`BIND_VPN_SERVICE`)                           | yes                                    |
| pre-consented `prepare()` revokes another VPN | not tried (one app only)                          | **yes**                                |
| tun write-back reaches network                | no; it is delivered to the phone                  | no; it is delivered to the phone       |
| routing leaks right after `establish()`       | no, once `activeNetwork` is VPN                   | yes; none with a 200 ms settle (1 run) |
| UDP relay overhead, unshaped                  | +2.9 ms p50, −9% goodput, +40% CPU                | +1.8 ms p50, −38% (emulator NAT)       |
| delay / loss / rate accuracy                  | +104 ms for 100; 11% for 9.75%; 1.06 for 1.0 Mbps | same within a few ms                   |
| TCP without a stack                           | 3 SYNs, connect times out                         | same                                   |
| TCP through smoltcp (S8b)                     | HTTPS 131 vs 136 Mbps direct; rate within 1%      | not run                                |
| `127.0.0.1` / `adb reverse`                   | bypasses the VPN (0 tun packets)                  | bypasses the VPN                       |
| restored after uninstall                      | identical to baseline                             | Wi-Fi netId changed; emulator killed   |
