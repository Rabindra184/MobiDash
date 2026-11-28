import { createHash, randomBytes } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from 'jose';
import type { JWK, JWTVerifyGetKey, KeyLike } from 'jose';

export const FAKE_CLIENT_ID = 'fake-client-id';

export interface IssueOptions {
  /** Overrides; each defaults to what a real Entra v2 token for this tenant carries. */
  issuer?: string;
  audience?: string;
  /** Seconds since the epoch. */
  expiresAt?: number;
  issuedAt?: number;
  /** Leave the claim out of the token. */
  omit?: Array<'exp' | 'iat'>;
  /** Sign with a key the JWKS does not publish. */
  signWithOtherKey?: boolean;
}

/** What `/authorize` bound an authorization code to. */
interface IssuedCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  used: boolean;
}

/**
 * A stand-in for Microsoft Entra: JWKS, discovery and a token endpoint on 127.0.0.1. Tokens carry
 * the issuer a real v2 token has (`https://login.microsoftonline.com/<tid>/v2.0`), because the
 * code under test fixes the issuer; only the endpoints it calls move to this server.
 *
 * Its token endpoint is as strict as Entra's: a code is the one `authorize` handed out, redeemed
 * once, by the client it was issued to with that client's secret, with the same `redirect_uri`,
 * and with the PKCE verifier whose S256 is the challenge `/authorize` received.
 */
export class FakeEntra {
  readonly tenantId = '11111111-2222-3333-4444-555555555555';
  /** What the next token-endpoint call answers with as `id_token`. */
  nextIdToken: string | null = null;
  /** The last form body the token endpoint received, for assertions. */
  lastTokenRequest: URLSearchParams | null = null;
  /** The secret of the app registration; a token request with any other is `invalid_client`. */
  clientSecret: string | null = null;
  private readonly codes = new Map<string, IssuedCode>();
  private server: http.Server | null = null;
  private privateKey!: KeyLike;
  private otherKey!: KeyLike;
  private publicJwk!: JWK;
  private readonly kid = 'fake-kid-1';

  async start(): Promise<{ baseUrl: string }> {
    const pair = await generateKeyPair('RS256');
    this.privateKey = pair.privateKey;
    this.otherKey = (await generateKeyPair('RS256')).privateKey;
    this.publicJwk = { ...(await exportJWK(pair.publicKey)), kid: this.kid, alg: 'RS256' };
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.server.unref();
    return { baseUrl: `http://127.0.0.1:${(this.server.address() as AddressInfo).port}` };
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }

  async publicKey(): Promise<KeyLike> {
    return (await import('jose')).importJWK(this.publicJwk, 'RS256') as Promise<KeyLike>;
  }

  /** The key set a verifier would fetch, without a network round trip. */
  jwks(): JWTVerifyGetKey {
    return createLocalJWKSet({ keys: [this.publicJwk] });
  }

  /**
   * What Entra's `/authorize` does once the person signed in: reads the Hub's authorize URL and
   * returns a fresh code bound to its client, redirect URI and PKCE challenge.
   */
  authorize(redirectUrl: string): string {
    const q = new URL(redirectUrl).searchParams;
    if (q.get('code_challenge_method') !== 'S256') throw new Error('authorize: S256 only');
    return this.issueCode({
      clientId: q.get('client_id') ?? '',
      redirectUri: q.get('redirect_uri') ?? '',
      challenge: q.get('code_challenge') ?? '',
    });
  }

  /** A code as `/authorize` would bind it, for tests that call the token endpoint directly. */
  issueCode(a: { clientId: string; redirectUri: string; challenge: string }): string {
    const code = `code-${randomBytes(12).toString('hex')}`;
    this.codes.set(code, { ...a, used: false });
    return code;
  }

  async issue(claims: Record<string, unknown>, opts: IssueOptions = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const jwt = new SignJWT({ tid: this.tenantId, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: this.kid })
      .setIssuer(opts.issuer ?? `https://login.microsoftonline.com/${this.tenantId}/v2.0`)
      .setAudience(opts.audience ?? FAKE_CLIENT_ID);
    if (!opts.omit?.includes('iat')) jwt.setIssuedAt(opts.issuedAt ?? now);
    if (!opts.omit?.includes('exp')) jwt.setExpirationTime(opts.expiresAt ?? now + 3600);
    return jwt.sign(opts.signWithOtherKey ? this.otherKey : this.privateKey);
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url ?? '';
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url === `/${this.tenantId}/discovery/v2.0/keys`)
      return json(200, { keys: [this.publicJwk] });
    if (url === `/${this.tenantId}/v2.0/.well-known/openid-configuration`) {
      return json(200, {
        issuer: `https://login.microsoftonline.com/${this.tenantId}/v2.0`,
        jwks_uri: `/${this.tenantId}/discovery/v2.0/keys`,
      });
    }
    if (req.method === 'POST' && url === `/${this.tenantId}/oauth2/v2.0/token`) {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        this.lastTokenRequest = form;
        const refused = this.refuse(form);
        if (refused) return json(refused.status, { error: refused.error });
        if (!this.nextIdToken) return json(400, { error: 'invalid_grant' });
        this.codes.get(form.get('code')!)!.used = true;
        json(200, { token_type: 'Bearer', id_token: this.nextIdToken });
      });
      return;
    }
    json(404, { error: 'not_found' });
  }

  /** Why Entra would refuse this token request, or null. */
  private refuse(form: URLSearchParams): { status: number; error: string } | null {
    if (form.get('grant_type') !== 'authorization_code') {
      return { status: 400, error: 'unsupported_grant_type' };
    }
    const issued = this.codes.get(form.get('code') ?? '');
    if (!issued || issued.clientId !== form.get('client_id')) {
      return { status: 400, error: 'invalid_grant' };
    }
    if (this.clientSecret === null || form.get('client_secret') !== this.clientSecret) {
      return { status: 401, error: 'invalid_client' };
    }
    if (issued.used) return { status: 400, error: 'invalid_grant' };
    if (issued.redirectUri !== form.get('redirect_uri')) {
      return { status: 400, error: 'invalid_grant' };
    }
    const verifier = form.get('code_verifier') ?? '';
    const s256 = createHash('sha256').update(verifier).digest('base64url');
    if (!verifier || s256 !== issued.challenge) return { status: 400, error: 'invalid_grant' };
    return null;
  }
}
