import { createLogger } from '@xenon/core';

const log = createLogger('BuildService');

export interface BuildRecord {
  id:        string;
  name:      string | null;
  status:    string;
  startTime: Date;
  endTime?:  Date | null;
}

export interface BuildStats {
  total:  number;
  passed: number;
  failed: number;
}

export interface BuildServiceDeps {
  findBuildByName:      (name: string) => Promise<BuildRecord | null>;
  createBuild:          (name: string) => Promise<BuildRecord>;
  updateBuild:          (id: string, data: Partial<BuildRecord>) => Promise<void>;
  listBuilds:           () => Promise<BuildRecord[]>;
  countSessionsByBuild: (buildId: string) => Promise<BuildStats>;
}

export class BuildService {
  private readonly deps: BuildServiceDeps;

  constructor(deps?: BuildServiceDeps) {
    // Zero-arg construction is allowed for server.ts — later wired with real Prisma deps.
    this.deps = deps ?? {
      findBuildByName:      async () => null,
      createBuild:          async (name) => ({ id: '', name, status: 'RUNNING', startTime: new Date() }),
      updateBuild:          async () => {},
      listBuilds:           async () => [],
      countSessionsByBuild: async () => ({ total: 0, passed: 0, failed: 0 }),
    };
  }

  async getOrCreateBuild(name: string): Promise<BuildRecord> {
    const existing = await this.deps.findBuildByName(name);
    if (existing) {
      log.info(`Found existing build: ${existing.id} (${name})`);
      return existing;
    }

    const build = await this.deps.createBuild(name);
    log.info(`Created new build: ${build.id} (${name})`);
    return build;
  }

  async endBuild(buildId: string): Promise<void> {
    const stats = await this.deps.countSessionsByBuild(buildId);
    const finalStatus = 'COMPLETED';

    await this.deps.updateBuild(buildId, {
      status:  finalStatus,
      endTime: new Date(),
    });

    log.info(
      `Build ${buildId} ended. Total: ${stats.total}, Passed: ${stats.passed}, Failed: ${stats.failed}`
    );
  }

  async listAll(): Promise<BuildRecord[]> {
    return this.deps.listBuilds();
  }
}
