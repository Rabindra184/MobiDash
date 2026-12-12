import { Router } from 'express';
import { PUBLIC_HTTPS_SETTING } from '../http/enforceHttps';
import type { CookieOptions, NextFunction, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { SESSION_COOKIE } from '../auth/credentials';
import { LoginRateLimiter } from '../auth/LoginRateLimiter';
// Brings in the `req.principal` augmentation when this file is compiled on its own.
import type {} from '../auth/middleware';
import {
  checkPasswordPolicy,
  hashPassword,
  normalizeEmail,
  verifyPassword,
} from '../auth/passwords';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { randomToken } from '../auth/secrets';
import { UserService, type MembershipRole } from '../auth/UserService';
import { isSsoManaged, localPasswordsAllowed } from '../sso/localPasswords';
import type { UserTokenService } from '../auth/UserTokenService';
import type { LinkMailer } from '../auth/LinkMailer';
import type { UserSessionService } from '../auth/UserSessionService';
import {
  MfaUnavailableError,
  type FirstFactor,
  type MfaService,
  type SecondFactorUsed,
} from '../auth/MfaService';
import { SecretsError } from '../ai/secrets';
import { clientAddressOf, type IpPolicy } from '../auth/ipAllowlist';

const log = createLogger('AuthRouter');

export const LOGIN_FAILED = 'Invalid email or password';

export interface AuthRouterDeps {
  db: any;
  sessions: UserSessionService;
  /** The Hub's user service, whose revocation hook ends live connections; built on `db` if absent. */
  users?: UserService;
  limiter: LoginRateLimiter;
  /** Where the one-time plain-HTTP warning goes; the logger by default (tests capture it). */
  warn?: (message: string) => void;
  /** Builds the dummy hash for unknown emails; a fresh random password hashed by default. */
  dummyHash?: () => Promise<string>;
  /** Told the sign-in session a logout ended; the Hub closes its live event streams at once. */
  onLogout?: (sessionId: string) => void;
  /** Second factors (ADR-0052); without it no sign-in asks for one. */
  mfa?: MfaService;
  /** Counts wrong second-factor codes per user (`mfa:<userId>`); separate from `limiter`. */
  mfaLimiter?: LoginRateLimiter;
  /** IP allowlists (ADR-0053): a sign-in lands only in an organisation that allows its address. */
  ipPolicy?: IpPolicy;
}

/**
 * Express's `trust proxy` value for XENON_TRUST_PROXY. One hop: `req.ip` is the address the
 * nearest proxy appended to X-Forwarded-For, not whatever the client put first.
 */
export function trustProxySetting(trustProxy: boolean): number | false {
  return trustProxy ? 1 : false;
}

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * `Secure` follows the connection: set when the request is HTTPS (a TLS socket, or
 * `X-Forwarded-Proto: https` when `trust proxy` is on, which Express folds into `req.secure`).
 * An https XENON_PUBLIC_URL forces it. Plain HTTP on any host otherwise gets no Secure flag, so a Hub without TLS can still sign people in.
 */
export function cookieIsSecure(req: Request): boolean {
  // An https public URL makes every cookie Secure even when the proxy drops X-Forwarded-Proto
  // (server.ts sets it); http://localhost development keeps the connection rule.
  return req.secure === true || req.app?.get?.(PUBLIC_HTTPS_SETTING) === true;
}

export function cookieOptions(req: Request): CookieOptions {
  // Path=/ so the cookie also reaches /wd/hub, outside /xenon/api.
  return { httpOnly: true, sameSite: 'lax', path: '/', secure: cookieIsSecure(req) };
}

/** The client's address: the socket's, or X-Forwarded-For's only when `trust proxy` is on. */
export function clientIp(req: Request): string {
  return req.ip ?? req.socket?.remoteAddress ?? '';
}

function isLoopback(ip: string): boolean {
  return ip === '::1' || /^(::ffff:)?127\./.test(ip);
}

function wrap(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch((err: Error) => {
      // The message and the route pattern only: never the body (passwords) or the concrete path.
      log.error(`${req.method} ${req.baseUrl}${req.route?.path ?? ''} failed: ${err?.message}`);
      if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      else next(err);
    });
  };
}

/**
 * Used when the dummy hash could not be built: a real scrypt hash (same parameters) of a random
 * password that was discarded, so verifying against it costs the same and never matches.
 */
const FALLBACK_DUMMY_HASH =
  'scrypt$32768$8$1$8xpemZlus2tur+pPmi4igg==$33NsCn3J0Tczzwm18AAL/dnlUozpotg1xmWL17ObTsFu1ezYsFBAzhh33CSmESnFLshDlmUj2qgCy3gnHzEaOQ==';

/**
 * The hash an unknown email is verified against, so it costs as much as a wrong password. Built
 * when the router is built (the first unknown email must not pay for a second scrypt), and never
 * fails: a failed build is not cached (the next need retries) and falls back to a fixed hash.
 */
function dummyHashSource(build: () => Promise<string>): () => Promise<string> {
  let pending: Promise<string> | null = null;
  const get = (): Promise<string> => {
    // Promise.resolve().then: a factory that throws synchronously is a failed build too.
    pending ??= Promise.resolve()
      .then(build)
      .catch((err: Error) => {
        pending = null;
        log.warn(`Could not build the sign-in dummy hash: ${err?.message}`);
        return FALLBACK_DUMMY_HASH;
      });
    return pending;
  };
  void get();
  return get;
}

/** The user's organisations, sorted by name then id; a platform admin without any gets Default. */
export async function organizationsOf(
  db: any,
  user: { id: string; platformAdmin: boolean },
): Promise<{ id: string; name: string; role: string }[]> {
  const memberships = await db.membership.findMany({
    where: { userId: user.id },
    include: { organization: true },
  });
  const orgs = memberships
    .map((m: any) => ({ id: m.organizationId, name: m.organization.name, role: m.role }))
    .sort((a: any, b: any) =>
      a.name === b.name ? (a.id < b.id ? -1 : 1) : a.name < b.name ? -1 : 1,
    );
  if (orgs.length === 0 && user.platformAdmin) {
    const org = await db.organization.findUnique({ where: { id: DEFAULT_ORG_ID } });
    if (org) orgs.push({ id: org.id, name: org.name, role: 'org_admin' });
  }
  return orgs;
}

/**
 * The user's organisations a password (or invitation) sign-in may enter: those whose SSO leaves
 * local passwords on, and those where the user is break-glass. `all` is every one of theirs.
 */
async function passwordOrganizationsOf(
  db: any,
  users: UserService,
  user: { id: string; platformAdmin: boolean },
): Promise<{
  all: { id: string; name: string; role: string }[];
  allowed: { id: string; name: string; role: string }[];
  breakGlassIn: string[];
}> {
  const all = await organizationsOf(db, user);
  const { allowed, breakGlassIn } = await users.passwordOrganizations(user.id, all);
  return { all, allowed, breakGlassIn };
}

/**
 * Leaves out the organisations whose IP allowlist refuses the request's address (ADR-0053): a
 * session landing there could make no request at all. `refused` when that leaves none.
 */
async function reachableFrom<T extends { allowed: { id: string }[]; breakGlassIn: string[] }>(
  ipPolicy: IpPolicy | undefined,
  req: Request,
  orgs: T,
): Promise<T & { refused: boolean }> {
  if (!ipPolicy || orgs.allowed.length === 0) return { ...orgs, refused: false };
  const address = clientAddressOf(req);
  const allowed: typeof orgs.allowed = [];
  for (const o of orgs.allowed) if (await ipPolicy.allows(o.id, address)) allowed.push(o);
  const ids = new Set(allowed.map((o) => o.id));
  return {
    ...orgs,
    allowed,
    breakGlassIn: orgs.breakGlassIn.filter((id) => ids.has(id)),
    refused: allowed.length === 0,
  };
}

/** The password was right, so saying why is no leak; never 401 (the page would loop). */
function refuseAddress(res: Response): void {
  res.status(403).json({
    error: 'ip_not_allowed',
    message: 'Your organisation does not allow sign-in from this network address',
  });
}

/** Starts a browser session for the user: cookie plus the sign-in response body. */
async function signIn(
  db: any,
  sessions: UserSessionService,
  req: Request,
  res: Response,
  user: { id: string; email: string; name: string },
  organizations: { id: string; name: string; role: string }[],
  method: FirstFactor = 'password',
  second?: { used: SecondFactorUsed; recoveryCodes?: string[] },
): Promise<void> {
  const session = await sessions.create(user.id, organizations[0].id, {
    userAgent: first(req.headers['user-agent']),
    ip: clientIp(req),
    method,
    ...(second ? { mfa: second.used } : {}),
  });
  await db.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  res.cookie(SESSION_COOKIE, session.token, {
    ...cookieOptions(req),
    expires: session.expiresAt,
  });
  res.json({
    user: { id: user.id, email: user.email, name: user.name },
    organizations,
    csrfToken: session.csrfToken,
    // Shown once, after enrolling at sign-in; never stored in the clear.
    ...(second?.recoveryCodes ? { recoveryCodes: second.recoveryCodes } : {}),
  });
}

/**
 * Finishes a first factor that passed (a password, an invitation): a session when nothing more
 * is needed, else a second-step challenge in the body and no session (ADR-0052). The challenge is
 * `verify` for someone with a factor and `enroll` when an organisation the sign-in may land in
 * requires one they lack.
 */
async function completeFirstFactor(
  deps: { db: any; sessions: UserSessionService; users: UserService; mfa?: MfaService },
  req: Request,
  res: Response,
  user: { id: string; email: string; name: string },
  orgs: { allowed: { id: string; name: string; role: string }[]; breakGlassIn: string[] },
  method: FirstFactor,
): Promise<void> {
  const { mfa } = deps;
  const kind = mfa
    ? await mfa.secondStepFor(
        user.id,
        orgs.allowed.map((o) => o.id),
      )
    : null;
  if (mfa && kind) {
    if (!mfa.available) {
      res.status(503).json({
        error: 'mfa_unavailable',
        message: 'Two-step sign-in is needed but this Hub cannot check it (XENON_SECRETS_KEY)',
      });
      return;
    }
    const c = await mfa.issueChallenge(user.id, kind, method);
    res.json({ mfa: { challenge: c.token, kind, expiresAt: c.expiresAt.toISOString() } });
    return;
  }
  await signIn(deps.db, deps.sessions, req, res, user, orgs.allowed, method);
  await deps.users.recordBreakGlassSignIn(user.id, orgs.breakGlassIn, clientIp(req));
}

/** An unknown, used, expired or exhausted challenge: the person signs in again. */
const CHALLENGE_GONE = {
  error: 'mfa_challenge_expired',
  message: 'This sign-in step has expired; sign in again',
};

/**
 * `POST /login`. The only route under /xenon/api reachable without a principal; mount it before
 * the authentication guard. Unknown email, wrong password, disabled user and user without a
 * password all answer the same 401 after the same scrypt work.
 */
export function makeLoginRouter({
  db,
  sessions,
  limiter,
  warn,
  dummyHash,
  users: usersDep,
  mfa,
  mfaLimiter: mfaLimiterDep,
  ipPolicy,
}: AuthRouterDeps): Router {
  const router = Router();
  const dummyPasswordHash = dummyHashSource(dummyHash ?? (() => hashPassword(randomToken())));
  const users = usersDep ?? new UserService(db);
  const warnOnce = warn ?? ((m: string) => log.warn(m));
  let warnedPlainHttp = false;
  const mfaLimiter = mfaLimiterDep ?? new LoginRateLimiter();

  router.post(
    '/login',
    wrap(async (req, res) => {
      const { email, password } = req.body ?? {};
      if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
        res.status(400).json({ error: 'email and password are required' });
        return;
      }
      const ip = clientIp(req);
      const gate = limiter.begin(email, ip);
      if (!gate.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
        res.status(429).json({ error: 'Too many sign-in attempts; try again later' });
        return;
      }

      let user: any;
      let orgs: Awaited<ReturnType<typeof passwordOrganizationsOf>> | undefined;
      try {
        user = await users.verifyCredentials(normalizeEmail(email), password, dummyPasswordHash);
        if (user) {
          orgs = await passwordOrganizationsOf(db, users, user);
          // Every organisation of theirs has SSO with local passwords off and they are break-glass
          // in none: refused exactly like a wrong password, and counted as a failure (a success
          // would clear the count and so say the password was right).
          if (orgs.all.length > 0 && orgs.allowed.length === 0) {
            users.recordLocalPasswordsOff(user.id);
            user = null;
          }
        }
        if (!user) {
          limiter.recordFailure(email, ip);
          res.status(401).json({ error: LOGIN_FAILED });
          return;
        }
        limiter.recordSuccess(email, ip);
      } finally {
        limiter.end(gate.ticket);
      }

      const organizations = orgs!.allowed;
      if (organizations.length === 0) {
        // The password was right, so saying why is no leak.
        res.status(403).json({ error: 'Your account does not belong to any organisation' });
        return;
      }
      if (!req.secure && !isLoopback(ip) && !warnedPlainHttp) {
        warnedPlainHttp = true;
        warnOnce(
          'A sign-in succeeded over plain HTTP from another machine: the session cookie travels ' +
            'unencrypted. Put the Hub behind TLS (and set XENON_TRUST_PROXY if a proxy terminates it).',
        );
      }
      const reachable = await reachableFrom(ipPolicy, req, orgs!);
      if (reachable.refused) return refuseAddress(res);
      await completeFirstFactor(
        { db, sessions, users, mfa },
        req,
        res,
        user,
        reachable,
        'password',
      );
    }),
  );

  /**
   * The second step (ADR-0052): `{challenge, code}` or `{challenge, recoveryCode}`. Each attempt
   * spends one of the challenge's five and counts against the user's own second-factor allowance;
   * a right code is checked again against the account (still active, password unchanged since
   * the first step, an organisation still open to passwords) before the session is made.
   */
  router.post(
    '/login/mfa',
    wrap(async (req, res) => {
      const { challenge, code, recoveryCode } = req.body ?? {};
      if (
        typeof challenge !== 'string' ||
        !challenge ||
        (typeof code !== 'string' && typeof recoveryCode !== 'string')
      ) {
        res.status(400).json({ error: 'challenge and code (or recoveryCode) are required' });
        return;
      }
      if (!mfa) {
        res.status(401).json(CHALLENGE_GONE);
        return;
      }
      const pending = await mfa.peekChallenge(challenge);
      if (!pending) {
        res.status(401).json(CHALLENGE_GONE);
        return;
      }
      const ip = clientIp(req);
      const key = `mfa:${pending.userId}`;
      const gate = mfaLimiter.begin(key, ip);
      if (!gate.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
        res.status(429).json({ error: 'Too many attempts; try again later' });
        return;
      }
      let result: Awaited<ReturnType<MfaService['completeChallenge']>>;
      try {
        result = await mfa.completeChallenge(challenge, {
          ...(typeof code === 'string' ? { code } : {}),
          ...(typeof recoveryCode === 'string' ? { recoveryCode } : {}),
        });
        if (!result.ok) {
          mfaLimiter.recordFailure(key, ip);
          void users.recordForUser(pending.userId, {
            action: 'auth.sign_in',
            target: { type: 'user', id: pending.userId },
            outcome: 'failure',
            reason: 'wrong second factor',
          });
          res.status(401).json({ error: 'Invalid code' });
          return;
        }
        mfaLimiter.recordSuccess(key, ip);
      } catch (err) {
        if (err instanceof SecretsError) {
          res.status(503).json({ error: 'mfa_unavailable', message: err.message });
          return;
        }
        throw err;
      } finally {
        mfaLimiter.end(gate.ticket);
      }

      // The first step was passed up to five minutes ago: check the account again now.
      const user = await db.user.findUnique({ where: { id: result.challenge.userId } });
      const changed =
        user?.passwordChangedAt &&
        user.passwordChangedAt.getTime() > result.challenge.createdAt.getTime();
      if (!user || user.status !== 'active' || changed) {
        res.status(401).json({ error: LOGIN_FAILED });
        return;
      }
      const all = await passwordOrganizationsOf(db, users, user);
      if (all.allowed.length === 0) {
        res.status(401).json({ error: LOGIN_FAILED });
        return;
      }
      const orgs = await reachableFrom(ipPolicy, req, all);
      if (orgs.refused) return refuseAddress(res);
      await signIn(db, sessions, req, res, user, orgs.allowed, result.challenge.method, {
        used: result.used,
        ...(result.recoveryCodes ? { recoveryCodes: result.recoveryCodes } : {}),
      });
      await users.recordBreakGlassSignIn(user.id, orgs.breakGlassIn, ip);
    }),
  );

  /**
   * An enroll challenge's secret, for a person an organisation requires a second factor of and
   * who has none: `{secret, otpauthUrl}`, the same on every ask. Confirmed by `POST /login/mfa`.
   */
  router.post(
    '/login/mfa/enroll',
    wrap(async (req, res) => {
      const { challenge } = req.body ?? {};
      if (typeof challenge !== 'string' || !challenge) {
        res.status(400).json({ error: 'challenge is required' });
        return;
      }
      const pending = mfa ? await mfa.peekChallenge(challenge) : null;
      if (!mfa || !pending || pending.kind !== 'enroll') {
        res.status(401).json(CHALLENGE_GONE);
        return;
      }
      const user = await db.user.findUnique({ where: { id: pending.userId } });
      if (!user || user.status !== 'active') {
        res.status(401).json(CHALLENGE_GONE);
        return;
      }
      try {
        const offer = await mfa.challengeEnrollment(challenge, user.email);
        if (!offer) {
          res.status(401).json(CHALLENGE_GONE);
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json(offer);
      } catch (err) {
        if (err instanceof MfaUnavailableError || err instanceof SecretsError) {
          res.status(503).json({ error: 'mfa_unavailable', message: err.message });
          return;
        }
        throw err;
      }
    }),
  );
  return router;
}

/**
 * `POST /logout` and `POST /password`. Mount behind `requireAuth` and `csrfGuard`, so a cookie
 * caller must send `X-Xenon-CSRF`.
 */
export function makeAuthRouter({
  db,
  sessions,
  limiter,
  users: usersDep,
  onLogout,
}: AuthRouterDeps): Router {
  const router = Router();
  // The default still ends the user's other sign-ins; the Hub passes one that closes sockets too.
  const users =
    usersDep ??
    new UserService(db, {
      onRevoke: (id, _reason, opts) => sessions.revokeAllForUser(id, opts?.exceptSessionId),
    });

  router.post(
    '/logout',
    wrap(async (req, res) => {
      const p = req.principal!;
      if (p.via === 'cookie' && p.sessionId) {
        await sessions.revoke(p.sessionId);
        try {
          onLogout?.(p.sessionId);
        } catch {
          // The session is revoked: its connections end at their re-check instead.
        }
      }
      res.clearCookie(SESSION_COOKIE, cookieOptions(req));
      res.status(204).end();
    }),
  );

  router.post(
    '/password',
    wrap(async (req, res) => {
      const p = req.principal!;
      if (p.actor.type !== 'user') {
        res.status(403).json({ error: 'Only a user can change their password' });
        return;
      }
      const { current, next } = req.body ?? {};
      if (typeof current !== 'string' || typeof next !== 'string') {
        res.status(400).json({ error: 'current and next are required' });
        return;
      }
      const user = await db.user.findUnique({ where: { id: p.actor.id } });
      if (!user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const ip = clientIp(req);
      const gate = limiter.begin(user.email, ip);
      if (!gate.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
        res.status(429).json({ error: 'Too many attempts; try again later' });
        return;
      }
      try {
        // Not 401: the dashboard treats any 401 as "signed out".
        if (!user.passwordHash || !(await verifyPassword(current, user.passwordHash))) {
          limiter.recordFailure(user.email, ip);
          res.status(403).json({ error: 'Current password is incorrect' });
          return;
        }
      } finally {
        limiter.end(gate.ticket);
      }
      const problem = checkPasswordPolicy(next);
      if (problem) {
        res.status(400).json({ error: problem });
        return;
      }
      // Ends the user's other sign-ins and their sockets, keeping this one.
      await users.setPassword(
        user.id,
        next,
        { exceptSessionId: p.via === 'cookie' ? p.sessionId : undefined },
        'change',
      );
      res.status(204).end();
    }),
  );
  return router;
}

export interface TokenRouterDeps {
  db: any;
  sessions: UserSessionService;
  /** The Hub's user service (its revocation hook ends live connections); never built per request. */
  users: UserService;
  tokens: UserTokenService;
  /**
   * The sign-in limiter, the very instance `/login` uses: accept-invite verifies an account's
   * password, so it draws on the same per-email allowance and cannot be used to guess around it.
   */
  accountLimiter: LoginRateLimiter;
  /** Counts failed token attempts per client address; a generous per-address one by default. */
  limiter?: Pick<LoginRateLimiter, 'check' | 'recordFailure'>;
  /** Emails reset links for `POST /forgot-password`; without it (or unconfigured) there is none. */
  mailer?: LinkMailer;
  /** Second factors (ADR-0052): accepting an invitation is a sign-in and may need one. */
  mfa?: MfaService;
  /** IP allowlists (ADR-0053), for where an accepted invitation's session lands. */
  ipPolicy?: IpPolicy;
  /** Limits forgot-password requests per address and per email; a strict one by default. */
  forgotLimiter?: Pick<LoginRateLimiter, 'check' | 'recordFailure'>;
}

/** Not found, whatever the reason: unknown, used, expired and wrong-purpose look the same. */
const TOKEN_NOT_FOUND = { error: 'This link is invalid or has expired' };

/**
 * The public one-time-link endpoints: `POST /token` (inspect), `POST /accept-invite` and
 * `POST /reset-password`. The token travels in the body, never the URL, so no log line has it. Mount before the authentication guard, with `/login`. Tokens are 256 bits,
 * so a per-address limit on failed attempts is enough to make guessing pointless.
 */
export function makeTokenRouter({
  db,
  sessions,
  users,
  tokens,
  accountLimiter,
  limiter: limiterDep,
  mailer,
  forgotLimiter: forgotDep,
  mfa,
  ipPolicy,
}: TokenRouterDeps): Router {
  const router = Router();
  const forgotLimiter = forgotDep ?? new LoginRateLimiter({ emailLimit: 5 });

  // What the sign-in page may offer: a self-service reset only when links can be emailed.
  router.get('/options', (_req, res) => {
    res.json({ passwordResetByEmail: mailer?.enabled === true });
  });

  /**
   * Email a reset link to the account with this address, if there is one that can sign in. The
   * answer is the same whether there is or not, and comes before anything is looked up or sent,
   * so neither its body nor its timing says whether the address has an account.
   */
  router.post('/forgot-password', (req, res) => {
    if (mailer?.enabled !== true) {
      res.status(503).json({
        error: 'reset_by_email_unavailable',
        message: 'This Hub does not email reset links; ask an administrator for one',
      });
      return;
    }
    const { email } = req.body ?? {};
    if (typeof email !== 'string' || !email.includes('@') || email.length > 320) {
      res.status(400).json({ error: 'A valid email is required' });
      return;
    }
    const address = normalizeEmail(email);
    const ip = clientIp(req);
    const gate = forgotLimiter.check(`forgot:${address}`, ip);
    if (!gate.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
      res.status(429).json({ error: 'Too many requests; try again later' });
      return;
    }
    // Every request counts against both allowances, sent or not.
    forgotLimiter.recordFailure(`forgot:${address}`, ip);
    res.status(202).json({
      ok: true,
      message: 'If an account has this address, a reset link is on its way',
    });
    void (async () => {
      const user = await db.user.findUnique({ where: { email: address } });
      // Only accounts that sign in with a password; a pending invitee uses the invitation.
      if (!user || user.status !== 'active' || !user.passwordHash) return;
      // Not for an SSO-managed user, nor one whose organisations all have local passwords off.
      if (!(await users.passwordUsable(user.id))) return;
      const link = await tokens.createReset(user.id);
      await mailer.sendReset(user.email, link);
    })().catch((err) => log.warn(`Forgot-password email not sent: ${(err as Error)?.message}`));
  });
  // Only the per-address limit applies: the "email" side is the address too.
  const limiter = limiterDep ?? new LoginRateLimiter({ emailLimit: 20 });
  const key = (req: Request) => `token:${clientIp(req)}`;

  /** Answers 429 and returns false when this address has failed too often. */
  const admit = (req: Request, res: Response): boolean => {
    const gate = limiter.check(key(req), clientIp(req));
    if (gate.allowed) return true;
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
    res.status(429).json({ error: 'Too many attempts; try again later' });
    return false;
  };
  const notFound = (req: Request, res: Response): void => {
    limiter.recordFailure(key(req), clientIp(req));
    res.status(404).json(TOKEN_NOT_FOUND);
  };
  /**
   * A real link that may not be used: an invitation into an organisation with local passwords off
   * (it would set a password there), or for an SSO-managed user; a reset for someone who may not
   * set a password. Answered like an invalid link, without counting against the address, and the
   * link is not used up.
   */
  const refused = (res: Response): void => {
    res.status(404).json(TOKEN_NOT_FOUND);
  };
  const linkUsable = async (t: {
    purpose: string;
    userId: string;
    organizationId: string | null;
  }) =>
    t.purpose === 'invite'
      ? !!t.organizationId &&
        !(await isSsoManaged(db, t.userId)) &&
        (await localPasswordsAllowed(db, t.organizationId, t.userId))
      : users.passwordUsable(t.userId);

  /**
   * Checks `password` against the account's hash under the sign-in limiter, keyed by the account's
   * email. Answers 429 (blocked) or 401 (wrong) itself and returns false; true when it matches.
   */
  const verifyAccount = async (
    req: Request,
    res: Response,
    accountEmail: string,
    hash: string,
    password: string,
  ): Promise<boolean> => {
    const ip = clientIp(req);
    const gate = accountLimiter.begin(accountEmail, ip);
    if (!gate.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
      res.status(429).json({ error: 'Too many sign-in attempts; try again later' });
      return false;
    }
    try {
      if (await verifyPassword(password, hash)) {
        accountLimiter.recordSuccess(accountEmail, ip);
        return true;
      }
      accountLimiter.recordFailure(accountEmail, ip);
      limiter.recordFailure(key(req), ip);
      res.status(401).json({ error: LOGIN_FAILED });
      return false;
    } finally {
      accountLimiter.end(gate.ticket);
    }
  };

  router.post(
    '/token',
    wrap(async (req, res) => {
      const { token } = req.body ?? {};
      if (typeof token !== 'string' || !token) {
        res.status(400).json({ error: 'token is required' });
        return;
      }
      if (!admit(req, res)) return;
      const t = await tokens.peek(token);
      if (!t || t.user.status !== 'active') return notFound(req, res);
      if (!(await linkUsable(t))) return refused(res);
      res.json({
        purpose: t.purpose,
        email: t.user.email,
        organization: t.organization ? { id: t.organization.id, name: t.organization.name } : null,
      });
    }),
  );

  router.post(
    '/accept-invite',
    wrap(async (req, res) => {
      const { token, password, name } = req.body ?? {};
      if (typeof token !== 'string' || !token || typeof password !== 'string' || !password) {
        res.status(400).json({ error: 'token and password are required' });
        return;
      }
      if (!admit(req, res)) return;
      const t = await tokens.peek(token, 'invite');
      if (!t || !t.organization || t.user.status !== 'active') return notFound(req, res);
      if (!(await linkUsable(t))) return refused(res);
      // The password is always required: it is how the account's owner proves they are the person
      // the link is for. Checked before the link is used up, so a mistake never burns it.
      const claimed = !!t.user.passwordHash;
      if (claimed) {
        // A blocked or wrong password answers here, before the link is used up.
        if (!(await verifyAccount(req, res, t.user.email, t.user.passwordHash!, password))) return;
      } else {
        const problem = checkPasswordPolicy(password);
        if (problem) {
          res.status(400).json({ error: problem });
          return;
        }
      }
      const used = await tokens.consume(token, 'invite');
      if (!used || !used.organizationId || !used.role) return notFound(req, res);
      if (!claimed) {
        // Wins only while nobody has set a password; a concurrent accept that got there first
        // owns the account, and this caller must then know that password.
        if (await users.setInitialPassword(t.user.id, password)) {
          if (typeof name === 'string' && name.trim()) {
            await db.user.update({ where: { id: t.user.id }, data: { name: name.trim() } });
          }
        } else {
          const owner = await db.user.findUnique({ where: { id: t.user.id } });
          // By design this caller's link is spent: they lost the race to set the first password
          // and must prove they know it. A wrong or blocked answer leaves the link used.
          if (
            !owner?.passwordHash ||
            !(await verifyAccount(req, res, owner.email, owner.passwordHash, password))
          ) {
            if (!res.headersSent) res.status(401).json({ error: LOGIN_FAILED });
            return;
          }
        }
      }
      try {
        await users.addMembership(t.user.id, used.organizationId, used.role as MembershipRole);
      } catch (err) {
        // Already a member (a second invite, or an admin added them meanwhile): nothing to add.
        if (!/already a member/.test((err as Error)?.message ?? '')) throw err;
      }
      const user = await db.user.findUnique({ where: { id: t.user.id } });
      // The invitation's organisation allows passwords (checked above); others of theirs may not.
      const orgs = await passwordOrganizationsOf(db, users, user);
      // Only if the organisation turned local passwords off since the check above.
      if (orgs.allowed.length === 0) return refused(res);
      // The membership stands; only the session waits for an allowed network.
      const reachable = await reachableFrom(ipPolicy, req, orgs);
      if (reachable.refused) return refuseAddress(res);
      // An account with a factor, or joining an organisation that requires one, has a second step.
      await completeFirstFactor({ db, sessions, users, mfa }, req, res, user, reachable, 'invite');
    }),
  );

  router.post(
    '/reset-password',
    wrap(async (req, res) => {
      const { token, password } = req.body ?? {};
      if (typeof token !== 'string' || !token || typeof password !== 'string' || !password) {
        res.status(400).json({ error: 'token and password are required' });
        return;
      }
      if (!admit(req, res)) return;
      const t = await tokens.peek(token, 'password_reset');
      if (!t || t.user.status !== 'active') return notFound(req, res);
      if (!(await linkUsable(t))) return refused(res);
      const problem = checkPasswordPolicy(password);
      if (problem) {
        res.status(400).json({ error: problem });
        return;
      }
      const used = await tokens.consume(token, 'password_reset');
      if (!used) return notFound(req, res);
      // No session is spared: every browser sign-in of the user ends (API keys keep working).
      await users.setPassword(used.userId, password);
      res.json({ ok: true });
    }),
  );
  return router;
}
