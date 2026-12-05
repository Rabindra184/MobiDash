/**
 * The database-free rules of agent sign-in (docs/adr/0045): PKCE S256, which redirect URIs a
 * client may register and use, which scopes a person may grant, and the discovery documents.
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { ROLE_PERMISSIONS } from '../../src/auth/principal';
import {
  FORBIDDEN_SCHEMES,
  RESOURCE_METADATA_PATH,
  addressPrefix,
  authorizationServerMetadata,
  canonicalResource,
  cleanClientName,
  grantableScopes,
  mcpChallenge,
  offeredScopes,
  pkceMatches,
  protectedResourceMetadata,
  redirectUriMatches,
  redirectUriProblem,
} from '../../src/oauth/rules';

const VERIFIER = 'a'.repeat(43) + '-._~0123456789';
const challengeOf = (v: string) => createHash('sha256').update(v).digest('base64url');

describe('agent sign-in hardening (ADR-0045 review)', () => {
  it('groups addresses by network: IPv4 whole, IPv6 by /64, mapped IPv4 as IPv4', () => {
    expect(addressPrefix('203.0.113.7')).to.equal('203.0.113.7');
    expect(addressPrefix('::ffff:203.0.113.7')).to.equal('203.0.113.7');
    const a = addressPrefix('2001:db8:aa:bb:1:2:3:4');
    expect(a).to.equal('2001:db8:aa:bb::/64');
    expect(addressPrefix('2001:db8:aa:bb:ffff:ffff:ffff:ffff')).to.equal(a);
    expect(addressPrefix('2001:0db8:00aa:00bb::9')).to.equal(a);
    expect(addressPrefix('2001:db8:aa:bc::1')).to.not.equal(a);
    expect(addressPrefix('::1')).to.equal('0:0:0:0::/64');
    expect(addressPrefix('')).to.equal('unknown');
    expect(addressPrefix(undefined)).to.equal('unknown');
  });

  it('matches a loopback redirect by port only: credentials and fragment must be equal', () => {
    const reg = 'http://127.0.0.1/cb';
    expect(redirectUriMatches('http://127.0.0.1:9/cb', reg)).to.equal(true);
    expect(redirectUriMatches('http://a:b@127.0.0.1:9/cb', reg)).to.equal(false);
    expect(redirectUriMatches('http://127.0.0.1:9/cb#x', reg)).to.equal(false);
  });

  it('strips bidi and zero-width characters from a client name and normalises it', () => {
    expect(cleanClientName('Claude‮ edoC')).to.equal('Claude edoC');
    expect(cleanClientName('Cl​aude⁦')).to.equal('Cl aude');
    expect(cleanClientName('Ｃｌａｕｄｅ')).to.equal('Claude');
    expect(cleanClientName('​‮')).to.equal('Unnamed agent');
  });
});

describe('agent sign-in rules (ADR-0045)', () => {
  describe('PKCE S256', () => {
    it('accepts the verifier whose SHA-256 is the challenge', () => {
      expect(pkceMatches(VERIFIER, challengeOf(VERIFIER))).to.equal(true);
    });

    it('refuses another verifier, a plain one, and none', () => {
      const challenge = challengeOf(VERIFIER);
      expect(pkceMatches('b'.repeat(43), challenge)).to.equal(false);
      // The "plain" method: the verifier itself as the challenge.
      expect(pkceMatches(VERIFIER, VERIFIER)).to.equal(false);
      expect(pkceMatches(undefined, challenge)).to.equal(false);
      expect(pkceMatches('', challenge)).to.equal(false);
    });

    it('refuses a verifier outside RFC 7636 (too short, too long, other characters)', () => {
      for (const bad of ['a'.repeat(42), 'a'.repeat(129), 'a'.repeat(42) + '!']) {
        expect(pkceMatches(bad, challengeOf(bad)), bad.slice(-3)).to.equal(false);
      }
    });
  });

  describe('redirect URIs', () => {
    it('allows https with a host and plain http on loopback only', () => {
      for (const ok of [
        'https://agent.example.com/callback',
        'http://127.0.0.1:33418/callback',
        'http://localhost:8080/cb',
        'http://[::1]:9000/cb',
      ]) {
        expect(redirectUriProblem(ok), ok).to.equal(null);
      }
    });

    it('refuses plain http elsewhere, custom schemes and the banned ones', () => {
      expect(redirectUriProblem('http://agent.example.com/cb')).to.match(/plain http/);
      expect(redirectUriProblem('cursor://anysphere.cursor-retrieval/oauth')).to.match(/https/);
      for (const scheme of FORBIDDEN_SCHEMES) {
        expect(redirectUriProblem(`${scheme}:alert(1)`), scheme).to.not.equal(null);
      }
      expect(redirectUriProblem('javascript:alert(1)')).to.match(/javascript/);
    });

    it('refuses fragments, credentials, junk and overlong values', () => {
      expect(redirectUriProblem('https://a.example/cb#frag')).to.match(/fragment/);
      expect(redirectUriProblem('https://user:pw@a.example/cb')).to.match(/credentials/);
      expect(redirectUriProblem('not a url')).to.match(/not a URL/);
      expect(redirectUriProblem('')).to.match(/empty/);
      expect(redirectUriProblem(42)).to.match(/empty/);
      expect(redirectUriProblem(`https://a.example/${'x'.repeat(2001)}`)).to.match(/too long/);
    });

    it('matches exactly, or on loopback with any port (RFC 8252)', () => {
      expect(redirectUriMatches('https://a.example/cb', 'https://a.example/cb')).to.equal(true);
      expect(redirectUriMatches('https://a.example/cb2', 'https://a.example/cb')).to.equal(false);
      expect(redirectUriMatches('https://a.example:8443/cb', 'https://a.example/cb')).to.equal(
        false,
      );
      expect(redirectUriMatches('http://127.0.0.1:5555/cb', 'http://127.0.0.1:1234/cb')).to.equal(
        true,
      );
      expect(redirectUriMatches('http://127.0.0.1:5555/other', 'http://127.0.0.1/cb')).to.equal(
        false,
      );
      // localhost and 127.0.0.1 are not the same registered host.
      expect(redirectUriMatches('http://localhost:5555/cb', 'http://127.0.0.1/cb')).to.equal(false);
    });
  });

  describe('scopes', () => {
    it('offers every agent scope when none is asked for, and drops unknown ones', () => {
      expect(offeredScopes([])).to.deep.equal([
        'devices:read',
        'reservations:own',
        'sessions:create',
        'artifacts:read',
      ]);
      expect(offeredScopes(['sessions:create', 'members:manage', 'nonsense'])).to.deep.equal([
        'sessions:create',
      ]);
      expect(offeredScopes(['members:manage'])).to.deep.equal([]);
    });

    it("grants the role's permissions among those asked for: role ∩ consented", () => {
      const all = offeredScopes([]);
      expect(grantableScopes('engineer', all)).to.deep.equal(all);
      expect(grantableScopes('viewer', all)).to.deep.equal(['devices:read', 'artifacts:read']);
      expect(grantableScopes('engineer', ['devices:read'])).to.deep.equal(['devices:read']);
      expect(grantableScopes('viewer', ['sessions:create'])).to.deep.equal([]);
    });

    it('grants artifacts:read to an agent only when the role holds it', () => {
      expect(grantableScopes('viewer', ['artifacts:read'])).to.deep.equal(['artifacts:read']);
      expect(grantableScopes('engineer', ['artifacts:read'])).to.deep.equal(['artifacts:read']);
      expect(offeredScopes([])).to.include('artifacts:read');
    });

    it('never grants an admin permission, whatever is asked and whoever consents', () => {
      for (const role of ['org_admin', 'platform_admin'] as const) {
        const granted = grantableScopes(role, ROLE_PERMISSIONS[role]);
        expect(granted).to.deep.equal([
          'devices:read',
          'reservations:own',
          'sessions:create',
          'artifacts:read',
        ]);
      }
    });
  });

  describe('discovery', () => {
    const origin = 'https://hub.example.com';

    it('describes /xenon/mcp as a protected resource (RFC 9728)', () => {
      expect(protectedResourceMetadata(origin)).to.deep.equal({
        resource: 'https://hub.example.com/xenon/mcp',
        authorization_servers: [origin],
        scopes_supported: ['devices:read', 'reservations:own', 'sessions:create', 'artifacts:read'],
        bearer_methods_supported: ['header'],
        resource_name: 'Xenon',
      });
    });

    it('describes the authorization server (RFC 8414): PKCE S256, public clients only', () => {
      const doc = authorizationServerMetadata(origin);
      expect(doc.issuer).to.equal(origin);
      expect(doc.authorization_endpoint).to.equal(`${origin}/xenon/api/v1/oauth/authorize`);
      expect(doc.token_endpoint).to.equal(`${origin}/xenon/api/v1/oauth/token`);
      expect(doc.registration_endpoint).to.equal(`${origin}/xenon/api/v1/oauth/register`);
      expect(doc.revocation_endpoint).to.equal(`${origin}/xenon/api/v1/oauth/revoke`);
      expect(doc.code_challenge_methods_supported).to.deep.equal(['S256']);
      expect(doc.token_endpoint_auth_methods_supported).to.deep.equal(['none']);
      expect(doc.grant_types_supported).to.deep.equal(['authorization_code', 'refresh_token']);
      expect(doc.client_id_metadata_document_supported).to.equal(false);
    });

    it('names the metadata in the 401 challenge, with invalid_token when one was sent', () => {
      expect(mcpChallenge(origin, false)).to.equal(
        `Bearer resource_metadata="${origin}${RESOURCE_METADATA_PATH}"`,
      );
      expect(mcpChallenge(origin, true)).to.equal(
        `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/xenon/mcp"`,
      );
    });

    it('compares resources without a trailing slash or fragment', () => {
      expect(canonicalResource('https://h.example/xenon/mcp/')).to.equal(
        'https://h.example/xenon/mcp',
      );
      expect(canonicalResource('https://h.example/xenon/mcp#x')).to.equal(
        'https://h.example/xenon/mcp',
      );
      expect(canonicalResource('nope')).to.equal(null);
    });
  });

  it('cleans a client name for the consent page', () => {
    expect(cleanClientName('Claude\u0000 Code\n')).to.equal('Claude Code');
    expect(cleanClientName('')).to.equal('Unnamed agent');
    expect(cleanClientName(undefined)).to.equal('Unnamed agent');
    expect(cleanClientName('x'.repeat(300))).to.have.length(100);
  });
});
