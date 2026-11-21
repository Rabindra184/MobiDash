# xenon-node

The Rust Node agent (docs/adr/0001). It connects outbound to a Xenon Hub over protocol v1
(`proto/node-v1`, docs/adr/0003), reports the Android devices `adb` can see, sends heartbeats, and
answers lease commands with fencing.

## Run

```bash
cargo build --release
XENON_HUB_URL=http://hub-host:4723 \
XENON_ENROLLMENT_TOKEN=<the Hub's XENON_NODE_TOKEN> \
XENON_NODE_NAME=mac-lab-01 \
  ./target/release/xenon-node
```

The Hub serves `/ws/nodes` only when it runs with `XENON_NODE_TOKEN` set.

On first contact the Node presents the enrollment token and receives its own credential, stored in
`~/.xenon/node-<name>.json` (mode 0600, or `XENON_NODE_STATE`). Later starts use that credential
and need no enrollment token. If the Hub rejects the stored credential and an enrollment token is
set, the Node enrolls again.

## What it does today

- Discovery: `adb track-devices`; a device is reported ready once adb can use it and its model
  and Android version have been read.
- Leases: a command is refused when its fencing token is older than the newest seen for that
  device, its deadline has passed, or (for a grant) the device is not attached. A repeated
  `command_id` is answered from memory, not run twice. The newest token per device is written to
  the state file before the command is acknowledged, so a restart cannot accept a superseded lease.
- A grant checks the device is reachable (`adb get-state`); if not, it fails with
  `device_unreachable`, which counts toward quarantine on the Hub.
- Reconnects to the Hub forever with jittered backoff.

Not yet: iOS devices, streaming, manual input, Appium sessions, device cleanup on lease end.

## Test

```bash
cargo test           # includes the shared protocol fixtures in proto/node-v1/fixtures
cargo clippy --all-targets
```

These are not part of `pnpm test` or the pre-push hook.
