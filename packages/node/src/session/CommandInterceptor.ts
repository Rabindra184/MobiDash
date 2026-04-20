import { createLogger, NodeEvents } from '@xenon/core';
import type { HealEtalonService, LearningPayload } from '@xenon/core';

const log = createLogger('CommandInterceptor');

/** Commands that should never be intercepted (high-frequency or binary-heavy). */
const IGNORED_COMMANDS = ['getScreenshot', 'stopRecordingScreen', 'startRecordingScreen'];

/** Commands that pass through without healing (session lifecycle). */
const PASSTHROUGH_COMMANDS = ['createSession', 'deleteSession'];

/** Virtual element prefixes — IDs starting with these are OmniVision virtual elements. */
const VIRTUAL_PREFIXES = ['omni_', 'healed_ocr', 'healed_visual'];

/** Commands that can be executed on virtual elements via coordinate-based actions. */
const VIRTUAL_ELEMENT_COMMANDS = [
  'click',
  'getElementRect',
  'getElementLocation',
  'getElementSize',
  'getText',
  'setValue',
  'elementDisplayed',
  'elementEnabled',
];

export interface HealingOrchestratorLike {
  attemptHealing(
    sessionId: string,
    driver: any,
    strategy: string,
    selector: string,
  ): Promise<{
    id: string;
    confidence: number;
    recommendedSelector: string;
    tier: number;
    rect?: { x: number; y: number; width: number; height: number };
    message?: string;
  } | null>;
}

export interface AICommandServiceLike {
  smartTap(driver: any, payload: any): Promise<any>;
  visualTap(driver: any, payload: any): Promise<any>;
  analyzeScreen(driver: any): Promise<any>;
  uiInventory(driver: any, payload: any): Promise<any>;
  assertVisualState(driver: any, instruction: string): Promise<any>;
}

export interface HubClientLike {
  send(event: string, payload: unknown): void;
  isConnected(): boolean;
}

export interface OmniVisionServiceLike {
  findByText?(
    driver: any,
    text: string,
  ): Promise<Array<{ id: string; text?: string; rect: any; confidence: number }>>;
  findByIcon?(
    driver: any,
    description: string,
  ): Promise<{ id: string; rect: any; confidence: number } | null>;
  getVirtualElement?(
    id: string,
  ):
    | {
        id: string;
        rect: { x: number; y: number; width: number; height: number };
        text?: string;
        confidence: number;
      }
    | undefined;
  addVirtualElement?(element: any): void;
}

interface CommandInterceptorDeps {
  orchestrator: HealingOrchestratorLike;
  aiCommandService: AICommandServiceLike;
  hubClient: HubClientLike | null;
  enableSelfHealing: boolean;
  omniVisionService?: OmniVisionServiceLike;
  etalonService?: HealEtalonService;
}

export class CommandInterceptor {
  private readonly deps: CommandInterceptorDeps;
  private learningLock = new Set<string>();

  constructor(deps: CommandInterceptorDeps) {
    this.deps = deps;
  }

  /**
   * Intercept an Appium command. This wraps the actual command handler.
   */
  async handle(next: () => any, driver: any, commandName: string, args: any[]): Promise<any> {
    if (IGNORED_COMMANDS.includes(commandName)) {
      return await next();
    }

    const sessionId: string = driver?.sessionId || args[args.length - 1] || '';

    if (PASSTHROUGH_COMMANDS.includes(commandName)) {
      return await next();
    }

    try {
      if (commandName === 'execute') {
        const routed = await this.routeAICommand(driver, args);
        if (routed !== undefined) return routed;
      }

      const strategy = args[0];
      const selector = args[1];
      if (
        ['findElement', 'findElements'].includes(commandName) &&
        ['-custom:ai-text', '-custom:ai-icon'].includes(strategy) &&
        this.deps.omniVisionService
      ) {
        return await this.handleOmniVisionSearch(driver, commandName, strategy, selector);
      }

      if (VIRTUAL_ELEMENT_COMMANDS.includes(commandName) && this.deps.omniVisionService) {
        const elementId = args[0];
        if (
          typeof elementId === 'string' &&
          VIRTUAL_PREFIXES.some((p) => elementId.startsWith(p))
        ) {
          return await this.handleVirtualElementCommand(driver, commandName, elementId, args[1]);
        }
      }

      const response = await next();

      if (commandName === 'findElement' && response && this.deps.enableSelfHealing) {
        this.triggerLearning(driver, args, response, sessionId).catch((err) => {
          log.debug(`Learning failed: ${err.message}`);
        });
      }

      return response;
    } catch (error: any) {
      if (
        this.isNoSuchElementError(error) &&
        ['findElement', 'findElements'].includes(commandName) &&
        this.deps.enableSelfHealing
      ) {
        const healed = await this.deps.orchestrator.attemptHealing(
          sessionId,
          driver,
          args[0],
          args[1],
        );

        if (healed) {
          this.emitHealingEvent(sessionId, commandName, args, healed);

          let finalId = healed.id;

          if (healed.id.startsWith('healed_') && healed.rect && this.deps.omniVisionService) {
            this.deps.omniVisionService.addVirtualElement?.({
              id: healed.id,
              rect: healed.rect,
              confidence: healed.confidence,
              text: healed.message,
            });

            log.info(
              `Visual healing returned coordinates. Resolving real element at (${healed.rect.x}, ${healed.rect.y})...`,
            );

            let resolved = false;

            try {
              const cx = Math.round(healed.rect.x + healed.rect.width / 2);
              const cy = Math.round(healed.rect.y + healed.rect.height / 2);
              const touchEl = await driver.findElement(
                '-ios class chain',
                `**/XCUIElementTypeAny[\`rect.x <= ${cx} AND rect.x + rect.width >= ${cx} AND rect.y <= ${cy} AND rect.y + rect.height >= ${cy}\`]`,
              );
              if (touchEl) {
                finalId =
                  touchEl.ELEMENT || touchEl['element-6066-11e4-a52e-4f735466cecf'] || finalId;
                resolved = !!finalId && !finalId.startsWith('healed_');
              }
            } catch {
              // Strategy 1 failed, try coordinate tap
            }

            if (!resolved) {
              log.info('Falling back to coordinate-based tap for visual healing');
              try {
                const cx = Math.round(healed.rect.x + healed.rect.width / 2);
                const cy = Math.round(healed.rect.y + healed.rect.height / 2);
                await driver.performActions([
                  {
                    type: 'pointer',
                    id: 'xenon-heal-tap',
                    parameters: { pointerType: 'touch' },
                    actions: [
                      { type: 'pointerMove', duration: 0, x: cx, y: cy },
                      { type: 'pointerDown', button: 0 },
                      { type: 'pause', duration: 100 },
                      { type: 'pointerUp', button: 0 },
                    ],
                  },
                ]);
                await driver.releaseActions?.();
                log.info(`Visual healing: tapped at (${cx}, ${cy})`);
              } catch (tapErr: any) {
                log.error(`Coordinate tap failed: ${tapErr.message}`);
              }
            }
          }

          const elementResponse = {
            ELEMENT: finalId,
            'element-6066-11e4-a52e-4f735466cecf': finalId,
          };
          return commandName === 'findElement' ? elementResponse : [elementResponse];
        }
      }

      throw error;
    }
  }

  // ── AI command routing ────────────────────────────────────────

  private async routeAICommand(driver: any, args: any[]): Promise<any | undefined> {
    const script = typeof args[0] === 'string' ? args[0] : '';
    let scriptArgs = args[1];

    if (Array.isArray(scriptArgs)) {
      if (scriptArgs.length > 0 && typeof scriptArgs[0] === 'object' && scriptArgs[0] !== null) {
        scriptArgs = scriptArgs[0];
      } else if (scriptArgs.length === 0) {
        scriptArgs = {};
      }
    }

    const aiCommand = script.replace(/^(xe|xenon)\s*:\s*/, '').trim();
    const payload = typeof scriptArgs === 'object' && scriptArgs !== null ? scriptArgs : {};

    switch (aiCommand) {
      case 'smartTap':
      case 'omniClick':
        log.info(`Routing AI command: ${script}`);
        return await this.deps.aiCommandService.smartTap(driver, payload);

      case 'visualTap':
        log.info(`Routing AI command: ${script}`);
        return await this.deps.aiCommandService.visualTap(driver, payload);

      case 'analyzeScreen':
      case 'omniScan':
        log.info(`Routing AI command: ${script}`);
        return await this.deps.aiCommandService.analyzeScreen(driver);

      case 'uiInventory':
      case 'uiScanExport':
        log.info(`Routing AI command: ${script}`);
        return await this.deps.aiCommandService.uiInventory(driver, payload);

      case 'assertVisualState': {
        log.info(`Routing AI command: ${script}`);
        const instruction =
          typeof scriptArgs === 'string'
            ? scriptArgs
            : typeof scriptArgs === 'object' && scriptArgs?.instruction
              ? scriptArgs.instruction
              : '';
        return await this.deps.aiCommandService.assertVisualState(driver, instruction);
      }

      default:
        return undefined;
    }
  }

  // ── OmniVision proactive search ──────────────────────────────

  private async handleOmniVisionSearch(
    driver: any,
    commandName: string,
    strategy: string,
    selector: string,
  ): Promise<any> {
    const omni = this.deps.omniVisionService!;
    let results: any[] = [];

    if (strategy === '-custom:ai-text' && omni.findByText) {
      results = await omni.findByText(driver, selector);
    } else if (strategy === '-custom:ai-icon' && omni.findByIcon) {
      const match = await omni.findByIcon(driver, selector);
      if (match) results = [match];
    }

    const appiumResults = results.map((r) => ({
      ELEMENT: r.id,
      'element-6066-11e4-a52e-4f735466cecf': r.id,
    }));

    if (commandName === 'findElement') {
      if (appiumResults.length === 0) {
        throw new Error('NoSuchElement: AI Vision failed to find matching element');
      }
      return appiumResults[0];
    }
    return appiumResults;
  }

  // ── Virtual element command handling ─────────────────────────

  private async handleVirtualElementCommand(
    driver: any,
    commandName: string,
    elementId: string,
    value?: any,
  ): Promise<any> {
    const omni = this.deps.omniVisionService!;
    const element = omni.getVirtualElement?.(elementId);
    if (!element) {
      throw new Error(`NoSuchElement: Virtual element ${elementId} not found`);
    }

    const centerX = Math.round(element.rect.x + element.rect.width / 2);
    const centerY = Math.round(element.rect.y + element.rect.height / 2);

    switch (commandName) {
      case 'click':
        await driver.performActions([
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x: centerX, y: centerY },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration: 100 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ]);
        return null;

      case 'getElementRect':
        return element.rect;

      case 'getElementLocation':
        return { x: element.rect.x, y: element.rect.y };

      case 'getElementSize':
        return { width: element.rect.width, height: element.rect.height };

      case 'elementDisplayed':
      case 'elementEnabled':
        return true;

      case 'getText':
        return element.text || '';

      case 'setValue':
        await driver.performActions([
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x: centerX, y: centerY },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration: 100 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ]);
        return await driver.setValue(elementId, value);

      default:
        throw new Error(`Command ${commandName} not supported for virtual elements`);
    }
  }

  // ── Learning mode: capture etalon signatures ─────────────────

  private async triggerLearning(
    driver: any,
    args: any[],
    response: any,
    sessionId: string,
  ): Promise<void> {
    if (this.learningLock.has(sessionId)) return;
    this.learningLock.add(sessionId);

    try {
      const strategy = args[0];
      const selector = args[1];
      const elementId = response.ELEMENT || response['element-6066-11e4-a52e-4f735466cecf'];
      if (!elementId || typeof selector !== 'string') return;

      const anchors = [
        'content-desc',
        'resource-id',
        'text',
        'name',
        'id',
        'hint',
        'label',
        'value',
      ];
      const nodeAttrs: { name: string; value: string }[] = [];

      for (const attr of anchors) {
        try {
          const val = await driver.getElementAttribute(elementId, attr);
          if (val) nodeAttrs.push({ name: attr, value: val });
        } catch {
          // Attribute may not exist
        }
      }

      try {
        const rect = await driver.getElementRect(elementId);
        if (rect) {
          for (const key of ['x', 'y', 'width', 'height'] as const) {
            if (rect[key] !== undefined) {
              nodeAttrs.push({ name: key, value: String(Math.round(rect[key])) });
            }
          }
        }
      } catch {
        // Rect capture is optional
      }

      log.debug(`Learning: captured ${nodeAttrs.length} attributes for selector: ${selector}`);

      let nodeName = 'Unknown';
      try {
        nodeName = (await driver.getElementAttribute(elementId, 'class')) ?? 'Unknown';
      } catch {
        // class attribute is best-effort
      }

      if (this.deps.etalonService) {
        await this.deps.etalonService.saveSignature(strategy, selector, {
          nodeName,
          attributes: nodeAttrs,
        });
      }

      if (this.deps.hubClient?.isConnected()) {
        const payload: LearningPayload = {
          sessionId,
          strategy,
          selector,
          nodeName,
          attributes: nodeAttrs,
        };
        this.deps.hubClient.send(NodeEvents.LEARNING, payload);
      }
    } finally {
      this.learningLock.delete(sessionId);
    }
  }

  // ── Helpers ──────────────────────────────────────────────────

  private isNoSuchElementError(error: any): boolean {
    return (
      error.name === 'NoSuchElementError' ||
      error.message?.includes('NoSuchElement') ||
      error.status === 7
    );
  }

  private emitHealingEvent(sessionId: string, commandName: string, args: any[], healed: any): void {
    if (!this.deps.hubClient?.isConnected()) return;

    this.deps.hubClient.send('node:healing', {
      sessionId,
      commandName,
      originalSelector: args[1],
      healedSelector: healed.recommendedSelector,
      confidence: healed.confidence,
      tier: healed.tier,
      message: healed.message,
      timestamp: Date.now(),
    });
  }
}
