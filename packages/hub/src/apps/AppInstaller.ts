import { createLogger } from '@xenon/core';
import type { AppRepository } from './AppRepository';

const log = createLogger('AppInstaller');

export interface NodeRef {
  nodeId: string;
  socketId: string;
}

export interface ControlProxy {
  sendInstallCommand(
    nodeSocketId: string,
    udid: string,
    appFilePathOrUrl: string,
    platform: string,
  ): Promise<{ success: boolean; message?: string }>;
}

export interface NodeRegistryLookup {
  findNodeForDevice(udid: string): Promise<NodeRef | null>;
}

export class AppInstaller {
  constructor(
    private repo: AppRepository,
    private nodeRegistry: NodeRegistryLookup,
    private controlProxy: ControlProxy,
  ) {}

  async installOnDevice(
    appId: string,
    udid: string,
    options?: { downloadUrl?: string },
  ): Promise<{ success: boolean; message?: string }> {
    const app = await this.repo.getAppById(appId);
    if (!app) {
      throw new Error(`App not found in repository: ${appId}`);
    }

    const node = await this.nodeRegistry.findNodeForDevice(udid);
    if (!node) {
      throw new Error(`Node not found for device ${udid}`);
    }

    const appSource = options?.downloadUrl ?? app.filepath;
    const platform = app.platform ?? 'android';

    log.info(
      `Installing app ${app.name} (${appId}) on device ${udid} via node ${node.nodeId}`,
    );

    return this.controlProxy.sendInstallCommand(
      node.socketId,
      udid,
      appSource,
      platform,
    );
  }
}
