import { createHash, createSecretKey, randomBytes } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { JWK, KeyLike } from 'jose';

export const OIDC_CLIENT_ID = 'oidc-client-id';
export const OIDC_CLIENT_SECRET = 'oidc-client-secret-value-9876';

export interface OidcIssueOptions {
  issuer?: string;
  audience?: string | string[];
  azp?: string;
  expiresAt?: number;
  issuedAt?: number;
  omit?: Array<'exp' | 'iat' | 'sub'>;
  /** Sign with a key the JWKS does not publish. */
  signWithOtherKey?: boolean;
  /** `alg: none`, unsigned. */
  unsigned?: boolean;
  /** HS256 with the client secret as the key (a classic confusion). */
  hmacWithClientSecret?: boolean;
}

/**
 * A generic OpenID Connect provider (ADR-0054) on 127.0.0.1, as Okta or Keycloak would answer:
 * discovery at `<issuer>/.well-known/openid-configuration`, a JWKS and a token endpoint as strict
 * as a real one (the code it issued, once, its client and secret, the same redirect URI, the PKCE
 * verifier). Its issuer is its own address, so the Hub reaches it only with
 * `XENON_SSO_ALLOW_PRIVATE`.
 */
export class FakeOidc {
  /** What the next token-endpoint call answers with as `id_token`. */
  nextIdToken: string | null = null;
  /** Overrides for the discovery document (a lying issuer, an endpoint elsewhere). */
  discoveryOverride: Record<string, unknown> = {};
  /** Answer discovery with a redirect instead. */
  redirectDiscovery = false;
  issuer = '';
  /** Accept only this client authentication method at the token endpoint (null: either). */
  onlyClientAuth: 'basic' | 'post' | null = null;
  /** How the last token request authenticated its client. */
  lastClientAuth: 'basic' | 'post' | 'none' | null = null;
  /** Set to make the token endpoint expect another secret (a rotated one): `invalid_client`. */
  rotatedSecret: string | null = null;
  private readonly codes = new Map<
    string,
    { clientId: string; redirectUri: string; challenge: string; used: boolean }
  >();
  private server: http.Server | null = null;
  private privateKey!: KeyLike;
  private otherKey!: KeyLike;
  private publicJwk!: JWK;
  private kid = 'oidc-kid-1';

  /** The provider rotates its signing key: a new key, published and used from now on. */
  async rotateKey(): Promise<void> {
    const pair = await generateKeyPair('ES256');
    this.privateKey = pair.privateKey;
    this.kid = `oidc-kid-${randomBytes(4).toString('hex')}`;
    this.publicJwk = { ...(await exportJWK(pair.publicKey)), kid: this.kid, alg: 'ES256' };
  }

  async start(): Promise<{ issuer: string }> {
    const pair = await generateKeyPair('ES256');
    this.privateKey = pair.privateKey;
    this.otherKey = (await generateKeyPair('ES256')).privateKey;
    this.publicJwk = { ...(await exportJWK(pair.publicKey)), kid: this.kid, alg: 'ES256' };
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.server.unref();
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/realms/acme`;
    return { issuer: this.issuer };
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }

  /** What `/authorize` does once the person signed in: a code bound to the Hub's request. */
  authorize(redirectUrl: string): { code: string; state: string; nonce: string } {
    const q = new URL(redirectUrl).searchParams;
    if (q.get('code_challenge_method') !== 'S256') throw new Error('authorize: S256 only');
    const code = `code-${randomBytes(12).toString('hex')}`;
    this.codes.set(code, {
      clientId: q.get('client_id') ?? '',
      redirectUri: q.get('redirect_uri') ?? '',
      challenge: q.get('code_challenge') ?? '',
      used: false,
    });
    return { code, state: q.get('state') ?? '', nonce: q.get('nonce') ?? '' };
  }

  async issue(claims: Record<string, unknown>, opts: OidcIssueOptions = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const body: Record<string, unknown> = { ...claims };
    if (opts.azp) body.azp = opts.azp;
    if (opts.unsigned) {
      const payload = {
        iss: opts.issuer ?? this.issuer,
        aud: opts.audience ?? OIDC_CLIENT_ID,
        iat: now,
        exp: now + 3600,
        ...body,
      };
      const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      return `${enc({ alg: 'none', typ: 'JWT' })}.${enc(payload)}.`;
    }
    const jwt = new SignJWT(body)
      .setProtectedHeader(
        opts.hmacWithClientSecret ? { alg: 'HS256' } : { alg: 'ES256', kid: this.kid },
      )
      .setIssuer(opts.issuer ?? this.issuer)
      .setAudience(opts.audience ?? OIDC_CLIENT_ID);
    if (!opts.omit?.includes('iat')) jwt.setIssuedAt(opts.issuedAt ?? now);
    if (!opts.omit?.includes('exp')) jwt.setExpirationTime(opts.expiresAt ?? now + 3600);
    if (opts.hmacWithClientSecret) {
      return jwt.sign(createSecretKey(Buffer.from(OIDC_CLIENT_SECRET)));
    }
    return jwt.sign(opts.signWithOtherKey ? this.otherKey : this.privateKey);
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const base = new URL(this.issuer).pathname;
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (path === `${base}/.well-known/openid-configuration`) {
      if (this.redirectDiscovery) {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
        return;
      }
      return json(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/protocol/openid-connect/auth`,
        token_endpoint: `${this.issuer}/protocol/openid-connect/token`,
        jwks_uri: `${this.issuer}/protocol/openid-connect/certs`,
        ...this.discoveryOverride,
      });
    }
    if (path === `${base}/protocol/openid-connect/certs`)
      return json(200, { keys: [this.publicJwk] });
    if (req.method === 'POST' && path === `${base}/protocol/openid-connect/token`) {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        // client_secret_basic, as Okta and Ping are set up by default.
        const basic = /^Basic (.+)$/.exec(String(req.headers.authorization ?? ''));
        const [id, secret] = basic
          ? Buffer.from(basic[1], 'base64').toString('utf8').split(':').map(decodeURIComponent)
          : [form.get('client_id') ?? '', form.get('client_secret') ?? ''];
        const method = basic ? 'basic' : form.has('client_secret') ? 'post' : 'none';
        this.lastClientAuth = method;
        // A registration allowing one method only refuses the other, before the code is looked at.
        if (this.onlyClientAuth && method !== this.onlyClientAuth) {
          return json(401, { error: 'invalid_client' });
        }
        const issued = this.codes.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        const s256 = createHash('sha256').update(verifier).digest('base64url');
        if (
          form.get('grant_type') !== 'authorization_code' ||
          !issued ||
          issued.used ||
          issued.clientId !== id ||
          secret !== (this.rotatedSecret ?? OIDC_CLIENT_SECRET) ||
          issued.redirectUri !== form.get('redirect_uri') ||
          issued.challenge !== s256
        ) {
          return json(400, { error: 'invalid_grant' });
        }
        if (!this.nextIdToken) return json(400, { error: 'invalid_grant' });
        issued.used = true;
        json(200, { token_type: 'Bearer', id_token: this.nextIdToken });
      });
      return;
    }
    json(404, { error: 'not_found' });
  }
}
