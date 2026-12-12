/**
 * `/xenon/mcp`'s own sign-in (docs/adr/0030, docs/adr/0045), without a database: a 401 names the
 * protected-resource metadata (RFC 9728), an agent's OAuth access token is a caller, and what it
 * sees is cut to its grant's scopes and the person's role.
 */
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import type { Principal } from '../../src/auth/principal';
import { makeMcpRouter } from '../../src/mcp/McpEndpoint';
import { makeMcpTools } from '../../src/mcp/tools';

const ACCESS = 'xoa_' + 'c'.repeat(43);
const RPC = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

function agent(role: Principal['role'], scopes: Principal['scopes']): Principal {
  return {
    orgId: 'org_a',
    actor: { type: 'user', id: 'u1' },
    role,
    platformAdmin: false,
    scopes,
    via: 'oauth',
    grantId: 'g1',
  };
}

function hub(
  opts: { publicUrl?: string; principal?: Principal; reports?: object; apps?: object } = {},
) {
  const resolver = new PrincipalResolver({
    bootstrapKey: 'boot',
    devMode: false,
    oauth: {
      verifyAccessToken: async (t) => (t === ACCESS ? (opts.principal ?? null) : null),
    },
  });
  const app = express();
  app.use(express.json());
  app.use(
    '/xenon/mcp',
    makeMcpRouter({
      resolver,
      hubVersion: 'test',
      publicUrl: opts.publicUrl,
      allowedOrigins: [],
      tools: makeMcpTools({
        db: null,
        sdkLeases: {} as any,
        tokens: {} as any,
        automation: { command: async () => ({ status: 200, body: '{}' }) } as any,
        // Listing never calls a reader, so an empty stand-in is enough.
        reports: opts.reports as any,
        apps: opts.apps as any,
        bootstrapKeySet: true,
        hubVersion: 'test',
      }),
    }),
  );
  return app;
}

const toolNames = (res: request.Response) =>
  (res.body.result.tools as { name: string }[]).map((t) => t.name).sort();

describe('/xenon/mcp sign-in', () => {
  it('answers 401 naming the protected-resource metadata on the public address', async () => {
    const res = await request(hub({ publicUrl: 'https://hub.example.com/somewhere' }))
      .post('/xenon/mcp')
      .set(RPC)
      .send(LIST)
      .expect(401);
    expect(res.headers['www-authenticate']).to.equal(
      'Bearer resource_metadata="https://hub.example.com/.well-known/oauth-protected-resource/xenon/mcp"',
    );
  });

  it("answers 401 naming the request's own origin without a public address", async () => {
    const res = await request(hub()).post('/xenon/mcp').set(RPC).send(LIST).expect(401);
    expect(res.headers['www-authenticate']).to.match(
      /^Bearer resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/xenon\/mcp"$/,
    );
  });

  it('says invalid_token when an unknown, expired or refresh token is sent', async () => {
    for (const token of ['xoa_nope', 'xor_' + 'r'.repeat(43), 'xk_wrong_key']) {
      const res = await request(hub())
        .post('/xenon/mcp')
        .set(RPC)
        .set('Authorization', `Bearer ${token}`)
        .send(LIST)
        .expect(401);
      expect(res.headers['www-authenticate'], token).to.match(
        /^Bearer error="invalid_token", resource_metadata="/,
      );
    }
  });

  it('takes an access token as the caller and lists the tools its scopes allow', async () => {
    const all = await request(
      hub({
        principal: agent('engineer', ['devices:read', 'reservations:own', 'sessions:create']),
      }),
    )
      .post('/xenon/mcp')
      .set(RPC)
      .set('Authorization', `Bearer ${ACCESS}`)
      .send(LIST)
      .expect(200);
    expect(toolNames(all)).to.include.members([
      'xenon_acquire_device',
      'xenon_list_devices',
      'xenon_session_capabilities',
      'xenon_execute_script',
    ]);

    const readOnly = await request(hub({ principal: agent('engineer', ['devices:read']) }))
      .post('/xenon/mcp')
      .set(RPC)
      .set('Authorization', `Bearer ${ACCESS}`)
      .send(LIST)
      .expect(200);
    expect(toolNames(readOnly)).to.deep.equal(['xenon_lab_info', 'xenon_list_devices']);
  });

  it('cuts a grant to the role read now: a viewer keeps only what a viewer has', async () => {
    const res = await request(
      hub({ principal: agent('viewer', ['devices:read', 'reservations:own', 'sessions:create']) }),
    )
      .post('/xenon/mcp')
      .set(RPC)
      .set('Authorization', `Bearer ${ACCESS}`)
      .send(LIST)
      .expect(200);
    expect(toolNames(res)).to.deep.equal(['xenon_lab_info', 'xenon_list_devices']);
  });

  it('lists the run reports only to a grant holding artifacts:read', async () => {
    const list = async (scopes: Principal['scopes']) =>
      toolNames(
        await request(hub({ principal: agent('engineer', scopes), reports: {} }))
          .post('/xenon/mcp')
          .set(RPC)
          .set('Authorization', `Bearer ${ACCESS}`)
          .send(LIST)
          .expect(200),
      );

    expect(await list(['devices:read'])).to.deep.equal(['xenon_lab_info', 'xenon_list_devices']);
    expect(await list(['devices:read', 'artifacts:read'])).to.include.members([
      'xenon_build_report',
      'xenon_session_report',
    ]);
  });

  it('lists the app library only to a grant holding artifacts:read', async () => {
    const list = async (scopes: Principal['scopes']) =>
      toolNames(
        await request(hub({ principal: agent('engineer', scopes), apps: { list: async () => [] } }))
          .post('/xenon/mcp')
          .set(RPC)
          .set('Authorization', `Bearer ${ACCESS}`)
          .send(LIST)
          .expect(200),
      );

    expect(await list(['devices:read', 'sessions:create'])).to.not.include('xenon_list_apps');
    expect(await list(['devices:read', 'sessions:create', 'artifacts:read'])).to.include(
      'xenon_list_apps',
    );
  });
});
