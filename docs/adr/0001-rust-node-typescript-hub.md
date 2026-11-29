# ADR-0001: Rust Node, TypeScript Hub

Status: accepted, 2026-11-21

Superseded in part by XEN-070 (2026-11-29): `packages/node` was removed outright rather than shrunk
to the Appium plugin; the Rust Node is the only Node (`CHANGELOG.md`, 0.2.0).

## Context

The device-farm blueprint calls for Rust in both Hub and Node. The project has one builder who
is new to Rust, a TypeScript Hub that exists but is largely unwired, and a mature TypeScript
legacy plugin with leases, accounts and an MCP server.

## Decision

The Node agent is written in Rust. The Hub stays TypeScript (Express, Prisma, Postgres).

## Consequences

- Rust effort goes to per-device supervision, subprocess control and media, where Node.js is
  weakest.
- The Hub↔Node protocol must be defined outside either language (see ADR-0003).
- `packages/node` shrinks to the Appium plugin once the Rust Node covers discovery and media.
- A Rust Hub is not planned. Revisit only if the TypeScript Hub becomes a measured bottleneck.
