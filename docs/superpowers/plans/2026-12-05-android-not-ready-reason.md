# Android not-ready reason: plan

**Spec:** `docs/superpowers/specs/2026-12-05-android-not-ready-reason-design.md` (codes and copy).
Executed in the session that wrote it; each task is test first, then commit.

1. **Protocol and Node.** `proto/node-v1/protocol.schema.json`, a fixture, `proto:gen`,
   `ReportedDevice.not_ready_reason: Option<String>` in `crates/xenon-proto`.
   `crates/xenon-node/src/adb.rs`: `not_ready_reason(state: &str) -> Option<&'static str>`; the
   retry in `discover`. Tests: the code table; a fake adb whose first `getprop` fails ends with a
   ready device without any new adb frame.
2. **Hub.** Prisma `Device.notReadyReason`, migration, `DeviceRegistry`, `v1-device.router.ts`,
   OpenAPI. Test (real Postgres): reported reason is listed, cleared when ready, absent when
   disconnected.
3. **Dashboard.** `web/src/notReady.ts` `notReadyMessage(connection, code): string | null`
   (tested), used by `Devices.tsx` and `DeviceDetail.tsx`. Docs: `device-lifecycle.md`, AGENTS.md.

Review focus: a reason left on a phone that became ready; a reason shown for a disconnected phone;
an older Node (no field); an unknown code; a phone unplugged while the retry is pending.
