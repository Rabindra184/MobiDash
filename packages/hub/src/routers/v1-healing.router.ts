import type { TeamVisibility } from '../teams/TeamVisibility';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import { can } from '../auth/principal';
import {
  hotspotStatus,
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
 *   GET  /hotspots?windowDays&limit&tier&platform&status        the plugin's hotspots
 *   GET  /hotspots/violations?windowDays&minHealCount&tier&platform&build   the CI gate
 *   POST /digest/send { windowDays, limit, minHealCount }      `webhooks:manage`
 *
 * At the plugin's own path only (`pluginAliases`), its older reads, in its shapes:
 *
 *   GET  /selector?value&windowDays          one selector by its text
 *   GET  /state/muted?limit&offset           muted selectors
 *   GET  /state/:strategy/:value?appId       one selector's state, `{ state: null }` if none
 *
 * Reading needs `devices:read`, deciding `sessions:create`. Everything is the caller's
 * organisation's: another one's selector is not found. Heals on devices hidden from the caller
 * (team pools, ADR-0038) are left out of every read, inside the query when it counts them.
 */
export function makeHealingRouter(
  health: SelectorHealthService,
  visibility?: TeamVisibility,
  options: { pluginAliases?: boolean } = {},
): Router {
  const router = Router();
  /** Udids hidden from the caller (team pools, ADR-0038): each read leaves them out in SQL. */
  const hiddenOf = async (req: Request): Promise<Set<string>> =>
    (await visibility?.hiddenUdids(req.principal!)) ?? new Set<string>();
  const read = requirePermission('devices:read');
  /** The plugin's `parseInt` reading, clamped; anything unreadable is the fallback. */
  const intIn = (value: unknown, min: number, max: number, fallback: number) => {
    const n = parseInt(String(value ?? ''), 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };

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
      // One session they may see (their own included, on any device) is shown whole.
      res.json(
        await health.events(
          req.principal!.orgId,
          { sessionId, limit: req.query.limit },
          sessionId ? [] : await hiddenOf(req),
        ),
      );
    } catch (err) {
      fail(res, err, 'events');
    }
  });

  router.get('/selector-health', read, async (req, res) => {
    try {
      res.json(
        await health.selectorHealth(
          req.principal!.orgId,
          {
            selector: str(req.query.selector),
            appId: str(req.query.appId),
            limit: req.query.limit,
          },
          await hiddenOf(req),
        ),
      );
    } catch (err) {
      fail(res, err, 'selector health');
    }
  });

  router.get('/summary', read, async (req, res) => {
    try {
      res.json(
        await health.summary(
          req.principal!.orgId,
          { windowDays: req.query.windowDays },
          await hiddenOf(req),
        ),
      );
    } catch (err) {
      fail(res, err, 'summary');
    }
  });

  router.get('/selectors', read, async (req, res) => {
    try {
      const list = await health.selectors(req.principal!.orgId, req.query, await hiddenOf(req));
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
      const detail = await health.detail(
        req.principal!.orgId,
        key,
        { days: req.query.days },
        await hiddenOf(req),
      );
      if (!detail)
        return res.status(404).json({ error: 'not_found', message: 'Selector not found' });
      res.json({
        ...detail,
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

  router.get('/hotspots', read, async (req, res) => {
    try {
      const windowDays = intIn(req.query.windowDays, 1, 365, 30);
      const tier = str(req.query.tier) ?? null;
      const platform = str(req.query.platform) ?? null;
      const status = hotspotStatus(req.query.status);
      const agg = await health.hotspots(
        req.principal!.orgId,
        { windowDays, limit: intIn(req.query.limit, 1, 100, 20), tier, platform, status },
        await hiddenOf(req),
      );
      res.json({
        windowDays,
        totalScanned: agg.totalHeals,
        filters: { tier, platform, status },
        hotspots: agg.hotspots,
      });
    } catch (err) {
      fail(res, err, 'hotspots');
    }
  });

  // The CI gate: always 200, the pipeline decides what a violation means.
  router.get('/hotspots/violations', read, async (req, res) => {
    try {
      const windowDays = intIn(req.query.windowDays, 1, 365, 7);
      const minHealCount = intIn(req.query.minHealCount, 1, 1000, 5);
      const tier = str(req.query.tier) ?? null;
      const platform = str(req.query.platform) ?? null;
      const buildId = str(req.query.build) ?? null;
      const agg = await health.hotspots(
        req.principal!.orgId,
        { windowDays, limit: 100, tier, platform, build: buildId, minHealCount },
        await hiddenOf(req),
      );
      res.json({
        windowDays,
        minHealCount,
        filters: { tier, platform, buildId },
        violationCount: agg.hotspots.length,
        totalHeals: agg.totalHeals,
        distinctSelectors: agg.distinctSelectors,
        violations: agg.hotspots,
      });
    } catch (err) {
      fail(res, err, 'violations');
    }
  });

  router.post('/digest/send', requirePermission('webhooks:manage'), async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pick = (name: string) => body[name] ?? req.query[name];
    try {
      // Held to a team-limited key even for an admin: the digest leaves for the caller's webhooks.
      const hidden = (await visibility?.hiddenUdidsHeldToTeam(req.principal!)) ?? [];
      res.json(
        await health.sendDigest(
          req.principal!,
          {
            windowDays: intIn(pick('windowDays'), 1, 365, 7),
            limit: intIn(pick('limit'), 1, 20, 5),
            minHealCount: intIn(pick('minHealCount'), 1, 1000, 2),
          },
          hidden,
        ),
      );
    } catch (err) {
      fail(res, err, 'digest');
    }
  });

  if (options.pluginAliases) {
    router.get('/selector', read, async (req, res) => {
      const value = typeof req.query.value === 'string' ? req.query.value : '';
      if (!value || value.length > MAX_SELECTOR) {
        return res.status(400).json({ error: true, message: 'value query param is required' });
      }
      try {
        res.json(
          await health.pluginSelector(
            req.principal!.orgId,
            value,
            intIn(req.query.windowDays, 1, 365, 30),
            await hiddenOf(req),
          ),
        );
      } catch (err) {
        fail(res, err, 'selector');
      }
    });

    router.get('/state/muted', read, async (req, res) => {
      try {
        res.json(
          await health.pluginMuted(
            req.principal!.orgId,
            {
              limit: intIn(req.query.limit, 1, 200, 50),
              offset: intIn(req.query.offset, 0, 1_000_000, 0),
            },
            await hiddenOf(req),
          ),
        );
      } catch (err) {
        fail(res, err, 'muted selectors');
      }
    });

    // Express has decoded the parameters once: a selector's `/` arrives as `%2F`.
    router.get('/state/:strategy/:value', read, async (req, res) => {
      const { strategy, value } = req.params;
      const appId = typeof req.query.appId === 'string' ? req.query.appId : undefined;
      if (value.length > MAX_SELECTOR || strategy.length > 100 || (appId?.length ?? 0) > 200) {
        return res.status(400).json({ error: true, message: 'selector too long' });
      }
      try {
        res.json(await health.pluginState(req.principal!.orgId, strategy, value, appId));
      } catch (err) {
        fail(res, err, 'selector state');
      }
    });
  }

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
