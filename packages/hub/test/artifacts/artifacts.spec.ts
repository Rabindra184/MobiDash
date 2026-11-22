import { expect } from 'chai';
import { execFileSync } from 'child_process';
import express from 'express';
import request from 'supertest';
import { parseArtifactStorageConfig } from '../../src/artifacts/config';
import { ArtifactService, displayName, objectKeyFor } from '../../src/artifacts/ArtifactService';
import { ArtifactStore, contentDisposition } from '../../src/artifacts/ArtifactStore';
import { hexToBase64 } from '../../src/artifacts/checksum';
import { makeV1ArtifactRouter } from '../../src/routers/v1-artifact.router';
import type { Principal } from '../../src/auth/principal';

const SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';

describe('artifact storage config', () => {
  it('is off without XENON_S3_BUCKET', () => {
    expect(parseArtifactStorageConfig({ XENON_S3_ENDPOINT: 'http://minio:9000' })).to.equal(
      undefined,
    );
  });

  it('defaults to SSE-S3, short download URLs, path style for a custom endpoint', () => {
    const c = parseArtifactStorageConfig({
      XENON_S3_BUCKET: 'b',
      XENON_S3_ENDPOINT: 'http://minio:9000',
      XENON_S3_PUBLIC_ENDPOINT: 'http://localhost:9000',
    })!;
    expect(c).to.include({
      bucket: 'b',
      region: 'us-east-1',
      sse: 'AES256',
      uploadTtlSeconds: 900,
      downloadTtlSeconds: 60,
      forcePathStyle: true,
      publicEndpoint: 'http://localhost:9000',
      createBucket: false,
    });
    expect(parseArtifactStorageConfig({ XENON_S3_BUCKET: 'b' })!.forcePathStyle).to.equal(false);
  });

  it('refuses lifetimes beyond the limits, KMS without a key, and half a credential', () => {
    const env = { XENON_S3_BUCKET: 'b' };
    expect(() =>
      parseArtifactStorageConfig({ ...env, XENON_ARTIFACT_DOWNLOAD_TTL_S: '901' }),
    ).to.throw(/DOWNLOAD_TTL/);
    expect(() => parseArtifactStorageConfig({ ...env, XENON_ARTIFACT_UPLOAD_TTL_S: '0' })).to.throw(
      /UPLOAD_TTL/,
    );
    expect(() => parseArtifactStorageConfig({ ...env, XENON_S3_SSE: 'aws:kms' })).to.throw(/KMS/);
    expect(() => parseArtifactStorageConfig({ ...env, XENON_S3_SSE: 'none' })).to.throw(/SSE/);
    expect(() => parseArtifactStorageConfig({ ...env, XENON_S3_ACCESS_KEY_ID: 'k' })).to.throw(
      /both/,
    );
    expect(() =>
      parseArtifactStorageConfig({ ...env, XENON_ARTIFACT_MAX_BYTES: String(6 * 1024 ** 3) }),
    ).to.throw(/MAX_BYTES/);
  });
});

describe('artifact keys and names', () => {
  it('builds the key from the organisation and the artifact id only', () => {
    expect(objectKeyFor('org_a', 'abc')).to.equal('orgs/org_a/artifacts/abc');
  });

  it('keeps a display name, never a path', () => {
    expect(displayName('../../orgs/org_b/artifacts/x')).to.equal('x');
    expect(displayName('C:\\logs\\logcat.txt')).to.equal('logcat.txt');
    expect(displayName('a\r\nb.png')).to.equal('ab.png');
    expect(displayName('..')).to.equal(null);
    expect(displayName(undefined)).to.equal(null);
  });

  it('forces a download with a safe file name', () => {
    expect(contentDisposition('step "3".png')).to.equal(
      `attachment; filename="step _3_.png"; filename*=UTF-8''step%20%223%22.png`,
    );
  });

  it('converts a hex SHA-256 to the base64 checksum header', () => {
    expect(hexToBase64(SHA)).to.equal('n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=');
  });
});

describe('presigned upload', () => {
  it('signs size, type, checksum and encryption, and puts no secret in the URL', async () => {
    const store = new ArtifactStore({
      bucket: 'b',
      region: 'us-east-1',
      endpoint: 'http://minio:9000',
      publicEndpoint: 'http://localhost:9000',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'super-secret-value',
      forcePathStyle: true,
      sse: 'AES256',
      uploadTtlSeconds: 60,
      downloadTtlSeconds: 30,
      maxBytes: 100,
      createBucket: false,
    });
    const target = await store.presignUpload({
      key: 'orgs/o/artifacts/a',
      contentType: 'image/png',
      size: 4,
      sha256Hex: SHA,
    });
    const url = new URL(target.url);
    expect(url.host).to.equal('localhost:9000');
    expect(url.pathname).to.equal('/b/orgs/o/artifacts/a');
    expect(url.searchParams.get('X-Amz-SignedHeaders')!.split(';')).to.include.members([
      'content-length',
      'content-type',
      'x-amz-checksum-sha256',
      'x-amz-server-side-encryption',
    ]);
    expect(url.searchParams.get('X-Amz-Expires')).to.equal('60');
    expect(target.url).to.not.include('super-secret-value');
    expect(target.headers).to.deep.equal({
      'content-type': 'image/png',
      'x-amz-checksum-sha256': hexToBase64(SHA),
      'x-amz-server-side-encryption': 'AES256',
    });
    const download = await store.presignDownload({
      key: 'orgs/o/artifacts/a',
      contentType: 'image/png',
      fileName: 'a.png',
    });
    expect(new URL(download.url).searchParams.get('X-Amz-Expires')).to.equal('30');
    store.close();
  });

  it('signs SSE-KMS with its key id when configured', async () => {
    const store = new ArtifactStore({
      bucket: 'b',
      region: 'eu-west-1',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'super-secret-value',
      forcePathStyle: false,
      sse: 'aws:kms',
      kmsKeyId: 'arn:aws:kms:eu-west-1:111122223333:key/abcd',
      uploadTtlSeconds: 60,
      downloadTtlSeconds: 30,
      maxBytes: 100,
      createBucket: false,
    });
    const target = await store.presignUpload({
      key: 'orgs/o/artifacts/a',
      contentType: 'video/mp4',
      size: 4,
      sha256Hex: SHA,
    });
    expect(target.headers).to.include({
      'x-amz-server-side-encryption': 'aws:kms',
      'x-amz-server-side-encryption-aws-kms-key-id': 'arn:aws:kms:eu-west-1:111122223333:key/abcd',
    });
    const signed = new URL(target.url).searchParams.get('X-Amz-SignedHeaders')!.split(';');
    expect(signed).to.include.members([
      'x-amz-server-side-encryption',
      'x-amz-server-side-encryption-aws-kms-key-id',
    ]);
    store.close();
  });

  it('the service and router load no AWS SDK (server.ts imports the store only when configured)', () => {
    const script =
      "require('./src/artifacts/ArtifactService'); require('./src/routers/v1-artifact.router');" +
      "process.stdout.write(String(Object.keys(require.cache).some((k) => k.includes('@aws-sdk'))))";
    const out = execFileSync(process.execPath, ['-r', 'ts-node/register', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    expect(out).to.equal('false');
  });
});

describe('without object storage', () => {
  const principal: Principal = {
    orgId: 'org_a',
    actor: { type: 'user', id: 'u' },
    role: 'viewer',
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
  };
  const row = {
    id: 'a1',
    organizationId: 'org_a',
    kind: 'screenshot',
    status: 'AVAILABLE',
    objectKey: 'orgs/org_a/artifacts/a1',
    contentType: 'image/png',
    sizeBytes: BigInt(4),
    sha256: SHA,
    name: null,
    sessionId: null,
    deviceId: null,
    nodeId: null,
    createdAt: new Date(0),
    completedAt: new Date(0),
    expiresAt: null,
  };
  const db = {
    artifact: {
      findFirst: async ({ where }: any) =>
        where.id === row.id && where.organizationId === row.organizationId ? row : null,
    },
  };

  it('tells a Node storage is unavailable', async () => {
    const service = new ArtifactService(db, null, null);
    const answer = await service.requestUpload('n1', {
      request_id: 'r1',
      device_udid: 'u1',
      kind: 'screenshot',
      content_type: 'image/png',
      size_bytes: 4,
      sha256: SHA,
    });
    expect(answer).to.deep.include({ request_id: 'r1', status: 'error' });
    expect(answer.error?.code).to.equal('storage_unavailable');
  });

  it('still reads metadata but answers 503 for a download', async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.principal = principal;
      next();
    });
    app.use('/a', makeV1ArtifactRouter(new ArtifactService(db, null, null)));
    const meta = await request(app).get('/a/a1').expect(200);
    expect(meta.body).to.include({ id: 'a1', sizeBytes: 4 });
    await request(app).get('/a/a1/download').expect(503, { error: 'artifact_storage_unavailable' });
    await request(app).get('/a/nope/download').expect(404);
  });

  it('needs artifacts:read', async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.principal = { ...principal, scopes: ['devices:read'] };
      next();
    });
    app.use('/a', makeV1ArtifactRouter(new ArtifactService(db, null, null)));
    await request(app).get('/a/a1').expect(403);
  });
});
