import { Router } from 'express';
import type { RunHistory } from '../session/RunHistory';
import type { TeamVisibility } from '../teams/TeamVisibility';

const MAX_TEXT = 200;

/**
 * The organisation's builds (`/xenon/api/v1/builds`, EXE-012): sessions grouped by the
 * `xenon:build` capability, with their counts. Any member may read, as with sessions.
 *
 *   GET /           builds, most recently active first (?q=&since=&limit=&before=&beforeName=)
 *   GET /by-name    one build (?name=); 404 when this organisation has no session in it
 *
 * A build is addressed by its name in the query, never in the path: names may hold `/` or `%`.
 * Its sessions, totals and export are `/v1/sessions`, `/summary` and `/export` with `?build=`.
 */
export function makeV1BuildRouter(runs: RunHistory, visibility?: TeamVisibility): Router {
  const router = Router();

  const text = (v: unknown): string | undefined | null => {
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || v.length > MAX_TEXT) return null;
    return v.trim() === '' ? undefined : v.trim();
  };
  const time = (v: unknown): Date | undefined | null => {
    const t = text(v);
    if (t === undefined || t === null) return t;
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? null : d;
  };

  router.get('/', async (req, res) => {
    const q = text(req.query.q);
    const since = time(req.query.since);
    const before = time(req.query.before);
    const beforeName = typeof req.query.beforeName === 'string' ? req.query.beforeName : undefined;
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    if (q === null || since === null || before === null) {
      return res.status(400).json({ error: 'q, since and before must each be given once' });
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      return res.status(400).json({ error: 'limit must be a positive whole number' });
    }
    try {
      const scope = (await visibility?.runScope(req.principal!)) ?? null;
      res.json(
        await runs.builds(req.principal!.orgId, { q, since, limit, before, beforeName, scope }),
      );
    } catch {
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.get('/by-name', async (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name : undefined;
    if (!name || name.length > MAX_TEXT) {
      return res.status(400).json({ error: 'name is required' });
    }
    try {
      const build = await runs.build(
        req.principal!.orgId,
        name,
        (await visibility?.runScope(req.principal!)) ?? null,
      );
      if (!build) return res.status(404).json({ error: 'unknown build' });
      res.json(build);
    } catch {
      res.status(500).json({ error: 'internal error' });
    }
  });

  return router;
}
