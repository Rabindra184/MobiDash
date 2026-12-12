/**
 * The v1 path's live events (ADR-0040) against a real Postgres: device state changes, session
 * starts and ends, Node ups and downs and heals reach a viewer of the organisation once, as they
 * happen, and nothing another organisation does or a viewer may not see. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import { DeviceState } from '@xenon-device-management/core';
import type { Principal } from '../../src/auth/principal';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { HEAL_LAG_MS, LiveEvents, type LiveEvent } from '../../src/events/LiveEvents';
import { TeamVisibility } from '../../src/teams/TeamVisibility';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER = 'org_live_other';
const who = (orgId: string, id = 'u1'): Principal => ({
  orgId,
  actor: { type: 'user', id },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
});

(TEST_DATABASE_URL ? describe : describe.skip)('Live events (real Postgres)', function () {
  this.timeout(60_000);
  let testDb: TestDb;
  let db: any;

  before(async () => {
    testDb = createTestDb('live_events_test');
    db = testDb.db;
    await db.organization.upsert({
      where: { id: OTHER },
      create: { id: OTHER, name: 'Other', slug: 'live-other' },
      update: {},
    });
  });
  after(async () => {
    if (testDb) await testDb.drop();
  });

  async function device(udid: string, orgId = ORG) {
    return db.device.create({
      data: {
        udid,
        host: 'mac-1',
        nodeId: 'node-1',
        name: udid,
        platform: 'android',
        sdk: '15',
        organizationId: orgId,
        lifecycleState: DeviceState.AVAILABLE,
        connectionState: 'CONNECTED',
      },
    });
  }

  function viewer(p: Principal) {
    const got: LiveEvent[] = [];
    return {
      got,
      viewer: { principal: p, send: (e: LiveEvent) => (got.push(e), true), close: () => undefined },
    };
  }

  it('delivers device states and session starts and ends once, per organisation and viewer', async () => {
    const pixel = await device('pixel');
    const theirs = await device('theirs', OTHER);
    const hidden = new Set(['secret']);
    const live = new LiveEvents(db, {
      hiddenUdids: async (p) => (p.actor.id === 'u2' ? hidden : new Set()),
    });
    const mine = viewer(who(ORG));
    const narrow = viewer(who(ORG, 'u2'));
    const other = viewer(who(OTHER));
    await live.subscribe(mine.viewer);
    await live.subscribe(narrow.viewer);
    await live.subscribe(other.viewer);
    try {
      // The trigger writes a device_events row for each change.
      await db.device.update({
        where: { id: pixel.id },
        data: { lifecycleState: DeviceState.LEASED },
      });
      await db.device.update({
        where: { id: theirs.id },
        data: { connectionState: 'DISCONNECTED' },
      });
      const secret = await device('secret');
      await db.device.update({
        where: { id: secret.id },
        data: { lifecycleState: DeviceState.LEASED },
      });
      await db.sessionRequest.create({
        data: {
          id: 's-secret',
          capabilities: {},
          leaseTtlMs: 60_000,
          organizationId: ORG,
          createdByType: 'user',
          createdById: 'u2',
          deadlineAt: new Date(Date.now() + 60_000),
        },
      });
      for (const [id, udid] of [
        ['s-1', 'pixel'],
        ['s-secret', 'secret'],
      ]) {
        await db.session.create({
          data: {
            id,
            desiredCapabilities: '{}',
            sessionCapabilities: '{}',
            nodeId: 'node-1',
            hasLiveVideo: false,
            deviceUdid: udid,
            devicePlatform: 'android',
            deviceVersion: '15',
            organizationId: ORG,
          },
        });
      }
      await live.poll(ORG);
      await live.poll(OTHER);
      await db.session.update({
        where: { id: 's-1' },
        data: { status: 'failed', endTime: new Date(), failureReason: 'boom' },
      });
      await live.poll(ORG);
      // A poll with nothing new sends nothing again.
      await live.poll(ORG);

      const summary = (got: LiveEvent[]) =>
        got.map((e) =>
          e.type === 'device.state'
            ? `${e.udid} ${e.kind} ${e.to}`
            : `${e.type} ${(e as any).sessionId}`,
        );
      expect(summary(mine.got)).to.deep.equal([
        'pixel lifecycle LEASED',
        // A new device's first states are events too.
        'secret lifecycle AVAILABLE',
        'secret connection CONNECTED',
        'secret lifecycle LEASED',
        'session.started s-1',
        'session.started s-secret',
        'session.ended s-1',
      ]);
      // u2 may not see the secret phone, but its own session on it stays.
      expect(summary(narrow.got)).to.deep.equal([
        'pixel lifecycle LEASED',
        'session.started s-1',
        'session.started s-secret',
        'session.ended s-1',
      ]);
      expect(summary(other.got)).to.deep.equal(['theirs connection DISCONNECTED']);
      const ended = mine.got.find((e) => e.type === 'session.ended') as any;
      expect(ended).to.include({
        status: 'failed',
        failureReason: 'boom',
        udid: 'pixel',
        origin: 'test',
      });
    } finally {
      live.close();
    }
  });

  it("an unkept session's events reach only its creator's live stream; after keep they reach everyone allowed", async () => {
    const live = new LiveEvents(db);
    const tester = viewer(who(ORG, 'tester'));
    const colleague = viewer(who(ORG, 'colleague'));
    const admin = viewer({ ...who(ORG, 'admin'), role: 'org_admin' });
    for (const v of [tester, colleague, admin]) await live.subscribe(v.viewer);
    try {
      await db.sessionRequest.create({
        data: {
          id: 's-manual',
          capabilities: {},
          leaseTtlMs: 120_000,
          organizationId: ORG,
          createdByType: 'user',
          createdById: 'tester',
          deadlineAt: new Date(Date.now() + 60_000),
          manual: true,
        },
      });
      await db.session.create({
        data: {
          id: 's-manual',
          name: 'Manual control',
          desiredCapabilities: '{}',
          sessionCapabilities: '{}',
          nodeId: 'node-1',
          hasLiveVideo: false,
          deviceUdid: 'manual-pixel',
          devicePlatform: 'android',
          deviceVersion: '15',
          organizationId: ORG,
          origin: 'manual',
        },
      });
      await live.poll(ORG);
      // Kept as the tester's Keep does it (a raw update, so no event of its own), then ended.
      await db.$executeRawUnsafe(
        `UPDATE "Session" SET kept_at = now(), kept_by_type = 'user', kept_by_id = 'tester',
                kept_reason = 'keep' WHERE id = 's-manual'`,
      );
      await db.session.update({
        where: { id: 's-manual' },
        data: { status: 'success', endTime: new Date() },
      });
      await live.poll(ORG);
      const said = (got: LiveEvent[]) =>
        got
          .filter((e) => (e as any).sessionId === 's-manual')
          .map((e) => e.type)
          .sort();
      expect(said(tester.got)).to.deep.equal(['session.ended', 'session.started']);
      expect(said(colleague.got)).to.deep.equal(['session.ended']);
      expect(said(admin.got)).to.deep.equal(['session.ended']);
      // The flag that withheld it is the stream's own, never sent.
      for (const e of tester.got) expect(e).to.not.have.property('private');
      // Its origin goes with it, so a manual session's end reads "ended", never failed or passed.
      for (const e of tester.got.filter((x) => (x as any).sessionId === 's-manual')) {
        expect(e).to.include({ origin: 'manual' });
      }
    } finally {
      live.close();
    }
  });

  async function node(name: string, orgId = ORG, heartbeatAgoMs = 0, status = 'ONLINE') {
    return db.node.create({
      data: {
        name,
        status,
        lastHeartbeatAt: new Date(Date.now() - heartbeatAgoMs),
        organizationId: orgId,
      },
    });
  }
  const nodeEvents = (got: LiveEvent[]) =>
    got
      .filter((e) => e.type === 'node.online' || e.type === 'node.offline')
      .map((e: any) => `${e.type} ${e.node.name}`);

  it("emits node.offline when a node's heartbeat goes stale", async () => {
    const mac = await node('mac-stale');
    const live = new LiveEvents(db);
    const mine = viewer(who(ORG));
    await live.subscribe(mine.viewer);
    try {
      // Up when the viewer arrived: nothing to say yet.
      await live.poll(ORG);
      expect(nodeEvents(mine.got)).to.deep.equal([]);
      // No row says OFFLINE; only the heartbeat is older than the nodeIsUp window.
      const lastHeard = new Date(Date.now() - 3 * 60_000);
      await db.node.update({ where: { id: mac.id }, data: { lastHeartbeatAt: lastHeard } });
      await live.poll(ORG);
      await live.poll(ORG);
      expect(nodeEvents(mine.got)).to.deep.equal(['node.offline mac-stale']);
      const e = mine.got.find((x) => x.type === 'node.offline') as any;
      expect(e.node).to.deep.equal({ id: mac.id, name: 'mac-stale' });
      // It went offline when the 2-minute window ran out, not when the poll noticed.
      expect(Date.parse(e.at)).to.be.closeTo(lastHeard.getTime() + 120_000, 2_000);
      // A fresh heartbeat brings it back once, at that heartbeat.
      const heard = new Date();
      await db.node.update({ where: { id: mac.id }, data: { lastHeartbeatAt: heard } });
      await live.poll(ORG);
      await live.poll(ORG);
      expect(nodeEvents(mine.got)).to.deep.equal([
        'node.offline mac-stale',
        'node.online mac-stale',
      ]);
      const back = mine.got.find((x) => x.type === 'node.online') as any;
      expect(back.at).to.equal(heard.toISOString());
    } finally {
      live.close();
    }
  });

  it('emits node.online when a node connects, and node.offline when its row says so', async () => {
    const live = new LiveEvents(db);
    const mine = viewer(who(ORG));
    await live.subscribe(mine.viewer);
    try {
      const mac = await node('mac-new');
      // Known but down from the start: silent until it comes up.
      await node('mac-down', ORG, 10 * 60_000, 'OFFLINE');
      await live.poll(ORG);
      await db.node.update({ where: { id: mac.id }, data: { status: 'OFFLINE' } });
      await live.poll(ORG);
      expect(nodeEvents(mine.got)).to.deep.equal(['node.online mac-new', 'node.offline mac-new']);
    } finally {
      live.close();
    }
  });

  it("never emits another organisation's node", async () => {
    const live = new LiveEvents(db);
    const mine = viewer(who(ORG));
    const other = viewer(who(OTHER));
    await live.subscribe(mine.viewer);
    await live.subscribe(other.viewer);
    try {
      const theirs = await node('mac-theirs', OTHER);
      await live.poll(ORG);
      await live.poll(OTHER);
      await db.node.update({
        where: { id: theirs.id },
        data: { lastHeartbeatAt: new Date(Date.now() - 3 * 60_000) },
      });
      await live.poll(ORG);
      await live.poll(OTHER);
      expect(nodeEvents(mine.got)).to.deep.equal([]);
      expect(nodeEvents(other.got)).to.deep.equal([
        'node.online mac-theirs',
        'node.offline mac-theirs',
      ]);
    } finally {
      live.close();
    }
  });

  it('opens one poll per organisation for concurrent subscribers, and stops it after the last leaves', async () => {
    const realSet = global.setInterval;
    const realClear = global.clearInterval;
    const started: NodeJS.Timeout[] = [];
    const cleared: unknown[] = [];
    (global as any).setInterval = (...args: any[]) => {
      const t = (realSet as any)(...args);
      started.push(t);
      return t;
    };
    (global as any).clearInterval = (t: any) => {
      cleared.push(t);
      return realClear(t);
    };
    const live = new LiveEvents(db);
    try {
      const a = viewer(who(ORG, 'ua'));
      const b = viewer(who(ORG, 'ub'));
      const [stopA, stopB] = await Promise.all([
        live.subscribe(a.viewer),
        live.subscribe(b.viewer),
      ]);
      expect(started).to.have.length(1);
      expect((live as any).orgs.size).to.equal(1);
      await node('mac-shared');
      await live.poll(ORG);
      expect(nodeEvents(a.got)).to.deep.equal(['node.online mac-shared']);
      expect(nodeEvents(b.got)).to.deep.equal(['node.online mac-shared']);
      stopA();
      expect(cleared).to.have.length(0);
      stopB();
      expect(cleared).to.deep.equal([started[0]]);
      expect((live as any).orgs.size).to.equal(0);
      expect((live as any).opening.size).to.equal(0);
    } finally {
      global.setInterval = realSet;
      global.clearInterval = realClear;
      live.close();
    }
  });

  it('forgets a failed poll opening so the next subscriber tries again', async () => {
    let fail = true;
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (prop === '$queryRawUnsafe') {
          return async (...args: any[]) => {
            if (fail) throw new Error('database away');
            return target.$queryRawUnsafe(...args);
          };
        }
        return target[prop];
      },
    });
    const live = new LiveEvents(flaky);
    try {
      const a = viewer(who(ORG, 'ua'));
      const b = viewer(who(ORG, 'ub'));
      const results = await Promise.allSettled([
        live.subscribe(a.viewer),
        live.subscribe(b.viewer),
      ]);
      expect(results.map((r) => r.status)).to.deep.equal(['rejected', 'rejected']);
      expect((live as any).orgs.size).to.equal(0);
      expect((live as any).opening.size).to.equal(0);
      fail = false;
      const stop = await live.subscribe(a.viewer);
      expect((live as any).orgs.size).to.equal(1);
      stop();
      expect((live as any).orgs.size).to.equal(0);
    } finally {
      live.close();
    }
  });

  it('starts no poll that finishes opening after close()', async () => {
    const live = new LiveEvents(db);
    const a = viewer(who(ORG, 'ua'));
    let closed = '';
    (a.viewer as any).close = (reason: string) => void (closed = reason);
    const pending = live.subscribe(a.viewer);
    live.close();
    const stop = await pending;
    stop();
    expect(closed).to.equal('the Hub is stopping');
    expect((live as any).orgs.size).to.equal(0);
  });

  it('loses no device event when the Node read fails for a round', async () => {
    let nodesFail = false;
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (prop === '$queryRawUnsafe') {
          return async (sql: string, ...args: any[]) => {
            if (nodesFail && /FROM nodes/.test(sql)) throw new Error('database away');
            return target.$queryRawUnsafe(sql, ...args);
          };
        }
        return target[prop];
      },
    });
    const live = new LiveEvents(flaky);
    const mine = viewer(who(ORG));
    await live.subscribe(mine.viewer);
    try {
      const phone = await device('flaky-phone');
      nodesFail = true;
      await live.poll(ORG);
      expect(mine.got).to.deep.equal([]);
      nodesFail = false;
      await live.poll(ORG);
      await live.poll(ORG);
      const states = mine.got
        .filter((e) => e.type === 'device.state' && e.deviceId === phone.id)
        .map((e: any) => `${e.kind} ${e.to}`);
      expect(states).to.deep.equal(['lifecycle AVAILABLE', 'connection CONNECTED']);
    } finally {
      live.close();
    }
  });

  it("delivers to the other viewers when one viewer's visibility cannot be read", async () => {
    const live = new LiveEvents(db, {
      hiddenUdids: async (p) => {
        if (p.actor.id === 'broken') throw new Error('teams away');
        return new Set();
      },
    });
    const broken = viewer(who(ORG, 'broken'));
    const fine = viewer(who(ORG, 'fine'));
    await live.subscribe(broken.viewer);
    await live.subscribe(fine.viewer);
    try {
      await node('mac-two-viewers');
      await live.poll(ORG);
      expect(nodeEvents(broken.got)).to.deep.equal([]);
      expect(nodeEvents(fine.got)).to.deep.equal(['node.online mac-two-viewers']);
    } finally {
      live.close();
    }
  });

  it('closes a viewer that subscribes after close()', async () => {
    const live = new LiveEvents(db);
    live.close();
    const a = viewer(who(ORG, 'late'));
    let closed = '';
    (a.viewer as any).close = (reason: string) => void (closed = reason);
    const stop = await live.subscribe(a.viewer);
    stop();
    expect(closed).to.equal('the Hub is stopping');
    expect((live as any).orgs.size).to.equal(0);
  });

  async function heal(id: string, sessionId: string, udid: string, orgId = ORG, createdAt?: Date) {
    return db.healingEvent.create({
      data: {
        id,
        organizationId: orgId,
        sessionId,
        commandId: 'cmd-1',
        appId: 'com.example.app',
        platform: 'android',
        deviceUdid: udid,
        command: 'findElement',
        strategy: 'id',
        selector: 'login',
        healedStrategy: 'xpath',
        healedSelector: '//android.widget.Button[@text="Log in"]',
        confidence: 0.92,
        tier: 'Fuzzy XML',
        durationMs: 40,
        ...(createdAt ? { createdAt } : {}),
      },
    });
  }
  async function request(id: string, createdById: string, orgId = ORG) {
    return db.sessionRequest.create({
      data: {
        id,
        capabilities: {},
        leaseTtlMs: 60_000,
        organizationId: orgId,
        createdByType: 'user',
        createdById,
        deadlineAt: new Date(Date.now() + 60_000),
      },
    });
  }
  const heals = (got: LiveEvent[]) =>
    got.filter((e) => e.type === 'healing.healed').map((e: any) => `${e.sessionId} ${e.udid}`);

  it('delivers a heal once, with the locators and nothing of the fingerprint', async () => {
    const live = new LiveEvents(db);
    const mine = viewer(who(ORG));
    await live.subscribe(mine.viewer);
    try {
      await request('s-heal-1', 'u1');
      await heal('11111111-0000-4000-8000-000000000001', 's-heal-1', 'heal-phone');
      await live.poll(ORG);
      await live.poll(ORG);
      expect(heals(mine.got)).to.deep.equal(['s-heal-1 heal-phone']);
      const e = mine.got.find((x) => x.type === 'healing.healed') as any;
      expect(Object.keys(e).sort()).to.deep.equal(
        [
          'at',
          'command',
          'confidence',
          'healedSelector',
          'healedStrategy',
          'platform',
          'selector',
          'sessionId',
          'strategy',
          'type',
          'udid',
        ].sort(),
      );
      expect(e).to.include({
        command: 'findElement',
        strategy: 'id',
        selector: 'login',
        healedStrategy: 'xpath',
        confidence: 0.92,
        platform: 'android',
      });
    } finally {
      live.close();
    }
  });

  it("withholds a heal on a team-hidden device from others but shows it to the session's creator", async () => {
    const live = new LiveEvents(db, {
      hiddenUdids: async () => new Set(['heal-secret']),
    });
    const creator = viewer(who(ORG, 'heal-owner'));
    const bystander = viewer(who(ORG, 'heal-bystander'));
    const elsewhere = viewer(who(OTHER, 'heal-owner'));
    await live.subscribe(creator.viewer);
    await live.subscribe(bystander.viewer);
    await live.subscribe(elsewhere.viewer);
    try {
      await request('s-heal-secret', 'heal-owner');
      await request('s-heal-open', 'heal-bystander');
      await heal('11111111-0000-4000-8000-000000000002', 's-heal-secret', 'heal-secret');
      await heal('11111111-0000-4000-8000-000000000003', 's-heal-open', 'heal-open');
      await live.poll(ORG);
      await live.poll(OTHER);
      expect(heals(creator.got)).to.deep.equal([
        's-heal-secret heal-secret',
        's-heal-open heal-open',
      ]);
      expect(heals(bystander.got)).to.deep.equal(['s-heal-open heal-open']);
      // Another organisation's viewer, even with the same actor id, sees none of it.
      expect(heals(elsewhere.got)).to.deep.equal([]);
    } finally {
      live.close();
    }
  });

  it("neither loses nor repeats a heal written in the cursor's millisecond, or committed late", async () => {
    const live = new LiveEvents(db);
    const mine = viewer(who(ORG));
    await live.subscribe(mine.viewer);
    try {
      // Two seconds on, so a heal stamped a second earlier is still after the poll began.
      const first = await heal(
        '11111111-0000-4000-8000-000000000004',
        's-heal-ms',
        'ms-phone',
        ORG,
        new Date(Date.now() + 2_000),
      );
      await live.poll(ORG);
      // Same millisecond as the newest heal read: read again from it, said once.
      await heal(
        '11111111-0000-4000-8000-000000000005',
        's-heal-ms',
        'ms-phone',
        ORG,
        first.createdAt,
      );
      await live.poll(ORG);
      await live.poll(ORG);
      // Stamped before the newest heal (its transaction began earlier) but visible only now.
      await heal(
        '11111111-0000-4000-8000-000000000006',
        's-heal-ms',
        'ms-phone',
        ORG,
        new Date(first.createdAt.getTime() - 1_000),
      );
      await live.poll(ORG);
      await live.poll(ORG);
      const at = first.createdAt.getTime();
      expect(
        mine.got.filter((e) => e.type === 'healing.healed').map((e) => Date.parse(e.at) - at),
      ).to.deep.equal([0, 0, -1_000]);
    } finally {
      live.close();
      // Stamped in the future: they would be news to the next test's viewers.
      await db.healingEvent.deleteMany({ where: { sessionId: 's-heal-ms' } });
    }
  });

  it('says a heal on the edge of the read window once, and still reads one stamped there late', async () => {
    const live = new LiveEvents(db);
    const mine = viewer(who(ORG));
    await live.subscribe(mine.viewer);
    try {
      const t = Date.now() + 1_000;
      await heal(
        '11111111-0000-4000-8000-000000000008',
        's-heal-edge',
        'edge-phone',
        ORG,
        new Date(t),
      );
      await live.poll(ORG);
      await heal(
        '11111111-0000-4000-8000-000000000009',
        's-heal-edge',
        'edge-phone',
        ORG,
        new Date(t + HEAL_LAG_MS),
      );
      await live.poll(ORG);
      // The window now starts exactly at the first heal's stamp: that one is not said again,
      // and another stamped there that commits only now is still read.
      await live.poll(ORG);
      await heal(
        '11111111-0000-4000-8000-00000000000a',
        's-heal-edge',
        'edge-phone',
        ORG,
        new Date(t),
      );
      await live.poll(ORG);
      await live.poll(ORG);
      expect(
        mine.got.filter((e) => e.type === 'healing.healed').map((e) => Date.parse(e.at) - t),
      ).to.deep.equal([0, HEAL_LAG_MS, 0]);
    } finally {
      live.close();
      await db.healingEvent.deleteMany({ where: { sessionId: 's-heal-edge' } });
    }
  });

  it('lets a heal stamped in the future move the window no later than now', async () => {
    const live = new LiveEvents(db);
    const mine = viewer(who(ORG));
    await live.subscribe(mine.viewer);
    try {
      // Another Hub's clock 30 s ahead.
      await heal(
        '11111111-0000-4000-8000-00000000000b',
        's-heal-ahead',
        'ahead-phone',
        ORG,
        new Date(Date.now() + 30_000),
      );
      await live.poll(ORG);
      await heal('11111111-0000-4000-8000-00000000000c', 's-heal-now', 'now-phone');
      await live.poll(ORG);
      await live.poll(ORG);
      expect(heals(mine.got)).to.deep.equal(['s-heal-ahead ahead-phone', 's-heal-now now-phone']);
    } finally {
      live.close();
      await db.healingEvent.deleteMany({ where: { sessionId: 's-heal-ahead' } });
    }
  });

  it("hides a heal on a team pool's device through the real TeamVisibility, except from its creator", async () => {
    const team = await db.team.create({ data: { organizationId: ORG, name: 'heal-team' } });
    await db.teamMember.create({
      data: { teamId: team.id, actorType: 'user', actorId: 'heal-member' },
    });
    const pool = await db.devicePool.create({ data: { organizationId: ORG, name: 'heal-pool' } });
    await db.devicePoolMember.create({
      data: { poolId: pool.id, actorType: 'team', actorId: team.id },
    });
    await db.devicePoolDevice.create({
      data: { organizationId: ORG, udid: 'team-phone', poolId: pool.id },
    });
    const live = new LiveEvents(db, new TeamVisibility(db));
    const member = viewer(who(ORG, 'heal-member'));
    const outsider = viewer(who(ORG, 'heal-outsider'));
    const creator = viewer(who(ORG, 'heal-left-team'));
    await live.subscribe(member.viewer);
    await live.subscribe(outsider.viewer);
    await live.subscribe(creator.viewer);
    try {
      // Started by someone no longer in the team: theirs still shows.
      await request('s-heal-team', 'heal-left-team');
      await heal('11111111-0000-4000-8000-00000000000d', 's-heal-team', 'team-phone');
      await live.poll(ORG);
      expect(heals(member.got)).to.deep.equal(['s-heal-team team-phone']);
      expect(heals(creator.got)).to.deep.equal(['s-heal-team team-phone']);
      expect(heals(outsider.got)).to.deep.equal([]);
    } finally {
      live.close();
      await db.devicePool.delete({ where: { id: pool.id } });
      await db.team.delete({ where: { id: team.id } });
    }
  });

  it("says a booking's changes, never its creation, and hides a team pool's device from outsiders", async () => {
    const team = await db.team.create({ data: { organizationId: ORG, name: 'book-team' } });
    await db.teamMember.create({
      data: { teamId: team.id, actorType: 'user', actorId: 'book-member' },
    });
    const pool = await db.devicePool.create({ data: { organizationId: ORG, name: 'book-pool' } });
    await db.devicePoolMember.create({
      data: { poolId: pool.id, actorType: 'team', actorId: team.id },
    });
    const open = await device('book-open');
    const shut = await device('book-shut');
    await db.devicePoolDevice.create({
      data: { organizationId: ORG, udid: 'book-shut', poolId: pool.id },
    });
    const live = new LiveEvents(db, new TeamVisibility(db));
    const member = viewer(who(ORG, 'book-member'));
    const outsider = viewer(who(ORG, 'book-outsider'));
    const booker = viewer(who(ORG, 'book-left-team'));
    const elsewhere = viewer(who(OTHER, 'book-member'));
    for (const v of [member, outsider, booker, elsewhere]) await live.subscribe(v.viewer);
    const booking = async (deviceId: string, ownerId: string, kind: string) => {
      const id = randomUUID();
      await db.deviceBooking.create({
        data: {
          id,
          organizationId: ORG,
          deviceId,
          ownerType: 'user',
          ownerId,
          startsAt: new Date(Date.now() + 3_600_000),
          endsAt: new Date(Date.now() + 7_200_000),
          state: 'cancelled',
        },
      });
      for (const k of ['created', kind]) {
        await db.deviceBookingEvent.create({
          data: {
            organizationId: ORG,
            bookingId: id,
            kind: k,
            reason: k === 'delayed' ? 'in_use' : null,
          },
        });
      }
      return id;
    };
    const said = (got: LiveEvent[]) =>
      got.filter((e) => e.type.startsWith('booking.')).map((e: any) => `${e.type} ${e.udid}`);
    try {
      const openId = await booking(open.id, 'book-member', 'delayed');
      await booking(shut.id, 'book-left-team', 'cancelled');
      await live.poll(ORG);
      const all = ['booking.delayed book-open', 'booking.cancelled book-shut'];
      expect(said(member.got)).to.deep.equal(all);
      // The booker keeps their own booking on a device hidden from them.
      expect(said(booker.got)).to.deep.equal(all);
      expect(said(outsider.got)).to.deep.equal(['booking.delayed book-open']);
      expect(said(elsewhere.got)).to.deep.equal([]);
      const delayed: any = member.got.find((e) => e.type === 'booking.delayed');
      expect(delayed).to.include({ bookingId: openId, deviceId: open.id, reason: 'in_use' });
      expect(delayed.bookedBy).to.equal('book-member');
      expect(Date.parse(delayed.startsAt)).to.be.lessThan(Date.parse(delayed.endsAt));
    } finally {
      live.close();
      await db.deviceBooking.deleteMany({ where: { organizationId: ORG } });
      await db.devicePool.delete({ where: { id: pool.id } });
      await db.team.delete({ where: { id: team.id } });
    }
  });

  it('announces no heal from before the viewer arrived', async () => {
    await heal(
      '11111111-0000-4000-8000-000000000007',
      's-heal-old',
      'old-phone',
      ORG,
      new Date(Date.now() - 60_000),
    );
    const live = new LiveEvents(db);
    const mine = viewer(who(ORG));
    await live.subscribe(mine.viewer);
    try {
      await live.poll(ORG);
      expect(heals(mine.got)).to.deep.equal([]);
    } finally {
      live.close();
    }
  });

  it('closeWhere closes only the matching viewers and stops the poll after the last', async () => {
    const live = new LiveEvents(db);
    try {
      const closed: string[] = [];
      const mk = (orgId: string, id: string) => {
        const v = viewer(who(orgId, id));
        (v.viewer as any).close = (reason: string) => void closed.push(`${id}: ${reason}`);
        return v;
      };
      const gone = mk(ORG, 'revoked');
      const goneElsewhere = mk(OTHER, 'revoked');
      const stays = mk(ORG, 'bystander');
      await live.subscribe(gone.viewer);
      await live.subscribe(goneElsewhere.viewer);
      await live.subscribe(stays.viewer);

      const n = live.closeWhere((p) => p.actor.id === 'revoked', 'no longer allowed to watch');

      expect(n).to.equal(2);
      expect(closed).to.deep.equal([
        'revoked: no longer allowed to watch',
        'revoked: no longer allowed to watch',
      ]);
      // The other organisation had only the revoked viewer: its poll is gone.
      expect([...(live as any).orgs.keys()]).to.deep.equal([ORG]);
      expect([...(live as any).orgs.get(ORG).viewers]).to.deep.equal([stays.viewer]);
    } finally {
      live.close();
    }
  });
});
