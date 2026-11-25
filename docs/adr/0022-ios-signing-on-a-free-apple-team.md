# ADR-0022: iOS signing on a free Apple team

Status: accepted, 2026-11-24

- Task: XEN-046 (STR-002, CTRL)
- Relates to: ADR-0006 (camera permission follows the capture helper's signature), ADR-0007 (input
  runner, signed by the lab's team), ADR-0008 (WebDriverAgent started by the Node), ADR-0021
  (installer, what the release archive bundles)

## Context

Two things on an iOS Node depend on code signing, and both were left at "a real lab needs a paid
team".

- **The capture helper** (`XenonCapture.app`, macOS) was signed ad hoc. An ad-hoc signature's
  requirement is the hash of that exact build, and macOS keys the camera permission on the
  requirement. Every rebuild or upgrade was a new app to macOS, and someone had to walk to the Mac
  and click Allow again (ADR-0006).
- **The input runner and WebDriverAgent** (iOS, XCTest runners) are signed with the lab's own
  Apple team. On a free ("personal") team a provisioning profile lasts 7 days. When it runs out,
  `xcodebuild test-without-building` exits at once: streams go view-only and iOS WebDriver
  sessions fail, until someone rebuilds by hand. A plain rebuild does not help before expiry
  either, because Xcode embeds the profile it has cached.

A paid team removes the second problem (profiles last a year) and allows Developer ID signing for
the first. The lab this was built on cannot use one yet, so the question was how far a free team
can be taken.

## Decision

### Capture helper: sign with the Apple Development certificate

`native/ios-capture/build-app.sh` signs with the first "Apple Development" certificate in the
keychain when there is one (`XENON_CODESIGN_IDENTITY`: `auto` by default, `-` for ad hoc, or a
certificate). Xcode makes that certificate for any Apple ID, free ones included; it lasts a year.
The signature's requirement then names the bundle id and the certificate, not the build, so the
camera permission survives rebuilds.

The release archive stays ad hoc (`scripts/package-node.sh` asks for that, so an archive packaged
on a developer's Mac never carries that person's certificate). `install-node.sh
--codesign-identity auto` signs the helper again on the Node's Mac after copying it, and remembers
the choice for upgrades. It is opt-in, because the installer otherwise prompts for nothing and a
first use of a signing key can raise a keychain dialog. If signing fails (a locked keychain over
SSH), the helper keeps its ad-hoc signature and the install goes on with a warning.

The identity is looked up and passed as a SHA-1, never by name: the name holds the Apple ID's
email address.

### Runners: the Node renews the profile before it runs out

- `native/ios-renew-runner.sh input|wda` renews one runner. It moves the runner's cached profile
  aside, rebuilds into a directory beside the current build (so Xcode asks Apple for a new
  profile), and swaps the new build in only if it succeeded. A failed or interrupted renewal puts
  the cached profile back and leaves the working runner untouched. The xctestrun keeps its path;
  if a new Xcode changed its file name, a link with the old name is left.
- The Node (`renewal.rs`) reads the expiry date from the profile embedded in each configured
  runner (`<products>/*-iphoneos/*-Runner.app/embedded.mobileprovision`; the date is readable
  inside the signed envelope, so nothing is shelled out). It logs the date at start and checks
  every 30 minutes.
- When less than `XENON_IOS_RENEW_BEFORE_HOURS` (default 48, at most 144) is left and
  `XENON_IOS_RENEW_COMMAND` is set, the Node runs that command with `XENON_RENEW_RUNNER` and
  `XENON_RENEW_XCTESTRUN`. Without the command it warns once and does nothing else. The command is
  the operator's (normally the script above with `XENON_INPUT_RUNNER_SOURCE` in front): an installed Node
  has no checkout and no WebDriverAgent source of its own.
- **A renewal never runs while a runner is in use.** Every running input runner and
  WebDriverAgent holds a shared lock; a renewal needs it exclusively and is skipped, then tried
  again each minute, while it cannot have it. A runner that starts during a renewal waits for it.
  The gate is per Node, not per phone: both runners' builds are shared by every phone on the Mac.
- The command runs as a `ProcessTree` (ADR-0008) with a 20-minute limit, so a Node that stops or
  is killed takes the build with it. After a failure the Node waits an hour before trying again,
  since each attempt asks Apple for a profile.
- When a runner fails to start and its profile has expired, the error now says so, with the date,
  instead of guessing between an expired profile and a locked phone.

Nothing in the Hub↔Node protocol changes. The Hub is not told about profile dates.

## Measured (2026-11-24, iPhone 17 Pro Max on iOS 27.2.1, Xcode with a free team)

- Capture helper: requirement before, `cdhash H"…"`; after, `identifier "dev.xenon.ios-capture"
and anchor apple generic and certificate leaf[subject.CN] = "Apple Development: …"`. A second
  build with different contents had a different code hash and the identical requirement.
- Moving the cached profile aside and rebuilding gave a profile valid for 7 days from that moment,
  on every one of five tries, each with six days or more still left on the old one. So renewing early works;
  Apple does not hand back the old profile.
- A renewal took 31–32 s for either runner, run as the Node runs it: one command for both kinds,
  with the fork named in `XENON_INPUT_RUNNER_SOURCE`. (Both build scripts read `XENON_WDA_SOURCE`,
  for different checkouts; the script passes the fork to the input build only, and each runner was
  checked to have been built from its own source.) Both started on the iPhone in 5–6 s afterwards,
  with no "untrusted developer" prompt (the developer was already trusted and the app was
  replaced, not removed).
- The Node, started with the margin set above the time left (before the margin was capped at
  144 hours), renewed WebDriverAgent by itself 32 s after start and logged the old and new dates.
- A Node killed with `kill -9` during a renewal: `xcodebuild` was gone within 8 s, the cached
  profile was back in place and the working runner's files were unchanged.

## Not verified

- **The camera prompt across an upgrade.** That the requirement is stable is measured; that macOS
  therefore keeps the permission was not watched on screen. Expect one last prompt on the first
  switch from the ad-hoc helper to the signed one.
- **A runner in use during a due renewal, on a device.** The gate is covered by unit tests; the
  device runs above had no stream or session open on the Node.
- **A start with a truly expired profile.** The message is unit-tested with a profile dated in the
  past; no profile was left to expire.
- `install-node.sh --codesign-identity` with a real certificate (its failure path is in
  `scripts/test-install-node-macos.sh`; the same `codesign` call was run by `build-app.sh`).
- Several weeks of unattended renewals, more than one iPhone, and a Mac where Xcode's Apple ID
  session has lapsed.

## What a free team still cannot do

- Profiles are 7 days. Renewal needs the Mac online, Xcode signed in to the Apple ID, and a moment
  with no iOS runner in use. A phone reserved without a break for longer than the margin can run
  its profile out; the start error then names the cause, and the Node renews as soon as it is idle.
- No Developer ID and no notarization, so a signed helper cannot be shipped: each Mac signs its own
  copy with its own certificate. A new certificate (after a year, or another Apple ID) is a new
  identity to macOS and prompts once.
- Ten new App IDs per 7 days (ADR-0007). Renewal reuses the two existing App IDs.
- If every app from the developer is removed from a phone (cleanup keeps the runners, ADR-0013),
  iOS asks to trust the developer again, by hand, in Settings.

A paid team makes renewal a yearly event and is still the answer for a lab of any size. Nothing
here needs undoing then: set `XENON_DEVELOPMENT_TEAM` and rebuild.

## Alternatives considered

- **A launchd job that rebuilds weekly.** It cannot know whether a stream or session is using the
  build it is about to replace.
- **Renew only after expiry.** Simpler, but every week the first stream after expiry would be
  view-only until the rebuild finished.
- **Re-sign the built runner in place** (new profile, `codesign` by hand). It avoids the rebuild
  but still needs Xcode to fetch the profile, and reimplements what `xcodebuild` already does
  correctly.
- **Report profile dates to the Hub** as device capabilities. Useful for a dashboard warning, but
  a protocol change; left until someone needs it.
