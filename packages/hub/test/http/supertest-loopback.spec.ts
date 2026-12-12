import { expect } from 'chai';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';

// test/support/supertestLoopback.ts, loaded by the mocha configuration, is what is under test.
describe('supertest servers', () => {
  const app: http.RequestListener = (_req, res) => res.end('ours');

  it('are not reached by another program that holds the same port on 127.0.0.1', async () => {
    const other = http.createServer((_req, res) => res.end('another program'));
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const taken = (other.address() as AddressInfo).port;

    // What macOS does now and then: asked for any port without a host, it gives one that
    // another program already holds on 127.0.0.1. Asked for one on 127.0.0.1, it does not.
    const server = http.createServer(app);
    const listen = server.listen.bind(server);
    server.listen = ((port: number, ...rest: any[]) =>
      listen(
        ...([typeof rest[0] === 'string' ? port : taken, ...rest] as [number]),
      )) as typeof server.listen;

    try {
      const res = await request(server).get('/');
      expect(res.text).to.equal('ours');
    } finally {
      other.close();
    }
  });

  it('listen on 127.0.0.1 and are closed after the request', async () => {
    const server = http.createServer(app);
    let bound: AddressInfo | undefined;
    server.on('listening', () => (bound = server.address() as AddressInfo));

    await request(server).get('/').expect(200, 'ours');

    expect(bound?.address).to.equal('127.0.0.1');
    expect(server.listening).to.equal(false);
  });

  it('take several requests sent before the server is up', async () => {
    const server = http.createServer(app);
    const target = request(server);

    const replies = await Promise.all([target.get('/a'), target.get('/b'), target.get('/c')]);

    expect(replies.map((r) => r.text)).to.deep.equal(['ours', 'ours', 'ours']);
  });

  it('reject a request that cannot be sent', async () => {
    const error = await request(app)
      .post('/')
      .serialize(() => {
        throw new Error('cannot serialise');
      })
      .send({ n: 1 })
      .then(
        () => undefined,
        (e: Error) => e,
      );

    expect(error?.message).to.equal('cannot serialise');
  });

  it('try again after a server failed to listen', async () => {
    const server = http.createServer(app);
    const listen = server.listen.bind(server);
    let failures = 1;
    server.listen = ((...args: [number]) => {
      if (failures-- === 0) return listen(...args);
      process.nextTick(() => server.emit('error', new Error('no port')));
      return server;
    }) as typeof server.listen;
    const send = () =>
      request(server)
        .get('/')
        .then(
          (res) => res.text,
          (e: Error) => e.message,
        );

    expect(await send()).to.equal('no port');
    expect(await send()).to.equal('ours');
  });

  it('work through an agent and with a callback', (done) => {
    request.agent(app).get('/').expect(200, 'ours', done);
  });
});
