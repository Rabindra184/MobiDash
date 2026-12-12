/**
 * Teams (XEN-150, docs/adr/0038) against a real Postgres: a pool that lists a team grants its
 * devices to the team's members and hides them, and what ran on them, from everyone else below
 * org admin; a key limited to a team counts only that team; apps can belong to a team. Skipped
 * unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { randomUUID } from 'crypto';
import { expect } from 'chai';
import { DeviceState } from '@xenon-device-management/core';
import type { Principal } from '../../src/auth/principal';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { AppLibraryError, AppLibraryService } from '../../src/apps/AppLibraryService';
import { DeviceSetService } from '../../src/device/DeviceSetService';
import { PoolAccessError, SelectorError } from '../../src/device/selection';
import { LeaseService } from '../../src/lease/LeaseService';
import { ReservationManager } from '../../src/reservation/ReservationManager';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { RunHistory } from '../../src/session/RunHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TeamError, TeamService } from '../../src/teams/TeamService';
import { TeamVisibility } from '../../src/teams/TeamVisibility';
import { makeV1TeamRouter } from '../../src/routers/v1-team.router';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER = 'org_other';
const CAPS = ['automation.start', 'device.cleanup', 'stream.open'];

function principal(id: string, extra: Partial<Principal> = {}): Principal {
  return {
    orgId: ORG,
    actor: { type: 'user', id },
    role: 'engineer',
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
    ...extra,
  };
}

(TEST_DATABASE_URL ? describe : describe.skip)('Teams (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let leases: LeaseService;
  let sets: DeviceSetService;
  let teams: TeamService;
  let visibility: TeamVisibility;
  let sessions: LeasedSessionService;
  let reservations: ReservationManager;
  /** On team payments. */
  let alice: Principal;
  /** On no team. */
  let bob: Principal;
  /** On payments and search. */
  let carol: Principal;
  let admin: Principal;
  let strangerId: string;
  let payments: string;
  let search: string;

  before(async () => {
    testDb = createTestDb('teams_test');
    db = testDb.db;
    await db.organization.upsert({
      where: { id: OTHER },
      create: { id: OTHER, name: 'Other', slug: 'other' },
      update: {},
    });
    const ids: Record<string, string> = {};
    for (const name of ['alice', 'bob', 'carol', 'admin', 'stranger']) {
      const user = await db.user.create({ data: { email: `${name}@example.com`, name } });
      await db.membership.create({
        data: {
          userId: user.id,
          organizationId: name === 'stranger' ? OTHER : ORG,
          role: name === 'admin' ? 'org_admin' : 'engineer',
        },
      });
      ids[name] = user.id;
    }
    alice = principal(ids.alice);
    bob = principal(ids.bob);
    carol = principal(ids.carol);
    admin = principal(ids.admin, { role: 'org_admin' });
    strangerId = ids.stranger;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  async function device(udid: string) {
    return db.device.create({
      data: {
        udid,
        host: 'mac-1',
        nodeId: 'node-1',
        name: udid,
        platform: 'android',
        sdk: '15',
        reportedCapabilities: JSON.stringify(CAPS),
        organizationId: ORG,
        lifecycleState: DeviceState.AVAILABLE,
        connectionState: 'CONNECTED',
      },
    });
  }

  beforeEach(async () => {
    await db.libraryApp.deleteMany();
    await db.artifact.deleteMany();
    await db.apiKey.deleteMany();
    await db.devicePool.deleteMany();
    await db.team.deleteMany();
    await db.session.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    for (const udid of ['shared', 'pay-1', 'search-1', 'people-1']) await device(udid);
    leases = new LeaseService(db);
    sets = new DeviceSetService(db);
    teams = new TeamService(db);
    visibility = new TeamVisibility(db);
    sessions = new LeasedSessionService({
      leases,
      queue: new SessionQueue(db),
      selection: sets,
      maxGrantAttempts: 1,
      gateway: { sendCommand: async () => ({}) },
    });
    reservations = new ReservationManager(leases, db);
    payments = (
      await teams.create(ORG, {
        name: 'payments',
        members: [
          { type: 'user', id: alice.actor.id },
          { type: 'user', id: carol.actor.id },
        ],
      })
    ).id;
    search = (
      await teams.create(ORG, { name: 'search', members: [{ type: 'user', id: carol.actor.id }] })
    ).id;
    await sets.create(ORG, 'pool', {
      name: 'pay-pool',
      devices: ['pay-1'],
      members: [{ type: 'team', id: payments }],
    });
    await sets.create(ORG, 'pool', {
      name: 'search-pool',
      devices: ['search-1'],
      members: [{ type: 'team', id: search }],
    });
    // A pool of people only, as before teams: restricts use, hides nothing.
    await sets.create(ORG, 'pool', {
      name: 'people-pool',
      devices: ['people-1'],
      members: [{ type: 'user', id: alice.actor.id }],
    });
  });

  async function freeAll() {
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.updateMany({
      data: { lifecycleState: DeviceState.AVAILABLE, cleanupId: null },
    });
  }

  async function udidOf(p: Principal, caps: Record<string, unknown>): Promise<string | null> {
    const outcome: any = await sessions.create(p, caps);
    return outcome.status === 'ALLOCATED' ? outcome.device.udid : null;
  }

  async function refusal<T extends Error>(
    p: Promise<unknown>,
    type: new (...a: any[]) => T,
  ): Promise<T> {
    try {
      await p;
    } catch (err) {
      if (err instanceof type) return err;
      throw err;
    }
    throw new Error(`expected ${type.name}`);
  }

  it("grants a team pool's devices to the team's members only", async () => {
    expect(await udidOf(alice, { 'appium:udid': 'pay-1' })).to.equal('pay-1');
    await freeAll();
    expect(await udidOf(carol, { 'appium:udid': 'pay-1' })).to.equal('pay-1');
    await freeAll();
    expect(await udidOf(bob, { 'appium:udid': 'pay-1' })).to.equal(null);
    await freeAll();
    // No bypass for an org admin who is not in the team: seeing is not using (ADR-0020).
    expect(await udidOf(admin, { 'appium:udid': 'pay-1' })).to.equal(null);
    await freeAll();
    // Naming the pool works for a member through the team.
    expect(await udidOf(alice, { 'xenon:pool': 'pay-pool' })).to.equal('pay-1');
    await refusal(sessions.create(bob, { 'xenon:pool': 'pay-pool' }), PoolAccessError);
  });

  it('counts only the named team, or the one a key is limited to', async () => {
    // carol is on both teams; naming search keeps her off payments' device.
    expect(await udidOf(carol, { 'appium:udid': 'pay-1', 'xenon:team': 'search' })).to.equal(null);
    await freeAll();
    expect(await udidOf(carol, { 'appium:udid': 'search-1', 'xenon:team': 'search' })).to.equal(
      'search-1',
    );
    await freeAll();
    // A key limited to search: the same, without naming it.
    const keyed = { ...carol, teamId: search };
    expect(await udidOf(keyed, { 'appium:udid': 'pay-1' })).to.equal(null);
    await freeAll();
    expect(await udidOf(keyed, { 'appium:udid': 'search-1' })).to.equal('search-1');
    await freeAll();
    // Unrestricted devices stay reachable through a team.
    expect(await udidOf(keyed, { 'appium:udid': 'shared' })).to.equal('shared');
    // The request is stored with the team's id, so a rename cannot change what it may take.
    const stored = await db.sessionRequest.findMany({ select: { capabilities: true } });
    expect(stored.map((r: any) => r.capabilities['xenon:team'])).to.include(search);
    const named = await refusal(
      sessions.create(keyed, { 'xenon:team': 'payments' }),
      PoolAccessError,
    );
    expect(named.message).to.match(/limited to another team/);
    await refusal(sessions.create(bob, { 'xenon:team': 'payments' }), PoolAccessError);
    await refusal(sessions.create(alice, { 'xenon:team': 'nope' }), SelectorError);
  });

  it('hides team pool devices from everyone the pool does not let in, below org admin', async () => {
    expect([...(await visibility.hiddenUdids(bob))].sort()).to.deep.equal(['pay-1', 'search-1']);
    expect([...(await visibility.hiddenUdids(alice))]).to.deep.equal(['search-1']);
    expect([...(await visibility.hiddenUdids(carol))]).to.deep.equal([]);
    expect([...(await visibility.hiddenUdids({ ...carol, teamId: search }))]).to.deep.equal([
      'pay-1',
    ]);
    expect([...(await visibility.hiddenUdids(admin))]).to.deep.equal([]);
    // A pool of people only hides nothing.
    expect(await visibility.deviceHidden(bob, 'people-1')).to.equal(false);
    // Joining the team shows it at once.
    await teams.addMember(ORG, payments, { type: 'user', id: bob.actor.id });
    expect(await visibility.deviceHidden(bob, 'pay-1')).to.equal(false);
  });

  it('hides a session on a hidden device, except from its creator, and leaves it out of history', async () => {
    const outcome: any = await sessions.create(alice, { 'appium:udid': 'pay-1' });
    expect(outcome.status).to.equal('ALLOCATED');
    const id = outcome.sessionId;
    await db.session.create({
      data: {
        id,
        desiredCapabilities: '{}',
        sessionCapabilities: '{}',
        nodeId: 'node-1',
        hasLiveVideo: false,
        deviceUdid: 'pay-1',
        devicePlatform: 'android',
        deviceVersion: '15',
        organizationId: ORG,
      },
    });
    expect(await visibility.sessionHidden(bob, id)).to.equal(true);
    expect(await visibility.sessionHidden(alice, id)).to.equal(false);
    expect(await visibility.sessionHidden(carol, id)).to.equal(false);
    expect(await visibility.sessionHidden(admin, id)).to.equal(false);
    // An unknown id is not "hidden": the route answers it as before.
    expect(await visibility.sessionHidden(bob, randomUUID())).to.equal(false);

    const runs = new RunHistory(db);
    const listed = async (p: Principal) =>
      (await runs.list(ORG, { scope: await visibility.runScope(p) })).sessions.map((s) => s.id);
    expect(await listed(bob)).to.not.include(id);
    expect(await listed(alice)).to.include(id);
    expect(await listed(admin)).to.include(id);
    expect(
      (await runs.summary(ORG, { scope: await visibility.runScope(bob) })).current.total,
    ).to.equal(0);

    // Taken off the team, alice still sees her own run.
    await teams.removeMember(ORG, payments, alice.actor);
    expect(await visibility.sessionHidden(alice, id)).to.equal(false);
    expect(await listed(alice)).to.include(id);
  });

  it('reserves a team device only for its members, and calls it unknown to others', async () => {
    const err = await reservations
      .reserve(ORG, 'pay-1', bob.actor.id, 600_000, undefined, 'user')
      .then(
        () => null,
        (e: Error) => e,
      );
    expect(err?.message).to.equal('Device not found: pay-1');
    const r = await reservations.reserve(ORG, 'pay-1', alice.actor.id, 600_000, undefined, 'user');
    expect(r.udid).to.equal('pay-1');
    await reservations.release(ORG, 'pay-1', alice.actor.id);
    // A key limited to search cannot reserve payments' device.
    const keyed = await reservations
      .reserve(ORG, 'pay-1', carol.actor.id, 600_000, undefined, 'user', search)
      .then(
        () => null,
        (e: Error) => e,
      );
    expect(keyed?.message).to.equal('Device not found: pay-1');
  });

  it('keeps teams to their organisation and refuses to delete one still in use', async () => {
    const unknown = await refusal(
      teams.create(ORG, { name: 'x', members: [{ type: 'user', id: strangerId }] }),
      TeamError,
    );
    expect(unknown.code).to.equal('unknown_member');
    const taken = await refusal(teams.create(ORG, { name: 'payments' }), TeamError);
    expect(taken.status).to.equal(409);
    const inUse = await refusal(teams.delete(ORG, payments), TeamError);
    expect([inUse.status, inUse.code, inUse.extra.pools]).to.deep.equal([409, 'team_in_use', 1]);
    // Another organisation's team is unknown.
    expect(await teams.delete(OTHER, search)).to.equal(false);
    expect(await teams.get({ ...admin, orgId: OTHER }, search)).to.equal(null);
    // A pool can only list a team of its own organisation.
    const foreign = await db.team.create({ data: { organizationId: OTHER, name: 'theirs' } });
    const wrong = await sets
      .create(ORG, 'pool', { name: 'x', members: [{ type: 'team', id: foreign.id }] })
      .then(
        () => null,
        (e: any) => e,
      );
    expect(wrong?.code).to.equal('unknown_member');
    // Free of pools, it goes.
    const lonely = await teams.create(ORG, { name: 'lonely' });
    expect(await teams.delete(ORG, lonely.id)).to.equal(true);
  });

  it('sets a device limit over PATCH for members:manage only, says what is in use, and audits it', async () => {
    const events: any[] = [];
    const audited = new TeamService(db, { record: async (e: any) => void events.push(e) });
    const appAs = (p: Principal) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.principal = p;
        next();
      });
      app.use('/v1/teams', makeV1TeamRouter(audited));
      return app;
    };
    const viewer = principal(bob.actor.id, { role: 'viewer' });
    await request(await listenLocal(appAs(viewer)))
      .patch(`/v1/teams/${payments}`)
      .send({ maxDevices: 3 })
      .expect(403);
    // Another organisation's admin cannot reach it.
    await request(await listenLocal(appAs({ ...admin, orgId: OTHER })))
      .patch(`/v1/teams/${payments}`)
      .send({ maxDevices: 3 })
      .expect(404);
    await request(await listenLocal(appAs(admin)))
      .patch(`/v1/teams/${payments}`)
      .send({ maxDevices: -1 })
      .expect(400);
    // alice holds a payments device: in use, by count only.
    expect(await udidOf(alice, { 'appium:udid': 'pay-1' })).to.equal('pay-1');
    const set = await request(await listenLocal(appAs(admin)))
      .patch(`/v1/teams/${payments}`)
      .send({ maxDevices: 3 })
      .expect(200);
    expect([set.body.maxDevices, set.body.inUse]).to.deep.equal([3, 1]);
    const listed = await request(await listenLocal(appAs(alice)))
      .get('/v1/teams')
      .expect(200);
    expect(listed.body.teams.find((t: any) => t.id === payments)).to.deep.include({
      maxDevices: 3,
      inUse: 1,
    });
    expect(JSON.stringify(listed.body)).not.to.contain('pay-1');
    const cleared = await request(await listenLocal(appAs(admin)))
      .patch(`/v1/teams/${payments}`)
      .send({ maxDevices: null })
      .expect(200);
    expect(cleared.body.maxDevices).to.equal(null);
    const updates = events.filter((e) => e.action === 'team.update' && e.outcome === 'success');
    expect(updates.map((e) => [e.detail.maxDevicesBefore, e.detail.maxDevicesAfter])).to.deep.equal(
      [
        [null, 3],
        [3, null],
      ],
    );
    // Created with a limit.
    const made = await request(await listenLocal(appAs(admin)))
      .post('/v1/teams')
      .send({ name: 'capped', maxDevices: 0 })
      .expect(201);
    expect([made.body.maxDevices, made.body.inUse]).to.deep.equal([0, 0]);
  });

  it('lists the teams a member is in, and every team to an org admin', async () => {
    const names = async (p: Principal) => (await teams.list(p)).map((t) => t.name);
    expect(await names(admin)).to.deep.equal(['payments', 'search']);
    expect(await names(carol)).to.deep.equal(['payments', 'search']);
    expect(await names({ ...carol, teamId: search })).to.deep.equal(['search']);
    expect(await names(bob)).to.deep.equal([]);
    expect(await teams.get(bob, payments)).to.equal(null);
    expect((await teams.get(alice, payments))?.pools).to.deep.equal(['pay-pool']);
  });

  it("shows a team's app to its members only, and uploads to a key's team", async () => {
    const artifact = async () =>
      db.artifact.create({
        data: {
          id: randomUUID(),
          organizationId: ORG,
          kind: 'app',
          status: 'AVAILABLE',
          objectKey: `k-${randomUUID()}`,
          contentType: 'application/vnd.android.package-archive',
          sizeBytes: 10n,
          sha256: 'a'.repeat(64),
          createdByType: 'user',
          createdById: alice.actor.id,
        },
      });
    const app = async (teamId: string | null) => {
      const a = await artifact();
      return db.libraryApp.create({
        data: {
          id: randomUUID(),
          organizationId: ORG,
          artifactId: a.id,
          platform: 'android',
          packageId: 'com.example',
          name: 'app.apk',
          sizeBytes: 10n,
          sha256: 'a'.repeat(64),
          createdByType: 'user',
          createdById: alice.actor.id,
          teamId,
        },
      });
    };
    // The same bytes may sit once per team and once shared.
    const shared = await app(null);
    const theirs = await app(payments);
    const library = new AppLibraryService({
      db,
      artifacts: {} as any,
      maxBytes: 1 << 20,
      visibility,
    });
    const ids = async (p: Principal) => (await library.list(ORG, {}, p)).map((a) => a.id).sort();
    expect(await ids(bob)).to.deep.equal([shared.id]);
    expect(await ids(alice)).to.deep.equal([shared.id, theirs.id].sort());
    expect(await ids(admin)).to.deep.equal([shared.id, theirs.id].sort());
    expect(await library.get(ORG, theirs.id, bob)).to.equal(null);
    expect(
      await visibility.artifactHidden(bob, {
        ...theirs,
        id: theirs.artifactId,
        kind: 'app',
        sessionId: null,
        deviceId: null,
      }),
    ).to.equal(true);
    expect((await visibility.artifactExclusions(bob))?.ids).to.deep.equal([theirs.artifactId]);
    // An upload is checked for its team before anything is stored: an existing copy is found.
    const spec = { fileName: 'app.apk', sizeBytes: 10, sha256: 'a'.repeat(64) };
    const asKey = await library.startUpload({ ...alice, teamId: payments }, spec);
    expect(asKey).to.deep.include({ status: 'exists' });
    expect((asKey as any).app.id).to.equal(theirs.id);
    const notMine = await refusal(
      library.startUpload(bob, { ...spec, teamId: 'payments' }),
      AppLibraryError,
    );
    expect(notMine.status).to.equal(403);
    const otherTeam = await refusal(
      library.startUpload({ ...carol, teamId: search }, { ...spec, teamId: payments }),
      AppLibraryError,
    );
    expect(otherTeam.status).to.equal(403);
  });

  it('completes an upload with the team it started with, and hides it from others', async () => {
    const artifacts = {
      createUpload: async (orgId: string, actor: any, spec: any) => ({
        row: await db.artifact.create({
          data: {
            id: randomUUID(),
            organizationId: orgId,
            kind: 'app',
            objectKey: `k-${randomUUID()}`,
            contentType: spec.contentType,
            sizeBytes: BigInt(spec.size),
            sha256: spec.sha256,
            createdByType: actor.type,
            createdById: actor.id,
          },
        }),
        upload: { url: 'http://store.invalid/put', method: 'PUT', headers: {} },
      }),
      // Not in storage yet: completion stops here, after the team check.
      verify: async () => ({ status: 'not_uploaded' }),
    };
    const library = new AppLibraryService({
      db,
      artifacts: artifacts as any,
      maxBytes: 1 << 20,
      visibility,
    });
    const started: any = await library.startUpload(alice, {
      fileName: 'pay.apk',
      sizeBytes: 10,
      sha256: 'b'.repeat(64),
      teamId: 'payments',
    });
    expect(started.status).to.equal('upload');
    expect((await db.artifact.findUnique({ where: { id: started.uploadId } })).teamId).to.equal(
      payments,
    );
    // Someone outside the team: unknown, whatever they send.
    const hidden = await refusal(library.completeUpload(bob, started.uploadId), AppLibraryError);
    expect([hidden.status, hidden.code]).to.deep.equal([404, 'not_found']);
    // The uploader gets past the team check to the storage check.
    const pending = await refusal(library.completeUpload(alice, started.uploadId), AppLibraryError);
    expect(pending.code).to.equal('not_uploaded');
  });
});
