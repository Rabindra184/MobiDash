# ADR-0032: Network profiles (XEN-133, first layer)

Status: accepted, 2026-11-27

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
  - Wi-Fi configuration, airplane mode and custom figures (CFG-009), which the plugin lacks too.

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
- Order: `Offline` stops the VPN before the radios; leaving `Offline` brings the radios back
  before the VPN. Cleanup stops the VPN, checks it is gone and its consent is back to `default`,
  before the radios and the settings.
