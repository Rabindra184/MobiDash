import { createLogger } from '@xenon/core';

const log = createLogger('FailureAnalysis');

export const ERROR_PATTERNS = [
  {
    category: 'ELEMENT_NOT_FOUND',
    patterns: [
      'NoSuchElementError',
      'unable to find an element',
      'An element could not be located',
      'no such element',
    ],
  },
  {
    category: 'APP_CRASH',
    patterns: [
      'Appium crashed',
      'process has died',
      'activity has died',
      'The application has crashed',
      'Application not responding',
      'is not running or cannot be found',
    ],
  },
  {
    category: 'TIMEOUT',
    patterns: [
      'timeout',
      'timed out',
      'TimeoutException',
      'New Command Timeout',
      'socket hang up',
    ],
  },
  {
    category: 'PERMISSION_BLOCKED',
    patterns: [
      'Permission alert',
      'Security alert',
      'Always Allow',
      'Allow while using app',
    ],
  },
  {
    category: 'WDA_FAILURE',
    patterns: [
      'WebDriverAgent',
      'WDA',
      'xcodebuild failed',
      'crashed with code',
      'Unable to connect to WDA',
      'Session does not exist',
      'the session is not in a running state',
    ],
  },
  {
    category: 'XENON_COMMAND_FAILURE',
    patterns: ['Command failed', 'telemetry failed', 'interceptor error'],
  },
  {
    category: 'SYSTEM_OVERLOAD',
    patterns: [
      'OutOfMemory',
      'MemoryLimit',
      'thermal throttling',
      'too many open files',
    ],
  },
];

export interface AIServiceInterface {
  isEnabled(): boolean;
  analyzeFailure(context: {
    sessionId: string;
    failureReason: string;
    commandLogs: any[];
    deviceLogs: string[];
    screenshotPath?: string;
  }): Promise<string | null>;
}

export class FailureAnalysisService {
  constructor(
    private prisma: any,
    private aiService?: AIServiceInterface,
  ) {}

  /**
   * Analyzes a failed session:
   * 1. Regex pattern matching to categorize (ELEMENT_NOT_FOUND, TIMEOUT, etc.)
   * 2. Optionally calls LLM for deep root-cause analysis
   * 3. Persists failureCategory and aiAnalysis on the Session record
   */
  async analyzeSessionFailure(sessionId: string): Promise<void> {
    try {
      const session = await this.prisma.session.findUnique({
        where: { id: sessionId },
        include: {
          sessionLogs: {
            where: { isError: true },
            take: 5,
            orderBy: { createdAt: 'desc' },
          },
        },
      });

      if (!session) return;

      // --- Step 1: Regex pattern matching ---
      const reason: string =
        session.failureReason ?? (session as any).failure_reason ?? '';
      const logs: any[] =
        (session as any).sessionLogs ?? (session as any).SessionLog ?? [];
      const logsText = logs
        .map((l: any) => `${l.title ?? ''} ${l.response ?? ''}`)
        .join(' ');
      const combinedText = (reason + ' ' + logsText).toLowerCase();

      let identifiedCategory = 'UNKNOWN';
      for (const item of ERROR_PATTERNS) {
        if (item.patterns.some((p) => new RegExp(p, 'i').test(combinedText))) {
          identifiedCategory = item.category;
          break;
        }
      }

      log.info(`Session ${sessionId} categorized as ${identifiedCategory}`);

      // --- Step 2: AI root-cause analysis (optional) ---
      let aiAnalysis: string | null = null;

      if (this.aiService?.isEnabled()) {
        try {
          const lastDeviceLogs = await this.prisma.log.findMany({
            where: { sessionId, logType: 'DEVICE' },
            take: 50,
            orderBy: { timestamp: 'desc' },
          });

          const lastCommands = await this.prisma.sessionLog.findMany({
            where: { sessionId },
            take: 10,
            orderBy: { createdAt: 'desc' },
          });

          const lastScreenshotLog = lastCommands.find(
            (l: any) => l.screenshot !== null && l.screenshot !== undefined,
          );

          aiAnalysis = await this.aiService.analyzeFailure({
            sessionId,
            failureReason: reason,
            commandLogs: lastCommands.map((c: any) => ({
              command: c.commandName ?? c.command_name,
              success: c.isSuccess ?? c.is_success,
              response:
                typeof c.response === 'string'
                  ? c.response.slice(0, 500)
                  : c.response,
            })),
            deviceLogs: lastDeviceLogs.map((l: any) => l.message),
            screenshotPath: lastScreenshotLog?.screenshot || undefined,
          });
        } catch (aiErr: any) {
          log.warn(`AI analysis failed for ${sessionId}: ${aiErr.message}`);
        }
      }

      // --- Step 3: Persist results ---
      await this.prisma.session.update({
        where: { id: sessionId },
        data: {
          failureCategory: identifiedCategory,
          aiAnalysis: aiAnalysis,
        },
      });
    } catch (err: any) {
      log.error(`Failed to analyze session ${sessionId}: ${err.message}`);
    }
  }
}
