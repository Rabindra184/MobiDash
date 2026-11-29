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
sudo bash scripts/install-node.sh --binary target/release/xenon-node --hub-url http://hub.lab:4723   # Linux
native/ios-capture/build-app.sh   # macOS, then:
bash scripts/install-node.sh --binary target/release/xenon-node \
  --capture-app native/ios-capture/build/XenonCapture.app --hub-url http://hub.lab:4723
```

You can also copy a release archive across and pass `--archive`.

The repository is private, so the one-liner needs GitHub access. Sign in with `gh auth login`
first; the installer then fetches the release with `gh`. Or copy the script and archive across
yourself and pass `--archive`.

**Linux** (systemd; run as root):

```bash
gh api -H 'Accept: application/vnd.github.raw' repos/Rabindra184/MobiDash/contents/scripts/install-node.sh | sudo bash -s -- --hub-url http://hub.lab:4723
```

**macOS** (as the user who will be logged in at the Mac, **not** with sudo):

```bash
gh api -H 'Accept: application/vnd.github.raw' repos/Rabindra184/MobiDash/contents/scripts/install-node.sh | bash -s -- --hub-url http://hub.lab:4723
```

Both commands prompt for the token, with input hidden. To install without a terminal, run the
script from a file and pass `--enrollment-token-file FILE`. `--enrollment-token-file -` reads the
token from stdin, which also only works when the script runs from a file: when the script is piped
into `bash`, stdin is the script.

The installer:

1. Downloads `xenon-node-<platform>.tar.gz` for this machine and checks it against `SHA256SUMS`.
   `--version vX.Y.Z` picks a release (default: latest). `--archive FILE` uses a local archive, and
   `--binary target/release/xenon-node` uses a local build.
2. Installs `adb`, plus `libimobiledevice` and `ideviceinstaller` on macOS (Homebrew; iOS cleanup
   needs `ideviceinstaller`, ADR-0013). `--no-deps` skips this step.
3. Writes the settings to a file that is mode 0600: `/etc/xenon/xenon-node.env` (owned by root) on
   Linux, `~/.xenon/node.env` on macOS.
4. Registers the service and starts it.

To see what an install would do first, add `--dry-run`. It checks the options, then prints the
paths, the packages it would install and every file it would write (the settings file with the
token shown as `<redacted>`, the unit or plist, the wrapper). It downloads nothing, changes
nothing, never prompts, and needs neither root nor sudo. `--dry-run --uninstall` lists what would
be removed.

Other settings go in with `--env KEY=VALUE`, which takes `XENON_*` or `RUST_LOG` and can be
repeated, for example `--env XENON_HEALTH_INTERVAL_S=120`. Do not use it
for secrets. The settings are the variables listed in `crates/xenon-node/src/main.rs` and the
Node README.

### The Node's identity

The name defaults to the host name (the stable `LocalHostName` on macOS). If the machine already
has exactly one credential file, `~/.xenon/node-<name>.json`, the installer reuses that name
instead, so a Node first run by hand keeps its identity. `--name` overrides both. The name and
the credential path (`XENON_NODE_STATE`) go in the config, so a later host-name change does not
create a new Node.

## What gets installed

|             | Linux                                                                              | macOS                                                      |
| ----------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Service     | `/etc/systemd/system/xenon-node.service`                                           | `~/Library/LaunchAgents/dev.xenon.node.plist`              |
| Runs as     | system user `xenon` (`--user NAME` for another)                                    | the user who ran the installer, in their login session     |
| Binary      | `/usr/local/bin/xenon-node`                                                        | `~/.xenon/bin/xenon-node`, started by `xenon-node-service` |
| Settings    | `/etc/xenon/xenon-node.env` (0600 root)                                            | `~/.xenon/node.env` (0600)                                 |
| Credential  | `/var/lib/xenon-node/node-<name>.json` (directory 0700)                            | `~/.xenon/node-<name>.json`                                |
| Logs        | `journalctl -u xenon-node -f`                                                      | `~/.xenon/logs/node.log` (rotated at 50 MB, one kept)      |
| USB access  | `/etc/udev/rules.d/51-xenon-adb.rules` (adb interfaces → the service user's group) | n/a                                                        |
| iOS helpers | n/a                                                                                | `~/.xenon/XenonCapture.app`                                |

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

## Upgrade

Running the installer again upgrades the Node. For an upgrade with no prompts, run the same
one-liner with `--upgrade`, or use the copy of `install-node.sh` that comes in every release
archive:

```bash
gh api -H 'Accept: application/vnd.github.raw' repos/Rabindra184/MobiDash/contents/scripts/install-node.sh | sudo bash -s -- --upgrade
sudo bash install-node.sh --upgrade --version v0.3.0   # from a copy; drop sudo on macOS
```

An upgrade replaces the binary and helpers and restarts the service. It keeps the settings
(change one by passing its flag again), and it never touches the credential.

## Uninstall

```bash
gh api -H 'Accept: application/vnd.github.raw' repos/Rabindra184/MobiDash/contents/scripts/install-node.sh | sudo bash -s -- --uninstall
```

On macOS, drop `sudo`.

This removes the service, the binary, the helpers and the settings file, which holds the token.
It keeps the credential and the Node's certificate and key, so installing again later reconnects as
the same Node without a token.
On Linux it also keeps the `xenon` user. `--uninstall --purge` also deletes the credential, the
certificate and key, and the logs. The Node then needs a new enrollment token, and its old record stays on the Hub.

## Release archives

`.github/workflows/release.yml` builds these assets for every `v*` tag with
`scripts/package-node.sh` and attaches them to the GitHub release. Their names are the contract
with the installer:

| Asset                               | Contents                                                                           |
| ----------------------------------- | ---------------------------------------------------------------------------------- |
| `xenon-node-linux-x86_64.tar.gz`    | `xenon-node` (static musl), `install-node.sh`, `VERSION`                           |
| `xenon-node-linux-aarch64.tar.gz`   | the same, for arm64                                                                |
| `xenon-node-macos-universal.tar.gz` | `xenon-node` and `XenonCapture.app` (arm64 + x86_64), `install-node.sh`, `VERSION` |
| `SHA256SUMS`                        | checksums of the archives                                                          |

To build one locally, run `scripts/package-node.sh linux-x86_64` (or `macos-universal` on a Mac). A
Linux archive needs the musl target: `rustup target add x86_64-unknown-linux-musl`, plus
`musl-tools`.

## Testing the installer

Three tests, all in CI:

- `scripts/test-install-node-dry-run.sh` runs anywhere, with no root and no build. It renders both
  platforms' files through `--dry-run` (with `XENON_INSTALL_OS=linux|macos`, which only works with
  `--dry-run`), and checks the unit and plist restart on failure, the plist holds no settings, the
  wrapper is valid `sh`, the token is redacted, and nothing is created.
- `scripts/test-install-node-macos.sh` (macOS) runs the real installer with `HOME` set to a
  temporary directory, a launchd label unique to the run, `--no-start` and `--no-deps`, so it is
  safe on a developer's Mac. It checks file modes, `plutil -lint`, that the wrapper starts the Node
  with the settings exported and without logging the token, that a second run changes nothing,
  upgrade, uninstall (identity kept), reinstall without a token, and purge. It cannot check launchd
  itself starting the agent.
- `scripts/test-install-node.sh <linux archive>` boots systemd in a privileged container. It checks
  install, the unit (`systemd-analyze verify`), the file modes, a restart after SIGKILL, that the
  token does not appear in the journal, upgrade, uninstall (the credential is kept), reinstall
  without a token, and purge. CI runs it on every pull request (the `node-installer` job). No Hub
  is involved: the Node points at a closed port and keeps retrying.

Not yet verified:

- that the Node comes back after a real reboot (on Linux the container test restarts systemd, which
  is the closest stand-in; on macOS it also depends on automatic login);
- launchd loading and restarting the agent (`launchctl bootstrap`, `KeepAlive`); the macOS test
  deliberately registers nothing;
- a clean Mac, and the Homebrew dependency step;
- a clean Linux virtual machine or bare-metal host (only the Ubuntu 24.04 container);
- the tag-triggered release jobs, including the cross-linked `linux-aarch64` build;
- downloading through `gh` under `sudo` from the private repository;
- Android devices over USB as the `xenon` user through the udev rule;
- an iOS stream and its camera prompt from the Node when launchd starts it;
- enrollment against a real Hub through an installed service (the Node's own mutual-TLS enrollment
  is tested by the Hub's `node-mtls.pg.spec.ts`, not through the installer).
