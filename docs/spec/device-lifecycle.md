# Device lifecycle

A device's lifecycle state lives in `Device.lifecycle_state` and changes only through
`DeviceStateMachine` (`packages/core/src/device/DeviceStateMachine.ts`). Ownership is separate: it
lives in `device_leases` (`docs/spec/data-model.md`). The state says what the device is doing; the
lease says who it belongs to.

## States

| State          | Meaning                                                                   | Leasable           |
| -------------- | ------------------------------------------------------------------------- | ------------------ |
| `DISCOVERED`   | seen for the first time                                                   | no                 |
| `REGISTERED`   | known to the Hub, not usable yet (unauthorized, untrusted, not described) | no                 |
| `AVAILABLE`    | attached, ready, nobody owns it                                           | **yes**            |
| `RESERVED`     | set aside for a reservation owner                                         | only by that owner |
| `LEASED`       | a session owns it                                                         | no                 |
| `EXECUTING`    | a session is actively running work (reserved for richer session tracking) | no                 |
| `CLEANUP`      | the Node is wiping what a session left (ADR-0013)                         | no                 |
| `DISCONNECTED` | not reachable: unplugged, Node down, or visible but unusable              | no                 |
| `RECOVERING`   | back after an outage or admin action, waiting to be confirmed ready       | no                 |
| `MAINTENANCE`  | taken out of service by an operator ("blocked")                           | no                 |
| `QUARANTINED`  | considered faulty                                                         | no                 |

## Events and transitions

| Event               | From → To                                                      |
| ------------------- | -------------------------------------------------------------- |
| `REGISTER`          | DISCOVERED → REGISTERED                                        |
| `READY`             | REGISTERED, RECOVERING → AVAILABLE                             |
| `RESERVE`           | AVAILABLE → RESERVED                                           |
| `LEASE`             | AVAILABLE, RESERVED → LEASED                                   |
| `START_EXECUTION`   | LEASED → EXECUTING                                             |
| `RELEASE`           | RESERVED → AVAILABLE; LEASED, EXECUTING → CLEANUP              |
| `CLEANUP_SUCCEEDED` | CLEANUP → AVAILABLE                                            |
| `CLEANUP_FAILED`    | CLEANUP → QUARANTINED                                          |
| `CLEANUP_REQUIRED`  | RECOVERING → CLEANUP (instead of `READY` while a wipe is owed) |
| `DISCONNECT`        | any attached state (DISCOVERED … RECOVERING) → DISCONNECTED    |
| `RECONNECT`         | DISCONNECTED → RECOVERING                                      |
| `RECOVERY_FAILED`   | RECOVERING → QUARANTINED                                       |
| `QUARANTINE`        | REGISTERED, AVAILABLE, CLEANUP, RECOVERING → QUARANTINED       |
| `UNQUARANTINE`      | QUARANTINED → RECOVERING                                       |
| `ENTER_MAINTENANCE` | REGISTERED, AVAILABLE, DISCONNECTED, QUARANTINED → MAINTENANCE |
| `EXIT_MAINTENANCE`  | MAINTENANCE → RECOVERING                                       |

Any other combination is refused (`InvalidDeviceTransitionError`); the HTTP surface turns that into
`409`. Every state has at least one way out (tested).

## Who drives which event

| Trigger                                              | Component                               | Events                                                                                                                                                 |
| ---------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Inventory snapshot: device present and ready         | `DeviceRegistry`                        | `RECONNECT`, `REGISTER`, `READY` (or `CLEANUP_REQUIRED` while a wipe is owed); then `LEASE` or `RESERVE` if a live lease of that kind still exists     |
| Present but not ready                                | `DeviceRegistry`                        | AVAILABLE → `DISCONNECT`                                                                                                                               |
| Missing from a snapshot; Node disconnected or silent | `DeviceRegistry` / `NodeGateway`        | `DISCONNECT`                                                                                                                                           |
| Grant                                                | `LeaseService.acquire`                  | `LEASE`                                                                                                                                                |
| Reservation                                          | `LeaseService.reserve`                  | `RESERVE`                                                                                                                                              |
| Ownership lease ends                                 | `LeaseService`                          | `RELEASE`; and at once `CLEANUP_SUCCEEDED` (then `RESERVE` if still reserved) only for a Node without `device.cleanup` or a grant the client never got |
| Node answers `device.cleanup`                        | `DeviceCleanupService`                  | `CLEANUP_SUCCEEDED` (then `RESERVE` if still reserved), or `CLEANUP_FAILED`                                                                            |
| Reservation ends                                     | `LeaseService`                          | RESERVED → `RELEASE`; no change if the owner's session is running                                                                                      |
| Operator                                             | `DeviceAdminService`                    | `ENTER/EXIT_MAINTENANCE`, `QUARANTINE`, `UNQUARANTINE`; then `READY` or `CLEANUP_REQUIRED`                                                             |
| 3 consecutive grants failing on the device           | `DeviceAdminService.recordGrantFailure` | `QUARANTINE`                                                                                                                                           |

Leaving maintenance or quarantine goes to `RECOVERING`, and on to `AVAILABLE` only if the Node's last
report says the device is ready (`reported_ready`) and no cleanup is owed (otherwise to `CLEANUP`).

## Rules

1. **Writes are compare-and-set.** Registry updates use `WHERE lifecycle_state = <expected>`; lease
   changes lock the device row (`FOR UPDATE`) in the same transaction as the lease.
2. **A missing heartbeat alone never frees a device.** A Node outage makes devices `DISCONNECTED`;
   leases are left to expire on their own clock. When the Node comes back, a device whose lease is
   still live returns to `LEASED` for the same owner.
3. **Unplug during a session** → `DISCONNECTED`; releasing the lease meanwhile does not make it
   `AVAILABLE` — only a fresh "ready" report does.
4. **Administrative states stick.** `MAINTENANCE` and `QUARANTINED` survive inventory snapshots and
   Node outages.
5. **Only device faults count toward quarantine.** A grant error the Node reports after trying the
   device (`failed`) counts; an offline, silent, timed-out or refusing Node does not. A successful
   grant resets the count.
6. **Every ended ownership lease is followed by a cleanup** (ADR-0013) when the device's Node lists
   `device.cleanup` in `supported_commands`. `LeaseService` stamps `cleanup_id` and leaves the device
   in `CLEANUP`; `DeviceCleanupService` sends `device.cleanup` and records the answer: `ok` →
   `AVAILABLE` (or `RESERVED`), a reported failure or a timeout → `QUARANTINED`, three refusals or
   unacknowledged sends in a row → `QUARANTINED`. `cleanup_id` stays set until a cleanup succeeds,
   whatever happens to the device meanwhile, and a recovering device with it set goes to `CLEANUP`,
   never straight to `AVAILABLE`; `acquire`/`reserve` skip such devices too. A Node without the
   command, and a grant the client never received, return the device at once (logged).

## Failure scenarios and expected outcomes

| Scenario                                       | Outcome                                                          | Test                                             |
| ---------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------ |
| Hub restarts with queued requests              | requests survive in `session_requests` and are served            | `session-queue.pg.spec.ts`                       |
| Hub dies mid-allocation                        | claim older than 60 s is requeued; its lease is released         | `session-queue.pg.spec.ts`                       |
| Node crashes                                   | devices `DISCONNECTED`, Node `OFFLINE`, leases kept until expiry | `node-gateway.pg.spec.ts`, real hardware         |
| Node returns                                   | leased devices back to `LEASED`, others `AVAILABLE`              | `node-gateway.pg.spec.ts`, real hardware         |
| Device unplugged                               | `DISCONNECTED`; back via `RECOVERING`                            | `node-gateway.pg.spec.ts`; real replug Planned   |
| Two clients want one device                    | exactly one lease (row lock + partial unique index)              | `lease-service.pg.spec.ts`                       |
| Stale owner acts after expiry                  | renew/release/fencing check refuse it                            | `lease-service.pg.spec.ts`                       |
| Node refuses or ignores a grant                | lease released; request retried up to 3 times                    | `session-queue.pg.spec.ts`                       |
| Reservation expires during the owner's session | session continues; device returns to pool afterwards             | `reservations.pg.spec.ts`                        |
| Automation client vanishes                     | lease expires; Appium stopped; history `failed`                  | `automation.pg.spec.ts`                          |
| Session ends / lease expires                   | `CLEANUP`, Node wipes the device, then `AVAILABLE`               | `device-cleanup.pg.spec.ts`; real device Planned |
| Cleanup fails or times out                     | `QUARANTINED` with the reason; cleaned again on unquarantine     | `device-cleanup.pg.spec.ts`                      |
| Unplug or Node crash during cleanup            | `DISCONNECTED`; back through `CLEANUP`, never straight to pool   | `device-cleanup.pg.spec.ts`                      |
| Hub dies mid-cleanup                           | claim runs out; another pass re-sends the same command id        | `device-cleanup.pg.spec.ts`                      |

## Connection state (XEN-101)

A device has two independent states. `lifecycle_state` (above) is operational: what it is doing and
who it is set aside for. `connection_state` says whether its Node can reach and use it, driven only
by inventory reports and Node presence (`DeviceRegistry`):

| Connection     | Meaning                                                         |
| -------------- | --------------------------------------------------------------- |
| `CONNECTED`    | reported by its Node, attached and ready                        |
| `NOT_READY`    | reported but unusable (unauthorized, untrusted, locked)         |
| `DISCONNECTED` | missing from its Node's inventory, or the Node is gone / silent |

`DISCONNECTED`, `RECOVERING`, `DISCONNECT`, `RECONNECT` and `RECOVERY_FAILED` left the operational
machine: an unplugged leased device stays `LEASED`; leaving maintenance or quarantine goes straight
to `AVAILABLE` (or `CLEANUP` via `CLEANUP_REQUIRED` when a wipe is owed). Leasable means
`connection = CONNECTED` and operation `AVAILABLE` (or `RESERVED` for its owner); `acquire`,
`reserve` and the cleanup claim all require `CONNECTED`. A device coming back `CONNECTED` while in
`CLEANUP` gets a fresh cleanup round; a cleanup failure reported while it is unreachable keeps the
round open instead of quarantining. `UNSTABLE` (flapping, failing health checks) is planned with
XEN-105. The tables above that mention `DISCONNECTED`/`RECOVERING` predate this split and still need
rewriting (follow-up).

Every change of either state is recorded in `device_events` by the `device_state_history` trigger
(DEV-010); writers name the cause, actor and reference with `deviceCauseTx`
(`packages/hub/src/device/deviceHistory.ts`). Migration `20261122310000_device_connection_state`
backfills: active ownership lease → `LEASED`, else `cleanup_id` → `CLEANUP`, else active
reservation → `RESERVED`, else `AVAILABLE`.
