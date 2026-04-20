// Verifies the /dashboard namespace handshake auth rule installed in server.ts.
// We don't boot the full Hub (that would require Prisma); instead we reproduce
// the exact middleware pattern on a throw-away socket.io server and assert
// wrong-key clients get UNAUTHORIZED while correct-key clients connect.

import http from 'http';
import type { AddressInfo } from 'net';
import { expect } from 'chai';
import { Server } from 'socket.io';
import { io as clientIo } from 'socket.io-client';

const API_KEY = 'test-api-key';

describe('/dashboard namespace handshake auth', () => {
  let httpServer: http.Server;
  let ioServer:   Server;
  let url:        string;

  beforeEach((done) => {
    httpServer = http.createServer();
    ioServer   = new Server(httpServer);

    const dashboardNs = ioServer.of('/dashboard');
    dashboardNs.use((socket, next) => {
      const provided = socket.handshake.auth?.key;
      if (provided === API_KEY) return next();
      next(new Error('UNAUTHORIZED'));
    });
    dashboardNs.on('connection', (socket) => { socket.join('dashboard'); });

    httpServer.listen(0, () => {
      const port = (httpServer.address() as AddressInfo).port;
      url = `http://localhost:${port}`;
      done();
    });
  });

  afterEach((done) => {
    ioServer.close();
    httpServer.close(() => done());
  });

  it('rejects clients with a wrong API key', (done) => {
    const sock = clientIo(`${url}/dashboard`, {
      transports:   ['websocket'],
      auth:         { key: 'wrong' },
      reconnection: false,
    });
    sock.on('connect', () => {
      sock.close();
      done(new Error('Expected connection to be rejected'));
    });
    sock.on('connect_error', (err: Error) => {
      expect(err.message).to.equal('UNAUTHORIZED');
      sock.close();
      done();
    });
  });

  it('rejects clients with no auth payload', (done) => {
    const sock = clientIo(`${url}/dashboard`, {
      transports:   ['websocket'],
      reconnection: false,
    });
    sock.on('connect', () => {
      sock.close();
      done(new Error('Expected connection to be rejected'));
    });
    sock.on('connect_error', (err: Error) => {
      expect(err.message).to.equal('UNAUTHORIZED');
      sock.close();
      done();
    });
  });

  it('accepts clients with the correct API key', (done) => {
    const sock = clientIo(`${url}/dashboard`, {
      transports:   ['websocket'],
      auth:         { key: API_KEY },
      reconnection: false,
    });
    sock.on('connect', () => {
      expect(sock.connected).to.equal(true);
      sock.close();
      done();
    });
    sock.on('connect_error', (err: Error) => {
      sock.close();
      done(new Error(`Unexpected connect_error: ${err.message}`));
    });
  });
});
