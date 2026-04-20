import { createLogger, AiService } from '@xenon/core';
import type { AiProvider } from '@xenon/core';
import type { CommandInterceptor } from '../session/CommandInterceptor';
import { AICommandService } from '../session/AICommandService';
import { OmniVisionService } from '../vision/OmniVisionService';
import { VisionAssertionService } from '../vision/VisionAssertionService';

/**
 * Construct a self-contained AICommandService from env vars. Used when the
 * plugin runs inside an Appium subprocess and can't reach the host Node
 * process's wired instance. No HealingOrchestrator is provided here — the
 * plugin in subprocess mode handles the AI custom endpoints only; healing
 * runs in the host process via the CommandInterceptor bridge.
 */
function buildLazyAICommandService(): AICommandService {
  const provider = (process.env.XENON_AI_PROVIDER as AiProvider | undefined) ?? 'none';
  const apiKey =
    provider === 'anthropic'
      ? process.env.ANTHROPIC_API_KEY
      : provider === 'gemini'
        ? process.env.GEMINI_API_KEY
        : provider === 'openai'
          ? process.env.OPENAI_API_KEY
          : undefined;
  const aiService = new AiService({ provider, apiKey, model: process.env.XENON_AI_MODEL });
  const omniVisionService = new OmniVisionService({ aiService });
  const visionAssertionService = new VisionAssertionService({ aiService });
  // Minimal orchestrator stub — AI commands don't need healing.
  const orchestrator = { heal: async () => null } as any;
  return new AICommandService({ orchestrator, omniVisionService, visionAssertionService });
}

const log = createLogger('XenonPlugin');

// Load Appium's BasePlugin at runtime. Fall back to an empty base when Appium
// isn't resolvable (e.g. unit tests) so the class can still be constructed.
//
// LIMITATION: the fallback only covers `name` + `cliArgs` + construction.
// Appium's real BasePlugin also provides `this.log`, `this.logger`,
// `executeMethod`, and a populated methodMap. If future instance methods on
// XenonAppiumPlugin start using any of those APIs, extend this fallback first
// or the test-only path will throw at runtime. Current statics-only usage
// (`setInterceptor`, `clearInterceptor`, `getInterceptor`, `handle`) is safe.

let BasePluginBase: any;
try {
  BasePluginBase = require('appium/plugin').BasePlugin;
} catch {
  BasePluginBase = class {
    name: string;
    cliArgs: Record<string, any>;
    constructor(name: string, cliArgs: Record<string, any> = {}) {
      this.name = name;
      this.cliArgs = cliArgs;
    }
  };
}

/**
 * Appium 3 plugin that delegates every driver command to a shared
 * `CommandInterceptor`. Registered by setting
 * `"appium": { "pluginName": "xenon", "mainClass": "XenonAppiumPlugin" }`
 * in `packages/node/package.json` and launching Appium with
 * `--use-plugins xenon`.
 */
export class XenonAppiumPlugin extends BasePluginBase {
  private static interceptor: CommandInterceptor | null = null;
  private static aiService: AICommandService | null = null;

  /**
   * Custom Appium REST endpoints exposed by this plugin. Each entry maps an
   * HTTP verb + URL path to a command name that routes to the matching
   * instance method below. Appium parses this statically — must be declared
   * on the class, not assigned in the constructor.
   */
  public static newMethodMap = {
    '/session/:sessionId/xenon/analyze': { POST: { command: 'analyzeScreen' } },
    '/session/:sessionId/xenon/assert': {
      POST: { command: 'assertVisualState', payloadParams: { required: ['instruction'] } },
    },
    '/session/:sessionId/xenon/omni-scan': { GET: { command: 'omniScan' } },
    '/session/:sessionId/xenon/test-locator': {
      POST: { command: 'testAiLocator', payloadParams: { required: ['locator'] } },
    },
    '/session/:sessionId/xenon/omni-click': {
      POST: {
        command: 'omniClick',
        payloadParams: { optional: ['text', 'icon', 'description', 'index', 'takeANewScreenShot'] },
      },
    },
    '/session/:sessionId/xenon/smart-tap': {
      POST: {
        command: 'smartTap',
        payloadParams: { optional: ['text', 'icon', 'description', 'index', 'takeANewScreenShot'] },
      },
    },
    '/session/:sessionId/xenon/ui-scan-export': {
      POST: {
        command: 'uiScanExport',
        payloadParams: { optional: ['maxItems', 'takeANewScreenShot'] },
      },
    },
    '/session/:sessionId/xenon/ui-inventory': {
      POST: {
        command: 'uiInventory',
        payloadParams: { optional: ['maxItems', 'takeANewScreenShot'] },
      },
    },
    // Compatibility aliases — existing Lens-style clients keep working.
    '/session/:sessionId/plugin/ai-appium-lens/aiClick': {
      POST: {
        command: 'smartTap',
        payloadParams: { optional: ['text', 'icon', 'description', 'index', 'takeANewScreenShot'] },
      },
    },
    '/session/:sessionId/plugin/ai-appium-lens/fetchUIElementsMetadataJson': {
      POST: {
        command: 'uiInventory',
        payloadParams: { optional: ['maxItems', 'takeANewScreenShot'] },
      },
    },
  };

  static setInterceptor(interceptor: CommandInterceptor): void {
    XenonAppiumPlugin.interceptor = interceptor;
    log.info('CommandInterceptor bound to XenonAppiumPlugin');
  }

  /** Test helper — clears the static interceptor between runs. */
  static clearInterceptor(): void {
    XenonAppiumPlugin.interceptor = null;
  }

  static getInterceptor(): CommandInterceptor | null {
    return XenonAppiumPlugin.interceptor;
  }

  static setAICommandService(svc: AICommandService): void {
    XenonAppiumPlugin.aiService = svc;
    log.info('AICommandService bound to XenonAppiumPlugin');
  }

  static clearAICommandService(): void {
    XenonAppiumPlugin.aiService = null;
  }

  static getAICommandService(): AICommandService | null {
    return XenonAppiumPlugin.aiService;
  }

  constructor(name: string, cliArgs: Record<string, any> = {}) {
    super(name, cliArgs);
  }

  /**
   * Appium plugin entry point. Matches `BasePlugin.handle` signature.
   * If no interceptor is bound the call passes through unmodified.
   */
  async handle(next: () => any, driver: any, commandName: string, ...args: any[]): Promise<any> {
    const interceptor = XenonAppiumPlugin.interceptor;
    if (!interceptor) return next();
    return interceptor.handle(next, driver, commandName, args);
  }

  // ───────── AI custom commands ─────────
  // Appium invokes plugin methods as `plugin.cmd(driver, ...payloadParams)`.
  // Each below delegates to the globally-bound AICommandService.

  /**
   * Resolve the AICommandService. Tries in order:
   *   1. The statically-bound instance (set by `setAICommandService` — only
   *      works when the plugin shares a process with the CLI).
   *   2. A lazily-constructed default built from env vars. This path is used
   *      when Appium loads the plugin as a subprocess.
   */
  private ai(): AICommandService {
    if (XenonAppiumPlugin.aiService) return XenonAppiumPlugin.aiService;
    if (!XenonAppiumPlugin.lazyAi) {
      XenonAppiumPlugin.lazyAi = buildLazyAICommandService();
    }
    return XenonAppiumPlugin.lazyAi;
  }

  private static lazyAi: AICommandService | null = null;

  // For newMethodMap-routed commands Appium invokes the plugin method as
  // `plugin[cmd](next, driver, ...payloadFields, sessionId)`.
  // `sessionId` (pulled from the `:sessionId` URL slot) is the LAST arg;
  // required/optional body fields sit between driver and sessionId.

  async analyzeScreen(_next: () => any, driver: any, _sessionId?: string): Promise<any> {
    return this.ai().analyzeScreen(driver);
  }

  async assertVisualState(
    _next: () => any,
    driver: any,
    instruction: string,
    _sessionId?: string,
  ): Promise<any> {
    return this.ai().assertVisualState(driver, instruction);
  }

  async omniScan(_next: () => any, driver: any, _sessionId?: string): Promise<any> {
    return this.ai().omniScan(driver);
  }

  async testAiLocator(
    _next: () => any,
    driver: any,
    locator: { strategy: string; selector: string },
    _sessionId?: string,
  ): Promise<any> {
    return this.ai().testAiLocator(driver, locator);
  }

  async omniClick(
    _next: () => any,
    driver: any,
    text?: string,
    icon?: string,
    description?: string,
    index?: number,
    takeANewScreenShot?: boolean,
    _sessionId?: string,
  ): Promise<any> {
    return this.ai().omniClick(driver, {
      text,
      icon,
      description,
      index,
      takeANewScreenShot,
    } as any);
  }

  async smartTap(
    _next: () => any,
    driver: any,
    text?: string,
    icon?: string,
    description?: string,
    index?: number,
    takeANewScreenShot?: boolean,
    _sessionId?: string,
  ): Promise<any> {
    return this.ai().smartTap(driver, { text, icon, description, index, takeANewScreenShot });
  }

  async uiScanExport(
    _next: () => any,
    driver: any,
    maxItems?: number,
    takeANewScreenShot?: boolean,
    _sessionId?: string,
  ): Promise<any> {
    return this.ai().uiScanExport(driver, { maxItems, takeANewScreenShot });
  }

  async uiInventory(
    _next: () => any,
    driver: any,
    maxItems?: number,
    takeANewScreenShot?: boolean,
    _sessionId?: string,
  ): Promise<any> {
    return this.ai().uiInventory(driver, { maxItems, takeANewScreenShot });
  }
}
