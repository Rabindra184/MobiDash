# S5: what can a Mac clear and reset on an iPhone?

Question: after a lease, which app data and which settings can the Node remove or put back on an
iPhone that is not jailbroken, without `devicectl` (ADR-0006)? Results are in
`docs/adr/0013-device-cleanup-after-every-lease.md` ("iOS app data", "iOS settings"); the product
code is `crates/xenon-node/src/ios_device.rs` and `cleanup.rs`, written fresh.

- `probe-app/`: an app that, each time it becomes active, records what it can still see of an
  earlier run (files in `Documents`, `Library/Application Support`, `Library/Caches` and `tmp`, a
  `UserDefaults` value, a keychain item, a value in memory) into `Documents/reports/<time>.json`,
  then writes all of them again. Build it under an App ID the team already has (a free team gets
  ten a week), and not one starting `dev.xenon.`: cleanup never touches those.
- `tool/`: `cargo run -- <udid> <command>` over usbmuxd with the `idevice` crate.
  `ls|wipe <bundle id>` and `cat <bundle id> <path>` work on an app's data container through
  `house_arrest`; `get|set <domain|-> <key> [value]` read and write lockdown values.

How it was used (iPhone 17 Pro Max, iOS 27.2.1, 2026-11-25): launch and stop the probe through the
Xenon input runner (`POST /wda/apps/launchUnattached`, `/wda/apps/terminate` with
`{"bundleId": …}`), `wipe` in between, and read the newest report after the next launch. The
sequences and what each showed are in the ADR. The scripts that drove them were throwaway and are
not kept.

`wipe` here makes one pass. The ADR explains why the Node repeats it until the container stays
empty.
