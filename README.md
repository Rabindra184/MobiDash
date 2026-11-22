# Xenon Orchestrator

Enterprise mobile device lab orchestration — a pnpm + Turborepo monorepo that splits the classic Xenon Appium plugin into a dedicated **hub** control plane and distributed **node** agents, with shared primitives in **core**.

## Architecture

```
┌──────────────────┐          Socket.io         ┌──────────────────┐
│   @xenon/hub     │ ◄────────────────────────► │   @xenon/node    │
│ (control plane)  │                            │  (device agent)  │
│                  │                            │                  │
│ • Allocation     │                            │ • Appium driver  │
│ • Reservations   │                            │ • WDA / ADB      │
│ • Session queue  │          REST / WS         │ • Video stream   │
│ • Build registry │ ◄────────────────────────► │ • Healing exec   │
│ • Webhooks       │                            │                  │
│ • Dashboard API  │                            │                  │
└──────────────────┘                            └──────────────────┘
         ▲                                                ▲
         │                 @xenon/core                    │
         └────────────────────────────────────────────────┘
              (shared types, DI, telemetry, device
               managers, AI healing, event bus, db)
```

| Package       | Role                                                                 |
|---------------|----------------------------------------------------------------------|
| `@xenon/core` | Shared library: Prisma store, DI container, logger, OpenTelemetry, device-manager contracts, AI healing primitives, event bus |
| `@xenon/hub`  | Control plane: device allocation, reservations, session lifecycle, build registry, webhook dispatch, dashboard REST + Socket.io |
| `@xenon/node` | Device agent: Appium lifecycle, iOS WDA + simctl, Android ADB, live video streaming, hub registration, inspector |

## Requirements

- Node.js ≥ 18
- pnpm ≥ 9
- For device work: Android SDK (`adb`) and/or Xcode + `xcrun simctl` / WebDriverAgent

## Quick start

```bash
pnpm install
pnpm build            # turbo build across all packages
pnpm test             # turbo test across all packages
pnpm lint             # ESLint 9 flat config
```

Run a single package:

```bash
pnpm --filter @xenon/hub build
pnpm --filter @xenon/node test
```

## Running locally

Start the hub:

```bash
pnpm --filter @xenon/hub build
node packages/hub/dist/index.js
```

Start a node agent pointing at the hub:

```bash
pnpm --filter @xenon/node build
XENON_HUB_URL=http://localhost:4723 node packages/node/dist/index.js
```

## Installing a Rust Node

On the Mac or Linux box the phones plug into, `scripts/install-node.sh` installs the Rust Node
(`crates/xenon-node`) as a service: a systemd unit on Linux, a launchd agent on macOS. It also
installs the macOS capture helper and `adb`. Run it again to upgrade, or with `--uninstall` to
remove it; the Node's credential is kept either way. It prompts for the Hub's enrollment token
(input hidden) or reads it from `--enrollment-token-file`.

```bash
sudo bash scripts/install-node.sh --hub-url http://hub.lab:4723   # Linux
bash scripts/install-node.sh --hub-url http://hub.lab:4723        # macOS, as the logged-in user
```

See [docs/node-install.md](docs/node-install.md) for the layout, reboot behaviour, upgrades and
the release archives.

## Docker

```bash
docker compose -f docker/docker-compose.yml up        # single hub + one node
docker compose -f docker/docker-compose.multi.yml up  # hub + multiple nodes
bash docker/smoke-test.sh                             # end-to-end smoke test
```

## Database

The hub uses SQLite via Prisma. The schema lives in `packages/core/prisma/schema.prisma`.

```bash
pnpm --filter @xenon/core exec prisma migrate dev
pnpm --filter @xenon/core exec prisma generate
```

## Development workflow

- **Husky** runs `lint-staged` on commit (ESLint + Prettier on touched `packages/**/src/**/*.ts`) and `turbo run test` on push.
- **Prettier** config: 100-col, single quotes, semis, trailing commas.
- **ESLint 9** flat config at `eslint.config.mjs` with `typescript-eslint` recommended.
- **Renovate** groups monorepo, ESLint, OpenTelemetry, Prisma, Docker, and GitHub Actions updates; patch devDeps auto-merge.

## Tech stack

- TypeScript 5.5 (strict) · Turborepo 2 · pnpm 9 workspaces
- Appium 3.x plugin integration (node side)
- Prisma 5 + SQLite
- Socket.io 4 for hub↔node transport
- Express 4 + Helmet for REST
- OpenTelemetry 1.9 (OTLP traces + metrics, W3C TraceContext propagation)
- Multi-provider AI healing: Anthropic · Google Gemini · OpenAI (dynamic require)
- Mocha + Chai + Sinon + Supertest

## Repository layout

```
xenon-orchestrator/
├── packages/
│   ├── core/          # shared library
│   ├── hub/           # control plane service
│   └── node/          # device agent service
├── docker/            # Dockerfiles + compose files + smoke test
├── eslint.config.mjs  # ESLint 9 flat config
├── turbo.json         # Turborepo pipeline
├── pnpm-workspace.yaml
└── package.json       # workspace root
```

## License

Proprietary — © XAenon.
