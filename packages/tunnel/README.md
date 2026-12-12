# xenon-tunnel

Lets the phones in your Xenon Appium sessions reach servers on your own network, such as a
staging backend behind your VPN or a server on `localhost` of your CI runner.
Design: `docs/adr/0025-private-network-tunnels.md`.

```bash
pnpm --filter @xenon-device-management/tunnel build
XENON_API_KEY=xk_... node packages/tunnel/dist/cli.js --hub https://hub.example.com \
  --allow staging.corp.example:443 --allow localhost:3000
```

It prints the tunnel's id and stays attached until you stop it (Ctrl-C), reconnecting if the
connection drops. Start your sessions with:

```json
{
  "platformName": "Android",
  "xenon:networkTunnel": "<id>",
  "xenon:networkPorts": [3000]
}
```

- `xenon:networkTunnel` makes the phone use the tunnel as its HTTP proxy. Hosts you did not
  `--allow` are refused on the phone while the session runs. Allow `*:*` to send all of its web
  traffic through your machine.
- `xenon:networkPorts` forwards the phone's `localhost:<port>` to your `localhost:<port>`. Each
  port must be allowed as `localhost:<port>`.
- `"xenon:networkProxy": false` forwards ports only.

Rules:

- Only you can attach to, or use, a tunnel you created; your org admins can close it. It expires
  after 24 hours by default (`--expires-in-minutes`, at most 7 days).
- The API key is read from `XENON_API_KEY`, never from the command line.
- The client dials only what `--allow` lists, whatever the Hub asks.
- Android only: iOS phones cannot be routed without MDM or a configuration profile.
- Use `--tunnel <id>` to attach to a tunnel you already created.
