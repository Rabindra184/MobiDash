# Naming a library app in an Appium session's capabilities

Design, 2026-12-05. Size: a project (Hub, protocol, Rust Node). Written against `origin/main`.

## Intent

A CI job uploads a build to Xenon once. Its Appium test names that build in its capabilities, and
Xenon gets it onto whichever phone the session is given. The team hosts no file and makes no
separate install call.

Today the Hub passes `appium:app` to Appium unchanged, so it must be a URL or a path the Node's
Appium can open. A library build can be installed only through
`POST /xenon/api/v1/apps/:appId/install` on a session that already exists. The original Xenon plugin
accepts `appium:app: xenon://<id>`; this repository reads nothing of that form.

```bash
export APP_ID=$(xenon apps upload app.apk --json | jq -r .app.id)
```

```js
const driver = await remote({
  hostname: 'hub',
  port: 4723,
  path: '/wd/hub',
  capabilities: {
    platformName: 'Android',
    'appium:automationName': 'UiAutomator2',
    'appium:app': `xenon://${process.env.APP_ID}`,
  },
});
```

## Goals

- `appium:app: xenon://<app id>`, or the bare id, installs that exact library build at the session's
  start.
- Appium behaves as it does with a local file: install, `noReset`, `fullReset` and launch
  activity detection are Appium's own.
- A wrong, invisible or uninstallable app is refused with a reason that says which, before a phone
  is leased whenever that can be known.
- No signed storage URL reaches Appium, a client, a log, the database or the audit trail.
- A session that names its app only this way is still recognised as that app's (crash filing,
  stopping it at the end, metrics).

## Non-goals

- "Newest build of a package". A test names an exact build (decided 2026-12-05).
- References in `appium:otherApps`, in `mobile: installApp`, or in lease-only sessions
  (`POST /xenon/api/v1/sessions`). They can follow.
- Keeping a copy of a build on the Node between sessions.
- Changing the plugin's library ids: a suite moving from the plugin uploads its builds again and
  uses the new ids.
- Changing how `appium:app` with a URL or path behaves.

## Anti-goals

- A run that silently tests a different build, or no build, than the one named.
- A weaker rule than a library install: whatever `apps/:appId/install` refuses about the app or
  the device, this refuses. One deliberate exception: the caller needs no `devices:control`
  (see below).

## Approaches

1. **The Hub puts a signed download URL in `appium:app`.** Hub only. Rejected: the URL is a bearer
   secret handed to Appium, which logs its capabilities and may repeat it in errors and replies;
   nothing checks the downloaded file against the library's SHA-256.
2. **The Node fetches the build and gives Appium a local path.** Needs a protocol field and a Node
   upgrade. Reuses the checked download library installs use. **Chosen** (2026-12-05).
3. **The Hub runs `app.install` first and starts Appium on the package name.** No protocol change.
   Rejected: Appium no longer knows it was given an app, so reset and launch behaviour may differ
   (not tested how much).

## The reference

- `xenon://<uuid>` (scheme matched case-insensitively), or a bare UUID. Anything else, including a
  URL, a path or a bundle id, is passed to Appium as written.
- `xenon://` followed by anything that is not a UUID is refused.
- A bare UUID is always read as a reference, and refused when the library does not hold it. (The
  plugin passes an unknown id on to the driver, which then fails less clearly.)
- Read from every spelling Appium accepts: `appium:app`, `app`, and either inside `appium:options`
  or `options`. Two spellings naming different values, one of them a reference, are refused.
- A reference anywhere in `otherApps` is refused as not supported.
- The parser is a pure function in `packages/hub/src/automation/`, beside `pluginCompat.ts`.

## Hub

### Before a device is leased

In `AutomationService.createSession`, immediately after plugin translation: `platformName` is
filled in from the app before the offline, airplane, capture, tunnel and performance-limit checks
read it. Resolution belongs to `AppLibraryService` (a new method), which `AutomationService` is
given.

| Check                                                                                | Refusal says                                        |
| ------------------------------------------------------------------------------------ | --------------------------------------------------- |
| The Hub has an app library (artifact storage is configured)                          | this Hub has no app library                         |
| The caller holds `artifacts:read` (and `sessions:create`)                            | the missing permission (403)                        |
| The app exists and the caller may see it (organisation, team)                        | unknown app (same words for hidden and nonexistent) |
| Its file is `AVAILABLE`                                                              | the app's file is missing                           |
| It is not one of the farm's own apps                                                 | `protected_app`                                     |
| `platformName` matches the app's platform                                            | which platform the app is for                       |
| An iOS build's provisioning profile has not expired                                  | `profile_expired`                                   |
| A client `xenon:deviceType` agrees with the build's target                           | `wrong_target`                                      |
| For a profile that lists devices, one the caller may use is listed                   | `device_not_provisioned`                            |
| A device the test pins (`appium:udid`, `xenon:udids`, an SDK lease member) is listed | `device_not_provisioned`                            |

`artifacts:read` is what reading the library needs today, and an OAuth agent can already be granted
it. The install route also needs `devices:control`; this does not, because a session can already
install any file Appium can fetch. The difference is felt by scoped API keys and by agents, which
cannot be granted `devices:control`.

Then the Hub narrows the choice of device:

- iOS simulator build: `xenon:deviceType: simulator`. Device-signed IPA: `real`. APK: nothing.
- A profile that lists devices: only those devices may be granted. This is a Hub-internal
  criterion, not a rewrite of the client's `xenon:udids` (capped at 64 entries, matched with
  case): the `Device.id`s of the organisation's devices the caller may see that the profile lists
  (udids compared without case), passed as the lease request's existing `deviceIds`. An empty set
  is a refusal, never "any device". It is stored with the request, so whichever Hub serves the
  queue applies it.
- No `platformName`: the app's platform.
- Only devices whose Node can do this: `automation.app` is added to `xenon:capabilities`, as
  network capture adds `network.capture`. In a mixed fleet the session waits for a device that can,
  and never lands on one that cannot.

### What the request stores

The request keeps the client's `appium:app` value as written. The Hub adds its own
`xenon:libraryApp: {id, packageId, devices?}`. Every session intake replaces or deletes whatever
the client sent under that name, and it is deleted from what is forwarded to Appium
(`capabilitiesForDevice` strips neither today).

One helper answers "this session's app": the test's own `appPackage` / `bundleId` in any spelling
Appium reads (bare, prefixed, inside `appium:options` or `options`), else
`xenon:libraryApp.packageId`; always checked as a package id, since it reaches a device shell.
Today `sessionAppPackage`, `metricsFor` and `namesItsApp` (performance limits) each read the
prefixed spelling themselves; all three use the helper. That reaches crash filing (closing
ADR-0058's "named only by `appium:app`" limit for library apps), the app the Node stops at the
end, on-phone shaping, metrics and `appCpu` / `appMemMb` limits. Nothing adds `appPackage` or
`bundleId` to what Appium receives.

### After the grant

1. Resolve the app again: the queue may have waited, and it may have been deleted or hidden. Gone:
   end the session as failed, `session not created`.
2. `installRefusal(signing, udid)` again, and the device must support `app.install`
   (`deviceSupports`), as for a library install.
3. The Node must still list `automation.app` in `supported_commands`; else end the session with
   "the device's Node cannot install a library app; upgrade it".
4. The simulator rule (`appInstallsAllowed`) is unchanged.
5. Mint the signed URL (600 s, see Node) immediately before `automation.start` and send it only
   to the Node.
6. In what is forwarded to Appium, replace every spelling that held the reference with the path the
   Node answered.
7. Replace that exact path with the client's value in every Appium reply and error before it is
   stored or returned: the new-session reply, `Session.sessionCapabilities`, the timeline, the
   session's end reason and later replies. (What Appium echoes is not verified; scrub them all.)

A start that carries an app gets 5 more minutes than usual, added to the simulator and network
allowances.

**The lease must be renewed during the start.** Today only a test's commands renew it, the sweep
covers only started sessions, and a start with an app can pass the 10-minute lease (a simulator's
allowances plus Appium's own install in `POST /session`). The Hub renews from the grant until the
session is active. A renewal that fails ends the create.

**A failed or timed-out start always sends `automation.stop`** when it carried an app (today only
when the start had a network channel), so the Node drops the fetch and the file.

### Audit

`app.install` with the app as target and `{packageId, sessionId, deviceId, udid, via:
'capability'}`: success once Appium's session exists, meaning the build was provided to it (with
`noReset`, Appium may not have installed anything), failure with the reason otherwise. Refusals
before a lease are audited as failures too. Never the URL or the Node's path.

## Protocol

`automation.start` gains an optional `app`, shaped as `app.install`'s params: `app_id`, `platform`,
`package_id`, `size_bytes`, `sha256`, `download {url, expires_at}`.
`AutomationStartResult` gains an optional `app {path}`. A Node that serves it lists
`automation.app` in `supported_commands`, and as a capability of each device it can do this for
(not a simulator without the install opt-in); the Hub sends `app` only to such a Node.

The usual procedure applies: schema, `proto:gen`, `crates/xenon-proto`, a fixture.

## Node

- Fetch with `apps.rs`'s `download` (size and SHA-256 checked, URL never logged), through its
  no-redirect client. The client, directory, `simulator_installs` and `baseline` live on `Apps`
  today; `Automation` has to share them, not build its own (a fresh client follows redirects).
- Fetch inside the start, once it is reserved (its ticket), so `automation.stop` and cleanup can
  cancel it, and after the wait for the grant, when a simulator's baseline exists. That wait can
  outlast the default 60 s of a signed URL, so the Hub signs this one URL for 600 s.
- Bound the fetch by the command's deadline, shorter than the Hub's timeout. `download`'s own
  limit grows with the size and can exceed it; a build too large for the time fails as
  `download_failed`.
- Check the lease token again after the fetch, before Appium starts.
- Apply `app.install`'s refusals: another platform, the farm's own ids, and on a simulator the
  opt-in, the baseline rule (after the grant's wait, when the baseline exists) and the wrong binary.
- Name the file from a hash of the command id, with the extension for its kind, in a directory
  created mode 0700. Never from a name the Hub or a user chose.
- Simulator: unpack with `sim_install` (every entry checked) and answer the `.app` directory.
  Appium never unpacks the zip itself.
- Keep the file until the session stops (a reset may read it again). The file is owned by the
  running session's record, so it is deleted on stop, on every failed or cancelled start and on
  cleanup. `lease.end` stops no automation itself; cleanup follows it. At Node start, empty the
  directory.
- Failures answer the command with `app.install`'s codes (`download_failed`, `platform_mismatch`,
  `protected_app`, ...), with no local path in the message; the Hub ends the session as failed and
  the test sees the message. Nothing starts Appium after a failed fetch. A failed fetch is the
  Node's failure, not the device's.

## Documentation

- ADR-0059 recording the choice and the reference rules.
- Feature catalogue: a new row APP-019, "Name a library app in session capabilities"; INT-019 notes
  the plugin's form is accepted.
- `docs/cli.md`: the CI example uses the reference in place of the install-then-test steps.
- `AGENTS.md` (App library), the Node README, `CHANGELOG.md`.

## Tests

- Unit: the parser, every spelling and refusal.
- Postgres with `FakeNode`: each refusal row above; team-hidden and other-organisation apps answer
  alike; the narrowed device choice; a client-sent `xenon:libraryApp` is ignored; the stored
  request, timeline and audit hold no URL or path; the reply shows the client's value; an older
  Node; an app deleted while queued; crash filing for a session naming only the reference; a
  profile with more than 64 devices; the lease renewed through a start longer than its TTL; stop
  sent after a timed-out start.
- Rust: wrong size or SHA-256, farm id, wrong platform, simulator rules, a stop during the fetch,
  the file removed on each way a session ends.
- Real devices, owed before this is called done: one run on an Android phone and one on an iPhone,
  with `noReset` and `fullReset`, and one large build to see the timing. A simulator run needs an
  opted-in Node.

**Premise checked (2026-12-06), before the Node work.** On the deployed Hub, `appium:app` set to
a file's absolute path on the Node's Mac started on a Galaxy S9+ (Android 10) and an iPhone18,2
(iOS 27.2.1, free team), each plain and with `appium:fullReset: true`. Appium's log shows it
installed that file in both iPhone sessions and the Android `fullReset` one; the Node logged no
capture warning. The My Demo App on Android also needs
`appium:appWaitActivity: com.saucelabs.mydemoapp.android.view.activities.*`: without it Appium
fails waiting for its splash activity.

## Left to the builder

- Method and type names, and where the fetch code is shared between `apps.rs` and
  `automation.rs`.
- Exact refusal wording and WebDriver error codes, following the neighbouring checks.
