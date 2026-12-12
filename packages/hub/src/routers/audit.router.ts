import { Router, type Request, type Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import {
  AUDIT_ACTIONS,
  EXPORT_LIMIT_MAX,
  LIST_LIMIT_MAX,
  type AuditFilter,
  type AuditService,
} from '../audit/AuditService';

const log = createLogger('AuditRouter');

class BadQuery extends Error {}

function one(v: unknown): string | undefined {
  if (Array.isArray(v)) v = v[0];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function date(v: unknown, name: string): Date | undefined {
  const s = one(v);
  if (s === undefined) return undefined;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new BadQuery(`${name} must be an ISO 8601 time`);
  return d;
}

function cursor(v: unknown): string | undefined {
  const s = one(v);
  if (s === undefined) return undefined;
  if (!/^\d{1,19}$/.test(s)) throw new BadQuery('cursor must be a record id');
  return s;
}

function limit(v: unknown, max: number): number | undefined {
  const s = one(v);
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new BadQuery(`limit must be an integer from 1 to ${max}`);
  }
  return n;
}

function filterOf(q: Request['query']): AuditFilter {
  const action = one(q.action);
  if (action && !(AUDIT_ACTIONS as readonly string[]).includes(action)) {
    throw new BadQuery(`unknown action "${action.slice(0, 40)}"`);
  }
  const outcome = one(q.outcome);
  if (outcome && outcome !== 'success' && outcome !== 'failure') {
    throw new BadQuery('outcome must be success or failure');
  }
  return {
    action,
    actorId: one(q.actorId),
    targetType: one(q.targetType),
    targetId: one(q.targetId),
    outcome: outcome as AuditFilter['outcome'],
    from: date(q.from, 'from'),
    to: date(q.to, 'to'),
  };
}

/**
 * The organisation's audit trail (ADR-0014), mounted at /xenon/api/v1/audit. Reading and exporting
 * need `audit:read`; both see the caller's organisation only. There is deliberately no route that
 * changes or removes a record.
 */
export function makeAuditRouter(audit: AuditService): Router {
  const router = Router();
  const canRead = requirePermission('audit:read');

  const fail = (res: Response, err: unknown) => {
    if (err instanceof BadQuery) {
      res.status(400).json({ error: err.message });
      return;
    }
    log.error(`Audit read failed: ${(err as Error)?.message}`);
    if (!res.headersSent) res.status(500).json({ error: 'Audit log unavailable' });
    else res.end();
  };

  // GET /xenon/api/v1/audit?action=&actorId=&targetType=&targetId=&outcome=&from=&to=&limit=&cursor=
  router.get('/', canRead, async (req, res) => {
    try {
      const filter = filterOf(req.query);
      const page = await audit.list(req.principal!.orgId, filter, {
        limit: limit(req.query.limit, LIST_LIMIT_MAX),
        before: cursor(req.query.cursor),
      });
      res.json(page);
    } catch (err) {
      fail(res, err);
    }
  });

  // GET /xenon/api/v1/audit/export: NDJSON, one record per line, newest first.
  router.get('/export', canRead, async (req, res) => {
    try {
      const filter = filterOf(req.query);
      const max = limit(req.query.limit, EXPORT_LIMIT_MAX) ?? EXPORT_LIMIT_MAX;
      const before = cursor(req.query.cursor);
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="xenon-audit.ndjson"');
      res.setHeader('Cache-Control', 'no-store');
      let count = 0;
      let last: string | null = null;
      let gone = false;
      res.once('close', () => (gone = true));
      for await (const record of audit.export(req.principal!.orgId, filter, {
        limit: max,
        before,
      })) {
        if (gone) return;
        if (!res.write(JSON.stringify(record) + '\n')) {
          // A client that went away never drains: stop instead of waiting for ever.
          await new Promise((resolve) => {
            res.once('drain', resolve);
            res.once('close', resolve);
          });
        }
        count++;
        last = record.id;
      }
      // When the cap was reached there may be more: the trailer says where to continue.
      if (count === max && last) res.write(JSON.stringify({ next: last }) + '\n');
      res.end();
    } catch (err) {
      fail(res, err);
    }
  });

  return router;
}
