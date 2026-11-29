import type { TeamVisibility } from '../teams/TeamVisibility';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '@xenon/core';
import { requirePermission } from '../auth/middleware';
import { can } from '../auth/principal';
import {
  SELECTOR_ACTIONS,
  SelectorStateError,
  type SelectorAction,
  type SelectorHealthService,
  type SelectorKey,
} from '../healing/SelectorHealthService';
import { HealingSettingsError, type HealingSettingsService } from '../healing/HealingSettings';

const log = createLogger('HealingRouter');

const MAX_SELECTOR = 2_000;

/**
 * Self-healing and Selector Health (docs/adr/0031), mounted at `/xenon/api/v1/healing` and, for
 * the plugin's clients, at `/xenon/api/healing`. The routes and field names are the plugin's:
 *
 *   GET  /events?sessionId&limit                 { events, todayCount }
 *   GET  /selector-health?selector&appId&limit   [{ selector, strategy, healCount, ... }]
 *   GET  /summary?windowDays                     { windowDays, current, prior, ... }
 *   GET  /selectors?tab&days&q&platform&sort&page&pageSize
 *   GET  /selectors/detail?strategy&selector&appId&days   404 not_found when unknown
 *   GET  /fingerprint?strategy&selector&appId&platform    attribute names only, never values
 *   POST /selector/state { original_strategy, original_selector, appId?, action, reason? }
 *
 * Reading needs `devices:read`, deciding `sessions:create`. Everything is the caller's
 * organisation's: another one's selector is not found.
 */
export function makeHealingRouter(
  health: SelectorHealthService,
  visibility?: TeamVisibility,
): Router {
  const router = Router();
  // Heals on devices hidden from the caller (team pools, ADR-0038) are left out, unless they
  // asked for one session they may see.
  const unhidden = async <T extends { deviceUdid?: string | null }>(
    req: Request,
    rows: T[],
  ): Promise<T[]> => {
    const hidden = (await visibility?.hiddenUdids(req.principal!)) ?? new Set<string>();
    return hidden.size ? rows.filter((r) => !r.deviceUdid || !hidden.has(r.deviceUdid)) : rows;
  };
  const read = requirePermission('devices:read');

  const fail = (res: Response, err: unknown, what: string) => {
    if (err instanceof SelectorStateError) {
      return res.status(err.status).json({
        error: err.code,
        message: err.message,
        ...(err.currentStatus ? { currentStatus: err.currentStatus } : {}),
      });
    }
    log.error(`${what} failed: ${(err as Error).message}`);
    return res.status(500).json({ error: 'internal', message: 'internal error' });
  };

  const str = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' ? value : undefined;

  /** strategy (may be empty, as in the plugin), selector, appId (empty when unknown). */
  const keyOf = (source: Record<string, unknown>, strategyName: string, selectorName: string) => {
    const strategy =
      typeof source[strategyName] === 'string' ? (source[strategyName] as string) : '';
    const selector = source[selectorName];
    const appId = typeof source.appId === 'string' ? source.appId : '';
    if (typeof selector !== 'string' || !selector || selector.length > MAX_SELECTOR) return null;
    if (strategy.length > 100 || appId.length > 200) return null;
    return { appId, strategy, selector } satisfies SelectorKey;
  };

  router.get('/events', read, async (req, res) => {
    try {
      const sessionId = str(req.query.sessionId);
      if (visibility && sessionId && (await visibility.sessionHidden(req.principal!, sessionId))) {
        return res.json({ events: [] });
      }
      const page = await health.events(req.principal!.orgId, {
        sessionId,
        limit: req.query.limit,
      });
      res.json(sessionId ? page : { ...page, events: await unhidden(req, page.events) });
    } catch (err) {
      fail(res, err, 'events');
    }
  });

  router.get('/selector-health', read, async (req, res) => {
    try {
      res.json(
        await health.selectorHealth(req.principal!.orgId, {
          selector: str(req.query.selector),
          appId: str(req.query.appId),
          limit: req.query.limit,
        }),
      );
    } catch (err) {
      fail(res, err, 'selector health');
    }
  });

  router.get('/summary', read, async (req, res) => {
    try {
      res.json(await health.summary(req.principal!.orgId, { windowDays: req.query.windowDays }));
    } catch (err) {
      fail(res, err, 'summary');
    }
  });

  router.get('/selectors', read, async (req, res) => {
    try {
      const list = await health.selectors(req.principal!.orgId, req.query);
      res.json({ ...list, canAct: can(req.principal!, 'sessions:create') });
    } catch (err) {
      fail(res, err, 'selectors');
    }
  });

  router.get('/selectors/detail', read, async (req: Request, res) => {
    const key = keyOf(req.query, 'strategy', 'selector');
    if (!key)
      return res.status(400).json({ error: 'bad_request', message: 'selector is required' });
    try {
      const detail = await health.detail(req.principal!.orgId, key, { days: req.query.days });
      if (!detail)
        return res.status(404).json({ error: 'not_found', message: 'Selector not found' });
      res.json({
        ...detail,
        recent: await unhidden(req, detail.recent),
        canAct: can(req.principal!, 'sessions:create'),
      });
    } catch (err) {
      fail(res, err, 'detail');
    }
  });

  router.get('/fingerprint', read, async (req, res) => {
    const key = keyOf(req.query, 'strategy', 'selector');
    if (!key)
      return res.status(400).json({ error: 'bad_request', message: 'selector is required' });
    try {
      const view = await health.fingerprintView(req.principal!.orgId, key, str(req.query.platform));
      if (!view) return res.status(404).json({ error: 'not_found', message: 'No fingerprint' });
      res.json(view);
    } catch (err) {
      fail(res, err, 'fingerprint');
    }
  });

  router.post('/selector/state', requirePermission('sessions:create'), async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const key = keyOf(body, 'original_strategy', 'original_selector');
    const action = body.action;
    const reason = body.reason;
    if (!key || !SELECTOR_ACTIONS.includes(action as SelectorAction)) {
      return res.status(400).json({
        error: 'bad_request',
        message: `original_selector and action (${SELECTOR_ACTIONS.join(', ')}) are required`,
      });
    }
    if (
      reason !== undefined &&
      reason !== null &&
      (typeof reason !== 'string' || reason.length > 500)
    ) {
      return res
        .status(400)
        .json({ error: 'bad_request', message: 'reason is text of at most 500 characters' });
    }
    try {
      const state = await health.act(
        req.principal!,
        key,
        action as SelectorAction,
        typeof reason === 'string' && reason.trim() ? reason.trim() : null,
      );
      res.json({ state });
    } catch (err) {
      fail(res, err, 'selector state');
    }
  });

  return router;
}

/**
 * The organisation's self-healing default (docs/adr/0031), on `/xenon/api/v1/healing` only (the
 * plugin's path has no such route):
 *
 *   GET /settings   { enabled, hubDefault, effective, updatedAt }   devices:read
 *   PUT /settings   { enabled: true | false | null }                healing:manage (org admins)
 */
export function makeHealingSettingsRouter(settings: HealingSettingsService): Router {
  const router = Router();
  router.get('/settings', requirePermission('devices:read'), async (req, res) => {
    try {
      res.json(await settings.view(req.principal!.orgId));
    } catch (err) {
      log.error(`healing settings failed: ${(err as Error).message}`);
      res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });
  router.put('/settings', requirePermission('healing:manage'), async (req, res) => {
    try {
      res.json(await settings.update(req.principal!, (req.body ?? {}) as Record<string, unknown>));
    } catch (err) {
      if (err instanceof HealingSettingsError) {
        return res.status(err.status).json({ error: 'bad_request', message: err.message });
      }
      log.error(`healing settings update failed: ${(err as Error).message}`);
      res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });
  return router;
}
