import { Router, Request, Response, NextFunction } from 'express';

/**
 * Dashboard REST router.
 *
 * Exposes read-mostly endpoints consumed by the Xenon dashboard frontend:
 *   - GET /session                   list sessions with filters
 *   - GET /session/:sessionId/...    session-scoped resources
 *   - GET /build                     list builds with aggregated counts
 *   - GET /config                    list web configs
 *   - GET /config/:key               fetch a single web config entry
 *   - PUT /config/:key               upsert a web config entry
 *   - GET /metrics                   dashboard-level metrics summary
 *
 * The router takes a Prisma-like client (`any`) so it can be used with
 * both the real Prisma client and a test double.
 */
export function createDashboardRouter(prisma: any): Router {
  const router = Router();

  // ---------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------

  router.get('/session', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { status, platform, buildId, query } = req.query as Record<string, string | undefined>;

      const where: any = {};
      if (status) where.status = status;
      if (platform) where.devicePlatform = platform;
      if (buildId) where.buildId = buildId;

      if (query) {
        where.OR = [
          { id: { contains: query } },
          { name: { contains: query } },
          { deviceUdid: { contains: query } },
          { deviceName: { contains: query } },
          { failureCategory: { contains: query } },
        ];
      }

      const sessions = await prisma.session.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 200,
      });

      res.json(sessions);
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------------------
  // Session-scoped middleware: validate session exists (unless manual_ prefix)
  // ---------------------------------------------------------------------------

  const ensureSession = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { sessionId } = req.params;

      // Manual sessions (created directly by the dashboard) are not persisted
      // in the `session` table — skip the DB existence check.
      if (sessionId && sessionId.startsWith('manual_')) {
        return next();
      }

      const session = await prisma.session.findFirst({ where: { id: sessionId } });
      if (!session) {
        return res.status(404).json({ error: true, message: `Session ${sessionId} not found` });
      }

      (req as any).session = session;
      return next();
    } catch (err) {
      return next(err);
    }
  };

  router.get(
    '/session/:sessionId/session_log',
    ensureSession,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { sessionId } = req.params;
        const logs = await prisma.sessionLog.findMany({
          where: { sessionId },
          orderBy: { createdAt: 'asc' },
        });
        res.json(logs);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/session/:sessionId/device_log',
    ensureSession,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { sessionId } = req.params;
        const logs = await prisma.log.findMany({
          where: { sessionId, logType: 'DEVICE' },
          orderBy: { createdAt: 'asc' },
        });
        res.json(logs);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/session/:sessionId/profiling',
    ensureSession,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { sessionId } = req.params;
        const rows = await prisma.profiling.findMany({
          where: { sessionId },
          orderBy: { createdAt: 'asc' },
        });
        res.json(rows);
      } catch (err) {
        next(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Builds
  // ---------------------------------------------------------------------------

  router.get('/build', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const builds = await prisma.build.findMany({
        include: {
          _count: { select: { sessions: true } },
          sessions: { select: { status: true } },
        },
        orderBy: { createdAt: 'desc' },
      });

      const enriched = builds.map((b: any) => {
        const sessions: Array<{ status: string }> = b.sessions || [];
        const passedCount = sessions.filter((s) => s.status === 'success' || s.status === 'passed').length;
        const failedCount = sessions.filter((s) => s.status === 'failed' || s.status === 'error').length;
        const runningCount = sessions.filter((s) => s.status === 'running').length;
        const { sessions: _omit, _count, ...rest } = b;
        return {
          ...rest,
          sessionCount: _count?.sessions ?? sessions.length,
          passedCount,
          failedCount,
          runningCount,
        };
      });

      res.json(enriched);
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------------------
  // Web config
  // ---------------------------------------------------------------------------

  router.get('/config', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const rows = await prisma.webConfig.findMany();
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  router.get('/config/:key', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const row = await prisma.webConfig.findUnique({ where: { key: req.params.key } });
      if (!row) return res.status(404).json({ error: true, message: 'Config key not found' });
      return res.json(row);
    } catch (err) {
      return next(err);
    }
  });

  router.put('/config/:key', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { key } = req.params;
      const value = (req.body && req.body.value) ?? req.body;
      const row = await prisma.webConfig.upsert({
        where: { key },
        update: { value },
        create: { key, value },
      });
      res.json(row);
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------------------
  // Metrics
  // ---------------------------------------------------------------------------

  router.get('/metrics', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const sessions = await prisma.session.findMany({
        select: { status: true, devicePlatform: true },
      });

      const total = sessions.length;
      const byStatus: Record<string, number> = {};
      const byPlatform: Record<string, number> = {};
      for (const s of sessions) {
        if (s.status) byStatus[s.status] = (byStatus[s.status] || 0) + 1;
        if (s.devicePlatform) byPlatform[s.devicePlatform] = (byPlatform[s.devicePlatform] || 0) + 1;
      }

      res.json({ total, byStatus, byPlatform });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
