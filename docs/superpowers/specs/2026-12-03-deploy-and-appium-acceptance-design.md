# Deployment rehearsal and Appium acceptance suite — design

Date: 2026-12-03. Status: draft for approval (review questions answered).

## Why

Every Xenon feature has been tested on its own (unit, Postgres suites, FakeNode, one-off device
runs), but Xenon has never been deployed the way a lab would run it, and no real Appium test suite
has ever driven phones through a deployed Hub. The goal is confidence that the whole product works
end to end before it is used for real: install it as the guide says, point ordinary Appium tests at
it, and see every part that a tester relies on do its job.

## Goals

1. Xenon deployed on the user's own network by following `docs/deployment-single-mac-mini.md`:
   Hub, Postgres and MinIO in Docker (Colima), the Node installed as a launchd service with
   `scripts/install-node.sh`, the Galaxy S9+ (Android 10) and the iPhone plugged in.
2. The guide, the installer and their docs corrected wherever the real run differs from what they
   say, in this repository, in the same change.
3. A WebdriverIO (TypeScript) Appium suite, in a **new private GitHub repository**, that drives
   Sauce Labs' My Demo App 2.3.0 on both phones through `/wd/hub` with an API key, and checks the
   lab's own behaviour through `/xenon/api/v1`.
4. That suite run by GitHub Actions on a **self-hosted runner on the Mac**, on push and on demand.
5. A written result: what passed, what failed, what was fixed, what is still unverified.

## Non-goals

- HTTPS, a reverse proxy, or any access from outside the user's network (the user's decision).
- Hosted GitHub runners, or exposing the Hub to the internet so they can reach it.
- A runner attached to this public repository.
- Testing the native runtime (`xenon-node run-test`); Appium first.
- The user's own app; the demo app stands in for it.
- New product features. A product bug found by the suite is fixed here (with its own tests) or
  written down, not designed around in the suite.

## Anti-goals (a failure even if it "works")

- The suite reaching around the product: reading Postgres, calling the Node, or using the
  bootstrap `XENON_API_KEY`. It uses only what a customer has: its own API key, `/wd/hub` and
  `/xenon/api/v1`.
- Any credential leaving the Mac: no API key in GitHub secrets, workflow files, logs, URLs or the
  repository. (Also: the assistant may not type keys into GitHub; see Constraints.)
- Wiping the user's personal data on the phones.
- Green tests that prove nothing: a check that passes when the feature is switched off.

## Constraints

- The phones are personal: the Node runs with `XENON_CLEANUP_KEEP='*'`, so cleanup keeps every
  app's data. The suite still checks that each device goes through `CLEANUP` back to `AVAILABLE`.
- iPhone free-team signing: profiles expire 2026-12-08 and each renewal needs the certificate
  trusted again on the phone. The demo app needs one more App ID (ten a week). The device run is
  scheduled around this.
- The published iOS `.ipa` is signed by Sauce Labs and the Hub's library refuses builds the iPhone
  cannot install (`apps/appSigning.ts`); it must be re-signed with the free team or built from
  Sauce Labs' source. The Android `.apk` is used as published.
- The API key the suite uses lives in a 0600 file on the Mac (for example
  `~/.xenon/acceptance.env`), read by the runner's job; the user creates the key in the dashboard
  and writes the file. Nothing secret goes to GitHub.
- Webhooks to a receiver on the Mac need `XENON_WEBHOOK_ALLOW_PRIVATE=1` on the Hub.
- Touching the phones (installs, sessions) happens only in the device-run step the user starts.
- No attribution lines in commits or PRs; never `--no-verify` or force-push.

## Approaches considered

1. **Separate private repository, runner on the Mac** — chosen by the user. A customer-shaped
   suite, CI on push or a button, nothing reachable from strangers' pull requests. Costs a second
   repository.
2. Suite in this repository (`examples/appium-acceptance`), run by a command on the Mac. Simplest,
   but not CI.
3. As 2, plus a runner on this public repository limited to manual and scheduled runs. CI without
   a second repository, but GitHub warns against self-hosted runners on public repositories and one
   wrong workflow setting would expose the Mac.

## Design

### Part A — Deploy (this repository)

Follow the guide step by step on this Mac (under the user's own account, see "Decided by the user"), and note
every place reality differs. Known gaps to fix in the guide on the way: it never says to install
Appium and its `uiautomator2` and `xcuitest` drivers, nor to build WebDriverAgent
(`native/ios-wda/build.sh`) and set `XENON_IOS_WDA_XCTESTRUN`, nor to set `NODE_ENV=production`,
`XENON_SECRETS_KEY`, `XENON_STREAM_TOKEN_SECRET` and `XENON_CLEANUP_KEEP` for personal phones.
Then the guide's own "Check it works" and the open items of `docs/node-install.md` "Not yet
verified" that this run can settle: launchd loading and restarting the Node, enrollment through the
installed service, Android over USB as the service user, the iOS stream under launchd, and a real
reboot. Each item settled moves out of that list; each one not settled stays, with the reason.

### Part B — The suite (new private repository)

WebdriverIO with Mocha, TypeScript, Node 20 or later. Capabilities point at
`http://<hub>:4723/wd/hub` with the key in `x-xenon-access-key`-style auth as the Hub expects
(builder: use whatever header `/wd/hub` actually reads), two parallel workers, one per platform,
each session sending a build name (the run's commit) so runs group on the Builds page.

Apps: the suite uploads the Android `.apk` and the re-signed iPhone `.ipa` to the Hub's app
library once per run through `/xenon/api/v1/apps` (skipping a version already there) and installs
by library id, so the library path is exercised too.

Specs, each named for the behaviour it checks:

| Spec | Checks |
|---|---|
| login and checkout | log in, add to cart, check out, on both phones; `xenon: step` per step |
| failure evidence | a find that cannot succeed: the session ends failed with a failure screenshot, a device log and a failure category from `GET .../failure` |
| recording | `xenon:record`; the session has a video artifact that downloads |
| app crash | trigger a crash of the demo app (builder: find the app's own crash path; if it has none, record the spec as skipped with the reason): `GET .../crashes` lists it with `app: true` and the failed session is filed `APP_CRASH` |
| queueing | a third session while both phones are busy waits (`waitMs`), then runs when one frees |
| cleanup | after each session the device goes through `CLEANUP` to `AVAILABLE` (device history) |
| booking | a booking for a device in a few minutes' time: a session asking for that device inside the quiet window is not granted it; the booking starts as the booker's reservation |
| webhook | a webhook to a receiver the job starts on the Mac receives the session events, signed |

The suite cleans up after itself: deletes its bookings and webhook, ends its sessions.

### Part C — CI

A workflow in the private repository: `on: push` and `workflow_dispatch`, `runs-on: self-hosted`
with a label for this Mac, one job at a time (`concurrency`). It reads the Hub address and key from
the 0600 file, runs the suite, and uploads the WebdriverIO report as a workflow artifact. The runner
is GitHub's own runner, installed as a launchd service under the same macOS user as the Node,
registered to the private repository only.

### Part D — The result

A short report in this repository (`docs/acceptance/2026-12-<day>-first-run.md`): environment,
what each spec showed, failures and their fixes, and what stays unverified. Feature-catalogue rows
whose "real-device run ⬜" this run settles are updated.

## Decided by the user

- Own network only; no HTTPS.
- Sauce Labs My Demo App as the app under test.
- A separate private repository for the suite, run by GitHub Actions on a runner on the Mac.
- **Machine:** this MacBook Pro, under the user's own macOS account (not a dedicated `xenon`
  user), where the iPhone signing and Xcode already live. The `xenon-control` app's Appium server,
  which holds port 4723, is stopped while Xenon runs. The guide gains a short section for this
  "one person's Mac" setup; the dedicated-user and reboot-with-automatic-login items stay in
  "Not yet verified", since a laptop under a personal account cannot settle them.
- **Order:** Android first (deploy and the whole suite on the Galaxy S9+), then the iPhone run
  before 2026-12-08, with the user at the phone to trust the certificate again if needed. The
  first report may go out with Android alone, iOS added when its run is done.

## Calls made after review (the assistant's, open to correction)

- **Commit under test:** `main` at a recorded commit. A product fix found mid-run lands on `main`
  through a PR and the Hub and Node are redeployed from the new commit; the report names every
  commit that was under test.
- **Address:** the Mac's Bonjour name (`<LocalHostName>.local`) for the Hub URL and
  `XENON_S3_PUBLIC_ENDPOINT`, so a DHCP change does not break signed URLs. A fixed IP only if the
  phones or the runner cannot resolve `.local`.
- **The suite's key is an `engineer` key**, a customer's role: it can create sessions, control
  devices, own reservations and bookings, and manage library apps. It cannot manage webhooks, so the
  webhook is created once by an org admin in the dashboard, pointing at the receiver the job
  starts; its signing secret goes in the same 0600 file. The suite only checks what arrives.
- **Workflow trigger:** `workflow_dispatch` only until the first device run is started by the user;
  `push` is added after that run, with the user's agreement, since every push then uses the phones.
- **Who does what on GitHub:** the assistant creates the private repository with the existing `gh`
  login and writes the workflow. The user registers the runner (the command takes a registration
  token, which the assistant does not handle), creates the `engineer` key and the webhook, and
  writes the 0600 file. The plan gives the exact commands.

## Left to the builder

- Exact WebdriverIO config, report format, spec file layout.
- How the iPhone build is produced (re-sign the `.ipa` or build from source), within the free-team
  constraint.
- The webhook receiver (a few lines of Node in the job is enough).
- Order of fixes when the deploy rehearsal turns up several problems.
