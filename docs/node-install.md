# Installing a Node

`scripts/install-node.sh` installs the Rust Node agent (`crates/xenon-node`) on the Mac or Linux
machine the phones are plugged into, as a service that starts by itself (XEN-035, catalogue
NOD-001). Run it again to upgrade; `--uninstall` removes it. Where files go and why the service
runs per user on macOS but system-wide on Linux: ADR-0021.

## Before you start

- A Hub reachable from this machine. It always serves the Node channels: on its mutual-TLS Node
  listener when it has one (`XENON_NODE_TLS_PORT`, `XENON_NODE_TLS_CERT`, `XENON_NODE_TLS_KEY`),
  otherwise on its main port.
- An enrollment token. Normally an organisation admin issues a single-use one for their
  organisation (the dashboard's Nodes page, or `POST /xenon/api/v1/node-enrollment-tokens`; valid
  an hour by default), and the Node joins that organisation. If the Hub sets the shared `XENON_NODE_TOKEN`, that
  token also works and enrolls into the default organisation. Put the token in a file only you can read, or type it when the
  installer asks. The installer never takes it on the command line, so it stays out of shell
  history and `ps`. A single-use token works once: a Node whose credential is lost needs a new one.

### Mutual TLS

Point `--hub-url` at the Hub's Node listener with `https://` (for example
`https://hub.lab:4724`). On first start the Node makes its own key and self-signed certificate
beside its credential (`node-<name>.key.pem`, mode 0600, and `node-<name>.cert.pem`) and logs the
certificate's SHA-256. The Hub pins that certificate when the Node enrolls and accepts only it
afterwards, on every channel (ADR-0016). Keep the key with the credential: a Node that loses it
needs a new enrollment token.

The Node trusts the system's root certificates. If the Hub's server certificate comes from a
private CA, copy that CA's PEM to the Node and pass `--env XENON_HUB_CA_FILE=/path/to/ca.pem`.

The Node listener must be reached directly or through a TCP (layer-4) passthrough. A proxy that
terminates TLS removes the client certificate, and the Hub then refuses the Node.

A plain `http://` Hub URL still works against a Hub without the Node listener, with no client
certificate. Keep such a Node on the Hub's private network.

## Install

No release carries the Node archives until the first `v*` tag after this change runs the release
workflow. Until then, build the Node yourself and pass it in with `--binary`:

```bash
cargo build --release -p xenon-node
gradle -p native/android-agent assembleDebug assembleDebugAndroidTest   # needs cargo-ndk, see below
sudo bash scripts/install-node.sh --binary target/release/xenon-node \
  --android-agent native/android-agent/agent/build/outputs/apk --hub-url http://hub.lab:4723   # Linux
native/ios-capture/build-app.sh   # macOS, then:
bash scripts/install-node.sh --binary target/release/xenon-node \
  --capture-app native/ios-capture/build/XenonCapture.app \
  --android-agent native/android-agent/agent/build/outputs/apk --hub-url http://hub.lab:4723
```

Without `--android-agent` a `--binary` install has no Android agent, and the Node gives real
Android phones no on-phone network shaping (ADR-0049). Building the agent needs JDK 17, Gradle,
the Android SDK with NDK 27.1.12297006, the Rust targets `aarch64-linux-android` and
`x86_64-linux-android`, and `cargo install cargo-ndk --version =4.1.2`.

You can also copy a release archive across and pass `--archive`.

The repository is private, so the one-liner needs GitHub access. Sign in with `gh auth login`
first; the installer then fetches the release with `gh`. Or copy the script and archive across
yourself and pass `--archive`.

**Linux** (systemd; run as root):

```bash
gh api -H 'Accept: application/vnd.github.raw' repos/Rabindra184/xenon-lab/contents/scripts/install-node.sh | sudo bash -s -- --hub-url http://hub.lab:4723
```

**macOS** (as the user who will be logged in at the Mac, **not** with sudo):

```bash
gh api -H 'Accept: application/vnd.github.raw' repos/Rabindra184/xenon-lab/contents/scripts/install-node.sh | bash -s -- --hub-url http://hub.lab:4723
```

Both commands prompt for the token, with input hidden. To install without a terminal, run the
script from a file and pass `--enrollment-token-file FILE`. `--enrollment-token-file -` reads the
token from stdin, which also only works when the script runs from a file: when the script is piped
into `bash`, stdin is the script.

The installer:

1. Downloads `xenon-node-<platform>.tar.gz` for this machine and checks it against `SHA256SUMS`.
   `--version vX.Y.Z` picks a release (default: latest). `--archive FILE` uses a local archive, and
   `--binary target/release/xenon-node` uses a local build.
2. Installs the Xenon Android agent's two APKs from the archive and points `XENON_ANDROID_AGENT`
   at them; the Node installs the agent on a phone the first time it shapes that phone's network.
3. Installs `adb`, plus `libimobiledevice` and `ideviceinstaller` on macOS (Homebrew; iOS cleanup
   needs `ideviceinstaller`, ADR-0013). `--no-deps` skips this step.
4. Writes the settings to a file that is mode 0600: `/etc/xenon/xenon-node.env` (owned by root) on
   Linux, `~/.xenon/node.env` on macOS.
5. Registers the service and starts it.

To see what an install would do first, add `--dry-run`. It checks the options, then prints the
paths, the packages it would install and every file it would write (the settings file with the
token shown as `<redacted>`, the unit or plist, the wrapper). It downloads nothing, changes
nothing, never prompts, and needs neither root nor sudo. `--dry-run --uninstall` lists what would
be removed.

Other settings go in with `--env KEY=VALUE`, which takes `XENON_*`, `RUST_LOG`, `ANDROID_HOME`,
`ANDROID_SDK_ROOT` or `JAVA_HOME` (any other key is refused) and can be repeated, for example
`--env XENON_HEALTH_INTERVAL_S=120`. Do not use it for secrets. The settings are the variables listed in `crates/xenon-node/src/main.rs` and the
Node README.

### The Node's identity

The name defaults to the host name (the stable `LocalHostName` on macOS). If the machine already
has exactly one credential file, `~/.xenon/node-<name>.json` (under `--prefix` when given; the
Node's other `node-<name>.*.json` files do not count), the installer reuses that name instead, so a
Node first run by hand keeps its identity. A macOS install with `--prefix` looks only under the
prefix, so it does not take over a Node run by hand from `~/.xenon`. `--name` overrides both. The name and
the credential path (`XENON_NODE_STATE`) go in the config, so a later host-name change does not
create a new Node.

## What gets installed

|               | Linux                                                                              | macOS                                                      |
| ------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Service       | `/etc/systemd/system/xenon-node.service`                                           | `~/Library/LaunchAgents/dev.xenon.node.plist`              |
| Runs as       | system user `xenon` (`--user NAME` for another)                                    | the user who ran the installer, in their login session     |
| Binary        | `/usr/local/bin/xenon-node`                                                        | `~/.xenon/bin/xenon-node`, started by `xenon-node-service` |
| Settings      | `/etc/xenon/xenon-node.env` (0600 root)                                            | `~/.xenon/node.env` (0600)                                 |
| Credential    | `/var/lib/xenon-node/node-<name>.json` (directory 0700)                            | `~/.xenon/node-<name>.json` (under `--prefix` when given)  |
| Logs          | `journalctl -u xenon-node -f`                                                      | `~/.xenon/logs/node.log` (rotated at 50 MB, one kept)      |
| USB access    | `/etc/udev/rules.d/51-xenon-adb.rules` (adb interfaces → the service user's group) | n/a                                                        |
| iOS helpers   | n/a                                                                                | `~/.xenon/XenonCapture.app`                                |
| Android agent | `/usr/local/share/xenon/android-agent/` (0644 files, `XENON_ANDROID_AGENT`)        | `~/.xenon/android-agent/` (`XENON_ANDROID_AGENT`)          |

Restarts: systemd uses `Restart=on-failure`, and launchd uses `KeepAlive` with `SuccessfulExit`
false. Either way a crash or a non-zero exit brings the Node back within about 10 seconds. A clean
stop (SIGTERM) leaves it stopped. On SIGTERM the Node removes its scrcpy and Appium processes and
their adb forwards.

The token is kept out of the systemd unit, the launchd plist and every log. On Linux, systemd reads
the root-only settings file itself. On macOS, launchd plists are world-readable, so the plist only
starts `xenon-node-service`, which loads `node.env`.

### Linux notes

- The service user has its own adb key (`/var/lib/xenon-node/.android/adbkey`), so each phone asks
  once to allow USB debugging from it. To reuse a key the phones already trust, install with
  `--user <that user>`. The service still keeps its data in `/var/lib/xenon-node`, so copy that
  user's `~/.android/adbkey*` there.
- The unit sets `ProtectHome=yes`. An Appium installed under `/home` is then not visible to the
  service: install it system-wide (`npm i -g appium` as root) or point `XENON_APPIUM` elsewhere.
- In a container or chroot without systemd, the installer writes the unit but does not start it.

### macOS notes

- **Reboot.** A launchd agent starts when its user logs in. For the Node to come back after a
  reboot with nobody at the Mac, turn on automatic login for that user (System Settings → Users &
  Groups). The installer reminds you if it is off. A system daemon is not an option, because the
  capture helper needs a logged-in session to get camera permission (ADR-0006).
- **Installing over SSH.** It works if the user is also logged in at the Mac. If not, the agent is
  written and starts at the next login.
- **Camera prompt.** The first iOS stream shows a camera prompt that someone at the Mac must allow.
  The helper in the archive is signed ad hoc, so an upgrade that changes it prompts again. To stop
  that, pass `--codesign-identity auto`: the installer signs the helper with the Mac's Apple
  Development certificate (any Apple ID has one once Xcode is signed in and has built for a phone),
  and macOS then keeps the permission across upgrades. Expect one last prompt on the switch. The
  choice is remembered; `--codesign-identity -` goes back. Over SSH the keychain is locked and
  signing fails with a warning: run `security unlock-keychain` first, or install at the Mac.
- **iOS input.** The input runner cannot ship in the archive, because it is built from a
  WebDriverAgent fork and signed by your own Apple team. Build it with
  `native/ios-input-runner/build.sh`, then run the installer again with
  `--ios-input-xctestrun <file>`. Until then, iOS streams are view-only.
- **Weekly profiles on a free Apple team.** A free team's provisioning profiles last 7 days; when
  one runs out, iOS input and iOS WebDriver sessions stop working. Let the Node renew them: pass
  `--env XENON_IOS_RENEW_COMMAND="XENON_INPUT_RUNNER_SOURCE=<fork checkout> <repo>/native/ios-renew-runner.sh"`.
  The Node then rebuilds a runner when less than 48 hours are left on its profile
  (`XENON_IOS_RENEW_BEFORE_HOURS`), at a moment when no iOS stream or session is using it. The Mac
  needs to be online with Xcode signed in to the Apple ID. Details and limits: ADR-0022.
- The service starts with the installer's `PATH`, plus the Homebrew prefixes. This lets it find
  `adb`, `idevice_id` and `appium`. If you install those somewhere else later, run the installer
  again.
- Appium's Android driver needs `ANDROID_HOME` (or `ANDROID_SDK_ROOT`) and usually `JAVA_HOME`,
  which launchd does not pass on. On macOS the installer captures whichever of `ANDROID_HOME`,
  `ANDROID_SDK_ROOT` and `JAVA_HOME` are set in the shell you install from, like `PATH`, and the
  service wrapper exports them; `--dry-run` shows them. `--env ANDROID_HOME=...` (likewise the
  other two) sets one explicitly and wins over the captured value. Without them every Android
  session fails with "Neither ANDROID_HOME nor ANDROID_SDK_ROOT environment variable was exported".
  The installer warns when neither is set, and a re-run from a shell without them (an upgrade over
  SSH, say) drops the captured values: set them there too, or pass `--env`. A captured value with
  a quote, backslash or line break is skipped with a warning.
- The Linux service captures nothing: it runs as its own user under systemd. For Android sessions
  pass `--env ANDROID_HOME=/path/to/sdk` (and `--env JAVA_HOME=...`).

### The Android agent

On-phone network shaping (`4G`, `3G`, `Edge` on a real Android 10+ phone over USB, ADR-0049) runs
in the Xenon Android agent. Every release archive carries its two APKs, `agent-debug.apk` and
`agent-debug-androidTest.apk`; the installer puts them in the directory above and sets
`XENON_ANDROID_AGENT`. The Node installs them on a phone at the first shaping command for it, and
again whenever the APKs change.

- **Signing.** A release built with the repository's `ANDROID_AGENT_KEYSTORE` secret signs every
  agent with one stable key, and an upgrade installs over the old agent. Without that secret each
  release is signed by a different throwaway key, so after a Node upgrade the first shaping
  command on each phone uninstalls the old agent and installs the new one (a few seconds more,
  and Play Protect may ask again). Nothing else is lost: VPN consent is granted per use.
- **Your own build.** `--env XENON_ANDROID_AGENT=/path/to/apks` makes the Node use another
  directory; the installer keeps that setting on upgrades (it still refreshes its own copy) until
  you pass `--env XENON_ANDROID_AGENT=<the directory above>`. `--android-agent DIR` installs a
  local build into the installer's directory instead.
- A Node with no agent APKs works as before, but advertises no shaping for real phones; `--dry-run`
  says so.

## Upgrade

Running the installer again upgrades the Node. For an upgrade with no prompts, run the same
one-liner with `--upgrade`, or use the copy of `install-node.sh` that comes in every release
archive:

```bash
gh api -H 'Accept: application/vnd.github.raw' repos/Rabindra184/xenon-lab/contents/scripts/install-node.sh | sudo bash -s -- --upgrade
sudo bash install-node.sh --upgrade --version v0.3.0   # from a copy; drop sudo on macOS
```

An upgrade replaces the binary and helpers and restarts the service. It keeps the settings
(change one by passing its flag again), and it never touches the credential.

## Uninstall

```bash
gh api -H 'Accept: application/vnd.github.raw' repos/Rabindra184/xenon-lab/contents/scripts/install-node.sh | sudo bash -s -- --uninstall
```

On macOS, drop `sudo`.

This removes the service, the binary, the helpers and the settings file, which holds the token.
It keeps the credential and the Node's certificate and key, so installing again later reconnects as
the same Node without a token.
On Linux it also keeps the `xenon` user. `--uninstall --purge` also deletes the credential and
everything the Node kept beside it under the same name (`node-<name>.*`: its certificate and key,
the capture CA's key, cleanup records, and recordings and device logs not yet uploaded), and the
logs. Another Node's files in the same folder are left alone, even one whose name starts the
same way (`mac` beside `mac.local`). The Node then needs a new enrollment token, and its old record stays on the Hub.

## Release archives

`.github/workflows/release.yml` builds these assets for every `v*` tag with
`scripts/package-node.sh` and attaches them to the GitHub release. Their names are the contract
with the installer:

| Asset                               | Contents                                                                   |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `xenon-node-linux-x86_64.tar.gz`    | `xenon-node` (static musl), `android-agent/`, `install-node.sh`, `VERSION` |
| `xenon-node-linux-aarch64.tar.gz`   | the same, for arm64                                                        |
| `xenon-node-macos-universal.tar.gz` | the same, plus `XenonCapture.app`; `xenon-node` is arm64 + x86_64          |
| `xenon-android-agent.apk`           | the Android agent (`android-agent/agent-debug.apk` in every archive)       |
| `xenon-android-agent-test.apk`      | its instrumentation APK (`android-agent/agent-debug-androidTest.apk`)      |
| `SHA256SUMS`                        | checksums of the archives and the two APKs                                 |

Every archive holds its files under `xenon-node-<platform>/`; that layout is part of the contract
(ADR-0021). The agent is built once per release and the same two APKs go into every archive.

To build one locally, build the agent first (above), then run `scripts/package-node.sh linux-x86_64`
(or `macos-universal` on a Mac). Packaging takes the APKs from the repository's build output, or
from `XENON_ANDROID_AGENT_APKS=<dir>`, and fails without them; `XENON_ANDROID_AGENT_APKS=none`
packages an archive without the agent. A Linux archive needs the musl target:
`rustup target add x86_64-unknown-linux-musl`, plus `musl-tools`.

## Testing the installer

Three tests, all in CI:

- `scripts/test-install-node-dry-run.sh` runs anywhere, with no root and no build. It renders both
  platforms' files through `--dry-run` (with `XENON_INSTALL_OS=linux|macos`, which only works with
  `--dry-run`), and checks the unit and plist restart on failure, the plist holds no settings, the
  wrapper is valid `sh`, the token is redacted, and nothing is created. It also checks that a
  release install and a local archive with `android-agent/` set `XENON_ANDROID_AGENT`, that one
  without it says real phones get no shaping, and that `--android-agent` needs both APKs.
- `scripts/test-install-node-macos.sh` (macOS) runs the real installer with `HOME` set to a
  temporary directory, a launchd label unique to the run, `--no-start` and `--no-deps`, so it is
  safe on a developer's Mac. It checks file modes, `plutil -lint`, that the wrapper starts the Node
  with the settings exported and without logging the token, that a second run changes nothing,
  upgrade, uninstall (identity kept), reinstall without a token, and purge; and that the agent
  APKs are installed 0644, exported to the Node, kept on upgrade, and that an operator's own
  `XENON_ANDROID_AGENT` is kept. It cannot check launchd itself starting the agent.
- `scripts/test-install-node.sh <linux archive>` boots systemd in a privileged container. It checks
  install, the unit (`systemd-analyze verify`), the file modes, a restart after SIGKILL, that the
  token does not appear in the journal, upgrade, uninstall (the credential is kept), reinstall
  without a token, and purge; and that the `xenon` user can read the agent APKs and the running
  Node has `XENON_ANDROID_AGENT`. The archive must carry the agent; CI packages stand-in APKs,
  since the installer only copies them. CI runs it on every pull request (the `node-installer` job). No Hub
  is involved: the Node points at a closed port and keeps retrying.

Verified on a real Mac in the 2026-12 run (macOS, per-user LaunchAgent, a Hub in Docker on the
same Mac, one Android phone over USB): `launchctl bootstrap` loads the agent and starts the Node;
`kill -9` of its pid is followed by a new pid within 30 s (`KeepAlive`), the Node reconnecting
and reporting its phone again; enrollment with a single-use organisation token through the
installed service (the token is in `node.env` only, never in the Node's log); and Android over
USB seen by the Node started from launchd. The Hub's API, read as an organisation admin, listed
the Node online and the Android phone `CONNECTED` and `AVAILABLE`; the dashboard page itself was not
viewed. After `brew reinstall node@24`, Appium 3.1.1 ran with the service-style `PATH`.

The 2026-12-12 run installed v0.4.1 from the published release, as a stranger would (the README's
`curl … | bash` for the Hub and the Node, nothing signed in), beside an existing install with its
own `--prefix`, `--label` and `--name`. The Node started from launchd enrolled, Appium started
from the service, and a `/wd/hub` session on a Galaxy S9+ (Android 10) found, tapped and
screenshotted, with its timeline, video and logcat stored and cleanup returning the phone. That
Mac already had adb, the Android SDK, a JDK and Appium with its drivers, so what a bare machine
needs is not settled by it; the installer now warns about a missing UiAutomator2 or XCUITest driver.

Not yet verified (not settled by the 2026-12 run unless the reason says otherwise):

- that the Node comes back after a real reboot: not settled by the 2026-12 run, the Mac was not
  restarted (on Linux the container test restarts systemd, which is the closest stand-in; on macOS
  it also depends on automatic login);
- a dedicated service user on macOS: not settled by the 2026-12 run, which used the laptop owner's
  own account;
- a clean Mac, and the Homebrew dependency step: not settled by the 2026-12 run, the Mac already
  had every tool;
- a clean Linux virtual machine or bare-metal host (only the Ubuntu 24.04 container): not settled
  by the 2026-12 run, which was a Mac;
- the tag-triggered release jobs, including the cross-linked `linux-aarch64` build and the
  `android-agent` job (its signing with and without `ANDROID_AGENT_KEYSTORE`, the release-asset
  hand-off to the archive jobs): not settled by the 2026-12 run, which installed a locally built
  binary;
- downloading through `gh` under `sudo` from the private repository: not settled by the 2026-12
  run, no download was made;
- Android devices over USB as the `xenon` user through the udev rule: Linux only, not settled by
  the 2026-12 run;
- an iOS stream and its camera prompt from the Node when launchd starts it: not settled yet, it
  waits for the iPhone run of the same acceptance work.
