import { createHash, timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { OAUTH_SCOPES, ROLE_PERMISSIONS, type Permission, type Role } from '../auth/principal';

/**
 * The rules of agent sign-in (docs/adr/0045) that need no database: which redirect URIs a client
 * may register, PKCE S256, which scopes a person may grant, and where this Hub's discovery
 * documents say things are. Ported from the Xenon plugin's `services/oauth/*`, narrowed to https
 * and loopback redirects.
 */

export const MAX_REDIRECT_URIS = 10;
export const MAX_REDIRECT_URI_LENGTH = 2000;
const MAX_NAME_LENGTH = 100;
export const UNNAMED_CLIENT = 'Unnamed agent';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Schemes no redirect may use, named so the refusal says why. Only https and loopback http are
 * accepted at all, so these are refused either way; the list is the plugin's, kept for the message.
 */
export const FORBIDDEN_SCHEMES = new Set([
  'javascript',
  'data',
  'vbscript',
  'file',
  'blob',
  'about',
  'filesystem',
  'view-source',
  'ws',
  'wss',
  'ftp',
  'mailto',
  'tel',
  'sms',
  'chrome',
  'chrome-extension',
  'moz-extension',
  'intent',
]);

/**
 * Why a redirect URI cannot be registered, or null when it can: any `https` URL with a host, or
 * plain `http` on a loopback host (`127.0.0.1`, `[::1]`, `localhost`, any port). Never a fragment
 * or credentials. Custom app schemes (`cursor://…`) are refused: the Hub cannot tell which app owns
 * one, and every MCP client it serves today listens on loopback.
 */
export function redirectUriProblem(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return 'is empty';
  if (raw.length > MAX_REDIRECT_URI_LENGTH) return 'is too long';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'is not a URL';
  }
  if (raw.includes('#')) return 'has a fragment';
  if (url.username || url.password) return 'carries credentials';
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (FORBIDDEN_SCHEMES.has(scheme)) return `uses the ${scheme}: scheme`;
  if (scheme === 'https') return url.hostname ? null : 'has no host';
  if (scheme === 'http') {
    return LOOPBACK_HOSTS.has(url.hostname)
      ? null
      : 'uses plain http, which is allowed only for 127.0.0.1, [::1] or localhost';
  }
  return 'must use https, or http on 127.0.0.1, [::1] or localhost';
}

/**
 * Whether `requested` names the registered redirect URI `registered`: exactly, or on a loopback
 * host with any port (RFC 8252 §7.3), everything else equal. The SDK's rule.
 */
export function redirectUriMatches(requested: string, registered: string): boolean {
  if (requested === registered) return true;
  let req: URL;
  let reg: URL;
  try {
    req = new URL(requested);
    reg = new URL(registered);
  } catch {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(req.hostname) || !LOOPBACK_HOSTS.has(reg.hostname)) return false;
  // Only the port may differ; everything else, credentials and fragment included, exactly.
  return (
    req.protocol === reg.protocol &&
    req.username === reg.username &&
    req.password === reg.password &&
    req.hostname === reg.hostname &&
    req.pathname === reg.pathname &&
    req.search === reg.search &&
    req.hash === reg.hash
  );
}

/**
 * A client's name as shown on the consent page: NFKC-normalised, control and format characters
 * (bidi overrides, zero-width) gone, spaces collapsed, at most 100 characters. The name is the
 * client's own claim; the page says so.
 */
export function cleanClientName(name: unknown): string {
  const text =
    typeof name === 'string'
      ? name
          .normalize('NFKC')
          .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
          .replace(/\s+/gu, ' ')
          .trim()
      : '';
  return text.slice(0, MAX_NAME_LENGTH).trim() || UNNAMED_CLIENT;
}

/**
 * The network a request comes from, for limits on anonymous writes: an IPv4 address whole, an
 * IPv6 address by its /64 (one host usually holds a whole /64), an IPv4-mapped IPv6 address as
 * IPv4. Unreadable input is its own key.
 */
export function addressPrefix(ip: string | null | undefined): string {
  const raw = (ip ?? '').trim().toLowerCase();
  if (!raw) return 'unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(raw);
  if (mapped) return mapped[1];
  if (!raw.includes(':')) return raw;
  const bare = raw.split('%')[0];
  const [head, tail = ''] = bare.split('::');
  const left = head ? head.split(':') : [];
  const right = bare.includes('::') ? (tail ? tail.split(':') : []) : [];
  const groups = bare.includes('::')
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left;
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return raw;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/** An S256 challenge: base64url of a SHA-256, 43 characters. */
export const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** A PKCE verifier (RFC 7636 §4.1): 43 to 128 unreserved characters. */
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

/** True when `verifier` hashes (S256) to `challenge`; constant time. */
export function pkceMatches(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || !VERIFIER.test(verifier)) return false;
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

/**
 * The scopes asked for that the Hub offers (`OAUTH_SCOPES`); every offered scope when none was
 * asked for. Unknown scopes are dropped, so an agent asking for more than the Hub lists still
 * gets what it can.
 */
export function offeredScopes(requested: readonly string[]): Permission[] {
  const asked = requested.filter(Boolean);
  if (asked.length === 0) return [...OAUTH_SCOPES];
  return OAUTH_SCOPES.filter((s) => asked.includes(s));
}

/**
 * What a person of `role` may grant out of `scopes`: their role's permissions, among the scopes
 * offered. Role ∩ consented, never an admin permission (`OAUTH_SCOPES` holds none).
 */
export function grantableScopes(role: Role, scopes: readonly string[]): Permission[] {
  const held = ROLE_PERMISSIONS[role] ?? [];
  return OAUTH_SCOPES.filter((s) => scopes.includes(s) && held.includes(s));
}

/** Where agent sign-in is, under the Hub's origin. */
export const OAUTH_BASE = '/xenon/api/v1/oauth';
export const MCP_PATH = '/xenon/mcp';
export const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';
export const RESOURCE_METADATA_PATH = `${PROTECTED_RESOURCE_PATH}${MCP_PATH}`;
export const AUTHORIZATION_SERVER_PATH = '/.well-known/oauth-authorization-server';

function originOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** This Hub's origin as agents should reach it: XENON_PUBLIC_URL's, else the request's. */
export function hubOrigin(req: Request, publicUrl: string | null | undefined): string {
  return originOf(publicUrl) ?? `${req.protocol}://${req.get('host') ?? 'localhost'}`;
}

/** The MCP endpoint's URL: the OAuth resource every token is for. */
export function mcpResourceUrl(origin: string): string {
  return `${origin}${MCP_PATH}`;
}

/** A resource URL as compared: parsed, no fragment, no trailing slash. */
export function canonicalResource(value: string): string | null {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.href.replace(/\/$/, '');
  } catch {
    return null;
  }
}

/** The `WWW-Authenticate` of a 401 from `/xenon/mcp` (RFC 9728 §5.1). */
export function mcpChallenge(origin: string, invalidToken: boolean): string {
  const params = [
    ...(invalidToken ? ['error="invalid_token"'] : []),
    `resource_metadata="${origin}${RESOURCE_METADATA_PATH}"`,
  ];
  return `Bearer ${params.join(', ')}`;
}

/** The protected-resource metadata of `/xenon/mcp` (RFC 9728). */
export function protectedResourceMetadata(origin: string) {
  return {
    resource: mcpResourceUrl(origin),
    authorization_servers: [origin],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Xenon',
  };
}

/**
 * The authorization-server metadata (RFC 8414). Written here, not with the SDK's
 * `createOAuthMetadata`, which refuses a plain-http issuer other than localhost: labs run
 * `http://lab-mac:4723`.
 */
export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}${OAUTH_BASE}/authorize`,
    token_endpoint: `${origin}${OAUTH_BASE}/token`,
    registration_endpoint: `${origin}${OAUTH_BASE}/register`,
    revocation_endpoint: `${origin}${OAUTH_BASE}/revoke`,
    scopes_supported: [...OAUTH_SCOPES],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: false,
  };
}
