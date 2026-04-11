import type { BuildServiceDeps, BuildRecord, BuildStats } from './BuildService';

/**
 * Factory that produces a BuildServiceDeps bound to a Prisma client.
 * All queries operate on the Build and Session models.
 */
export function createPrismaBuildServiceDeps(prisma: any): BuildServiceDeps {
  return {
    findBuildByName: async (name: string): Promise<BuildRecord | null> => {
      const build = await prisma.build.findFirst({
        where: { name, status: 'RUNNING' },
        orderBy: { startTime: 'desc' },
      });
      return build as BuildRecord | null;
    },

    createBuild: async (name: string): Promise<BuildRecord> => {
      const build = await prisma.build.create({
        data: {
          name,
          status: 'RUNNING',
          startTime: new Date(),
        },
      });
      return build as BuildRecord;
    },

    updateBuild: async (id: string, data: Partial<BuildRecord>): Promise<void> => {
      await prisma.build.update({
        where: { id },
        data: data as any,
      });
    },

    listBuilds: async (): Promise<BuildRecord[]> => {
      return prisma.build.findMany({
        orderBy: { createdAt: 'desc' },
      }) as Promise<BuildRecord[]>;
    },

    countSessionsByBuild: async (buildId: string): Promise<BuildStats> => {
      const [groups, total] = await Promise.all([
        prisma.session.groupBy({
          by: ['status'],
          where: { buildId },
          _count: { _all: true },
        }),
        prisma.session.count({ where: { buildId } }),
      ]);

      let passed = 0;
      let failed = 0;
      for (const group of groups as any[]) {
        const count = group._count?._all ?? 0;
        if (group.status === 'success' || group.status === 'passed') passed += count;
        if (group.status === 'failed') failed += count;
      }

      return { total: total as number, passed, failed };
    },
  };
}
