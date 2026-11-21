// The /dashboard Socket.io namespace as the real Hub installs it (createHubServer): the
// handshake's `auth.key`, or the request's own credentials, must resolve to a principal.

import type http from 'http';
import type { AddressInfo } from 'net';
import { expect } from 'chai';
import { io as clientIo } from 'socket.io-client';
import { disconnectDb } from '@xenon/core';
import { createHubServer } from '../../src/server';
import type { HubConfig } from '../../src/config';

const API_KEY = 'test-api-key';

const baseConfig: HubConfig = {
  port: 0,
  dbProvider: 'postgresql',
  databaseUrl: 'postgresql://unused',
  nodeToken: null,
  apiKey: API_KEY,
  allowedOrigins: [],
  isMultiNode: false,
  devMode: false,
};

function connect(url: string, opts: Record<string, unknown> = {}): Promise<string> {
  return new Promise((resolve) => {
    const sock = clientIo(url, { transports: ['websocket'], reconnection: false, ...opts });
    sock.on('connect', () => {
      sock.close();
      resolve('connected');
    });
    sock.on('connect_error', (err: Error) => {
      sock.close();
      resolve(err.message);
    });
  });
}

async function start(config: HubConfig): Promise<{ server: http.Server; url: string }> {
  const server = await createHubServer(config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe('/dashboard namespace handshake auth (real server)', function () {
  this.timeout(30_000);

  describe('with an API key configured', () => {
    let server: http.Server;
    let url: string;

    before(async () => {
      ({ server, url } = await start(baseConfig));
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await disconnectDb();
    });

    it('rejects clients with a wrong API key', async () => {
      expect(await connect(`${url}/dashboard`, { auth: { key: 'wrong' } })).to.equal(
        'UNAUTHORIZED',
      );
    });

    it('rejects clients with no auth payload', async () => {
      expect(await connect(`${url}/dashboard`)).to.equal('UNAUTHORIZED');
    });

    it('rejects a non-string key without crashing', async () => {
      expect(await connect(`${url}/dashboard`, { auth: { key: 42 } })).to.equal('UNAUTHORIZED');
    });

    it('accepts the correct API key in auth.key or as a header', async () => {
      expect(await connect(`${url}/dashboard`, { auth: { key: API_KEY } })).to.equal('connected');
      expect(
        await connect(`${url}/dashboard`, { extraHeaders: { 'X-Xenon-API-Key': API_KEY } }),
      ).to.equal('connected');
    });

    it('guards the root namespace too', async () => {
      expect(await connect(url)).to.equal('UNAUTHORIZED');
      expect(await connect(url, { auth: { key: API_KEY } })).to.equal('connected');
    });
  });

  describe('production with no API key', () => {
    let server: http.Server;
    let url: string;

    before(async () => {
      ({ server, url } = await start({ ...baseConfig, apiKey: null, devMode: false }));
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await disconnectDb();
    });

    it('rejects everyone', async () => {
      expect(await connect(`${url}/dashboard`)).to.equal('UNAUTHORIZED');
      expect(await connect(`${url}/dashboard`, { auth: { key: 'anything' } })).to.equal(
        'UNAUTHORIZED',
      );
    });
  });

  describe('dev mode with no API key', () => {
    let server: http.Server;
    let url: string;

    before(async () => {
      // No database here: no admin exists, so the Hub stays open.
      ({ server, url } = await start({
        ...baseConfig,
        apiKey: null,
        devMode: true,
        adminExists: async () => false,
      }));
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await disconnectDb();
    });

    it('admits clients as today, with or without a stale key', async () => {
      expect(await connect(`${url}/dashboard`)).to.equal('connected');
      expect(await connect(`${url}/dashboard`, { auth: { key: 'stale' } })).to.equal('connected');
    });
  });
});
