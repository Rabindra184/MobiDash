# ADR-0013: Device cleanup after every lease

Status: accepted, 2026-11-22

## Context

When an ownership lease ends, `LeaseService` moves the device `LEASED → CLEANUP → AVAILABLE` in the
same transaction. Nothing touches the phone, so the next session, possibly of another user, gets
the previous session's installed apps, their data, whatever screen was left open and any port
forwards Appium created (SCH-007, SEC-009, CFG-020). A device whose cleanup fails is never
quarantined (SCH-015), because there is no cleanup to fail.

Leases end in five places, all in `LeaseService`: `release` (a session ends), the expiry sweep, the
expiry inside `acquire`/`reserve`, and `endOutsideOrgTx` (the Node changed organisation). The
expiry paths matter most here: a client that vanishes never calls `end()`. Every one of them
already runs `freeDeviceTx`.

Nodes in the field do not know a new command. The Rust Node fails to parse an unknown
`command_type` and ignores it, so the Hub would only see `not_acknowledged`.

## Decision

### Where cleanup starts: the database, not the session service

- `freeDeviceTx` starts a **cleanup round** for every ended ownership lease whose device belongs to a
  Node that advertised `device.cleanup`: it stamps `Device.cleanup_id` with a new id and leaves the
  device in `CLEANUP`. `cleanup_id` being set means "this device holds data from a session that has
  not been wiped yet", whatever its lifecycle state.
- A release that follows a failed or abandoned grant (`release(..., { cleanup: false })`) skips
  cleanup: the client never received the lease, so no session touched the device.
- A device whose Node did not advertise `device.cleanup` keeps today's instant
  `CLEANUP → AVAILABLE`, with a warning in the log. Old Nodes keep working and never wedge a device;
  they also do not get secure reset, which the warning says.
- `DeviceCleanupService` (Hub) finishes rounds. Every 2 s, and at once when a session ends, it
  claims devices in `CLEANUP` whose `cleanup_not_before` has passed (`FOR UPDATE SKIP LOCKED`, so
  several Hub processes share the work), sets `cleanup_not_before` to the command timeout plus 30 s
  (a claim of a Hub that died is retried after that), and sends `device.cleanup` to the owning Node.

### The command (protocol v1, additive)

- `node.hello` gains optional `supported_commands: string[]`, persisted as
  `nodes.supported_commands`. Absent means the original six commands. Plain strings, not an enum,
  so an older Hub accepts a newer Node's list.
- New `command_type` **`device.cleanup`**, params `lease_id`, `reason`. Its `fencing_token` is the
  newest token any lease of the device has carried. Node rules: refused when the token is older than
  the newest seen (`stale_fencing_token`) or the device is not attached and ready
  (`unknown_device`); otherwise it records the token as newest and clears the device's current
  lease, so a `lease.end` that never arrived cannot leave input or Appium authorised.
- `command_id` is `cleanup:<cleanup_id>`: every re-send within one round replays the Node's stored
  result instead of cleaning twice; a new round has a new id.
- Result `ok` with `{ steps: [{ step, status: "done" | "skipped", detail? }], uninstalled[],
cleared[] }`, or `error` with `device_unreachable`, `cleanup_failed`, `cleanup_timeout` or
  `cleanup_tool_missing`.

### Outcomes on the Hub

| Gateway outcome                              | Device                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------- |
| `ok`                                         | `CLEANUP_SUCCEEDED` → `AVAILABLE` (→ `RESERVED` if a reservation is still live) |
| `failed` (Node ran it and reported an error) | `CLEANUP_FAILED` → `QUARANTINED`, reason `cleanup failed: …`                    |
| `timeout` (accepted, no result in time)      | `CLEANUP_FAILED` → `QUARANTINED`                                                |
| `rejected`, `not_acknowledged`               | stays `CLEANUP`; retried after 10 s; the 3rd such answer in a row quarantines   |
| `node_offline`, `node_disconnected`          | stays pending; retried; the Node going away makes the device `DISCONNECTED`     |
| Node no longer advertises `device.cleanup`   | `CLEANUP_SUCCEEDED` with a warning (as for an old Node)                         |

Every completion is compare-and-set on `cleanup_id`, so a late answer from an earlier round
changes nothing. A device only reaches `AVAILABLE` from a round on a definite `ok`.

### No way back to the pool around cleanup

> Amended by XEN-101 (`docs/spec/device-lifecycle.md`): `DISCONNECTED` and `RECOVERING` are now a
> connection state, not lifecycle states. An unplugged device stays in `CLEANUP` (no command is sent
> until it is `CONNECTED` again, and its return starts a new round); `CLEANUP_REQUIRED` is
> `AVAILABLE → CLEANUP`, applied when leaving maintenance or quarantine. The text below describes the
> original design.

A device can leave `CLEANUP` before its round finishes: it is unplugged (`DISCONNECTED`), its Node
dies, an operator quarantines it, or it was already disconnected when the lease ended. It then
comes back through `RECOVERING`. New event **`CLEANUP_REQUIRED`: `RECOVERING → CLEANUP`**: where
`READY` would make a recovering device `AVAILABLE` (`DeviceRegistry` on a ready report,
`DeviceAdminService` on leaving maintenance or quarantine), a device with `cleanup_id` set goes to
`CLEANUP` instead and a new round starts. Unquarantining a device that failed cleanup therefore
retries cleanup rather than returning it dirty. As a backstop, `acquire` and `reserve` never pick a
device with `cleanup_id` set.

### What the Rust Node does

Each step has its own timeout (30 s; 60 s per uninstall) and the whole command stops at its
deadline with `cleanup_timeout`. Before anything else the Node stops any Appium session it runs for
the device. Live viewer streams are left alone: viewing needs no lease.

**Baseline.** The third-party apps on a device when the Node first grants it, refreshed after each
successful cleanup, persisted beside the Node state (`<state>.cleanup.json`). Apps outside the
baseline were installed during a session.

**Android** (adb):

1. `get-state` must be `device`, else `device_unreachable`.
2. `pm list packages -3`; uninstall every package not in the baseline (`adb uninstall`, output must
   say `Success`).
3. `pm clear` every remaining third-party package (output must say `Success`): app data cleared.
4. `input keyevent KEYCODE_HOME`.
5. Remove the device's `adb forward`s except the scrcpy forward of a live stream
   (`localabstract:scrcpy_*`), and `adb reverse --remove-all`.
6. List packages again: an app that should be gone and is not fails the cleanup.

**iOS** (libimobiledevice; never `xcrun devicectl`, ADR-0006):

1. List user apps with `ideviceinstaller`; uninstall every app not in the baseline, then list
   again to verify. A missing `ideviceinstaller` is `cleanup_tool_missing`, which quarantines: a Node
   that cannot clean an iPhone must not hand it out again.
2. Data of apps in the baseline cannot be cleared on iOS without reinstalling them; the step is
   reported `skipped`.
3. Home screen through the device's input runner when a stream is running one; otherwise
   `skipped`. Uninstalling the foreground app already returns to the home screen.

Xenon's own helpers are never touched: `dev.xenon.*`, `io.appium.*`, WebDriverAgent and
`*.xctrunner`, plus `XENON_CLEANUP_KEEP` (comma-separated package or bundle ids) for anything an
operator wants kept.

### Timeouts

Hub command timeout `XENON_CLEANUP_TIMEOUT_MS` (default 180 s): an iOS uninstall of a large app can
take a minute. The Node ends its own work at the command deadline so the Hub normally gets a
definite `cleanup_timeout` rather than a silent `timeout`.

## Consequences

- No device returns to the pool from a session on a cleanup-capable Node without a successful
  cleanup, including after expiry, unplug, Node crash, Hub restart or quarantine.
- A Node that cannot clean (adb gone, `ideviceinstaller` missing, device wedged) quarantines its
  devices after one session. That is the intended safe failure; the reason names the step.
- Cleanup adds seconds between sessions on the same device; queued requests are served once it
  ends (`DeviceCleanupService` triggers a dispatch).
- Android reset covers third-party apps only (`pm list packages -3`): data of system apps (the
  browser, for one), accounts a session added and shared storage (`/sdcard`) survive. Wiping those
  is a follow-up, with CFG-020.
- iOS reset is partial: data of preinstalled apps survives. Full iOS reset (erase, or reinstall of
  baseline apps from the app library) is a follow-up, after XEN-111.
- Device settings changed by a session: on Android the Node reads an allowlist of settings at
  each grant (`cleanup::ANDROID_SETTINGS`: animation scales, stay-awake, don't-keep-activities,
  screen timeout, rotation, font scale, show touches, pointer location, keyboards), keeps it beside
  the Node state, and cleanup puts back whatever differs, then reads them again; a setting that
  does not take fails the cleanup like any other step. The locale, Wi-Fi, airplane mode and dark
  mode are not covered (writing the setting does not apply them), nor is any iOS setting, which the
  Mac cannot read or change. CFG-020 stays partial. Verified on the Galaxy S9+ (2026-11-24): four
  settings changed during a lease were back after its cleanup.
- Old Nodes are not secure-reset until upgraded. The Hub logs it on every release.

## Real-device run (2026-11-22)

Hub and Rust Node from `main` (6ac9470) on one Mac, sessions through `POST /xenon/api/v1/sessions`.
Devices: Samsung SM-G965F (Android 10), Pixel 9 Pro XL (Android 17), iPhone18,2 (iOS 27.2.1,
`ideviceinstaller` 1.1.1-40). The phones carry real apps, so every app already on them was listed
in `XENON_CLEANUP_KEEP` except one debuggable demo app; cleanup acted on that app only.

Android, every round `CLEANUP → AVAILABLE` in 1–3 s. On both phones:

- Data of a baseline app is wiped: a marker file written into the app's data directory during the
  session is gone afterwards (`cleared=1`).
- An app installed during the session is uninstalled and verified gone (`uninstalled=1`).
- The launcher is in front afterwards; an `adb forward` and an `adb reverse` made during the session
  are removed.

On one phone each:

- Samsung: a lease that expires (the client never ends it) is cleaned too. The demo app, by then
  outside the baseline, was uninstalled, the forward removed and the launcher in front.
- Pixel: a viewer stream running through a cleanup keeps its scrcpy forward and stays open.

iOS:

- Listing apps and recording a baseline work (111 user apps). A round with nothing to remove
  succeeds in about 1 s (`uninstalled=0`, `cleared=0` in the Node and Hub logs; the per-step
  statuses were not captured).
- An app installed during the session (a development-signed sample) is uninstalled and verified
  gone (`uninstalled=1`), about 1 s from the session's end to `AVAILABLE`. The iPhone is signed with
  a free developer team, which allows three such apps on a device; a first attempt was refused
  (`0xe8008021`) until one of the three was removed. A farm on a free team hits the same limit when a
  session installs a development build.
- `ideviceinstaller` does **not** block while the capture helper streams the screen (0.3 s to list
  apps), and a cleanup round during a 60 fps viewer stream succeeds without interrupting it. The
  concern that viewing an iPhone would time cleanup out and quarantine it did not materialise on
  this device and iOS version.

Found during the run:

- `adb reverse --remove-all` also removes reverse tunnels that are not Xenon's. On the Samsung it
  dropped a `localabstract:scrcpy_… → tcp:27183` reverse that some other tool had left (probably
  stale: no scrcpy was running on the Mac). The Node's own streams use a forward and are
  unaffected; a tool that relies on a reverse tunnel to a farm device would lose it at each cleanup.
- An app installed outside a session after the baseline was recorded (an operator adding one by
  hand) is removed by the next cleanup. Today the only ways to keep it are `XENON_CLEANUP_KEEP` or
  deleting the device's entry from `<state>.cleanup.json` while the Node is stopped.

## Not verified

- iOS Home through the input runner (no runner was configured).
- A cleanup without the keep-list, wiping every third-party app's data.
- Failure paths on a real device: a failing step quarantining it, an unplug in the middle of a
  round, a Node that dies mid-cleanup. `device-cleanup.pg.spec.ts` covers failure and unplug against
  `FakeNode`; nothing was unplugged or made to fail in this run.
- Stopping a running Appium session as the first cleanup step.
