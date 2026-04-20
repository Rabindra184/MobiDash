import { createLogger } from '@xenon/core';
import type { CommandInterceptor } from '../session/CommandInterceptor';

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
}
