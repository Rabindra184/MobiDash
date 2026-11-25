# ADR-0019: Device capabilities reported by the Node

Status: accepted, 2026-11-22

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

| Capability                     | Android | iOS                                                             |
| ------------------------------ | ------- | --------------------------------------------------------------- |
| `stream.open`                  | yes     | when `XENON_IOS_CAPTURE_APP` is set                             |
| `screen.input`                 | yes     | when the capture helper and `XENON_IOS_INPUT_XCTESTRUN` are set |
| `session.recording`            | yes     | when `XENON_IOS_CAPTURE_APP` is set                             |
| `device.screenshot`            | yes     | no (no still capture yet)                                       |
| `app.install`, `app.uninstall` | yes     | yes                                                             |
| `app.launch`, `app.terminate`  | yes     | no                                                              |
| `device.cleanup`               | yes     | yes                                                             |
| `automation.start`             | yes     | when `XENON_IOS_WDA_XCTESTRUN` is set (XEN-051)                 |

Device settings (ADR-0022) add one capability per setting `device.configure` can change:
`device.locale`, `device.time_zone`, `device.time`, `device.appearance`, `device.font_scale`,
`device.display_density` and `device.location`; their rows are in ADR-0022.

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

## Not verified

- An app launch refused by the Hub on a real iPhone (covered through the shared helper only).
- The dashboard against a real Node: Remote control was built and type-checked, not opened against
  a device that lacks `screen.input` or `stream.open`.
- An iPhone with `XENON_IOS_INPUT_XCTESTRUN` set (no runner was started), so `screen.input` on iOS
  is unit-tested only.
