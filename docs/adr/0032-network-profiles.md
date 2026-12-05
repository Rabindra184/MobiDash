# ADR-0032: Network profiles (XEN-133, first layer)

Status: accepted, 2026-11-27; amended 2026-11-29 (airplane mode)

## Context

The Xenon plugin (2.39) gives an Appium session a **network profile**:

- the profiles are `Normal`, `4G`, `3G`, `Edge` and `Offline`;
- the session asks for one with `xe:networkProfile`, or one of its other spellings;
- it changes the profile mid-session with `xenon: setNetworkProfile`.

**What a profile does in the plugin:**

- It delays every command by the profile's latency, on every platform.
- On Android, `Offline` turns Wi-Fi and mobile data off with `svc`.
- An emulator is throttled through its console.
- A real Android phone's app traffic is throttled through a relay on the lab host. The relay sets
  the phone's `http_proxy`, uses `adb reverse`, and adds a forward proxy that dials the internet.
- On iOS, a profile only delays commands.

**What the plugin answers** says what really happened: `appTraffic` is `shaped`, `radios` or `none`.

The Hub refused every profile but `Normal` (ADR-0027).

The plugin's relay would make the Node a forward proxy that dials destinations for a phone's
apps:

- it would reach the lab host's loopback, its LAN and cloud metadata;
- it moves the phone's traffic onto the lab's network;
- it only shapes apps that honour the system proxy, never UDP, DNS or QUIC;
- it competes with private-network tunnels (ADR-0025) for the phone's `http_proxy`.

## Decision

The Hub takes the plugin's profiles and answers with the plugin's shapes. It shapes only where the
device can be shaped honestly, and never through a relay.

### Profiles

| Profile   | Command delay | Android over USB             | Emulator                         | iOS     |
| --------- | ------------- | ---------------------------- | -------------------------------- | ------- |
| `Normal`  | 0             | radios as at the grant       | unthrottled, if it was throttled | nothing |
| `4G`      | 20 ms         | delay only, `none`           | 15000/7500 kbps, 20 ms           | `none`  |
| `3G`      | 100 ms        | delay only, `none`           | 2000/1000 kbps, 100 ms           | `none`  |
| `Edge`    | 400 ms        | delay only, `none`           | 250/150 kbps, 400 ms             | `none`  |
| `Offline` | 0             | Wi-Fi and data off, `radios` | Wi-Fi and data off, `radios`     | refused |

**Reading the capability.** pluginCompat reads every spelling the plugin reads and writes
`xenon:networkProfile`:

- `xe:` / `appium:` / bare `network_profile` and `networkProfile`;
- the same names in `xe:options` and `xenon:options`.

A value must be one of the five names exactly; anything else is refused at intake with the list.
The plugin's code refuses it too, while its docs say it is ignored. `Normal` asks for nothing.

**Where profiles are refused:**

- `Offline` on iOS. An iPhone the plugin leaves online is a test that passes for the wrong reason.
- `Offline` together with `xenon:networkTunnel`.

A session asking for `Offline` is matched only to a device with the `network.offline`
capability (it is added to `xenon:capabilities`). The same rules apply to `setNetworkProfile`.

### Command delay

The Hub sleeps the profile's latency before forwarding each WebDriver command to the Node, as the
plugin sleeps before each command it passes to its driver. The `xenon:` scripts the Hub answers
itself are not delayed. On a real phone and on iOS this delay is all that `4G`, `3G` and `Edge`
do.

### Applying a profile on the device: `device.network`

A new command, with `profile` as its parameter, sent only to Nodes that list it in
`supported_commands`. It carries the current lease's token, like `device.configure`, and never
moves it. The Node answers `{ profile, app_traffic, not_applied? }`, from what it reads back from
the device afterwards, not from exit codes.

**Capabilities.** The Node reports, per device:

- `network.offline` for an Android device over USB. A wireless-adb serial (`host:port`,
  `_adb-tls-connect`) does not qualify, since turning Wi-Fi off there cuts the Node's own link;
- `network.shaping` for an Android emulator (`emulator-<port>`).

**`Offline`.** The Node runs `svc data disable` and `svc wifi disable`. It refuses with
`no_record` when the device has no radio state recorded at its grant: what cannot be put back is
never switched off.

**Leaving `Offline`** for any other profile turns each radio back to its state at the grant.

**Emulator shaping** goes over the emulator console (`127.0.0.1:<port>`, with `auth` from
`~/.emulator_console_auth_token` when present): `network speed <up>:<down>` and
`network delay <ms>:<ms>`, each answered `OK`.

- The status before the first change (`network status`) is saved durably, per device, in the
  Node's state directory.
- `Normal` puts unlimited back.
- `Offline` leaves the shaping alone.

### Putting it back

Radio state is recorded at every grant with the other settings (ADR-0024, `cleanup.rs`):

- `radio/wifi` and `radio/data`, normalised to `on` or `off`. Mobile data counts only with a
  SIM (`gsm.sim.state` `READY` or `LOADED`). Without one, `svc data` changes nothing and
  `mobile_data` keeps whatever it said (measured on a Samsung, Android 10), so it is unknown:
  `Offline` is Wi-Fi off, and there is no mobile path to close;
- cleanup puts them back with `svc` when they differ, and re-reads them.

The emulator's saved shape is restored at cleanup, before the settings, and the saved record is
removed only once that succeeds.

So every end of a lease restores the network: quit, lease expiry, a lost session, or a Node
restart, after which the device returns through `CLEANUP` (ADR-0013). `XENON_CLEANUP_KEEP` only
spares apps; the settings and network are restored regardless.

Mid-session, `setNetworkProfile Normal` restores at once.

### Mid-session

`xenon: setNetworkProfile` (or `xe:`), with `{ profile }` or the bare name, and
`xenon: getNetworkProfile` are answered by the Hub with the plugin's
`{ profile, appTraffic, commandDelayMs, notApplied? }`. A failed change answers a WebDriver error
and leaves the delay as it was.

## Consequences

- Plugin suites that ask for a profile run instead of being refused. Where the device's app
  traffic cannot be shaped, a suite that relies on `3G` making its app slow passes with only
  slower commands. `appTraffic: "none"` says so, and the Hub logs it once per session.
- `Offline` on a personal phone turns its Wi-Fi off during the session; cleanup turns it back on.
  A phone whose grant-time state could not be read is not taken offline.
- Not built:
  - the plugin's relay. This is deliberate, for the reasons above;
  - Wi-Fi configuration and custom figures (CFG-009), which the plugin lacks too. Airplane mode
    is built: see the amendment below.

## Amendment (2026-11-29): airplane mode (CFG-008)

Airplane mode is Xenon's own; the plugin has none.

- **Asking.** `xenon:airplaneMode: true` at the start, and `xenon: setAirplaneMode` (`{ enabled }`
  or a bare boolean) mid-session, answered `{ enabled }`. `false` at the start asks for nothing.
  A session asking for it is matched only to a device with `network.airplane`. Refused, before
  any lease, on iOS (nothing a Mac reaches over lockdown switches it), with `xenon:networkTunnel`
  and with `xenon:networkCapture` (both need the phone online); mid-session, turning it on is
  refused while the session tunnels or captures. Each change is a timeline note. Network
  profile changes are not audited, so neither is this.
- **On the device.** `device.network` with `airplane` (and no `profile`) runs
  `cmd connectivity airplane-mode enable|disable` and answers what
  `settings get global airplane_mode_on` reads back. The command exists from Android 11
  (API 30); the Node reads `ro.build.version.sdk` before each change and refuses older devices.
  It is refused on wireless adb (turning the radios off cuts the Node's own link) and with
  `no_record` when airplane state was not recorded at the grant. On counts only once the
  setting reads on and Wi-Fi reads off (a phone set to keep Wi-Fi in airplane mode stays
  online); otherwise it is switched off again and refused `airplane_not_changed`. Mobile data has
  no setting airplane mode moves, so the cellular radio is not read back. The whole switch,
  rollback included, is bounded at 40 s on the Node (`timed_out`, switched off again), inside the
  Hub's 60 s wait. The Hub believes only the read-back: a Node that knows profiles only answers
  `invalid_params`, and an answer without `airplane` is a failure.
- **Capability.** `network.airplane` for Android over USB whose release, read at attach, is 11 or
  later (release 11 is API 30; a preview's letter does not count).
- **Putting it back.** Cleanup records `radio/airplane` (`on`/`off`, API 30 and later only;
  elsewhere unknown and never compared) beside Wi-Fi and data, and restores it first: leaving
  airplane mode brings Wi-Fi back by itself (`wifi_on` 3 to 1), and `svc wifi enable` inside
  airplane mode turns Wi-Fi on under it (`wifi_on` 2). Wi-Fi and data are compared again only
  after airplane mode is back, so a radio that it moved, even one that matched before, is put
  back too, and one it already put back gets no `svc`. A real phone's SIM can take many seconds
  after airplane mode goes off to report ready again (`gsm.sim.state` `UNKNOWN` or `ABSENT`
  meanwhile; `NOT_READY` already counts), and until then `radio/data` reads unknown. With
  airplane mode verifiably off, cleanup (and a profile putting the radios back) then judges
  mobile data by its `mobile_data` setting alone, the value `svc data` writes and the one
  recorded: a SIM still registering is not a cleanup failure, a setting that did not take
  still is (amended 2026-11-30). A grant taken while the SIM registers records data as unknown,
  never compared.
- **Profiles under airplane mode.** Airplane mode on at the grant is the device's own state:
  profiles put the radios back under it as usual. Airplane mode the session turned on (off at
  the grant, on now) is different: the radios follow it, so profiles leave them alone, and the
  Node refuses with `airplane_on` both `Offline` and any profile whose radios would differ from
  the grant once airplane mode is off (Wi-Fi turned off by `Offline`'s `svc` stays off). The
  Hub refuses entering or leaving `Offline` while its session's airplane mode is on, with the
  same advice: turn airplane mode off first.
- **Measured** on an API 33 emulator (`emulator-5580`): the setting changes at once, `wifi_on` goes
  1 to 3 within a second and back to 1 at once on disable, `mobile_data` is untouched. The
  ignored test `airplane_mode_on_a_real_device` (`XENON_TEST_ANDROID_SERIAL`) runs the switch, a
  profile under it and cleanup's restore against a device. Not measured: a real phone, and
  Android 11 or 12; a phone's vendor may refuse the shell command, which the read-back would show.

## Amendment, 2026-11-30: real Android phones (ADR-0049)

- `4G`, `3G` and `Edge` now shape a real Android phone's app traffic too, through the Android
  agent's VPN, scoped to the session's `appium:appPackage` (the `app_package` of
  `automation.start`). Traffic still never crosses the lab. Emulators keep their console.
- `network.shaping` widens from "an emulator" to "this device's app traffic can be shaped": an
  emulator, or an Android 10+ phone over USB whose Node holds the agent APK with the shaper for
  its ABI.
- The answer says how: `via: "console"` or `via: "vpn"`, only with `appTraffic: "shaped"`.
- A session with `xenon:networkTunnel` or `xenon:networkCapture` sends the app's HTTP(S) through a
  proxy on `127.0.0.1`, which the VPN cannot see: it answers `appTraffic: "none"`, reason
  `proxied`, and commands are only delayed.
- Airplane mode: the VPN is stopped before it goes on, and a shaping profile is refused
  (`airplane_on`) while the session's airplane mode is on. The Node's airplane answer says
  `shaping_stopped: true` when it stopped the VPN, and the Hub then reports the profile as
  `appTraffic: "none"`, reason `airplane_on` (commands still delayed), on the timeline too.
  When the session turns airplane mode off again the Hub asks for the profile again (not
  `Normal` or `Offline`) and reports what the Node answers; a failure there is `not_reapplied`,
  never a failed session. A switch on that fails is switched back by the Node, and the Hub then
  asks for a VPN-shaped profile again.
- Order: `Offline` stops the VPN before the radios; leaving `Offline` brings the radios back
  before the VPN. Cleanup stops the VPN, checks it is gone and its consent is back to `default`,
  before the radios and the settings.

## Amendment, 2026-12-01: UDP packet loss (ADR-0049)

- `xenon:packetLoss` (a percent above 0, at most 50) rides on `4G`, `3G` or `Edge` and drops UDP
  each way on a real phone shaped by the agent's VPN; `xenon: setNetworkProfile` takes
  `packetLoss`. TCP is never dropped. The figures of the five profiles do not change.
- An emulator's console has no loss (`packetLossNotApplied` `console`); nor has iOS. Answers say
  `packetLoss: {percent, protocol: "udp"}` only from what the Node read back.

## Amendment, 2026-12-05: a held device's network from the dashboard

- `POST /xenon/api/v1/sessions/:id/network` (`session/NetworkControlService.ts`,
  `devices:control`, bound to the session's creator) sends `device.network` for a lease-only
  session, the dashboard's take control: `{ profile, packetLoss? }` or `{ airplane }`, with the
  same platform rules as the test commands (Android only for `Offline` and airplane mode, device
  capabilities `network.offline` and `network.airplane`). The Node records the radios at the
  grant and cleanup puts them back, as for a test.
- There is no app under test, so the shaping profiles slow only an emulator (its console); a real
  phone answers `notApplied` (`no_app_package`) and the dashboard says so. Nothing is delayed:
  there are no forwarded commands. The Hub keeps no state; the answer is what the Node read back.
- An Appium session is refused (`409 appium_session`): its profile, airplane mode and command
  delay live with it and change only through `xenon: setNetworkProfile` / `setAirplaneMode`.
  /wd/hub stores its request with `webdriver` set (`session_requests.webdriver`, from the moment
  it is queued), so the route tells it from a lease-only session from Postgres: after a Hub
  restart, when the lease outlives the Hub's memory of the session, it is still refused. The Hub
  also asks its own in-process Appium sessions (from the device's grant, while Appium and
  WebDriverAgent still start), which covers a session stored before the column existed or by a
  Hub not yet upgraded. Only the Hub a device's Node is connected to sends it anything; any
  other answers `503 node_offline`.
