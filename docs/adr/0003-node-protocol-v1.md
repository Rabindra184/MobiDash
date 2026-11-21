# ADR-0003: Node protocol v1 — plain WebSocket, JSON envelope

Status: accepted, 2026-11-21

## Context

Hub and Node currently talk over Socket.io with string event names and one shared token. Only
`INSTALL_APP` has an id and a timeout; nothing else is acknowledged, versioned or
de-duplicated. The Node will be Rust, where Socket.io client support is weak.

## Decision

- Transport: plain WebSocket at `/ws/nodes`, Node connects outbound. Socket.io remains for the
  browser `/dashboard` namespace only.
- Messages: JSON envelope with `protocol_version`, `seq`, `command_id`, `fencing_token`,
  `deadline`, `type`, `payload`. Every command is acknowledged; results reference `command_id`.
- Source of truth: JSON Schema in `proto/node-v1/`, generating TypeScript types and Rust serde
  types. Shared JSON fixtures are run through both in contract tests.
- Identity: a one-time enrollment token is exchanged for a per-node credential, stored hashed.
  mTLS is deferred to phase 5.
- The Node de-duplicates by `command_id` and rejects any command whose fencing token is older
  than the one it holds for that device.

## Consequences

- The existing TypeScript Node is not ported; it stays on the old Socket.io path until the Rust
  Node replaces it.
- The Hub is developed against a scriptable fake Node, which later becomes the load simulator.
- Non-idempotent commands (start session) are reconciled by `command_id` after reconnect, never
  blindly retried.
