import http from 'http';
import {
  HTTPS_EXCLUDE,
  ProxyWatch,
  PUBLIC_HTTPS_SETTING,
  enforceHttps,
  publicUrlIsHttps,
} from './http/enforceHttps';
import type { StreamHealthSnapshot } from './stream/StreamHealth';
import type https from 'https';
import path from 'path';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { Server } from 'socket.io';
import {
  NodeEvents,
  HubEvents,
  createLogger,
  EventBus,
  WebhookEventTypes,
  CONTROL_BASE_PATH,
  getDbClient,
} from '@xenon/core';
import type {
  RegisterPayload,
  HeartbeatPayload,
  DeviceUpdatePayload,
  SessionEndedPayload,
} from '@xenon/core';
import type { HubConfig } from './config';
import { NodeRegistry } from './node-registry/NodeRegistry';
import { DeviceAllocator } from './allocation/DeviceAllocator';
import { SessionRouter } from './session/SessionRouter';
import { BuildService } from './build/BuildService';
import { mountRouters } from './routers';
import { ApiKeyService } from './auth/ApiKeyService';
import { PrincipalResolver } from './auth/PrincipalResolver';
import { csrfGuard, requireAuth } from './auth/middleware';
import { LoginRateLimiter } from './auth/LoginRateLimiter';
import { UserSessionService } from './auth/UserSessionService';
import { UserService } from './auth/UserService';
import { UserTokenService } from './auth/UserTokenService';
import { Revocation, type LiveEventsCloser, type StreamRelayCloser } from './auth/Revocation';
import {
  makeAuthRouter,
  makeLoginRouter,
  makeTokenRouter,
  trustProxySetting,
} from './routers/auth.router';
import { makeIdentityRouter } from './routers/identity.router';
import { makeStreamTokenRouter } from './routers/stream-token.router';
import { LinkMailer } from './auth/LinkMailer';
import { makeV1TeamRouter } from './routers/v1-team.router';
import { TeamService } from './teams/TeamService';
import { TeamVisibility } from './teams/TeamVisibility';
import { StreamTokens } from './auth/StreamTokens';
import { restrictLegacyRoutes } from './auth/legacyGuard';
import { AuditService } from './audit/AuditService';
import { bindAuditPrincipal, openAuditContext } from './audit/context';
import { makeAuditRouter } from './routers/audit.router';
import { nodeTokenAuth, socketAuth } from './auth/socketAuth';
import { SocketRecheck } from './auth/SocketRecheck';
import { DEFAULT_ORG_ID } from './auth/principal';
import { DashboardBroadcaster } from './dashboard/DashboardBroadcaster';

const log = createLogger('HubServer');

/** The mutual-TLS Node listener of each Hub that has one (ADR-0016); tests read its address. */
const nodeTlsServers = new WeakMap<http.Server, https.Server>();

export function nodeTlsServerOf(server: http.Server): https.Server | undefined {
  return nodeTlsServers.get(server);
}

/**
 * The Hub's HTTP server, not yet listening. `recoverOrphanedSessions` is run once by the
 * process entry point before it listens: it fails the `running` sessions a restart orphaned
 * (`SessionHistory.recoverOrphans`), through the v1 path's history when there is one so the
 * failures are analysed like any other.
 */
export type HubServer = http.Server & { recoverOrphanedSessions(): Promise<number> };

export async function createHubServer(config: HubConfig): Promise<HubServer> {
  const app = express();
  const server = http.createServer(app);
  // Everything started below that outlives a request (intervals, sweeps, EventBus listeners) is
  // undone here when the server closes, so a closed Hub leaves nothing running in the process.
  const closers: Array<() => void> = [];
  server.on('close', () => {
    for (const close of closers.splice(0).reverse()) {
      try {
        close();
      } catch (err) {
        log.warn(`Shutting down a Hub component failed: ${(err as Error)?.message}`);
      }
    }
  });

  // ── Middleware ───
  // XENON_TRUST_PROXY: only then are X-Forwarded-For/-Proto believed (req.ip, req.secure).
  app.set('trust proxy', trustProxySetting(config.trustProxy === true));
  app.use(helmet({ contentSecurityPolicy: false, hsts: false }));
  // HTTPS behind a proxy, before any router. helmet's own HSTS is off: hstsHeader() is the only
  // one, never sent on plain HTTP. Node channels, /wd/hub, MCP and health have their own TLS model
  // or are probed directly: left alone.
  const proxyWatch = new ProxyWatch(
    publicUrlIsHttps(config.publicUrl) && config.trustProxy === true,
  );
  if (publicUrlIsHttps(config.publicUrl)) app.set(PUBLIC_HTTPS_SETTING, true);
  app.use(
    enforceHttps({
      publicUrl: config.publicUrl ?? null,
      trustProxy: config.trustProxy === true,
      exclude: HTTPS_EXCLUDE,
      watch: proxyWatch,
      warn: (m) => log.warn(m),
    }),
  );
  // The WebDriver endpoint parses its own bodies with a much larger limit (apps, files).
  const jsonBody = express.json();
  app.use((req, res, next) => (req.path.startsWith('/wd/hub') ? next() : jsonBody(req, res, next)));
  app.use(
    cors({
      origin: config.allowedOrigins.length > 0 ? config.allowedOrigins : false,
    }),
  );

  // ── Dashboard static bundle (served at /xenon/) ───
  // Prefer the built Vite bundle at web/dist; fall back to web/ itself for dev.
  // Resolves relative to compiled dist/: ../web/dist points at packages/hub/web/dist.
  const fs = await import('fs');
  const distRoot = path.resolve(__dirname, '..', 'web', 'dist');
  const devRoot = path.resolve(__dirname, '..', 'web');
  const webRoot = fs.existsSync(path.join(distRoot, 'index.html')) ? distRoot : devRoot;
  log.info(`Dashboard serving from ${webRoot}`);
  // Always revalidate index.html so a rebuild immediately evicts the stale
  // HTML pointing at old asset hashes (otherwise browsers hold the cached
  // body under Last-Modified + ETag 304s even with max-age=0).
  app.use('/xenon', (req, res, next) => {
    if (req.path === '/' || req.path === '' || req.path === '/index.html') {
      res.set('Cache-Control', 'no-store, max-age=0, must-revalidate');
    }
    next();
  });
  app.use(
    '/xenon',
    express.static(webRoot, { index: 'index.html', fallthrough: true, etag: false }),
  );
  // Redirect bare /xenon to /xenon/ so relative asset paths resolve.
  app.get('/xenon', (_req, res) => res.redirect('/xenon/'));

  // ── Auth: one resolver for every surface (REST, /wd/hub, stream viewers, Socket.io) ───
  // The database client is created on first use, so a Hub started without one still serves the
  // bootstrap key.
  // Resolves the Prisma client on each property access, so nothing connects before first use.
  // Methods ($transaction, $queryRaw, ...) are bound to the client: they rely on `this`.
  const lazyDb: any = new Proxy(
    {},
    {
      get: (_target, prop) => {
        const client = getDbClient() as any;
        const value = client[prop];
        return typeof value === 'function' ? value.bind(client) : value;
      },
    },
  );
  // Set once Socket.io exists below; until then (and if it never is) revoking only ends sessions.
  const revocationRef: { current?: Revocation } = {};
  // One audit trail for every service (ADR-0014); records are written through the lazy client.
  const audit = new AuditService(lazyDb, { retentionDays: config.auditRetentionDays });
  audit.startRetentionSweep();
  closers.push(() => audit.stopRetentionSweep());
  // One instance for verification and the key management API (it keeps the last-used throttle).
  const apiKeys = new ApiKeyService(lazyDb, {
    onRevoke: (keyId) => revocationRef.current?.forKey(keyId),
    audit,
  });
  const userSessions = new UserSessionService(lazyDb, { audit });
  const userService = new UserService(lazyDb, {
    audit,
    onRevoke: async (userId, reason, opts) => {
      if (revocationRef.current) await revocationRef.current.forUser(userId, { reason, ...opts });
      else await userSessions.revokeAllForUser(userId, opts?.exceptSessionId);
    },
    onSessionsRevoked: (ids) => revocationRef.current?.forSessions(ids),
    onServiceAccountChanged: (orgId, id) =>
      revocationRef.current?.forActorInOrg(orgId, { type: 'service_account', id }),
  });
  // Signed, view-only stream tokens for what browsers load without headers (ADR-0015).
  const streamTokens = new StreamTokens(config.streamTokenSecrets ?? null);
  const resolver = new PrincipalResolver({
    bootstrapKey: config.apiKey ?? null,
    devMode: config.devMode,
    keys: apiKeys,
    sessions: userSessions,
    streamTokens,
    minters: {
      keyById: (keyId) => apiKeys.verifyById(keyId),
      sessionById: (sessionId) => userSessions.verifyById(sessionId),
      user: (userId, orgId, issuedAt) => userSessions.principalForUser(userId, orgId, issuedAt),
    },
    // Open dev mode lasts only while nobody could sign in as an admin (a CLI-created one included).
    adminExists:
      config.adminExists ??
      (async () => (await apiKeys.hasUsableAdminKey()) || (await userService.hasUsableAdminUser())),
    openCheckTtlMs: config.openCheckTtlMs,
  });
  if (!config.apiKey && config.devMode) {
    // Decide at boot, so the log says straight away whether this Hub is open.
    resolver.isOpen().then(
      (open) => {
        if (open) {
          log.warn(
            'Open dev mode: no XENON_API_KEY and no admin yet, so every request is the default ' +
              "organisation's admin until an admin key or admin user is created.",
          );
        }
      },
      (err: Error) =>
        log.warn(`Open dev mode could not be checked (requests refused): ${err?.message}`),
    );
  }
  // Exposed so admin surfaces and tests change users through the instance that closes sockets.
  (server as any).userService = userService;
  const userTokens = new UserTokenService(lazyDb, {
    users: userService,
    publicUrl: config.publicUrl,
    audit,
  });
  (server as any).userTokens = userTokens;
  // Invitation and reset links by email, only with SMTP and the public address both set.
  const linkMailer = new LinkMailer({
    smtpUrl: config.smtpUrl,
    from: config.smtpFrom,
    publicUrl: config.publicUrl,
  });
  const loginLimiter = config.loginLimiter ?? new LoginRateLimiter();
  const authDeps = {
    db: lazyDb,
    sessions: userSessions,
    users: userService,
    limiter: loginLimiter,
    onLogout: (sessionId: string) => revocationRef.current?.forSessions([sessionId]),
  };
  // Entra sign-in (docs/superpowers/specs/2026-11-28-entra-sso-and-https-design.md). Stored client
  // secrets need XENON_SECRETS_KEY; without it saving settings answers 503 and nothing else is lost.
  const { secretsFromEnv: ssoSecretsFromEnv } = await import('./ai/secrets');
  let ssoSecrets: import('./ai/secrets').Secrets;
  try {
    ssoSecrets = ssoSecretsFromEnv(process.env);
  } catch (err: any) {
    log.error(`Stored SSO secrets are off: ${err.message}`);
    ssoSecrets = ssoSecretsFromEnv({});
  }
  const { SsoConfigService, isSecurePublicUrl, ssoOnlyWithoutHttpsWarning } =
    await import('./sso/SsoConfigService');
  const { SsoLoginService } = await import('./sso/SsoLoginService');
  const ssoConfig = new SsoConfigService(
    lazyDb,
    ssoSecrets,
    config.publicUrl ?? null,
    audit,
    undefined,
    config.ssoAuthorityBase,
    (ids) => revocationRef.current?.forSessions(ids),
  );
  if (!isSecurePublicUrl(config.publicUrl)) {
    // Only here can an organisation that relies on SSO alone be locked out (`start` refuses).
    ssoOnlyWithoutHttpsWarning(lazyDb, config.publicUrl).then(
      (warning) => {
        if (warning) log.warn(warning);
      },
      // A Hub without its database says so elsewhere; this check is not worth a second line.
      () => undefined,
    );
  }
  const ssoLogin = new SsoLoginService({
    db: lazyDb,
    config: ssoConfig,
    sessions: userSessions,
    publicUrl: config.publicUrl ?? null,
    audit,
    authorityBase: config.ssoAuthorityBase,
    onMembershipChanged: (orgId, userId) =>
      revocationRef.current?.forActorInOrg(orgId, { type: 'user', id: userId }),
  });
  const { makeSsoPublicRouter, makeSsoAdminRouter } = await import('./routers/v1-sso.router');
  const csrf = csrfGuard(userSessions);
  // Signing in needs no principal yet: the one route mounted ahead of the guard. Logout and
  // password change are mounted behind it (and behind csrfGuard) below.
  // Every /xenon/api request runs in an audit context: anonymous here, the principal once known.
  app.use('/xenon/api', openAuditContext(audit));
  app.use('/xenon/api/v1/auth', makeLoginRouter(authDeps));
  // Sign in with Entra: navigations the browser makes before it has a session. They have their
  // own limiter (an SSO probe never delays password sign-in) and a bound on starts per address;
  // the binding cookie (not a CSRF header) ties a callback to its start.
  app.use(
    '/xenon/api/v1/auth',
    makeSsoPublicRouter({
      config: ssoConfig,
      login: ssoLogin,
      publicUrl: config.publicUrl ?? null,
      limiter: config.ssoLimiter,
      startWindow: config.ssoStartWindow,
    }),
  );
  // The one-time-link endpoints (invite, reset) are public too: the token is the credential.
  app.use(
    '/xenon/api/v1/auth',
    makeTokenRouter({
      db: lazyDb,
      sessions: userSessions,
      users: userService,
      tokens: userTokens,
      accountLimiter: loginLimiter,
      limiter: config.tokenLimiter,
      mailer: linkMailer,
    }),
  );
  // Mounted on the whole prefix before any router and outside every try block, so a lazily
  // imported router that fails to load can never leave a /xenon/api route open. No API key is read
  // from a URL; a signed stream token (`?token=`) counts only on the media paths a browser loads
  // without headers (STREAM_TOKEN_PATHS in auth/credentials.ts, ADR-0015).
  const apiAuth = requireAuth(resolver);
  app.use('/xenon/api', apiAuth);
  app.use('/xenon/api', bindAuditPrincipal);
  // Legacy instance-wide routes need `legacy:access` (platform admins); the organisation-scoped
  // ones are exempted by path inside the guard. Unknown paths are restricted by default.
  app.use('/xenon/api', restrictLegacyRoutes);
  // Cookie-authenticated POST/PUT/PATCH/DELETE need X-Xenon-CSRF; API-key requests are exempt.
  app.use('/xenon/api', csrf);
  app.use('/xenon/api/v1/auth', makeAuthRouter(authDeps));
  app.use('/xenon/api/v1/auth', makeSsoAdminRouter(ssoConfig, ssoLogin));
  // Identity management (/me, organisation switch, keys, members, service accounts, organisations).
  app.use(
    '/xenon/api/v1',
    makeIdentityRouter({
      db: lazyDb,
      sessions: userSessions,
      users: userService,
      tokens: userTokens,
      keys: apiKeys,
      mailer: linkMailer,
    }),
  );
  // The audit trail: read and export only (audit:read), never change.
  app.use('/xenon/api/v1/audit', makeAuditRouter(audit));
  // Single-use Node enrollment tokens of the caller's organisation (nodes:enroll, ADR-0016).
  try {
    const { NodeEnrollmentService } = await import('./node-gateway/NodeEnrollment');
    const { makeNodeEnrollmentTokenRouter } =
      await import('./routers/node-enrollment-token.router');
    app.use(
      '/xenon/api/v1/node-enrollment-tokens',
      makeNodeEnrollmentTokenRouter(new NodeEnrollmentService(lazyDb, { audit })),
    );
  } catch (err: any) {
    log.warn('Node enrollment token routes not mounted: ' + err.message);
  }
  // Teams (ADR-0038): who a team pool's devices belong to, and what is hidden from everyone else.
  const visibility = new TeamVisibility(lazyDb);
  app.use('/xenon/api/v1/teams', makeV1TeamRouter(new TeamService(lazyDb, audit)));
  // Stream tokens, outside the multi-node block: the legacy media targets exist without it.
  app.use(
    '/xenon/api/v1/stream-tokens',
    makeStreamTokenRouter({
      visibility,
      db: lazyDb,
      tokens: streamTokens,
      bootstrapKeySet: !!config.apiKey,
      publicUrl: config.publicUrl,
      audit,
    }),
  );

  // ── Socket.io ───
  const io = new Server(server, { cors: { origin: config.allowedOrigins } });
  // Cookie sign-ins must come from the Hub's own origin or XENON_ALLOWED_ORIGINS.
  const socketGuard = socketAuth(resolver, {
    allowedOrigins: config.allowedOrigins,
    trustProxy: config.trustProxy === true,
  });
  // The root namespace has no handlers; guard it anyway so nothing is reachable without a principal.
  io.use(socketGuard);
  // The stream relay (multi-node only) fills this in; revocation closes its viewers through it.
  let streamRelay:
    | { closeForActor: StreamRelayCloser; healthSnapshot: () => StreamHealthSnapshot }
    | undefined;
  // The live events stream (v1 wiring, below) fills this in; revocation ends its viewers at once.
  let liveEventsCloser: LiveEventsCloser | undefined;
  revocationRef.current = new Revocation({
    sessions: userSessions,
    streams: { closeForActor: (...args) => streamRelay?.closeForActor(...args) ?? 0 },
    events: { closeWhere: (...args) => liveEventsCloser?.(...args) ?? 0 },
    io,
  });

  // ── Core services ───
  const nodeRegistry = new NodeRegistry();

  const allocator = new DeviceAllocator({
    getNodes: () => nodeRegistry.getAll(),
  });

  const sessionRouter = new SessionRouter({
    allocator,
    emitToNode: (socketId, event, payload) => {
      io.of('/nodes').to(socketId).emit(event, payload);
    },
    sessionTtlMs: 30 * 60 * 1000,
  });

  // ── BuildService (Prisma-backed, with in-memory stub fallback) ───
  let buildService: BuildService;
  try {
    const { getDbClient } = await import('@xenon/core');
    const { createPrismaBuildServiceDeps } = await import('./build/PrismaBuildServiceDeps');
    const prisma = getDbClient();
    buildService = new BuildService(createPrismaBuildServiceDeps(prisma));
    log.info('BuildService wired to Prisma');
  } catch (err: any) {
    log.warn('BuildService fell back to in-memory stub: ' + err.message);
    buildService = new BuildService();
  }

  // The organisation owning a session row; undefined (the default organisation) when unknown.
  const sessionOrgId = async (sessionId: string): Promise<string | undefined> => {
    try {
      const { getDbClient } = await import('@xenon/core');
      const row = await (getDbClient() as any).session.findUnique({
        where: { id: sessionId },
        select: { organizationId: true },
      });
      return row?.organizationId;
    } catch {
      return undefined;
    }
  };

  // ── /nodes namespace (Hub ↔ Node) ───
  const nodesNs = io.of('/nodes');

  if (config.isMultiNode && config.nodeToken) {
    nodesNs.use(nodeTokenAuth(config.nodeToken));
  }

  nodesNs.on('connection', (socket) => {
    log.info(`Node socket connected: ${socket.id}`);

    socket.on(NodeEvents.REGISTER, (payload: RegisterPayload) => {
      nodeRegistry.register(socket.id, payload);
      socket.emit(HubEvents.NODE_ACK, { nodeId: payload.nodeId });
    });

    socket.on(NodeEvents.HEARTBEAT, (_payload: HeartbeatPayload) => {
      nodeRegistry.heartbeat(socket.id);
    });

    socket.on(NodeEvents.DEVICE_UPDATE, (payload: DeviceUpdatePayload) => {
      nodeRegistry.updateDevices(socket.id, payload.devices);
    });

    socket.on(
      NodeEvents.SESSION_ENDED,
      async (payload: SessionEndedPayload & { deviceUdid?: string }) => {
        allocator.release(payload.deviceUdid ?? '');
        const orgId = await sessionOrgId(payload.sessionId);
        const eventType =
          payload.status === 'FAILED'
            ? WebhookEventTypes.SESSION_FAIL
            : WebhookEventTypes.SESSION_END;
        EventBus.emit(eventType, {
          orgId,
          sessionId: payload.sessionId,
          status: payload.status,
          failureReason: payload.reason,
          udid: payload.deviceUdid,
        });
      },
    );

    // Node-originated video: persist path on Session.videoRecording.
    socket.on(NodeEvents.VIDEO_RECORDED, async (payload: any) => {
      if (!payload?.sessionId || !payload?.path) return;
      try {
        const { getDbClient } = await import('@xenon/core');
        const prisma: any = getDbClient();
        await prisma.session.update({
          where: { id: String(payload.sessionId) },
          data: { videoRecording: String(payload.path) },
        });
        log.info(
          `Video recorded for session ${payload.sessionId}: ${payload.path} (${payload.sizeBytes ?? '?'} bytes)`,
        );
      } catch (err: any) {
        // Session may not be persisted (manual_ prefix or never tracked); log + move on.
        log.warn(`Video path persist failed for ${payload.sessionId}: ${err.message}`);
      }
    });

    // Node-originated learning: persist etalon signatures centrally so other Nodes benefit.
    socket.on(NodeEvents.LEARNING, async (payload: any) => {
      if (!payload?.selector || !Array.isArray(payload?.attributes)) return;
      try {
        const { getDbClient } = await import('@xenon/core');
        const prisma: any = getDbClient();
        const attrs: Record<string, string> = {};
        for (const a of payload.attributes as { name: string; value: string }[]) {
          if (a?.name && a?.value != null) attrs[a.name] = a.value;
        }
        const incomingNodeName =
          typeof payload.nodeName === 'string' && payload.nodeName.length > 0
            ? payload.nodeName
            : null;
        const update: Record<string, any> = {
          strategy: String(payload.strategy ?? ''),
          attributes: JSON.stringify(attrs),
          lastSeen: new Date(),
        };
        // Only overwrite nodeName when Node sent a real value — otherwise keep whatever is in DB.
        if (incomingNodeName) update.nodeName = incomingNodeName;
        await prisma.locatorEtalon.upsert({
          where: { selector: payload.selector },
          update,
          create: {
            selector: payload.selector,
            strategy: String(payload.strategy ?? ''),
            attributes: JSON.stringify(attrs),
            nodeName: incomingNodeName ?? 'Unknown',
            lastSeen: new Date(),
          },
        });
      } catch (err: any) {
        log.warn(`node:learning persist failed: ${err.message}`);
      }
    });

    socket.on('disconnect', () => {
      log.warn(`Node socket disconnected: ${socket.id}`);
      nodeRegistry.remove(socket.id);
    });
  });

  // ── /dashboard namespace (Hub ↔ Browser) ───
  const dashboardNs = io.of('/dashboard');
  dashboardNs.use(socketGuard);
  // Every socket's credential is resolved again periodically: a revoked key, an ended or expired
  // sign-in or a disabled service account closes it, whichever process made the change.
  const socketRecheck = new SocketRecheck(resolver, config.socketRecheckMs);
  dashboardNs.on('connection', (socket) => socketRecheck.watch(socket));
  closers.push(() => socketRecheck.stop());

  // ── Node dead handler ───
  nodeRegistry.on('node:dead', (node) => {
    log.error(`Node declared dead: ${node.nodeId}`);
    // Legacy NodeRegistry Nodes all belong to the default organisation.
    new DashboardBroadcaster(io).emitNodeDead(DEFAULT_ORG_ID, {
      nodeId: node.nodeId,
      host: node.host,
    });
  });

  nodeRegistry.start();
  closers.push(() => nodeRegistry.stop());

  // ── REST API ───
  mountRouters(app, { nodeRegistry, sessionRouter, buildService });

  // ── Artifacts: rows in Postgres, bytes in S3/MinIO (docs/adr/0012) ───
  // Mounted whether or not storage is configured: reads answer from the database, downloads 503.
  let artifactService: import('./artifacts/ArtifactService').ArtifactService | undefined;
  try {
    const { ArtifactService } = await import('./artifacts/ArtifactService');
    const { makeV1ArtifactRouter } = await import('./routers/v1-artifact.router');
    let store: import('./artifacts/ArtifactStore').ArtifactStore | null = null;
    if (config.artifacts) {
      const { ArtifactStore } = await import('./artifacts/ArtifactStore');
      const storage = config.artifacts;
      const opened = new ArtifactStore(storage);
      store = opened;
      closers.push(() => opened.close());
      // Not awaited: an unreachable store must not stop the Hub from starting.
      opened
        .checkBucket()
        .then((ok) => {
          if (ok) log.info(`Artifact storage ready (bucket ${storage.bucket})`);
          else log.warn(`Artifact bucket ${storage.bucket} does not exist; uploads will fail`);
        })
        .catch((err) => log.warn(`Artifact storage not reachable: ${err?.message ?? err}`));
    } else {
      log.info('Artifact storage not configured (XENON_S3_BUCKET unset); downloads answer 503');
    }
    artifactService = new ArtifactService(lazyDb, store, config.artifacts ?? null);
    app.use('/xenon/api/v1/artifacts', makeV1ArtifactRouter(artifactService, visibility));
  } catch (err: any) {
    log.warn('Artifact routes not mounted: ' + err.message);
  }

  // ── App library on artifacts (XEN-111); device actions join once the v1 path is up ───
  let appLibrary: import('./apps/AppLibraryService').AppLibraryService | undefined;
  if (artifactService) {
    try {
      const { AppLibraryService } = await import('./apps/AppLibraryService');
      const { makeV1AppRouter } = await import('./routers/v1-app.router');
      const { MAX_BYTES_DEFAULT } = await import('./artifacts/config');
      appLibrary = new AppLibraryService({
        db: lazyDb,
        artifacts: artifactService,
        maxBytes: config.artifacts?.maxBytes ?? MAX_BYTES_DEFAULT,
        audit,
        visibility,
      });
      app.use('/xenon/api/v1/apps', makeV1AppRouter(appLibrary));
    } catch (err: any) {
      log.warn('App library routes not mounted: ' + err.message);
    }
  }

  // The v1 path's session history, if it is wired, for startup recovery.
  let sessionHistoryForRecovery: import('./session/SessionHistory').SessionHistory | null = null;

  // ── Node protocol v1: lease-backed allocation over /ws/nodes (docs/adr/0003, 0004) ───
  // Always on: the dashboard and every client read v1 only. Nodes enroll with an organisation's
  // single-use token; XENON_NODE_TOKEN only adds the shared one into the default organisation.
  {
    try {
      const { getDbClient } = await import('@xenon/core');
      const { LeaseService } = await import('./lease/LeaseService');
      const { NodeGateway } = await import('./node-gateway/NodeGateway');
      const { LeasedSessionService } = await import('./session/LeasedSessionService');
      const { SessionQueue } = await import('./session/SessionQueue');
      const { DeviceAdminService } = await import('./device/DeviceAdminService');
      const { DeviceCleanupService } = await import('./device/DeviceCleanupService');
      const { SessionHistory } = await import('./session/SessionHistory');
      const { StreamRelay } = await import('./stream/StreamRelay');
      const { makeV1DeviceRouter } = await import('./routers/v1-device.router');
      const { makeV1NodeRouter } = await import('./routers/v1-node.router');
      const { AutomationService } = await import('./automation/AutomationService');
      const { makeWebDriverRouter } = await import('./routers/webdriver.router');
      const { makeV1SessionRouter } = await import('./routers/v1-session.router');
      const { makeV1SessionGroupRouter } = await import('./routers/v1-session-group.router');
      const { DeviceSetService } = await import('./device/DeviceSetService');
      const { makeV1DeviceSetRouter } = await import('./routers/v1-device-set.router');
      const db = getDbClient();
      const leases = new LeaseService(db as any);
      // Pools and groups (ADR-0020): kept here, enforced by the lease query.
      const deviceSets = new DeviceSetService(db, audit);
      // Node channels on a mutual-TLS listener of their own (ADR-0016); the main one refuses them.
      let nodeServer: http.Server | undefined;
      if (config.nodeTls) {
        const { createNodeTlsServer } = await import('./node-gateway/NodeTls');
        const tls = config.nodeTls;
        const listener = createNodeTlsServer(tls);
        nodeServer = listener as unknown as http.Server;
        nodeTlsServers.set(server, listener);
        server.on('listening', () => {
          listener.listen(tls.port, tls.host, () =>
            log.info(`Node channels (mutual TLS) listening on :${tls.port}`),
          );
        });
        // A Hub whose Node listener cannot bind must not run as if it had one.
        listener.on('error', (err) => server.emit('error', err));
        closers.push(() => {
          listener.close();
          listener.closeAllConnections?.();
        });
      } else {
        log.warn(
          'Node channels are served without mutual TLS; set XENON_NODE_TLS_PORT, ' +
            'XENON_NODE_TLS_CERT and XENON_NODE_TLS_KEY (docs/adr/0016-node-mtls-and-enrollment.md)',
        );
      }
      // Clearing an iPhone app's data by reinstalling its build from the app library (ADR-0013).
      let reinstalls: import('./apps/CleanupReinstall').CleanupReinstallService | undefined;
      if (artifactService && appLibrary && process.env.XENON_CLEANUP_REINSTALL !== '0') {
        const { CleanupReinstallService } = await import('./apps/CleanupReinstall');
        reinstalls = new CleanupReinstallService({ db, artifacts: artifactService });
      }
      // CPU and memory of Appium sessions (ADR-0035), kept from the Nodes' batches.
      const { SessionMetricsService } = await import('./session/SessionMetricsService');
      const sessionMetrics = new SessionMetricsService({
        db,
        retentionDays: config.metricsRetentionDays,
      });
      sessionMetrics.start();
      closers.push(() => sessionMetrics.stop());
      const gateway = new NodeGateway({
        db,
        enrollmentToken: config.nodeToken,
        artifacts: artifactService,
        reinstalls,
        metrics: sessionMetrics,
        audit,
        trustProxy: config.trustProxy === true,
      });
      gateway.attach(server, nodeServer);
      leases.startSweep();
      // Wipes each device after its lease ends (ADR-0013).
      const cleanup = new DeviceCleanupService({
        db: db as any,
        gateway,
        timeoutMs: Number(process.env.XENON_CLEANUP_TIMEOUT_MS) || undefined,
        reinstall: reinstalls !== undefined,
      });
      cleanup.start();
      const { parseRecordingLimits } = await import('./session/recordingConfig');
      const { capabilitiesReader } = await import('./device/capabilities');
      // A bad recording setting turns recording off, not the whole v1 path with it.
      let recordingLimits: ReturnType<typeof parseRecordingLimits> | null = null;
      try {
        if (config.artifacts) {
          recordingLimits = parseRecordingLimits(process.env, config.artifacts.maxBytes);
        }
      } catch (err) {
        log.error(`Session recording is off: ${(err as Error).message}`);
      }
      const sessionHistory = new SessionHistory(db);
      sessionHistory.audit = audit;
      sessionHistoryForRecovery = sessionHistory;
      // Heals, fingerprints and selector states (ADR-0031), read by its routes and MCP tools.
      let selectorHealth: import('./healing/SelectorHealthService').SelectorHealthService | null =
        null;
      try {
        const { SelectorHealthService } = await import('./healing/SelectorHealthService');
        const service = new SelectorHealthService({
          db,
          audit,
          retentionDays: config.healingRetentionDays,
        });
        service.start();
        closers.push(() => service.stop());
        selectorHealth = service;
      } catch (err: any) {
        log.warn('Selector Health not started: ' + err.message);
      }
      const sessionQueue = new SessionQueue(db as any);
      // SDK leases (ADR-0030): devices held for a pipeline or an agent, waiting in the same line.
      const { SdkLeaseService } = await import('./lease/SdkLeaseService');
      const sdkLeases = new SdkLeaseService({ db, leases, queue: sessionQueue, audit });
      const sessions = new LeasedSessionService({
        leases,
        selection: deviceSets,
        queue: sessionQueue,
        sdkLeases,
        deviceAdmin: new DeviceAdminService(db as any, { audit }),
        history: sessionHistory,
        audit,
        gateway,
        cleanup,
        // Sessions are recorded only where the recording has somewhere to go (ADR-0018).
        recording: () => recordingLimits,
        capabilitiesOf: capabilitiesReader(db),
      });
      sessions.start(gateway);
      sdkLeases.setDispatch(() => sessions.dispatch());
      sdkLeases.start();
      {
        const { makeSdkLeaseRouter } = await import('./routers/v1-sdk-lease.router');
        const { HUB_VERSION } = await import('./version');
        const sdkRouter = makeSdkLeaseRouter(sdkLeases, HUB_VERSION);
        app.use('/xenon/api/v1/sdk', sdkRouter);
        // The plugin's own path, for its SDKs and Xenon Studio.
        app.use('/xenon/api/sdk', sdkRouter);
      }
      // A cleaned device is free again: serve whoever is waiting for one.
      cleanup.on('cleaned', () => {
        void sessions.dispatch().catch((err) => log.error(`Dispatch after cleanup failed: ${err}`));
      });
      const relay = new StreamRelay({
        db,
        gateway,
        leases,
        resolver,
        allowedOrigins: config.allowedOrigins,
        trustProxy: config.trustProxy === true,
        audit,
        visibility,
      });
      relay.attach(server, nodeServer);
      streamRelay = relay;
      const { NetworkTunnelService } = await import('./network/NetworkTunnelService');
      const { makeV1NetworkTunnelRouter } = await import('./routers/v1-network-tunnel.router');
      // Private-network tunnels for Appium sessions (ADR-0025).
      const networkTunnels = new NetworkTunnelService({
        db,
        resolver,
        audit,
        trustProxy: config.trustProxy === true,
      });
      networkTunnels.attach(server, nodeServer);
      app.use('/xenon/api/v1/network-tunnels', makeV1NetworkTunnelRouter(networkTunnels));
      const { CommandTimeline } = await import('./automation/CommandTimeline');
      const timeline = new CommandTimeline(db);
      // Why failed sessions failed (ADR-0036): filed after the failed end is committed.
      const { FailureAnalysis } = await import('./failures/FailureAnalysis');
      // The AI provider each organisation chose on the dashboard, else the operator's
      // (XENON_AI_PROVIDER), else none (docs/adr/0043).
      const { AiSettingsService, aiFromEnv } = await import('./ai/AiSettingsService');
      const { secretsFromEnv } = await import('./ai/secrets');
      let envAi: import('./ai/AiSettingsService').ResolvedAi | null = null;
      try {
        envAi = aiFromEnv(process.env);
      } catch (err: any) {
        log.error(`The AI provider in the environment is ignored: ${err.message}`);
      }
      let secrets: import('./ai/secrets').Secrets;
      try {
        secrets = secretsFromEnv(process.env);
      } catch (err: any) {
        log.error(`Stored AI keys are off: ${err.message}`);
        secrets = secretsFromEnv({});
      }
      const aiSettings = new AiSettingsService({
        db,
        secrets,
        audit,
        env: envAi,
        allowPrivate: /^(1|true|yes)$/i.test(process.env.XENON_AI_ALLOW_PRIVATE ?? ''),
      });
      const { FailureDiagnosis } = await import('./failures/FailureDiagnosis');
      const diagnoser = new FailureDiagnosis({ db, ai: aiSettings, audit });
      if (envAi) log.info(`AI provider from the environment: ${envAi.target.provider}`);
      const failures = new FailureAnalysis({
        db,
        flushTimeline: () => timeline.flush(),
        diagnoser,
      });
      sessionHistory.onFailed = (id) => failures.submit(id);
      // Marks, bookmarks and proof bundles of recordings (ADR-0037).
      const { RecordingMarks } = await import('./recordings/RecordingMarks');
      const { ProofBundleService } = await import('./recordings/ProofBundleService');
      const recordingMarks = new RecordingMarks({ db, audit });
      const proofBundles = new ProofBundleService({
        marks: recordingMarks,
        artifacts: artifactService ?? null,
        timeline,
        audit,
        hubVersion: (await import('./version')).HUB_VERSION,
        groupMembers: async (orgId, groupId) => {
          const group = await sessions.getGroup(groupId, orgId);
          return group
            ? group.members.map((m) => ({ sessionId: m.sessionId, role: m.role }))
            : null;
        },
      });
      const { BugReportService } = await import('./failures/BugReportService');
      const bugReports = new BugReportService({
        db,
        artifacts: artifactService ?? null,
        timeline,
        metrics: sessionMetrics,
        failures,
        audit,
        hubVersion: (await import('./version')).HUB_VERSION,
      });
      // Self-healing and Selector Health (ADR-0031). Its own try: without it, /wd/hub still runs.
      let healing: { engine: any; store: any } | undefined;
      try {
        if (!selectorHealth) throw new Error('Selector Health did not load');
        const { SelfHealing } = await import('./healing/SelfHealing');
        const { makeHealingRouter } = await import('./routers/v1-healing.router');
        healing = {
          engine: new SelfHealing(selectorHealth, db, config.selfHealing !== false),
          store: selectorHealth,
        };
        const healingRouter = makeHealingRouter(selectorHealth, visibility);
        app.use('/xenon/api/v1/healing', healingRouter);
        // The plugin's own path, for its clients and Xenon Studio.
        app.use('/xenon/api/healing', healingRouter);
      } catch (err: any) {
        log.warn('Self-healing not started: ' + err.message);
      }
      // The plugin's OCR and AI vision commands (ADR-0041): OCR is local; AI only when the
      // operator sends screenshots (XENON_AI_SCREENSHOTS=send). Its own try: without it, the
      // commands are refused and /wd/hub still runs.
      let vision: import('./vision/VisionCommands').VisionCommands | null = null;
      try {
        const { VisionCommands } = await import('./vision/VisionCommands');
        const { TesseractOcr } = await import('./vision/ocr');
        const ocr = new TesseractOcr();
        closers.push(() => ocr.close());
        vision = new VisionCommands({ ocr, ai: null, aiOff: '', resolver: aiSettings, audit });
      } catch (err: any) {
        log.warn('Vision commands not started: ' + err.message);
      }
      const automation = new AutomationService({
        db,
        gateway,
        sessions,
        networkTunnels,
        timeline,
        history: sessionHistory,
        healing,
        vision,
        audit,
        marks: recordingMarks,
      });
      automation.attach(server, nodeServer);
      app.use('/wd/hub', makeWebDriverRouter(automation, resolver, userSessions));
      // The lab's tools for AI agents (ADR-0030); outside /xenon/api, with its own sign-in. Its own
      // try: a failure to load it must not leave /wd/hub and the v1 routes below unmounted.
      // After /wd/hub: xenon_execute_script runs its commands through the same service.
      try {
        const { makeMcpRouter } = await import('./mcp/McpEndpoint');
        const { makeMcpTools } = await import('./mcp/tools');
        const { HUB_VERSION } = await import('./version');
        app.use(
          '/xenon/mcp',
          makeMcpRouter({
            resolver,
            audit,
            hubVersion: HUB_VERSION,
            publicUrl: config.publicUrl,
            allowedOrigins: config.allowedOrigins,
            tools: makeMcpTools({
              db,
              sdkLeases,
              healing: selectorHealth,
              automation,
              tokens: streamTokens,
              bootstrapKeySet: !!config.apiKey,
              hubVersion: HUB_VERSION,
            }),
          }),
        );
      } catch (err: any) {
        log.warn('MCP endpoint not mounted: ' + err.message);
      }
      app.use(
        '/xenon/api/v1/devices',
        makeV1DeviceRouter(db, gateway, relay, {
          sets: deviceSets,
          audit,
          visibility,
          admin: new DeviceAdminService(db as any, { audit }),
        }),
      );
      app.use('/xenon/api/v1/pools', makeV1DeviceSetRouter(deviceSets, 'pool'));
      app.use('/xenon/api/v1/groups', makeV1DeviceSetRouter(deviceSets, 'group'));
      app.use('/xenon/api/v1/nodes', makeV1NodeRouter(db, gateway));
      {
        const { makeNetworkCaptureRouter } = await import('./routers/v1-network-capture.router');
        app.use('/xenon/api/v1/network-capture', makeNetworkCaptureRouter(db));
      }
      // Lab health, utilisation, metrics and alerts (ADR-0033). Its own try: the rest runs
      // without it.
      try {
        const { LabService } = await import('./lab/LabService');
        const { AlertService } = await import('./lab/AlertService');
        const { RunHistory } = await import('./session/RunHistory');
        const { makeLabRouter, makeMetricsRouter } = await import('./routers/v1-lab.router');
        // Stream health comes from the relay when the v1 Node path built one (STR-012).
        const lab = new LabService(
          db,
          new RunHistory(db),
          () => (streamRelay ? streamRelay.healthSnapshot() : null),
          () => (proxyWatch.expectsForwardedProto ? proxyWatch.status() : null),
        );
        const labAlerts = new AlertService(db, audit);
        labAlerts.start();
        closers.push(() => labAlerts.stop());
        app.use('/xenon/api/v1/lab', makeLabRouter(lab, labAlerts, visibility));
        app.use('/xenon/api/v1/metrics', makeMetricsRouter(lab, labAlerts));
      } catch (err: any) {
        log.warn('Lab operations not mounted: ' + err.message);
      }
      // The organisation's AI provider and key (ADR-0043). Its own try, like the lab's.
      try {
        const { makeAiRouter } = await import('./routers/v1-ai.router');
        app.use('/xenon/api/v1/ai', makeAiRouter(aiSettings));
      } catch (err: any) {
        log.warn('AI settings not mounted: ' + err.message);
      }
      const { ScreenshotService } = await import('./session/ScreenshotService');
      // Without artifact storage the route answers 503; with it, the Node stores the image.
      const screenshots = artifactService
        ? new ScreenshotService({
            sessions,
            leases,
            gateway,
            artifacts: artifactService,
            capabilitiesOf: capabilitiesReader(db),
            audit,
          })
        : undefined;
      const { DeviceConfigService } = await import('./session/DeviceConfigService');
      const deviceConfig = new DeviceConfigService({
        sessions,
        leases,
        gateway,
        capabilitiesOf: capabilitiesReader(db),
        audit,
      });
      // The Sessions and Builds pages: history, totals and export (EXE-012, EXE-019).
      const { RunHistory } = await import('./session/RunHistory');
      const { makeV1BuildRouter } = await import('./routers/v1-build.router');
      const runs = new RunHistory(db);
      // Live device logs and clipboard reads of a session's device (ADR-0029).
      const { DeviceLogService } = await import('./session/DeviceLogService');
      const { ClipboardService } = await import('./session/ClipboardService');
      const deviceLogs = new DeviceLogService({
        db,
        sessions,
        leases,
        gateway,
        resolver,
        capabilitiesOf: capabilitiesReader(db),
        audit,
      });
      deviceLogs.attach(server, nodeServer);
      closers.push(() => void deviceLogs.close());
      const clipboard = new ClipboardService({
        sessions,
        leases,
        gateway,
        capabilitiesOf: capabilitiesReader(db),
        audit,
      });
      app.use(
        '/xenon/api/v1/sessions',
        makeV1SessionRouter(sessions, screenshots, deviceConfig, timeline, {
          deviceLogs,
          clipboard,
          runs,
          metrics: sessionMetrics,
          failures,
          bugReports,
          marks: recordingMarks,
          proofBundles,
          visibility,
        }),
      );
      app.use('/xenon/api/v1/builds', makeV1BuildRouter(runs, visibility));
      // What happens in the organisation, as it happens (ADR-0040): device states and sessions,
      // without what team pools hide from the viewer (ADR-0038).
      const { LiveEvents } = await import('./events/LiveEvents');
      const { makeV1EventsRouter } = await import('./routers/v1-events.router');
      const liveEvents = new LiveEvents(db, visibility);
      closers.push(() => liveEvents.close());
      liveEventsCloser = (match, reason) => liveEvents.closeWhere(match, reason);
      // Tests wait on its viewers (a stream is subscribed before they revoke).
      (server as any).liveEvents = liveEvents;
      app.use('/xenon/api/v1/events', makeV1EventsRouter(liveEvents, resolver));
      app.use(
        '/xenon/api/v1/session-groups',
        makeV1SessionGroupRouter(sessions, proofBundles, visibility),
      );
      // v1 webhooks (ADR-0028): events are queued by the changes they report (the device-event
      // trigger, SessionHistory); this worker sends them.
      const { WebhookEndpointService } = await import('./webhooks/v1/WebhookEndpointService');
      const { WebhookWorker } = await import('./webhooks/v1/WebhookWorker');
      const { makeV1WebhookRouter } = await import('./routers/v1-webhook.router');
      const allowPrivate = config.webhookAllowPrivate === true;
      app.use(
        '/xenon/api/v1/webhooks',
        makeV1WebhookRouter(new WebhookEndpointService(db, { audit, allowPrivate })),
      );
      const webhookWorker = new WebhookWorker({
        db,
        audit,
        allowPrivate,
        retentionDays: config.webhookRetentionDays,
      });
      webhookWorker.start();
      closers.push(() => void webhookWorker.stop());
      appLibrary?.attachDevices({
        leases,
        gateway,
        creatorOf: (sessionId, orgId) => sessions.creatorOf(sessionId, orgId),
      });
      closers.push(() => {
        leases.stopSweep();
        cleanup.stop();
        sessions.stop();
        sdkLeases.stop();
        void relay.close();
        void automation.close();
        void networkTunnels.close();
        void gateway.close();
      });
      log.info('Node protocol v1 gateway listening on /ws/nodes');
    } catch (err: any) {
      log.warn('Node protocol v1 gateway not started: ' + err.message);
    }
  }

  // ── Dashboard services + router ───
  try {
    const { getDbClient } = await import('@xenon/core');
    const { createDashboardRouter } = await import('./routers/dashboard.router');
    const { joinOrgRoom } = await import('./dashboard/DashboardBroadcaster');
    const { DashboardEventHandler } = await import('./dashboard/DashboardEventHandler');
    const { FailureAnalysisService } = await import('./dashboard/FailureAnalysisService');
    const { MetricsService } = await import('./dashboard/services/metrics-service');
    const { WebConfigService } = await import('./dashboard/services/config-service');
    const { AIService } = await import('./services/AIService');

    const prisma = getDbClient();
    const metricsService = new MetricsService(prisma);
    const configService = new WebConfigService(prisma);
    const aiService = new AIService({
      aiProvider: process.env.XENON_AI_PROVIDER as any,
      aiModel: process.env.XENON_AI_MODEL,
      anthropicApiKey: process.env.ANTHROPIC_API_KEY,
      geminiApiKey: process.env.GEMINI_API_KEY,
      openaiApiKey: process.env.OPENAI_API_KEY,
    });
    const failureAnalysis = new FailureAnalysisService(prisma, aiService);

    app.use('/xenon/api/dashboard', createDashboardRouter(prisma));
    // Services retained for event handler + future wiring
    void configService;

    // Initialize broadcaster on the existing io instance
    const broadcaster = new DashboardBroadcaster(io);
    const _eventHandler = new DashboardEventHandler(
      prisma,
      broadcaster,
      metricsService,
      failureAnalysis,
    );

    // Browser clients join their own organisation's room
    io.of('/dashboard').on('connection', (socket) => {
      joinOrgRoom(socket);
      log.info(`Dashboard client connected: ${socket.id}`);
    });

    log.info('Dashboard services mounted at /xenon/api/dashboard');
  } catch (err: any) {
    log.warn('Failed to mount dashboard services: ' + err.message);
  }

  // ── Session lifecycle monitors (stub data sources for now) ───
  try {
    const { SessionHeartbeatMonitor } = await import('./session/SessionHeartbeatMonitor');
    const { QueueProcessor } = await import('./session/QueueProcessor');
    const { getDbClient } = await import('@xenon/core');
    const prisma: any = getDbClient();

    // Startup recovery of orphaned sessions is `recoverOrphanedSessions` (below), run by the
    // entry point: the legacy SessionRecovery failed every running row, live v1 sessions too.

    // SessionHeartbeatMonitor — Prisma + NodeRegistry backed
    const findSocketByNodeId = (nodeId: string): string | null => {
      const node = nodeRegistry.getAll().find((n) => n.nodeId === nodeId);
      return node ? ((node as any).socketId ?? null) : null;
    };

    const heartbeatMonitor = new SessionHeartbeatMonitor({
      intervalMs: 5_000,
      getActiveSessions: async () => {
        const rows = await prisma.session.findMany({
          where: { status: 'running' },
          select: { id: true, nodeId: true },
        });
        const active: { sessionId: string; nodeSocketId: string }[] = [];
        for (const r of rows) {
          const socketId = findSocketByNodeId(r.nodeId);
          if (socketId) active.push({ sessionId: r.id, nodeSocketId: socketId });
        }
        return active;
      },
      checkSessionHealth: async (session) => {
        // Healthy = owning Node socket still registered and not dead
        const liveSocket = nodeRegistry
          .getAll()
          .some((n) => (n as any).socketId === session.nodeSocketId && !(n as any).isDead);
        return liveSocket
          ? { isHealthy: true }
          : { isHealthy: false, errorType: 'DEAD_DRIVER', message: 'Node socket unreachable' };
      },
      onSessionDead: async (sessionId, reason) => {
        const row = await prisma.session
          .update({
            where: { id: sessionId },
            data: { status: 'failed', failureReason: reason, endTime: new Date() },
          })
          .catch((err: any) => {
            log.warn(`Failed to mark session ${sessionId} dead: ${err.message}`);
            return null;
          });
        EventBus.emit(WebhookEventTypes.SESSION_FAIL, {
          orgId: row?.organizationId,
          sessionId,
          failureReason: reason,
        });
      },
      thresholdDegraded: 1,
      thresholdSuspect: 3,
      thresholdDead: 6,
    });
    heartbeatMonitor.start();
    closers.push(() => heartbeatMonitor.stop());
    log.info('SessionHeartbeatMonitor started (Prisma-backed)');

    // QueueProcessor — Prisma-backed
    const queueProcessor = new QueueProcessor({
      intervalMs: 10_000,
      findExpiredEntries: async () => {
        const now = Date.now();
        const rows = await prisma.pendingSession.findMany({
          where: { timeoutAt: { not: null, lte: now } },
        });
        return rows as any;
      },
      markPendingFailed: async (id: number) => {
        await prisma.pendingSession.delete({ where: { id } }).catch(() => {});
      },
      getAllPendingSessions: async () => {
        const rows = await prisma.pendingSession.findMany({ orderBy: { createdAt: 'asc' } });
        return rows as any;
      },
      getDeviceCountsByPlatform: async (platform: string) => {
        const [matched, available] = await Promise.all([
          prisma.device.count({ where: { platform } }),
          prisma.device.count({
            where: { platform, busy: false, offline: false, userBlocked: false },
          }),
        ]);
        return { matched, available };
      },
      getAverageSessionDuration: async (platform: string) => {
        // Average over last 50 completed sessions for this platform
        const rows = await prisma.session.findMany({
          where: {
            devicePlatform: platform,
            // codebase normalizes passed→success (see DashboardCommands.normalize)
            status: { in: ['success', 'failed'] },
            endTime: { not: null },
          },
          orderBy: { endTime: 'desc' },
          take: 50,
          select: { startTime: true, endTime: true },
        });
        if (rows.length === 0) return 60_000; // default 60s
        const total = rows.reduce((sum: number, r: any) => {
          const dur = r.endTime
            ? new Date(r.endTime).getTime() - new Date(r.startTime).getTime()
            : 0;
          return sum + Math.max(0, dur);
        }, 0);
        return Math.floor(total / rows.length);
      },
    });
    queueProcessor.start();
    closers.push(() => queueProcessor.stop());
    log.info('QueueProcessor started (Prisma-backed)');
  } catch (err: any) {
    log.warn('Session lifecycle wiring failed: ' + err.message);
  }

  // ── Reservations (/xenon/api/reservation, plugin-compatible) and their expiry sweep ───
  try {
    const { LeaseService: ReservationLeases } = await import('./lease/LeaseService');
    const { ReservationManager } = await import('./reservation/ReservationManager');
    const { createReservationRouter } = await import('./routers/reservation.router');
    const prisma: any = getDbClient();
    const reservationManager = new ReservationManager(
      new ReservationLeases(prisma as any),
      prisma,
      undefined,
      audit,
    );
    reservationManager.startSweep();
    closers.push(() => reservationManager.stopSweep());
    app.use('/xenon/api/reservation', createReservationRouter(reservationManager, visibility));
  } catch (err: any) {
    log.warn('Reservation routes not mounted: ' + err.message);
  }

  // ── Legacy routers (Apps, Device Management, webhooks) ───
  try {
    const path = await import('path');
    const { getDbClient, EventBus, WebhookEventTypes } = await import('@xenon/core');
    const { AppRepository } = await import('./apps/AppRepository');
    const { AppInstaller } = await import('./apps/AppInstaller');
    const { createAppRouter } = await import('./routers/app.router');
    const fileUpload = (await import('express-fileupload')).default;
    const { createAppInstallRouter } = await import('./routers/app-install.router');
    const { DeviceBlockManager } = await import('./reservation/DeviceBlockManager');
    const { DeviceAdminService: BlockAdmin } = await import('./device/DeviceAdminService');
    const { createDeviceMgmtRouter } = await import('./routers/device-mgmt.router');
    const { WebhookRegistry } = await import('./webhooks/WebhookRegistry');
    const { WebhookDispatcher } = await import('./webhooks/WebhookDispatcher');
    const { WebhookDeliveryLog } = await import('./webhooks/WebhookDeliveryLog');
    const axios = await import('axios');

    const prisma: any = getDbClient();
    const appsPath = process.env.XENON_APPS_PATH ?? path.join(process.cwd(), 'xenon-apps');

    // AppRepository + router
    const appRepo = new AppRepository(prisma, appsPath);
    app.use(
      '/xenon/api/apps',
      fileUpload({
        useTempFiles: true,
        tempFileDir: path.join(appsPath, '.tmp'),
        limits: { fileSize: 2 * 1024 * 1024 * 1024 }, // 2 GB cap
        abortOnLimit: true,
      }),
      createAppRouter(appRepo),
    );

    // AppInstaller + router
    const nodeLookup = {
      findNodeForDevice: async (udid: string) => {
        for (const node of nodeRegistry.getAll()) {
          if (node.devices.some((d: any) => d.udid === udid)) {
            return { nodeId: node.nodeId, socketId: (node as any).socketId };
          }
        }
        return null;
      },
    };
    const { randomUUID } = await import('crypto');
    const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
    const controlProxyAdapter = {
      sendInstallCommand: async (
        socketId: string,
        udid: string,
        src: string,
        plat: string,
      ): Promise<{ success: boolean; message?: string }> => {
        const normalized = String(plat).toLowerCase();
        if (normalized !== 'ios' && normalized !== 'android') {
          return { success: false, message: `Unsupported platform: ${plat}` };
        }
        const platform = normalized as 'android' | 'ios';
        const installId = randomUUID();
        const payload = { installId, udid, appSource: src, platform };

        return new Promise((resolve) => {
          const targetSocket = io.of('/nodes').sockets.get(socketId);
          if (!targetSocket) {
            resolve({ success: false, message: `Node socket ${socketId} not connected` });
            return;
          }

          const cleanup = () => {
            clearTimeout(timer);
            targetSocket.off(NodeEvents.INSTALL_RESULT, listener);
            targetSocket.off('disconnect', onDisconnect);
          };

          const timer = setTimeout(() => {
            cleanup();
            resolve({ success: false, message: `Install timed out after ${INSTALL_TIMEOUT_MS}ms` });
          }, INSTALL_TIMEOUT_MS);

          const listener = (result: any) => {
            if (result?.installId !== installId) return;
            cleanup();
            resolve({ success: !!result.success, message: result.message });
          };

          const onDisconnect = () => {
            cleanup();
            resolve({
              success: false,
              message: `Node socket ${socketId} disconnected during install`,
            });
          };

          targetSocket.on(NodeEvents.INSTALL_RESULT, listener);
          targetSocket.once('disconnect', onDisconnect);
          targetSocket.emit(HubEvents.INSTALL_APP, payload);
          log.info(`Sent install-app ${installId} to socket ${socketId} for device ${udid}`);
        });
      },
    };
    const installer = new AppInstaller(appRepo, nodeLookup, controlProxyAdapter);
    const hubBaseUrl = `http://localhost:${config.port}`;
    app.use(CONTROL_BASE_PATH, createAppInstallRouter(installer, hubBaseUrl));

    // DeviceBlockManager + router
    const deviceBlockManager = new DeviceBlockManager(prisma, new BlockAdmin(prisma, { audit }));
    app.use('/xenon/api/devices', createDeviceMgmtRouter(deviceBlockManager, visibility));

    // Webhook dispatcher subscription to EventBus
    const webhookRegistry = new WebhookRegistry(prisma);
    const deliveryLog = new WebhookDeliveryLog(prisma);
    const httpPost = async (url: string, body: any, headers?: Record<string, string>) => {
      const res = await axios.default.post(url, body, { headers });
      return { status: res.status };
    };
    const dispatcher = new WebhookDispatcher(webhookRegistry, httpPost, deliveryLog);

    // Webhook REST router
    const { createWebhookRouter } = await import('./routers/webhook.router');
    app.use('/xenon/api/webhooks', createWebhookRouter(webhookRegistry, dispatcher));

    const allEvents = Object.values(WebhookEventTypes);
    for (const eventType of allEvents) {
      const onEvent = (payload: any) => {
        dispatcher.dispatch(eventType as string, payload).catch((err: any) => {
          log.warn(`Webhook dispatch failed for ${eventType}: ${err.message}`);
        });
      };
      EventBus.on(eventType as string, onEvent);
      closers.push(() => EventBus.off(eventType as string, onEvent));
    }

    log.info(
      `Plan 7 routers mounted; WebhookDispatcher subscribed to ${allEvents.length} event types`,
    );
  } catch (err: any) {
    log.warn('Legacy router wiring failed: ' + err.message);
  }

  // Control proxy: forwards device control requests to the Node that owns the target device.
  // Uses axios as the default HTTP client. NodeRegistry lookup shim maps UDID → Node address.
  try {
    const axios = await import('axios');
    const { createControlProxyRouter } = await import('./routers/control-proxy');

    const controlProxyRouter = createControlProxyRouter({
      nodeRegistry: {
        findNodeByDeviceUdid: (udid: string) => {
          for (const node of nodeRegistry.getAll()) {
            if (node.devices.some((d: any) => d.udid === udid)) {
              return { id: node.nodeId, address: `http://${node.host}:${node.port}` };
            }
          }
          return null;
        },
      },
      httpClient: {
        get: (url: string, config?: any) => axios.default.get(url, config),
        post: (url: string, data?: any, config?: any) => axios.default.post(url, data, config),
      },
    });
    // Already behind the /xenon/api guard; named again so the proxy never depends on mount order.
    app.use(CONTROL_BASE_PATH, apiAuth, controlProxyRouter);
    log.info('Control proxy mounted at ' + CONTROL_BASE_PATH);
  } catch (err: any) {
    log.warn('Failed to mount control proxy: ' + err.message);
  }

  return Object.assign(server, {
    recoverOrphanedSessions: async (): Promise<number> => {
      const { SessionHistory } = await import('./session/SessionHistory');
      let history = sessionHistoryForRecovery;
      if (!history) {
        history = new SessionHistory(getDbClient());
        history.audit = audit;
      }
      return history.recoverOrphans();
    },
  });
}
