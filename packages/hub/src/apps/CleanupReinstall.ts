/**
 * Answers a Node that asks, while it cleans an iPhone, whether the app library holds the build of
 * an app installed on it (ADR-0013). Clearing such an app's data means uninstalling it and
 * installing the same build again, so the Hub only names a build when it is the organisation's own,
 * has exactly the installed version and build number, and can be installed on that device now:
 * the Node removes the app before it installs.
 */
import { DeviceState, createLogger, nodeProtocol } from '@xenon-device-management/core';
import { ArtifactStorageUnavailable } from '../artifacts/ArtifactService';
import type { ArtifactService } from '../artifacts/ArtifactService';
import { installRefusal } from './appSigning';
import type { AppSigning } from './appSigning';

const log = createLogger('CleanupReinstall');

type Request = nodeProtocol.AppReinstallRequestPayload;
type Answer = nodeProtocol.HubAppReinstallPayload;

/** `device.cleanup` command ids are `cleanup:<Device.cleanup_id>` (DeviceCleanupService). */
const COMMAND_PREFIX = 'cleanup:';

export interface CleanupReinstallOptions {
  db: any;
  artifacts: Pick<ArtifactService, 'presignDownloadFor'>;
}

export class CleanupReinstallService {
  private readonly db: any;
  private readonly artifacts: CleanupReinstallOptions['artifacts'];

  constructor(options: CleanupReinstallOptions) {
    this.db = options.db;
    this.artifacts = options.artifacts;
  }

  async offer(nodeId: string, req: Request): Promise<Answer> {
    const refuse = (code: string, message: string): Answer => ({
      request_id: req.request_id,
      status: 'error',
      error: { code, message },
    });
    const none = (reason: string): Answer => ({
      request_id: req.request_id,
      status: 'none',
      reason,
    });

    // The device's own organisation, never one the Node names: builds do not cross it.
    const device = await this.db.device.findFirst({
      where: { nodeId, udid: req.device_udid },
      select: { id: true, udid: true, organizationId: true, lifecycleState: true, cleanupId: true },
    });
    if (!device) {
      return refuse('unknown_device', `device ${req.device_udid} is not attached to this Node`);
    }
    // Only during the cleanup round the Hub itself started: a download link for an
    // organisation's build is handed out for nothing else.
    if (
      device.lifecycleState !== DeviceState.CLEANUP ||
      !device.cleanupId ||
      req.command_id !== `${COMMAND_PREFIX}${device.cleanupId}`
    ) {
      return refuse('not_cleaning', 'the device is not in that cleanup round');
    }

    const app = await this.db.libraryApp.findFirst({
      where: {
        organizationId: device.organizationId,
        platform: 'ios',
        // Only iPhones ask: a simulator build never installs on one (ADR-0039).
        buildTarget: 'device',
        packageId: req.package_id,
        version: req.version ?? null,
        buildNumber: req.build_number ?? null,
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!app) return none(`no build of ${req.package_id} with that version in the app library`);

    const refusal = installRefusal((app.signing as AppSigning | null) ?? null, device.udid);
    if (refusal) return none(refusal.message);

    const artifact = await this.db.artifact.findFirst({
      where: { id: app.artifactId, organizationId: device.organizationId, status: 'AVAILABLE' },
    });
    if (!artifact) return none("the build's file is missing from storage");

    let signed: { url: string; expiresAt: Date };
    try {
      // Minted now, for the Node only; never logged.
      signed = await this.artifacts.presignDownloadFor(artifact);
    } catch (err) {
      if (err instanceof ArtifactStorageUnavailable) {
        return refuse('storage_unavailable', 'the Hub stores no artifacts');
      }
      throw err;
    }
    log.info(
      `Device ${device.udid}: build ${app.id} of ${app.packageId} offered for reinstall during cleanup`,
    );
    return {
      request_id: req.request_id,
      status: 'ok',
      app: {
        app_id: app.id,
        size_bytes: Number(app.sizeBytes),
        sha256: app.sha256,
        download: { url: signed.url, expires_at: signed.expiresAt.toISOString() },
      },
    };
  }
}
