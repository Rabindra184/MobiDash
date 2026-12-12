# Security policy

## Supported versions

Security fixes go into the newest release. Xenon Lab is before 1.0, so upgrade to the latest
release before reporting a problem; the [changelog](CHANGELOG.md) lists breaking changes first and
names the database migrations a release brings.

## Reporting a vulnerability

**Please don't open a public issue for a security problem.** Report it privately through GitHub:
[**Report a vulnerability**](https://github.com/Rabindra184/xenon-lab/security/advisories/new).

Include what you can of:

- the version of the Hub and the Node, and how the Hub is deployed (behind which proxy, with or
  without the Node mutual-TLS listener);
- what an attacker can do, and what they need first (a member's account and role, an API key and
  its scopes, an enrolled Node, a network position);
- steps or a request that shows it.

We'll acknowledge your report, keep you posted on the fix, and once it is released publish an
advisory crediting you, unless you'd rather not be named.

## Running Xenon Lab safely

A lab drives real phones and holds test apps, recordings and logs, so treat it like any internal
service. [docs/spec/security.md](docs/spec/security.md) lists the known gaps.

- Set `NODE_ENV=production` (the Hub image does). Without it, and without `XENON_API_KEY`, the Hub
  is open to anonymous callers until the first admin key or user exists.
- Once real accounts exist, unset the bootstrap `XENON_API_KEY` and the shared `XENON_NODE_TOKEN`;
  enroll Nodes with an organisation's single-use token from the Nodes page instead.
- Serve the dashboard and API through a TLS proxy, with `XENON_PUBLIC_URL` set to its `https://`
  address and `XENON_TRUST_PROXY` on, so cookies are `Secure` and plain HTTP is refused.
- Give Nodes the mutual-TLS listener (`XENON_NODE_TLS_PORT`, `_CERT`, `_KEY`), reached directly or
  through a TCP passthrough, never a proxy that ends TLS.
- Set `XENON_STREAM_TOKEN_SECRET` and `XENON_SECRETS_KEY` (32 characters or more each) and keep
  them, with `docker/.env`, out of version control.
- Keep the artifact bucket private: it holds recordings, device logs and network captures.
- Give API keys only the role and scopes they need, and an expiry. Turn on two-step sign-in or SSO
  for people, and an IP allowlist where your network allows it.
- Don't connect personal phones to a shared lab: ending a lease clears third-party app data, but
  a phone's accounts and other content stay reachable to whoever holds it.
