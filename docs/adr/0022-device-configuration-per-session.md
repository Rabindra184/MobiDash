# ADR-0022: Device configuration per session

Status: accepted, 2026-11-25

## Context

Tests need a device in a given state: another language or region, another time zone, a clock set
to a date, dark mode, larger text, a simulated GPS position (CFG-001–003, CFG-017–019). Whatever
a session changes must not reach the next one (CFG-020, ADR-0013). Before this, the only way to
change any of it was through Appium capabilities on `/wd/hub`, and cleanup put back none of it
except the Android font scale.

What a Node can change differs per setting and per platform, and some of it cannot be done at all
on a phone that is not rooted, jailbroken or supervised. So every setting was tried on real
phones first, and only what worked, and can be put back, is offered.

Phones: Samsung Galaxy S9+ (SM-G965F, Android 10, One UI) and iPhone 17 Pro Max (iOS 27.2.1,
free developer team, Developer Mode on), both personal phones; every value changed was put back.
No Android phone with stock Android was attached.

## Measurements (2026-11-25)

### Android (Galaxy S9+, over `adb shell`)

| Setting       | How                                                              | Result                                                                                                                                                                          |
| ------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Time zone     | `settings put global auto_time_zone 0`, `cmd alarm set-timezone` | applies at once (`date` prints CET); restored by setting the zone back, then `auto_time_zone`                                                                                   |
| Clock         | `settings put global auto_time 0`, `cmd alarm set-time <ms>`     | applies at once; `auto_time 1` resynced it within 5 s                                                                                                                           |
| Locale        | `settings put system system_locales`, `setprop`                  | **not applied** (ADR-0013); `setprop persist.sys.locale` needs root                                                                                                             |
| Locale        | Appium Settings `LocaleSettingReceiver` broadcast                | applies at once (configuration `de-rDE`, Settings app in German) once the app holds `CHANGE_CONFIGURATION`; refused without it                                                  |
| Dark mode     | `cmd uimode night yes`                                           | **ignored**: Samsung locks it (`mNightModeLocked=true`); its own `display_night_theme` setting does not apply either                                                            |
| Font scale    | `settings put system font_scale`                                 | applies at once (screenshot)                                                                                                                                                    |
| Density       | `wm density <dpi>`                                               | applies at once                                                                                                                                                                 |
| Density reset | `wm density reset`                                               | **wrong**: went to 560 dpi on a phone that was at 420, because Samsung's resolution setting overrides the size, not the density. Never used; the recorded value is written back |
| GPS           | Appium Settings `LocationService` (mock-location app-op)         | `dumpsys location` reports the mock fix within 4 s; `am stopservice` gives the real position back                                                                               |

Found during the runs:

- **Setting the clock stalls Android 10's background broadcast queue** for about a minute: a
  `TIME_SET` broadcast waited at the head of the queue, and the locale broadcast behind it hung
  past 60 s. The Node sends its own broadcasts on the foreground queue
  (`FLAG_RECEIVER_FOREGROUND`, 1 s). Other apps' background broadcasts on the device are delayed
  by about a minute after a session sets the clock, and again when cleanup puts it back.
- `dumpsys location` prints coordinates in the device's locale (`52,516300,13,377700` in German).
- `am stopservice` exits non-zero when the service was not running.
- `system/system_locales` (the language list the Settings app shows) is rewritten by Android after
  every locale change, a moment later. On the test phone it held `en-GB` while the locale was
  `en-US`; after a session changes the locale and cleanup puts it back, the list holds the one
  locale only. Writing the old list back is overwritten again, so it is not restored.

### iPhone (over usbmuxd: lockdown, and the developer services through CoreDeviceProxy)

| Setting       | How                                                                                                       | Result                                                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Language      | lockdown `com.apple.international` `Language`                                                             | applies; the home screen restarts and app launches are refused for about 12 s                                                |
| Region format | lockdown `com.apple.international` `Locale`                                                               | applies to apps launched afterwards (Calendar: Monday first, 24-hour clock); no restart                                      |
| 24-hour clock | lockdown `Uses24HourClock`                                                                                | applies at once (status bar); not offered yet: no catalogue item asks for it                                                 |
| Time zone     | lockdown `TimeZone`                                                                                       | **ignored**: the write answers success and the value stays (`Set Automatically` is on; it cannot be switched off from a Mac) |
| Clock         | lockdown `TimeIntervalSince1970`                                                                          | **ignored** the same way                                                                                                     |
| Dark mode     | input runner (`XCUIDevice.appearance`)                                                                    | sets it, but reads back only `automatic` (ADR-0013), so the value at the grant cannot be recorded and put back               |
| Text size     | —                                                                                                         | not reachable from a Mac                                                                                                     |
| GPS           | instruments `LocationSimulation` over CoreDeviceProxy, the `idevice` crate's user-space TCP stack and RSD | Maps showed Berlin in 0.1 s; an explicit clear gave the real position back within seconds                                    |

- The simulation lasts as long as its connection: dropped without a clear, Maps still showed the
  simulated place 5 s later and the real one by 35 s.
- **Writing the language kills every running app, the XCTest runners included**: an input runner
  answering `/status` stopped answering 6 s after the write. GPS simulation while the runner ran
  left it untouched.
- The developer services need Developer Mode and the developer disk image, as the runners do.
- The same tunnel also launches apps and takes screenshots (`process_control`, `screenshot`), which
  ADR-0019 lists as impossible on iOS without WebDriverAgent. Not taken up here; a follow-up.

## Decision

### One command, a capability per setting

New optional command **`device.configure`** (protocol v1, sent only to Nodes that list it), with
any of `locale` (BCP 47), `time_zone` (IANA), `appearance` (`light`, `dark`), `font_scale`,
`display_density` (dpi), `time` (RFC 3339) and `location` (`{latitude, longitude, altitude?}`, or
`null` to stop). It must carry the token of the lease the device is under, like the app commands,
and answers `{applied: [...]}`.

Each setting is a capability of its own (ADR-0019), because support differs per setting:

| Capability               | Android                                              | iOS                                                                  |
| ------------------------ | ---------------------------------------------------- | -------------------------------------------------------------------- |
| `device.locale`          | when the Node has the Appium Settings APK            | yes (language and region)                                            |
| `device.time_zone`       | yes                                                  | no: lockdown ignores the write                                       |
| `device.time`            | yes                                                  | no: lockdown ignores the write                                       |
| `device.appearance`      | yes; a vendor lock answers `unsupported` at run time | no: cannot be read back, so cannot be restored                       |
| `device.font_scale`      | yes                                                  | no: not reachable                                                    |
| `device.display_density` | yes                                                  | no: not reachable                                                    |
| `device.location`        | when the Node has the Appium Settings APK            | when the Node has an input runner or WebDriverAgent (Developer Mode) |

A request naming a setting the device lacks is refused whole, `unsupported`, before anything is
changed, by the Hub from the device's list and again by the Node. Settings are applied in a fixed
order (time zone before clock); one that fails stops the rest and is reported with what was
already applied, which cleanup puts back.

Android dark mode is offered on every Android device although the only phone measured refuses it:
whether a vendor locks it is a property of the device, not of the Node's configuration (ADR-0019
does not probe devices), and the Node answers `unsupported`, changing nothing, when
`mNightModeLocked` is set.

### Android goes through Appium Settings for what `adb shell` cannot do

The locale and mock location need an app holding `CHANGE_CONFIGURATION` and the mock-location
app-op. The Node uses Appium Settings (`io.appium.settings`): it is on every device Appium has
driven, it is on cleanup's keep list, and its APK ships with Appium's UiAutomator2 driver, which
the Node already runs. The Node finds it at `XENON_ANDROID_SETTINGS_APK`, else under `~/.appium`,
installs it when the device lacks it, and grants the permission and app-op itself. Without an APK
the two capabilities are not offered. Xenon's own Android agent could do the same later
(constitution 8); Appium Settings is the shortest proven path today.

### iOS goes through lockdown and the developer services, never `devicectl`

The language and region are lockdown writes, checked by reading them back and against the
device's `SupportedLanguages` and `SupportedLocales`. Because a language change restarts every
app, the Node refuses it (`device_busy`) while it runs a WebDriver session or a stream's input
runner on the device: set it before starting automation.

The location is held per device by a connection on a thread of its own (the crate's RSD futures
cannot run on the Node's work-stealing runtime), until a `location: null`, cleanup, or the Node
stopping.

### Cleanup puts it all back (CFG-020)

At the grant the Node now also records, on Android, `auto_time`, `auto_time_zone`, the time zone,
the locale, the density in effect, the night mode and the clock's offset from the Node's own, and
on iOS the language and region. Cleanup:

1. stops a simulated location (Android: the mock service, checked gone; iOS: an explicit clear);
2. puts back what differs: on Android the zone and clock first (the clock to the Node's time plus
   the recorded offset, compared within 5 s), then locale, density and night mode, then the plain
   settings, which brings the automatic switches back; on iOS the region with the accessibility
   switches;
3. on iOS, the language last, after the home step: writing it kills the runner that step uses;
4. reads everything again; a setting that did not take fails the cleanup, as before.

A settings record from an older Node lacks the new names and restores what it has.

### Hub

`POST /xenon/api/v1/sessions/:id/device-config` with `locale`, `timeZone`, `appearance`,
`fontScale`, `displayDensity`, `time`, `location`; `devices:control`, bound to the session's
creator like screenshots. It checks the body, refuses settings the device's list lacks (501, with
the names), and maps the Node's codes: `invalid_params` 400, `unsupported` 501, `device_busy` and
`lease_not_current` 409, `configure_failed` 502. The audit event `session.configure_device` names
the settings, never their values.

## Consequences

- A session can set the locale, zone, clock, appearance, text and display size and position of an
  Android device, and the language, region and position of an iPhone, and the next session gets the
  device back as it was, within the limits below.
- Setting the clock on Android delays other apps' background broadcasts on that device for about a
  minute, twice per session (set, restore).
- Android cleanup takes 20–40 s longer after a session that changed the clock and locale (36 s
  measured), well inside `XENON_CLEANUP_TIMEOUT_MS`.
- An Android language list with several entries comes back with one. An iOS preferred-language list
  is not readable over lockdown; whether a write collapses it was not checked.
- iOS time zone, clock, appearance, text size and density are impossible from a Mac on a phone that
  is not supervised; they are not offered. Appium can still change the iOS appearance through
  WebDriverAgent, and cleanup cannot put that back.
- Appium Settings becomes a dependency for two Android settings, and the Node grants it a
  permission and an app-op that Appium also grants.

## Verified

- Galaxy S9+, `cargo run --example configure_device` (the Node's `device.configure` and the
  configuration part of cleanup, no Hub): locale `de-DE`, zone `Europe/Berlin`, font scale 1.3,
  480 dpi, the clock at 2027-03-14 and a Berlin mock fix applied in 2.4 s (Settings app in German,
  16:09 CET); everything read back as before in 19–36 s; dark mode answered `unsupported` without
  changing anything. Earlier rounds of the same run found the broadcast stall, the decimal comma and
  the `stopservice` exit code, all fixed.
- iPhone, same example: `de-DE` (language `de`, region `de_DE`) and a Berlin location in 2.2 s
  (Maps in German at the Brandenburg Gate, Calendar in German with Monday first); restored in
  0.6 s, the real position back.
- Unit tests: every setting applied and checked against a fake Android device, a configure then a
  cleanup putting all of it back, an older settings record, the vendor lock, refusals. Hub: the
  route's rules in `session-device-config.pg.spec.ts` and the isolation matrix.

## Not verified

- **The Postgres suites**: Docker stopped answering on the test Mac after its disk filled during
  this work, so `session-device-config.pg.spec.ts`, the isolation-matrix row and the other
  `*.pg.spec.ts` suites were not run here.
- The path through a Hub: a session's `POST /device-config` reaching a real Node, and the full
  `device.cleanup` (only its configuration steps ran, to leave the personal phones' app data alone).
- Android dark mode on any phone that allows it; any Android other than Samsung's Android 10; the
  clock and broadcast behaviour on newer Android.
- Installing Appium Settings from the APK (it was already on the Samsung); the grants were
  re-made from a revoked state by hand.
- iOS language while a runner is up, through the Node (`device_busy` is unit-tested only);
  the iPhone's location simulation after a reboot, before any runner has mounted the developer
  disk image; a locked iPhone.
- A Linux build of the Node with the new `idevice` features.
