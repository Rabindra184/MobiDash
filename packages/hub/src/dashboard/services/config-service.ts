export interface IWebConfig {
  healthCheckIntervalMs?: number;
  healthCheckSchedule?: string;
  buildCleanupDays?: number;
  buildCleanupMaxCount?: number;
  buildCleanupSchedule?: string;
  deleteBuildAssets?: boolean;
}

const CONFIG_ID = 'global';

const PARSERS: Record<string, (v: string) => any> = {
  healthCheckIntervalMs: (v) => parseInt(v, 10),
  healthCheckSchedule:   (v) => v,
  buildCleanupDays:      (v) => parseInt(v, 10),
  buildCleanupMaxCount:  (v) => parseInt(v, 10),
  buildCleanupSchedule:  (v) => v,
  deleteBuildAssets:      (v) => v === 'true',
};

export class WebConfigService {
  constructor(private prisma: any) {}

  async getConfig(): Promise<IWebConfig> {
    const configs = await this.prisma.webConfig.findMany({
      where: { id: CONFIG_ID },
    });

    const result: IWebConfig = {};
    for (const config of configs) {
      const parser = PARSERS[config.name];
      if (parser) {
        (result as any)[config.name] = parser(config.value);
      }
    }
    return result;
  }

  async setConfig(config: IWebConfig): Promise<void> {
    const promises: Promise<any>[] = [];

    for (const [key, value] of Object.entries(config)) {
      if (value !== undefined && key in PARSERS) {
        promises.push(
          this.prisma.webConfig.upsert({
            where: { name: key },
            update: { value: String(value) },
            create: { id: CONFIG_ID, name: key, value: String(value) },
          }),
        );
      }
    }

    await Promise.all(promises);
  }
}
