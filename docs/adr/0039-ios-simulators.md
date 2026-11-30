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
- `app.install` (simulator builds from the app library, XEN-188, only with
  `XENON_SIMULATOR_APP_INSTALL=1`, below), `app.uninstall`,
  `app.launch` and `app.terminate`
- `device.logs.open`
- `device.cleanup`
- `device.appearance`, `device.locale` (XEN-188, below) and `device.location`

Not offered:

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
- **App install, uninstall, launch and terminate:** `simctl` (install: below).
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

#### What a grant records (XEN-188)

The grant boots the simulator and records its appearance, `AppleLanguages` and `AppleLocale`.

- **Where:** in the Node's settings file beside its state, with the iPhones' and Android phones'
  records. A Node restart between grant and cleanup does not lose it. `device.configure` shares
  that store.
- **When it goes:** only once cleanup has put everything back.
- **Merged, never replaced:** a value already in the record is older and is the one to put back.
  That covers a record a failed cleanup left, and a value `device.configure` recorded first.
- **Read failures:** a locale that cannot be read is left out, and the appearance is still put
  back. A read that fails or times out leaves the record as it was.
- **Configure records too:** before its first change of the appearance or locale,
  `device.configure` records the value it replaces when the record lacks it. A locale it cannot
  read then is refused (`configure_failed`), so cleanup always has something to put back.

The appearance used to be kept in memory only, from the first `device.configure` change, and was
lost on a restart.

#### Without holding the device

A simulator's grant does not hold the device lock through its boot, unlike a phone's. Instead, a
per-device "settling" lock is held from before the grant is answered until the baseline and
settings are recorded.

- `automation.start` and cleanup wait for it, for at most 160 s.
- The `app.*` commands wait for it too (XEN-188). An `app.install` still waiting after 160 s is
  refused `device_busy` rather than run: an app installed before the baseline is listed would be
  counted as already there and survive cleanup. The others go ahead.
- `device.configure` does not wait. It records what it changes itself, and the grant's merge
  keeps that value.
- A session waiting there already counts as starting. So the grant records the locale before
  Appium can apply `appium:language` or `appium:locale`. XCUITest is described as writing the same
  preferences for those; this was not tried here.

#### App lists after a cold boot

After a cold boot, `simctl listapps` answers at once but lists no user app for 20 to 40 s after
`bootstatus -b` returns. Measured three times, iOS 18.2: the app showed 28.5, 23 and 40 s after
the boot finished.

- Nothing else tells when the list is whole: the data migration that `bootstatus -d` prints and a
  launch of Settings were both done 23 to 36 s earlier.
- A baseline taken then was empty, and cleanup then uninstalled the app that had been there before
  the grant. This was seen live.
- So after a boot the Node made itself, it lists apps only once a user app shows, waiting at most
  60 s. A simulator with no user apps costs that wait at each cold boot.
- Whether a simulator is running is asked with `simctl spawn <udid> /usr/bin/true`, which a
  shut-down one refuses ("device is not booted").

#### Time limits

| What                                  | Limit                                              | Hub's limit                                       |
| ------------------------------------- | -------------------------------------------------- | ------------------------------------------------- |
| Grant: boot (baseline already known)  | 60 s                                               | none: answered before                             |
| Grant: first baseline                 | 130 s (boot, up to 60 s for the app list, listing) | none                                              |
| Grant: settings read                  | 20 s                                               | none                                              |
| Session start waiting on it           | 160 s, then Appium's start (90 s at most)          | `automation.start`: 120 s + 180 s for a simulator |
| Cleanup waiting on it                 | 160 s, within the round's deadline                 | the cleanup round's (below)                       |
| `device.configure` on a simulator     | 100 s in all                                       | 120 s                                             |
| Home-screen restart until apps launch | 60 s                                               | within the command's                              |
| Cleanup round                         | its deadline less 3 s, as for every device         | `XENON_CLEANUP_TIMEOUT_MS`, 180 s                 |

The Hub sends a simulator's `automation.start` with its usual start timeout (120 s) plus
`SIMULATOR_SETTLE_ALLOWANCE_MS` (180 s, `AutomationService.ts`), 300 s in all, so the Node's settle
wait (160 s) and Appium's own start fit inside it; a real device and an emulator keep 120 s. The
Hub knows a simulator from the device's `deviceType`, as the Node reported it. An older Node does
not wait for the grant, and only a slow start is waited on longer. Building WebDriverAgent is not
part of this: XCUITest does it in the forwarded `POST /session`, under the Hub's 10-minute limit
for one WebDriver command.

A restart cut short by any of these is owed (below) and done by the next `device.configure` or
cleanup. A cleanup that has to wait for a grant still settling, then boot cold and wait for the app
list, can run out of its 180 s. A cleanup that times out is not retried: as for any device,
`DeviceCleanupService` counts it as failed and the device goes to `QUARANTINED` (`cleanup_id`
stays set), and an admin's unquarantine sends it back through `CLEANUP`.

### Locale (XEN-188)

Measured on this Mac (Xcode 26.6) on a new iPhone 16 simulator, iOS 18.2, 2026-11-29:

- A new simulator copies the Mac's language list and region (`en-IN, hi-IN` / `en_IN` here).
- `defaults read -g` prints the list with simple strings bare and the rest quoted
  (`(en, "de-DE")`), and fails with "does not exist" for a key that is not set.
- `defaults delete -g` of a key that is not set exits 1 with "Domain
  (kCFPreferencesAnyApplication) not found." and "Defaults have not been changed." The Node skips
  a delete when the read shows the key unset, and treats those words as done.
- Writing the two keys changes nothing on screen. A home-screen restart
  (`launchctl kickstart -k user/foreground/com.apple.SpringBoard`) applies both: the labels came
  back in German and the clock went to 24 hours.
  - The kickstart returns in 0.5 to 1.4 s.
  - Apps could be launched again 4.9, 6.5, 7.2 and 9.8 s after it. Once a launch blocked for
    29.7 s and then succeeded.
  - `simctl bootstatus` returns at once (0.7 s), so it cannot tell when the home screen is back.
    The Node launches Settings until it starts and then stops it again, for at most 60 s.
- A reboot (`simctl shutdown` then `bootstatus -b`) applies it too: 3.5 s to shut down and 25 s to
  boot, and an app could first be launched 91 s after the shutdown. The Node does not reboot.
- The restart killed every running app: Settings and Calendar had new process ids afterwards. A
  running WebDriverAgent is an app on the simulator, so it would die too. This is inferred from
  that, not tried with a session. A `simctl io recordVideo` running across the restart carried on
  and wrote a valid MP4.

Decision: refuse while a session runs, the iPhone's rule (ADR-0024). `device.locale` on a
simulator boots it if needed and reads the locale:

- If it already has that locale and no restart is owed, nothing is done.
- Otherwise, while an Appium session runs on it, or one is being started, the command is refused
  with `device_busy` (409). A session's WebDriverAgent is never killed under it. A test sets the
  locale before it starts its session. Whether a session is there is asked once `device.configure`
  holds the device's lock, so a session that started while it waited counts.
- Otherwise the language (one entry, the full tag) and the region are written, read back, and the
  home screen restarted. Live through the Node's code it took:
  - 10.6 s on a booted simulator;
  - 28.8 s on a booted simulator, with the Mac under load;
  - 18.9 s right after a cold boot.

  - 8.5 and 15.8 s in later runs.

- A restart is owed from just before the preferences are written until the restart after them
  has finished. The mark is kept in the settings record, so it survives a Node restart.
- While one is owed, the next `device.configure` with that locale, or the cleanup, restarts the
  home screen even though the preferences already match. A write whose restart timed out or was
  cut off still takes effect.

Applying it only at a grant, before Appium starts, was rejected: a grant carries no locale, and the
refusal keeps one rule for iPhones and simulators. Locale values are a parsed BCP 47 tag
(`Locale::parse`). Every value written, recorded ones included, must match a plain allow-list
(letters, digits, `-_@=;.`, at most 64, starting with a letter or digit) and is passed as one
argument, never through a shell. Which languages a runtime offers is not checked: an unknown
language falls back to English.

### App library builds (XEN-188)

A simulator runs a `.app` built for it, never a device-signed IPA. The app library now holds such
builds as a zipped `.app` (`ditto -c -k --keepParent X.app X.zip`; the name may end in `.zip`).

How the Hub tells builds apart, from the stored file only, by ranged reads:

- `Payload/X.app/Info.plist`: an IPA, always a device build, with the profile checks of XEN-112.
  An IPA without a profile is still refused (`no_profile`), its message pointing at the zipped
  `.app`.
- `X.app/Info.plist` at the top: a simulator build if `CFBundleSupportedPlatforms` names
  `iPhoneSimulator`, else refused (`not_simulator_build`).
- Refused as `invalid_app`: both layouts, two apps, one name twice, or anything beside the bundle
  but `__MACOSX/`.
- `library_apps.build_target` is `device` or `simulator` (a CHECK); signing is recorded as
  `{ platform: ios, target: simulator, codeSigned }`. A simulator runs unsigned code, so
  `_CodeSignature` is not required.
- Install refuses a mismatch with 409 `wrong_target`, before the profile check: a simulator build
  to a real iPhone, or an IPA to a simulator. Launch, terminate and uninstall go by bundle id and
  are not checked. Cleanup's reinstall offers device builds only.

**Trust boundary.** A simulator app runs as the Node's own macOS user, with that user's files,
keychain and network. Installing library builds on simulators is therefore opt-in per Node:
`XENON_SIMULATOR_APP_INSTALL=1`. Without it, simulators do not list `app.install` and the Node
refuses it as `unsupported`. Run a Node that opts in under a dedicated macOS user with no other
devices, credentials or secrets (`docs/spec/security.md`).

Appium installs apps too, and the Node cannot tell. So on a simulator whose device does not list
`app.install` (its Node did not opt in), the Hub itself:

- refuses a session that sets `appium:app` or `appium:otherApps` (`session not created`), before
  Appium starts;
- refuses `mobile: installApp` (sync or async execute) and Appium's install route with
  `unsupported operation`, without forwarding them.

Refused before anything is downloaded:

- A farm app (`dev.xenon.*`, `io.appium.*`, `com.facebook.WebDriverAgent*`, `*.xctrunner`) is
  refused `protected_app`, by the Hub and by the Node, on every device. Cleanup keeps those ids, so
  a library build under one would outlive the lease. `XENON_CLEANUP_KEEP` is not consulted: it says
  what cleanup spares (`*` on a personal phone), not what may be installed.
- On a simulator, a bundle id that was there at the grant (cleanup's baseline) is refused 409
  `baseline_app`. Cleanup keeps it, so the session's build would stay. With no baseline recorded
  the install is refused 409 `baseline_unknown`, never treated as an empty list.
- The `app.*` commands wait for the grant's settling lock, as session starts do (below).

The Node, for `app.install` on a simulator (`sim_install.rs`), security review XEN-188:

1. It boots the simulator, then downloads and verifies size and SHA-256 as for phones.
2. It never hands the archive to an extractor. `ditto -x -k` was used first and was dropped: it
   follows what the archive says (local entries, modes, links) beyond what the checks saw. No zip,
   inflate or Unicode crate is in the Node's dependencies, so the Node has a small inflater of its
   own (after zlib's `puff.c`), checked by each entry's CRC-32.
3. From the central directory, it refuses:
   - an IPA (`wrong_target`);
   - absolute names, `..`, `.` or empty components, backslashes;
   - names over 1024 bytes or 64 components;
   - non-ASCII names. Without Unicode normalisation, an NFC and an NFD spelling APFS treats as one
     name could not be told apart;
   - a name twice, compared case-insensitively;
   - an entry under any entry not named as a directory (a link or a file);
   - encrypted entries, methods other than stored and deflate;
   - anything beside the bundle but `__MACOSX/`, which is checked and never unpacked;
   - more than 8 GiB declared.
4. The local entries must cover the file exactly from offset 0 to the central directory, in
   order. Each local header must agree with its central entry (name, method, CRC, sizes, data
   descriptor). The central directory must end exactly at the end record (or its zip64 record),
   and the end record and its comment must end the file. Nothing can hide between listed entries.
   A deflated entry may not have more compressed bytes than its size plus a 16 000th plus 1 KiB:
   more is padding, such as empty blocks that cost decoding time and produce nothing.
5. It refuses to start when the disk lacks what is declared plus 256 MiB. Then it unpacks into a
   0700 directory beside the Node's downloads:
   - every entry must inflate to exactly its declared size and CRC; a running count stops it at
     the declared total;
   - files are created `O_NOFOLLOW`, new, 0644, or 0755 when the entry has an execute bit (no
     setuid, no world-writable);
   - directories are 0755, created one component at a time, never through a link;
   - a symlink whose target is absolute or contains `..` is refused, and every link must resolve
     inside the canonical root;
   - the tree is then walked again without following links.

   The unpack has 120 s, checked inside the inflate loops, and stops when the command is
   abandoned. That is well under cleanup's 180 s, since the unpack holds the device lock cleanup
   waits for.

6. The bundle's Info.plist must be a regular file of at most 4 MiB naming the bundle id the Hub
   sent and `iPhoneSimulator`. Only those two top-level keys are read, from the plist crate's event
   stream, at most 32 deep and 200 000 events, never as a whole value. Its whole-value parser
   recursed without limit (40 000 nested arrays aborted the process) and expanded shared
   references (a 338-byte binary plist took 2 GB). This runs off the async runtime.
7. `xcrun simctl install <udid> <X.app>`. The zip and the directory are deleted however the
   command ended; a read-only directory is made writable first and a failed removal is logged.
   At start the Node sweeps unpacked trees (`*.d`) and downloads its last run left behind.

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
  It drives the Node's grant, `device.configure` and cleanup code without a Hub.
  - Three runs came before the simulator was shut down ahead of the grant.
  - In three later runs the test shuts the simulator down before the grant, so the grant's own
    boot and the wait for its app list are exercised. One of those runs came before that wait
    existed: it found the empty list described above.
  - Cleanup uninstalled the app installed after the grant and kept the one installed before it.
  - `device.locale` was refused `device_busy` while marked busy, changing nothing.
  - Locale and appearance were set, then put back by a cleanup on a second `Cleaner` read from the
    same files, as after a Node restart. The cleanup took 10.2 to 37.5 s.
  - Twice, neither locale key was set at the grant, and cleanup deleted them again.
- Verified live (XEN-188, 2026-11-29, a new iPhone 16 simulator, iOS 18.2, Xcode 26.6, deleted
  afterwards) by the opt-in test `simulator_live_install_from_a_zipped_app`
  (`XENON_TEST_SIMULATOR=<udid>`, `--ignored`). It builds a tiny app with `swiftc` and zips it with
  `ditto -c -k --keepParent`. Then it drives the Node's `app.install` from a served zip, without a
  Hub.
  - On the shut-down simulator the install, including its boot, took 78 s; on the booted one
    1.7 s.
  - `simctl listapps` then listed the app.
  - An IPA was refused `wrong_target`.
  - `app.uninstall` removed the app.
  - Nothing was left in the download directory.
  - A first run used a `dev.xenon.*` bundle id, and uninstall refused it as a farm app
    (`protected_app`), as it should.
- Not verified live:
  - installing a library build through the Hub, and a build made by Xcode rather than `swiftc`;
  - launching the installed app;
  - `device.locale` through the Hub;
  - with a real Appium session on the simulator;
  - on runtimes other than iOS 18.2;
  - whether `appium:language` and `appium:locale` write the preferences the record holds;
  - an owed restart after a real Node restart. Unit tests cover it with a fake `simctl`.
- Not built:
  - a picture without a running session;
  - erasing simulators;
  - status-bar overrides;
  - tvOS.
