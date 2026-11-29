/**
 * Mutual TLS for Nodes and single-use, per-organisation enrollment tokens (ADR-0016), on the real
 * Hub (createHubServer with a Node TLS listener) and a real Postgres. Certificates are made by the
 * `openssl` CLI for the run. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import { once } from 'events';
import * as fs from 'fs';
import http from 'http';
import type https from 'https';
import { get as httpsGet } from 'https';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { spawn } from 'child_process';
import * as path from 'path';
import * as readline from 'readline';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { randomToken, sha256Hex } from '../../src/auth/secrets';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { createHubServer, nodeTlsServerOf } from '../../src/server';
import { FakeNode, HubRefused, type FakeNodeTls } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from '../support/testDb';
import { hasOpenssl, makeCert, tempDir, type TestCert } from '../support/tlsCerts';
import { UPGRADE_PROBE_PATHS, rawUpgrade } from '../support/rawUpgrade';

const ORG_A = 'org_mtls_a';
const ORG_B = 'org_mtls_b';
const LEGACY = 'legacy-shared-token';
const V1 = '/xenon/api/v1';
/** The real Rust Node (crates/xenon-node/examples/upload_artifact.rs), for the handshake case. */
const NODE_BIN = process.env.XENON_TEST_NODE_UPLOAD_BIN;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 101 when the upgrade succeeded, else the HTTP status the Hub answered with (-1: no answer). */
function upgradeStatus(url: string, options: object = {}): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, options);
    ws.once('open', () => {
      ws.terminate();
      resolve(101);
    });
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? -1);
      ws.terminate();
    });
    ws.once('error', () => resolve(-1));
  });
}

async function refusal(promise: Promise<unknown>): Promise<HubRefused> {
  const outcome = await promise.then(
    () => null,
    (e) => e,
  );
  expect(outcome, 'the Hub should have refused').to.be.instanceOf(HubRefused);
  return outcome as HubRefused;
}

(TEST_DATABASE_URL && hasOpenssl() ? describe : describe.skip)(
  'Node mutual TLS and enrollment tokens (real Hub, real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let nodeServer: https.Server;
    let plainBase: string;
    let tlsBase: string;
    let dir: string;
    let hubCert: TestCert;
    let certOne: TestCert;
    let certTwo: TestCert;
    let asA: Record<string, string>;
    let asB: Record<string, string>;
    let engineerA: Record<string, string>;
    const nodes: FakeNode[] = [];
    let n = 0;

    const tlsWith = (cert?: TestCert): FakeNodeTls => ({
      ca: hubCert.cert,
      ...(cert ? { cert: cert.cert, key: cert.key } : {}),
    });
    const fakeNode = (cert?: TestCert, base = tlsBase) => {
      const node = new FakeNode(`${base}/ws/nodes`, tlsWith(cert));
      nodes.push(node);
      return node;
    };
    const issue = async (headers: Record<string, string>, body: object = {}) => {
      const res = await request(server)
        .post(`${V1}/node-enrollment-tokens`)
        .set(headers)
        .send(body);
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body as { id: string; token: string; expiresAt: string; state: string };
    };
    const events = (orgId: string, action: string) =>
      db.auditEvent.findMany({ where: { organizationId: orgId, action }, orderBy: { id: 'asc' } });

    before(async () => {
      testDb = createTestDb('node_mtls');
      db = testDb.db;
      dir = tempDir('mtls');
      hubCert = makeCert(dir, 'hub', 'IP:127.0.0.1,DNS:localhost');
      certOne = makeCert(dir, 'node-one');
      certTwo = makeCert(dir, 'node-two');

      for (const id of [ORG_A, ORG_B]) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      const keys = new ApiKeyService(db);
      const keyFor = async (orgId: string, role: string) => {
        const sa = await db.serviceAccount.create({
          data: { organizationId: orgId, name: `sa-${++n}`, role, createdBy: 'test' },
        });
        const { key } = await keys.create({
          orgId,
          owner: { type: 'service_account', id: sa.id },
          name: `key-${n}`,
          scopes: 'all',
        });
        return { 'X-Xenon-API-Key': key };
      };
      asA = await keyFor(ORG_A, 'org_admin');
      asB = await keyFor(ORG_B, 'org_admin');
      engineerA = await keyFor(ORG_A, 'engineer');

      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: LEGACY,
        nodeTls: {
          port: 0,
          host: '127.0.0.1',
          certFile: hubCert.certFile,
          keyFile: hubCert.keyFile,
        },
        apiKey: `bootstrap-${randomToken(8)}`,
        allowedOrigins: [],
        devMode: false,
      });
      nodeServer = nodeTlsServerOf(server)!;
      expect(nodeServer, 'the Hub made a Node TLS listener').to.not.equal(undefined);
      const listening = once(nodeServer, 'listening');
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      await listening;
      plainBase = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
      tlsBase = `wss://127.0.0.1:${(nodeServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      for (const node of nodes.splice(0)) await node.crash();
    });

    after(async () => {
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    describe('the Node listener', () => {
      it('refuses /ws/nodes, media, tunnel and log channels without a client certificate', async () => {
        for (const path of [
          '/ws/nodes',
          '/ws/nodes/media/s1',
          '/ws/nodes/tunnel/t1',
          '/ws/nodes/logs/l1',
        ]) {
          expect(await upgradeStatus(`${tlsBase}${path}`, tlsWith()), path).to.equal(401);
        }
      });

      it('refuses Node channels on the main listener once mutual TLS is on', async () => {
        for (const path of [
          '/ws/nodes',
          '/ws/nodes/media/s1',
          '/ws/nodes/tunnel/t1',
          '/ws/nodes/logs/l1',
        ]) {
          expect(await upgradeStatus(`${plainBase}${path}`), path).to.equal(403);
        }
      });

      it('serves nothing but Node channels: no API, no dashboard, no viewer stream', async () => {
        const viewer = await upgradeStatus(
          `${tlsBase}/xenon/api/v1/devices/x/screen`,
          tlsWith(certOne),
        );
        expect(viewer).to.equal(404);
        const status = await new Promise<number>((resolve, reject) => {
          httpsGet(
            `${tlsBase.replace('wss', 'https')}/xenon/api/v1/devices`,
            { ca: hubCert.cert, cert: certOne.cert, key: certOne.key, headers: asA },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? -1);
            },
          ).on('error', reject);
        });
        expect(status).to.equal(404);
      });

      it('refuses at once an upgrade no Node channel claims, whatever its request target', async () => {
        const port = Number(new URL(tlsBase).port);
        for (const target of UPGRADE_PROBE_PATHS) {
          const answer = await rawUpgrade(port, target, { tls: true, waitMs: 1_000 });
          // Refused promptly: 404 when no channel claims it; a channel that does (the media
          // relay reads the parsed path) answers with its own refusal.
          expect(answer, target).to.match(/^HTTP\/1\.1 4\d\d /);
        }
      });
    });

    describe('organisation enrollment tokens', () => {
      it('enrolls a Node into the issuing organisation and pins its certificate', async () => {
        const issued = await issue(asA, { name: 'rack 1', expiresInMinutes: 30 });
        expect(issued.token).to.match(/^xne_/);
        expect(issued.state).to.equal('active');
        const node = fakeNode(certOne);
        const welcome = await node.connect({ name: 'mac-a1', enrollmentToken: issued.token });
        const row = await db.node.findUnique({ where: { id: welcome.node_id } });
        expect(row.organizationId).to.equal(ORG_A);
        expect(row.certificateSha256).to.equal(certOne.sha256);
        expect(row.certificatePinnedAt).to.be.instanceOf(Date);

        const token = await db.nodeEnrollmentToken.findUnique({ where: { id: issued.id } });
        expect(token.usedAt).to.be.instanceOf(Date);
        expect(token.usedByNodeId).to.equal(welcome.node_id);
        expect(token.tokenHash).to.equal(sha256Hex(issued.token));

        const created = await events(ORG_A, 'node_enrollment_token.create');
        expect(created.map((e: any) => e.targetId)).to.include(issued.id);
        const enrolled = (await events(ORG_A, 'node.enroll')).find(
          (e: any) => e.targetId === welcome.node_id,
        );
        expect(enrolled).to.include({ outcome: 'success', actorType: 'node', actorId: row.id });
        expect(enrolled.detail).to.include({ tokenId: issued.id, via: 'enrollment_token' });
        // The record names the token by id, never by its secret.
        const text = JSON.stringify([created, enrolled], (_k, v) =>
          typeof v === 'bigint' ? String(v) : v,
        );
        expect(text).to.not.include(issued.token);

        // Its organisation lists it; the other does not.
        const listA = await request(server).get(`${V1}/nodes`).set(asA).expect(200);
        expect(listA.body.map((x: any) => x.name)).to.include('mac-a1');
        const listB = await request(server).get(`${V1}/nodes`).set(asB).expect(200);
        expect(listB.body.map((x: any) => x.name)).to.not.include('mac-a1');
      });

      it('refuses a used token, and audits the refusal in its organisation', async () => {
        const issued = await issue(asA);
        await fakeNode(certOne).connect({ name: 'mac-a2', enrollmentToken: issued.token });
        const again = await refusal(
          fakeNode(certTwo).connect({ name: 'mac-a3', enrollmentToken: issued.token }),
        );
        expect(again.payload.code).to.equal('unauthorized');
        expect(again.payload.message).to.include('already used');
        expect(await db.node.findUnique({ where: { name: 'mac-a3' } })).to.equal(null);
        const failed = (await events(ORG_A, 'node.enroll')).filter(
          (e: any) => e.outcome === 'failure' && e.detail?.tokenId === issued.id,
        );
        expect(failed).to.have.length(1);
        expect(failed[0].detail.name).to.equal('mac-a3');
      });

      it('refuses an expired token and a revoked one', async () => {
        const expired = await issue(asA);
        await db.nodeEnrollmentToken.update({
          where: { id: expired.id },
          data: { expiresAt: new Date(Date.now() - 1000) },
        });
        const late = await refusal(
          fakeNode(certOne).connect({ name: 'mac-late', enrollmentToken: expired.token }),
        );
        expect(late.payload.message).to.include('expired');

        const revoked = await issue(asA);
        await request(server)
          .delete(`${V1}/node-enrollment-tokens/${revoked.id}`)
          .set(asA)
          .expect(204);
        const gone = await refusal(
          fakeNode(certOne).connect({ name: 'mac-revoked', enrollmentToken: revoked.token }),
        );
        expect(gone.payload.message).to.include('revoked');
        // Revoking twice is a conflict, not a success.
        await request(server)
          .delete(`${V1}/node-enrollment-tokens/${revoked.id}`)
          .set(asA)
          .expect(409);
        expect((await events(ORG_A, 'node_enrollment_token.revoke')).length).to.equal(1);
      });

      it('lets exactly one of two Nodes racing with one token in', async () => {
        const issued = await issue(asA);
        const results = await Promise.allSettled([
          fakeNode(certOne).connect({ name: 'race-1', enrollmentToken: issued.token }),
          fakeNode(certTwo).connect({ name: 'race-2', enrollmentToken: issued.token }),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).to.have.length(1);
        expect(await db.node.count({ where: { name: { in: ['race-1', 'race-2'] } } })).to.equal(1);
      });

      it("never takes over another organisation's Node name, and leaves the token unused", async () => {
        const ofA = await issue(asA);
        await fakeNode(certOne).connect({ name: 'mac-owned', enrollmentToken: ofA.token });
        const ofB = await issue(asB);
        const taken = await refusal(
          fakeNode(certTwo).connect({ name: 'mac-owned', enrollmentToken: ofB.token }),
        );
        expect(taken.payload.message).to.include('another organisation');
        const row = await db.node.findUnique({ where: { name: 'mac-owned' } });
        expect(row.organizationId).to.equal(ORG_A);
        expect(row.certificateSha256).to.equal(certOne.sha256);
        const tokenB = await db.nodeEnrollmentToken.findUnique({ where: { id: ofB.id } });
        expect(tokenB.usedAt).to.equal(null);
        // Still good for a name of its own.
        const welcome = await fakeNode(certTwo).connect({
          name: 'mac-b1',
          enrollmentToken: ofB.token,
        });
        expect(
          (await db.node.findUnique({ where: { id: welcome.node_id } })).organizationId,
        ).to.equal(ORG_B);
      });

      it('refuses an unknown token', async () => {
        const unknown = await refusal(
          fakeNode(certOne).connect({ name: 'mac-x', enrollmentToken: `xne_${randomToken()}` }),
        );
        expect(unknown.payload.code).to.equal('unauthorized');
      });
    });

    describe('the pinned certificate', () => {
      it('is required on reconnect: another certificate is refused and audited', async () => {
        const issued = await issue(asA);
        const node = fakeNode(certOne);
        await node.connect({ name: 'mac-pin', enrollmentToken: issued.token });
        await node.disconnect();

        const impostor = fakeNode(certTwo);
        const refused = await refusal(
          impostor.connect({ name: 'mac-pin', nodeId: node.nodeId!, credential: node.credential! }),
        );
        expect(refused.payload.message).to.include('certificate');
        const mismatch = await events(ORG_A, 'node.certificate_mismatch');
        expect(mismatch.map((e: any) => e.targetId)).to.include(node.nodeId);

        const back = fakeNode(certOne);
        await back.connect({ name: 'mac-pin', nodeId: node.nodeId!, credential: node.credential! });
        expect(back.nodeId).to.equal(node.nodeId);
      });

      it("guards the media, tunnel and log channels with the claimed Node's own pin", async () => {
        const issued = await issue(asA);
        const node = fakeNode(certOne);
        await node.connect({ name: 'mac-media', enrollmentToken: issued.token });
        const headers = {
          'x-xenon-node-id': node.nodeId!,
          'x-xenon-node-credential': node.credential!,
        };
        for (const path of [
          '/ws/nodes/media/unknown',
          '/ws/nodes/tunnel/unknown',
          '/ws/nodes/logs/unknown',
        ]) {
          // Its own certificate and credential get past authentication to "no such channel".
          expect(
            await upgradeStatus(`${tlsBase}${path}`, { ...tlsWith(certOne), headers }),
            `${path} with the pinned certificate`,
          ).to.equal(404);
          // Another Node's (valid, pinned) certificate does not stand in for this one's.
          expect(
            await upgradeStatus(`${tlsBase}${path}`, { ...tlsWith(certTwo), headers }),
            `${path} with another certificate`,
          ).to.equal(401);
        }
      });

      it('is pinned on first mutual-TLS connect for a Node enrolled before it', async () => {
        const credential = randomToken();
        const old = await db.node.create({
          data: {
            name: 'mac-old',
            organizationId: DEFAULT_ORG_ID,
            credentialHash: sha256Hex(credential),
          },
        });
        const node = fakeNode(certTwo);
        await node.connect({ name: 'mac-old', nodeId: old.id, credential });
        const row = await db.node.findUnique({ where: { id: old.id } });
        expect(row.certificateSha256).to.equal(certTwo.sha256);
        const pinned = await events(DEFAULT_ORG_ID, 'node.certificate_pin');
        expect(pinned.map((e: any) => e.targetId)).to.include(old.id);
        await node.disconnect();
        const other = await refusal(
          fakeNode(certOne).connect({ name: 'mac-old', nodeId: old.id, credential }),
        );
        expect(other.payload.code).to.equal('unauthorized');
      });
    });

    describe('the Rust Node', () => {
      (NODE_BIN ? it : it.skip)(
        'enrolls over mutual TLS with its own certificate, and reconnects with it after a restart',
        async () => {
          const issued = await issue(asA);
          const state = path.join(dir, 'rust-node.json');
          const run = async (env: Record<string, string>) => {
            const child = spawn(NODE_BIN!, ['--udid', 'rust-1', '--file', state], {
              env: {
                ...process.env,
                XENON_HUB_URL: tlsBase.replace('wss', 'https'),
                XENON_HUB_CA_FILE: hubCert.certFile,
                XENON_NODE_NAME: 'rust-mtls',
                XENON_NODE_STATE: state,
                RUST_LOG: process.env.RUST_LOG ?? 'warn',
                ...env,
              },
              stdio: ['pipe', 'pipe', 'inherit'],
            });
            const lines = readline
              .createInterface({ input: child.stdout! })
              [Symbol.asyncIterator]();
            try {
              const first = JSON.parse(((await lines.next()).value as string) ?? '{}');
              expect(first, JSON.stringify(first)).to.deep.equal({ ready: true });
            } finally {
              child.kill('SIGKILL');
              await once(child, 'exit');
            }
          };

          await run({ XENON_ENROLLMENT_TOKEN: issued.token });
          const row = await db.node.findUnique({ where: { name: 'rust-mtls' } });
          expect(row.organizationId).to.equal(ORG_A);
          // The Hub pinned exactly the certificate the Node made and stored beside its state.
          const { X509Certificate } = await import('crypto');
          const { certificateSha256 } = await import('../../src/node-gateway/NodeTls');
          const pem = fs.readFileSync(path.join(dir, 'rust-node.cert.pem'), 'utf8');
          expect(row.certificateSha256).to.equal(certificateSha256(new X509Certificate(pem).raw));
          const mode = fs.statSync(path.join(dir, 'rust-node.key.pem')).mode & 0o777;
          expect(mode).to.equal(0o600);

          // The token is spent; the stored credential and the same certificate get it back in.
          await run({});
          const again = await db.node.findUnique({ where: { name: 'rust-mtls' } });
          expect(again.id).to.equal(row.id);
          expect(again.certificateSha256).to.equal(row.certificateSha256);
        },
      );
    });

    describe('the legacy XENON_NODE_TOKEN', () => {
      it('still enrolls, reusably, into the default organisation', async () => {
        const first = await fakeNode(certOne).connect({
          name: 'legacy-1',
          enrollmentToken: LEGACY,
        });
        const second = await fakeNode(certTwo).connect({
          name: 'legacy-2',
          enrollmentToken: LEGACY,
        });
        for (const id of [first.node_id, second.node_id]) {
          expect((await db.node.findUnique({ where: { id } })).organizationId).to.equal(
            DEFAULT_ORG_ID,
          );
        }
        const enrolled = (await events(DEFAULT_ORG_ID, 'node.enroll')).filter(
          (e: any) => e.detail?.via === 'legacy_token' && e.outcome === 'success',
        );
        expect(enrolled.length).to.be.at.least(2);
      });

      it('cannot take over a Node an organisation enrolled with its own token', async () => {
        const issued = await issue(asA);
        await fakeNode(certOne).connect({ name: 'mac-a-own', enrollmentToken: issued.token });
        const taken = await refusal(
          fakeNode(certTwo).connect({ name: 'mac-a-own', enrollmentToken: LEGACY }),
        );
        expect(taken.payload.message).to.include('another organisation');
        const row = await db.node.findUnique({ where: { name: 'mac-a-own' } });
        expect(row).to.include({ organizationId: ORG_A, certificateSha256: certOne.sha256 });
        const refused = (await events(ORG_A, 'node.enroll')).filter(
          (e: any) => e.outcome === 'failure' && e.detail?.via === 'legacy_token',
        );
        expect(refused).to.have.length(1);
      });
    });

    describe('the token API', () => {
      it('is for organisation admins: an engineer gets 403', async () => {
        await request(server)
          .post(`${V1}/node-enrollment-tokens`)
          .set(engineerA)
          .send({})
          .expect(403);
        await request(server).get(`${V1}/node-enrollment-tokens`).set(engineerA).expect(403);
      });

      it('lists tokens without their secret, in the caller organisation only', async () => {
        const issued = await issue(asA, { name: 'listed' });
        const listA = await request(server)
          .get(`${V1}/node-enrollment-tokens`)
          .set(asA)
          .expect(200);
        const mine = listA.body.tokens.find((t: any) => t.id === issued.id);
        expect(mine).to.include({ name: 'listed', state: 'active' });
        expect(JSON.stringify(listA.body)).to.not.include(issued.token);
        expect(JSON.stringify(listA.body)).to.not.include('tokenHash');
        const listB = await request(server)
          .get(`${V1}/node-enrollment-tokens`)
          .set(asB)
          .expect(200);
        expect(listB.body.tokens.map((t: any) => t.id)).to.not.include(issued.id);
      });

      it('validates the lifetime', async () => {
        for (const expiresInMinutes of [0, 1.5, 10081, 'soon']) {
          await request(server)
            .post(`${V1}/node-enrollment-tokens`)
            .set(asA)
            .send({ expiresInMinutes })
            .expect(400);
        }
      });
    });
  },
);

(TEST_DATABASE_URL ? describe : describe.skip)(
  'A pinned Node on a Hub without mutual TLS (real Postgres)',
  function () {
    this.timeout(60_000);
    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let gateway: NodeGateway;

    before(async () => {
      testDb = createTestDb('node_pin_plain');
      db = testDb.db;
      server = http.createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      gateway = new NodeGateway({ db, enrollmentToken: LEGACY });
      gateway.attach(server);
    });

    after(async () => {
      await gateway?.close();
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
    });

    it('is refused: turning mutual TLS off is no way around the pin', async () => {
      const credential = randomToken();
      const pinned = await db.node.create({
        data: {
          name: 'mac-pinned',
          organizationId: DEFAULT_ORG_ID,
          credentialHash: sha256Hex(credential),
          certificateSha256: 'a'.repeat(64),
          certificatePinnedAt: new Date(),
        },
      });
      const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/nodes`;
      const node = new FakeNode(url);
      const refused = await refusal(
        node.connect({ name: 'mac-pinned', nodeId: pinned.id, credential }),
      );
      expect(refused.payload.code).to.equal('unauthorized');
      await node.crash();
      await sleep(10);
    });
  },
);
