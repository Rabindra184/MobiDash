# Security

Xenon gives people control of real devices holding application data inside enterprise networks.
This document states what protects that today, what does not yet, and the target model.

## Current controls (Built)

| Area               | Control                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API access         | one `PrincipalResolver` (`packages/hub/src/auth/`) on every REST route (mounted once on `/xenon/api`, before any lazily imported router), `/wd/hub`, stream viewers and the `/dashboard` Socket.io namespace; constant-time comparison on every key and token check; production refuses to start without `XENON_API_KEY`. Exception: the legacy Socket.io `/nodes` namespace (gap 10) |
| Node identity      | one-time enrollment token → per-Node random 256-bit credential; Hub stores SHA-256 only; Node stores it in a 0600 file                                                                                                                                                                                                                                                                |
| Node takeover      | re-enrolling a name replaces its credential; the old credential stops working                                                                                                                                                                                                                                                                                                         |
| Channel scoping    | media and tunnel channels are accepted only for ids the Hub issued, from the Node it issued them to                                                                                                                                                                                                                                                                                   |
| Ownership          | Postgres leases with fencing tokens; Nodes re-check tokens for lease commands, input and automation                                                                                                                                                                                                                                                                                   |
| Input              | forwarded only for the session holding the device's lease                                                                                                                                                                                                                                                                                                                             |
| Automation surface | the tunnel forwards only `/session…` and `/status` to Appium; no shell, no plugin admin                                                                                                                                                                                                                                                                                               |
| Local helpers      | capture helper connects to the Node with a per-launch token; input runner and Appium bind to localhost                                                                                                                                                                                                                                                                                |
| Process hygiene    | children killed on drop; port forwards removed on stop and SIGTERM                                                                                                                                                                                                                                                                                                                    |
| Secrets in logs    | the logger redacts secrets; credentials are never logged                                                                                                                                                                                                                                                                                                                              |

## Known gaps (to fix before multi-user or hosted use)

1. **Single shared API key.** Anyone with it can do anything, including claiming any
   `xenon:reservedBy` owner. → users, RBAC, scoped keys.
2. **API key in query strings** for viewer WebSockets and media elements. → short-lived signed
   stream tokens.
3. **No TLS termination built in.** Deploy behind a TLS proxy; Nodes should use `wss://`/`https://`.
4. **No audit log.**
5. **No tenant isolation.** `organization_id` columns exist but are not enforced.
6. **Enrollment token is shared and long-lived.** → per-Node, single-use, expiring enrollment tokens.
7. **No mTLS** between Node and Hub (planned per ADR-0003).
8. **Ad-hoc signed iOS helpers** and a personal-team input runner. → properly signed builds.
9. ~~REST API-key check is not constant-time~~ — fixed: REST, `/wd/hub`, stream viewers and `/dashboard` use `PrincipalResolver`; the `/nodes` token check uses `safeEqual`.
10. **Legacy Socket.io `/nodes` namespace is open when `XENON_NODE_TOKEN` is unset** (single-machine
    mode): any client can register as a Node there. With the token set it is checked in constant
    time. → retired with the legacy path (XEN-070).

## Target model (Planned)

The feature catalogue makes organisations, users, RBAC, API keys with expiry and revocation
(IAM-001–003, 010, 011), TLS, mTLS, encrypted artifacts, tenant isolation, artifact access control
and secure device reset (SEC-001–005, 008, 009) **P0**: required for a credible first release, not
later hardening.

### Identity

- OIDC sign-in for people (SSO); local accounts only for small self-hosted installs.
- API keys and service accounts per organisation, scoped (e.g. `sessions:create`, `devices:read`),
  stored hashed, shown once, revocable, with last-used time.
- Short-lived tokens for browser sessions and stream viewers.

### Roles

| Role           | Can                                                                    |
| -------------- | ---------------------------------------------------------------------- |
| Platform admin | Nodes, enrollment, global settings, all organisations                  |
| Org admin      | users, teams, projects, policies, API keys within the organisation     |
| Engineer       | reserve, view, control, run automation on devices their policies allow |
| Viewer         | view devices, streams (read-only), results                             |

Authorisation is enforced in the Hub at the API, in `LeaseService` (who may lease which device), in
`StreamRelay` (who may view and control), and in `AutomationService` — never only in the dashboard.

### Multi-tenancy

- Every resource row carries `organization_id`; every query filters by it.
- Devices and Nodes belong to one organisation (or a shared pool explicitly granted to several).
- Artifacts are fetched only through short-lived signed URLs scoped to the requester's organisation.
- Tests: a user of organisation A cannot list, view, stream, control, lease, or read the evidence of
  organisation B — at every surface.

### Node security

- Outbound-only connections (already true).
- mTLS client certificates per Node, rotation and revocation.
- Strict command allow-list (already true for the protocol); no remote shell.
- Secrets in the OS keychain where available.

### Audit

`audit_events`: actor, organisation, action, resource, result, time, source IP. Covers sign-in, key
changes, leases (manual control especially), reservations, maintenance/quarantine, Node enrollment.
Retained per policy; exportable.

## Threat model

| Threat                                             | Mitigation                                              | Status                       |
| -------------------------------------------------- | ------------------------------------------------------- | ---------------------------- |
| Unauthorized device control                        | API key; lease-gated input; Node re-checks token        | Partial (RBAC Planned)       |
| Stolen Node credential                             | re-enroll the name to revoke; mTLS                      | Partial                      |
| Rogue process on the Node host feeding fake frames | per-launch token on the capture socket                  | Built                        |
| Replay of old commands                             | `seq`, `command_id` dedupe, fencing tokens, deadlines   | Built                        |
| Stale Hub process driving a device                 | fencing tokens checked on the Node                      | Built                        |
| Cross-tenant data access                           | organisation scoping                                    | Planned                      |
| Stream exposure                                    | authenticated viewers; signed short-lived stream tokens | Partial                      |
| Malicious test reaching Node internals             | tunnel path allow-list; Appium on localhost             | Partial (sandboxing Planned) |
| Data leakage via recordings                        | retention, redaction, scoped signed URLs                | Planned                      |

## Reporting

Security issues: contact the maintainers privately; do not open a public issue.
