# Contributing to Xenon Lab

Thanks for helping. Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md), and
security problems are reported privately, as [SECURITY.md](SECURITY.md) explains.

[AGENTS.md](AGENTS.md) holds the full working notes, for people and AI agents alike: how the Hub
and Nodes fit together, the load-bearing rules, and every command. This page is the short version.

## Before you start

- Read [docs/spec/constitution.md](docs/spec/constitution.md) before your first change.
- Find the spec for the area in `docs/spec/` and the decisions in `docs/adr/`. A change that
  contradicts one updates it in the same pull request.
- For anything larger than a fix, open an issue first so we can agree on the approach.

## Set up

You need Node.js 20, pnpm 9, Rust (stable) and Docker. iOS work needs a Mac with Xcode.

```bash
pnpm install
pnpm build
cargo build -p xenon-node
```

Run a Hub locally with `docker/docker-compose.yml` (set `XENON_HUB_IMAGE=xenon/hub:local` and add
`--build`, or it runs the published image rather than your code), or
`node packages/hub/dist/index.js` with `DATABASE_URL` set. The dashboard's dev server is `pnpm --filter @xenon-device-management/hub dev:web`.

## Test

```bash
pnpm lint
pnpm test
cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --all --check
```

Changes to leases, the queue, the Node gateway, streams or automation also need the PostgreSQL
suites (`*.pg.spec.ts`): see "Commands" in [AGENTS.md](AGENTS.md) for the containers and
variables. A change to device I/O (scrcpy, capture, the input runner, agents, Appium) needs a run
on a real device; say in the pull request if you could not do one.

## Pull requests

- One change per pull request, with tests that describe behaviour in their names.
- Commit messages are `type(scope): summary`, with a body that explains the change and anything
  not verified.
- A new `/xenon/api/v1` route updates `packages/cli/openapi/xenon-v1.yaml` and the isolation
  matrix; a protocol change updates `proto/node-v1`; a schema change adds a Prisma migration.
- Dashboard changes follow [docs/spec/design-system.md](docs/spec/design-system.md).
- Never put a secret in code, a log line, a URL or a test fixture.

By contributing you agree that your contribution is licensed under the
[Apache License 2.0](LICENSE).
