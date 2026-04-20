import type { PrismaClient } from '@prisma/client';
import { createLogger } from '../logger';
import type { IHealEtalonStore, LocatorSignature } from './HealEtalonService';

const log = createLogger('PrismaEtalonStore');

export class PrismaHealEtalonStore implements IHealEtalonStore {
  private firstFailureLogged = false;

  constructor(private prisma: PrismaClient) {}

  private report(err: Error, op: string, selector: string): void {
    if (!this.firstFailureLogged) {
      this.firstFailureLogged = true;
      log.error(
        `Etalon ${op} failed (first occurrence, selector=${selector}): ${err.message}. ` +
          `Check that migrations are applied (prisma migrate deploy).`,
      );
      return;
    }
    log.warn(`Etalon ${op} failed (selector=${selector}): ${err.message}`);
  }

  async saveSignature(sig: LocatorSignature): Promise<void> {
    try {
      // TODO(post-prisma-generate): remove `as any` once prisma client regenerates with `path` column.
      await (this.prisma as any).locatorEtalon.upsert({
        where: { selector: sig.selector },
        update: {
          strategy: sig.strategy,
          attributes: JSON.stringify(sig.attributes),
          nodeName: sig.nodeName,
          path: sig.path ? JSON.stringify(sig.path) : null,
          lastSeen: new Date(sig.lastSeen),
        },
        create: {
          selector: sig.selector,
          strategy: sig.strategy,
          attributes: JSON.stringify(sig.attributes),
          nodeName: sig.nodeName,
          path: sig.path ? JSON.stringify(sig.path) : null,
          lastSeen: new Date(sig.lastSeen),
        },
      });
    } catch (err: any) {
      this.report(err, 'save', sig.selector);
    }
  }

  async getSignature(selector: string): Promise<LocatorSignature | null> {
    try {
      // TODO(post-prisma-generate): remove `as any` once prisma client regenerates with `path` column.
      const row = await (this.prisma as any).locatorEtalon.findUnique({ where: { selector } });
      if (!row) return null;
      return {
        selector: row.selector,
        strategy: row.strategy,
        attributes: safeParse<Record<string, string>>(row.attributes, {}),
        nodeName: row.nodeName,
        path: row.path ? safeParse<any>(row.path, null) : undefined,
        lastSeen: new Date(row.lastSeen).getTime(),
      };
    } catch (err: any) {
      this.report(err, 'load', selector);
      return null;
    }
  }
}

function safeParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
