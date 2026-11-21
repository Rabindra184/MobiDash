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

describe('socketAuth Origin check for cookie sign-ins', () => {
  const cookiePrincipal = { ...BOOTSTRAP_PRINCIPAL, via: 'cookie' as const, sessionId: 's1' };
  const resolver = new PrincipalResolver({
    bootstrapKey: 'boot',
    devMode: false,
    sessions: { verify: async (t) => (t === 'good' ? cookiePrincipal : null) },
  });
  const mw = socketAuth(resolver, { allowedOrigins: ['https://dash.example'] });
  const sock = (headers: Record<string, string>, transport = 'websocket') => {
    const s = fakeSocket({}, { host: 'hub:4723', ...headers });
    s.conn = { transport: { name: transport } };
    return s;
  };

  it('refuses a cookie handshake from a foreign Origin', async () => {
    const s = sock({ cookie: 'xenon_session=good', origin: 'https://evil.example' });
    expect((await run(mw, s))?.message).to.equal('FORBIDDEN_ORIGIN');
    expect(s.data.principal).to.equal(undefined);
  });

  it("admits a cookie handshake from the Hub's own origin or an allowed one", async () => {
    for (const origin of ['http://hub:4723', 'https://dash.example']) {
      const s = sock({ cookie: 'xenon_session=good', origin });
      expect(await run(mw, s), origin).to.equal(undefined);
      expect(s.data.principal).to.deep.equal(cookiePrincipal);
    }
  });

  it('refuses a cookie WebSocket handshake with no Origin; allows a polling one', async () => {
    expect((await run(mw, sock({ cookie: 'xenon_session=good' })))?.message).to.equal(
      'FORBIDDEN_ORIGIN',
    );
    expect(await run(mw, sock({ cookie: 'xenon_session=good' }, 'polling'))).to.equal(undefined);
  });

  it('does not check the Origin of a key handshake', async () => {
    const s = sock({ 'x-xenon-api-key': 'boot', origin: 'https://evil.example' });
    expect(await run(mw, s)).to.equal(undefined);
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
