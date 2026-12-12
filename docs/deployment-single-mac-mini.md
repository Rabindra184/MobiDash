# Deploy Xenon on one Mac mini

The simple setup: **one Mac mini runs the Hub and the Node, and the phones plug into it.** Add more
Mac minis (Nodes) later without changing the Hub. For hardening, SSO and an enterprise network, read
`docs/deployment-enterprise-mac-mini.md` after this.

> **Status.** Steps 1 to 4 were run on a MacBook (Colima, Docker Compose): the Hub came up healthy
> and an admin signed in. Later steps, and Colima starting by itself at login, have not been checked
> on a fresh Mac mini. If a step differs from what
> you see, fix this page.

## What you end up with

```
Mac mini
├── Hub + Postgres + MinIO   in containers (Colima + Docker Compose)   port 4723
└── Node                     native, started at login (launchd)       talks to the Hub on localhost
    └── phones on USB
```

The Node must run natively (a container cannot see USB phones). Everything else is containers.

## 1. Prepare the Mac (10 minutes)

1. Create a standard (non-admin) user, for example `xenon`. It runs everything below.
2. System Settings, Users & Groups: turn on **automatic login** for `xenon`. The Node is that user's
   login agent and the iOS capture helper needs a logged-in session, so the Mac must log in by
   itself after a restart. (macOS does not allow automatic login together with FileVault; keep the
   Mac in a locked room. See the enterprise guide, section 2.2.)
3. Keep it awake and bring it back after a power cut:

   ```bash
   sudo pmset -a sleep 0 disksleep 0 displaysleep 10 womp 1 autorestart 1
   ```

4. Turn the firewall on: System Settings, Network, Firewall.
5. Install the tools (as `xenon`): Homebrew, then

   ```bash
   brew install colima docker docker-compose docker-buildx git rust
   # brew prints how to make docker find the compose and buildx plugins; do that once.
   xcode-select --install      # Xcode command line tools; full Xcode is needed for iOS phones
   brew services start colima
   ```

## 2. Get the code

```bash
git clone <your repository URL> ~/xenon-lab && cd ~/xenon-lab
git checkout <the release tag or commit you were told to deploy>
```

## 3. Start the Hub

The repository's `docker/docker-compose.yml` runs the Hub, Postgres and MinIO on one machine. Its
defaults are for development only, so give it real secrets in a file that only you can read:

```bash
umask 077
cat > docker/.env <<EOF
DB_PASSWORD=$(openssl rand -base64 32 | tr -d '=+/')
XENON_API_KEY=$(openssl rand -hex 32)
MINIO_ROOT_PASSWORD=$(openssl rand -base64 32 | tr -d '=+/')
MINIO_KMS_SECRET_KEY=xenon-key:$(head -c32 /dev/urandom | base64)
XENON_S3_PUBLIC_ENDPOINT=http://<the Mac mini's address>:9000
NODE_ENV=production
XENON_SECRETS_KEY=$(openssl rand -hex 32)
XENON_STREAM_TOKEN_SECRET=$(openssl rand -hex 32)
XENON_PUBLIC_URL=http://<the Mac mini's address>:4723
XENON_HUB_IMAGE=xenon/hub:latest
EOF
docker compose -f docker/docker-compose.yml --env-file docker/.env build \
  --build-arg APT_REFRESH="$(date -u +%F)"
docker compose -f docker/docker-compose.yml --env-file docker/.env up -d
docker compose -f docker/docker-compose.yml logs -f xenon     # wait until it is listening
```

Notes:

- `XENON_HUB_IMAGE` names the image built here. Without it the compose file runs the published
  one, not your checkout. (To run a published release instead of building, use
  `scripts/install-hub.sh`; see the README.)
- There is no Node token to set: the Hub always accepts Nodes, and each Node enrolls with a
  single-use token you create in the dashboard (step 5).
- `XENON_S3_PUBLIC_ENDPOINT` is where phones' recordings, logs and app builds are uploaded and
  downloaded from. Use the Mac mini's name or address, reachable from the Node (the same Mac) and from
  people's browsers.
- `XENON_SECRETS_KEY` seals the AI keys, SSO secrets and two-step sign-in factors the Hub stores;
  `XENON_STREAM_TOKEN_SECRET` signs share links and WebDriver tokens (unset, they end at every
  restart). Losing the first makes those stored secrets unreadable, so keep it with the file.
  Add `XENON_WEBHOOK_ALLOW_PRIVATE=1` only if a webhook target is on your own network: it lets any
  webhook an admin creates reach loopback and private addresses. A receiver on this same Mac must
  be addressed as `http://host.docker.internal:<port>/`: the Hub runs in a container, which cannot resolve the
  Mac's `.local` name (on the 2026-12 run a webhook to it never arrived; `host.docker.internal`
  delivered at once). `NODE_ENV=production` turns the open development mode off.
  `XENON_PUBLIC_URL` is the address people type, and the base of invitation, reset and share links.
  The compose file passes all five to the Hub.
- `APT_REFRESH` makes the build take Debian's security fixes as of today instead of reusing an
  older cached layer. Pass it again whenever you rebuild the Hub to upgrade it.
- Check the Hub with `curl http://<the Mac mini's address>:4723/xenon/health` (answers
  `{"status":"ok",...}`) and MinIO with `curl http://<the Mac mini's address>:9000/minio/health/live`.
- Keep `docker/.env` and the `MINIO_KMS_SECRET_KEY` somewhere safe. Without that key the stored
  artifacts cannot be read.

## 4. Create the first administrator

```bash
docker compose -f docker/docker-compose.yml exec xenon \
  node packages/hub/dist/index.js admin create-user \
  --email you@example.com --org org_default --role org_admin --platform-admin
# it asks for a password: at least 12 characters (a shorter one is refused); use a long passphrase
```

To create the admin from a script (no terminal on the container's input), read the password into
your shell without echo and pass the variable through. `-e XENON_ADMIN_PASSWORD` forwards nothing
unless the variable is set in the calling shell:

```bash
read -rs XENON_ADMIN_PASSWORD && export XENON_ADMIN_PASSWORD
docker compose -f docker/docker-compose.yml exec -T -e XENON_ADMIN_PASSWORD xenon \
  node packages/hub/dist/index.js admin create-user \
  --email you@example.com --org org_default --role org_admin --platform-admin < /dev/null
unset XENON_ADMIN_PASSWORD
```

The 12-character minimum applies. Never type the password on the command line itself (for example
`XENON_ADMIN_PASSWORD=... docker compose ...`): it would land in your shell history.

Open `http://<the Mac mini's address>:4723/xenon/` and sign in. Keep `XENON_API_KEY` in
`docker/.env`: the compose file requires it, and it is your way back in if every admin password is
lost, so treat it like a root password (the file stays mode 0600; never paste it anywhere).

## 5. Start the Node on the same Mac

1. In the dashboard, open **Nodes** and create an enrollment token. Save it in a file only you can
   read, for example `~/enroll.token`. (A token works once, for an hour.)
2. Install Appium and its two drivers first. The Node starts Appium itself for `/wd/hub` sessions:

   ```bash
   npm i -g appium
   appium driver install uiautomator2    # Android
   appium driver install xcuitest        # iPhone
   appium driver list --installed
   ```

   The service's `PATH` is fixed when the installer runs (see item 5 below), so installing Appium or
   repairing `node` after the install means running the installer again (`--upgrade`).

   For Android, run the installer from a shell where `ANDROID_HOME` (or `ANDROID_SDK_ROOT`) and
   `JAVA_HOME` are set: it copies them into the service, and warns when the SDK variable is missing.
   Without them every Android Appium session fails with "Neither ANDROID_HOME nor ANDROID_SDK_ROOT
   environment variable was exported" (the first 2026-12 run did). Typical values on a Mac:

   ```bash
   export ANDROID_HOME="$HOME/Library/Android/sdk"
   export JAVA_HOME="$(/usr/libexec/java_home)"
   ```

3. For iPhone WebDriver sessions, build WebDriverAgent. It prints the `.xctestrun` path that the
   install command in step 4 passes as `XENON_IOS_WDA_XCTESTRUN` (without it iOS sessions are
   refused):

   ```bash
   native/ios-wda/build.sh        # needs Xcode and a signing team
   ```

   On the 2026-12 run this built without the phone attached. A free team's profile expires after
   seven days.

   A free team also limits each iPhone to **three** apps it signed, and WebDriverAgent and the input
   runner take two of them. Your own test app needs the third: remove any other free-team app (an
   old Xcode sample, say) from the phone first, or its install fails with "maximum number of
   installed apps using a free developer profile". A build re-signed for the lab needs a bundle id
   of its own (the publisher's is registered to their team), and not one starting `dev.xenon.`,
   which the app library refuses as Xenon's own.

4. Build and install the Node:

   ```bash
   cargo build --release -p xenon-node
   native/ios-capture/build-app.sh          # only if you will use iPhones
   bash scripts/install-node.sh \
     --binary target/release/xenon-node \
     --capture-app native/ios-capture/build/XenonCapture.app \
     --hub-url http://localhost:4723 \
     --enrollment-token-file ~/enroll.token \
     --env XENON_IOS_WDA_XCTESTRUN=<the path step 3 printed>    # iPhones only
   rm -P ~/enroll.token
   ```

   Run it as `xenon`, not with `sudo`. Add `--dry-run` first to see what it would do. More detail in
   `docs/node-install.md`. (The 2026-12 run used the Mac's `.local` URL for `--hub-url`; `localhost`
   is fine when the Hub is on the same Mac.)

5. Check what the service will find. The installer builds the service's `PATH` as
   `/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin` followed by the `PATH` of the shell that
   ran the installer, captured at install time and written into `~/.xenon/bin/xenon-node-service`.
   Homebrew's `node` therefore always comes first, and Appium's `#!/usr/bin/env node` uses it
   whenever it exists. A later `nvm use` or a changed npm prefix does not reach the service until
   the installer runs again (`--upgrade`). Check with that same `PATH`:

   ```bash
   P=$(grep '^PATH=' ~/.xenon/bin/xenon-node-service | sed "s/^PATH='//;s/'\$//")
   env -i PATH="$P" HOME="$HOME" sh -c 'command -v appium adb; node -v; appium --version'
   ```

   On the 2026-12 run a Homebrew `node@24` left behind by an updated `simdjson` aborted here with
   "Library not loaded", although the shell's own nvm Node worked, so Appium could not have
   started under the service. `brew reinstall node@24` fixed it (Appium 3.1.1 then ran with the
   service-style `PATH`).

   To pin Appium instead, pass `--env XENON_APPIUM=<absolute path to appium or a wrapper>`. The
   path alone does not change which `node` the shebang finds; a wrapper that `exec`s a chosen
   `node` with Appium's `index.js` does.

6. The first iPhone stream asks for camera permission at the Mac: allow it once.
7. Plug in a phone (Android: allow USB debugging; iPhone: trust the Mac and enable Developer Mode).
   It appears under **Devices**.

Because the Node and the Hub are on the same Mac, the Node talks to the Hub over `localhost`, so
nothing leaves the machine.

## 6. Check it works

- **Nodes** shows your Mac `ONLINE`, and **Devices** lists the phone.
- Start a test session on the phone, watch its screen, end it: the device returns to `AVAILABLE`.
  Watch it from the Mac mini itself, at `http://localhost:4723/xenon/`: see the note on live
  screens below.
- Restart the Mac with nobody at it: the Hub comes back (if Colima was installed with Homebrew and
  `brew services start colima` was run in step 1, it starts at login) and so does the Node. If the phone stays offline, check that automatic login is on.

## 7. Back up

Run `scripts/backup/xenon-backup.sh` every hour so a broken disk costs at most an hour of history.
`docs/backup-and-restore.md` has the launchd agent to copy, the restore steps and what to keep
with the backups (above all `docker/.env`):

```bash
scripts/backup/xenon-backup.sh --dir ~/backups/xenon \
  --compose docker/docker-compose.yml --env-file docker/.env
```

Copy `~/backups/xenon` to another machine or a cloud store, and keep `docker/.env` in your password
manager (the notes in step 3 say why): without its `MINIO_KMS_SECRET_KEY` the stored artifacts
cannot be read.

## On one person's Mac

Everything above also works on a laptop or desktop you use yourself, with these differences:

- **Your own account.** There is no `xenon` user: run every command as yourself. The Node then runs
  in your login session, so you must be logged in for it to run.
- **Quit other Appium servers on port 4723.** The Hub listens there. If something else holds it
  (`lsof -nP -iTCP:4723 -sTCP:LISTEN`), quit that app first; do not change the Hub's port.
- **Personal phones: keep their apps.** Ending a lease otherwise clears the data of every third-party
  app. Install the Node with that setting, which the installer takes as a repeatable `--env`
  (step 5): add `--env 'XENON_CLEANUP_KEEP=*'` to the `scripts/install-node.sh` command (see
  `docs/node-install.md`). Quote the value so your shell does not expand the `*`.
- **Skip the reboot check.** Automatic login, `pmset` and the "restart the Mac with nobody at it" test
  in step 6 are for an unattended Mac mini and do not apply. Whether the Hub comes back after a restart
  depends on Colima starting at login: that works with `brew services start colima` only if Colima
  came from Homebrew, and it has not been checked on this setup. If Colima does not start, run
  `colima start` and then `docker compose -f docker/docker-compose.yml up -d`.
- **Use the Mac's `.local` name** (System Settings, General, Sharing) as `<the Mac mini's address>`
  everywhere, including `XENON_S3_PUBLIC_ENDPOINT` and `XENON_PUBLIC_URL`, so the address stays
  valid when the IP changes.

## Later: add more Mac minis

On each new Mac: do step 1 (without Docker), step 5 with `--hub-url http://<the Hub Mac's address>:4723`
and a new enrollment token. Nothing changes on the Hub. When Nodes live on other machines, put the
Node connections on the Hub's mutual-TLS port (enterprise guide, section 6) instead of plain HTTP.

## When you need more than this

| You want                                 | Read                                                           |
| ---------------------------------------- | -------------------------------------------------------------- |
| HTTPS for the dashboard, a reverse proxy | enterprise guide, sections 3 and 5                             |
| Sign-in with Microsoft Entra             | enterprise guide, section 8.1; `docs/sso-manual-acceptance.md` |
| The Hub on its own server, Nodes on Macs | enterprise guide, section 1 (topology A)                       |
| Restoring a backup                       | `docs/backup-and-restore.md`                                   |
| Monitoring, upgrades                     | enterprise guide, section 11                                   |

Until you add HTTPS, keep the Mac mini on a trusted network: the dashboard and API are plain HTTP on
port 4723, and sign-ins and API keys cross the network unencrypted.

Live screens need HTTPS or `localhost`. Browsers decode the phones' screens with WebCodecs, which
they offer only to secure pages: HTTPS, or `localhost` on the Hub's own machine. Over plain HTTP at
the Mac mini's network address, Remote control, Live devices and share links show no picture in any
browser. The page says so, and names the address to use instead. Share links are built from
`XENON_PUBLIC_URL`, so with an `http://` address they show no picture for the person you send them
to. Two more things need HTTPS or `localhost` for the same reason: uploading an app to the
library (the browser hashes it with `crypto.subtle`) and the Copy buttons (the clipboard API).
The rest of the dashboard works over plain HTTP. Seen on the 2026-12-05 run with Chrome
156: no picture at `http://<mac>.local:4723`, about 41 fps at `http://localhost:4723`.
