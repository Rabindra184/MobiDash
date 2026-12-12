/**
 * Screenshots of a session's device (STR-011), against a real Postgres. The Node is a stub that
 * stores an artifact row the way the real upload path would. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import { DeviceState } from '@xenon-device-management/core';
import { ArtifactService } from '../../src/artifacts/ArtifactService';
import { capabilitiesReader } from '../../src/device/capabilities';
import type { Principal } from '../../src/auth/principal';
import { LeaseService } from '../../src/lease/LeaseService';
import { CommandError } from '../../src/node-gateway/NodeGateway';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import {
  SCREENSHOT_COMMAND,
  ScreenshotError,
  ScreenshotService,
} from '../../src/session/ScreenshotService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { ManualSessions } from '../../src/session/manualSessions';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;

function principal(id: string, role: Principal['role'] = 'engineer', orgId = ORG): Principal {
  return {
    orgId,
    actor: { type: 'user', id },
    role,
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
  };
}
const ME = principal('tester');

(TEST_DATABASE_URL ? describe : describe.skip)('Session screenshots (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let sessions: LeasedSessionService;
  /** What the stub Node does with a device.screenshot; the default stores a screenshot. */
  let onScreenshot: (params: Record<string, any>) => Promise<Record<string, unknown>>;
  let sent: { commandType: string; fencingToken: bigint; params: Record<string, any> }[];
  let supports: boolean;
  let storage: boolean;

  before(async () => {
    testDb = createTestDb('screenshot_test');
    db = testDb.db;
    await db.organization.upsert({
      where: { id: 'org_other' },
      create: { id: 'org_other', name: 'Other', slug: 'other' },
      update: {},
    });
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  async function storedScreenshot(sessionId: string, orgId = ORG): Promise<string> {
    const id = randomUUID();
    const device = await db.device.findFirst({ where: { udid: 'pixel-9' } });
    await db.artifact.create({
      data: {
        id,
        organizationId: orgId,
        kind: 'screenshot',
        status: 'AVAILABLE',
        objectKey: `orgs/${orgId}/artifacts/${id}`,
        contentType: 'image/png',
        sizeBytes: BigInt(1234),
        sha256: 'a'.repeat(64),
        name: 'screenshot-1.png',
        sessionId,
        deviceId: device.id,
        createdByType: 'node',
        createdById: 'node-1',
      },
    });
    return id;
  }

  beforeEach(async () => {
    await db.artifact.deleteMany();
    await db.session.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    await db.device.create({
      data: {
        udid: 'pixel-9',
        host: 'mac-1',
        nodeId: 'node-1',
        name: 'Pixel 9 Pro XL',
        platform: 'android',
        sdk: '17',
        lifecycleState: DeviceState.AVAILABLE,
        connectionState: 'CONNECTED',
      },
    });
    sent = [];
    supports = true;
    storage = true;
    onScreenshot = async (params) => ({
      artifact_id: await storedScreenshot(params.session_id),
      width: 1008,
      height: 2244,
      size_bytes: 1234,
    });
    const gateway = {
      sendCommand: async (_nodeId: string, request: any) => {
        sent.push(request);
        return request.commandType === SCREENSHOT_COMMAND ? onScreenshot(request.params) : {};
      },
      supports: (_nodeId: string, name: string) => name !== SCREENSHOT_COMMAND || supports,
      isConnected: () => true,
    };
    sessions = new LeasedSessionService({
      leases: new LeaseService(db),
      queue: new SessionQueue(db),
      maxGrantAttempts: 1,
      gateway,
      history: new SessionHistory(db),
    });
    const artifacts = new ArtifactService(db, null, null);
    shots = new ScreenshotService({
      sessions,
      leases: new LeaseService(db),
      gateway,
      capabilitiesOf: capabilitiesReader(db),
      manual: new ManualSessions(db),
      artifacts: {
        get storageConfigured() {
          return storage;
        },
        get: (orgId, id) => artifacts.get(orgId, id),
      },
    });
  });
  let shots: ScreenshotService;

  async function failure(p: Promise<unknown>): Promise<ScreenshotError> {
    try {
      await p;
    } catch (err) {
      if (err instanceof ScreenshotError) return err;
      throw err;
    }
    throw new Error('expected a refusal');
  }

  async function session(): Promise<{ sessionId: string; fencingToken: string }> {
    const created: any = await sessions.create(ME, { platformName: 'Android' });
    expect(created.status).to.equal('ALLOCATED');
    return created;
  }

  it('asks the Node for a screenshot under the lease and answers the stored artifact', async () => {
    const { sessionId, fencingToken } = await session();
    const shot = await shots.take(ME, sessionId);
    expect(shot).to.include({ kind: 'screenshot', sessionId, width: 1008, height: 2244 });
    const command = sent.find((c) => c.commandType === SCREENSHOT_COMMAND)!;
    expect(command.params).to.deep.equal({ session_id: sessionId });
    expect(command.fencingToken.toString()).to.equal(fencingToken);
  });

  it("answers 404 for an unknown session and for another organisation's", async () => {
    const { sessionId } = await session();
    expect((await failure(shots.take(ME, randomUUID()))).status).to.equal(404);
    const other = principal('tester', 'org_admin', 'org_other');
    expect((await failure(shots.take(other, sessionId))).status).to.equal(404);
    expect(sent.some((c) => c.commandType === SCREENSHOT_COMMAND)).to.equal(false);
  });

  it("refuses an engineer on someone else's session", async () => {
    const { sessionId } = await session();
    const error = await failure(shots.take(principal('someone-else'), sessionId));
    expect(error.status).to.equal(403);
  });

  it('answers 409 once the session no longer holds its device', async () => {
    const { sessionId } = await session();
    await sessions.end(sessionId, ORG);
    expect((await failure(shots.take(ME, sessionId))).code).to.equal('lease_not_held');
  });

  it('answers 503 without artifact storage and 501 for a Node that cannot take one', async () => {
    const { sessionId } = await session();
    storage = false;
    expect((await failure(shots.take(ME, sessionId))).status).to.equal(503);
    storage = true;
    supports = false;
    const error = await failure(shots.take(ME, sessionId));
    expect([error.status, error.code]).to.deep.equal([501, 'not_supported_by_node']);
  });

  it('refuses a device whose Node says it cannot take one, without asking the Node', async () => {
    const { sessionId } = await session();
    await db.device.updateMany({
      where: { udid: 'pixel-9' },
      data: { reportedCapabilities: JSON.stringify(['app.install', 'device.cleanup']) },
    });
    const error = await failure(shots.take(ME, sessionId));
    expect([error.status, error.code]).to.deep.equal([501, 'unsupported']);
    expect(sent.some((c) => c.commandType === SCREENSHOT_COMMAND)).to.equal(false);
    // Listed: asked as usual.
    await db.device.updateMany({
      where: { udid: 'pixel-9' },
      data: { reportedCapabilities: JSON.stringify(['device.screenshot']) },
    });
    expect((await shots.take(ME, sessionId)).kind).to.equal('screenshot');
  });

  it("passes on the Node's refusal for a platform it cannot capture", async () => {
    const { sessionId } = await session();
    onScreenshot = async () => {
      throw new CommandError(
        'failed',
        'unsupported: screenshots of iOS devices are not supported by this Node yet',
        'unsupported',
      );
    };
    const error = await failure(shots.take(ME, sessionId));
    expect([error.status, error.code]).to.deep.equal([501, 'unsupported']);
  });

  it("never answers an artifact that is not this session's screenshot in this organisation", async () => {
    const { sessionId } = await session();
    onScreenshot = async () => ({ artifact_id: await storedScreenshot(randomUUID()) });
    expect((await failure(shots.take(ME, sessionId))).code).to.equal('screenshot_missing');
    onScreenshot = async () => ({ artifact_id: await storedScreenshot(sessionId, 'org_other') });
    expect((await failure(shots.take(ME, sessionId))).code).to.equal('screenshot_missing');
  });

  /** The dashboard's take control: a manual session of a person signed in by cookie. */
  const TESTER: Principal = { ...principal('tester'), via: 'cookie' };
  async function manualSession(): Promise<string> {
    const created: any = await sessions.create(
      TESTER,
      { platformName: 'Android' },
      { manual: true },
    );
    expect(created.status).to.equal('ALLOCATED');
    return created.sessionId;
  }
  const keptOf = async (id: string) =>
    ((await db.$queryRawUnsafe(`SELECT kept_reason FROM "Session" WHERE id = $1`, id)) as any[])[0]
      .kept_reason;
  const asked = () => sent.filter((c) => c.commandType === SCREENSHOT_COMMAND).length;

  it('a screenshot by the creator keeps the session before the Node is asked, even when the capture fails', async () => {
    const id = await manualSession();
    onScreenshot = async () => {
      throw new CommandError('failed', 'screenshot_failed: no picture', 'screenshot_failed');
    };
    expect((await failure(shots.take(TESTER, id))).code).to.equal('screenshot_failed');
    expect(asked()).to.equal(1);
    expect(await keptOf(id)).to.equal('screenshot');
  });

  it('a screenshot the Hub refuses before asking the Node keeps nothing', async () => {
    const id = await manualSession();
    supports = false;
    expect((await failure(shots.take(TESTER, id))).code).to.equal('not_supported_by_node');
    supports = true;
    await db.device.updateMany({
      where: { udid: 'pixel-9' },
      data: { reportedCapabilities: JSON.stringify(['device.cleanup']) },
    });
    expect((await failure(shots.take(TESTER, id))).code).to.equal('unsupported');
    expect(asked()).to.equal(0);
    expect(await keptOf(id)).to.equal(null);
  });

  it("an admin's screenshot on someone's unkept session is 409 manual_not_kept, sends nothing and keeps nothing", async () => {
    const id = await manualSession();
    const admin = principal('admin', 'org_admin');
    const error = await failure(shots.take(admin, id));
    expect([error.status, error.code, error.message]).to.deep.equal([
      409,
      'manual_not_kept',
      'the tester has not kept this session',
    ]);
    expect(asked()).to.equal(0);
    expect(await keptOf(id)).to.equal(null);

    // Once the tester keeps it, the admin's screenshot follows the existing rules.
    await new ManualSessions(db).keep(TESTER, id, 'keep');
    expect((await shots.take(admin, id)).kind).to.equal('screenshot');
    expect(asked()).to.equal(1);
  });

  it("refuses an engineer on someone else's unkept session as before, 403", async () => {
    const id = await manualSession();
    expect((await failure(shots.take(principal('someone-else'), id))).status).to.equal(403);
    expect(await keptOf(id)).to.equal(null);
  });
});
