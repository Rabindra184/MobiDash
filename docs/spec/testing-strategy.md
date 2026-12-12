# Testing strategy

Xenon is test infrastructure; its own bar is higher than the products it tests. A change is tested
at the level it can fail (constitution §19).

## Layers

| Layer                     | What                                                                            | Where                                                                                                       | Runs in the pre-push hook                        |
| ------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Unit (TS)                 | state machine, protocol validation, routers with stubs, helpers                 | `packages/*/test/**/*.spec.ts` (mocha)                                                                      | yes                                              |
| Unit (Rust)               | fencing rules, frame parsing, control encoding, gesture building, config        | `crates/*/src/**` `#[cfg(test)]`, `crates/xenon-proto/tests`                                                | **no** — run `cargo test`                        |
| Contract                  | the same protocol fixtures through TS and Rust                                  | `proto/node-v1/fixtures/*.json`; `protocol-v1.spec.ts`; `fixtures.rs`                                       | TS yes, Rust no                                  |
| Real-Postgres integration | leases, queue, gateway, reservations, maintenance, streams, automation, history | `packages/hub/test/integration/*.pg.spec.ts` with `FakeNode`                                                | only when `XENON_TEST_DATABASE_URL` is set       |
| Real device               | scrcpy, iOS capture and input, Appium sessions, unplug and replug               | manual today; documented in ADRs                                                                            | no                                               |
| Load / soak               | many devices, long sessions                                                     | Planned                                                                                                     | —                                                |
| Security                  | tenant isolation, auth on every surface                                         | `isolation-matrix.pg.spec.ts`, `test/auth/route-inventory.spec.ts`, `rbac.pg.spec.ts`, `sign-in.pg.spec.ts` | route inventory yes; the rest only with Postgres |

## Running

```bash
pnpm test                       # unit + contract (TS); Postgres suites are skipped
cargo test && cargo clippy --all-targets

docker run -d --rm --name xenon-test-pg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16-alpine
XENON_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:54329/postgres pnpm --filter @xenon-device-management/hub test
```

Each Postgres suite migrates a throwaway schema (`test/support/testDb.ts`) and drops it.

## FakeNode

`packages/hub/test/support/FakeNode.ts` speaks protocol v1 and applies the Node rules (fencing,
dedupe, deadlines). It can accept, reject, fail, stay silent, ack without a result, crash; stream
fake H.264 frames over a media channel; and host a fake Appium behind a tunnel. Every Hub behaviour
is first tested against it, then on a real Node.

## What each area must prove

| Area                     | Must prove                                                                                                                                                                      | Suite                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Leases                   | one owner per device under 50 concurrent requests; LRU; filters; expired owner cannot act                                                                                       | `lease-service.pg.spec.ts`    |
| Gateway                  | enrollment, credential checks, takeover, malformed messages, liveness, reconnect keeps leases                                                                                   | `node-gateway.pg.spec.ts`     |
| Queue                    | order, priority, non-blocking, restart survival, deadlines, cancel, waitMs, retries, two Hubs, abandoned claims, expiry                                                         | `session-queue.pg.spec.ts`    |
| Reservations             | holding, owner use, release, expiry, concurrent reserves, reconnect, REST contract                                                                                              | `reservations.pg.spec.ts`     |
| Maintenance / quarantine | refused while leased, survives outages, auto-quarantine counts only device faults                                                                                               | `device-admin.pg.spec.ts`     |
| Streams                  | auth, late viewers, read-only, lease-gated input, idle close, failure paths, channel auth                                                                                       | `stream-relay.pg.spec.ts`     |
| Automation               | full session, auth, no device, Appium failures, dropped tunnel, idle lease                                                                                                      | `automation.pg.spec.ts`       |
| History                  | rows on allocate and end, failed runs, expiry                                                                                                                                   | `session-history.pg.spec.ts`  |
| Real server wiring       | enroll → lease over REST → free                                                                                                                                                 | `hub-v1-wiring.pg.spec.ts`    |
| Isolation                | org B on org A's resource → 404 like an unknown id on every v1 route, `/wd/hub`, streams, webhooks (live events: `live-events.pg.spec.ts`); guard fails on an unlisted v1 route | `isolation-matrix.pg.spec.ts` |
| Upgrade                  | a populated pre-identity database, migrated and served with only `XENON_API_KEY`                                                                                                | `identity-upgrade.pg.spec.ts` |

## Real-device checklist (before claiming a device feature works)

Record results in the PR or ADR, including what was not tested.

- [ ] Android: stream, touch, keys, text in the dashboard; `--measure` numbers within targets
- [ ] iOS: stream, tap, swipe, Home, app switcher; camera permission prompt handled
- [ ] Appium session through `/wd/hub`: create, source, screenshot, quit frees the device
- [ ] Node crash (kill -9) and restart: devices return to their owners
- [ ] Hub restart: Node reconnects, queued requests served
- [ ] SIGTERM on the Node: no leftover scrcpy, capture helper, xcodebuild, iproxy, Appium, port forwards
- [ ] USB unplug during stream, during a session, during install (Planned: not yet run)
- [ ] On-phone shaping (ADR-0049, checks C0–C16): the guard refuses an ordinary app; no leak
      right after `shaped`; rate and latency per profile over HTTPS and UDP; DNS shaped; another
      VPN refused and not revoked; tunnels and capture answer `proxied`; mid-session changes;
      cleanup after a Node kill; the phone's snapshot (`spikes/android-vpn-shaping/scripts/snap.sh`)
      identical before and after

## Fault injection (blueprint §13) — status

| #   | Scenario                                          | Status                                                                      |
| --- | ------------------------------------------------- | --------------------------------------------------------------------------- |
| 1   | Hub restarts while a Node is connected            | tested (real hardware)                                                      |
| 2   | Node loses connectivity during a test             | tested (FakeNode; real kill -9)                                             |
| 3   | Device unplugged during automation                | Planned                                                                     |
| 4   | Two users request one device                      | tested                                                                      |
| 5   | Manual control requested while automation runs    | tested by exclusivity (second lease refused); explicit pause/resume Planned |
| 6   | Stale Node controls a device after expiry         | tested (fencing)                                                            |
| 7   | Postgres temporarily unavailable                  | Planned                                                                     |
| 8   | Video upload fails                                | Node keeps the file and retries (ADR-0018); real-failure run Planned        |
| 9   | Media connection drops while automation continues | tested (stream ends, lease unaffected)                                      |
| 10  | Node upgraded while devices are active            | Planned                                                                     |

## Rules

- Flaky is failing: fix the race or the test, never retry it away. Three consecutive green runs of a
  Postgres suite after changing it.
- Tests use the database clock assumptions the code uses; allow for clock skew when comparing Hub
  and DB times.
- Do not mock what the test is about (no stubbed Prisma in ownership tests).
- CI (`.github/workflows/ci.yml`) runs on every pull request and push to `main`: lint, build, unit
  tests; schema drift; the hub suite against PostgreSQL 16; Rust format, clippy (`-D warnings`) and
  tests on Linux; the Node and the iOS capture helper on macOS. The nightly integration workflow
  also runs the Postgres suites.
