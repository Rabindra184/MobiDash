# AGENTS.md

Instructions for anyone — human or AI agent — changing this repository. `CLAUDE.md` holds the
detailed working notes (commands, gotchas, the legacy path); this file is the short contract.

## What this repository is

Xenon is a mobile device farm: a **Hub** (control plane, TypeScript) decides which device a user or
test gets; **Nodes** (Rust agents on the machines the phones are plugged into) talk to the devices.
Specifications live in `docs/spec/` (`feature-catalogue.md` is the master list of what Xenon must
do, with status); decisions in `docs/adr/`. Read `docs/spec/constitution.md`
before your first change.

| Path                      | What it is                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `packages/core`           | Shared TypeScript: Prisma schema and migrations, device state machine, protocol v1 types                 |
| `packages/hub`            | Hub: REST, WebSocket gateways, leases, queue, stream relay, WebDriver endpoint, dashboard (`web/`)       |
| `packages/node`           | Legacy TypeScript Node agent and the `xenon-orchestrator` Appium plugin                                  |
| `crates/xenon-node`       | Rust Node agent (the device agent going forward)                                                         |
| `crates/xenon-proto`      | Rust protocol v1 types                                                                                   |
| `proto/node-v1`           | Protocol v1 JSON Schema and shared fixtures — the source of truth for Hub↔Node                           |
| `native/ios-capture`      | macOS helper app that captures iPhone screens (CoreMediaIO)                                              |
| `native/ios-input-runner` | Build script for the iOS input runner (XCTest)                                                           |
| `native/ios-agent`        | Xenon iOS automation agent (Swift XCTest, XcodeGen); `build.sh` prints its xctestrun                     |
| `native/android-agent`    | Xenon Android automation agent (Kotlin instrumentation); `gradle assembleDebug assembleDebugAndroidTest` |
| `examples/xenon-tests`    | Xenon tests for the native runtime: `xenon-node run-test <file> --udid <udid>`                           |
| `spikes/`                 | Throwaway experiments; never imported by product code                                                    |

## Before you change anything

1. Find the spec for the area (`docs/spec/`) and the ADRs it cites. If your change contradicts a
   spec or ADR, update that document in the same change or stop and ask.
2. Device ownership, fencing, the device state machine and the Hub↔Node protocol are load-bearing.
   Changes there need tests that exercise a real Postgres (`*.pg.spec.ts`).

## How to work

- **Protocol changes:** edit `proto/node-v1/protocol.schema.json`, run
  `pnpm --filter @xenon/core proto:gen`, update the Rust types in `crates/xenon-proto`, add a
  fixture to `proto/node-v1/fixtures/`. Never edit `v1.generated.ts` by hand. New message types and
  fields must be optional or versioned (`docs/spec/node-protocol.md`).
- **Schema changes:** edit `packages/core/prisma/schema.prisma`, add a migration under
  `packages/core/prisma/migrations/`, and check drift is empty (command in `CLAUDE.md`).
- **Device lifecycle changes:** go through `DeviceStateMachine` (`packages/core/src/device/`). Never
  write `lifecycle_state` without a transition from it.
- **Ownership:** only `LeaseService` creates, renews or ends leases. Nothing else decides who owns a
  device.
- Keep the legacy path (Socket.io `/nodes`, `DeviceAllocator`, `packages/node` agent) working until
  `docs/spec/tasks.md` retires it; do not extend it.

## Checks before you say a change is done

```bash
pnpm lint
pnpm test                                   # what the pre-push hook runs
cargo test && cargo clippy --all-targets    # Rust: the hook runs cargo test when cargo is installed
```

Postgres suites are skipped unless you set `XENON_TEST_DATABASE_URL`; run them for any change to
leases, queueing, the gateway, streams or automation (header of
`packages/hub/test/integration/lease-service.pg.spec.ts`). Anything touching device I/O (scrcpy,
capture, input runner, Appium) also needs a run on a real device; say so if you could not do one.

## Conventions

- TypeScript: Prettier (100 cols, single quotes, trailing commas), ESLint 9 flat config. Rust:
  `cargo fmt`, clippy clean.
- Comments say why, not what. Tests describe behaviour in their names.
- Secrets never go in logs, URLs you construct, commits or test fixtures. Node credentials are stored
  hashed on the Hub and mode 0600 on the Node.
- Commit messages: `type(scope): summary`, body explaining the change and anything not verified.
