#!/usr/bin/env node
/**
 * xenon-tunnel: serve hosts on your network to the phones of your Xenon Appium sessions.
 *
 *   XENON_API_KEY=xk_... xenon-tunnel --hub https://hub.example.com \
 *     --allow staging.corp:443 --allow localhost:3000 [--name ci-123] [--expires-in-minutes 120]
 *   XENON_API_KEY=xk_... xenon-tunnel --hub ... --tunnel <id> --allow ...   (attach to one you made)
 *
 * The key is read from XENON_API_KEY only, never from the command line (which other users of the
 * machine can read). Then start sessions with `xenon:networkTunnel: "<id>"` (and, for the phone's
 * localhost ports, `xenon:networkPorts: [3000]`). Stops with Ctrl-C.
 */
import { TunnelClient, TunnelRefused, parseHostRule, type HostRule } from './index';

interface Args {
  hub: string;
  tunnel?: string;
  name?: string;
  allow: string[];
  expiresInMinutes?: number;
  quiet: boolean;
}

function usage(message?: string): never {
  if (message) process.stderr.write(`xenon-tunnel: ${message}\n`);
  process.stderr.write(
    'usage: XENON_API_KEY=... xenon-tunnel --hub <url> --allow <host:port> [--allow ...] ' +
      '[--tunnel <id> | --name <name>] [--expires-in-minutes <n>] [--quiet]\n',
  );
  process.exit(2);
}

function parseArgs(argv: string[]): Args {
  const args: Args = { hub: '', allow: [], quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => argv[++i] ?? usage(`${flag} needs a value`);
    if (flag === '--hub') args.hub = value();
    else if (flag === '--tunnel') args.tunnel = value();
    else if (flag === '--name') args.name = value();
    else if (flag === '--allow') args.allow.push(value());
    else if (flag === '--expires-in-minutes') args.expiresInMinutes = Number(value());
    else if (flag === '--quiet') args.quiet = true;
    else if (flag === '--key' || flag.startsWith('--key=')) {
      usage('the API key is read from XENON_API_KEY, never from the command line');
    } else usage(`unknown argument ${flag}`);
  }
  if (!args.hub) usage('--hub is required');
  if (args.allow.length === 0) usage('at least one --allow host:port is required');
  return args;
}

async function createTunnel(args: Args, apiKey: string): Promise<string> {
  const res = await fetch(new URL('/xenon/api/v1/network-tunnels', args.hub), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Xenon-API-Key': apiKey },
    body: JSON.stringify({
      name: args.name ?? `xenon-tunnel ${new Date().toISOString()}`,
      hosts: args.allow,
      ...(args.expiresInMinutes ? { expiresInMinutes: args.expiresInMinutes } : {}),
    }),
  });
  const body: any = await res.json().catch(() => ({}));
  if (res.status !== 201) {
    throw new Error(`creating the tunnel failed: HTTP ${res.status} ${body?.error ?? ''}`);
  }
  return body.id;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = process.env.XENON_API_KEY;
  if (!apiKey) usage('set XENON_API_KEY');
  const allow: HostRule[] = args.allow.map(
    (entry) => parseHostRule(entry) ?? usage(`--allow ${entry} is not host:port`),
  );
  const log = (line: string) => {
    if (!args.quiet) process.stderr.write(`${new Date().toISOString()} ${line}\n`);
  };
  const tunnelId = args.tunnel ?? (await createTunnel(args, apiKey));
  process.stdout.write(`${tunnelId}\n`);
  log(`tunnel ${tunnelId}: sessions use "xenon:networkTunnel": "${tunnelId}"`);

  let stopping = false;
  let client: TunnelClient | null = null;
  const stop = () => {
    stopping = true;
    client?.close();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let delay = 1_000;
  while (!stopping) {
    client = new TunnelClient({ hubUrl: args.hub, tunnelId, apiKey, allow, log });
    try {
      await client.connect();
      log('attached to the Hub');
      delay = 1_000;
      await client.closed();
      if (!stopping) log('connection to the Hub lost; reconnecting');
    } catch (err) {
      if (err instanceof TunnelRefused) {
        process.stderr.write(`xenon-tunnel: ${err.message}\n`);
        process.exit(1);
      }
      log(`could not attach: ${(err as Error).message}; retrying in ${delay / 1000} s`);
    }
    if (stopping) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 30_000);
  }
}

main().catch((err) => {
  process.stderr.write(`xenon-tunnel: ${(err as Error).message}\n`);
  process.exit(1);
});
