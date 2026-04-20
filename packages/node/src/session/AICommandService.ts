import { createLogger } from '@xenon/core';
import type { HealingOrchestrator } from '@xenon/core';

const log = createLogger('AICommandService');

export interface OmniVisionServiceLike {
  analyzeScreen(driver: any): Promise<any>;
  findByText(driver: any, text: string): Promise<any[]>;
  findByIcon(driver: any, description: string): Promise<any>;
  omniClickByText(
    driver: any,
    req: { text: string; index?: number; takeANewScreenShot?: boolean },
  ): Promise<any>;
  omniClickByIcon(driver: any, req: { icon: string; takeANewScreenShot?: boolean }): Promise<any>;
  exportUiLensMetadata(
    driver: any,
    options?: { takeANewScreenShot?: boolean; maxItems?: number },
  ): Promise<any>;
}

interface AICommandServiceDeps {
  orchestrator: HealingOrchestrator;
  omniVisionService?: OmniVisionServiceLike;
  visionAssertionService?: {
    assertState(driver: any, instruction: string): Promise<{ result: boolean; message: string }>;
  };
}

export class AICommandService {
  private readonly deps: AICommandServiceDeps;

  constructor(deps: AICommandServiceDeps) {
    this.deps = deps;
  }

  async smartTap(
    driver: any,
    payload?: {
      text?: string;
      icon?: string;
      description?: string;
      index?: number;
      takeANewScreenShot?: boolean;
    },
  ): Promise<any> {
    log.info(`smartTap payload: ${JSON.stringify(payload)}`);
    const icon = payload?.icon || payload?.description;
    const text = payload?.text;

    if (icon && typeof icon === 'string' && icon.trim().length > 0) {
      log.info(`Routing smartTap to visualTap (icon detected: "${icon}")`);
      return await this.visualTap(driver, payload as any);
    }

    log.info(`Routing smartTap to omniClick (text detected: "${text}")`);
    return await this.omniClick(driver, payload as any);
  }

  async omniClick(
    driver: any,
    payload?: { text?: string; index?: number; takeANewScreenShot?: boolean },
  ): Promise<any> {
    const text = payload?.text;
    if (!text || typeof text !== 'string' || text.trim().length === 0) {
      throw new Error('omniClick requires a non-empty "text" string');
    }
    const index = typeof payload?.index === 'number' ? payload!.index : 1;
    const takeANewScreenShot =
      typeof payload?.takeANewScreenShot === 'boolean' ? payload!.takeANewScreenShot : true;

    log.info(`Omni-Click requested. text="${text}" index=${index}`);

    if (!this.deps.omniVisionService) {
      throw new Error('OmniVisionService not available');
    }

    return await this.deps.omniVisionService.omniClickByText(driver, {
      text,
      index,
      takeANewScreenShot,
    });
  }

  async visualTap(
    driver: any,
    payload?: { icon?: string; description?: string; takeANewScreenShot?: boolean },
  ): Promise<any> {
    const icon = payload?.icon || payload?.description;
    if (!icon || typeof icon !== 'string' || icon.trim().length === 0) {
      throw new Error('visualTap requires a non-empty "icon" or "description" string');
    }
    const takeANewScreenShot =
      typeof payload?.takeANewScreenShot === 'boolean' ? payload!.takeANewScreenShot : true;

    log.info(`Visual-Tap requested. target="${icon}"`);

    if (!this.deps.omniVisionService) {
      throw new Error('OmniVisionService not available');
    }

    return await this.deps.omniVisionService.omniClickByIcon(driver, {
      icon,
      takeANewScreenShot,
    });
  }

  async analyzeScreen(driver: any): Promise<any> {
    log.info('Analyzing screen via AI...');

    if (!this.deps.omniVisionService) {
      throw new Error('OmniVisionService not available');
    }

    return await this.deps.omniVisionService.analyzeScreen(driver);
  }

  async assertVisualState(
    driver: any,
    instruction: string,
  ): Promise<{ result: boolean; message: string }> {
    log.info(`Asserting visual state: ${instruction}`);

    if (this.deps.visionAssertionService) {
      return await this.deps.visionAssertionService.assertState(driver, instruction);
    }

    return { result: true, message: 'Visual assertion service not configured. Assertion skipped.' };
  }

  async uiInventory(
    driver: any,
    payload?: { takeANewScreenShot?: boolean; maxItems?: number },
  ): Promise<any> {
    const takeANewScreenShot =
      typeof payload?.takeANewScreenShot === 'boolean' ? payload!.takeANewScreenShot : true;
    const maxItems = typeof payload?.maxItems === 'number' ? payload!.maxItems : 200;

    log.info(`UI Inventory export requested. maxItems=${maxItems}`);

    if (!this.deps.omniVisionService) {
      throw new Error('OmniVisionService not available');
    }

    return await this.deps.omniVisionService.exportUiLensMetadata(driver, {
      takeANewScreenShot,
      maxItems,
    });
  }

  /** Alias for analyzeScreen with "omni-scan" branding. Matches xenon plugin surface. */
  async omniScan(driver: any): Promise<any> {
    log.info('Performing Omni-Scan...');
    return await this.analyzeScreen(driver);
  }

  /** Alias for uiInventory with "ui-scan-export" branding. Matches xenon plugin surface. */
  async uiScanExport(
    driver: any,
    payload?: { takeANewScreenShot?: boolean; maxItems?: number },
  ): Promise<any> {
    return await this.uiInventory(driver, payload);
  }

  /**
   * Test an AI locator strategy directly. Supported: `-custom:ai-text`, `-custom:ai-icon`.
   * Returns the matching element(s) or empty array.
   */
  async testAiLocator(driver: any, locator: { strategy: string; selector: string }): Promise<any> {
    log.info(`Testing AI locator: ${locator.strategy}=${locator.selector}`);
    if (!this.deps.omniVisionService) throw new Error('OmniVisionService not available');
    if (locator.strategy === '-custom:ai-text') {
      return await this.deps.omniVisionService.findByText(driver, locator.selector);
    }
    if (locator.strategy === '-custom:ai-icon') {
      const result = await this.deps.omniVisionService.findByIcon(driver, locator.selector);
      return result ? [result] : [];
    }
    throw new Error(`Unsupported AI strategy: ${locator.strategy}`);
  }
}
