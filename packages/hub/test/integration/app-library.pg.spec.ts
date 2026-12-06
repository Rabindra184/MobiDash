/**
 * The v1 app library end to end (XEN-111), on the real Hub with real Postgres and MinIO: upload an
 * APK once through a presigned PUT, the Hub reads its identity from the stored file, the
 * organisation lists it, and installs, uninstalls, launches and terminates it through a FakeNode
 * on the device its session holds, fenced on that lease. Another organisation gets 404 throughout.
 *
 * Skipped unless both XENON_TEST_DATABASE_URL and XENON_TEST_S3_ENDPOINT are set (see
 * artifacts.pg.spec.ts for the MinIO container).
 */
import { expect } from 'chai';
import { createHash, randomUUID } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { AppLibraryError, AppLibraryService } from '../../src/apps/AppLibraryService';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import type { Principal } from '../../src/auth/principal';
import { createHubServer } from '../../src/server';
import { TeamVisibility } from '../../src/teams/TeamVisibility';
import { ArtifactService } from '../../src/artifacts/ArtifactService';
import { ArtifactStore } from '../../src/artifacts/ArtifactStore';
import type { ArtifactStorageConfig } from '../../src/artifacts/config';
import { ALL_COMMANDS, FakeNode } from '../support/FakeNode';
import { apk, ipa, simulatorApp, zip } from '../support/appFixtures';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const S3_ENDPOINT = process.env.XENON_TEST_S3_ENDPOINT;
const S3_KEY_ID = process.env.XENON_TEST_S3_ACCESS_KEY_ID ?? 'xenontest';
const S3_SECRET = process.env.XENON_TEST_S3_SECRET_ACCESS_KEY ?? 'xenontest-secret';
const ORG_A = 'org_apps_a';
const ORG_B = 'org_apps_b';
const V1 = '/xenon/api/v1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
type Headers = Record<string, string>;

(TEST_DATABASE_URL && S3_ENDPOINT ? describe : describe.skip)(
  'App library (real Hub, real Postgres, MinIO)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let nodeA: FakeNode;
    let nodeB: FakeNode;
    let asA: Headers;
    let asA2: Headers;
    let asB: Headers;
    let viewerA: Headers;
    let s3: S3Client;
    const bucket = `xenon-apps-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    let n = 0;
    const sessions: { id: string; headers: Headers }[] = [];

    const storage: ArtifactStorageConfig = {
      bucket,
      region: 'us-east-1',
      endpoint: S3_ENDPOINT,
      publicEndpoint: S3_ENDPOINT,
      accessKeyId: S3_KEY_ID,
      secretAccessKey: S3_SECRET,
      forcePathStyle: true,
      sse: 'AES256',
      uploadTtlSeconds: 300,
      downloadTtlSeconds: 60,
      maxBytes: 1024 * 1024,
      createBucket: true,
    };

    const until = async (what: string, check: () => Promise<boolean>, tries = 200) => {
      for (let i = 0; i < tries && !(await check()); i++) await sleep(25);
      expect(await check(), what).to.equal(true);
    };

    async function keyOf(orgId: string, role = 'engineer') {
      const sa = await db.serviceAccount.create({
        data: { organizationId: orgId, name: `sa-${++n}`, role, createdBy: 'test' },
      });
      const { key } = await new ApiKeyService(db).create({
        orgId,
        owner: { type: 'service_account', id: sa.id },
        name: `key-${n}`,
        scopes: 'all',
      });
      return { 'X-Xenon-API-Key': key };
    }

    const call = (method: 'get' | 'post' | 'delete', path: string, h: Headers, body?: object) => {
      const r = (request(server) as any)[method](path).set(h);
      return body === undefined ? r : r.send(body);
    };

    /** Start, PUT and complete one upload; returns the complete response. */
    async function upload(bytes: Buffer, fileName = 'shop.apk', headers = asA) {
      const started = await call('post', `${V1}/apps/uploads`, headers, {
        fileName,
        sizeBytes: bytes.length,
        sha256: sha256(bytes),
      });
      if (started.status === 200) return started;
      expect(started.status, JSON.stringify(started.body)).to.equal(201);
      const put = await FakeNode.putUpload(started.body.upload, bytes);
      expect(put.status, put.body).to.equal(200);
      return call('post', `${V1}/apps/uploads/${started.body.uploadId}/complete`, headers);
    }

    async function session(udid: string, headers = asA, platformName = 'Android'): Promise<string> {
      const res = await call('post', `${V1}/sessions`, headers, {
        capabilities: { platformName, 'appium:udid': udid },
        waitMs: 10_000,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      sessions.push({ id: res.body.sessionId, headers });
      return res.body.sessionId;
    }

    async function end(id: string, headers = asA) {
      await call('delete', `${V1}/sessions/${id}`, headers);
    }

    before(async () => {
      testDb = createTestDb('app_library_test');
      db = testDb.db;
      await db.organization.create({ data: { id: ORG_A, name: 'Org A', slug: 'org-apps-a' } });
      await db.organization.create({ data: { id: ORG_B, name: 'Org B', slug: 'org-apps-b' } });
      asA = await keyOf(ORG_A);
      asA2 = await keyOf(ORG_A);
      asB = await keyOf(ORG_B);
      viewerA = await keyOf(ORG_A, 'viewer');
      s3 = new S3Client({
        endpoint: S3_ENDPOINT,
        region: 'us-east-1',
        forcePathStyle: true,
        credentials: { accessKeyId: S3_KEY_ID, secretAccessKey: S3_SECRET },
      });
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-me',
        apiKey: `bootstrap-${randomUUID()}`,
        allowedOrigins: [],
        devMode: false,
        artifacts: storage,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      nodeA = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      nodeB = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await nodeA.connect({
        name: 'apps-mac-a',
        enrollmentToken: 'enroll-me',
        supportedCommands: ALL_COMMANDS,
      });
      // An older Node: no app commands.
      await nodeB.connect({ name: 'apps-mac-b', enrollmentToken: 'enroll-me' });
      await db.node.update({ where: { id: nodeA.nodeId }, data: { organizationId: ORG_A } });
      await db.node.update({ where: { id: nodeB.nodeId }, data: { organizationId: ORG_A } });
      nodeA.inventory([
        { udid: 'pixel-a', platform: 'android' },
        { udid: 'pixel-a2', platform: 'android' },
        { udid: 'iphone-a', platform: 'ios' },
        { udid: 'sim-a', platform: 'ios', device_type: 'simulator' },
      ]);
      nodeB.inventory([{ udid: 'old-node-pixel', platform: 'android' }]);
      await until('devices in org A', async () => {
        return (await db.device.count({ where: { organizationId: ORG_A } })) === 5;
      });
      await until('bucket created', async () => {
        try {
          await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: 'probe' }));
          return true;
        } catch (err: any) {
          return err?.$metadata?.httpStatusCode === 404 && err?.name === 'NotFound';
        }
      });
    });

    after(async () => {
      for (const s of sessions) await end(s.id, s.headers);
      await nodeA?.crash();
      await nodeB?.crash();
      const settled = async () =>
        (await db.node.count({ where: { status: 'ONLINE' } })) === 0 &&
        (await db.device.count({ where: { connectionState: { not: 'DISCONNECTED' } } })) === 0;
      for (let i = 0; i < 100 && !(await settled()); i++) await sleep(20);
      if (server) await new Promise((resolve) => server.close(resolve));
      s3?.destroy();
      if (testDb) await testDb.drop();
    });

    it('uploads an APK once, reads its identity from the stored file, and lists it', async () => {
      const bytes = apk('com.example.shop', 42, '1.2.3');
      // The name says IPA; the bytes say APK, and the bytes win.
      const done = await upload(bytes, 'misnamed.ipa');
      expect(done.status, JSON.stringify(done.body)).to.equal(201);
      expect(done.body.app).to.include({
        platform: 'android',
        packageId: 'com.example.shop',
        version: '1.2.3',
        buildNumber: '42',
        name: 'misnamed.ipa',
        sizeBytes: bytes.length,
        sha256: sha256(bytes),
      });
      const appId = done.body.app.id;

      // Stored once, under the organisation's prefix, encrypted.
      const artifact = await db.artifact.findUnique({ where: { id: done.body.app.artifactId } });
      expect(artifact).to.include({ organizationId: ORG_A, kind: 'app', status: 'AVAILABLE' });
      const head = await s3.send(
        new HeadObjectCommand({ Bucket: bucket, Key: artifact.objectKey }),
      );
      expect(head.ServerSideEncryption).to.equal('AES256');

      // The same bytes again: nothing to upload, the same app.
      const again = await call('post', `${V1}/apps/uploads`, asA, {
        fileName: 'shop.apk',
        sizeBytes: bytes.length,
        sha256: sha256(bytes),
      });
      expect(again.status).to.equal(200);
      expect(again.body).to.deep.include({ upload: null });
      expect(again.body.app.id).to.equal(appId);

      const listed = await call('get', `${V1}/apps?platform=android`, viewerA).expect(200);
      expect(listed.body.items.map((a: any) => a.id)).to.include(appId);
      expect((await call('get', `${V1}/apps?platform=ios`, viewerA)).body.items).to.deep.equal([]);
      const byPackage = await call('get', `${V1}/apps?packageId=com.example.shop`, asA);
      expect(byPackage.body.items).to.have.length(1);

      // A signed download of exactly these bytes.
      const signed = await call('get', `${V1}/apps/${appId}/download`, viewerA).expect(200);
      const fetched = Buffer.from(await (await fetch(signed.body.url)).arrayBuffer());
      expect(sha256(fetched)).to.equal(sha256(bytes));

      // Audited without any URL.
      const event = await db.auditEvent.findFirst({
        where: { organizationId: ORG_A, action: 'app.upload', targetId: appId },
      });
      expect(event).to.include({ outcome: 'success', targetType: 'app' });
      expect(
        JSON.stringify(event, (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
      ).to.not.match(/X-Amz|https?:/);
    });

    it('reads an IPA too, and hides the library from another organisation', async () => {
      const done = await upload(ipa('com.example.Shop', '2.0', '7', true), 'Shop.ipa');
      expect(done.status, JSON.stringify(done.body)).to.equal(201);
      expect(done.body.app).to.include({ platform: 'ios', packageId: 'com.example.Shop' });
      const id = done.body.app.id;

      expect((await call('get', `${V1}/apps`, asB).expect(200)).body.items).to.deep.equal([]);
      for (const path of [`${V1}/apps/${id}`, `${V1}/apps/${id}/download`]) {
        expect((await call('get', path, asB)).status, path).to.equal(404);
      }
      expect((await call('delete', `${V1}/apps/${id}`, asB)).status).to.equal(404);
      // B completing A's upload is an unknown upload.
      const complete = await call(
        'post',
        `${V1}/apps/uploads/${done.body.app.artifactId}/complete`,
        asB,
      );
      expect(complete.status).to.equal(404);
      expect((await call('get', `${V1}/apps/${id}`, asA)).status).to.equal(200);
    });

    it('refuses a file that is not an app, and removes it from storage', async () => {
      const bytes = zip([{ name: 'notes.txt', data: Buffer.from(`hello ${randomUUID()}`) }]);
      const started = await call('post', `${V1}/apps/uploads`, asA, {
        fileName: 'shop.apk',
        sizeBytes: bytes.length,
        sha256: sha256(bytes),
      });
      // Completing before the PUT: nothing there yet.
      const early = await call('post', `${V1}/apps/uploads/${started.body.uploadId}/complete`, asA);
      expect(early.status).to.equal(409);
      expect(early.body.error).to.equal('not_uploaded');
      await FakeNode.putUpload(started.body.upload, bytes);
      const done = await call('post', `${V1}/apps/uploads/${started.body.uploadId}/complete`, asA);
      expect(done.status).to.equal(422);
      expect(done.body.error).to.equal('invalid_app');
      const row = await db.artifact.findUnique({ where: { id: started.body.uploadId } });
      expect(row.status).to.equal('FAILED');
      let gone = false;
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: row.objectKey }));
      } catch (err: any) {
        gone = err?.$metadata?.httpStatusCode === 404;
      }
      expect(gone, 'object deleted').to.equal(true);
    });

    it('checks upload requests and permissions', async () => {
      const body = { fileName: 'a.apk', sizeBytes: 10, sha256: 'a'.repeat(64) };
      expect((await call('post', `${V1}/apps/uploads`, viewerA, body)).status).to.equal(403);
      const bad = [
        { ...body, sha256: 'xyz' },
        { ...body, sizeBytes: 0 },
        { ...body, fileName: 'a.tar' },
      ];
      for (const b of bad) {
        expect(
          (await call('post', `${V1}/apps/uploads`, asA, b)).status,
          JSON.stringify(b),
        ).to.equal(400);
      }
      const huge = { ...body, sizeBytes: storage.maxBytes + 1 };
      expect((await call('post', `${V1}/apps/uploads`, asA, huge)).status).to.equal(413);
    });

    it("installs, launches, terminates and uninstalls on the session's device, fenced on its lease", async () => {
      const bytes = apk('com.example.install', 3, '3.0');
      const appId = (await upload(bytes, 'install.apk')).body.app.id;
      const sessionId = await session('pixel-a');
      const lease = await db.deviceLease.findFirst({
        where: { ownerId: sessionId, state: 'ACTIVE' },
      });

      for (const action of ['install', 'launch', 'terminate', 'uninstall']) {
        const res = await call('post', `${V1}/apps/${appId}/${action}`, asA, { sessionId });
        expect(res.status, `${action}: ${JSON.stringify(res.body)}`).to.equal(200);
        expect(res.body).to.include({ appId, packageId: 'com.example.install', udid: 'pixel-a' });
        const sent = nodeA.appCommands[nodeA.appCommands.length - 1];
        expect(sent.command_type).to.equal(`app.${action}`);
        expect(sent.device_udid).to.equal('pixel-a');
        expect(sent.fencing_token).to.equal(lease.fencingToken.toString());
        expect(sent.params.package_id).to.equal('com.example.install');
      }

      // The install carried a short-lived URL of exactly the app's bytes, and its checksum.
      const install = nodeA.appCommands.find((c) => c.command_type === 'app.install')!;
      expect(install.params).to.include({
        platform: 'android',
        size_bytes: bytes.length,
        sha256: sha256(bytes),
        app_id: appId,
      });
      const download: any = install.params.download;
      const fetched = Buffer.from(await (await fetch(download.url)).arrayBuffer());
      expect(sha256(fetched)).to.equal(sha256(bytes));

      // Every action audited, and never the URL.
      const events = await db.auditEvent.findMany({
        where: { organizationId: ORG_A, targetId: appId, action: { startsWith: 'app.' } },
      });
      expect(events.map((e: any) => e.action)).to.include.members([
        'app.install',
        'app.launch',
        'app.terminate',
        'app.uninstall',
      ]);
      expect(
        JSON.stringify(events, (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
      ).to.not.include(download.url.split('?')[1]);

      // Once the session is over there is no lease to act under.
      await end(sessionId);
      const late = await call('post', `${V1}/apps/${appId}/launch`, asA, { sessionId });
      expect(late.status).to.equal(409);
      expect(late.body.error).to.equal('lease_not_held');
    });

    it("refuses someone else's session, a wrong platform, another organisation and an older Node", async () => {
      const android = (await upload(apk('com.example.rules'), 'rules.apk')).body.app.id;
      const iosApp = (await upload(ipa('com.example.Rules'), 'Rules.ipa')).body.app.id;
      const sessionId = await session('pixel-a2');
      const before = nodeA.appCommands.length;

      // Another engineer of the same organisation: the session is not theirs.
      const theirs = await call('post', `${V1}/apps/${android}/launch`, asA2, { sessionId });
      expect(theirs.status).to.equal(403);
      // A viewer cannot control devices at all.
      expect(
        (await call('post', `${V1}/apps/${android}/launch`, viewerA, { sessionId })).status,
      ).to.equal(403);
      // Another organisation: neither the app nor the session exists.
      expect(
        (await call('post', `${V1}/apps/${android}/launch`, asB, { sessionId })).status,
      ).to.equal(404);
      // An unknown session.
      const unknown = await call('post', `${V1}/apps/${android}/launch`, asA, {
        sessionId: randomUUID(),
      });
      expect(unknown.status).to.equal(404);
      expect((await call('post', `${V1}/apps/${android}/launch`, asA, {})).status).to.equal(400);
      // An iOS app on an Android device.
      const wrong = await call('post', `${V1}/apps/${iosApp}/install`, asA, { sessionId });
      expect(wrong.status).to.equal(422);
      expect(wrong.body.error).to.equal('platform_mismatch');
      expect(nodeA.appCommands.length, 'nothing reached the Node').to.equal(before);

      // A Node that does not list the app commands is never sent one.
      const old = await session('old-node-pixel');
      const unsupported = await call('post', `${V1}/apps/${android}/install`, asA, {
        sessionId: old,
      });
      expect(unsupported.status).to.equal(501);
      expect(unsupported.body.error).to.equal('not_supported_by_node');
      expect(nodeB.commands.some((c) => c.command_type.startsWith('app.'))).to.equal(false);
    });

    it("passes the Node's refusal on with its code", async () => {
      const appId = (await upload(apk('com.example.failing'), 'failing.apk')).body.app.id;
      // pixel-a is free again once the install test's session has been cleaned up.
      const sessionId = await session('pixel-a');
      try {
        nodeA.appBehaviour = 'error';
        nodeA.appErrorCode = 'install_failed';
        const failed = await call('post', `${V1}/apps/${appId}/install`, asA, { sessionId });
        expect(failed.status).to.equal(422);
        expect(failed.body).to.include({
          error: 'install_failed',
          message: 'simulated app failure',
        });
        nodeA.appErrorCode = 'unsupported';
        expect(
          (await call('post', `${V1}/apps/${appId}/launch`, asA, { sessionId })).status,
        ).to.equal(501);
        const event = await db.auditEvent.findFirst({
          where: { action: 'app.install', targetId: appId, outcome: 'failure' },
        });
        expect(event, 'failure audited').to.not.equal(null);
      } finally {
        nodeA.appBehaviour = 'ok';
      }
    });

    it('records signing, and refuses unsigned and App Store builds at upload (XEN-112)', async () => {
      const signed = await upload(apk('com.example.signed', 1, '1', 'v2'), 'signed.apk');
      expect(signed.status, JSON.stringify(signed.body)).to.equal(201);
      expect(signed.body.app.signing).to.deep.equal({ platform: 'android', schemes: ['v2', 'v3'] });

      const unsigned = await upload(apk('com.example.unsigned', 1, '1', 'none'), 'unsigned.apk');
      expect(unsigned.status).to.equal(422);
      expect(unsigned.body.error).to.equal('unsigned');
      const store = await upload(
        ipa('com.example.Store', '1', '1', false, { getTaskAllow: false }),
        'Store.ipa',
      );
      expect(store.status).to.equal(422);
      expect(store.body.error).to.equal('app_store_profile');
      expect(store.body.message).to.match(/App Store/);
      const failed = await db.auditEvent.findFirst({
        where: {
          organizationId: ORG_A,
          action: 'app.upload',
          outcome: 'failure',
          reason: { contains: 'App Store' },
        },
      });
      expect(failed, 'refusal audited').to.not.equal(null);
      expect(
        (await call('get', `${V1}/apps?packageId=com.example.unsigned`, asA)).body.items,
      ).to.deep.equal([]);
    });

    it('installs an iOS build only on a device its profile names (XEN-112)', async () => {
      const elsewhere = await upload(
        ipa('com.example.Elsewhere', '1', '1', false, { devices: ['SOMEONE-ELSE'] }),
        'Elsewhere.ipa',
      );
      expect(elsewhere.status, JSON.stringify(elsewhere.body)).to.equal(201);
      expect(elsewhere.body.app.signing.profile).to.include({ kind: 'development' });
      const here = await upload(
        ipa('com.example.Here', '1', '1', false, { devices: ['iphone-a'] }),
        'Here.ipa',
      );
      const sessionId = await session('iphone-a', asA, 'iOS');
      const before = nodeA.appCommands.length;
      const refused = await call('post', `${V1}/apps/${elsewhere.body.app.id}/install`, asA, {
        sessionId,
      });
      expect(refused.status).to.equal(422);
      expect(refused.body.error).to.equal('device_not_provisioned');
      expect(refused.body.message).to.include('iphone-a');
      expect(nodeA.appCommands.length, 'nothing reached the Node').to.equal(before);
      const ok = await call('post', `${V1}/apps/${here.body.app.id}/install`, asA, { sessionId });
      expect(ok.status, JSON.stringify(ok.body)).to.equal(200);
      expect(nodeA.appCommands[nodeA.appCommands.length - 1].params).to.include({
        platform: 'ios',
      });
      await end(sessionId);
    });

    it('takes a zipped simulator .app and installs each build only on its own kind of device (XEN-188)', async () => {
      const sim = await upload(simulatorApp('com.example.SimOnly'), 'SimOnly.zip');
      expect(sim.status, JSON.stringify(sim.body)).to.equal(201);
      expect(sim.body.app).to.include({ platform: 'ios', buildTarget: 'simulator' });
      expect(sim.body.app.signing).to.deep.equal({
        platform: 'ios',
        target: 'simulator',
        codeSigned: true,
      });
      const row = await db.libraryApp.findUnique({ where: { id: sim.body.app.id } });
      expect(row.buildTarget).to.equal('simulator');
      const device = await upload(
        ipa('com.example.DeviceOnly', '1', '1', false, { devices: ['iphone-a', 'sim-a'] }),
        'DeviceOnly.ipa',
      );
      expect(device.body.app.buildTarget).to.equal('device');
      // A zipped .app built for iPhones is refused at upload, and its bytes go.
      const notSim = await upload(
        simulatorApp('com.example.NotSim', { platforms: ['iPhoneOS'] }),
        'NotSim.zip',
      );
      expect(notSim.status).to.equal(422);
      expect(notSim.body.error).to.equal('not_simulator_build');
      // The column allows only the two targets.
      let refusedByDb = false;
      try {
        await db.$executeRawUnsafe(
          `UPDATE library_apps SET build_target = 'watch' WHERE id = $1`,
          sim.body.app.id,
        );
      } catch {
        refusedByDb = true;
      }
      expect(refusedByDb, 'CHECK constraint').to.equal(true);

      const onIphone = await session('iphone-a', asA, 'iOS');
      const before = nodeA.appCommands.length;
      const simToIphone = await call('post', `${V1}/apps/${sim.body.app.id}/install`, asA, {
        sessionId: onIphone,
      });
      expect(simToIphone.status).to.equal(409);
      expect(simToIphone.body).to.include({
        error: 'wrong_target',
        buildTarget: 'simulator',
        deviceType: 'real',
      });
      // Launch goes by bundle id: not a build matter.
      const launch = await call('post', `${V1}/apps/${sim.body.app.id}/launch`, asA, {
        sessionId: onIphone,
      });
      expect(launch.status, JSON.stringify(launch.body)).to.equal(200);
      await end(onIphone);

      const onSim = await session('sim-a', asA, 'iOS');
      const ipaToSim = await call('post', `${V1}/apps/${device.body.app.id}/install`, asA, {
        sessionId: onSim,
      });
      // Before the profile, which names the simulator and would let it through.
      expect(ipaToSim.status).to.equal(409);
      expect(ipaToSim.body).to.include({
        error: 'wrong_target',
        buildTarget: 'device',
        deviceType: 'simulator',
      });
      expect(
        nodeA.appCommands.slice(before).map((c) => c.command_type),
        'no install reached the Node',
      ).to.not.include('app.install');
      const ok = await call('post', `${V1}/apps/${sim.body.app.id}/install`, asA, {
        sessionId: onSim,
      });
      expect(ok.status, JSON.stringify(ok.body)).to.equal(200);
      expect(nodeA.appCommands[nodeA.appCommands.length - 1].params).to.include({
        platform: 'ios',
        package_id: 'com.example.SimOnly',
      });
      // The farm's own ids are never installed from the library, on any device.
      const farm = await upload(simulatorApp('dev.xenon.Lookalike'), 'Lookalike.zip');
      expect(farm.status, JSON.stringify(farm.body)).to.equal(201);
      const sent = nodeA.appCommands.length;
      const protectedApp = await call('post', `${V1}/apps/${farm.body.app.id}/install`, asA, {
        sessionId: onSim,
      });
      expect(protectedApp.status).to.equal(403);
      expect(protectedApp.body.error).to.equal('protected_app');
      expect(nodeA.appCommands.length, 'nothing reached the Node').to.equal(sent);
      const audited = await db.auditEvent.findFirst({
        where: {
          organizationId: ORG_A,
          action: 'app.install',
          outcome: 'failure',
          reason: { not: { contains: 'farm' } },
        },
        orderBy: { occurredAt: 'desc' },
      });
      expect(audited?.reason).to.match(/simulator|IPA/);
      await end(onSim);
    });

    it('deletes an app and its file; the artifact is gone too', async () => {
      const done = await upload(apk('com.example.delete'), 'delete.apk');
      const { id, artifactId } = done.body.app;
      const row = await db.artifact.findUnique({ where: { id: artifactId } });
      expect((await call('delete', `${V1}/apps/${id}`, viewerA)).status).to.equal(403);
      expect((await call('delete', `${V1}/apps/${id}`, asA)).status).to.equal(204);
      expect((await call('get', `${V1}/apps/${id}`, asA)).status).to.equal(404);
      expect((await call('get', `${V1}/artifacts/${artifactId}/download`, asA)).status).to.equal(
        404,
      );
      let gone = false;
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: row.objectKey }));
      } catch (err: any) {
        gone = err?.$metadata?.httpStatusCode === 404;
      }
      expect(gone, 'object deleted').to.equal(true);
      const event = await db.auditEvent.findFirst({
        where: { action: 'app.delete', targetId: id },
      });
      expect(event).to.include({ outcome: 'success' });
    });

    describe('for a session', () => {
      let store: ArtifactStore;
      let library: AppLibraryService;
      /** `Device.id` by udid, for this organisation's rows seeded here. */
      const ids: Record<string, string> = {};

      const who = (extra: Partial<Principal> = {}): Principal => ({
        orgId: ORG_A,
        actor: { type: 'service_account', id: 'session-caller' },
        role: 'engineer',
        platformAdmin: false,
        scopes: 'all',
        via: 'key',
        ...extra,
      });

      async function refused(
        promise: Promise<unknown>,
        status: number,
        code: string,
      ): Promise<AppLibraryError> {
        try {
          await promise;
        } catch (err) {
          expect(err).to.be.instanceOf(AppLibraryError);
          const refusal = err as AppLibraryError;
          expect([refusal.status, refusal.code], refusal.message).to.deep.equal([status, code]);
          return refusal;
        }
        throw new Error(`expected ${status} ${code}`);
      }

      async function appOf(bytes: Buffer, fileName: string, headers = asA): Promise<any> {
        const done = await upload(bytes, fileName, headers);
        expect(done.status, JSON.stringify(done.body)).to.equal(201);
        return done.body.app;
      }

      const iosApp = async (bundleId: string, devices: string[]) =>
        (await appOf(ipa(bundleId, '1', '1', false, { devices }), 'a.ipa')).id as string;

      const deviceRow = (udid: string, organizationId = ORG_A) =>
        db.device.create({
          data: { udid, host: `seeded-${organizationId}`, platform: 'ios', organizationId },
        });

      before(async () => {
        store = new ArtifactStore(storage);
        library = new AppLibraryService({
          db,
          artifacts: new ArtifactService(db, store, storage),
          maxBytes: storage.maxBytes,
          visibility: new TeamVisibility(db),
        });
        for (const udid of ['aaa', 'BBB', 'ccc']) ids[udid] = (await deviceRow(udid)).id;
        // The same phone's udid in another organisation must never be picked.
        await deviceRow('aaa', ORG_B);
      });

      after(() => store?.close());

      it('answers the same 404 for an unknown app and for one the caller may not see', async () => {
        const foreign = await appOf(apk('com.example.session.foreign'), 'f.apk', asB);
        const teams = await appOf(apk('com.example.session.team'), 't.apk');
        const team = await db.team.create({ data: { organizationId: ORG_A, name: 'app-team' } });
        await db.libraryApp.update({ where: { id: teams.id }, data: { teamId: team.id } });
        const messages = new Set<string>();
        for (const id of [randomUUID(), foreign.id, teams.id]) {
          messages.add(
            (await refused(library.resolveForSession(who(), id, {}), 404, 'not_found')).message,
          );
          await refused(
            library.startParams(who(), id, { id: ids.aaa, udid: 'aaa' }),
            404,
            'not_found',
          );
        }
        expect([...messages]).to.have.length(1);
      });

      it('needs artifacts:read and sessions:create, but not devices:control', async () => {
        const { id } = await appOf(apk('com.example.session.scopes'), 's.apk');
        for (const [scopes, missing] of [
          [['sessions:create'], 'artifacts:read'],
          [['artifacts:read'], 'sessions:create'],
        ] as const) {
          const err = await refused(
            library.resolveForSession(who({ scopes: [...scopes] }), id, {}),
            403,
            'forbidden',
          );
          expect(err.message).to.include(missing);
          await refused(
            library.startParams(who({ scopes: [...scopes] }), id, { id: ids.aaa, udid: 'aaa' }),
            403,
            'forbidden',
          );
        }
        const agent = who({ scopes: ['sessions:create', 'artifacts:read'] });
        expect((await library.resolveForSession(agent, id, {})).id).to.equal(id);
      });

      it("refuses the farm's own apps and an app whose file is missing", async () => {
        const farm = await appOf(apk('dev.xenon.session.lookalike'), 'x.apk');
        await refused(library.resolveForSession(who(), farm.id, {}), 403, 'protected_app');
        const lost = await appOf(apk('com.example.session.lost'), 'l.apk');
        await db.artifact.update({ where: { id: lost.artifactId }, data: { status: 'FAILED' } });
        await refused(library.resolveForSession(who(), lost.id, {}), 409, 'app_unavailable');
        await refused(
          library.startParams(who(), lost.id, { id: ids.aaa, udid: 'aaa' }),
          409,
          'app_unavailable',
        );
      });

      it('lets an APK run on any Android device and refuses another platform', async () => {
        const { id } = await appOf(apk('com.example.session.apk'), 'p.apk');
        await refused(
          library.resolveForSession(who(), id, { platform: 'iOS' }),
          422,
          'platform_mismatch',
        );
        const resolved = await library.resolveForSession(who(), id, {
          platform: 'Android',
          udid: 'anything',
        });
        expect(resolved).to.deep.equal({
          id,
          packageId: 'com.example.session.apk',
          platform: 'android',
          deviceType: undefined,
          deviceIds: null,
        });
      });

      it('pins a simulator build to simulators and an IPA to real devices', async () => {
        const sim = await appOf(simulatorApp('com.example.session.Sim'), 's.zip');
        const resolved = await library.resolveForSession(who(), sim.id, { platform: 'ios' });
        expect(resolved).to.include({ platform: 'ios', deviceType: 'simulator' });
        expect(resolved.deviceIds).to.equal(null);
        await refused(
          library.resolveForSession(who(), sim.id, { deviceType: 'real' }),
          409,
          'wrong_target',
        );
        const device = await iosApp('com.example.session.Real', ['aaa']);
        expect((await library.resolveForSession(who(), device, {})).deviceType).to.equal('real');
        expect(
          (await library.resolveForSession(who(), device, { deviceType: 'real' })).deviceType,
        ).to.equal('real');
        await refused(
          library.resolveForSession(who(), device, { deviceType: 'simulator' }),
          409,
          'wrong_target',
        );
      });

      it('refuses an IPA whose provisioning profile has expired', async () => {
        const id = await iosApp('com.example.session.Expired', ['aaa']);
        const { signing } = await db.libraryApp.findUnique({ where: { id } });
        signing.profile.expiresAt = '2020-01-01T00:00:00.000Z';
        await db.libraryApp.update({ where: { id }, data: { signing } });
        await refused(library.resolveForSession(who(), id, {}), 422, 'profile_expired');
        await refused(
          library.startParams(who(), id, { id: ids.aaa, udid: 'aaa' }),
          422,
          'profile_expired',
        );
      });

      it("narrows to the organisation's devices the profile lists, whatever their case", async () => {
        const id = await iosApp('com.example.session.Listed', ['AAA', 'bbb']);
        const resolved = await library.resolveForSession(who(), id, {});
        expect([...resolved.deviceIds!].sort()).to.deep.equal([ids.aaa, ids.BBB].sort());

        const nowhere = await iosApp('com.example.session.Nowhere', ['SOMEONE-ELSE']);
        await refused(library.resolveForSession(who(), nowhere, {}), 422, 'device_not_provisioned');
      });

      it('lets an enterprise build run on any real device', async () => {
        const id = await iosApp('com.example.session.Enterprise', ['aaa']);
        const { signing } = await db.libraryApp.findUnique({ where: { id } });
        signing.profile.devices = 'all';
        await db.libraryApp.update({ where: { id }, data: { signing } });
        const resolved = await library.resolveForSession(who(), id, { udid: 'not-in-the-lab' });
        expect(resolved).to.include({ deviceType: 'real', deviceIds: null });
      });

      it('narrows further to the devices the test pins', async () => {
        const id = await iosApp('com.example.session.Pinned', ['aaa', 'BBB']);
        for (const wanted of [{ udid: 'ccc' }, { udids: ['ccc'] }]) {
          await refused(
            library.resolveForSession(who(), id, wanted),
            422,
            'device_not_provisioned',
          );
        }
        for (const wanted of [{ udid: 'aaa' }, { udids: ['aaa', 'ccc'] }]) {
          const resolved = await library.resolveForSession(who(), id, wanted);
          expect(resolved.deviceIds).to.deep.equal([ids.aaa]);
        }
      });

      it('leaves out a device a team pool hides from the caller', async () => {
        const id = await iosApp('com.example.session.Hidden', ['aaa', 'BBB']);
        const team = await db.team.create({ data: { organizationId: ORG_A, name: 'pool-team' } });
        const pool = await db.devicePool.create({
          data: { organizationId: ORG_A, name: 'theirs' },
        });
        await db.devicePoolMember.create({
          data: { poolId: pool.id, actorType: 'team', actorId: team.id },
        });
        await db.devicePoolDevice.create({
          data: { organizationId: ORG_A, udid: 'BBB', poolId: pool.id },
        });
        try {
          expect((await library.resolveForSession(who(), id, {})).deviceIds).to.deep.equal([
            ids.aaa,
          ]);
          await refused(
            library.resolveForSession(who(), id, { udid: 'BBB' }),
            422,
            'device_not_provisioned',
          );
          const admin = await library.resolveForSession(who({ role: 'org_admin' }), id, {});
          expect(admin.deviceIds).to.have.length(2);
        } finally {
          await db.devicePool.delete({ where: { id: pool.id } });
        }
      });

      it('answers what the Node needs to download the build, signed for 600 s', async () => {
        const bytes = ipa('com.example.session.Start', '1', '1', false, { devices: ['AAA'] });
        const app = await appOf(bytes, 'start.ipa');
        const device = { id: ids.aaa, udid: 'aaa' };

        await refused(
          library.startParams(who(), app.id, { id: ids.ccc, udid: 'ccc' }),
          422,
          'device_not_provisioned',
        );

        await db.device.update({
          where: { id: ids.aaa },
          data: { reportedCapabilities: JSON.stringify(['screen.input']) },
        });
        await refused(library.startParams(who(), app.id, device), 501, 'unsupported');
        // A device of another organisation is never read as one that may be asked.
        const foreign = await db.device.findFirst({
          where: { udid: 'aaa', organizationId: ORG_B },
        });
        await refused(
          library.startParams(who(), app.id, { id: foreign.id, udid: 'aaa' }),
          501,
          'unsupported',
        );
        await db.device.update({
          where: { id: ids.aaa },
          data: { reportedCapabilities: JSON.stringify(['app.install']) },
        });

        const before = Date.now();
        const params = await library.startParams(who(), app.id, device);
        const { download, ...rest } = params;
        expect(rest).to.deep.equal({
          app_id: app.id,
          platform: 'ios',
          package_id: 'com.example.session.Start',
          size_bytes: bytes.length,
          sha256: sha256(bytes),
        });
        expect(new URL(download.url).searchParams.get('X-Amz-Expires')).to.equal('600');
        const lifetime = Date.parse(download.expires_at) - before;
        expect(lifetime).to.be.within(595_000, 605_000);
        const fetched = Buffer.from(await (await fetch(download.url)).arrayBuffer());
        expect(sha256(fetched)).to.equal(sha256(bytes));

        await call('delete', `${V1}/apps/${app.id}`, asA).expect(204);
        await refused(library.startParams(who(), app.id, device), 404, 'not_found');
      });
    });
  },
);
