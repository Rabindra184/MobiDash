# ADR-0019: Device capabilities reported by the Node

Status: accepted, 2026-11-22; iOS launch, terminate and stills added 2026-11-25

## Context

What a device can do depends on its platform and on how its Node is set up, not on the Node
alone. A Node lists the commands it runs in `node.hello` `supported_commands`, once for all its
devices, so the Hub cannot tell that an iPhone on that Node cannot take a screenshot, cannot have
an app launched, or cannot be recorded when the Node has no capture helper. It finds out by sending
the command and getting `unsupported` back (screenshots, app launch), or not at all (a recording
answered `on` that records nothing, ADR-0018). The dashboard works around it by checking the
platform itself. The PRD asks for the opposite (`prd.md` §6): unsupported operations reported
through a capability matrix, never faked (DEV-007, NOD-013).

## Decision

### One vocabulary, the command names

A device capability is a plain string. Where a command exists, its name is the capability:
`stream.open`, `automation.start`, `device.cleanup`, `app.install`, `app.uninstall`, `app.launch`,
`app.terminate`, `device.screenshot`, and the recording capability `session.recording`. One name is
new because no command carries it: `screen.input`, touches and keys on a live stream. Plain strings,
so an older Hub accepts names it does not know.

### The Node reports, per device

`ReportedDevice` in `node.inventory` gains optional `capabilities: string[]`. The Node derives it
from the device's platform and its own configuration only: no probing of the device, no runner
started. A capability means "this Node will attempt it on this device"; an attempt can still fail
at run time, and that stays a run-time error.

| Capability                      | Android | iOS                                                                                       |
| ------------------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `stream.open`                   | yes     | when `XENON_IOS_CAPTURE_APP` is set                                                       |
| `screen.input`                  | yes     | when the capture helper and `XENON_IOS_INPUT_XCTESTRUN` are set                           |
| `screen.scroll`, `screen.paste` | yes     | no (ADR-0029 amendment for paste)                                                         |
| `session.recording`             | yes     | when `XENON_IOS_CAPTURE_APP` is set                                                       |
| `device.screenshot`             | yes     | when `XENON_IOS_INPUT_XCTESTRUN` or `XENON_IOS_WDA_XCTESTRUN` is set (instruments, below) |
| `app.install`, `app.uninstall`  | yes     | yes                                                                                       |
| `app.launch`, `app.terminate`   | yes     | when `XENON_IOS_INPUT_XCTESTRUN` or `XENON_IOS_WDA_XCTESTRUN` is set (instruments, below) |
| `device.cleanup`                | yes     | yes                                                                                       |
| `automation.start`              | yes     | when `XENON_IOS_WDA_XCTESTRUN` is set (XEN-051)                                           |

Device settings (ADR-0024) add one capability per setting `device.configure` can change:
`device.locale`, `device.time_zone`, `device.time`, `device.appearance`, `device.font_scale`,
`device.display_density` and `device.location`; their rows are in ADR-0024. `device.screen_lock`
(Android) is ADR-0055's.

The same table decides the Node's own `unsupported` answers (`capabilities.rs`), so the list cannot
drift from what the Node does.

### Absent is not empty

No `capabilities` means an older Node: the Hub keeps today's behaviour and decides by
`supported_commands` alone. The Hub writes the field on every inventory, `null` included, so a
downgraded Node does not leave a stale list behind.

### The Hub

- Stores the list on the device (`Device.reported_capabilities`, a JSON text column; the legacy
  `capability` column is unrelated) and returns it as `capabilities` in `GET /xenon/api/v1/devices`
  (`null` when unknown).
- One rule for every device action: the Node must list the command in `supported_commands`, and the
  device's list must be unknown or contain the capability. Otherwise the Hub answers `501
unsupported` without sending anything (app actions, screenshots). A recording the device cannot
  make is `unavailable` with reason `device_unsupported`, and the session still starts.
- The dashboard shows Take control, Screenshot and similar actions from the list, and falls back to
  today's checks when it is unknown.

### iOS launch, terminate and stills through instruments (2026-11-25)

An iPhone launches and stops apps and takes screenshots through the instruments services Xcode
uses, reached without `devicectl` (ADR-0006) or WebDriverAgent: CoreDeviceProxy over usbmuxd, the
`idevice` crate's user-space TCP stack, RSD, then `processcontrol` and `screenshot` on the
instruments service hub (`crates/xenon-node/src/ios_instruments.rs`, the route `device.location`
takes, ADR-0022). Each call opens its own connection on a thread of its own.

- `app.launch` launches without `KillExisting`: a running app comes forward with the same process,
  as `monkey` does on Android. A bundle the phone cannot launch is `not_launchable`.
- `app.terminate` looks the process up (`processIdentifierForBundleIdentifier:`), sends
  `killPid:` and waits until the process is gone. An app that is not running is a success, as
  `am force-stop` is. The `idevice` crate's own `kill_app` sends the pid as a bare integer; the
  phone answers that by closing the whole instruments connection and stopping nothing, so the Node
  sends the pid as an archived number, as pymobiledevice3 does.
- `device.screenshot` still asks the stream's input runner when one is up, and instruments
  otherwise.

The services need Developer Mode and a phone unlocked once since it started; they do not need the
developer disk image (measured below). The Node does not probe for Developer Mode (the rule
above): it offers the three where it is configured with a runner (the input runner or
WebDriverAgent), which needs Developer Mode too, the same condition as `device.location`. A phone
that cannot be reached that way answers `device_unreachable`, naming Developer Mode and the unlock.
Offering them on every iPhone, or reading `DeveloperModeStatus` from lockdown when a phone
attaches, would widen this; it is left for a later decision.

## Consequences

- An iPhone on a Node without the capture helper is no longer answered `recording: on`.
- The matrix answers "will the Node try", not "will it work"; a device that is locked, out of
  storage or untrusted still fails at run time.
- Allocating by capability (`xenon:capabilities` in a session request) came with XEN-103
  (ADR-0020), which treats an unknown list as not matching.
- Adding a capability needs a change on the Node and, for the Hub to use it, on the Hub; an unknown
  name is carried and shown but enforces nothing.

## Verified (2026-11-22)

- Real Node, Pixel 9 Pro XL, Samsung SM-G965F and iPhone18,2: both Androids report all ten
  capabilities. The iPhone reports `app.install`, `app.uninstall`, `device.cleanup` and
  `automation.start` without `XENON_IOS_CAPTURE_APP`, and adds `stream.open` and
  `session.recording` with it.
- Opening a viewer on that iPhone through the Node without the capture helper is refused by the
  Node (`unsupported: this Node does not support stream.open on this device`); no capture started.
- Postgres suites: the list is stored, returned by `GET /v1/devices`, cleared to `null` when a Node
  stops reporting it; screenshots and recordings are refused from the list without asking the Node.

## Verified: iOS through instruments (2026-11-25)

iPhone 17 Pro Max (iPhone18,2), iOS 27.2.1, Developer Mode on, over USB, first with the
personalized developer disk image mounted; probe `spikes/ios-dev-services`, then the Node's own code
(`real_iphone_launch_screenshot_terminate`).

| Step                                                  | Time                                                   |
| ----------------------------------------------------- | ------------------------------------------------------ |
| Connect: CoreDeviceProxy, tunnel, RSD, hub            | 98–110 ms typical (52–66 + 15 + 31–51 ms), 300 ms once |
| Launch (connection open)                              | 29–63 ms; once 572 ms                                  |
| Screenshot, 1320×2868 16-bit PNG, about 390 KB        | 232–281 ms                                             |
| Find the process of a bundle                          | 3–10 ms                                                |
| `killPid:`, then gone                                 | 2–4 ms, gone within 250 ms                             |
| Node, new connection each: launch / still / terminate | 167 ms / 360 ms / 216 ms                               |

- With the capture helper streaming (588×1280, 40–60 frames a second), five rounds of
  launch, screenshot and terminate on one connection plus three fresh connections: no frame gap
  above 74 ms (73 ms before the runs), the stream never ended. The ADR-0006 failure (`devicectl`
  making macOS drop the capture device) does not happen on this route.
- A second connection next to a held one (polled every 0.5 s for 20 s) left both working, so a
  held location simulation and these calls coexist.
- A backgrounded app launched again came to the front with its old process.
- After a restart (`idevicediagnostics restart`): before the first unlock, CoreDeviceProxy and the
  image mounter answer `PasswordProtected`, which the Node reports as `device_unreachable`. Once
  unlocked, with `mobile_image_mounter` listing no image at all, launch (26–34 ms), screenshot
  (247–251 ms, 1320×2868), terminate (2–8 ms) and connect (91 ms) matched the mounted runs, and
  nothing got mounted along the way. So these services do not depend on a runner having run.

## Not verified

- An app launch refused by the Hub on a real iPhone (covered through the shared helper only).
- The dashboard against a real Node: Remote control was built and type-checked, not opened against
  a device that lacks `screen.input` or `stream.open`.
- An iPhone with `XENON_IOS_INPUT_XCTESTRUN` set (no runner was started), so `screen.input` on iOS
  is unit-tested only.
- iOS instruments calls while the input runner or WebDriverAgent is running on the same phone, and
  through a Hub (`POST /xenon/api/v1/apps/:id/launch`, screenshots): the Node's code was run
  directly.
