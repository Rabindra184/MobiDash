# ADR-0039: iOS simulators as lab devices (XEN-188)

Status: accepted, 2026-11-27

## Context

The Xenon plugin offers iOS simulators beside real phones. It discovers them, lets Appium's
XCUITest driver boot them and build WebDriverAgent, shows their screen only while a test runs, and
never cleans them. The Rust Node had no simulator path. Every iOS path it has goes through
usbmuxd, lockdown, libimobiledevice or the CoreMediaIO capture helper, and none of these can reach
a simulator. The protocol already had `device_type: simulator`.

**Decided with the user, 2026-11-27:**

- Simulators are opt-in per Node (`XENON_IOS_SIMULATORS`).
- Cleanup uninstalls what a session added and resets what it changed.
- The live screen shows only while a test runs.
- Cloud-provider devices (DEV-002) will not be built: Xenon is itself the device cloud.

## Decision

### Which simulators

`XENON_IOS_SIMULATORS` takes `all`, or names and udids separated by commas. A name matches each
runtime's simulator of that name. Unset, the Node offers none, so a Mac with dozens of simulators
does not flood the lab.

- The Node lists `xcrun simctl list devices available -j` every 5 s. It keeps iOS runtimes only
  (not watchOS, tvOS or visionOS).
- Each simulator is reported with `device_type: simulator`, its runtime's version, `Apple`, and
  its name as both name and model, so `xenon:deviceClass` tells an iPhone from an iPad.
- A shut-down simulator is still `ready`: Appium boots it for a session, the Node for a cleanup.

Which udids are simulators lives in one set in `simulator.rs`. The code paths keyed on a udid ask
it.

### What a simulator can do

A simulator's capabilities come from a list of its own, whatever else the Node is configured with:

- `automation.start`
- `stream.open` and `screen.input`
- `session.recording`
- `device.screenshot`
- `app.uninstall`, `app.launch` and `app.terminate`
- `device.logs.open`
- `device.cleanup`
- `device.appearance` and `device.location`

Not offered:

- `app.install`: the app library holds device-signed IPAs, which a simulator cannot run. Appium
  still installs a simulator build named in `appium:app`.
- The clipboard and the locale.
- Network shaping and network capture.
- Health samples and CPU and memory metrics: a simulator has no battery or instruments service of
  its own.

### Sessions

The Node does not use its WebDriverAgent runner, which is a device build. XCUITest boots the
simulator and builds WebDriverAgent for it. The Node passes default capabilities:

- `appium:wdaLocalPort` and `appium:mjpegServerPort`, on ports it chooses, so it can show the
  picture and take input;
- `appium:derivedDataPath` under `~/Library/Developer/Xcode/DerivedData/XenonWDA-<udid>`, so only a
  simulator's first session builds;
- launch and connection timeouts of 10 minutes for that first build.

Measured on this Mac (Xcode 26.6, iOS 18.2): a first session took 68 s, a later one 22 s.

### Through simctl

- **Screenshots:** `simctl io screenshot` to a file. This Xcode takes `-` as a file name, not as
  standard output.
- **App uninstall, launch and terminate:** `simctl`.
- **Logs:** live logs and the session's device log come from
  `simctl spawn <udid> log stream --style compact`, parsed by `parse_simlog`. The process filter is
  a predicate passed as one argument.
- **Appearance and location:** `simctl ui` and `simctl location`. The appearance before the first
  change is remembered for cleanup.
- **Recordings:** `simctl io recordVideo --codec=h264` writes an MP4 itself.
  - The simulator is booted first, because a grant can come before Appium boots it.
  - The part starts when simctl says `Recording started`.
  - SIGINT finishes the file.
  - It is one part per session; size and time limits apply as for phones.

### The live screen while a test runs

There is no live H.264 source on a simulator. While an Appium session holds it, the Node reads that
session's WebDriverAgent MJPEG stream and sends each JPEG as a media frame.

- The media header gets `codec: jpeg`, so the protocol's `MediaMeta.codec` is now `h264` or `jpeg`.
- Every frame is flagged a keyframe and there is no config frame, so the relay's cache holds just
  the newest picture.
- The dashboard draws JPEG frames as images instead of decoding video.
- Input goes to the same WebDriverAgent, through its session (tap, hold, drag, home, keys).
- With no session running, `stream.open` is refused, saying a simulator's screen shows only while a
  session runs on it.

### Cleanup

Cleanup boots the simulator if needed, then:

- uninstalls the user apps that were not there at the first grant (XENON_CLEANUP_KEEP and
  Xenon's and Appium's runners kept);
- stops the others;
- resets privacy permissions;
- clears a simulated location;
- puts the appearance back.

The data of apps present before the lease is kept: a simulator offers no way to clear it short of
erasing everything, and the step says so.

### Hub

- `xenon:deviceType` (`real`, `emulator`, `simulator`) selects on what the Node reported, the
  filter SDK leases already had.
- The plugin's rule is translated (ADR-0027): for iOS, an `appium:app` ending in `.app` or `.zip`
  asks for a simulator, and one ending in `.ipa` for a real iPhone.
- The device list returns `deviceType`, and the device page says Simulator or Emulator.
- A simulator is exempt from the duplicate-identity rule, as emulators are.

## Consequences

- Verified on this Mac with an iPhone 16 simulator (iOS 18.2):
  - an Appium session on Settings, with its page source;
  - a screenshot;
  - appearance and location set, then put back by cleanup;
  - the live picture through the relay (JPEG, 1178×2556) and a tap that opened General;
  - 1107 live log lines;
  - the recording uploaded as an MP4 with an exact start;
  - the device log and failure evidence.
- Not verified live: uninstalling a session-installed app. The test Node ran with
  `XENON_CLEANUP_KEEP='*'` for the personal phones beside it.
- Not built:
  - installing app-library builds on simulators;
  - a picture without a running session;
  - erasing simulators;
  - simulator locale and status-bar overrides;
  - tvOS.
