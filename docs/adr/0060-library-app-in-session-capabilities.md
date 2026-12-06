# ADR-0060: A library app named in an Appium session's capabilities is fetched by the Node

Status: accepted, 2026-12-06. Catalogue: APP-019, with INT-019. Related: ADR-0008 (`/wd/hub`),
ADR-0012 (artifacts), ADR-0027 (plugin compatibility), ADR-0035 (session metrics), ADR-0039
(simulators), ADR-0058 (crash filing). Design:
`docs/superpowers/specs/2026-12-05-library-app-capability-design.md`.

## Context

A CI job uploads a build to the app library once (XEN-111). Its Appium test then had two ways to
get that build onto a phone: host the file somewhere Appium could fetch it, or start a session and
call `POST /xenon/api/v1/apps/:appId/install` on it. The Hub passed `appium:app` to Appium as
written. The original Xenon plugin accepts `appium:app: xenon://<id>`; suites moving from it
named builds that way and Xenon read nothing of the form.

## Approaches

1. **The Hub puts a signed download URL in `appium:app`.** Hub only. Rejected: the URL is a bearer
   secret handed to Appium, which logs its capabilities and repeats them in replies and errors,
   and nothing checks the file Appium fetches against the library's SHA-256.
2. **The Node fetches the build and gives Appium a local path.** A protocol field and a Node
   upgrade; reuses the checked download library installs use. **Chosen.**
3. **The Hub runs `app.install` first and starts Appium on the package name.** No protocol change.
   Rejected: Appium no longer knows it was given an app, so `noReset`, `fullReset` and launch
   behaviour may differ from a test that names a file.

## Decision

### The reference

- `xenon://<uuid>` (the scheme in any case) or a bare UUID names a library app
  (`automation/libraryAppRef.ts`, a pure function). Anything else (a URL, a path, a bundle id) is
  passed to Appium as written, as before.
- `xenon://` followed by anything but a UUID is refused. A bare UUID is always a reference, refused
  when the library does not hold it (the plugin passes an unknown id on to the driver).
- Read from every spelling Appium accepts: `appium:app` and `app`, at the top level and inside
  `appium:options` or `options`. Two spellings naming different values, one of them a reference,
  are refused: which one Appium would act on is its business, and guessing could test another
  build. A reference anywhere in `otherApps` is refused as not supported.
- The test names an exact build. There is no "latest build of a package".

### Before a device is leased

In `AutomationService.createSession`, right after plugin translation and before the offline,
airplane, capture, tunnel and performance-limit checks read the capabilities. A client's own
`xenon:libraryApp` is dropped first, wherever it sits. `AppLibraryService.resolveForSession` then
refuses, so that no phone is leased for nothing:

| Check                                                                        | Answer                                                       |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------ |
| A reference that does not parse, or conflicting spellings, or `otherApps`    | 400 `invalid argument`                                       |
| The Hub has an app library (artifact storage)                                | 400, "this Hub has no app library"                           |
| The caller holds `artifacts:read` and `sessions:create`                      | 403                                                          |
| The app exists and the caller may see it (organisation, team)                | 400 "unknown app", the same words for hidden and nonexistent |
| Its file is `AVAILABLE`                                                      | `app_unavailable`                                            |
| It is not one of the farm's own apps                                         | `protected_app`                                              |
| `platformName`, if given, is the app's platform                              | `platform_mismatch`                                          |
| An iOS build's provisioning profile has not expired                          | `profile_expired`                                            |
| A client `xenon:deviceType` agrees with the build's target                   | `wrong_target`                                               |
| A profile that lists devices lists one the caller may see (and pins, if any) | `device_not_provisioned`                                     |

The pins are `appium:udid` and `xenon:udids`. Library refusals answer 400 (403 for a permission,
500 for storage trouble) with the library's code and words. A session on an SDK lease whose
member device is not in the profile is refused 409 `device_not_provisioned` by
`LeasedSessionService` before anything is queued (answered 500 `session not created` on
`/wd/hub`).

**Permission exception.** Naming a library app needs `artifacts:read`, which reading the library
already needs, not the install route's `devices:control`: a session can already install any file
Appium can fetch. Scoped API keys and OAuth agents (which cannot hold `devices:control`) feel the
difference.

**Narrowing the choice of device**, through what the lease already reads:

- no `platformName`: the app's platform is filled in;
- an iOS simulator build pins `xenon:deviceType: simulator`, a device-signed IPA `real`, when the
  client named none (`null` counts as none); an APK pins nothing;
- `automation.app` is added to `xenon:capabilities`, as network capture adds `network.capture`: in
  a mixed fleet the request waits for a device whose Node can fetch an app, never lands on one that
  cannot, and times out in the queue if none ever can;
- a profile that lists devices: the `Device.id`s of the organisation's devices the caller may see
  that it lists (udids compared without case; pins compared exactly, as the lease compares them),
  passed as the lease request's `deviceIds`. Never an empty list, which the lease would read as any
  device. This is a Hub criterion, not a rewrite of the client's `xenon:udids` (64 entries at most).

**What the request stores.** The client's `appium:app` as written, and the Hub's own
`xenon:libraryApp: {id, packageId, devices?}`. Every session intake (`create`, `createGroup`)
replaces or deletes whatever a client sent under that name; a stored one that cannot be read
refuses the request rather than meaning "any device". Whichever Hub serves the queue applies it.
`capabilitiesForDevice` strips it from what Appium receives.

**This session's app.** One helper, `session/sessionApp.ts`, answers which app a session is for:
the test's own `appPackage` (Android) or `bundleId` (iOS) in any spelling Appium reads (bare,
prefixed, at the top level or inside `appium:options` or `options`), else
`xenon:libraryApp.packageId`, always checked as a package id since it reaches a device shell.
Metrics (ADR-0035), `appCpu` / `appMemMb` limits, the app the Node stops at the end, on-phone
shaping and crash filing (ADR-0058) all read it. Nothing adds `appPackage` or `bundleId` to what
Appium receives.

### After the grant

1. The Node must list `automation.app` in `supported_commands` (the device's report alone is not
   enough); else the session ends `library_app_unavailable` and the client gets 500
   `session not created`, "the device's Node cannot install a library app; upgrade it".
2. Immediately before `automation.start`, `AppLibraryService.startParams` resolves the app again
   (it may have been deleted or hidden while the request waited), checks the profile against the
   granted device, and requires the device to report `app.install`. A refusal ends the session
   `library_app_unavailable`.
3. It signs the download URL for **600 s**, not the usual 60: the Node fetches only after its wait
   for the grant. The URL goes only to the Node, in `automation.start`'s `app`; it is never logged,
   stored or audited.
4. A start that carries an app gets **5 more minutes**, on top of the simulator and network
   allowances.
5. In what is forwarded to Appium, every spelling that held the reference holds the path the Node
   answered. Only an absolute path of 8 to 4096 characters is believed (anything shorter could
   match unrelated text in the replies it is scrubbed from); else the start fails, the value
   unquoted.
6. **Scrubbing.** From the moment the start answers, every Appium reply on the session's tunnel has
   that exact path, and its JSON-escaped form, replaced by the client's own value before anything
   reads it: the new-session reply, `Session.sessionCapabilities`, the timeline, later replies,
   autowait's polls, healing and vision requests, and the live inspector's reads. A Node error that
   quotes the signed URL has it replaced by `[download URL]`.
7. A start the Node refuses with one of the fetch codes answers "Xenon could not install the
   library app <reference>: <code>: <message>"; the session ends `library_app_failed`, filed
   `SESSION_NOT_STARTED` (ADR-0036), not `appium_start_failed`: the build failed its checks, Appium
   did not. The fetch codes are only those nothing else in a start answers (`download_failed`,
   `checksum_mismatch`, `platform_mismatch`, `protected_app`, `baseline_app`, `baseline_unknown`,
   `wrong_target`, `invalid_app`, `install_failed`); `unsupported` and `invalid_params`, which a
   start also answers for a tunnel or capture, end it `appium_start_failed`. A failed fetch is the
   Node's failure, never counted toward the device's quarantine.
8. A failed or timed-out start sends `automation.stop` when it carried an app (before, only when it
   had a network channel), so the Node drops the fetch and the file.

**The lease is renewed during every `/wd/hub` start**, with or without an app, every 60 s from the
grant until the session is active: only a test's commands renewed it before, and a start with an
app can outlast the 10-minute lease. A renewal that finds the lease gone marks it lost (one that
throws is tried again at the next tick); the create then deletes any Appium session, stops the
start on the Node, ends the session `lease lost` and answers 500.

**Audit.** One `app.install` event per create that named a reference, target the app (null for a
reference that did not parse), detail `{via: 'capability', packageId, sessionId, deviceId, udid}`:
success once Appium's session exists, meaning the build was given to Appium (with `noReset` Appium
may have installed nothing); failure with a code otherwise (`invalid_reference`, `not_found`,
`no_device`, `not_supported_by_node`, the Node's fetch code, `lease_lost`, ...). Never the URL,
the Node's path or a message.

### Protocol

`automation.start` gains an optional `app`, shaped as `app.install`'s params: `app_id`,
`platform`, `package_id`, `size_bytes`, `sha256`, `download {url, expires_at}`.
`AutomationStartResult` gains an optional `app {path}`. A Node that serves it lists
`automation.app` in `supported_commands`, and as a capability of each device it can do it for:
Android devices, real iPhones, and simulators only with `XENON_SIMULATOR_APP_INSTALL=1`. The Hub
sends `app` only to such a Node.

### On the Node

- Fetched with `apps.rs`'s checked download (size and SHA-256, the URL never logged) through the
  no-redirect client on `Apps`, which `Automation` shares rather than building its own.
- Inside the start, once it holds its ticket, so `automation.stop` and cleanup cancel it, and after
  the wait for the grant. Bounded by a fixed **270 s**, inside the Hub's 5 extra minutes.
- `app.install`'s refusals: another platform (`platform_mismatch`), the farm's own ids
  (`protected_app`), and on a simulator the opt-in, the baseline rule and a bundle naming another
  id. Failures answer `app.install`'s codes: `checksum_mismatch` for a wrong size or SHA-256,
  `download_failed` for a refused or broken download or the 270 s, and the refusals' own. No local
  path or URL is in a message. Nothing starts Appium after a failed fetch.
- The lease token is checked again after the fetch, before Appium starts.
- The file goes into `<state>.apps/session-apps/` (0700), mode 0600, named from a hash of the
  command id with the extension for its kind, never from a name the Hub or a user chose. On a
  simulator the Node unpacks the zip itself (`sim_install`, every entry checked) and answers the
  `.app` directory.
- The running session owns the file: it is kept while the session runs (a reset may read it again)
  and deleted when the session stops, on every failed or cancelled start, and on cleanup. The
  directory is emptied when the Node starts.

## Not built

- References in `appium:otherApps`, in `mobile: installApp` and in lease-only sessions
  (`POST /xenon/api/v1/sessions`, session groups), where `appium:app` is stored as written and
  never read.
- A copy of a build kept on the Node between sessions: each session downloads it.
- "Latest build of a package".
- The plugin's library ids: a suite moving from the plugin uploads its builds again and uses the
  new ids.

## Known limits

- The Hub scrubs the exact path the Node answered and its JSON-escaped form. A resolved or
  otherwise rewritten form (a `realpath`, `/private/var` for `/var` on macOS, an unpacked copy, a
  JSON encoder that writes `/` as `\/`) is not matched. What real Appium echoes has not been
  checked.
- Appium's own log on the Node names the local file, and so does the `appium-server.log` that
  `xenon:debugLog` uploads: its masking covers typed text and credentials, not paths. Neither holds
  the URL, which Appium never sees. Device logs and crash reports are not scrubbed; a phone does
  not normally see the Mac's path, but that is not verified.
- Self-healing keys its fingerprints by `appPackage` / `bundleId` only (`appIdOf`), not the library
  app: a session that names its app only by reference learns under the empty app id.
- A lost lease during a start is acted on when the current step returns (after `automation.start`,
  after Appium's `POST /session`), not at the moment the renewal fails.
- The Node's fetch limit is a constant 270 s, not the command's deadline. A build too large to
  download in that time fails `download_failed`; no large build has been timed.
- The device set for a profile that lists devices leaves out devices hidden from the caller, not
  devices a pool would refuse them. When only those are listed (a key limited to a team, a pool of
  named people), the request waits until its queue timeout instead of being refused
  `device_not_provisioned`.
- A session naming its app by a URL or path, not a reference, is still not recognised as that
  app's (ADR-0058).

## Device runs

Run on 2026-12-06 through the deployed Hub and Node from this branch: a Galaxy S9+ (Android 10)
and an iPhone18,2 (iOS 27.2.1), each plain, with `appium:noReset: true` and with
`appium:fullReset: true`, six sessions in all. Each started, the app was in front (its package or
bundle id from `getCurrentPackage` / `activeAppInfo`), and page source answered. No create reply,
page source or foreground answer held the Node's path or a storage URL; Appium's answer does not
echo `appium:app` at all. The Hub's and the Node's logs held no signed URL or `session-apps`, the
audit trail has six `app.install` successes (`via: capability`) with neither in them, and the stored
session and timeline rows hold neither. `session-apps` was empty after every session.

Not run: one large build for the timing (the largest was the 18 MB demo APK, 27 s for a fresh
install on the phone), a simulator on an opted-in Node, and the debug log under `xenon:debugLog`.

The premise was checked on 2026-12-06 and is recorded in the design: Appium given a file's
absolute path on the Node's Mac installed it on a Galaxy S9+ (Android 10) and an iPhone18,2
(iOS 27.2.1), plain and with `fullReset`. That run named the file by hand; it did not exercise
this code.

## Consequences

- A CI job uploads once and names the build in `appium:app`; it hosts no file and makes no
  separate install call. The plugin's `xenon://<id>` form is accepted (INT-019).
- One optional protocol field each way and one Node capability; an older Node is never sent `app`,
  and a request naming a library app waits for a Node that can fetch it.
- Every `/wd/hub` start now renews its lease while it runs.
