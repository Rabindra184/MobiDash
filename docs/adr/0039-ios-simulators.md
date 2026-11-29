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
- `device.appearance`, `device.locale` (XEN-188, below) and `device.location`

Not offered:

- `app.install`: the app library holds device-signed IPAs, which a simulator cannot run. Appium
  still installs a simulator build named in `appium:app`.
- The clipboard.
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
- **Appearance and location:** `simctl ui` and `simctl location`.
- **Locale:** `simctl spawn <udid> defaults write -g AppleLanguages -array <tag>` and
  `AppleLocale -string <region>`, read back, then a home-screen restart (below).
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
- puts back the appearance and locale recorded at the grant, where they differ.

The data of apps present before the lease is kept: a simulator offers no way to clear it short of
erasing everything, and the step says so.

The grant boots the simulator and records its appearance, `AppleLanguages` and `AppleLocale`
(XEN-188). The record is kept in the Node's settings file beside its state, with the iPhones' and
Android phones' records, so a Node restart between grant and cleanup does not lose it. It is
removed only once cleanup has put everything back. A locale that cannot be read is left out of the
record, and the appearance is still put back.

The record can also catch a locale a session changed without `device.configure`. XCUITest's
`appium:language` and `appium:locale` are described as writing the same preferences; this was not
tried here. It is not guaranteed: `automation.start` does not wait for the grant's background
read, so a session that starts at once can write its language first, and that value is then
recorded as the one to keep.

The appearance used to be kept in memory only, from the first `device.configure` change, and was
lost on a restart.

### Locale (XEN-188)

Measured on this Mac (Xcode 26.6) on a new iPhone 16 simulator, iOS 18.2, 2026-11-29:

- A new simulator copies the Mac's language list and region (`en-IN, hi-IN` / `en_IN` here).
  `defaults read -g` prints the list with simple strings bare and the rest quoted
  (`(en, "de-DE")`), and fails with "does not exist" for a key that is not set.
- Writing the two keys changes nothing on screen. A home-screen restart
  (`launchctl kickstart -k user/foreground/com.apple.SpringBoard`) applies both: the labels came
  back in German and the clock went to 24 hours.
  - The kickstart returns in 0.5 to 1.4 s.
  - Apps could be launched again 4.9, 6.5, 7.2 and 9.8 s after it. Once a launch blocked for
    29.7 s and then succeeded.
  - `simctl bootstatus` returns at once (0.7 s), so it cannot tell when the home screen is back.
    The Node launches Settings until it starts and then stops it again, for at most 90 s.
- A reboot (`simctl shutdown` then `bootstatus -b`) applies it too: 3.5 s to shut down and 25 s to
  boot, and an app could first be launched 91 s after the shutdown. The Node does not reboot.
- The restart killed every running app: Settings and Calendar had new process ids afterwards. A
  running WebDriverAgent is an app on the simulator, so it would die too. This is inferred from
  that, not tried with a session. A `simctl io recordVideo` running across the restart carried on
  and wrote a valid MP4.

Decision: refuse while a session runs, the iPhone's rule (ADR-0024). `device.locale` on a
simulator boots it if needed and reads the locale:

- If it already has that locale, nothing is done.
- Otherwise, while an Appium session runs on it, the command is refused with
  `device_busy` (409), so a session's WebDriverAgent is never killed under it. A test sets the
  locale before it starts its session.
- Otherwise the language (one entry, the full tag) and the region are written, read back, and the
  home screen restarted. Live through the Node's code it took:
  - 10.6 s on a booted simulator;
  - 28.8 s on a booted simulator, with the Mac under load;
  - 18.9 s right after a cold boot.

  The Hub waits 120 s for `device.configure`. The grant has already booted the simulator to record
  its settings, so a boot rarely falls inside that time.

Applying it only at a grant, before Appium starts, was rejected: a grant carries no locale, and the
refusal keeps one rule for iPhones and simulators. Locale values are a parsed BCP 47 tag
(`Locale::parse`). Every value written, recorded ones included, must match a plain allow-list
(letters, digits, `-_@=;.`, at most 64, starting with a letter or digit) and is passed as one
argument, never through a shell. Which languages a runtime offers is not checked: an unknown
language falls back to English.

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
- Verified live (XEN-188, iPhone 16 simulator, iOS 18.2) by the opt-in test
  `simulator_live_cleanup_removes_what_a_session_added_and_puts_settings_back`
  (`XENON_TEST_SIMULATOR=<udid> XENON_TEST_SIMULATOR_APPS=<kept.app>,<added.app>`, `--ignored`).
  It drove the Node's grant, `device.configure` and cleanup code without a Hub, twice: once on a
  booted simulator, and once on one shut down before the run. The test boots it itself before the
  grant, so the grant's own boot was not exercised.
  - Cleanup uninstalled the app installed after the grant and kept the one installed before it.
  - `device.locale` was refused `device_busy` while marked busy, changing nothing.
  - Locale and appearance were set, then put back by a cleanup on a second `Cleaner` read from the
    same files, as after a Node restart. The cleanup took 13.6 to 36.1 s.
- Not verified live:
  - `device.locale` through the Hub;
  - with a real Appium session on the simulator;
  - on runtimes other than iOS 18.2;
  - putting back a key that was not set (`defaults delete`): both keys were set in every run.
- Not built:
  - installing app-library builds on simulators;
  - a picture without a running session;
  - erasing simulators;
  - status-bar overrides;
  - tvOS.
