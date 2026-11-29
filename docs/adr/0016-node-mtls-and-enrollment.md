# ADR-0016: Node mutual TLS with pinned certificates, and organisation enrollment tokens

- Status: Accepted (2026-11-22)
- Task: XEN-066 (NOD-003, SEC-002)
- Amends: ADR-0003 (identity: "mTLS is deferred"), ADR-0011 (Nodes join the default organisation)
- Superseded in part by XEN-070 (2026-11-29): the v1 Node path is always served, listener or not;
  `XENON_NODE_TOKEN` is only the optional shared enrollment into `org_default`.

## Context

A Node authenticated with one thing: a per-Node credential it got by presenting the Hub-wide
`XENON_NODE_TOKEN` once. That token was shared, reusable and never expired, and every Node it
enrolled joined `org_default`; moving one to another organisation was a database update. The
credential was a bearer secret on every channel (`node.hello`, then the `x-xenon-node-credential`
header on media and tunnel upgrades), so anyone who copied the state file could be that Node from
anywhere. The Hub had no TLS of its own; deployments put a TLS-terminating proxy in front, which
also means no client certificate ever reached the Hub.

Constraints: Nodes connect outbound only (constitution 4); one Node may belong to only one
organisation; the Hub has no key-management service, HSM or KMS; protocol changes must be additive
(`docs/spec/node-protocol.md`); existing Nodes must keep working through an upgrade.

## Decision

### Mutual TLS, with a pinned self-signed client certificate per Node

- The Hub serves the Node channels (`/ws/nodes`, `/ws/nodes/media/:id`,
  `/ws/nodes/tunnel/:id`, and since ADR-0025 `/ws/nodes/net/:id`) on a **listener of their own** when `XENON_NODE_TLS_PORT`,
  `XENON_NODE_TLS_CERT` and `XENON_NODE_TLS_KEY` are set (all three, or the Hub refuses to start;
  `XENON_NODE_TLS_HOST` picks the address). It asks every client for a certificate
  (`requestCert`), serves nothing else (other HTTP and upgrades get 404, including the browser's
  stream WebSocket), and turns the v1 Node path on without `XENON_NODE_TOKEN`. (Since XEN-070 the
  v1 path is always on, token or not.)
- With that listener on, the **main listener refuses the Node channels** (403). There is no
  plaintext Node path left.
- Each Node makes an **ECDSA P-256 key and a self-signed certificate** once, beside its state file
  (`<state>.key.pem`, mode 0600, and `<state>.cert.pem`; five years). The key never leaves the host.
  It presents the certificate on every channel it opens.
- The Hub **pins** the SHA-256 of the certificate's DER (`nodes.certificate_sha256`) at enrollment,
  read from the TLS connection itself, not from anything the Node says. Afterwards every channel of
  that Node, control, media and tunnel, must present exactly that certificate; the media and tunnel
  check compares against the pin of the Node named in `x-xenon-node-id`, never "any pinned
  certificate". The credential is still checked too.
- One gate (`admitNodeChannel`, `node-gateway/NodeTls.ts`) runs before every Node-channel upgrade:
  on the Node listener it refuses (401) a connection with no certificate, or one outside its
  validity period, before the WebSocket handshake; the TLS layer has already proved the client holds
  the private key. Chain validation is not used: there is no CA.
- A Node with a pin presents it **on any listener**: a pinned Node reaching a Hub whose Node listener
  was turned off is refused, so turning mutual TLS off is not a downgrade path. Re-enrolling with a
  token is the way to re-pin (or un-pin) a Node.
- **Trust on first use for Nodes enrolled before this change.** A Node with a credential and no pin
  that connects over mutual TLS has the certificate it presented pinned, and the Hub records
  `node.certificate_pin`. From then on it is held to that certificate. This keeps an upgrade from
  needing a new token per Node. Cost: an attacker who already holds such a Node's credential and
  connects first pins their own certificate; the real Node is then refused (and
  `node.certificate_mismatch` is recorded), which is visible. Operators who want no first-use window
  re-enroll their Nodes with organisation tokens after enabling the listener.
- No protocol message or field changes: the certificate travels in TLS, and the hash is read on the
  Hub. Older Nodes on `ws://` keep working until the Node listener is turned on.

### Single-use, per-organisation enrollment tokens

- `POST /xenon/api/v1/node-enrollment-tokens` (`nodes:enroll`, held by org admins and platform
  admins) issues `xne_<32 random bytes>` for the caller's organisation, valid one hour by default
  and at most seven days (`expiresInMinutes`). Only its SHA-256 is stored
  (`node_enrollment_tokens`); it is shown once. `GET` lists the organisation's tokens without
  secrets, with state `active`, `used`, `expired` or `revoked`; `DELETE /:tokenId` revokes an
  unused one (409 if already used or revoked; another organisation's is 404).
- A Node presents it as `enrollment_token` in `node.hello`, unchanged on the wire. The Hub spends it
  in **the same transaction** that writes the Node: a conditional update (unused, unrevoked,
  unexpired) must change exactly one row, so two Nodes racing with one token cannot both get in, and
  a refused or failed enrollment leaves the token unused.
- The Node joins **the token's organisation**. Enrolling a name that already exists in the same
  organisation replaces its credential and pin (the old holder is locked out, as before). A name
  that belongs to **another** organisation is refused and the token stays unused: Node names are
  global, because a device's key is `(udid, node name)`.
- **`XENON_NODE_TOKEN` stays as the legacy bootstrap path**: reusable, into `org_default` only, and
  it can no longer replace the credential of a Node that belongs to another organisation.
- A refused single-use token is final on the Node: it stops with a message to issue a new one,
  instead of retrying a token that can never work.

### Audit (ADR-0014)

New actions: `node_enrollment_token.create` and `.revoke` (by the issuing principal),
`node.enroll` (success with actor `node:<id>`, or failure as anonymous; detail `via`
`enrollment_token`/`legacy_token`, `tokenId`, the Node's name, whether a certificate was presented),
`node.certificate_pin` and `node.certificate_mismatch`. A refusal is recorded only when the token
names an organisation (an unknown token names none); a legacy-token attempt on another
organisation's name is recorded in that organisation. Tokens are named by id, never by value.

## Alternatives considered

- **A Hub certificate authority signing CSRs.** Standard, and allows chain validation, but the Hub
  would hold a CA key with nowhere safe to keep it, and Node.js has no X.509 issuing API (another
  dependency). Revocation would still need a database check, since CRLs/OCSP are more machinery.
  Pinning puts identity and revocation in the same Postgres row that already holds the credential.
  A CA can be added later behind the same gate if certificates must come from an enterprise PKI.
- **Client certificates verified by the TLS proxy, forwarded in a header.** Works with any proxy,
  but makes a header the identity, and trusting it is one misconfiguration from forgeable. The Node
  listener needs TCP passthrough at a proxy instead (see below).
- **Requiring mutual TLS unconditionally.** Would break every single-machine and Docker Compose
  install on upgrade. It is on by configuration; the Hub warns at start when Node channels run
  without it.
- **Sending a certificate fingerprint in `node.hello`.** A claimed fingerprint proves nothing; the
  Hub reads it from the handshake instead, which also keeps the protocol unchanged.

## Consequences

- Acceptance (XEN-066): with the Node listener on, a Node without a valid client certificate is
  refused on all three channels, and so is one presenting another Node's certificate; a used,
  expired or revoked token is refused; tokens are issued per organisation by its admins only.
  Covered by `test/integration/node-mtls.pg.spec.ts` (including the real Rust Node enrolling over
  mutual TLS and reconnecting after a restart) and rows in the isolation matrix.
- Deployment: the Node listener must be reached directly or through a TCP (layer-4) passthrough; a
  TLS-terminating proxy strips client certificates. Its server certificate can come from any CA;
  Nodes trust the system roots plus `XENON_HUB_CA_FILE`.
- The Rust Node gains rustls (ring provider only, no aws-lc-rs) and rcgen. `wss://` now works at
  all (it did not before: tokio-tungstenite had no TLS feature).
- Not done: certificate rotation without re-enrollment; a route to revoke a Node or its pin (today:
  re-enroll the name, or a database update); keeping the Node key in the OS keychain. An unused
  token is not swept; it simply expires. Tokens are issued, listed and revoked on the dashboard's
  Nodes page (added 2026-11-27).
