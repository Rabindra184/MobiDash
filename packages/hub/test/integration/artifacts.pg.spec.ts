/**
 * Artifact storage end to end (docs/adr/0012-artifact-storage.md), on the real Hub with real
 * Postgres and a real S3 store (MinIO): a Node asks for an upload over its control channel, PUTs
 * the bytes to the presigned URL, reports completion; the organisation lists it and downloads it
 * through a short-lived signed URL; another organisation sees nothing and gets 404.
 *
 * Skipped unless both XENON_TEST_DATABASE_URL and XENON_TEST_S3_ENDPOINT are set, e.g.
 *
 *   docker run -d --rm --name xenon-test-minio -p 59000:9000 \
 *     -e MINIO_ROOT_USER=xenontest -e MINIO_ROOT_PASSWORD=xenontest-secret \
 *     -e MINIO_KMS_SECRET_KEY="xenon-key:$(head -c32 /dev/urandom | base64)" \
 *     cgr.dev/chainguard/minio server /data
 *   XENON_TEST_S3_ENDPOINT=http://127.0.0.1:59000 XENON_TEST_DATABASE_URL=... pnpm --filter @xenon-device-management/hub test
 *
 * MinIO needs a KMS key (MINIO_KMS_SECRET_KEY) for SSE-S3, which every artifact is written with.
 */
import { expect } from 'chai';
import { spawn } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { METRIC, resetInstrumentsForTest } from '../../src/telemetry/tracing';
import { createHubServer } from '../../src/server';
import type { ArtifactStorageConfig } from '../../src/artifacts/config';
import { ArtifactService } from '../../src/artifacts/ArtifactService';
import { ArtifactStore } from '../../src/artifacts/ArtifactStore';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const S3_ENDPOINT = process.env.XENON_TEST_S3_ENDPOINT;
const S3_KEY_ID = process.env.XENON_TEST_S3_ACCESS_KEY_ID ?? 'xenontest';
const S3_SECRET = process.env.XENON_TEST_S3_SECRET_ACCESS_KEY ?? 'xenontest-secret';
const ORG_A = 'org_art_a';
const ORG_B = 'org_art_b';
const V1 = '/xenon/api/v1';
const DOWNLOAD_TTL_S = 2;
const MAX_BYTES = 1024 * 1024;
/**
 * The real Rust Node, as the `upload_artifact` example (crates/xenon-node/examples): build it with
 * `cargo build -p xenon-node --example upload_artifact` and point this at
 * target/debug/examples/upload_artifact. Its case is skipped when unset.
 */
const NODE_UPLOAD_BIN = process.env.XENON_TEST_NODE_UPLOAD_BIN;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

(TEST_DATABASE_URL && S3_ENDPOINT ? describe : describe.skip)(
  'Artifact storage (real Hub, real Postgres, MinIO)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let nodeA: FakeNode;
    let nodeB: FakeNode;
    let asA: Record<string, string>;
    let asB: Record<string, string>;
    let sessionA: string;
    let port: number;
    let s3: S3Client;
    const bucket = `xenon-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    let n = 0;
    const bootstrapKey = `bootstrap-${randomUUID()}`;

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
      downloadTtlSeconds: DOWNLOAD_TTL_S,
      maxBytes: MAX_BYTES,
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
      return (
        await new ApiKeyService(db).create({
          orgId,
          owner: { type: 'service_account', id: sa.id },
          name: `key-${n}`,
          scopes: 'all',
        })
      ).key;
    }

    /** Request, PUT and complete one upload from `node`; returns the artifact id. */
    async function upload(
      node: FakeNode,
      body: Buffer,
      extra: Partial<{
        device_udid: string;
        session_id: string;
        kind: any;
        name: string;
        content_type: string;
      }> = {},
    ): Promise<string> {
      const granted = await node.requestUpload({
        request_id: `req-${++n}`,
        device_udid: 'pixel-a',
        session_id: sessionA,
        kind: 'screenshot',
        content_type: 'image/png',
        size_bytes: body.length,
        sha256: sha256(body),
        name: 'failure step 3.png',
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
      return granted.artifact_id!;
    }

    before(async () => {
      testDb = createTestDb('artifacts_test');
      db = testDb.db;
      await db.organization.create({ data: { id: ORG_A, name: 'Org A', slug: 'org-art-a' } });
      await db.organization.create({ data: { id: ORG_B, name: 'Org B', slug: 'org-art-b' } });
      asA = { 'X-Xenon-API-Key': await keyOf(ORG_A) };
      asB = { 'X-Xenon-API-Key': await keyOf(ORG_B) };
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
        apiKey: bootstrapKey,
        allowedOrigins: [],
        devMode: false,
        artifacts: storage,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
      nodeA = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      nodeB = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await nodeA.connect({ name: 'art-mac-a', enrollmentToken: 'enroll-me' });
      await nodeB.connect({ name: 'art-mac-b', enrollmentToken: 'enroll-me' });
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
      // The bucket is created on start (createBucket); wait for it before the first PUT.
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
        .set(asA)
        .send({
          capabilities: { platformName: 'Android', 'appium:udid': 'pixel-a' },
          waitMs: 10_000,
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      sessionA = res.body.sessionId;
    });

    after(async () => {
      if (sessionA) await request(server).delete(`${V1}/sessions/${sessionA}`).set(asA);
      await nodeA?.crash();
      await nodeB?.crash();
      // Let the gateway record both disconnects before the schema goes away.
      const settled = async () =>
        (await db.node.count({ where: { status: 'ONLINE' } })) === 0 &&
        (await db.device.count({ where: { connectionState: { not: 'DISCONNECTED' } } })) === 0;
      for (let i = 0; i < 100 && !(await settled()); i++) await sleep(20);
      if (server) await new Promise((resolve) => server.close(resolve));
      s3?.destroy();
      if (testDb) await testDb.drop();
    });

    it('uploads from a Node, lists, downloads through a signed URL, and hides it from another organisation', async () => {
      const body = Buffer.from(`png bytes ${randomUUID()}`);
      const id = await upload(nodeA, body);

      // Stored under the organisation's prefix, encrypted at rest.
      const row = await db.artifact.findUnique({ where: { id } });
      expect(row).to.include({
        organizationId: ORG_A,
        status: 'AVAILABLE',
        objectKey: `orgs/${ORG_A}/artifacts/${id}`,
        sessionId: sessionA,
        name: 'failure step 3.png',
      });
      const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: row.objectKey }));
      expect(head.ServerSideEncryption).to.equal('AES256');

      // A lists it; B's list is empty.
      const listed = await request(server).get(`${V1}/artifacts?sessionId=${sessionA}`).set(asA);
      expect(listed.status).to.equal(200);
      expect(listed.body.items.map((a: any) => a.id)).to.include(id);
      const item = listed.body.items.find((a: any) => a.id === id);
      expect(item).to.include({ kind: 'screenshot', sizeBytes: body.length, sha256: sha256(body) });
      expect(item).to.not.have.property('objectKey');
      const ofB = await request(server).get(`${V1}/artifacts`).set(asB).expect(200);
      expect(ofB.body.items).to.deep.equal([]);
      const filtered = await request(server).get(`${V1}/artifacts?sessionId=${sessionA}`).set(asB);
      expect(filtered.body.items).to.deep.equal([]);

      // A downloads through a short-lived signed URL that carries no Xenon credential.
      const dl = await request(server).get(`${V1}/artifacts/${id}/download`).set(asA).expect(200);
      expect(dl.headers['cache-control']).to.equal('no-store');
      const url: string = dl.body.url;
      expect(url.startsWith(`${S3_ENDPOINT}/${bucket}/orgs/${ORG_A}/artifacts/${id}?`)).to.equal(
        true,
      );
      expect(url).to.not.match(/xk_|apiKey|api_key/i);
      expect(url).to.not.include(asA['X-Xenon-API-Key']);
      expect(url).to.not.include(S3_SECRET);
      expect(new Date(dl.body.expiresAt).getTime() - Date.now()).to.be.at.most(
        DOWNLOAD_TTL_S * 1000,
      );
      const fetched = await fetch(url);
      expect(fetched.status).to.equal(200);
      expect(Buffer.from(await fetched.arrayBuffer()).equals(body)).to.equal(true);
      expect(fetched.headers.get('content-disposition')).to.match(/^attachment;/);

      // B: 404 on A's id, exactly as on an id that does not exist.
      const missing = randomUUID();
      for (const path of [
        (x: string) => `${V1}/artifacts/${x}`,
        (x: string) => `${V1}/artifacts/${x}/download`,
      ]) {
        const onA = await request(server).get(path(id)).set(asB);
        const onNothing = await request(server).get(path(missing)).set(asB);
        expect(onA.status).to.equal(404);
        expect(onA.body).to.deep.equal(onNothing.body);
      }

      // The signature covers one object: pointed at another key, the URL is refused.
      const other = await upload(nodeA, Buffer.from('another object'));
      const swapped = url.replace(`/artifacts/${id}?`, `/artifacts/${other}?`);
      expect((await fetch(swapped)).status).to.equal(403);

      // And it expires.
      await sleep(DOWNLOAD_TTL_S * 1000 + 1_500);
      expect((await fetch(url)).status).to.equal(403);
    });

    it('streams a network capture through the Hub to a reader with devices:control only', async () => {
      const har = Buffer.from(
        JSON.stringify({
          log: {
            version: '1.2',
            entries: [
              { request: { method: 'GET', url: 'https://api.test/a' }, response: { status: 200 } },
            ],
          },
        }),
      );
      const id = await upload(nodeA, har, {
        kind: 'network_capture',
        content_type: 'application/json',
        name: 'network.har',
      });

      const res = await request(server).get(`${V1}/artifacts/${id}/har`).set(asA).expect(200);
      expect(res.headers['cache-control']).to.equal('no-store');
      expect(res.headers['content-type']).to.match(/^application\/json/);
      expect(res.headers['x-content-type-options']).to.equal('nosniff');
      expect(res.body.log.entries[0].request.url).to.equal('https://api.test/a');

      // Nobody else learns it exists: a viewer of A (no devices:control), B, and any other kind
      // of artifact all answer exactly as an unknown id.
      const missing = await request(server).get(`${V1}/artifacts/${randomUUID()}/har`).set(asA);
      expect(missing.status).to.equal(404);
      const viewerOfA = { 'X-Xenon-API-Key': await keyOf(ORG_A, 'viewer') };
      const screenshot = await upload(nodeA, Buffer.from(`png ${randomUUID()}`));
      for (const [who, artifact] of [
        [viewerOfA, id],
        [asB, id],
        [asA, screenshot],
      ] as const) {
        const refused = await request(server).get(`${V1}/artifacts/${artifact}/har`).set(who);
        expect(refused.status).to.equal(404);
        expect(refused.body).to.deep.equal(missing.body);
      }
    });

    it('serves a device log through the Hub to anyone who may read it, and no other kind', async () => {
      const log = Buffer.from('2026-11-27 18:55:41.804 +0000  1  1 E crash: boom\nsecond line\n');
      const id = await upload(nodeA, log, {
        kind: 'device_log',
        content_type: 'text/plain',
        name: 'logcat.txt',
      });

      // A viewer may read device logs (no devices:control needed, unlike a network capture).
      const viewerOfA = { 'X-Xenon-API-Key': await keyOf(ORG_A, 'viewer') };
      const res = await request(server).get(`${V1}/artifacts/${id}/log`).set(viewerOfA).expect(200);
      expect(res.headers['cache-control']).to.equal('no-store');
      expect(res.headers['content-type']).to.match(/^text\/plain/);
      expect(res.headers['x-content-type-options']).to.equal('nosniff');
      expect(res.headers['x-xenon-log-size']).to.equal(String(log.length));
      expect(res.headers['x-xenon-log-from']).to.equal('0');
      expect(res.text).to.equal(log.toString('utf8'));

      // Another kind, another organisation and an unknown id answer the same 404.
      const missing = await request(server).get(`${V1}/artifacts/${randomUUID()}/log`).set(asA);
      expect(missing.status).to.equal(404);
      const screenshot = await upload(nodeA, Buffer.from(`png ${randomUUID()}`));
      for (const [who, artifact] of [
        [asB, id],
        [asA, screenshot],
      ] as const) {
        const refused = await request(server).get(`${V1}/artifacts/${artifact}/log`).set(who);
        expect(refused.status).to.equal(404);
        expect(refused.body).to.deep.equal(missing.body);
      }
    });

    it('reads a range of an artifact, buffered or streamed, only in its organisation and inside it', async () => {
      const body = Buffer.from(`ranged bytes ${randomUUID()} of a recording`);
      const id = await upload(nodeA, body, { kind: 'video', content_type: 'video/mp4' });
      const store = new ArtifactStore(storage);
      const artifacts = new ArtifactService(db, store, storage);
      try {
        expect(await artifacts.readRange(ORG_A, id, [], 7, 10)).to.deep.equal(body.subarray(7, 17));
        const stream = await artifacts.openRange(ORG_A, id, [], 3, body.length - 3);
        const chunks: Buffer[] = [];
        for await (const chunk of stream as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
        expect(Buffer.concat(chunks)).to.deep.equal(body.subarray(3));
        // Another organisation's, or a kind the caller may not read: as unknown.
        expect(await artifacts.openRange(ORG_B, id, [], 0, 1)).to.equal(null);
        expect(await artifacts.readRange(ORG_A, id, ['video'], 0, 1)).to.equal(null);
        let refused: any = null;
        await artifacts.openRange(ORG_A, id, [], body.length - 1, 2).catch((e) => (refused = e));
        expect(refused).to.be.instanceOf(RangeError);
      } finally {
        store.close();
      }
    });

    it('the store refuses an upload without encryption, of other content, or of another size', async () => {
      const body = Buffer.from('exactly these bytes');
      const granted = await nodeA.requestUpload({
        request_id: `req-${++n}`,
        device_udid: 'pixel-a',
        kind: 'device_log',
        content_type: 'text/plain',
        size_bytes: body.length,
        sha256: sha256(body),
      });
      expect(granted.status).to.equal('ok');
      expect(granted.upload!.url).to.not.match(/xk_/);
      const { 'x-amz-server-side-encryption': _sse, ...unencrypted } = granted.upload!.headers;
      expect((await FakeNode.putUpload(granted.upload!, body, unencrypted)).status).to.be.oneOf([
        400, 403,
      ]);
      const tampered = Buffer.from('exactly those bytes');
      expect(tampered.length).to.equal(body.length);
      expect((await FakeNode.putUpload(granted.upload!, tampered)).status).to.equal(400);
      expect((await FakeNode.putUpload(granted.upload!, Buffer.from('short'))).status).to.be.oneOf([
        400, 403,
      ]);
      // Nothing stored yet: completion is refused and the artifact is not listed.
      const early = await nodeA.completeUpload({
        request_id: granted.request_id,
        artifact_id: granted.artifact_id!,
      });
      expect(early.error?.code).to.equal('not_uploaded');
      const listed = await request(server).get(`${V1}/artifacts`).set(asA).expect(200);
      expect(listed.body.items.map((a: any) => a.id)).to.not.include(granted.artifact_id);
      // The right bytes still go through on the same URL.
      expect((await FakeNode.putUpload(granted.upload!, body)).status).to.equal(200);
      const done = await nodeA.completeUpload({
        request_id: granted.request_id,
        artifact_id: granted.artifact_id!,
      });
      expect(done.state).to.equal('available');
      expect(
        (
          await nodeA.completeUpload({
            request_id: granted.request_id,
            artifact_id: granted.artifact_id!,
          })
        ).state,
        'completion is idempotent',
      ).to.equal('available');
    });

    it('refuses a Node another Node’s device or session, and oversized files', async () => {
      const body = Buffer.from('x');
      const base = {
        kind: 'screenshot' as const,
        content_type: 'image/png',
        size_bytes: 1,
        sha256: sha256(body),
      };
      const notItsDevice = await nodeB.requestUpload({
        ...base,
        request_id: `req-${++n}`,
        device_udid: 'pixel-a',
      });
      expect(notItsDevice.error?.code).to.equal('unknown_device');
      const notItsSession = await nodeB.requestUpload({
        ...base,
        request_id: `req-${++n}`,
        device_udid: 'pixel-b',
        session_id: sessionA,
      });
      expect(notItsSession.error?.code).to.equal('unknown_session');
      const tooLarge = await nodeA.requestUpload({
        ...base,
        request_id: `req-${++n}`,
        device_udid: 'pixel-a',
        size_bytes: MAX_BYTES + 1,
      });
      expect(tooLarge.error?.code).to.equal('too_large');
      expect(
        await db.artifact.count({ where: { organizationId: ORG_B } }),
        'nothing written for B',
      ).to.equal(0);
    });

    it('answers a repeated request_id with the same artifact, and refuses it for other content', async () => {
      const body = Buffer.from('retry me');
      const req = {
        request_id: `req-${++n}`,
        device_udid: 'pixel-a',
        kind: 'other' as const,
        content_type: 'application/octet-stream',
        size_bytes: body.length,
        sha256: sha256(body),
      };
      const first = await nodeA.requestUpload(req);
      const again = await nodeA.requestUpload(req);
      expect(again.artifact_id).to.equal(first.artifact_id);
      expect(again.upload?.url).to.be.a('string');
      const changed = await nodeA.requestUpload({ ...req, sha256: sha256(Buffer.from('other')) });
      expect(changed.error?.code).to.equal('invalid_request');
    });

    it('counts a recording part once when its completion arrives twice at the same time', async () => {
      const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
      const provider = new MeterProvider({ readers: [reader] });
      metrics.disable();
      metrics.setGlobalMeterProvider(provider);
      resetInstrumentsForTest();
      try {
        const body = Buffer.from(`video part ${randomUUID()}`);
        const now = Date.now();
        const granted = await nodeA.requestUpload({
          request_id: `req-${++n}`,
          device_udid: 'pixel-a',
          session_id: sessionA,
          kind: 'video',
          content_type: 'video/mp4',
          size_bytes: body.length,
          sha256: sha256(body),
          media_started_at: now - 1_000,
          sent_at: now,
        } as any);
        expect(granted.status, JSON.stringify(granted.error)).to.equal('ok');
        await FakeNode.putUpload(granted.upload!, body);
        const done = { request_id: granted.request_id, artifact_id: granted.artifact_id! };
        // Two completions at once: the second goes out raw, its answer is dropped.
        const answered = nodeA.completeUpload(done);
        (nodeA as any).send('artifact.upload_complete', done);
        expect(await answered).to.include({ status: 'ok', state: 'available' });
        await sleep(500);
        await reader.forceFlush();
        const points = (name: string) =>
          exporter
            .getMetrics()
            .flatMap((r) => r.scopeMetrics)
            .flatMap((sm) => sm.metrics)
            .filter((m) => m.descriptor.name === name)
            .flatMap((m) => m.dataPoints as any[])
            .slice(-1)[0];
        const parts = points(METRIC.RECORDING_PARTS);
        expect(parts?.attributes).to.deep.equal({ outcome: 'stored', timing: 'exact' });
        expect(parts?.value).to.equal(1);
        expect(points(METRIC.RECORDING_BYTES)?.value).to.equal(body.length);
      } finally {
        await provider.shutdown();
        metrics.disable();
        resetInstrumentsForTest();
      }
    });

    it('a Node cannot complete another Node’s upload', async () => {
      const body = Buffer.from('mine');
      const granted = await nodeA.requestUpload({
        request_id: `req-${++n}`,
        device_udid: 'pixel-a',
        kind: 'other',
        content_type: 'application/octet-stream',
        size_bytes: body.length,
        sha256: sha256(body),
      });
      await FakeNode.putUpload(granted.upload!, body);
      const byB = await nodeB.completeUpload({
        request_id: granted.request_id,
        artifact_id: granted.artifact_id!,
      });
      expect(byB.error?.code).to.equal('unknown_artifact');
      expect(
        (await db.artifact.findUnique({ where: { id: granted.artifact_id } })).status,
      ).to.equal('PENDING');
    });
    (NODE_UPLOAD_BIN ? it : it.skip)(
      'the Rust Node uploads a file through the Hub to the store, for its session',
      async function () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xenon-rust-upload-'));
        const file = path.join(dir, 'shot.png');
        const body = Buffer.from(`rust node bytes ${randomUUID()}`);
        fs.writeFileSync(file, body);
        const udid = `rust-ios-${randomUUID().slice(0, 8)}`;
        const child = spawn(
          NODE_UPLOAD_BIN!,
          ['--udid', udid, '--file', file, '--kind', 'screenshot', '--name', 'shot.png'],
          {
            env: {
              ...process.env,
              XENON_HUB_URL: `http://127.0.0.1:${port}`,
              XENON_ENROLLMENT_TOKEN: 'enroll-me',
              XENON_NODE_NAME: `rust-uploader-${udid}`,
              XENON_NODE_STATE: path.join(dir, 'state.json'),
              RUST_LOG: process.env.RUST_LOG ?? 'warn',
            },
            stdio: ['pipe', 'pipe', 'inherit'],
          },
        );
        const lines = readline.createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
        const next = async () => JSON.parse(((await lines.next()).value as string) ?? '{}');
        const asBootstrap = { 'X-Xenon-API-Key': bootstrapKey };
        let session: string | undefined;
        try {
          expect(await next()).to.deep.equal({ ready: true });
          // The Rust Node enrolled into the default organisation; lease its device as that one.
          await until(
            'the Rust Node reported its device',
            async () =>
              (await db.device.count({ where: { udid, lifecycleState: 'AVAILABLE' } })) === 1,
          );
          const created = await request(server)
            .post(`${V1}/sessions`)
            .set(asBootstrap)
            .send({ capabilities: { platformName: 'iOS', 'appium:udid': udid }, waitMs: 10_000 });
          expect(created.status, JSON.stringify(created.body)).to.equal(201);
          session = created.body.sessionId as string;
          child.stdin!.write(`${session}\n`);
          const done = await next();
          expect(done, JSON.stringify(done)).to.have.property('artifact_id');
          const id: string = done.artifact_id;

          const row = await db.artifact.findUnique({ where: { id } });
          expect(row).to.include({
            status: 'AVAILABLE',
            sessionId: session,
            organizationId: 'org_default',
          });
          const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: row.objectKey }));
          expect(head.ServerSideEncryption).to.equal('AES256');
          const listed = await request(server)
            .get(`${V1}/artifacts?sessionId=${session}`)
            .set(asBootstrap)
            .expect(200);
          expect(listed.body.items.map((a: any) => a.id)).to.deep.equal([id]);
          const dl = await request(server)
            .get(`${V1}/artifacts/${id}/download`)
            .set(asBootstrap)
            .expect(200);
          const fetched = await fetch(dl.body.url);
          expect(Buffer.from(await fetched.arrayBuffer()).equals(body)).to.equal(true);
          await request(server).get(`${V1}/artifacts/${id}`).set(asB).expect(404);
        } finally {
          if (session) await request(server).delete(`${V1}/sessions/${session}`).set(asBootstrap);
          // It exits by itself after printing the artifact id; stop it if a check failed first.
          const exited = new Promise((resolve) => child.once('exit', resolve));
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
          if (child.exitCode === null && child.signalCode === null) await exited;
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  },
);
