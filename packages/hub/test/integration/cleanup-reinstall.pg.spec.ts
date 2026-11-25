/**
 * Reinstalling an iPhone app from the app library during cleanup (ADR-0013), on the real Hub with
 * real Postgres and MinIO: the Hub tells a Node it may ask (`reinstall` on `device.cleanup`), and
 * answers `app.reinstall_request` with a signed download only for the cleaning device's own
 * organisation, the exact installed version, a build the device can install, and only while that
 * cleanup round is open.
 *
 * Skipped unless both XENON_TEST_DATABASE_URL and XENON_TEST_S3_ENDPOINT are set (see
 * artifacts.pg.spec.ts for the MinIO container).
 */
import { expect } from 'chai';
import { createHash, randomUUID } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { createHubServer } from '../../src/server';
import type { ArtifactStorageConfig } from '../../src/artifacts/config';
import { ALL_COMMANDS, FakeNode } from '../support/FakeNode';
import { TEST_IPHONE, ipa } from '../support/appFixtures';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const S3_ENDPOINT = process.env.XENON_TEST_S3_ENDPOINT;
const ORG_A = 'org_reinstall_a';
const ORG_B = 'org_reinstall_b';
const OTHER_IPHONE = '00008150-000OTHERIPHONE2';
const B_IPHONE = '00008150-000ORGBIPHONE03';
const V1 = '/xenon/api/v1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
type Headers = Record<string, string>;

(TEST_DATABASE_URL && S3_ENDPOINT ? describe : describe.skip)(
  'Reinstall from the app library during cleanup (real Hub, real Postgres, MinIO)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let nodeA: FakeNode;
    let nodeB: FakeNode;
    let asA: Headers;
    let asB: Headers;
    let n = 0;
    const shop = ipa('com.example.shop', '2.0', '7');

    const storage: ArtifactStorageConfig = {
      bucket: `xenon-reinstall-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      region: 'us-east-1',
      endpoint: S3_ENDPOINT,
      publicEndpoint: S3_ENDPOINT,
      accessKeyId: process.env.XENON_TEST_S3_ACCESS_KEY_ID ?? 'xenontest',
      secretAccessKey: process.env.XENON_TEST_S3_SECRET_ACCESS_KEY ?? 'xenontest-secret',
      forcePathStyle: true,
      sse: 'AES256',
      uploadTtlSeconds: 300,
      downloadTtlSeconds: 60,
      maxBytes: 1024 * 1024,
      createBucket: true,
    };

    const until = async (what: string, check: () => Promise<boolean>, tries = 400) => {
      for (let i = 0; i < tries && !(await check()); i++) await sleep(25);
      expect(await check(), what).to.equal(true);
    };

    async function keyOf(orgId: string) {
      const sa = await db.serviceAccount.create({
        data: { organizationId: orgId, name: `sa-${++n}`, role: 'engineer', createdBy: 'test' },
      });
      const { key } = await new ApiKeyService(db).create({
        orgId,
        owner: { type: 'service_account', id: sa.id },
        name: `key-${n}`,
        scopes: 'all',
      });
      return { 'X-Xenon-API-Key': key };
    }

    const call = (method: 'post' | 'delete', path: string, h: Headers, body?: object) => {
      const r = (request(server) as any)[method](path).set(h);
      return body === undefined ? r : r.send(body);
    };

    async function upload(bytes: Buffer, headers: Headers) {
      const started = await call('post', `${V1}/apps/uploads`, headers, {
        fileName: 'shop.ipa',
        sizeBytes: bytes.length,
        sha256: sha256(bytes),
      });
      expect(started.status, JSON.stringify(started.body)).to.equal(201);
      const put = await FakeNode.putUpload(started.body.upload, bytes);
      expect(put.status, put.body).to.equal(200);
      const done = await call(
        'post',
        `${V1}/apps/uploads/${started.body.uploadId}/complete`,
        headers,
      );
      expect(done.status, JSON.stringify(done.body)).to.equal(201);
      return done.body.app;
    }

    /**
     * Run a session on `udid` and end it; resolves with the `device.cleanup` the Node got, while
     * the Node is still "cleaning" (it answers after `node.cleanupDelayMs`).
     */
    async function cleaning(node: FakeNode, udid: string, headers: Headers) {
      const started = await call('post', `${V1}/sessions`, headers, {
        capabilities: { platformName: 'iOS', 'appium:udid': udid },
        waitMs: 10_000,
      });
      expect(started.status, JSON.stringify(started.body)).to.equal(201);
      const before = node.cleanups.length;
      await call('delete', `${V1}/sessions/${started.body.sessionId}`, headers);
      await until('the Node is cleaning the device', async () => node.cleanups.length > before);
      return node.cleanups[node.cleanups.length - 1];
    }

    const stateOf = async (udid: string) =>
      (await db.device.findFirst({ where: { udid } })).lifecycleState;

    const ask = (node: FakeNode, udid: string, commandId: string, extra: object = {}) =>
      node.requestReinstall({
        request_id: randomUUID(),
        device_udid: udid,
        command_id: commandId,
        package_id: 'com.example.shop',
        version: '2.0',
        build_number: '7',
        ...extra,
      });

    before(async () => {
      testDb = createTestDb('cleanup_reinstall_test');
      db = testDb.db;
      await db.organization.create({ data: { id: ORG_A, name: 'Org A', slug: 'org-reinstall-a' } });
      await db.organization.create({ data: { id: ORG_B, name: 'Org B', slug: 'org-reinstall-b' } });
      asA = await keyOf(ORG_A);
      asB = await keyOf(ORG_B);
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-me',
        apiKey: `bootstrap-${randomUUID()}`,
        allowedOrigins: [],
        isMultiNode: true,
        devMode: false,
        artifacts: storage,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      nodeA = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      nodeB = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      for (const [node, name, org] of [
        [nodeA, 'reinstall-mac-a', ORG_A],
        [nodeB, 'reinstall-mac-b', ORG_B],
      ] as const) {
        await node.connect({ name, enrollmentToken: 'enroll-me', supportedCommands: ALL_COMMANDS });
        await db.node.update({ where: { id: node.nodeId }, data: { organizationId: org } });
        // Long enough to ask the Hub several times while the device is in CLEANUP, on a slow CI
        // machine too.
        node.cleanupDelayMs = 6000;
      }
      nodeA.inventory([
        { udid: TEST_IPHONE, platform: 'ios' },
        { udid: OTHER_IPHONE, platform: 'ios' },
      ]);
      nodeB.inventory([{ udid: B_IPHONE, platform: 'ios' }]);
      await until('devices registered', async () => (await db.device.count()) === 3);
      // The build's profile lists TEST_IPHONE only.
      await upload(shop, asA);
    });

    after(async () => {
      await nodeA?.crash();
      await nodeB?.crash();
      const settled = async () => (await db.node.count({ where: { status: 'ONLINE' } })) === 0;
      for (let i = 0; i < 100 && !(await settled()); i++) await sleep(20);
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
    });

    it('offers the exact build, as a working signed download, only during the cleanup round', async () => {
      const command = await cleaning(nodeA, TEST_IPHONE, asA);
      expect(command.params.reinstall, 'the Hub says it answers reinstall requests').to.equal(true);
      expect(await stateOf(TEST_IPHONE)).to.equal('CLEANUP');

      const answer = await ask(nodeA, TEST_IPHONE, command.command_id);
      expect(answer.status, JSON.stringify(answer)).to.equal('ok');
      expect(answer.app).to.include({ size_bytes: shop.length, sha256: sha256(shop) });
      const fetched = await fetch(answer.app!.download.url);
      expect(fetched.status).to.equal(200);
      expect(sha256(Buffer.from(await fetched.arrayBuffer()))).to.equal(sha256(shop));

      // Another version, build number or app: nothing to reinstall, and no link.
      for (const other of [
        { version: '2.1' },
        { build_number: '8' },
        { package_id: 'com.example.other' },
        { version: undefined, build_number: undefined },
      ]) {
        const none = await ask(nodeA, TEST_IPHONE, command.command_id, other);
        expect(none.status, JSON.stringify(other)).to.equal('none');
        expect(none.app).to.equal(undefined);
      }

      // Not this round, not this Node's device, not another Node's device.
      const stale = await ask(nodeA, TEST_IPHONE, 'cleanup:some-earlier-round');
      expect(stale).to.deep.include({ status: 'error' });
      expect(stale.error?.code).to.equal('not_cleaning');
      const foreign = await ask(nodeA, B_IPHONE, command.command_id);
      expect(foreign.error?.code).to.equal('unknown_device');
      const thief = await ask(nodeB, TEST_IPHONE, command.command_id);
      expect(thief.error?.code).to.equal('unknown_device');

      // Once the round is over, its command id opens nothing.
      await until('cleaned', async () => (await stateOf(TEST_IPHONE)) === 'AVAILABLE');
      const late = await ask(nodeA, TEST_IPHONE, command.command_id);
      expect(late.error?.code).to.equal('not_cleaning');
    });

    it('names no build the device could not install: it would be uninstalled for nothing', async () => {
      const command = await cleaning(nodeA, OTHER_IPHONE, asA);
      const answer = await ask(nodeA, OTHER_IPHONE, command.command_id);
      expect(answer.status, JSON.stringify(answer)).to.equal('none');
      expect(answer.reason).to.include('provisioning profile');
      expect(answer.app).to.equal(undefined);
      await until('cleaned', async () => (await stateOf(OTHER_IPHONE)) === 'AVAILABLE');
    });

    it("never offers another organisation's build", async () => {
      const command = await cleaning(nodeB, B_IPHONE, asB);
      expect(await stateOf(B_IPHONE)).to.equal('CLEANUP');
      const answer = await ask(nodeB, B_IPHONE, command.command_id);
      expect(answer.status, JSON.stringify(answer)).to.equal('none');
      expect(answer.app).to.equal(undefined);
      await until('cleaned', async () => (await stateOf(B_IPHONE)) === 'AVAILABLE');
    });
  },
);
