/**
 * Load and soak run against a Hub this process starts itself, on a schema it creates and drops,
 * with fake Nodes (docs/load-testing.md). It takes no Hub address on purpose: it cannot be pointed
 * at a lab that is in use.
 */
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { ALL_COMMANDS, FakeNode } from '../support/FakeNode';
import { createTestDb } from '../support/testDb';
import { Holders, latency, problems, type LoadReport } from './report';

export interface LoadOptions {
  /** How to start the Hub, e.g. `[node, dist/index.js]`. */
  hubCommand: string[];
  seconds: number;
  nodes: number;
  devicesPerNode: number;
  /** Clients asking for a device at once; more than there are devices makes a queue. */
  clients: number;
  /** Drop one Node's connection this often and bring it back; 0 never. */
  churnSeconds?: number;
  log?: (line: string) => void;
}

const WAIT_MS = 10_000;
const SETTLE_LIMIT_MS = 60_000;
const OK = [200, 204];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const between = (low: number, high: number) => low + Math.random() * (high - low);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** One fake Node with its devices, heartbeating until stopped. */
class LabNode {
  private node!: FakeNode;
  private beat: NodeJS.Timeout | null = null;

  constructor(
    private readonly url: string,
    private readonly name: string,
    private readonly udids: string[],
  ) {}

  async start(enrollmentToken: string): Promise<void> {
    this.node = new FakeNode(this.url);
    const welcome = await this.node.connect({
      name: this.name,
      enrollmentToken,
      supportedCommands: ALL_COMMANDS,
    });
    this.ready(welcome.heartbeat_interval_ms);
  }

  /** Cut the connection as a network failure would, then come back with the same identity. */
  async bounce(downMs: number): Promise<void> {
    this.stopBeating();
    await this.node.crash();
    await sleep(downMs);
    const welcome = await this.node.reconnect(this.name, ALL_COMMANDS);
    this.ready(welcome.heartbeat_interval_ms);
  }

  private ready(intervalMs: number): void {
    this.node.inventory(this.udids.map((udid) => ({ udid, device_type: 'real' as const })));
    this.beat = setInterval(() => this.node.heartbeat(), intervalMs);
  }

  private stopBeating(): void {
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
  }

  async stop(): Promise<void> {
    this.stopBeating();
    await this.node.disconnect();
  }
}

export async function runLoad(options: LoadOptions): Promise<LoadReport> {
  const log = options.log ?? (() => undefined);
  // Its own schema in XENON_TEST_DATABASE_URL's database; sets DATABASE_URL to it.
  const testDb = createTestDb('load');
  const db = testDb.db;
  const databaseUrl = process.env.DATABASE_URL!;

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const apiKey = `load-${randomBytes(24).toString('hex')}`;
  const nodeToken = `load-node-${randomBytes(24).toString('hex')}`;
  const logFile = path.join(os.tmpdir(), `xenon-load-hub-${port}-${Date.now()}.log`);
  const logFd = fs.openSync(logFile, 'w', 0o600);
  const [command, ...args] = options.hubCommand;
  // Only what the Hub needs: nothing of the caller's XENON_* or OTEL_* settings.
  const hub: ChildProcess = spawn(command, args, {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: 'production',
      DATABASE_URL: databaseUrl,
      XENON_PORT: String(port),
      XENON_API_KEY: apiKey,
      XENON_NODE_TOKEN: nodeToken,
    },
    stdio: ['ignore', logFd, logFd],
  });
  let hubExited: number | null = null;
  hub.once('exit', (code) => (hubExited = code ?? -1));
  // The teardown below kills it; this is for a process that exits without getting there.
  const orphanGuard = () => hub.kill('SIGKILL');
  process.once('exit', orphanGuard);

  const labNodes: LabNode[] = [];
  const errors: Record<string, number> = {};
  const grants: number[] = [];
  const ends: number[] = [];
  const reads: number[] = [];
  const rss: number[] = [];
  let queuedTooLong = 0;
  let doubleHeld = 0;
  const holders = new Holders();
  const fail = (what: string) => (errors[what] = (errors[what] ?? 0) + 1);

  const call = async (method: string, route: string, body?: unknown) => {
    const from = Date.now();
    try {
      const res = await fetch(`${base}/xenon/api/v1${route}`, {
        method,
        headers: {
          'X-Xenon-API-Key': apiKey,
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(WAIT_MS + 30_000),
      });
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        // Not every read answers JSON (the Prometheus text).
      }
      return { status: res.status, json, ms: Date.now() - from };
    } catch {
      return { status: 0, json: null, ms: Date.now() - from };
    }
  };

  const count = async (sql: string): Promise<number> => {
    const [row]: { n: number }[] = await db.$queryRawUnsafe(sql);
    return Number(row.n);
  };
  const sample = () => {
    if (hubExited === null) {
      const kb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(hub.pid)]).toString());
      if (kb > 0) rss.push(Math.round(kb / 1024));
    }
  };
  const leftover = async () => ({
    activeLeases: await count(
      `SELECT count(*)::int AS n FROM device_leases WHERE state = 'ACTIVE'`,
    ),
    waitingRequests: await count(
      `SELECT count(*)::int AS n FROM session_requests
        WHERE state IN ('QUEUED', 'DISPATCHING')`,
    ),
    devicesNotAvailable: await count(
      `SELECT count(*)::int AS n FROM "Device"
        WHERE lifecycle_state <> 'AVAILABLE' OR connection_state <> 'CONNECTED'`,
    ),
  });

  let report: LoadReport | null = null;
  try {
    for (let i = 0; ; i++) {
      if (hubExited !== null || i > 600) {
        throw new Error(`the Hub did not start; its log is ${logFile}`);
      }
      const up = await fetch(`${base}/xenon/health`).then(
        (r) => r.ok,
        () => false,
      );
      if (up) break;
      await sleep(100);
    }

    const total = options.nodes * options.devicesPerNode;
    for (let n = 0; n < options.nodes; n++) {
      const udids = Array.from({ length: options.devicesPerNode }, (_, d) => `LOAD-${n}-${d}`);
      const node = new LabNode(`ws://127.0.0.1:${port}/ws/nodes`, `load-node-${n}`, udids);
      await node.start(nodeToken);
      labNodes.push(node);
    }
    for (let i = 0; ; i++) {
      const ready = await count(
        `SELECT count(*)::int AS n FROM "Device" WHERE lifecycle_state = 'AVAILABLE'`,
      );
      if (ready === total) break;
      if (i > 300) throw new Error(`only ${ready} of ${total} devices became available`);
      await sleep(100);
    }
    log(`${total} devices on ${options.nodes} Nodes; ${options.clients} clients`);

    const deadline = Date.now() + options.seconds * 1000;
    let running = true;
    const asking = () => running && Date.now() < deadline;

    const client = async () => {
      while (asking()) {
        const created = await call('POST', '/sessions', {
          capabilities: { platformName: 'Android' },
          waitMs: WAIT_MS,
          ttlMs: 60_000,
          queueTimeoutMs: 60_000,
        });
        const id = created.json?.sessionId;
        if (created.status === 202 && id) {
          queuedTooLong++;
          const cancelled = await call('DELETE', `/sessions/${id}`);
          if (!OK.includes(cancelled.status)) fail(`${cancelled.status} cancel`);
          continue;
        }
        if (created.status !== 201 || !id) {
          fail(`${created.status || 'network'} create`);
          await sleep(200);
          continue;
        }
        grants.push(created.ms);
        const device: string = created.json.device.id;
        if (!holders.take(device, id)) doubleHeld++;
        await sleep(between(50, 400));
        if (Math.random() < 0.2) {
          const renewed = await call('POST', `/sessions/${id}/renew`, { ttlMs: 60_000 });
          if (!OK.includes(renewed.status)) fail(`${renewed.status || 'network'} renew`);
        }
        const failed = Math.random() < 0.2 ? '?result=failed&reason=load' : '';
        // Given up before asking: whoever is granted it next was answered after this.
        holders.give(device, id);
        const ended = await call('DELETE', `/sessions/${id}${failed}`);
        if (!OK.includes(ended.status)) fail(`${ended.status || 'network'} end`);
        else ends.push(ended.ms);
      }
    };

    // What an open dashboard and a metrics scraper ask for.
    const reader = async () => {
      const routes = ['/devices', '/nodes', '/sessions?limit=50', '/sessions/summary', '/metrics'];
      for (let i = 0; running; i++) {
        const route = routes[i % routes.length];
        const answer = await call('GET', route);
        if (answer.status !== 200) fail(`${answer.status || 'network'} GET ${route}`);
        else reads.push(answer.ms);
        await sleep(200);
      }
    };

    const watcher = async () => {
      let nextLine = Date.now() + 60_000;
      // Where the last line stopped, so each line is about its own minute and drift shows.
      let grantsSeen = 0;
      let endsSeen = 0;
      while (running) {
        sample();
        if (Date.now() >= nextLine) {
          nextLine += 60_000;
          const errorCount = Object.values(errors).reduce((sum, n) => sum + n, 0);
          log(
            `${grants.length - grantsSeen} granted this minute, ` +
              `grant p50 ${latency(grants.slice(grantsSeen)).p50} ms, ` +
              `end p50 ${latency(ends.slice(endsSeen)).p50} ms, ` +
              `${rss[rss.length - 1] ?? 0} MB, ${errorCount} errors so far`,
          );
          grantsSeen = grants.length;
          endsSeen = ends.length;
        }
        await sleep(1000);
      }
    };

    const churn = async () => {
      if (!options.churnSeconds) return;
      for (let i = 0; ; i++) {
        const next = Date.now() + options.churnSeconds * 1000;
        while (Date.now() < next && asking()) await sleep(100);
        if (!asking()) return;
        await labNodes[i % labNodes.length].bounce(between(500, 1500));
      }
    };

    // Handled from the start: one of these failing must not take the process down mid-run.
    const background = [reader(), reader(), watcher()].map((loop) =>
      loop.catch((err) => fail(`load tool: ${err.message}`)),
    );
    const work = [churn(), ...Array.from({ length: options.clients }, client)];
    let left: LoadReport['left'];
    let settledMs: number;
    try {
      await Promise.all(work);
      const finished = Date.now();
      left = await leftover();
      while (
        Date.now() - finished < SETTLE_LIMIT_MS &&
        (left.activeLeases || left.waitingRequests || left.devicesNotAvailable)
      ) {
        await sleep(250);
        left = await leftover();
      }
      settledMs = Date.now() - finished;
      sample();
    } finally {
      // Also when something above threw: nothing may still be asking once the Hub is torn down.
      running = false;
      await Promise.allSettled([...work, ...background]);
    }
    if (hubExited !== null) fail(`the Hub exited with ${hubExited}`);

    report = {
      seconds: options.seconds,
      granted: grants.length,
      grantedPerSecond: Math.round((grants.length / options.seconds) * 10) / 10,
      queuedTooLong,
      errors,
      grant: latency(grants),
      end: latency(ends),
      read: latency(reads),
      doubleHeld,
      left,
      settledMs,
      rssMb: { first: rss[0] ?? 0, max: Math.max(0, ...rss), last: rss[rss.length - 1] ?? 0 },
    };
    return report;
  } finally {
    for (const node of labNodes) await node.stop().catch(() => undefined);
    if (hubExited === null) {
      const gone = new Promise((resolve) => hub.once('exit', resolve));
      hub.kill('SIGTERM');
      const forced = setTimeout(() => hub.kill('SIGKILL'), 10_000);
      await gone;
      clearTimeout(forced);
    }
    process.removeListener('exit', orphanGuard);
    fs.closeSync(logFd);
    await testDb.drop();
    // Kept only when there is something to look into.
    if (report && problems(report).length === 0) fs.rmSync(logFile, { force: true });
    else log(`the Hub's log: ${logFile}`);
  }
}
