/**
 * Retention and the artifact lifecycle (docs/adr/0051), on the real Hub with real Postgres and a
 * real S3 store (MinIO): the organisation's settings and who may change them, `expires_at` set
 * when an artifact is stored and restamped when the policy changes, the sweep that deletes
 * expired objects and rows (never under a legal hold or an app-library reference), abandoned
 * uploads, and the per-organisation audit purge.
 *
 * Skipped unless both XENON_TEST_DATABASE_URL and XENON_TEST_S3_ENDPOINT are set (see
 * artifacts.pg.spec.ts for MinIO).
 */
import { expect } from 'chai';
import { createHash, randomUUID } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { AuditService } from '../../src/audit/AuditService';
import { createHubServer } from '../../src/server';
import type { ArtifactStorageConfig } from '../../src/artifacts/config';
import { ArtifactStore } from '../../src/artifacts/ArtifactStore';
import { ArtifactRetentionSweeper } from '../../src/retention/ArtifactRetentionSweeper';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const S3_ENDPOINT = process.env.XENON_TEST_S3_ENDPOINT;
const S3_KEY_ID = process.env.XENON_TEST_S3_ACCESS_KEY_ID ?? 'xenontest';
const S3_SECRET = process.env.XENON_TEST_S3_SECRET_ACCESS_KEY ?? 'xenontest-secret';
const ORG_A = 'org_ret_a';
const ORG_B = 'org_ret_b';
const V1 = '/xenon/api/v1';
const DAY = 86_400_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

(TEST_DATABASE_URL && S3_ENDPOINT ? describe : describe.skip)(
  'Retention and the artifact lifecycle (real Hub, real Postgres, MinIO)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let nodeA: FakeNode;
    let nodeB: FakeNode;
    let adminA: Record<string, string>;
    let adminB: Record<string, string>;
    let engineerA: Record<string, string>;
    let viewerA: Record<string, string>;
    let sessionA: string;
    let s3: S3Client;
    let store: ArtifactStore;
    let sweeper: ArtifactRetentionSweeper;
    const bucket = `xenon-ret-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    let n = 0;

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

    async function keyOf(orgId: string, role = 'org_admin') {
      const sa = await db.serviceAccount.create({
        data: { organizationId: orgId, name: `sa-${++n}`, role, createdBy: 'test' },
      });
      return {
        'X-Xenon-API-Key': (
          await new ApiKeyService(db).create({
            orgId,
            owner: { type: 'service_account', id: sa.id },
            name: `key-${n}`,
            scopes: 'all',
          })
        ).key,
      };
    }

    async function inBucket(key: string): Promise<boolean> {
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch (err: any) {
        if (err?.$metadata?.httpStatusCode === 404) return false;
        throw err;
      }
    }

    /** Request, PUT and complete one upload from `node`; returns the artifact row. */
    async function upload(
      node: FakeNode,
      extra: Partial<{ device_udid: string; session_id: string; kind: any }> = {},
    ): Promise<any> {
      const body = Buffer.from(`bytes ${randomUUID()}`);
      const granted = await node.requestUpload({
        request_id: `req-${++n}`,
        device_udid: 'pixel-a',
        session_id: sessionA,
        kind: 'screenshot',
        content_type: 'application/octet-stream',
        size_bytes: body.length,
        sha256: sha256(body),
        ...extra,
      });
      expect(granted.status, JSON.stringify(granted.error)).to.equal('ok');
      const put = await FakeNode.putUpload(granted.upload!, body);
      expect(put.status, put.body).to.equal(200);
      const done = await node.completeUpload({
        request_id: granted.request_id,
        artifact_id: granted.artifact_id!,
      });
      expect(done, JSON.stringify(done.error)).to.include({ status: 'ok', state: 'available' });
      return db.artifact.findUnique({ where: { id: granted.artifact_id } });
    }

    const expire = (id: string) =>
      db.$executeRawUnsafe(
        `UPDATE artifacts SET expires_at = (now() AT TIME ZONE 'utc') - interval '1 minute' WHERE id = $1`,
        id,
      );

    const near = (actual: Date | null, expected: number) => {
      expect(actual, 'expires_at').to.not.equal(null);
      expect(Math.abs(new Date(actual!).getTime() - expected)).to.be.lessThan(60_000);
    };

    before(async () => {
      testDb = createTestDb('retention_test');
      db = testDb.db;
      await db.organization.create({ data: { id: ORG_A, name: 'Org A', slug: 'org-ret-a' } });
      await db.organization.create({ data: { id: ORG_B, name: 'Org B', slug: 'org-ret-b' } });
      adminA = await keyOf(ORG_A);
      adminB = await keyOf(ORG_B);
      engineerA = await keyOf(ORG_A, 'engineer');
      viewerA = await keyOf(ORG_A, 'viewer');
      s3 = new S3Client({
        endpoint: S3_ENDPOINT,
        region: 'us-east-1',
        forcePathStyle: true,
        credentials: { accessKeyId: S3_KEY_ID, secretAccessKey: S3_SECRET },
      });
      store = new ArtifactStore(storage);

      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-me',
        apiKey: `bootstrap-${randomUUID()}`,
        allowedOrigins: [],
        devMode: false,
        artifacts: storage,
        auditRetentionDays: 365,
        // The Hub keeps videos 30 days and everything else forever.
        artifactRetention: {
          screenshot: 0,
          video: 30,
          device_log: 0,
          network_capture: 0,
          other: 0,
        },
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      nodeA = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      nodeB = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await nodeA.connect({ name: 'ret-mac-a', enrollmentToken: 'enroll-me' });
      await nodeB.connect({ name: 'ret-mac-b', enrollmentToken: 'enroll-me' });
      await db.node.update({ where: { id: nodeA.nodeId }, data: { organizationId: ORG_A } });
      await db.node.update({ where: { id: nodeB.nodeId }, data: { organizationId: ORG_B } });
      nodeA.inventory([{ udid: 'pixel-a' }]);
      nodeB.inventory([{ udid: 'pixel-b' }]);
      await until('devices in their organisations', async () => {
        const [a, b] = await Promise.all([
          db.device.count({ where: { organizationId: ORG_A } }),
          db.device.count({ where: { organizationId: ORG_B } }),
        ]);
        return a === 1 && b === 1;
      });
      await until('bucket created', async () => {
        try {
          await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: 'probe' }));
          return true;
        } catch (err: any) {
          return err?.$metadata?.httpStatusCode === 404 && err?.name === 'NotFound';
        }
      });
      const res = await request(server)
        .post(`${V1}/sessions`)
        .set(adminA)
        .send({
          capabilities: { platformName: 'Android', 'appium:udid': 'pixel-a' },
          waitMs: 10_000,
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      sessionA = res.body.sessionId;
      sweeper = new ArtifactRetentionSweeper({
        db,
        store,
        uploadTtlMs: storage.uploadTtlSeconds * 1000,
        audit: new AuditService(db),
      });
    });

    after(async () => {
      if (sessionA) await request(server).delete(`${V1}/sessions/${sessionA}`).set(adminA);
      await nodeA?.crash();
      await nodeB?.crash();
      const settled = async () =>
        (await db.node.count({ where: { status: 'ONLINE' } })) === 0 &&
        (await db.device.count({ where: { connectionState: { not: 'DISCONNECTED' } } })) === 0;
      for (let i = 0; i < 100 && !(await settled()); i++) await sleep(20);
      if (server) await new Promise((resolve) => server.close(resolve));
      store?.close();
      s3?.destroy();
      if (testDb) await testDb.drop();
    });

    afterEach(async () => {
      await db.retentionSettings.deleteMany({});
    });

    describe('settings', () => {
      it('answers the Hub’s defaults to anyone who may read artifacts, per organisation', async () => {
        const res = await request(server).get(`${V1}/retention`).set(viewerA).expect(200);
        expect(res.body.artifacts.video).to.deep.equal({
          days: null,
          hubDefault: 30,
          effective: 30,
        });
        expect(res.body.artifacts.screenshot).to.deep.equal({
          days: null,
          hubDefault: 0,
          effective: 0,
        });
        expect(res.body.artifacts).to.not.have.property('app');
        expect(res.body.audit).to.deep.equal({ days: null, hubDefault: 365, effective: 365 });
        expect(res.body).to.include({ legalHold: false, legalHoldReason: null, updatedAt: null });
      });

      it('lets only org admins change it, and audits the change', async () => {
        await request(server)
          .put(`${V1}/retention`)
          .set(engineerA)
          .send({ legalHold: true })
          .expect(403);
        await request(server)
          .put(`${V1}/retention`)
          .set(viewerA)
          .send({ legalHold: true })
          .expect(403);
        const res = await request(server)
          .put(`${V1}/retention`)
          .set(adminA)
          .send({
            artifacts: { screenshot: 7, video: null },
            auditDays: 400,
            legalHold: true,
            legalHoldReason: '  Case 42\nline two ',
          })
          .expect(200);
        expect(res.body.artifacts.screenshot).to.deep.equal({
          days: 7,
          hubDefault: 0,
          effective: 7,
        });
        expect(res.body.artifacts.video.effective).to.equal(30);
        expect(res.body.audit).to.deep.equal({ days: 400, hubDefault: 365, effective: 400 });
        expect(res.body).to.include({ legalHold: true, legalHoldReason: 'Case 42 line two' });

        // Only what is sent changes.
        const again = await request(server)
          .put(`${V1}/retention`)
          .set(adminA)
          .send({ legalHold: false })
          .expect(200);
        expect(again.body.artifacts.screenshot.days).to.equal(7);
        expect(again.body.audit.days).to.equal(400);
        expect(again.body.legalHold).to.equal(false);

        const audited = await db.auditEvent.findMany({
          where: { organizationId: ORG_A, action: 'retention.settings_update' },
          orderBy: { id: 'asc' },
        });
        expect(audited.map((a: any) => a.outcome)).to.deep.equal(['success', 'success']);
        expect(audited[0].detail).to.include({
          artifactsAfter: 'screenshot=7,video=hub,device_log=hub,network_capture=hub,other=hub',
          auditDaysBefore: null,
          auditDaysAfter: 400,
          legalHoldBefore: false,
          legalHoldAfter: true,
        });
      });

      it('refuses what is not a policy, and an audit trail shorter than the Hub’s', async () => {
        for (const body of [
          { auditDays: 30 },
          { auditDays: -1 },
          { artifacts: { app: 3 } },
          { artifacts: { video: 3.5 } },
          { artifacts: { video: 4000 } },
          { artifacts: [] },
          { legalHold: 'yes' },
          { legalHoldReason: 'x'.repeat(501) },
          { retention: 3 },
        ]) {
          const res = await request(server).put(`${V1}/retention`).set(adminA).send(body);
          expect(res.status, JSON.stringify(body)).to.equal(400);
          expect(res.body.error).to.equal('bad_request');
        }
        expect(await db.retentionSettings.count()).to.equal(0);
        // Forever is always allowed: it only lengthens.
        await request(server).put(`${V1}/retention`).set(adminA).send({ auditDays: 0 }).expect(200);
      });
    });

    describe('expires_at', () => {
      it('is set when an artifact is stored, from the organisation’s policy or the Hub’s', async () => {
        await request(server)
          .put(`${V1}/retention`)
          .set(adminA)
          .send({ artifacts: { screenshot: 2 } })
          .expect(200);
        const shot = await upload(nodeA);
        near(shot.expiresAt, shot.completedAt.getTime() + 2 * DAY);
        const video = await upload(nodeA, { kind: 'video' });
        near(video.expiresAt, video.completedAt.getTime() + 30 * DAY);
        const log = await upload(nodeA, { kind: 'device_log' });
        expect(log.expiresAt).to.equal(null);
        // B has no policy of its own: the Hub keeps its screenshots.
        const ofB = await upload(nodeB, { device_udid: 'pixel-b', session_id: undefined });
        expect(ofB.expiresAt).to.equal(null);
      });

      it('restamps what is already stored when the organisation changes a kind', async () => {
        const shot = await upload(nodeA);
        const ofB = await upload(nodeB, { device_udid: 'pixel-b', session_id: undefined });
        expect(shot.expiresAt).to.equal(null);
        await request(server)
          .put(`${V1}/retention`)
          .set(adminA)
          .send({ artifacts: { screenshot: 1 } })
          .expect(200);
        near(
          (await db.artifact.findUnique({ where: { id: shot.id } })).expiresAt,
          shot.completedAt.getTime() + DAY,
        );
        // Another organisation's rows are untouched.
        expect((await db.artifact.findUnique({ where: { id: ofB.id } })).expiresAt).to.equal(null);
        // Keep forever clears it; null goes back to the Hub's (forever for screenshots).
        await request(server)
          .put(`${V1}/retention`)
          .set(adminA)
          .send({ artifacts: { screenshot: 0 } })
          .expect(200);
        expect((await db.artifact.findUnique({ where: { id: shot.id } })).expiresAt).to.equal(null);
      });

      it('moves a pending upload’s expiry with every URL issued for it', async () => {
        const body = Buffer.from('pending');
        const req = {
          request_id: `req-${++n}`,
          device_udid: 'pixel-a',
          session_id: sessionA,
          kind: 'screenshot' as const,
          content_type: 'image/png',
          size_bytes: body.length,
          sha256: sha256(body),
        };
        const first = await nodeA.requestUpload(req);
        const row = await db.artifact.findUnique({ where: { id: first.artifact_id } });
        // The URL's expiry (300 s) plus the hour of grace.
        near(row.expiresAt, new Date(first.upload!.expires_at).getTime() + 3_600_000);
        await expire(row.id);
        const retry = await nodeA.requestUpload(req);
        expect(retry.artifact_id).to.equal(row.id);
        expect(
          (await db.artifact.findUnique({ where: { id: row.id } })).expiresAt.getTime(),
        ).to.be.greaterThan(Date.now());
        await db.artifact.delete({ where: { id: row.id } });
      });
    });

    describe('the sweep', () => {
      it('deletes expired objects and rows, and audits one count per organisation', async () => {
        const a1 = await upload(nodeA);
        const a2 = await upload(nodeA, { kind: 'video' });
        const kept = await upload(nodeA);
        const b1 = await upload(nodeB, { device_udid: 'pixel-b', session_id: undefined });
        await Promise.all([a1, a2, b1].map((r) => expire(r.id)));
        expect(await inBucket(a1.objectKey)).to.equal(true);

        const result = await sweeper.sweep();
        expect(result.deleted).to.be.at.least(3);
        for (const r of [a1, a2, b1]) {
          expect(await db.artifact.findUnique({ where: { id: r.id } }), r.id).to.equal(null);
          expect(await inBucket(r.objectKey), r.objectKey).to.equal(false);
        }
        expect(await db.artifact.findUnique({ where: { id: kept.id } })).to.not.equal(null);
        expect(await inBucket(kept.objectKey)).to.equal(true);
        await request(server).get(`${V1}/artifacts/${a1.id}`).set(adminA).expect(404);

        const audit = await db.auditEvent.findFirst({
          where: { organizationId: ORG_A, action: 'artifact.retention_purge' },
          orderBy: { id: 'desc' },
        });
        expect(audit.actorType).to.equal('system');
        expect(audit.detail).to.include({ deleted: 2, screenshot: 1, video: 1 });
        expect(audit.detail.bytes).to.equal(Number(a1.sizeBytes) + Number(a2.sizeBytes));
        expect(JSON.stringify(audit.detail)).to.not.include(a1.id);
        const ofB = await db.auditEvent.findFirst({
          where: { organizationId: ORG_B, action: 'artifact.retention_purge' },
          orderBy: { id: 'desc' },
        });
        expect(ofB.detail).to.include({ deleted: 1, screenshot: 1 });
      });

      it('keeps everything of an organisation on legal hold until the hold is lifted', async () => {
        const held = await upload(nodeA);
        await expire(held.id);
        await request(server).put(`${V1}/retention`).set(adminA).send({ legalHold: true });
        await sweeper.sweep();
        expect(await db.artifact.findUnique({ where: { id: held.id } })).to.not.equal(null);
        expect(await inBucket(held.objectKey)).to.equal(true);
        // The hold does not clear the expiry: lifting it resumes the policy.
        expect((await db.artifact.findUnique({ where: { id: held.id } })).expiresAt).to.not.equal(
          null,
        );
        await request(server).put(`${V1}/retention`).set(adminA).send({ legalHold: false });
        await sweeper.sweep();
        expect(await db.artifact.findUnique({ where: { id: held.id } })).to.equal(null);
        expect(await inBucket(held.objectKey)).to.equal(false);
      });

      it('never deletes an artifact an app-library entry references', async () => {
        const build = await upload(nodeA, { kind: 'other' });
        await db.libraryApp.create({
          data: {
            id: randomUUID(),
            organizationId: ORG_A,
            artifactId: build.id,
            platform: 'android',
            packageId: 'com.example.kept',
            name: 'app.apk',
            sizeBytes: build.sizeBytes,
            sha256: build.sha256,
            createdByType: 'test',
            createdById: 'test',
          },
        });
        await expire(build.id);
        await sweeper.sweep();
        expect(await db.artifact.findUnique({ where: { id: build.id } })).to.not.equal(null);
        expect(await inBucket(build.objectKey)).to.equal(true);
      });

      it('keeps a row whose object would not go, for the next run', async () => {
        const row = await upload(nodeA);
        await expire(row.id);
        const failing = new ArtifactRetentionSweeper({
          db,
          store: {
            delete: async () => {
              throw new Error('bucket unreachable');
            },
          },
          uploadTtlMs: 300_000,
        });
        const result = await failing.sweep();
        expect(result.kept).to.be.at.least(1);
        expect(await db.artifact.findUnique({ where: { id: row.id } })).to.not.equal(null);
        await sweeper.sweep();
        expect(await db.artifact.findUnique({ where: { id: row.id } })).to.equal(null);
      });

      it('abandons an upload whose URL expired, refuses its completion, then removes it', async () => {
        const body = Buffer.from(`late ${randomUUID()}`);
        const granted = await nodeA.requestUpload({
          request_id: `req-${++n}`,
          device_udid: 'pixel-a',
          session_id: sessionA,
          kind: 'screenshot',
          content_type: 'image/png',
          size_bytes: body.length,
          sha256: sha256(body),
        });
        const id = granted.artifact_id!;
        // An upload from before ADR-0051: no expiry, created long ago.
        const legacy = await db.artifact.create({
          data: {
            id: randomUUID(),
            organizationId: ORG_B,
            kind: 'video',
            objectKey: `orgs/${ORG_B}/artifacts/legacy-${randomUUID()}`,
            contentType: 'video/mp4',
            sizeBytes: 10n,
            sha256: '0'.repeat(64),
            createdByType: 'node',
            createdById: 'node',
            createdAt: new Date(Date.now() - 2 * DAY),
          },
        });
        await expire(id);

        const result = await sweeper.sweep();
        expect(result.abandoned).to.equal(2);
        const failed = await db.artifact.findUnique({ where: { id } });
        expect(failed).to.include({ status: 'FAILED', failureReason: 'upload abandoned' });
        near(failed.expiresAt, Date.now() + 7 * DAY);
        expect((await db.artifact.findUnique({ where: { id: legacy.id } })).status).to.equal(
          'FAILED',
        );

        // The bytes arrive late: the completion is refused, and the object goes with the row.
        await FakeNode.putUpload(granted.upload!, body);
        const done = await nodeA.completeUpload({
          request_id: granted.request_id,
          artifact_id: id,
        });
        expect(done).to.include({ status: 'error', state: 'failed' });

        const audit = await db.auditEvent.findFirst({
          where: { organizationId: ORG_A, action: 'artifact.retention_purge' },
          orderBy: { id: 'desc' },
        });
        expect(audit.detail).to.include({ abandonedUploads: 1 });

        await Promise.all([id, legacy.id].map(expire));
        await sweeper.sweep();
        expect(await db.artifact.findUnique({ where: { id } })).to.equal(null);
        expect(await db.artifact.findUnique({ where: { id: legacy.id } })).to.equal(null);
        expect(await inBucket(failed.objectKey)).to.equal(false);
      });

      it('leaves no link to a deleted screenshot on the command timeline', async () => {
        const shot = await upload(nodeA);
        await db.sessionCommand.create({
          data: {
            id: randomUUID(),
            organizationId: ORG_A,
            sessionId: sessionA,
            seq: 9000,
            kind: 'command',
            method: 'POST',
            path: '/element',
            name: 'find element',
            status: 404,
            startedAt: new Date(),
            durationMs: 1,
            screenshotArtifactId: shot.id,
          },
        });
        const shotOf = async () =>
          (
            await request(server).get(`${V1}/sessions/${sessionA}/commands`).set(adminA).expect(200)
          ).body.items.find((c: any) => c.seq === 9000).screenshotArtifactId;
        expect(await shotOf()).to.equal(shot.id);
        await expire(shot.id);
        await sweeper.sweep();
        expect(await shotOf()).to.equal(null);
      });

      it('stops a run at a bucket that refuses a whole batch', async () => {
        const rows = await Promise.all([1, 2, 3].map(() => upload(nodeA)));
        await Promise.all(rows.map((r) => expire(r.id)));
        let calls = 0;
        const failing = new ArtifactRetentionSweeper({
          db,
          store: {
            delete: async () => {
              calls++;
              throw new Error('bucket unreachable');
            },
          },
          uploadTtlMs: 300_000,
        });
        const result = await failing.sweep();
        expect(result.kept).to.equal(3);
        expect(calls).to.equal(3);
        await sweeper.sweep();
      });

      it('gives failed rows from before retention seven days, then removes them', async () => {
        const old = await db.artifact.create({
          data: {
            id: randomUUID(),
            organizationId: ORG_A,
            kind: 'screenshot',
            status: 'FAILED',
            failureReason: 'size differs',
            objectKey: `orgs/${ORG_A}/artifacts/failed-${randomUUID()}`,
            contentType: 'image/png',
            sizeBytes: 1n,
            sha256: '0'.repeat(64),
            createdByType: 'node',
            createdById: 'node',
            createdAt: new Date(Date.now() - 30 * DAY),
            completedAt: new Date(Date.now() - 30 * DAY),
          },
        });
        const recent = await db.artifact.create({
          data: {
            id: randomUUID(),
            organizationId: ORG_A,
            kind: 'screenshot',
            status: 'FAILED',
            objectKey: `orgs/${ORG_A}/artifacts/failed-${randomUUID()}`,
            contentType: 'image/png',
            sizeBytes: 1n,
            sha256: '0'.repeat(64),
            createdByType: 'node',
            createdById: 'node',
            completedAt: new Date(),
          },
        });
        await sweeper.sweep();
        expect(await db.artifact.findUnique({ where: { id: old.id } })).to.equal(null);
        near(
          (await db.artifact.findUnique({ where: { id: recent.id } })).expiresAt,
          recent.completedAt.getTime() + 7 * DAY,
        );
        await db.artifact.delete({ where: { id: recent.id } });
      });

      it('two sweeps at once delete each row once', async () => {
        const rows = await Promise.all([1, 2, 3, 4, 5].map(() => upload(nodeA)));
        await Promise.all(rows.map((r) => expire(r.id)));
        const other = new ArtifactRetentionSweeper({ db, store, uploadTtlMs: 300_000 });
        const [x, y] = await Promise.all([sweeper.sweep(), other.sweep()]);
        expect(x.deleted + y.deleted).to.equal(5);
        for (const r of rows) {
          expect(await db.artifact.findUnique({ where: { id: r.id } })).to.equal(null);
        }
      });
    });

    describe('the audit purge', () => {
      const old = (orgId: string, days: number) =>
        db.$executeRawUnsafe(
          `INSERT INTO "audit_events" (organization_id, occurred_at, actor_type, actor_id, action, outcome)
           VALUES ($1, now() - $2::int * interval '1 day', 'system', 'test', 'auth.sign_in', 'success')`,
          orgId,
          days,
        );
      const count = (orgId: string) =>
        db.auditEvent.count({ where: { organizationId: orgId, actorId: 'test' } });

      it('keeps an organisation’s trail as long as it chose, and all of it under a legal hold', async () => {
        const purge = new AuditService(db, { retentionDays: 365 });
        await old(ORG_A, 500);
        await old(ORG_A, 1200);
        await old(ORG_B, 500);
        await db.retentionSettings.create({ data: { organizationId: ORG_A, auditDays: 1000 } });
        expect(await purge.purgeExpired()).to.equal(2);
        expect(await count(ORG_A)).to.equal(1);
        expect(await count(ORG_B)).to.equal(0);

        await old(ORG_B, 500);
        await db.retentionSettings.create({ data: { organizationId: ORG_B, legalHold: true } });
        await db.retentionSettings.update({
          where: { organizationId: ORG_A },
          data: { legalHold: true },
        });
        await old(ORG_A, 1200);
        expect(await purge.purgeExpired()).to.equal(0);
        expect(await count(ORG_A)).to.equal(2);
        expect(await count(ORG_B)).to.equal(1);

        // Forever keeps everything without a hold.
        await db.retentionSettings.update({
          where: { organizationId: ORG_A },
          data: { legalHold: false, auditDays: 0 },
        });
        expect(await purge.purgeExpired()).to.equal(0);
        expect(await count(ORG_A)).to.equal(2);
      });

      it('never keeps an organisation’s trail shorter than the Hub’s, even after the Hub’s grew', async () => {
        await new AuditService(db, { retentionDays: 365 }).purgeExpired();
        const before = await count(ORG_A);
        await db.retentionSettings.create({ data: { organizationId: ORG_A, auditDays: 400 } });
        await old(ORG_A, 450);
        // The Hub now keeps 500 days: the organisation's 400 no longer counts.
        expect(await new AuditService(db, { retentionDays: 500 }).purgeExpired()).to.equal(0);
        expect(await count(ORG_A)).to.equal(before + 1);
        expect(await new AuditService(db, { retentionDays: 365 }).purgeExpired()).to.equal(1);
      });
    });
  },
);
