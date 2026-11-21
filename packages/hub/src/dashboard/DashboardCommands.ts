import { DEFAULT_ORG_ID } from '../auth/principal';
import { createLogger } from '@xenon/core';
import { DashboardBroadcaster } from './DashboardBroadcaster';

const log = createLogger('DashboardCommands');

export class DashboardCommands {
  constructor(
    private prisma: any,
    private broadcaster?: DashboardBroadcaster,
  ) {}

  isDashboardCommand(commandName: string): boolean {
    return commandName.startsWith('xenon') || commandName.startsWith('xe');
  }

  async process(sessionId: string, request: any, response: any): Promise<void> {
    const { script } = request.body;
    if (!script) return this.sendSuccess(response);

    const commandName = script.split(':')[1]?.trim();
    if (!commandName) return this.sendSuccess(response);

    log.info(`Processing command: ${commandName} for session ${sessionId}`);

    switch (commandName) {
      case 'setSessionName':
        return this.setSessionName(sessionId, request, response);
      case 'setSessionStatus':
        return this.setSessionStatus(sessionId, request, response);
      case 'debug':
        return this.debug(sessionId, request, response);
      case 'addTag':
        return this.addTag(sessionId, request, response);
      default:
        log.warn(`Unknown command: ${commandName}`);
        return this.sendSuccess(response);
    }
  }

  private sendSuccess(response: any): void {
    response.status(200).json({ value: null });
  }

  private async setSessionName(sessionId: string, req: any, res: any): Promise<void> {
    const { args } = req.body;
    const name = typeof args[0] === 'object' && args[0].name ? args[0].name : args[0];
    await this.prisma.session.update({
      where: { id: sessionId },
      data: { name },
    });
    this.sendSuccess(res);
  }

  private async setSessionStatus(sessionId: string, req: any, res: any): Promise<void> {
    const { args } = req.body;
    let statusArg: any = {};

    if (Array.isArray(args)) {
      statusArg = typeof args[0] === 'object' ? args[0] : { status: args[0], reason: args[1] };
    } else if (typeof args === 'object') {
      statusArg = args;
    }

    const inputStatus = (statusArg.status || '').toLowerCase();
    const validStatuses = ['success', 'failed', 'passed'];

    if (!validStatuses.includes(inputStatus)) {
      log.warn(`Invalid status: ${statusArg.status}`);
      return this.sendSuccess(res);
    }

    const normalizedStatus = inputStatus === 'passed' ? 'success' : inputStatus;

    const updated = await this.prisma.session.update({
      where: { id: sessionId },
      data: { status: normalizedStatus, failureReason: statusArg.reason || undefined },
    });

    this.broadcaster?.emitSessionStopped(updated?.organizationId ?? DEFAULT_ORG_ID, {
      id: sessionId,
      status: normalizedStatus,
      failure_reason: statusArg.reason,
    });

    this.sendSuccess(res);
  }

  private async debug(sessionId: string, req: any, res: any): Promise<void> {
    const { args } = req.body;
    const logData = Array.isArray(args) ? args[0] : args;
    const message =
      typeof logData === 'string' ? logData : logData.message || JSON.stringify(logData);

    await this.prisma.log.create({
      data: {
        sessionId,
        logType: 'DEBUG',
        message,
      },
    });

    this.sendSuccess(res);
  }

  private async addTag(sessionId: string, req: any, res: any): Promise<void> {
    const { args } = req.body;
    const tagData = Array.isArray(args) ? args[0] : args;
    const newTag = typeof tagData === 'string' ? tagData : tagData.tag;

    if (!newTag) {
      log.warn('addTag: No tag provided');
      return this.sendSuccess(res);
    }

    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { tags: true },
    });

    let existingTags: string[] = [];
    if (session?.tags) {
      try {
        existingTags = JSON.parse(session.tags as string);
      } catch {
        existingTags = [];
      }
    }

    if (!existingTags.includes(newTag)) {
      existingTags.push(newTag);
      await this.prisma.session.update({
        where: { id: sessionId },
        data: { tags: JSON.stringify(existingTags) },
      });
    }

    this.sendSuccess(res);
  }
}
