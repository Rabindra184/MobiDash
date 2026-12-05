/**
 * Live device screens through the Hub: a fake Node feeds a media channel, browser-style viewers
 * watch, and input reaches the Node only from a viewer whose session holds the device's lease.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { StreamRelay, toInputEvent } from '../../src/stream/StreamRelay';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import type { Credential } from '../../src/auth/credentials';
import type { Principal } from '../../src/auth/principal';
import { FakeNode } from '../support/FakeNode';
import type { FakeStream } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
/** Who creates the sessions in this suite. */
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };

const API_KEY = 'stream-key';
const CONFIG = 0x01;
const KEY = 0x02;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How the test resolver answers: as configured, by throwing (database down), or with no one. */
let resolverMode: 'real' | 'throw' | 'null' | 'slow' = 'real';
/** Re-checks running at the same time, and the most seen at once ('slow' mode). */
let inFlight = 0;
let maxInFlight = 0;
class SwitchableResolver extends PrincipalResolver {
  async resolve(c: Credential | null): Promise<Principal | null> {
    if (resolverMode === 'throw') throw new Error('simulated: database unavailable');
    if (resolverMode === 'slow') {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(1_000); // several re-check intervals (300 ms)
      inFlight--;
    }
    if (resolverMode === 'null') return null;
    return super.resolve(c);
  }
}

/** A browser viewer: records text messages and binary frames. */
class Viewer {
  readonly messages: any[] = [];
  readonly frames: Buffer[] = [];
  readonly socket: WebSocket;
  readonly opened: Promise<void>;
  readonly closed: Promise<number>;

  constructor(url: string, headers: Record<string, string> = {}) {
    this.socket = new WebSocket(url, { headers });
    this.opened = new Promise((resolve, reject) => {
      this.socket.once('open', () => resolve());
      this.socket.once('unexpected-response', (_req, res) =>
        reject(new Error(String(res.statusCode))),
      );
      this.socket.once('error', reject);
    });
    this.opened.catch(() => undefined);
    this.closed = new Promise((resolve) => this.socket.once('close', (code) => resolve(code)));
    this.socket.on('message', (data, isBinary) => {
      if (isBinary) this.frames.push(data as Buffer);
      else this.messages.push(JSON.parse(data.toString()));
    });
  }

  touch(a: number, x: number, y: number) {
    this.socket.send(JSON.stringify({ t: 'touch', a, x, y }));
  }

  async until(check: () => boolean, ms = 3_000): Promise<void> {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting for the viewer');
      await sleep(20);
    }
  }
}

(TEST_DATABASE_URL ? describe : describe.skip)('Stream relay (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let relay: StreamRelay;
  let sessions: LeasedSessionService;
  let node: FakeNode;
  let base: string;
  const viewers: Viewer[] = [];

  /** `apiKey=` in `query` is sent as the X-Xenon-API-Key header: no key ever goes in a URL. */
  const viewer = (query: string, udid = 'pixel'): Viewer => {
    const params = new URLSearchParams(query);
    const key = params.get('apiKey');
    params.delete('apiKey');
    const q = params.toString();
    const v = new Viewer(
      `${base}/xenon/api/v1/devices/${udid}/screen${q ? `?${q}` : ''}`,
      key ? { 'X-Xenon-API-Key': key } : {},
    );
    viewers.push(v);
    return v;
  };
  const stream = async (): Promise<FakeStream> => {
    for (let i = 0; i < 150 && node.streams.size === 0; i++) await sleep(20);
    const [only] = [...node.streams.values()];
    if (!only) throw new Error('the Node never opened a stream');
    return only;
  };

  before(() => {
    testDb = createTestDb('stream_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    resolverMode = 'real';
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    await db.node.deleteMany();
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    base = `ws://127.0.0.1:${port}`;
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
    gateway.attach(server);
    const leases = new LeaseService(db);
    relay = new StreamRelay({
      db,
      gateway,
      leases,
      resolver: new SwitchableResolver({ bootstrapKey: API_KEY, devMode: false }),
      idleCloseMs: 200,
      openTimeoutMs: 1_500,
      leaseCheckTtlMs: 300,
    });
    relay.attach(server);
    sessions = new LeasedSessionService({ leases, queue: new SessionQueue(db), gateway });
    node = new FakeNode(`${base}/ws/nodes`);
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll' });
    const stored = once(gateway, 'inventory');
    node.inventory([{ udid: 'pixel', os_version: '17' }]);
    await stored;
  });

  afterEach(async () => {
    for (const v of viewers.splice(0)) v.socket.terminate();
    await node.crash();
    await relay.close();
    await gateway.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it('refuses viewers without the API key, for unknown devices and offline Nodes', async () => {
    expect(await viewer('apiKey=wrong').opened.catch((e) => e.message)).to.equal('401');
    const unknown = viewer(`apiKey=${API_KEY}`, 'nope');
    expect(await unknown.opened.catch((e) => e.message)).to.equal('404');
    const down = once(gateway, 'node:down');
    await node.crash();
    await down;
    expect(await viewer(`apiKey=${API_KEY}`).opened.catch((e) => e.message)).to.equal('409');
  });

  /** A viewer with a picture, on a stream whose video channel is up. */
  const watching = async (): Promise<{ v: Viewer; media: FakeStream }> => {
    const v = viewer(`apiKey=${API_KEY}`);
    await v.opened;
    const media = await stream();
    await v.until(() => v.messages.some((m) => m.type === 'meta'));
    return { v, media };
  };
  const ENDED = { type: 'ended', reason: 'the Node disconnected' };

  // A network cut or a sleeping Mac can leave the video channel open with nothing coming down it.
  it('ends the stream of a Node that dropped off, though its video channel stays open', async () => {
    const { v, media } = await watching();
    const down = once(gateway, 'node:down');
    await node.crash();
    await down;
    await v.until(() => v.messages.some((m) => m.type === 'ended'));
    expect(v.messages.find((m) => m.type === 'ended')).to.deep.equal(ENDED);
    expect(await v.closed).to.equal(1000);
    expect(relay.openStreams()).to.deep.equal([]);
    await v.until(() => media.socket.readyState === WebSocket.CLOSED);
  });

  // A network cut can take the database with it: viewers are told whether or not it was written.
  it('ends the stream though recording the disconnect fails', async () => {
    const { v } = await watching();
    (gateway as any).registry.markNodeClosed = async () => {
      throw new Error('simulated: database unavailable');
    };
    await node.crash();
    await v.until(() => v.messages.some((m) => m.type === 'ended'));
    expect(v.messages.find((m) => m.type === 'ended')).to.deep.equal(ENDED);
  });

  it('ends the streams of a Node that reconnects before it was seen gone, and opens new ones', async () => {
    const { v, media } = await watching();
    await node.reconnect('mac-1');
    await v.until(() => v.messages.some((m) => m.type === 'ended'));
    expect(v.messages.find((m) => m.type === 'ended')).to.deep.equal(ENDED);

    const again = viewer(`apiKey=${API_KEY}`);
    await again.until(() => again.messages.some((m) => m.type === 'meta'));
    // The old one was closed on the Node too (stream.close), and another opened.
    expect(node.streams.size).to.equal(1);
    expect([...node.streams.keys()][0]).to.not.equal(media.streamId);
  });

  it('counts a screen still starting when its Node was lost as a failed start', async () => {
    node.streamBehaviour = 'never-connect';
    const v = viewer(`apiKey=${API_KEY}`);
    await v.opened;
    for (let i = 0; i < 150 && !node.commands.some((c) => c.command_type === 'stream.open'); i++) {
      await sleep(20);
    }
    await node.reconnect('mac-1');
    await v.until(() => v.messages.some((m) => m.type === 'error'));
    expect(v.messages.find((m) => m.type === 'error')?.message).to.equal('the Node disconnected');
    expect(relay.healthSnapshot().events.map((e) => e.kind)).to.deep.equal(['start_failed']);
  });

  it('keeps a stream when word of an earlier disconnect arrives after the Node is back', async () => {
    const { v } = await watching();
    gateway.emit('node:down', { nodeId: node.nodeId, name: 'mac-1', devices: 0 });
    await sleep(100);
    expect(v.messages.some((m) => m.type === 'ended')).to.equal(false);
    expect(relay.openStreams()).to.have.length(1);
  });

  it('streams frames to a viewer, and gives a late viewer the cached frames first', async () => {
    const first = viewer(`apiKey=${API_KEY}`);
    await first.opened;
    const media = await stream();
    expect(media.udid).to.equal('pixel');
    await first.until(() => first.messages.some((m) => m.type === 'meta'));
    expect(first.messages.find((m) => m.type === 'meta')).to.deep.equal({
      type: 'meta',
      width: 576,
      height: 1280,
      // A Node that says nothing streams H.264 (a simulator says jpeg, ADR-0039).
      codec: 'h264',
    });

    media.frame(CONFIG, 0, [0, 0, 0, 1, 0x67]);
    media.frame(KEY, 1, [0, 0, 0, 1, 0x65]);
    media.frame(0, 2, [0, 0, 0, 1, 0x41]);
    await first.until(() => first.frames.length === 3);
    expect(first.frames.map((f) => f[0])).to.deep.equal([CONFIG, KEY, 0]);

    const late = viewer(`apiKey=${API_KEY}`);
    await late.until(() => late.frames.length === 3);
    expect(late.messages.find((m) => m.type === 'meta')).to.include({ width: 576 });
    expect(late.frames.map((f) => f.readBigUInt64BE(1))).to.deep.equal([0n, 1n, 2n]);

    // A new keyframe drops everything before it from the cache, keeping the codec config.
    media.frame(KEY, 3, [0, 0, 0, 1, 0x65]);
    await late.until(() => late.frames.length === 4);
    const third = viewer(`apiKey=${API_KEY}`);
    await third.until(() => third.frames.length === 2);
    expect(third.frames.map((f) => f[0])).to.deep.equal([CONFIG, KEY]);
    expect(node.streams.size).to.equal(1);
    const { id: deviceId } = await db.device.findFirst({ where: { udid: 'pixel' } });
    expect(relay.openStreams()).to.deep.equal([
      { deviceId, udid: 'pixel', viewers: 3, streaming: true },
    ]);
  });

  it('gives a late viewer the config alone once a group outgrows the cache, and asks for a keyframe', async () => {
    await node.disconnect();
    await node.reconnect('mac-1', ['stream.open', 'stream.close', 'stream.keyframe']);
    const first = viewer(`apiKey=${API_KEY}`);
    const media = await stream();
    await first.until(() => first.messages.some((m) => m.type === 'meta'));
    media.frame(CONFIG, 0, [0, 0, 0, 1, 0x67]);
    media.frame(KEY, 1, [0, 0, 0, 1, 0x65]);
    for (let pts = 2; pts <= 901; pts++) media.frame(0, pts, [0, 0, 0, 1, 0x41]);
    await first.until(() => first.frames.length === 902);
    // A viewer that can decode from the cache costs the Node nothing.
    expect(media.keyframeRequests).to.equal(0);

    // Never the group's start followed by live frames with a hole between them.
    const late = viewer(`apiKey=${API_KEY}`);
    await late.until(() => late.frames.length === 1);
    expect(late.frames.map((f) => f[0])).to.deep.equal([CONFIG]);
    for (let i = 0; i < 50 && media.keyframeRequests === 0; i++) await sleep(20);
    expect(media.keyframeRequests).to.equal(1);

    // A second late viewer right after does not restart the encoder again.
    const another = viewer(`apiKey=${API_KEY}`);
    await another.until(() => another.frames.length === 1);
    await sleep(100);
    expect(media.keyframeRequests).to.equal(1);

    // The keyframe the Node sends lets every viewer decode.
    media.frame(KEY, 902, [0, 0, 0, 1, 0x65]);
    await late.until(() => late.frames.length === 2);
    expect(late.frames.map((f) => f[0])).to.deep.equal([CONFIG, KEY]);
  });

  it('asks for no keyframe between a config and its keyframe, only after an overflow', async () => {
    await node.disconnect();
    await node.reconnect('mac-1', ['stream.open', 'stream.close', 'stream.keyframe']);
    const first = viewer(`apiKey=${API_KEY}`);
    const media = await stream();
    await first.until(() => first.messages.some((m) => m.type === 'meta'));
    media.frame(CONFIG, 0, [0, 0, 0, 1, 0x67]);
    await first.until(() => first.frames.length === 1);
    const late = viewer(`apiKey=${API_KEY}`);
    await late.until(() => late.frames.length === 1);
    await sleep(100);
    expect(media.keyframeRequests).to.equal(0);
  });

  it('never asks a Node that did not list stream.keyframe for one', async () => {
    const first = viewer(`apiKey=${API_KEY}`);
    const media = await stream();
    await first.until(() => first.messages.some((m) => m.type === 'meta'));
    media.frame(CONFIG, 0, [0, 0, 0, 1, 0x67]);
    const late = viewer(`apiKey=${API_KEY}`);
    await late.until(() => late.frames.length === 1);
    await sleep(100);
    expect(media.keyframeRequests).to.equal(0);
  });

  it('tells viewers the new size when the Node announces one after a rotation', async () => {
    const first = viewer(`apiKey=${API_KEY}`);
    const media = await stream();
    await first.until(() => first.messages.some((m) => m.type === 'meta'));
    media.socket.send(
      JSON.stringify({ type: 'stream.meta', codec: 'h264', width: 1280, height: 576 }),
    );
    await first.until(() => first.messages.filter((m) => m.type === 'meta').length === 2);
    expect(first.messages.filter((m) => m.type === 'meta')[1]).to.include({
      width: 1280,
      height: 576,
    });
    const late = viewer(`apiKey=${API_KEY}`);
    await late.until(() => late.messages.some((m) => m.type === 'meta'));
    expect(late.messages.find((m) => m.type === 'meta')).to.include({ width: 1280, height: 576 });
  });

  it('ignores input from a read-only viewer', async () => {
    const watcher = viewer(`apiKey=${API_KEY}`);
    const media = await stream();
    await watcher.until(() => watcher.messages.some((m) => m.type === 'meta'));
    watcher.touch(0, 10, 10);
    await watcher.until(() => watcher.messages.some((m) => m.type === 'error'));
    expect(watcher.messages.find((m) => m.type === 'error').message).to.match(/Read-only/);
    await sleep(100);
    expect(media.inputs).to.have.length(0);
  });

  it('forwards input from the lease holder with its fencing token, and stops when it ends', async () => {
    const lease = await sessions.create(ME, { platformName: 'Android', 'appium:udid': 'pixel' });
    expect(lease.status).to.equal('ALLOCATED');
    const token = (lease as any).fencingToken;

    const controller = viewer(`apiKey=${API_KEY}&session=${lease.sessionId}`);
    const media = await stream();
    await controller.until(() => controller.messages.some((m) => m.type === 'meta'));
    controller.touch(0, 100, 200);
    controller.touch(2, 110, 260);
    controller.touch(1, 110, 260);
    controller.socket.send(JSON.stringify({ t: 'key', code: 3 }));
    controller.socket.send(JSON.stringify({ t: 'shell', cmd: 'rm -rf /' }));
    for (let i = 0; i < 100 && media.inputs.length < 4; i++) await sleep(20);
    expect(media.inputs.map((i) => i.fencing_token)).to.deep.equal([token, token, token, token]);
    expect(media.inputs.map((i) => i.event)).to.deep.equal([
      { kind: 'touch', action: 'down', x: 100, y: 200 },
      { kind: 'touch', action: 'move', x: 110, y: 260 },
      { kind: 'touch', action: 'up', x: 110, y: 260 },
      { kind: 'key', keycode: 3 },
    ]);

    // Someone else's session cannot be used to control this device.
    const other = viewer(`apiKey=${API_KEY}&session=not-a-real-session`);
    await other.until(() => other.messages.some((m) => m.type === 'meta'));
    other.touch(0, 1, 1);
    await other.until(() => other.messages.some((m) => m.type === 'error'));

    await sessions.end(lease.sessionId, ORG);
    await sleep(400); // past the relay's lease re-check interval
    controller.touch(0, 5, 5);
    await controller.until(() => controller.messages.some((m) => m.type === 'error'));
    expect(media.inputs).to.have.length(4);
  });

  it('keeps a viewer read-only while its credential cannot be checked; closes it once it is gone', async () => {
    const lease = await sessions.create(ME, { platformName: 'Android', 'appium:udid': 'pixel' });
    expect(lease.status).to.equal('ALLOCATED');
    const controller = viewer(`apiKey=${API_KEY}&session=${lease.sessionId}`);
    const closed = new Promise<number>((resolve) =>
      controller.socket.once('close', (code) => resolve(code)),
    );
    const media = await stream();
    await controller.until(() => controller.messages.some((m) => m.type === 'meta'));
    controller.touch(0, 1, 1);
    for (let i = 0; i < 100 && media.inputs.length < 1; i++) await sleep(20);
    expect(media.inputs).to.have.length(1);

    // The resolver fails on the periodic re-check: the viewer stays, but read-only.
    resolverMode = 'throw';
    await sleep(700); // past the 300 ms re-check interval
    controller.touch(0, 2, 2);
    await controller.until(() => controller.messages.some((m) => m.type === 'error'));
    expect(controller.messages.find((m) => m.type === 'error').message).to.match(/Read-only/);
    await sleep(100);
    expect(media.inputs).to.have.length(1);
    expect(controller.socket.readyState).to.equal(WebSocket.OPEN);

    // A later re-check succeeds: control is back.
    resolverMode = 'real';
    await sleep(700);
    controller.touch(0, 3, 3);
    for (let i = 0; i < 100 && media.inputs.length < 2; i++) await sleep(20);
    expect(media.inputs.map((i) => i.event)).to.deep.equal([
      { kind: 'touch', action: 'down', x: 1, y: 1 },
      { kind: 'touch', action: 'down', x: 3, y: 3 },
    ]);

    // The credential no longer resolves at all: the viewer is closed.
    resolverMode = 'null';
    const result = await Promise.race([closed, sleep(300 + 1_000).then(() => null)]);
    expect(result, 'socket still open').to.not.equal(null);
    expect(result).to.equal(4401);
    await sessions.end(lease.sessionId, ORG);
  });

  it('does not stack re-checks while one is still running (slow database)', async () => {
    const watcher = viewer(`apiKey=${API_KEY}`);
    await stream();
    await watcher.until(() => watcher.messages.some((m) => m.type === 'meta'));
    inFlight = 0;
    maxInFlight = 0;
    resolverMode = 'slow';
    await sleep(2_500);
    resolverMode = 'real';
    expect(maxInFlight, 're-checks of one viewer at once').to.equal(1);
    expect(watcher.socket.readyState).to.equal(WebSocket.OPEN);
  });

  it('closes the stream on the Node after the last viewer leaves', async () => {
    const only = viewer(`apiKey=${API_KEY}`);
    const media = await stream();
    await only.until(() => only.messages.some((m) => m.type === 'meta'));
    const closed = new Promise((resolve) => media.socket.once('close', resolve));
    only.socket.close();
    await closed;
    expect(node.streams.size).to.equal(0);
    expect(relay.openStreams()).to.deep.equal([]);
  });

  it('tells viewers when the device stream stops, or never starts', async () => {
    const watcher = viewer(`apiKey=${API_KEY}`);
    const media = await stream();
    await watcher.until(() => watcher.messages.some((m) => m.type === 'meta'));
    media.socket.close();
    await watcher.closed;
    expect(watcher.messages.at(-1)).to.deep.equal({
      type: 'ended',
      reason: 'device stream stopped',
    });

    node.streamBehaviour = 'fail';
    const failing = viewer(`apiKey=${API_KEY}`);
    await failing.closed;
    expect(failing.messages.find((m) => m.type === 'error').message).to.match(
      /simulated scrcpy failure/,
    );

    node.streamBehaviour = 'never-connect';
    const silent = viewer(`apiKey=${API_KEY}`);
    await silent.closed;
    expect(silent.messages.find((m) => m.type === 'error').message).to.match(
      /did not start the stream/,
    );
  });

  it('records stream health: a start and its time, frames, viewers, a drop and failed starts', async () => {
    const watcher = viewer(`apiKey=${API_KEY}`);
    const media = await stream();
    await watcher.until(() => watcher.messages.some((m) => m.type === 'meta'));
    media.frame(CONFIG, 0, [0, 0, 0, 1, 0x67]); // codec setup: not a picture
    media.frame(KEY, 1, [0, 0, 0, 1, 0x65]);
    media.frame(0, 2, [0, 0, 0, 1, 0x41]);
    await watcher.until(() => watcher.frames.length === 3);

    const { id: deviceId } = await db.device.findFirst({ where: { udid: 'pixel' } });
    let snap = relay.healthSnapshot();
    expect(snap.open).to.have.length(1);
    expect(snap.open[0]).to.include({ deviceId, udid: 'pixel', viewers: 1 });
    expect(snap.open[0]!.startupMs).to.be.a('number').and.at.least(0);
    expect(snap.open[0]!.lastFrameAt).to.be.a('number');
    expect(snap.events.map((e) => e.kind)).to.deep.equal(['started']);

    // The device's stream stops while someone watches: a drop.
    media.socket.close();
    await watcher.closed;
    // The Node refuses, then never connects: two failed starts, named by the relay.
    node.streamBehaviour = 'fail';
    await viewer(`apiKey=${API_KEY}`).closed;
    node.streamBehaviour = 'never-connect';
    await viewer(`apiKey=${API_KEY}`).closed;

    snap = relay.healthSnapshot();
    expect(snap.open).to.deep.equal([]);
    expect(snap.events.map((e) => [e.kind, 'cause' in e ? e.cause : null])).to.deep.equal([
      ['started', null],
      ['dropped', null],
      ['start_failed', 'node_refused'],
      ['start_failed', 'open_timeout'],
    ]);
    expect(snap.events.every((e) => e.deviceId === deviceId)).to.equal(true);
  });

  it('refuses media channels with a wrong credential or for a stream it did not ask for', async () => {
    const watcher = viewer(`apiKey=${API_KEY}`);
    const media = await stream();
    const attempt = (headers: Record<string, string>, id = media.streamId) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`${base}/ws/nodes/media/${id}`, { headers });
        ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.once('open', () => resolve(101));
      });
    expect(
      await attempt({ 'x-xenon-node-id': node.nodeId!, 'x-xenon-node-credential': 'guess' }),
    ).to.equal(401);
    expect(await attempt({})).to.equal(401);
    const good = { 'x-xenon-node-id': node.nodeId!, 'x-xenon-node-credential': node.credential! };
    expect(await attempt(good, 'made-up-stream')).to.equal(404);
    expect(await attempt(good)).to.equal(409);
    await watcher.until(() => watcher.messages.some((m) => m.type === 'meta'));
  });

  it('only translates known input messages', () => {
    expect(toInputEvent({ t: 'touch', a: 0, x: 1, y: 2 })).to.deep.equal({
      kind: 'touch',
      action: 'down',
      x: 1,
      y: 2,
    });
    expect(toInputEvent({ t: 'touch', a: 9, x: 1, y: 2 })).to.equal(null);
    expect(toInputEvent({ t: 'touch', a: 0, x: 'a', y: 2 })).to.equal(null);
    expect(toInputEvent({ t: 'text', s: 'x'.repeat(500) })).to.deep.equal({
      kind: 'text',
      text: 'x'.repeat(300),
    });
    expect(toInputEvent({ t: 'key', code: -1 })).to.equal(null);
    expect(toInputEvent({ t: 'exec' })).to.equal(null);
  });
});
