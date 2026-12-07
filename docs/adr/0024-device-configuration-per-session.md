# ADR-0024: Device configuration per session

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

| Capability               | Android                                   | iOS                                                                  |
| ------------------------ | ----------------------------------------- | -------------------------------------------------------------------- |
| `device.locale`          | when the Node has the Appium Settings APK | yes (language and region)                                            |
| `device.time_zone`       | yes                                       | no: lockdown ignores the write                                       |
| `device.time`            | yes                                       | no: lockdown ignores the write                                       |
| `device.appearance`      | no: not seen to work on any phone (below) | no: cannot be read back, so cannot be restored                       |
| `device.font_scale`      | yes                                       | no: not reachable                                                    |
| `device.display_density` | yes                                       | no: not reachable                                                    |
| `device.location`        | when the Node has the Appium Settings APK | when the Node has an input runner or WebDriverAgent (Developer Mode) |

iOS simulators have a list of their own (ADR-0039): `device.locale`, `device.appearance` and
`device.location`, through `xcrun simctl`. A simulator's locale change restarts its home screen,
so, like an iPhone's language, it is refused with `device_busy` while an Appium session runs.

A request naming a setting the device lacks is refused whole, `unsupported`, before anything is
changed, by the Hub from the device's list and again by the Node. Settings are applied in a fixed
order (time zone before clock); one that fails stops the rest and is reported with what was
already applied, which cleanup puts back.

Android dark mode is not offered yet. The Node has the code (`cmd uimode night`, answering
`unsupported` and changing nothing when the vendor sets `mNightModeLocked`) and cleanup records
and restores the night mode, since Appium or a person can change it; but the only Android phone
measured refuses it, and a capability is a promise the Node will attempt it. Offering it needs a
run on a phone that takes it (a Pixel), and then a decision on how to advertise a setting that
some vendors lock (ADR-0019 does not probe devices).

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
runner on the device: set it before starting automation. After a language write the Node waits
15 s before answering, in `device.configure` and in cleanup, since nothing reports when the home
screen is back (launches were refused for about 12 s); a device is not handed to the next session
mid-restart. A region-only change does not restart anything and is not refused.

The location is held per device by a connection on a thread of its own (the crate's RSD futures
cannot run on the Node's work-stealing runtime), until a `location: null`, cleanup, or the Node
stopping.

### Cleanup puts it all back (CFG-020)

At the grant the Node now also records, on Android, `auto_time`, `auto_time_zone`, the time zone,
the locale (`persist.sys.locale`, else the build's `ro.product.locale` on a phone whose language
was never changed), the density in effect, the night mode and the clock's offset from the Node's
own, and on iOS the language and region. A zone or locale that could not be recorded (empty) and
has a value at cleanup fails the cleanup rather than hand the change on. Cleanup:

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
the settings, never their values; a failure records the error code only, since the Node's message
can quote the location or time asked for.

## Consequences

- A session can set the locale, zone, clock, text and display size and position of an
  Android device, and the language, region and position of an iPhone, and the next session gets the
  device back as it was, within the limits below.
- Setting the clock on Android delays other apps' background broadcasts on that device for about a
  minute, twice per session (set, restore).
- Android cleanup takes 20–40 s longer after a session that changed the clock and locale (36 s
  measured), well inside `XENON_CLEANUP_TIMEOUT_MS`.
- An Android language list with several entries comes back with one. An iOS preferred-language list
  is not readable over lockdown; whether a write collapses it was not checked.
- A session that changes an iPhone's language spends 15 s waiting for the home screen, and its
  cleanup another 15 s.
- iOS time zone, clock, appearance, text size and density are impossible from a Mac on a phone that
  is not supervised; they are not offered. Appium can still change the iOS appearance through
  WebDriverAgent, and cleanup cannot put that back.
- Appium Settings becomes a dependency for two Android settings, and the Node grants it a
  permission and an app-op that Appium also grants.

## Verified

- **Through a Hub** (Hub and Rust Node from this branch, Postgres, Galaxy S9+, the Node with
  `XENON_CLEANUP_KEEP='*'` so no app data was touched): the Samsung reported all its new
  capabilities and the iPhone `device.locale`; `POST /sessions/:id/device-config` with locale,
  zone, font scale, density, clock and location answered 200 in 3 s with every setting on the
  phone; `appearance` was refused by the Hub, 501 with `unsupported: ["appearance"]`, without
  reaching the Node; ending the session took the device through `device.cleanup` to `AVAILABLE`
  in 24 s, with the locale, zone, clock, automatic switches, font scale, density and mock
  location all as before.
- Galaxy S9+, `cargo run --example configure_device` (the Node's `device.configure` and the
  configuration part of cleanup, no Hub): the same six settings applied in 2.4 s (Settings app in
  German, 16:09 CET); everything read back as before in 19–36 s; dark mode answered `unsupported`
  without changing anything. Earlier rounds found the broadcast stall, the decimal comma and the
  `stopservice` exit code, all fixed.
- iPhone, same example: `de-DE` (language `de`, region `de_DE`) and a Berlin location in 2.2 s
  (Maps in German at the Brandenburg Gate, Calendar in German with Monday first); restored in
  0.6 s, the real position back. This was before the 15 s wait after a language write existed.
- Unit tests: every setting applied and checked against a fake Android device, a configure then a
  cleanup putting all of it back, an unset locale and an unknown zone, an older settings record,
  the vendor lock, the iPhone's region-then-language order and `device_busy`, refusals.
- Postgres suites (run on Colima; Docker Desktop had stopped answering after the test Mac's disk
  filled): the whole Hub suite with MinIO, including `session-device-config.pg.spec.ts` and the
  isolation-matrix row.

## Not verified

- The iPhone through a Hub (the phone's owner was using it; its language had already been changed
  twice) and the 15 s wait on a real phone.
- iOS location while the capture helper streams the phone (ADR-0006's risk with the CoreDevice
  tunnel): not run; the capture helper was not started in this work. Location while an input
  runner ran left the runner working.
- A region-only iOS write while a runner runs (allowed by the code, not measured).
- Android dark mode on any phone that allows it; any Android other than Samsung's Android 10; the
  clock and broadcast behaviour on newer Android.
- Installing Appium Settings from the APK (it was already on the Samsung); the grants were
  re-made from a revoked state by hand.
- iOS language while a runner is up, through the Node (`device_busy` is unit-tested only); the
  iPhone's location simulation after a reboot, before any runner has mounted the developer disk
  image; a locked iPhone.
- A Linux build of the Node with the new `idevice` features.

## Appearance on a real iPhone, measured again (2026-12-01)

An iPhone 17 Pro Max (iOS 27.2.1), through the input runner's `/wda/device/appearance` and
`/wda/device/info`: dark and light are set and read back, and the setting survives a runner restart.
With the phone on Automatic the first read was `automatic`, and WebDriverAgent refuses that as a
value to set. After a set, Settings showed Automatic off, and switching it back on in Settings
left the runner reading `light`, so the Node can neither tell an Automatic phone from one fixed on
light, nor put Automatic back. `device.appearance` therefore stays unoffered on phones (CFG-018
stays partial: simulators only).

## Amendment: orientation (2026-12-06)

`orientation` joins the settings of `POST /xenon/api/v1/sessions/:id/device-config` (CFG-004,
CTRL-007): `portrait` or `landscape`, nothing else. Measurements and the design are in
`docs/superpowers/specs/2026-12-06-device-rotation-design.md` and `...-measurements.md`.

- **Capability** `device.orientation`: every Android device; a real iPhone only when the Node has
  the input runner configured (`XENON_IOS_INPUT_XCTESTRUN`). Not iPads (the runner's orientation
  was measured on an iPhone only) and not simulators.
- **Android**: the Node turns auto-rotate off (`accelerometer_rotation 0`) and sets
  `user_rotation`, chosen from the display's natural shape (`wm size`, physical size), so a
  natural-landscape tablet gets the right index. It then reads back the shape the display shows
  (`dumpsys window displays`, the first `cur=WxH`: wider than tall is landscape), polling every
  200 ms for up to 2 s until it is the one asked for. No `cur=` found, or the read fails:
  `unknown`. Both settings were already recorded at the grant and put back by cleanup. When the
  grant could not record the settings (a read that timed out, as on a cold-booted emulator), the
  Node refuses `orientation` with `configure_failed` before changing anything, since cleanup would
  have nothing to restore.
- **iPhone**: through the stream's input runner (`/session/<id>/orientation`), so the phone must be
  open in Remote control. With no runner the Node answers `no_runner` (409), before applying
  anything else in the request. WebDriverAgent answers `Unable To Rotate Device` when the app in
  front keeps its own orientation (Settings); that is read back, not failed.
- **The answer** carries `orientation {requested, current}`: `requested` is the request's own
  value, never the Node's echo; `current` is what the device shows, `portrait`, `landscape` or
  `unknown`. A device that turned while the app did not follow answers `current` different from
  `requested`, a success.
- **Appium sessions** are refused `409 appium_session` for `orientation` only (the driver has its
  own orientation command and would undo ours); every other setting is unchanged.
- **Dashboard**: Remote control has a Rotate button, shown when the viewer holds control and the
  device offers `device.orientation`. It asks for the other orientation of the picture on screen
  and says so when the app did not follow.
- **Known limit**: on an iPhone, a language change and an orientation change cannot both succeed
  in one request. Rotation needs the input runner; with a runner up, a language change is
  `device_busy` (it restarts every app, the runner included).

Cleanup puts an iPhone back to portrait: see ADR-0013.
