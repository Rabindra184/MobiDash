# Why an Android phone is not ready

## Intent

A phone the Node can see but not use shows only "Not ready", so nobody knows that it is waiting
for USB debugging to be allowed, or that its cable needs reseating. Say why, and what to do.

Also (found in the code, not reproduced on a phone): when reading a phone's details fails once,
the Node does not try again until adb's list changes, so a healthy phone can stay "Not ready".

Non-goals: iPhones that have not trusted the Mac; fixing anything on the phone automatically.

## Approaches

1. The Node sends a short reason code; the dashboard words it. **Chosen:** consistent wording that
   changes without updating Nodes.
2. The Node sends adb's text or its own sentence. Wording tied to Node releases.
3. Hub only: not possible, the Hub never receives adb's state.

## Design

`ReportedDevice.not_ready_reason`: optional string, `^[a-z_]+$`, at most 64, no enum, so a newer
code never fails an older Hub. Sent only when `ready` is false.

| adb state                              | code             | dashboard                                          |
| -------------------------------------- | ---------------- | -------------------------------------------------- |
| `unauthorized`                         | `unauthorized`   | Allow USB debugging on the phone                   |
| `offline`                              | `offline`        | The phone isn't answering. Reconnect the cable     |
| `no permissions …`                     | `no_permissions` | The Node has no permission to use this USB device  |
| `recovery`, `sideload`, `bootloader`, `rescue` | `recovery` | Restart the phone normally                        |
| `authorizing`, `connecting`, or `device` not yet described | `starting` | Reading phone details            |
| anything else                          | none             | nothing beyond "Not ready"                         |

- Node: while a usable phone is not described, try again after 5 s, doubling to 60 s.
- Hub: `devices.not_ready_reason` (migration), written from each inventory, `null` when ready.
  `GET /xenon/api/v1/devices` answers `notReadyReason` only while `connectionState` is
  `NOT_READY`.
- Dashboard: the message on the Devices list and the device page. An unknown code shows nothing.

Takes effect after a Hub redeploy and a Node update; either alone changes nothing.
