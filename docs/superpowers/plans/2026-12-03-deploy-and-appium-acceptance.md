# Deployment Rehearsal and Appium Acceptance Suite Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deploy Xenon on this MacBook by its own guide, then prove it end to end with a WebdriverIO
Appium suite in a private repository, run by GitHub Actions on a runner on the Mac, against Sauce
Labs' My Demo App on the Galaxy S9+ and then the iPhone.

**Architecture:** Two repositories. This one (`xenon-orchestrator`) gets guide and installer fixes,
any product fixes the run turns up, and the result report. A new private repository
(`Rabindra184/xenon-acceptance`) holds the suite: it talks to the Hub only through `/wd/hub` and
`/xenon/api/v1` with an `engineer` key read from a 0600 file on the Mac.

**Tech Stack:** Docker Compose on Colima (Hub, Postgres 16, MinIO), the Rust Node under launchd,
Appium 2 with uiautomator2 6.4.1 and xcuitest 10.9.0, WebdriverIO 9 + Mocha + TypeScript on
Node 20+, GitHub Actions self-hosted runner (macOS arm64).

**Spec:** `docs/superpowers/specs/2026-12-03-deploy-and-appium-acceptance-design.md`

## Global Constraints

- Own network only: no HTTPS, no proxy, no port opened to the internet.
- Machine: this MacBook Pro under the user's own macOS account. Hub address
  `http://Rabindras-MacBook-Pro.local:4723`; `XENON_S3_PUBLIC_ENDPOINT=http://Rabindras-MacBook-Pro.local:9000`.
- The `xenon-control` app's Appium server holds port 4723: the user quits it before Task 1; it is
  never killed by the assistant.
- Node environment includes `XENON_CLEANUP_KEEP='*'` (personal phones).
- Hub environment includes `NODE_ENV=production`, `XENON_SECRETS_KEY`, `XENON_STREAM_TOKEN_SECRET`
  (both ≥ 32 random characters, generated into `docker/.env`, mode 0600) and
  `XENON_WEBHOOK_ALLOW_PRIVATE=1`.
- Commit under test: `main` at a recorded SHA; product fixes go to `main` by PR, then redeploy.
- Suite credentials only in `~/.xenon/acceptance.env` (mode 0600), with exactly these names:
  `XENON_HUB_URL`, `XENON_ACCEPTANCE_KEY`, `XENON_WEBHOOK_SECRET`, `XENON_WEBHOOK_PORT` (8787).
  Never in GitHub secrets, workflow files, logs, URLs, artifacts or commits.
- The suite authenticates with the header `x-xenon-api-key` on both `/wd/hub` and `/xenon/api/v1`.
  It never uses the bootstrap `XENON_API_KEY`, never reads Postgres, never calls the Node.
- The assistant never handles the runner registration token, the API key or the webhook secret: the
  user creates and writes them. The assistant may create the private repository with `gh`.
- The workflow is `workflow_dispatch` only until the user has started the first device run; `push`
  is added only with the user's agreement afterwards.
- Phones are touched only in Tasks 6 and 7, which the user starts.
- App under test: My Demo App 2.3.0 — Android `mda-2.3.0-27.apk` from
  `saucelabs/my-demo-app-android`, iOS `SauceLabs-Demo-App.ipa` from `saucelabs/my-demo-app-ios`,
  re-signed with the user's free team.
- iPhone run before 2026-12-08 (free-team profiles expire then).
- Commits: `type(scope): summary`, no attribution lines, never `--no-verify`, never force-push.
- Clean up test containers and scratch data when a run ends.

## Review Focus

1. **An aborted earlier run left bookings, reservations or sessions behind** → the next run starts
   by ending its own leftovers (bookings and sessions named with the `acceptance-` prefix by this
   key), not by failing. Test in Task 3 (`cleanLeftovers`) and Task 4 (booking spec's `before`).
2. **The key file is missing, readable by others (not 0600), or lacks a variable** → the
   suite stops before any session with a message naming the file and the missing variable, and
   never prints a value. Test in Task 3.
3. **Someone else holds the phone when the suite starts** → specs that need a particular device wait
   up to `appium:deviceAvailabilityTimeout` (5 minutes) and then fail with the Hub's own reason,
   not a WebdriverIO timeout. Test in Task 4 (queueing spec).
4. **The demo app version is already in the library** → upload is skipped and the existing
   library id is used; a second run does not create duplicates. Test in Task 3 (`ensureLibraryApp`).
5. **A webhook arrives with a bad or stale signature** → the receiver rejects it and the spec does
   not count it. Test in Task 3 (`verifySignature`).

---

### Task 1: Deploy the Hub by the guide

**Files:**
- Modify: `docs/deployment-single-mac-mini.md` (add "On one person's Mac" section; add missing Hub
  environment lines)
- Local only, never committed: `docker/.env`

**Interfaces:**
- Produces: a Hub at `http://Rabindras-MacBook-Pro.local:4723` with an org admin user the user
  created; the deployed SHA, written to the ledger.

- [ ] **Step 1: Record the commit and check the port is free**

Run: `git -C <repo> rev-parse main` (record it) and `lsof -nP -iTCP:4723 -sTCP:LISTEN`
Expected: no listener. If the `xenon-control` Appium is still there, stop and ask the user to quit it.

- [ ] **Step 2: Write `docker/.env` as the guide's step 3 says**, plus `NODE_ENV=production`,
  `XENON_SECRETS_KEY`, `XENON_STREAM_TOKEN_SECRET` (`openssl rand -hex 32` each),
  `XENON_WEBHOOK_ALLOW_PRIVATE=1`, under `umask 077`. If `docker/docker-compose.yml` does not pass
  one of these through to the Hub container, add it to the compose file (that is a guide/compose
  fix, committed).

- [ ] **Step 3: Start it**

Run: `docker compose -f docker/docker-compose.yml --env-file docker/.env up -d --build`
Expected: `curl -s http://Rabindras-MacBook-Pro.local:4723/xenon/health` answers OK; MinIO answers
on :9000 from the `.local` name.

- [ ] **Step 4: User step — create the first admin** (guide step 4; the user types the password).
  Then the user signs in at `http://Rabindras-MacBook-Pro.local:4723/xenon/`.

- [ ] **Step 5: Fix the guide** for every difference met in Steps 1–4, and add the "On one person's
  Mac" section: own account instead of a `xenon` user, quitting other Appium servers on 4723,
  `XENON_CLEANUP_KEEP='*'` for personal phones, and that the reboot/automatic-login check does not
  apply.

- [ ] **Step 6: Commit**

```bash
git add docs/deployment-single-mac-mini.md docker/docker-compose.yml
git commit -m "docs(deploy): what the guide missed on a first real deployment"
```

### Task 2: Install the Node as a service and settle what the run can verify

**Files:**
- Modify: `docs/deployment-single-mac-mini.md` (step 5: Appium + drivers, WebDriverAgent,
  `XENON_IOS_WDA_XCTESTRUN`), `docs/node-install.md` ("Not yet verified" list),
  `scripts/install-node.sh` only if it fails on a real Mac (with the fix covered by
  `scripts/test-install-node-macos.sh`)

**Interfaces:**
- Consumes: Task 1's Hub.
- Produces: a Node `ONLINE` on the Nodes page with the Galaxy S9+ `AVAILABLE`.

- [ ] **Step 1: User step — create an enrollment token** on the Nodes page into a 0600 file.

- [ ] **Step 2: Build and install**

Run: `cargo build --release -p xenon-node`, then `scripts/install-node.sh --dry-run ...` and the
real install as the guide's step 5 shows, adding `XENON_CLEANUP_KEEP='*'` and (for Task 7)
`XENON_IOS_WDA_XCTESTRUN` once `native/ios-wda/build.sh` has printed it.
Expected: `launchctl print gui/$(id -u)/<label>` shows it running; Nodes page shows `ONLINE`.

- [ ] **Step 3: Check launchd restarts it**

Run: `kill -9 <node pid>`; wait 30 s.
Expected: a new pid; Node `ONLINE` again; the enrollment token does not appear in the Node's log.

- [ ] **Step 4: Update `docs/node-install.md` "Not yet verified"**: move out launchd loading and
  restart, enrollment through the installed service, Android over USB from the service, iOS
  stream under launchd (after Task 7); keep the reboot, dedicated-user, clean-Mac, Linux and
  release-job items with "not settled by the 2026-12 run: <reason>".

- [ ] **Step 5: Commit**

```bash
git add docs/ scripts/
git commit -m "docs(node): installed-service checks from the first real deployment"
```

### Task 3: The suite's repository, config and helpers

**Files (in `Rabindra184/xenon-acceptance`, private):**
- Create: `package.json`, `tsconfig.json`, `wdio.conf.ts`, `.gitignore`, `README.md`
- Create: `src/env.ts`, `src/hub.ts`, `src/webhookReceiver.ts`, `src/caps.ts`
- Test: `test/unit/*.spec.ts` (plain Mocha, no device)

**Interfaces:**
- Produces:
  - `loadEnv(path = '~/.xenon/acceptance.env'): AcceptanceEnv` — `{ hubUrl, key, webhookSecret, webhookPort }`
  - `class Hub(env)` with `get<T>(path): Promise<T>`, `post<T>(path, body): Promise<T>`,
    `del(path): Promise<void>` — always sends `x-xenon-api-key`, never logs headers
  - `hub.findSession(build: string, name: string): Promise<SessionRow>` — `GET /xenon/api/v1/sessions?build=&q=`, exactly one match or throws
  - `hub.ensureLibraryApp(file: string): Promise<{ appId: string }>` — reuse by package/bundle id and version, else `POST /apps/uploads`, PUT, `POST /apps/uploads/:id/complete`
  - `hub.cleanLeftovers(): Promise<void>` — deletes this key's bookings whose note starts `acceptance-`, ends its sessions named `acceptance-*` still running
  - `verifySignature(secret, header, body, nowMs, toleranceMs = 300_000): boolean` — header `t=<ts>,v1=<hex>`, HMAC-SHA256 of `${t}.${body}`
  - `startReceiver(port, secret): { events(): WebhookEvent[], close(): Promise<void> }`
  - `capsFor(platform: 'android' | 'ios', name: string): WebdriverIO.Capabilities` — sets
    `xenon:build` (`acceptance-${GITHUB_SHA ?? local timestamp}`), `xenon:name` (`acceptance-<name>-<platform>-<runId>`),
    `appium:deviceAvailabilityTimeout: 300000`, and for Android `appium:automationName: 'UiAutomator2'`

- [ ] **Step 1: Create the private repository**

Run: `gh repo create Rabindra184/xenon-acceptance --private --clone` (in the scratch workspace's parent the user chooses; default `~/Workspace/XAenon/xenon-acceptance`)
Expected: `gh repo view Rabindra184/xenon-acceptance --json visibility` → `PRIVATE`.

- [ ] **Step 2: Write the failing unit tests**

```ts
it('refuses a key file that others can read, naming the file but no value');
it('names the missing variable when the key file lacks XENON_ACCEPTANCE_KEY');
it('accepts a signature made with the secret within five minutes');
it('rejects a signature older than five minutes, or made with another secret');
it('findSession throws when no session or two sessions match');
it('ensureLibraryApp reuses an app of the same id and version instead of uploading');
it('cleanLeftovers deletes only bookings whose note starts with acceptance-');
```
(Hub calls stubbed with a local HTTP server in the test.)

- [ ] **Step 3: Run them to see them fail** — `npm test` → failures for missing modules.

- [ ] **Step 4: Implement `src/env.ts`, `src/hub.ts`, `src/webhookReceiver.ts`, `src/caps.ts`**
  with the signatures above; `wdio.conf.ts` with two capability groups (android, ios) chosen by
  `--platform`, `maxInstances` 1 per platform, Mocha timeout 10 minutes, spec reporter + JUnit
  reporter into `reports/`; WebdriverIO `headers: { 'x-xenon-api-key': env.key }` on the
  connection.

- [ ] **Step 5: Run them to see them pass** — `npm test` → all pass; `npx tsc --noEmit` clean.

- [ ] **Step 6: Commit and push** (`chore: suite skeleton and Hub helpers`).

### Task 4: The specs

**Files (in `xenon-acceptance`):**
- Create: `specs/login-checkout.spec.ts`, `specs/failure-evidence.spec.ts`,
  `specs/recording.spec.ts`, `specs/app-crash.spec.ts`, `specs/queueing.spec.ts`,
  `specs/cleanup.spec.ts`, `specs/booking.spec.ts`, `specs/webhook.spec.ts`,
  `src/demoApp.ts` (screen helpers)

**Interfaces:**
- Consumes: everything Task 3 produces.
- Produces: `npm run acceptance -- --platform android|ios`.

Every spec: `before` → `hub.cleanLeftovers()`; the app installed through the library
(`POST /xenon/api/v1/apps/:appId/install { sessionId }` after the session starts, then
`mobile: activateApp`); `xenon: step` per user-visible step; `after` ends its session.

- [ ] **Step 1: Write the specs, each asserting exactly this**

| Spec | Assertions |
|---|---|
| login-checkout | logged in as the demo app's standard user; cart shows 1 item; checkout reaches the complete screen; `GET .../commands` has the steps |
| failure-evidence | a find of `~does-not-exist` fails; after the session ends failed, `GET .../failure` has a category, the artifacts list has a screenshot and a `device_log` |
| recording | session with `xenon:record: true`; after it ends, `GET .../recording` lists a part and its download answers 200 with `video/mp4` |
| app-crash | if the demo app has a way to crash itself, trigger it; `GET .../crashes` lists one with `app: true` within 30 s and the ended session's failure category is `APP_CRASH`. If it has none: `this.skip()` with the reason, written in the report |
| queueing | hold the phone with session A; session B on the same platform waits (its create does not return within 10 s); end A; B starts within 60 s |
| cleanup | after a session ends, `GET /devices/:id/history` shows `CLEANUP` then `AVAILABLE` within 3 minutes |
| booking | book the phone from now + 3 min for 15 min (note `acceptance-booking-<runId>`); a session asking for it (`xenon:udids`) with `appium:deviceAvailabilityTimeout: 20000` is refused; after the start the booking is `started` and a reservation exists for this key; delete the booking |
| webhook | receiver on `XENON_WEBHOOK_PORT`; run a short session; the receiver has the session's start and end events, each with a valid signature |

- [ ] **Step 2: Type-check** — `npx tsc --noEmit` clean. (Specs run against devices only in Task 6.)

- [ ] **Step 3: Commit and push** (`test: acceptance specs`).

### Task 5: CI on a runner on the Mac

**Files (in `xenon-acceptance`):**
- Create: `.github/workflows/acceptance.yml`, `scripts/run.sh`

**Interfaces:**
- Consumes: `npm run acceptance`.

- [ ] **Step 1: Write the workflow**: `on: workflow_dispatch` with input `platform`
  (`android` | `ios`, default `android`); `runs-on: [self-hosted, macOS, xenon-lab]`;
  `concurrency: acceptance`; steps: checkout, `npm ci`, `scripts/run.sh "${{ inputs.platform }}"`,
  upload `reports/` as an artifact (always). `scripts/run.sh` sources `~/.xenon/acceptance.env`
  (refusing it unless mode 0600) and runs the suite; it never echoes the file.

- [ ] **Step 2: Check no secret can leak**: `grep -rnE 'KEY|SECRET' .github scripts` shows only
  variable names, never values; `set -x` appears nowhere.

- [ ] **Step 3: User step — register the runner** with the label `xenon-lab`: Settings → Actions →
  Runners → New self-hosted runner (macOS, ARM64) in the private repository, run the commands it
  shows, then `./svc.sh install && ./svc.sh start` so launchd keeps it. Also: create the
  `engineer` key (Account → API keys), the webhook (Webhooks page, URL
  `http://Rabindras-MacBook-Pro.local:8787/`, session events), and write
  `~/.xenon/acceptance.env` with `chmod 600`.

- [ ] **Step 4: Dry run without phones**: the workflow also has a `unit` job (`npm test`, no
  device), chosen by a `suite` input (`unit` | `acceptance`, default `unit`). Dispatch it with
  `unit`. Expected: the job passes on the runner, which then shows `Idle` in the repository settings.

- [ ] **Step 5: Commit and push** (`ci: acceptance on the lab's runner, manual only`).

### Task 6: Android run (the user starts it)

**Files:**
- Product fixes in `xenon-orchestrator`, each with its own test, through a PR to `main`, then
  redeploy (Tasks 1–2 Steps "Start it"/"Build and install").
- Suite fixes in `xenon-acceptance`.

- [ ] **Step 1: User starts it**: "Run workflow", suite `acceptance`, platform `android`.
- [ ] **Step 2: For each failing spec** decide: suite bug (fix in the suite), product bug (fix in
  Xenon with a test, PR, redeploy, record the SHA), or environment (fix the guide). Rerun.
- [ ] **Step 3: Done when** all Android specs pass or are skipped with a recorded reason, on one
  recorded Xenon SHA, two runs in a row.

### Task 7: iPhone run (before 2026-12-08)

**Files:** as Task 6; plus `docs/deployment-single-mac-mini.md` iOS notes.

- [ ] **Step 1: Build WebDriverAgent** with `native/ios-wda/build.sh`; set
  `XENON_IOS_WDA_XCTESTRUN` in the Node's service environment; reinstall the Node service.
- [ ] **Step 2: Re-sign the iOS app** with the free team (a new App ID for its bundle id). Done
  when uploading it through `ensureLibraryApp` is accepted (the Hub refuses builds the iPhone
  cannot install).
- [ ] **Step 3: User step** — trust the developer certificate on the iPhone if asked; start the
  workflow with platform `ios`.
- [ ] **Step 4: Fix and rerun as in Task 6**, until all iOS specs pass or are skipped with a
  recorded reason, two runs in a row.

### Task 8: The report

**Files:**
- Create: `docs/acceptance/2026-12-<day>-first-run.md`
- Modify: `docs/spec/feature-catalogue.md` (rows whose "real-device run ⬜" this run settles, e.g.
  STR-008, STR-012, DBG-007/008 on device), `CHANGELOG.md` (docs only)

- [ ] **Step 1: Write the report**: environment (machine, macOS, phones, Xenon SHAs, Appium and
  driver versions), each spec's outcome per platform, failures with their fix and commit, what
  stays unverified and why.
- [ ] **Step 2: Update the catalogue rows and recount the summary** from the rows.
- [ ] **Step 3: Clean up** scratch data; leave the deployment running (it is the lab now).
- [ ] **Step 4: Commit, /code-review, push, open the PR** for this repository's changes.
