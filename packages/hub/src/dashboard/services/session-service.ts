import { createLogger } from '@xenon/core';

const log = createLogger('SessionService');

const BUILD_WARM_WINDOW_MINUTES = 30;

export async function getOrCreateNewBuild(
  buildName: string,
  prisma: any,
): Promise<any> {
  const build = await prisma.build.findFirst({
    where: { name: buildName },
    orderBy: { updatedAt: 'desc' },
  });

  if (build) {
    const lastUpdate = new Date(build.updatedAt).getTime();
    const diffInMinutes = (Date.now() - lastUpdate) / (1000 * 60);

    if (diffInMinutes < BUILD_WARM_WINDOW_MINUTES) {
      return await prisma.build.update({
        where: { id: build.id },
        data: { updatedAt: new Date() },
      });
    }
  }

  return await prisma.build.create({
    data: { name: buildName },
  });
}

export async function getSessionById(sessionId: string, prisma: any): Promise<any> {
  return await prisma.session.findFirst({
    where: { id: sessionId },
  });
}

export async function updateSessionDetails(
  sessionId: string,
  data: Record<string, any>,
  prisma: any,
): Promise<any> {
  return await prisma.session.update({
    where: { id: sessionId },
    data,
  });
}

/**
 * Marks all orphaned "running" sessions as FAILED on startup.
 * Also repairs sessions missing a buildId by assigning them to "Default Build".
 */
export async function cleanupZombieSessions(
  ignoreSessionIds: string[] = [],
  prisma: any,
): Promise<void> {
  const whereClause: any = { status: 'running' };

  if (ignoreSessionIds.length > 0) {
    whereClause.id = { notIn: ignoreSessionIds };
  }

  const orphanedSessions = await prisma.session.findMany({ where: whereClause });

  if (orphanedSessions.length > 0) {
    log.info(`Cleaning up ${orphanedSessions.length} zombie sessions...`);
    await prisma.session.updateMany({
      where: whereClause,
      data: {
        status: 'failed',
        failureReason: 'Session interrupted (Server restart or process crash)',
        endTime: new Date(),
      },
    });
  }

  // Repair sessions with no buildId
  const missingBuildCount = await prisma.session.count({
    where: { buildId: null },
  });

  if (missingBuildCount > 0) {
    log.info(`Repairing ${missingBuildCount} orphaned sessions...`);
    const defaultBuild = await getOrCreateNewBuild('Default Build', prisma);
    await prisma.session.updateMany({
      where: { buildId: null },
      data: { buildId: defaultBuild.id },
    });
  }
}
