# Spikes

Throwaway experiments for phase 0 of the standalone device farm
(`docs/superpowers/specs/2026-11-21-standalone-device-farm-design.md`). Nothing here is product
code: no tests, not part of the pnpm workspace, not linted. Results are written up as ADRs in
`docs/adr/`; the code is rewritten, not promoted.

| Spike | Question                                                                  | Directory                    |
| ----- | ------------------------------------------------------------------------- | ---------------------------- |
| S2    | Can an iPhone screen be captured at 30 FPS without WebDriverAgent?        | `ios-capture/`               |
| S3    | Can manual input reach an iPhone separately from the automation session?  | `ios-input/`                 |
| S1    | Can Rust drive scrcpy video and control sockets directly?                 | `android-scrcpy/`            |
| S4    | Can speech said on one phone be verified as heard on another in a call?   | `call-audio/`                |
| S5    | What can a Mac clear and reset on an iPhone after a lease?                | `ios-cleanup/`               |
| S6    | Which device settings can a Mac set on an iPhone, and put back?           | `device-config/`             |
| S7    | Can an iPhone launch, stop apps and take stills without WDA or devicectl? | `ios-dev-services/`          |
| S8    | Can a VpnService on the phone shape an app's traffic without the lab?     | `android-vpn-shaping/`       |
| S9    | Can an emulator trust the capture CA without `adb root` or a remount?     | `emulator-ca/`               |
| S10   | Can a Mac use an iPhone's clipboard and device conditions with `idevice`? | `ios-pasteboard-conditions/` |

## Status

- **S1**: measured on two phones, passes. Results in `docs/adr/0005-spike-s1-android-scrcpy-from-rust.md`.
- **S2**: capture works without WDA at 50–61 FPS on an iPhone 17 Pro Max over USB, including
  while a WebDriverAgent session is active. Not yet run with several iPhones or after a replug.
  Results in `docs/adr/0006-spike-s2-ios-capture-without-wda.md`.
- **S3**: a second XCTest runner works alongside WebDriverAgent and its input takes effect.
  Through direct event synthesis a swipe shows on screen about 180 ms after the request; through
  the WebDriver gesture endpoints it takes about 0.9 s. Results in
  `docs/adr/0007-spike-s3-ios-input-second-xctest-runner.md`. Runners must be started with
  `xcodebuild test`; launching by bundle id crashes on iOS 27.2 (see ADR-0006).

- **S4**: Android call audio is capturable on Android 11+ through scrcpy 3.x (`voice-call-downlink`
  in a call, `playback` otherwise); iOS capture hears media and receive-only WebRTC but not voice-chat or
  CallKit calls, which an app-side tap over USB does hear; only an app-side audio source injected reliably. Results in
  `docs/adr/0017-spike-s4-call-audio-validation.md`.

## Running

```bash
# S1 — live viewer at http://localhost:8700, or statistics with --measure
cd spikes/android-scrcpy && cargo run --release -- --serial <adb serial>
cd spikes/android-scrcpy && cargo run --release -- --serial <adb serial> --measure 15

# S2 — list capture devices, measure, or pipe H.264 to a player
cd spikes/ios-capture && swift build -c release
./.build/release/ios-capture list
./.build/release/ios-capture measure --seconds 20
./.build/release/ios-capture stream | ffplay -f h264 -fflags nobuffer -
```

macOS only grants camera access (which this capture path needs) to something with its own
permission identity. From Terminal the commands above prompt for Terminal. From any other parent,
wrap the binary in an app bundle and start it with `open`:

```bash
APP=.build/XenonCapture.app && mkdir -p $APP/Contents/MacOS && cp .build/release/ios-capture $APP/Contents/MacOS/
# add Contents/Info.plist with CFBundleExecutable, CFBundleIdentifier and NSCameraUsageDescription
codesign --force --sign - $APP
open -W -n $APP --stdout out.json --stderr err.log --args measure --seconds 20
```

- **S5**: a development-signed app's data container can be emptied over `house_arrest` once the app
  is stopped, and stays empty only if wiped again after iOS writes its preferences back; App Store
  apps refuse, and keychain items survive even a reinstall. Five accessibility switches can be read
  and written over lockdown. Results in `docs/adr/0013-device-cleanup-after-every-lease.md`.
- **S6**: lockdown takes an iPhone's language (restarting every app) and region, and ignores time
  zone and clock writes; GPS can be simulated through CoreDeviceProxy and the instruments location
  service without `devicectl`, for as long as the connection is held. `ios-probe` is the tool.
  Results in `docs/adr/0024-device-configuration-per-session.md`.
- **S8**: `appops ACTIVATE_VPN allow` gives VPN consent with no dialog (Android 10 and 13), but a
  pre-consented `prepare()` revokes another app's VPN, so the Node must check first. Writing to the
  tun only delivers to the phone; a UDP relay over protected sockets shapes delay, loss and rate
  accurately, while TCP needs a userspace stack. `127.0.0.1` / `adb reverse` bypasses the VPN.
  S8b terminated TCP on the phone with smoltcp (0BSD, about 330 KiB, `rust/`): HTTPS ran at Wi-Fi
  speed, rate limits within 1%, delay on connect and first byte within about 10 ms.
  Results in `docs/adr/0049-on-phone-vpn-shaping-spike.md`.
- **S9**: a tmpfs copy of `/system/etc/security/cacerts` with the CA added, mounted through `su 0`,
  is trusted by `app_process` and Chrome on API 30 and 33 `google_apis` emulators, reaches running
  apps, and an unmount undoes it; adbd is not restarted. The API 34 Play Store image has no root.
  `make.sh` builds the CA and probe, `install.sh` mounts, `probe.sh <serial>` checks. Results in
  the amendment of `docs/adr/0034-network-capture.md`.
- **S10**: the iPhone pasteboard reads and writes over CoreDevice, and matched Safari's own copy and
  paste. Device conditions report active but only total loss was seen to act, and they
  outlive the connection that enabled them. Results in `ios-pasteboard-conditions/README.md`.
