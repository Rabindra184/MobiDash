# ADR-0004: Postgres leases with fencing tokens

Status: accepted, 2026-11-21

## Context

`DeviceAllocator` holds claims in an in-memory set under a process-wide lock. Claims are lost on
Hub restart and are only cleared by an event the Node never sends. Reservations are free-text
columns on `Device`.

## Decision

- A `DeviceLease` row is the only statement of who owns a device. One active lease per device,
  enforced by a partial unique index.
- Allocation runs in one transaction using `SELECT … FOR UPDATE SKIP LOCKED`.
- Each lease carries a `fencingToken` drawn from a Postgres sequence. Every Node command for a
  device carries the token; release and renewal require the matching token.
- Leases expire. Holders renew by heartbeat; a sweep expires the rest and re-evaluates the queue.
- Manual control uses a separate control lease, arbitrated against the automation lease.
- No Redis. If caching is added later it never decides ownership.

## Consequences

- Allocation survives Hub restarts and is correct with more than one Hub process.
- Device availability is derived from lease state plus the device state machine, not from
  `busy` / `offline` / `userBlocked` flags, which are removed.
- A missing heartbeat alone never frees a device: lease expiry and reconciliation do.
