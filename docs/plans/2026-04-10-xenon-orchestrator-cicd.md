# Xenon Orchestrator — Plan 8: CI/CD + Release Automation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Prerequisite:** Plans 1-4 must be complete (all three packages must build, Docker images must exist).

**Goal:** Establish a complete CI/CD pipeline and release automation for the `xenon-orchestrator` monorepo. Every PR is validated (lint, build, test), nightly integration tests run against real services, Docker images are built and pushed on version tags, NPM packages are published in dependency order, and dependency updates are automated.

**Architecture:** GitHub Actions workflows orchestrate everything. Turborepo handles task graph (lint/build/test across all packages). Docker images publish to GHCR (`ghcr.io/xenon-orchestrator/hub` and `ghcr.io/xenon-orchestrator/node`). NPM packages publish as `@xenon/core`, `@xenon/hub`, `@xenon/node` with `core` first (other packages depend on it). Husky + lint-staged enforce quality locally before code reaches CI.

**Tech Stack:** GitHub Actions, Docker, pnpm 9, Turborepo 2, Husky 9, lint-staged, Renovate

---

## File Map

```
xenon-orchestrator/
├── .github/
│   ├── workflows/
│   │   ├── ci.yml                  ← PR + push to main: lint, build, test
│   │   ├── integration.yml         ← nightly + manual: integration tests with Postgres
│   │   ├── docker.yml              ← tag push (v*.*.*): build + push Docker images
│   │   └── release.yml             ← tag push (v*.*.*): publish NPM + GitHub Release
│   └── renovate.json               ← automated dependency updates
├── .husky/
│   ├── pre-commit                  ← lint-staged
│   └── pre-push                    ← turbo run test
├── .lintstagedrc.json              ← lint-staged config
└── package.json                    ← (updated: add husky + lint-staged devDeps, prepare script)
```

---

## Task 1: CI Workflow (`ci.yml`)

**Files:**
- Create: `.github/workflows/ci.yml`

- [ ] **Step 1: Create the CI workflow file**

```bash
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/.github/workflows
```

- [ ] **Step 2: Write `.github/workflows/ci.yml`**

Create the file with this exact content:

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  ci:
    name: Lint, Build & Test
    runs-on: ubuntu-latest
    timeout-minutes: 15

    steps:
      - name: Checkout
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Setup pnpm
        uses: pnpm/action-setup@v4
        with:
          version: 9

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: 'pnpm'

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Lint
        run: pnpm turbo run lint

      - name: Build
        run: pnpm turbo run build

      - name: Test (unit)
        run: pnpm turbo run test -- --reporter mocha-junit-reporter --reporter-options mochaFile=./test-results/unit.xml
        env:
          NODE_ENV: test

      - name: Upload test results
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: test-results
          path: '**/test-results/*.xml'
          retention-days: 30

      - name: Upload coverage
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: coverage
          path: '**/coverage/**'
          retention-days: 30
```

- [ ] **Step 3: Verify**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
cat .github/workflows/ci.yml
# Confirm YAML is valid:
npx yaml-lint .github/workflows/ci.yml || python3 -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml'))"
```

- [ ] **Step 4: Commit**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
git add .github/workflows/ci.yml
git commit -m "ci: add CI workflow for lint, build, and unit tests"
```

---

## Task 2: Integration Test Workflow (`integration.yml`)

**Files:**
- Create: `.github/workflows/integration.yml`

- [ ] **Step 1: Write `.github/workflows/integration.yml`**

Create the file with this exact content:

```yaml
name: Integration Tests

on:
  schedule:
    - cron: '0 3 * * *'  # 3 AM UTC daily
  workflow_dispatch:
    inputs:
      debug:
        description: 'Enable debug logging'
        required: false
        default: 'false'
        type: boolean

concurrency:
  group: integration-${{ github.ref }}
  cancel-in-progress: true

jobs:
  integration:
    name: Integration Tests (PostgreSQL)
    runs-on: ubuntu-latest
    timeout-minutes: 30

    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_USER: xenon
          POSTGRES_PASSWORD: xenon_test
          POSTGRES_DB: xenon_test
        ports:
          - 5432:5432
        options: >-
          --health-cmd="pg_isready -U xenon"
          --health-interval=10s
          --health-timeout=5s
          --health-retries=5

    env:
      DATABASE_URL: postgresql://xenon:xenon_test@localhost:5432/xenon_test

    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Setup pnpm
        uses: pnpm/action-setup@v4
        with:
          version: 9

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: 'pnpm'

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Build
        run: pnpm turbo run build

      - name: Run Prisma migrations
        run: pnpm --filter @xenon/core exec prisma migrate deploy

      - name: Run integration tests
        run: pnpm turbo run test:integration
        env:
          NODE_ENV: test
          DATABASE_URL: ${{ env.DATABASE_URL }}
          DEBUG: ${{ inputs.debug == 'true' && '*' || '' }}

      - name: Validate docker-compose files
        run: |
          docker compose -f docker/docker-compose.yml config --quiet
          docker compose -f docker/docker-compose.multi.yml config --quiet

      - name: Upload integration test results
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: integration-test-results
          path: '**/test-results/*.xml'
          retention-days: 30
```

- [ ] **Step 2: Verify**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
python3 -c "import yaml; yaml.safe_load(open('.github/workflows/integration.yml'))"
echo "YAML is valid"
```

- [ ] **Step 3: Commit**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
git add .github/workflows/integration.yml
git commit -m "ci: add nightly integration test workflow with PostgreSQL service"
```

---

## Task 3: Docker Build Workflow (`docker.yml`)

**Files:**
- Create: `.github/workflows/docker.yml`

- [ ] **Step 1: Write `.github/workflows/docker.yml`**

Create the file with this exact content:

```yaml
name: Docker Build & Push

on:
  push:
    tags:
      - 'v*.*.*'
  workflow_dispatch:
    inputs:
      tag:
        description: 'Image tag (e.g. v1.0.0)'
        required: true
        type: string

permissions:
  contents: read
  packages: write

jobs:
  build-and-push:
    name: Build & Push Docker Images
    runs-on: ubuntu-latest
    timeout-minutes: 30

    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Determine tag
        id: tag
        run: |
          if [ "${{ github.event_name }}" = "workflow_dispatch" ]; then
            echo "version=${{ inputs.tag }}" >> $GITHUB_OUTPUT
          else
            echo "version=${GITHUB_REF#refs/tags/}" >> $GITHUB_OUTPUT
          fi

      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3

      - name: Log in to GHCR
        uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - name: Build and push Hub image
        uses: docker/build-push-action@v6
        with:
          context: .
          file: docker/hub.Dockerfile
          push: true
          tags: |
            ghcr.io/xenon-orchestrator/hub:${{ steps.tag.outputs.version }}
            ghcr.io/xenon-orchestrator/hub:latest
          cache-from: type=gha
          cache-to: type=gha,mode=max
          platforms: linux/amd64,linux/arm64

      - name: Build and push Node image
        uses: docker/build-push-action@v6
        with:
          context: .
          file: docker/node.Dockerfile
          push: true
          tags: |
            ghcr.io/xenon-orchestrator/node:${{ steps.tag.outputs.version }}
            ghcr.io/xenon-orchestrator/node:latest
          cache-from: type=gha
          cache-to: type=gha,mode=max
          platforms: linux/amd64,linux/arm64

      - name: Validate compose files
        run: |
          docker compose -f docker/docker-compose.yml config --quiet
          docker compose -f docker/docker-compose.multi.yml config --quiet

  smoke-test:
    name: Smoke Test
    needs: build-and-push
    runs-on: ubuntu-latest
    timeout-minutes: 10

    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Determine tag
        id: tag
        run: |
          if [ "${{ github.event_name }}" = "workflow_dispatch" ]; then
            echo "version=${{ inputs.tag }}" >> $GITHUB_OUTPUT
          else
            echo "version=${GITHUB_REF#refs/tags/}" >> $GITHUB_OUTPUT
          fi

      - name: Log in to GHCR
        uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - name: Start services
        run: |
          export XENON_VERSION=${{ steps.tag.outputs.version }}
          docker compose -f docker/docker-compose.yml up -d
        env:
          XENON_HUB_TOKEN: smoke-test-token

      - name: Wait for healthy
        run: |
          echo "Waiting for Hub to become healthy..."
          for i in $(seq 1 30); do
            STATUS=$(curl -sf http://localhost:4723/health || echo "not_ready")
            if [ "$STATUS" != "not_ready" ]; then
              echo "Hub is healthy!"
              exit 0
            fi
            echo "Attempt $i/30 — not ready yet"
            sleep 2
          done
          echo "Hub did not become healthy in 60s"
          docker compose -f docker/docker-compose.yml logs
          exit 1

      - name: Tear down
        if: always()
        run: docker compose -f docker/docker-compose.yml down -v
```

- [ ] **Step 2: Verify**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
python3 -c "import yaml; yaml.safe_load(open('.github/workflows/docker.yml'))"
echo "YAML is valid"
```

- [ ] **Step 3: Commit**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
git add .github/workflows/docker.yml
git commit -m "ci: add Docker build/push workflow with smoke test"
```

---

## Task 4: NPM Release Workflow (`release.yml`)

**Files:**
- Create: `.github/workflows/release.yml`

- [ ] **Step 1: Write `.github/workflows/release.yml`**

Create the file with this exact content:

```yaml
name: Release to NPM

on:
  push:
    tags:
      - 'v*.*.*'

permissions:
  contents: write
  id-token: write

jobs:
  release:
    name: Publish NPM Packages & GitHub Release
    runs-on: ubuntu-latest
    timeout-minutes: 15

    steps:
      - name: Checkout
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Setup pnpm
        uses: pnpm/action-setup@v4
        with:
          version: 9

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          registry-url: 'https://registry.npmjs.org'
          cache: 'pnpm'

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Build all packages
        run: pnpm turbo run build

      - name: Run tests
        run: pnpm turbo run test
        env:
          NODE_ENV: test

      - name: Extract version from tag
        id: version
        run: echo "version=${GITHUB_REF#refs/tags/v}" >> $GITHUB_OUTPUT

      - name: Set package versions
        run: |
          VERSION=${{ steps.version.outputs.version }}
          pnpm --filter @xenon/core exec npm version "$VERSION" --no-git-tag-version --allow-same-version
          pnpm --filter @xenon/hub exec npm version "$VERSION" --no-git-tag-version --allow-same-version
          pnpm --filter @xenon/node exec npm version "$VERSION" --no-git-tag-version --allow-same-version

      - name: Publish @xenon/core
        run: pnpm --filter @xenon/core publish --access public --no-git-checks
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
          NPM_CONFIG_PROVENANCE: true

      - name: Publish @xenon/hub
        run: pnpm --filter @xenon/hub publish --access public --no-git-checks
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
          NPM_CONFIG_PROVENANCE: true

      - name: Publish @xenon/node
        run: pnpm --filter @xenon/node publish --access public --no-git-checks
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
          NPM_CONFIG_PROVENANCE: true

      - name: Generate changelog
        id: changelog
        run: |
          PREVIOUS_TAG=$(git tag --sort=-v:refname | head -2 | tail -1)
          if [ -z "$PREVIOUS_TAG" ] || [ "$PREVIOUS_TAG" = "${GITHUB_REF#refs/tags/}" ]; then
            echo "body=Initial release" >> $GITHUB_OUTPUT
          else
            CHANGELOG=$(git log "${PREVIOUS_TAG}..HEAD" --pretty=format:"- %s (%h)" --no-merges)
            # Write multiline output
            EOF_MARKER=$(dd if=/dev/urandom bs=15 count=1 2>/dev/null | base64)
            echo "body<<${EOF_MARKER}" >> $GITHUB_OUTPUT
            echo "$CHANGELOG" >> $GITHUB_OUTPUT
            echo "${EOF_MARKER}" >> $GITHUB_OUTPUT
          fi

      - name: Create GitHub Release
        uses: softprops/action-gh-release@v2
        with:
          tag_name: ${{ github.ref_name }}
          name: ${{ github.ref_name }}
          body: |
            ## What's Changed

            ${{ steps.changelog.outputs.body }}

            ## Packages

            | Package | Version |
            |---------|---------|
            | `@xenon/core` | ${{ steps.version.outputs.version }} |
            | `@xenon/hub` | ${{ steps.version.outputs.version }} |
            | `@xenon/node` | ${{ steps.version.outputs.version }} |

            ## Docker Images

            ```
            docker pull ghcr.io/xenon-orchestrator/hub:v${{ steps.version.outputs.version }}
            docker pull ghcr.io/xenon-orchestrator/node:v${{ steps.version.outputs.version }}
            ```
          draft: false
          prerelease: ${{ contains(github.ref_name, '-') }}
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

- [ ] **Step 2: Verify**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
python3 -c "import yaml; yaml.safe_load(open('.github/workflows/release.yml'))"
echo "YAML is valid"
```

- [ ] **Step 3: Commit**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
git add .github/workflows/release.yml
git commit -m "ci: add NPM release workflow with GitHub Release creation"
```

---

## Task 5: Renovate Configuration

**Files:**
- Create: `.github/renovate.json`

- [ ] **Step 1: Write `.github/renovate.json`**

Create the file with this exact content:

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": [
    "config:recommended",
    "group:monorepos",
    ":semanticCommits"
  ],
  "labels": ["dependencies"],
  "rangeStrategy": "bump",
  "packageRules": [
    {
      "description": "Group all pnpm workspace dependency updates",
      "matchManagers": ["npm"],
      "matchUpdateTypes": ["minor", "patch"],
      "groupName": "pnpm workspace dependencies",
      "groupSlug": "pnpm-workspace-deps"
    },
    {
      "description": "Auto-merge patch updates for dev dependencies",
      "matchDepTypes": ["devDependencies"],
      "matchUpdateTypes": ["patch"],
      "automerge": true,
      "automergeType": "pr",
      "automergeStrategy": "squash"
    },
    {
      "description": "Group all ESLint-related packages",
      "matchPackagePatterns": ["^eslint", "^@typescript-eslint"],
      "groupName": "eslint",
      "groupSlug": "eslint"
    },
    {
      "description": "Group all OpenTelemetry packages",
      "matchPackagePatterns": ["^@opentelemetry"],
      "groupName": "opentelemetry",
      "groupSlug": "opentelemetry"
    },
    {
      "description": "Group Prisma packages",
      "matchPackagePatterns": ["^@prisma", "^prisma$"],
      "groupName": "prisma",
      "groupSlug": "prisma"
    },
    {
      "description": "Group Docker-related updates",
      "matchManagers": ["dockerfile"],
      "groupName": "docker",
      "groupSlug": "docker"
    },
    {
      "description": "Group GitHub Actions updates",
      "matchManagers": ["github-actions"],
      "groupName": "github-actions",
      "groupSlug": "github-actions",
      "automerge": true
    },
    {
      "description": "Do not auto-merge major updates",
      "matchUpdateTypes": ["major"],
      "automerge": false,
      "labels": ["dependencies", "major"]
    }
  ],
  "schedule": ["before 7am on Monday"],
  "timezone": "UTC",
  "prConcurrentLimit": 5,
  "prHourlyLimit": 2
}
```

- [ ] **Step 2: Verify**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
python3 -c "import json; json.load(open('.github/renovate.json')); print('Valid JSON')"
```

- [ ] **Step 3: Commit**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
git add .github/renovate.json
git commit -m "chore: add Renovate config for automated dependency updates"
```

---

## Task 6: Pre-commit Hooks (Husky + lint-staged)

**Files:**
- Update: `package.json` (root)
- Create: `.husky/pre-commit`
- Create: `.husky/pre-push`
- Create: `.lintstagedrc.json`

- [ ] **Step 1: Add Husky and lint-staged as root devDependencies**

In the root `package.json`, add to `devDependencies`:

```json
"husky": "^9.1.0",
"lint-staged": "^15.2.0"
```

Add to `scripts`:

```json
"prepare": "husky"
```

Then install:

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
pnpm install
```

- [ ] **Step 2: Initialize Husky**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
pnpm exec husky init
```

- [ ] **Step 3: Write `.husky/pre-commit`**

Create the file with this exact content (must be executable):

```bash
#!/usr/bin/env sh

pnpm exec lint-staged
```

```bash
chmod +x /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/.husky/pre-commit
```

- [ ] **Step 4: Write `.husky/pre-push`**

Create the file with this exact content (must be executable):

```bash
#!/usr/bin/env sh

pnpm turbo run test
```

```bash
chmod +x /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/.husky/pre-push
```

- [ ] **Step 5: Write `.lintstagedrc.json`**

Create the file with this exact content:

```json
{
  "packages/**/*.{ts,tsx}": [
    "eslint --fix --no-warn-ignored",
    "prettier --write"
  ],
  "packages/**/*.{json,md,yml,yaml}": [
    "prettier --write"
  ]
}
```

- [ ] **Step 6: Verify**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator

# Confirm Husky is installed
test -f .husky/pre-commit && echo "pre-commit hook exists" || echo "MISSING"
test -f .husky/pre-push && echo "pre-push hook exists" || echo "MISSING"

# Confirm lint-staged config is valid
python3 -c "import json; json.load(open('.lintstagedrc.json')); print('Valid JSON')"

# Confirm scripts in root package.json
node -e "const pkg = require('./package.json'); console.log('prepare:', pkg.scripts.prepare)"
```

- [ ] **Step 7: Commit**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
git add .husky/ .lintstagedrc.json package.json pnpm-lock.yaml
git commit -m "chore: add Husky pre-commit/pre-push hooks with lint-staged"
```

---

## Self-Review Checklist

- [ ] **ci.yml** triggers on PR and push to main, uses pnpm 9, Node 20, `--frozen-lockfile`, runs lint/build/test via Turborepo, uploads artifacts
- [ ] **integration.yml** runs on schedule (nightly) and manual trigger, spins up Postgres 16 service, sets `DATABASE_URL`, runs Prisma migrate, runs `test:integration`, validates compose files
- [ ] **docker.yml** triggers on `v*.*.*` tags, builds both Dockerfiles with Buildx (multi-arch), pushes to GHCR with version + latest tags, runs smoke test (compose up, curl health, compose down)
- [ ] **release.yml** triggers on `v*.*.*` tags, publishes NPM packages in order (core, hub, node), creates GitHub Release with auto-generated changelog, marks pre-releases for tags containing `-`
- [ ] **renovate.json** groups monorepo deps, auto-merges devDep patches and GH Actions, limits PR concurrency, runs weekly on Monday mornings
- [ ] **Husky + lint-staged** runs `eslint --fix` + `prettier --write` on staged `.ts` files pre-commit, runs `turbo run test` pre-push
- [ ] All workflows use `concurrency` to cancel stale runs
- [ ] All workflows have `timeout-minutes` to prevent runaway jobs
- [ ] No secrets are hardcoded — `NPM_TOKEN` and `GITHUB_TOKEN` come from repository secrets
- [ ] Publish order is `@xenon/core` then `@xenon/hub` then `@xenon/node` to respect dependency graph

---

## Release Process (for maintainers)

To cut a release:

```bash
# 1. Ensure main is clean and all CI passes
git checkout main && git pull

# 2. Tag the release
git tag v1.0.0
git push origin v1.0.0
```

This triggers both `docker.yml` and `release.yml`:
- Docker images are built, pushed, and smoke-tested
- NPM packages are published in dependency order
- A GitHub Release is created with a changelog

For pre-releases:

```bash
git tag v1.1.0-beta.1
git push origin v1.1.0-beta.1
```

The `release.yml` workflow detects the `-` in the tag name and marks the GitHub Release as a pre-release.

---

## Required Repository Secrets

| Secret | Purpose | Where to set |
|--------|---------|--------------|
| `NPM_TOKEN` | npm publish authentication | Repo Settings > Secrets > Actions |
| `GITHUB_TOKEN` | Auto-provided by GitHub Actions | Built-in (no setup needed) |

The `GITHUB_TOKEN` is automatically available with `packages: write` permission for GHCR pushes and `contents: write` for creating releases.
