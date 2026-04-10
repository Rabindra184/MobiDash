import { createLogger, ScopedLogger } from '../logger';

export interface LocatorSignature {
  selector: string;
  strategy: string;
  attributes: Record<string, string>;
  nodeName: string;
  path?: any; // JSON representation of resiliotree.Path
  lastSeen: number;
}

// TODO(Task 10): Replace with real PrismaStore-backed etalon store.
interface IHealEtalonStore {
  saveSignature(sig: LocatorSignature): Promise<void>;
  getSignature(selector: string): Promise<LocatorSignature | null>;
}

class InMemoryHealEtalonStore implements IHealEtalonStore {
  private map = new Map<string, LocatorSignature>();
  async saveSignature(sig: LocatorSignature): Promise<void> {
    this.map.set(sig.selector, sig);
  }
  async getSignature(selector: string): Promise<LocatorSignature | null> {
    return this.map.get(selector) ?? null;
  }
}

export class HealEtalonService {
  private logger: ScopedLogger = createLogger('HealEtalonService');
  private store: IHealEtalonStore;

  constructor(store?: IHealEtalonStore) {
    // TODO(Task 10): inject Prisma-backed store via DI instead of default.
    this.store = store ?? new InMemoryHealEtalonStore();
  }

  /**
   * Saves or updates a signature for a successful locator.
   */
  async saveSignature(strategy: string, selector: string, node: any, path?: any): Promise<void> {
    try {
      const attributes: Record<string, string> = {};

      const nodeAttrs = node?.attributes || [];
      const anchorNames = [
        'content-desc',
        'resource-id',
        'text',
        'name',
        'id',
        'hint',
        'label',
        'accessibility-id',
        'value',
        'x',
        'y',
        'width',
        'height',
      ];

      for (let i = 0; i < nodeAttrs.length; i++) {
        const attr = nodeAttrs[i];
        if (anchorNames.includes(attr.name.toLowerCase())) {
          attributes[attr.name.toLowerCase()] = attr.value;
        }
      }

      const signature: LocatorSignature = {
        selector,
        strategy,
        attributes,
        nodeName: node?.nodeName || 'Unknown',
        path,
        lastSeen: Date.now(),
      };

      await this.store.saveSignature(signature);
      this.logger.debug(`Saved signature for locator: ${selector}`);
    } catch (err: any) {
      this.logger.error(`Failed to save signature: ${err.message}`);
    }
  }

  /**
   * Retrieves a signature for a locator.
   */
  async getSignature(selector: string): Promise<LocatorSignature | null> {
    try {
      return await this.store.getSignature(selector);
    } catch (err: any) {
      this.logger.error(`Failed to retrieve signature: ${err.message}`);
      return null;
    }
  }
}
