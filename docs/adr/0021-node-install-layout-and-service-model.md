# ADR-0021: Node install layout and service model

- Status: Accepted (2026-11-23); amended 2026-11-30 (the Android agent in the archive, XEN-133)
- Task: XEN-035 (NOD-001)
- Relates to: ADR-0006 (iOS capture needs a logged-in session), ADR-0007 (input runner),
  ADR-0013 (cleanup needs `ideviceinstaller`), ADR-0016 (Node key and certificate beside the state)

## Context

A Node used to be started by hand (`XENON_HUB_URL=... XENON_ENROLLMENT_TOKEN=... xenon-node`).
A lab needs it installed in one command, restarted when it fails, back after a reboot, and
upgradable without losing its identity. `scripts/install-node.sh` grew to do that over several
changes (the original installer, XEN-110, XEN-066) without its decisions being written down. This
ADR records them.

Constraints:

- The iOS capture helper gets camera (CoreMediaIO) permission only inside a logged-in GUI session
  (ADR-0006). A process launchd starts outside that session cannot stream an iPhone.
- The enrollment token is a secret: single-use per organisation, or the Hub's shared
  `XENON_NODE_TOKEN`. The Node keeps reading it after enrollment, to re-enroll when the Hub
  rejects its stored credential (`hub.rs`).
- The Node's identity is its state file plus the key and certificate beside it (ADR-0016). Losing
  them means a new token and a new Node record on the Hub.
- The iOS input runner is built from a WebDriverAgent fork and signed by the lab's own Apple team
  (ADR-0007). Xenon cannot ship a signed build of it.
- The script must run under macOS's `/bin/bash` 3.2 and on plain Linux with no extra tools.

## Decision

### macOS: a per-user launchd agent, never root

- The service is a **LaunchAgent of the user who runs the installer**
  (`~/Library/LaunchAgents/dev.xenon.node.plist`, `LimitLoadToSessionType` `Aqua`), loaded into
  `gui/<uid>`. The installer refuses to run as root on macOS.
- Everything lives under **`~/.xenon`** (mode 0700): `bin/xenon-node`, `bin/xenon-node-service` (a
  wrapper), `node.env`, `XenonCapture.app`, `logs/node.log`, and the Node's state, key and
  certificate. `~/.xenon/node-<name>.json` is where a hand-started Node already kept its
  credential, so an install adopts an existing identity rather than making a new one.
- launchd plists are world-readable, so **the plist holds no settings**. It starts the wrapper,
  which sources `node.env`, sets `PATH` (Homebrew prefixes plus the installer's `PATH`, because
  launchd starts agents with a minimal one), writes to the log, and `exec`s the Node.
- Restarts: `KeepAlive` → `SuccessfulExit` false, `ThrottleInterval` 10. A crash or a non-zero exit
  restarts the Node; a clean stop leaves it stopped.
- **Surviving a reboot needs automatic login** for that user. The installer checks
  `autoLoginUser` and says so. It never changes that setting, because that is a security decision
  for the lab's owner.

### Linux: a systemd system service as a dedicated user

- `/etc/systemd/system/xenon-node.service`, enabled for `multi-user.target`, `Restart=on-failure`
  (`RestartSec=5`), running as the system user **`xenon`** (`--user` for another). The installer
  must run as root.
- Binary `/usr/local/bin/xenon-node`. State in `/var/lib/xenon-node` (0700, owned by the service
  user, also its `HOME`, so it has its own adb key). Settings in `/etc/xenon/xenon-node.env`, mode
  0600 owned by root, read by systemd itself through `EnvironmentFile=`, so the service user cannot
  read the token back from disk.
- A udev rule (`/etc/udev/rules.d/51-xenon-adb.rules`) gives the adb USB interface class to the
  service user's group. Hardening: `NoNewPrivileges`, `ProtectSystem=full`, `ProtectHome`,
  `PrivateTmp`, with `ReadWritePaths` for the state directory only.

### The token

- It is read from a file, stdin, or a hidden prompt, **never from the command line**
  (`--enrollment-token` is refused), and written only to the 0600 settings file, with the `printf`
  builtin so it never appears in a process's arguments. It stays out of the unit, the plist, the
  wrapper and every log. `--dry-run` prints it as `<redacted>`.
- It is kept after enrollment, because the Node uses it to re-enroll after a rejected credential.
  Uninstalling removes the settings file, and with it the token.

### Idempotence, upgrade and uninstall

- Running the installer again is an upgrade: the binary is replaced atomically (write beside,
  then `mv`) and the capture helper is copied beside the old one before it is swapped in; settings are kept unless a flag sets them again, and earlier `--env`
  settings are carried over. The state file, key and certificate are never written by the
  installer.
- `--uninstall` removes the service, binaries, helpers and settings and **keeps the identity**, so
  reinstalling reconnects as the same Node without a token. `--uninstall --purge` also deletes the
  identity and the logs.
- `--dry-run` resolves and checks every option, then prints the plan and the files it would write.
  It downloads, installs and prompts for nothing.

### Helpers

- The macOS release archive bundles `XenonCapture.app` (universal, ad-hoc signed). The input
  runner is **not bundled**: the operator builds and signs it (`native/ios-input-runner/build.sh`)
  and passes `--ios-input-xctestrun`. Until then iOS streams are view-only. `--codesign-identity`
  signs the capture helper on the Node's Mac so its camera permission survives upgrades
  (ADR-0022).
- `adb`, plus `libimobiledevice` and `ideviceinstaller` on macOS, come from the system package
  manager or Homebrew (`--no-deps` skips them). Appium is the operator's to install.

### Release contract

- Assets are named `xenon-node-<platform>.tar.gz` (`linux-x86_64`, `linux-aarch64`,
  `macos-universal`) with a `SHA256SUMS` beside them, built by `scripts/package-node.sh` in
  `release.yml`. The installer checks the checksum before it changes anything.
- Inside, everything is under `xenon-node-<platform>/`: `xenon-node`, `install-node.sh`,
  `VERSION`, `XenonCapture.app` (macOS) and `android-agent/agent-debug.apk` with
  `android-agent/agent-debug-androidTest.apk` (below). The installer reads these paths, so they
  are part of the contract too.

### Amendment (2026-11-30): the Android agent ships with the Node

On-phone network shaping (ADR-0049) runs in the Xenon Android agent, which the Node installs on a
phone at first use from `XENON_ANDROID_AGENT`. A Node with no agent APKs advertises no shaping
for real phones, so without them in the archive the feature cannot be used from a release.

- `release.yml` builds the agent **once per release** (its own job: JDK 17, NDK 27.1.12297006,
  the Rust Android targets, `cargo-ndk` pinned) and attaches the two APKs to the release as
  `xenon-android-agent.apk` and `xenon-android-agent-test.apk`, checksummed in `SHA256SUMS`. Every
  platform's archive job downloads those same two files, so all archives carry one build with one
  signer. Before attaching them the job checks both ABIs carry `libxenon_shaper.so` and both APKs
  have the same signer.
- They stay the **debug build type**, under the names the Node looks for
  (`agent-debug*.apk`): the androidTest APK is built against debug only, and a renamed release
  variant would leave the Node finding nothing.
- **Signing.** With the `ANDROID_AGENT_KEYSTORE` secret (a base64 keystore, with
  `ANDROID_AGENT_KEYSTORE_PASSWORD`, `ANDROID_AGENT_KEY_ALIAS` and optionally
  `ANDROID_AGENT_KEY_PASSWORD`), both APKs are signed with that stable key
  (`XENON_AGENT_KEYSTORE` in `agent/build.gradle.kts`), so an upgraded agent installs over the
  old one. Without it the runner's throwaway debug key signs, which differs on every release; the
  Node then meets `INSTALL_FAILED_UPDATE_INCOMPATIBLE` at the first use after an upgrade,
  uninstalls Xenon's own two packages and installs again (`android_agent.rs`). Nothing is lost by
  that: VPN consent is granted per use and taken back afterwards.
- The installer puts them in **`~/.xenon/android-agent`** on macOS and
  **`/usr/local/share/xenon/android-agent`** on Linux (`$PREFIX/share/xenon/android-agent`), the
  directory created 0755 and the files 0644 so the `xenon` service user can read them (they hold
  nothing secret), swapped in whole like the capture helper, and sets
  `XENON_ANDROID_AGENT` to that directory. An operator's own `XENON_ANDROID_AGENT` (by `--env`,
  or kept from an earlier one) wins and is kept on upgrades. `--android-agent DIR` supplies them
  for a `--binary` install. An archive without `android-agent/` still installs; the dry run says
  real phones get no shaping. Uninstall removes the directory.

## Alternatives considered

- **A macOS LaunchDaemon (system-wide, at boot).** It would survive a reboot without automatic
  login, but the capture helper would get no camera permission outside a GUI session, so iOS would
  not stream. Android-only Macs could use one. Not offered, to keep one macOS path.
- **A systemd user service on Linux.** It runs only while the user is logged in (or with
  lingering), and it puts the adb key and the token in a person's home directory. A system user is
  cleaner for a lab machine.
- **The token in the unit (`Environment=`) or in the plist.** Units are world-readable through
  `systemctl show`, and plists are world-readable, so neither was acceptable.
- **A package (`.deb`, `.rpm`, `.pkg`, Homebrew formula).** It fits the "one command" goal less well
  across distributions, and a `.pkg` installs as root, against the per-user agent. It may come later
  as a wrapper around the same layout.

## Consequences

- A Mac Node survives a reboot only with automatic login, which also leaves an unlocked session at
  the Mac. Labs must weigh that, and physically secure the machine.
- Moving a Mac Node to another user means uninstalling and installing as that user, and copying
  `~/.xenon/node-<name>.*` across if it should keep its identity.
- The path layout is now a contract: upgrades, uninstall and the docs depend on it. Changing it
  needs a migration in the installer.
