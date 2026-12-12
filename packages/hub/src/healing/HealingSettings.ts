/**
 * An organisation's own self-healing default (docs/adr/0031): whether a /wd/hub session that does
 * not say heals and learns. Its admins set it on Selector Health (`healing:manage`); without a
 * row the Hub's `XENON_SELF_HEALING` applies, and a session's own `xenon:selfHealing` wins over
 * both.
 *
 * Read once per session start, so it is cached per organisation for 30 s. A change made through
 * this Hub is felt at once; other Hubs pick it up within the 30 s.
 */
import { createLogger } from '@xenon-device-management/core';
import { audited, type AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import type { Principal } from '../auth/principal';

const log = createLogger('HealingSettings');

export const HEALING_SETTINGS_TTL_MS = 30_000;
/** Organisations kept in the cache; the oldest goes first. */
const CACHE_MAX = 1_000;

export interface HealingSettingsView {
  /** The organisation's own choice, or null when the Hub's default applies. */
  enabled: boolean | null;
  /** The Hub's default, `XENON_SELF_HEALING`. */
  hubDefault: boolean;
  /** What a session that does not say gets. */
  effective: boolean;
  updatedAt: string | null;
}

export class HealingSettingsError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** What session start asks: the organisation's own choice, or null for the Hub's default. */
export interface HealingDefaults {
  enabledFor(orgId: string): Promise<boolean | null>;
}

export class HealingSettingsService implements HealingDefaults {
  private readonly db: any;
  private readonly audit: AuditSink | undefined;
  private readonly hubDefault: boolean;
  private readonly now: () => number;
  private readonly cache = new Map<string, { at: number; enabled: boolean | null }>();
  /**
   * Bumped by every change through this Hub: a read that started before one does not cache what
   * it found, which may be the value from before the change. One counter for all organisations,
   * so it stays bounded; a change only costs other reads in flight their cache fill.
   */
  private epoch = 0;

  constructor(opts: {
    db: any;
    /** `XENON_SELF_HEALING`. */
    hubDefault: boolean;
    audit?: AuditSink | null;
    now?: () => number;
  }) {
    this.db = opts.db;
    this.hubDefault = opts.hubDefault;
    this.audit = opts.audit ?? undefined;
    this.now = opts.now ?? Date.now;
  }

  /**
   * The organisation's own choice, or null. Never throws: a row that cannot be read is the last
   * value this Hub knew, else the Hub's default, so a session start never fails on it.
   */
  async enabledFor(orgId: string): Promise<boolean | null> {
    const hit = this.cache.get(orgId);
    if (hit && this.now() - hit.at < HEALING_SETTINGS_TTL_MS) return hit.enabled;
    const epoch = this.epoch;
    try {
      const row = await this.db.healingSettings.findUnique({ where: { organizationId: orgId } });
      const enabled = typeof row?.enabled === 'boolean' ? row.enabled : null;
      if (epoch === this.epoch) this.remember(orgId, enabled);
      return enabled;
    } catch (err) {
      log.warn(`Healing settings of ${orgId} not read: ${(err as Error).message}`);
      // A stale value is closer to what the organisation chose than the Hub's default.
      return this.cache.get(orgId)?.enabled ?? null;
    }
  }

  async view(orgId: string): Promise<HealingSettingsView> {
    const row = await this.db.healingSettings.findUnique({ where: { organizationId: orgId } });
    const enabled = typeof row?.enabled === 'boolean' ? row.enabled : null;
    return {
      enabled,
      hubDefault: this.hubDefault,
      effective: enabled ?? this.hubDefault,
      updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    };
  }

  /**
   * `{ enabled: true | false }` sets the organisation's default; `{ enabled: null }` removes it,
   * so the Hub's applies again.
   */
  async update(principal: Principal, body: Record<string, unknown>): Promise<HealingSettingsView> {
    const orgId = principal.orgId;
    if (!body || !('enabled' in body)) {
      throw new HealingSettingsError('enabled is required: true, false or null');
    }
    const next = body.enabled;
    if (next !== null && typeof next !== 'boolean') {
      throw new HealingSettingsError('enabled is true, false or null');
    }
    const before = await this.view(orgId);
    await audited(
      this.audit,
      {
        orgId,
        action: 'healing.settings_update',
        actor: actorOf(principal),
        target: { type: 'organization', id: orgId },
        // Audit details are flat: the organisation's own value (null: none) and what applied.
        detail: {
          enabledBefore: before.enabled,
          enabledAfter: next,
          effectiveBefore: before.effective,
          effectiveAfter: next ?? this.hubDefault,
        },
      },
      () =>
        next === null
          ? this.db.healingSettings.deleteMany({ where: { organizationId: orgId } })
          : this.db.healingSettings.upsert({
              where: { organizationId: orgId },
              create: { organizationId: orgId, enabled: next, updatedBy: principal.actor.id },
              update: { enabled: next, updatedBy: principal.actor.id },
            }),
    );
    this.epoch++;
    this.remember(orgId, next);
    return this.view(orgId);
  }

  private remember(orgId: string, enabled: boolean | null): void {
    this.cache.delete(orgId);
    this.cache.set(orgId, { at: this.now(), enabled });
    if (this.cache.size > CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }
}
