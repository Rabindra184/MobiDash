# ADR-0055: A screen-lock PIN through device configuration; Appium keeps biometrics, camera and permissions

Status: accepted, 2026-12-02. Catalogue: CFG-011 (camera image injection), CFG-014 (biometric
simulation), CFG-015 (passcode and authentication scenarios), CFG-016 (notifications and
permissions). Related: ADR-0013 (cleanup), ADR-0024 (device configuration), ADR-0027 (plugin
compatibility), ADR-0039 (simulators).

## Context

XEN-135 asks for camera image injection, biometrics, passcode scenarios, and notifications and
permissions. The Xenon plugin had none of them. What already works through `/wd/hub`, since the
Hub passes every `mobile:` script to Appium unchanged:

| Need                    | Android emulator                                                             | Real Android phone | iOS simulator                                                          | Real iPhone                       |
| ----------------------- | ---------------------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------- | --------------------------------- |
| Camera image (CFG-011)  | `mobile: injectEmulatorCameraImage` (with `appium:injectedImageProperties`)  | none               | none                                                                   | none                              |
| Biometrics (CFG-014)    | `mobile: fingerprint`, once a lock and a finger are enrolled                 | none               | `mobile: enrollBiometric`, `sendBiometricMatch`, `isBiometricEnrolled` | none                              |
| Permissions (CFG-016)   | `mobile: changePermissions`, `getPermissions`, `appium:autoGrantPermissions` | the same           | `mobile: setPermission`, `getPermission`                               | `mobile: resetPermission`, alerts |
| Notifications (CFG-016) | `mobile: openNotifications`                                                  | the same           | `mobile: pushNotification`                                             | none                              |
| Screen lock (CFG-015)   | nothing a session can set and have removed                                   | the same           | (simulators have no passcode)                                          | none                              |

Two things are missing. First, nothing sets a screen lock, and Android only allows a fingerprint
or a lock-screen test once a PIN exists; a test that set one itself (it cannot: the Node starts
Appium without `--allow-insecure`, so there is no `mobile: shell`) would leave the phone locked
for the next person. Second, the emulator-console scripts fail on a real phone with Appium's
"The emulator ... was unexpectedly disconnected", which reads like a fault in the lab.

## Decision

**A screen-lock PIN is a device setting** (ADR-0024): `screenLock: { pin }` or `null` on
`POST /xenon/api/v1/sessions/:id/device-config`, capability `device.screen_lock`, Android only
(emulators and phones), through `cmd lock_settings` (Android 8+). The Node
(`crates/xenon-node/src/screen_lock.rs`):

- sets a PIN only on a device with no lock credential, and one at a time (a second PIN is
  `device_busy` until `null` removes the first); a lock it did not set is never replaced or
  removed, and its `null` is `device_busy` too;
- writes the PIN to `<state>.cleanup.screen-locks.json` (mode 0600) **before** setting it, and
  drops it only once the device reads back as unlocked, so a Node stopped in between still
  removes it. Removing a PIN takes the PIN; a lost one means a factory reset;
- tries the recorded PIN once per removal and never guesses, so Android's throttling of wrong
  attempts is never reached;
- removes it as the first step of cleanup (`clear_screen_lock`, before the home screen and the
  settings); a removal that fails fails the round, which quarantines the device with the PIN still
  recorded for the next round;
- throws away everything `cmd lock_settings` prints, which echoes the PIN, and reads only a marker
  its own script prints. The PIN is in no log, error, audit record or answer. It is on the device's
  command line for the moment `cmd` runs, which `adb shell` cannot avoid: use a test PIN.

Measured on an API 33 emulator: with a lock set every `lock_settings` command needs `--old`
(`get-disabled` included, so the service's presence is read from `cmd -l`); `verify` without
`--old` succeeds only with no lock; `clear --old` works with the keyguard showing and after a
reboot.

There is no `xenon:` script for it: device settings are REST only, and `XENON_SCRIPT_KINDS` is
also the MCP tool's list, which would hand agents a way to lock lab phones.

**The Hub refuses the emulator-only `mobile:` scripts on a real Android phone**
(`emulatorOnlyScript`, `automation/pluginCompat.ts`): `fingerprint`, `injectEmulatorCameraImage`,
`sendSms`, `gsmCall`, `gsmSignal`, `gsmVoice`, `powerAc`, `powerCapacity`, `networkSpeed`,
`sensorSet`, `execEmuConsoleCommand` (as appium-uiautomator2-driver 6.4.1 names them), answered
`unsupported operation` without reaching Appium. The device type is the Node's report; an
emulator the Node does not recognise as one (a serial not starting `emulator-`) counts as a phone.
iOS needs no list: XCUITest 10.9.0 refuses its simulator-only scripts on an iPhone with a message
that says so.

**Biometrics, camera injection, permissions and notifications stay Appium's**, unchanged through
`/wd/hub`. Simulator privacy is already reset by cleanup (ADR-0039); on Android, cleanup's
`pm clear` of the session's apps drops their runtime grants (measured on an API 33 emulator).

## Consequences

- CFG-015 is partial: Android PINs. No passwords or patterns, no iPhone passcode (nothing a Mac
  can set over USB), no unlocking for the test (Appium's `appium:unlockType`/`unlockKey` do it).
- CFG-011, CFG-014 and CFG-016 are partial: emulators and simulators through Appium. Real phones
  have no mechanism for camera injection or biometrics; that is a hardware limit, not a gap to
  fill here.
- Enrolling a finger on an emulator still takes the Settings app; a test drives it with Appium
  after setting a PIN.
- Run on a Galaxy S9 (SM-G965F, Android 10, 2026-12-02) through the Node's `configure_device`
  example: the PIN was set, read back, and removed by cleanup, which left no lock and no record.
  Not run through a Hub, on another vendor, or on Android 14+, where `lock_settings` may differ.
- A PIN is removed only by cleanup's `clear_screen_lock` step, so it relies on the Node listing
  `device.cleanup`; a Node that offers `device.screen_lock` without it would leave the PIN set.
