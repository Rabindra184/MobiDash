import { expect } from 'chai';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { BOOTSTRAP_PRINCIPAL } from '../../src/auth/principal';
import { nodeTokenAuth, socketAuth } from '../../src/auth/socketAuth';

function fakeSocket(auth: Record<string, unknown>, headers: Record<string, string> = {}) {
  return { handshake: { auth }, request: { headers, url: '/socket.io/' }, data: {} as any } as any;
}

function run(mw: ReturnType<typeof socketAuth>, socket: any): Promise<Error | undefined> {
  return new Promise((resolve) => mw(socket, resolve));
}

describe('socketAuth', () => {
  const resolver = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false });

  it('stores the principal on socket.data for a good auth.key', async () => {
    const socket = fakeSocket({ key: 'boot' });
    expect(await run(socketAuth(resolver), socket)).to.equal(undefined);
    expect(socket.data.principal).to.deep.equal(BOOTSTRAP_PRINCIPAL);
  });

  it('falls back to the request headers when auth.key is absent', async () => {
    const socket = fakeSocket({}, { 'x-xenon-api-key': 'boot' });
    expect(await run(socketAuth(resolver), socket)).to.equal(undefined);
    expect(socket.data.principal).to.deep.equal(BOOTSTRAP_PRINCIPAL);
  });

  it('does not use the headers when auth.key is present but wrong or not a string', async () => {
    for (const key of ['wrong', 42, { k: 1 }]) {
      const socket = fakeSocket({ key }, { 'x-xenon-api-key': 'boot' });
      const err = await run(socketAuth(resolver), socket);
      expect(err?.message, String(key)).to.equal('UNAUTHORIZED');
      expect(socket.data.principal).to.equal(undefined);
    }
  });

  it('answers UNAUTHORIZED when the resolver throws', async () => {
    const broken = { resolve: () => Promise.reject(new Error('db down')) } as any;
    const err = await run(socketAuth(broken), fakeSocket({ key: 'boot' }));
    expect(err?.message).to.equal('UNAUTHORIZED');
  });
});

describe('nodeTokenAuth (legacy /nodes namespace)', () => {
  const run2 = (auth: Record<string, unknown>) =>
    new Promise<Error | undefined>((resolve) => nodeTokenAuth('enroll')(fakeSocket(auth), resolve));

  it('admits the node token', async () => {
    expect(await run2({ token: 'enroll' })).to.equal(undefined);
  });

  it('refuses a wrong, differently sized, missing or non-string token', async () => {
    for (const token of ['enrolx', 'e', undefined, 42, { t: 1 }]) {
      expect((await run2({ token }))?.message, String(token)).to.equal('UNAUTHORIZED');
    }
  });
});
