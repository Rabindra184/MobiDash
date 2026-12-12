import type { TeamVisibility } from '../teams/TeamVisibility';
import { randomUUID } from 'crypto';
import { capabilitiesReader, deviceSupports } from '../device/capabilities';
import { createLogger } from '@xenon-device-management/core';
import { ArtifactStorageUnavailable, type ArtifactService } from '../artifacts/ArtifactService';
import type { UploadTarget } from '../artifacts/ArtifactStore';
import { NO_AUDIT, type AuditAction, type AuditSink } from '../audit/AuditService';
import { can, type Permission, type Principal } from '../auth/principal';
import {
  SESSION_OWNED_BY_ANOTHER,
  mayActOnSession,
  type SessionCreator,
} from '../auth/sessionOwnership';
import type { LeaseService } from '../lease/LeaseService';
import { CommandError, type NodeGateway } from '../node-gateway/NodeGateway';
import { AppIdentityError, inspectApp, type BuildTarget } from './appIdentity';
import { AppSigningError, installRefusal, signingSummary, type AppSigning } from './appSigning';

const log = createLogger('AppLibrary');

export type AppAction = 'install' | 'uninstall' | 'launch' | 'terminate';
export const APP_ACTIONS: readonly AppAction[] = ['install', 'uninstall', 'launch', 'terminate'];

const COMMAND: Record<AppAction, 'app.install' | 'app.uninstall' | 'app.launch' | 'app.terminate'> =
  {
    install: 'app.install',
    uninstall: 'app.uninstall',
    launch: 'app.launch',
    terminate: 'app.terminate',
  };

/** How long the Node may take: a large app downloads and installs for minutes. */
const TIMEOUT_MS: Record<AppAction, number> = {
  install: 15 * 60_000,
  uninstall: 2 * 60_000,
  launch: 60_000,
  terminate: 60_000,
};

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * How long a session start's download URL lasts: the Node fetches only after it has waited for the
 * grant, which can outlast the usual lifetime.
 */
const SESSION_APP_URL_TTL_S = 600;

/**
 * What naming a library app in a session takes. Not `devices:control`: a session can already
 * install any file Appium can fetch.
 */
const SESSION_APP_PERMISSIONS: readonly Permission[] = ['artifacts:read', 'sessions:create'];

/**
 * The farm's own apps, which cleanup always keeps (the Node's `is_kept` built-ins): installing a
 * library build under one of these ids would leave it on the device for every later lease.
 */
const FARM_APP_PREFIXES = ['dev.xenon.', 'io.appium.', 'com.facebook.WebDriverAgent'];

export function isFarmApp(packageId: string): boolean {
  return FARM_APP_PREFIXES.some((p) => packageId.startsWith(p)) || packageId.endsWith('.xctrunner');
}

export interface AppView {
  id: string;
  platform: 'android' | 'ios';
  packageId: string;
  version: string | null;
  buildNumber: string | null;
  name: string;
  sizeBytes: number;
  sha256: string;
  artifactId: string;
  /** How the file is signed (XEN-112); null for apps uploaded before it was recorded. */
  signing: AppSigning | null;
  /**
   * `simulator` for a zipped `.app` built for the iOS simulator (installed only on simulators),
   * `device` for everything else (docs/adr/0039).
   */
  buildTarget: BuildTarget;
  createdBy: { type: string; id: string };
  createdAt: string;
  /** The team whose members may see and install it (ADR-0038); null: the whole organisation. */
  teamId: string | null;
}

export interface UploadSpec {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  /** The team the app is for, by id or name; a key limited to a team always uploads to it. */
  teamId?: unknown;
}

export type StartUpload =
  /** These bytes are already in the library: nothing to upload. */
  { status: 'exists'; app: AppView } | { status: 'upload'; uploadId: string; upload: UploadTarget };

/** What a session request already says about the device it wants. */
export interface SessionAppWanted {
  platform?: string;
  deviceType?: string;
  udid?: string;
  udids?: string[];
}

/** A library app a session may start with, and how it narrows the choice of device. */
export interface ResolvedSessionApp {
  id: string;
  packageId: string;
  platform: 'android' | 'ios';
  /** What to pin, iOS only. */
  deviceType?: 'real' | 'simulator';
  /** `Device.id`s that may be granted; null: any device. Never empty. */
  deviceIds: string[] | null;
}

/** A refusal with the HTTP status the router answers and a stable code. */
export class AppLibraryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppLibraryError';
  }
}

/** The Node's error codes that say something about the request, not the Node. */
const NODE_CODE_STATUS: Record<string, number> = {
  unsupported: 501,
  not_installed: 409,
  not_launchable: 409,
  lease_not_current: 409,
  protected_app: 403,
  platform_mismatch: 422,
  install_failed: 422,
  checksum_mismatch: 502,
  wrong_target: 409,
  invalid_app: 422,
  device_busy: 409,
  baseline_app: 409,
  baseline_unknown: 409,
};

export interface AppLibraryOptions {
  db: any;
  artifacts: ArtifactService;
  /** Largest upload accepted, in bytes (XENON_ARTIFACT_MAX_BYTES). */
  maxBytes: number;
  audit?: AuditSink;
  /**
   * Team pools (ADR-0038): a team's app is seen only by its members and org admins, and a hidden
   * device is never chosen for a session's app.
   */
  visibility?: Pick<TeamVisibility, 'visibleTeamIds' | 'hiddenUdids'>;
  /** The v1 device path; without it, device actions answer 503. */
  devices?: {
    leases: Pick<LeaseService, 'findActiveByOwner'>;
    gateway: Pick<NodeGateway, 'sendCommand' | 'supports' | 'isConnected'>;
    creatorOf(sessionId: string, orgId: string): Promise<SessionCreator | null>;
  };
}

/**
 * The organisation's app library (XEN-111): APKs and IPAs uploaded once (bytes as `app`
 * artifacts, ADR-0012) and installed, uninstalled, launched or terminated on a device a session of
 * the caller holds, through the Node's `app.*` commands fenced on that session's lease. Every
 * method takes the organisation; another organisation's app or session is 404.
 */
export class AppLibraryService {
  private readonly db: any;
  private readonly artifacts: ArtifactService;
  private readonly maxBytes: number;
  private readonly audit: AuditSink;
  private readonly visibility?: AppLibraryOptions['visibility'];
  private devices: AppLibraryOptions['devices'];

  constructor(options: AppLibraryOptions) {
    this.db = options.db;
    this.artifacts = options.artifacts;
    this.maxBytes = options.maxBytes;
    this.audit = options.audit ?? NO_AUDIT;
    this.visibility = options.visibility;
    this.devices = options.devices;
  }

  /** Turn on device actions once the v1 Node path is up. */
  attachDevices(devices: NonNullable<AppLibraryOptions['devices']>): void {
    this.devices = devices;
  }

  // ── library ───

  async list(
    orgId: string,
    filter: { platform?: string; packageId?: string; limit?: number; after?: string } = {},
    viewer?: Principal,
  ): Promise<AppView[]> {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = {
      organizationId: orgId,
      ...(await this.teamWhere(viewer)),
    };
    if (filter.platform) where.platform = filter.platform;
    if (filter.packageId) where.packageId = filter.packageId;
    if (filter.after) {
      const cursor = await this.db.libraryApp.findFirst({
        where: { id: filter.after, organizationId: orgId },
        select: { createdAt: true, id: true },
      });
      // An unknown or foreign cursor is an empty page, not an error that confirms it exists.
      if (!cursor) return [];
      where.OR = [
        { createdAt: { lt: cursor.createdAt } },
        { createdAt: cursor.createdAt, id: { lt: cursor.id } },
      ];
    }
    const rows = await this.db.libraryApp.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return rows.map(view);
  }

  async get(orgId: string, appId: string, viewer?: Principal): Promise<AppView | null> {
    const row = await this.find(orgId, appId, viewer);
    return row ? view(row) : null;
  }

  /**
   * Start an upload: a presigned PUT the client sends the file to, then `complete`. The same
   * bytes already in the library answer `exists` instead.
   */
  async startUpload(p: Principal, spec: UploadSpec): Promise<StartUpload> {
    const sha256 = spec.sha256.toLowerCase();
    if (!SHA256.test(sha256)) {
      throw new AppLibraryError(400, 'invalid_request', 'sha256 must be 64 hex characters');
    }
    if (!Number.isSafeInteger(spec.sizeBytes) || spec.sizeBytes < 1) {
      throw new AppLibraryError(400, 'invalid_request', 'sizeBytes must be a positive integer');
    }
    if (spec.sizeBytes > this.maxBytes) {
      throw new AppLibraryError(413, 'too_large', `apps are limited to ${this.maxBytes} bytes`);
    }
    // .zip: a zipped simulator .app (docs/adr/0039). Only a hint for people: the bytes decide.
    if (typeof spec.fileName !== 'string' || !/\.(apk|ipa|zip)$/i.test(spec.fileName.trim())) {
      throw new AppLibraryError(400, 'invalid_request', 'fileName must end in .apk, .ipa or .zip');
    }
    const teamId = await this.uploadTeam(p, spec.teamId);
    const existing = await this.db.libraryApp.findFirst({
      where: { organizationId: p.orgId, sha256, teamId },
    });
    if (existing) return { status: 'exists', app: view(existing) };
    try {
      const { row, upload } = await this.artifacts.createUpload(p.orgId, p.actor, {
        kind: 'app',
        name: spec.fileName.trim(),
        // The extension only picks the stored media type; what the file is comes from its bytes.
        contentType: /\.apk$/i.test(spec.fileName.trim())
          ? 'application/vnd.android.package-archive'
          : /\.zip$/i.test(spec.fileName.trim())
            ? 'application/zip'
            : 'application/octet-stream',
        size: spec.sizeBytes,
        sha256,
      });
      // The team is settled here, once: the completion takes it from the row, not its own body.
      if (teamId) await this.db.artifact.update({ where: { id: row.id }, data: { teamId } });
      return { status: 'upload', uploadId: row.id, upload };
    } catch (err) {
      throw storageError(err);
    }
  }

  /**
   * After the client's PUT: verify the stored object (size, SHA-256, encryption), read the app's
   * identity from it and add it to the library. Audited as `app.upload`.
   */
  async completeUpload(
    p: Principal,
    uploadId: string,
  ): Promise<{ app: AppView; created: boolean }> {
    const row = await this.db.artifact.findFirst({
      where: { id: uploadId, organizationId: p.orgId, kind: 'app', nodeId: null },
    });
    // Another team's upload is as unknown as one that does not exist.
    if (!row || (await this.teamHidden(p, row.teamId))) {
      throw new AppLibraryError(404, 'not_found', 'upload not found');
    }
    const teamId: string | null = row.teamId ?? null;
    const already = await this.db.libraryApp.findFirst({ where: { artifactId: row.id } });
    if (already) return { app: view(already), created: false };

    const record = (outcome: 'success' | 'failure', extra: Record<string, any>) =>
      this.audit.record({
        orgId: p.orgId,
        action: 'app.upload',
        outcome,
        ...extra,
      });

    let verified;
    try {
      verified = await this.artifacts.verify(row);
    } catch (err) {
      throw storageError(err);
    }
    if (verified.status === 'not_uploaded') {
      throw new AppLibraryError(409, 'not_uploaded', 'the file is not in storage yet');
    }
    if (verified.status === 'failed') {
      await record('failure', { target: { type: 'upload', id: row.id }, reason: verified.problem });
      throw new AppLibraryError(422, 'verification_failed', verified.problem);
    }

    let identity;
    let signing: AppSigning;
    try {
      ({ identity, signing } = await inspectApp(
        this.artifacts.rangeReader(row),
        Number(row.sizeBytes),
      ));
    } catch (err) {
      if (!(err instanceof AppIdentityError) && !(err instanceof AppSigningError)) throw err;
      // Not an app, or one no test device can install: the bytes leave the store and the upload
      // cannot be completed again.
      const code = err instanceof AppSigningError ? err.code : 'invalid_app';
      await this.artifacts.fail(row, err.message);
      await record('failure', {
        target: { type: 'upload', id: row.id },
        reason: err.message,
        detail: { code },
      });
      throw new AppLibraryError(422, code, err.message);
    }

    const id = randomUUID();
    try {
      const app = await this.db.libraryApp.create({
        data: {
          id,
          organizationId: p.orgId,
          artifactId: row.id,
          platform: identity.platform,
          packageId: identity.packageId,
          version: identity.version,
          buildNumber: identity.buildNumber,
          signing: signing as any,
          buildTarget: identity.buildTarget,
          name:
            row.name ??
            `${identity.packageId}.${identity.platform === 'android' ? 'apk' : identity.buildTarget === 'simulator' ? 'zip' : 'ipa'}`,
          sizeBytes: row.sizeBytes,
          sha256: row.sha256,
          createdByType: p.actor.type,
          createdById: p.actor.id,
          teamId,
        },
      });
      await record('success', {
        target: { type: 'app', id },
        detail: {
          platform: identity.platform,
          packageId: identity.packageId,
          version: identity.version,
          teamId,
          sizeBytes: Number(row.sizeBytes),
          signing: signingSummary(signing),
          buildTarget: identity.buildTarget,
        },
      });
      // Shared apps (no team) have no unique index (nulls are distinct): of two completed at once,
      // the first stays and the later one gives its row and file back.
      if (teamId === null) {
        const first = await this.db.libraryApp.findFirst({
          where: { organizationId: p.orgId, sha256: row.sha256, teamId: null },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        if (first && first.id !== app.id) {
          await this.db.libraryApp.delete({ where: { id: app.id } });
          await this.discardArtifact(row);
          return { app: view(first), created: false };
        }
      }
      log.info(`app ${identity.packageId} (${identity.platform}) added to ${p.orgId}'s library`);
      return { app: view(app), created: true };
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err;
      // The same bytes were completed twice at once, or under two uploads: keep the first.
      const first = await this.db.libraryApp.findFirst({
        where: { organizationId: p.orgId, sha256: row.sha256, teamId },
      });
      if (!first) throw err;
      if (first.artifactId !== row.id) await this.discardArtifact(row);
      return { app: view(first), created: false };
    }
  }

  /** Remove an app from the library and its file from storage. Audited as `app.delete`. */
  async delete(p: Principal, appId: string): Promise<boolean> {
    const app = await this.find(p.orgId, appId, p);
    if (!app) return false;
    const artifact = await this.db.artifact.findUnique({ where: { id: app.artifactId } });
    await this.db.$transaction([
      this.db.libraryApp.delete({ where: { id: app.id } }),
      this.db.artifact.delete({ where: { id: app.artifactId } }),
    ]);
    if (artifact) await this.artifacts.deleteObject(artifact);
    await this.audit.record({
      orgId: p.orgId,
      action: 'app.delete',
      target: { type: 'app', id: app.id },
      detail: { packageId: app.packageId, platform: app.platform },
    });
    return true;
  }

  /** A short-lived signed GET for the app's file. */
  async downloadUrl(
    orgId: string,
    appId: string,
    viewer?: Principal,
  ): Promise<{ url: string; expiresAt: Date } | null> {
    const app = await this.find(orgId, appId, viewer);
    if (!app) return null;
    const artifact = await this.db.artifact.findFirst({
      where: { id: app.artifactId, organizationId: orgId, status: 'AVAILABLE' },
    });
    if (!artifact) return null;
    try {
      return await this.artifacts.presignDownloadFor(artifact);
    } catch (err) {
      throw storageError(err);
    }
  }

  // ── on a leased device ───

  /**
   * Install, uninstall, launch or terminate a library app on the device `sessionId` holds. The
   * caller must be allowed to act on the session (its creator, or an admin with
   * `devices:maintain`); the command carries the lease's fencing token, so it does nothing once
   * the lease has moved on.
   */
  async act(
    p: Principal,
    action: AppAction,
    appId: string,
    sessionId: string,
  ): Promise<{ app: AppView; deviceId: string; udid: string; result: Record<string, unknown> }> {
    if (!this.devices) {
      throw new AppLibraryError(503, 'devices_unavailable', 'the Node protocol v1 path is off');
    }
    const app = await this.find(p.orgId, appId, p);
    if (!app) throw new AppLibraryError(404, 'not_found', 'app not found');
    const creator = await this.devices.creatorOf(sessionId, p.orgId);
    if (!creator) throw new AppLibraryError(404, 'unknown_session', 'unknown session');
    if (!mayActOnSession(p, creator)) {
      throw new AppLibraryError(403, 'forbidden', SESSION_OWNED_BY_ANOTHER);
    }
    const held = await this.devices.leases.findActiveByOwner(p.orgId, {
      type: 'session',
      id: sessionId,
    });
    if (!held) throw new AppLibraryError(409, 'lease_not_held', 'the session holds no device');
    const { lease, device } = held;
    const event = {
      orgId: p.orgId,
      action: `app.${action}` as AuditAction,
      target: { type: 'app', id: app.id },
      detail: {
        packageId: app.packageId,
        sessionId,
        deviceId: device.id,
        udid: device.udid,
      },
    };
    const refuse = async (error: AppLibraryError): Promise<never> => {
      await this.audit.record({ ...event, outcome: 'failure', reason: error.message });
      throw error;
    };

    if ((device.platform ?? '').toLowerCase() !== app.platform) {
      return refuse(
        new AppLibraryError(422, 'platform_mismatch', `the app is for ${app.platform}`),
      );
    }
    if (action === 'install' && isFarmApp(app.packageId)) {
      return refuse(protectedApp(app.packageId));
    }
    if (action === 'install') {
      // A simulator runs only a simulator build, an iPhone only a device-signed IPA (ADR-0039).
      // Checked before the profile, which would otherwise name the wrong reason.
      const kind = await this.db.device.findUnique({
        where: { id: device.id },
        select: { deviceType: true },
      });
      const deviceTarget: BuildTarget = kind?.deviceType === 'simulator' ? 'simulator' : 'device';
      const appTarget: BuildTarget = app.buildTarget === 'simulator' ? 'simulator' : 'device';
      if (app.platform === 'ios' && deviceTarget !== appTarget) {
        return refuse(
          new AppLibraryError(
            409,
            'wrong_target',
            appTarget === 'simulator'
              ? 'this is a simulator build; it installs only on an iOS simulator'
              : 'this IPA is built for iPhones; a simulator installs only a zipped .app built for it',
            {
              buildTarget: appTarget,
              deviceType: deviceTarget === 'simulator' ? 'simulator' : 'real',
            },
          ),
        );
      }
    }
    const nodeId = device.nodeId;
    if (!nodeId || !this.devices.gateway.isConnected(nodeId)) {
      return refuse(new AppLibraryError(503, 'node_offline', "the device's Node is not connected"));
    }
    if (!this.devices.gateway.supports(nodeId, COMMAND[action])) {
      return refuse(
        new AppLibraryError(
          501,
          'not_supported_by_node',
          `the Node does not run ${COMMAND[action]}`,
        ),
      );
    }
    // Refused here, before anything is sent, when the device says it cannot (ADR-0019).
    if (!deviceSupports(await capabilitiesReader(this.db)(device.id), COMMAND[action])) {
      return refuse(
        new AppLibraryError(501, 'unsupported', `this device does not support ${COMMAND[action]}`),
      );
    }

    const params: Record<string, unknown> = { package_id: app.packageId };
    if (action === 'install') {
      // Checked here, not only on the device: iOS's own refusal names no profile or device.
      const refusal = installRefusal(app.signing ?? null, device.udid);
      if (refusal) return refuse(new AppLibraryError(422, refusal.code, refusal.message));
      const artifact = await this.db.artifact.findFirst({
        where: { id: app.artifactId, organizationId: p.orgId, status: 'AVAILABLE' },
      });
      if (!artifact) {
        return refuse(new AppLibraryError(409, 'app_unavailable', "the app's file is missing"));
      }
      let signed;
      try {
        // Minted now, for the Node only; never logged or audited.
        signed = await this.artifacts.presignDownloadFor(artifact);
      } catch (err) {
        const refusal = storageError(err);
        if (refusal instanceof AppLibraryError) return refuse(refusal);
        throw err;
      }
      Object.assign(params, {
        app_id: app.id,
        platform: app.platform,
        size_bytes: Number(app.sizeBytes),
        sha256: app.sha256,
        download: { url: signed.url, expires_at: signed.expiresAt.toISOString() },
      });
    }

    let result: Record<string, unknown>;
    try {
      result = await this.devices.gateway.sendCommand(nodeId, {
        commandType: COMMAND[action],
        deviceUdid: device.udid,
        fencingToken: lease.fencingToken,
        timeoutMs: TIMEOUT_MS[action],
        params,
      });
    } catch (err) {
      return refuse(commandError(err));
    }
    await this.audit.record({ ...event, outcome: 'success' });
    return { app: view(app), deviceId: device.id, udid: device.udid, result };
  }

  // ── in a session's capabilities ───

  /**
   * Before a lease: whether `p` may start a session with this library build, and on which devices.
   * An app that cannot run where asked is refused here, so no phone is leased for nothing.
   */
  async resolveForSession(
    p: Principal,
    appId: string,
    wanted: SessionAppWanted,
  ): Promise<ResolvedSessionApp> {
    const { app } = await this.sessionApp(p, appId);
    if (wanted.platform && wanted.platform.toLowerCase() !== app.platform) {
      throw new AppLibraryError(422, 'platform_mismatch', `the app is for ${app.platform}`);
    }
    // The empty udid matches no profile, so only the answer about expiry means anything here.
    const expired = installRefusal(app.signing ?? null, '');
    if (expired?.code === 'profile_expired') {
      throw new AppLibraryError(422, expired.code, expired.message);
    }
    const deviceType =
      app.platform !== 'ios' ? undefined : app.buildTarget === 'simulator' ? 'simulator' : 'real';
    if (deviceType && wanted.deviceType && wanted.deviceType.toLowerCase() !== deviceType) {
      throw new AppLibraryError(
        409,
        'wrong_target',
        deviceType === 'simulator'
          ? 'this is a simulator build; it installs only on an iOS simulator'
          : 'this IPA is built for iPhones; a simulator installs only a zipped .app built for it',
        { buildTarget: app.buildTarget, deviceType: wanted.deviceType },
      );
    }
    return {
      id: app.id,
      packageId: app.packageId,
      platform: app.platform,
      deviceType,
      deviceIds: await this.provisionedDeviceIds(p, app.signing ?? null, wanted),
    };
  }

  /**
   * After the grant: the Node's `app` params. Everything is read again, since the request may have
   * queued while the app was deleted or hidden, and checked against the device that was granted.
   * The signed URL is for the Node only; never logged or audited.
   */
  async startParams(
    p: Principal,
    appId: string,
    device: { id: string; udid: string },
  ): Promise<{
    app_id: string;
    platform: string;
    package_id: string;
    size_bytes: number;
    sha256: string;
    download: { url: string; expires_at: string };
  }> {
    const { app, artifact } = await this.sessionApp(p, appId);
    const refusal = installRefusal(app.signing ?? null, device.udid);
    if (refusal) throw new AppLibraryError(422, refusal.code, refusal.message);
    // Within the organisation, and closed when there is no row: unknown capabilities would pass.
    const granted = await this.db.device.findFirst({
      where: { id: device.id, organizationId: p.orgId },
      select: { reportedCapabilities: true },
    });
    if (!granted || !deviceSupports(granted.reportedCapabilities, COMMAND.install)) {
      throw new AppLibraryError(501, 'unsupported', 'this device does not support app.install');
    }
    let signed;
    try {
      signed = await this.artifacts.presignDownloadFor(artifact, SESSION_APP_URL_TTL_S);
    } catch (err) {
      throw storageError(err);
    }
    return {
      app_id: app.id,
      platform: app.platform,
      package_id: app.packageId,
      size_bytes: Number(app.sizeBytes),
      sha256: app.sha256,
      download: { url: signed.url, expires_at: signed.expiresAt.toISOString() },
    };
  }

  /** The app and its stored file, if `p` may start a session with it. */
  private async sessionApp(p: Principal, appId: string): Promise<{ app: any; artifact: any }> {
    const missing = SESSION_APP_PERMISSIONS.find((permission) => !can(p, permission));
    if (missing) throw new AppLibraryError(403, 'forbidden', `missing permission: ${missing}`);
    const app = await this.find(p.orgId, appId, p);
    if (!app) throw new AppLibraryError(404, 'not_found', 'app not found');
    const artifact = await this.db.artifact.findFirst({
      where: { id: app.artifactId, organizationId: p.orgId, status: 'AVAILABLE' },
    });
    if (!artifact) {
      throw new AppLibraryError(409, 'app_unavailable', "the app's file is missing");
    }
    if (isFarmApp(app.packageId)) throw protectedApp(app.packageId);
    return { app, artifact };
  }

  /**
   * For a profile that lists devices: the organisation's devices `p` may see that it lists, and
   * that the test pins if it pins any. Null when the build is not limited to listed devices.
   */
  private async provisionedDeviceIds(
    p: Principal,
    signing: AppSigning | null,
    wanted: SessionAppWanted,
  ): Promise<string[] | null> {
    if (!signing || signing.platform !== 'ios' || !('profile' in signing)) return null;
    if (signing.profile.devices === 'all') return null;
    const hidden = (await this.visibility?.hiddenUdids(p)) ?? new Set<string>();
    const devices: { id: string; udid: string }[] = await this.db.device.findMany({
      where: { organizationId: p.orgId },
      select: { id: true, udid: true },
    });
    // Pins are matched exactly, as the lease matches them; the profile without case.
    const ids = devices
      .filter(
        (d) =>
          !hidden.has(d.udid) &&
          !installRefusal(signing, d.udid) &&
          (!wanted.udid || d.udid === wanted.udid) &&
          (!wanted.udids?.length || wanted.udids.includes(d.udid)),
      )
      .map((d) => d.id);
    // An empty list would grant nothing (never "any device"): a refusal the client can act on.
    if (ids.length === 0) {
      throw new AppLibraryError(
        422,
        'device_not_provisioned',
        "no device this session could use is in the app's provisioning profile; add one to the profile and re-sign",
      );
    }
    return ids;
  }

  /** Another team's app, for someone not in it, is as unknown as one that does not exist. */
  private async find(orgId: string, appId: string, viewer?: Principal): Promise<any | null> {
    return this.db.libraryApp.findFirst({
      where: { id: appId, organizationId: orgId, ...(await this.teamWhere(viewer)) },
    });
  }

  private async teamHidden(viewer: Principal, teamId: string | null): Promise<boolean> {
    if (!teamId || !this.visibility) return false;
    const teams = await this.visibility.visibleTeamIds(viewer);
    return teams !== null && !teams.includes(teamId);
  }

  /** The apps `viewer` may see: shared ones and their teams' (no condition for an org admin). */
  private async teamWhere(viewer?: Principal): Promise<Record<string, unknown>> {
    if (!viewer || !this.visibility) return {};
    const teams = await this.visibility.visibleTeamIds(viewer);
    if (teams === null) return {};
    // Under AND: a listing's cursor writes its own OR.
    return { AND: [{ OR: [{ teamId: null }, { teamId: { in: teams } }] }] };
  }

  /**
   * The team an upload is for: the key's team for a key limited to one, else the one asked for
   * (by id or name), which the uploader must be in unless they are an org admin; else none.
   */
  private async uploadTeam(p: Principal, ref: unknown): Promise<string | null> {
    if (ref === undefined || ref === null || ref === '') {
      return p.teamId ?? null;
    }
    if (typeof ref !== 'string') {
      throw new AppLibraryError(400, 'invalid_request', 'teamId must be a team id or name');
    }
    const team = await this.db.team.findFirst({
      where: { organizationId: p.orgId, OR: [{ id: ref }, { name: ref }] },
      select: { id: true },
    });
    if (!team) throw new AppLibraryError(400, 'unknown_team', `unknown team: ${ref}`);
    if (p.teamId && team.id !== p.teamId) {
      throw new AppLibraryError(403, 'forbidden', 'this API key is limited to another team');
    }
    const teams = (await this.visibility?.visibleTeamIds(p)) ?? null;
    if (teams !== null && !teams.includes(team.id)) {
      throw new AppLibraryError(403, 'forbidden', 'you are not a member of that team');
    }
    return team.id;
  }

  private async discardArtifact(row: any): Promise<void> {
    await this.db.artifact.deleteMany({ where: { id: row.id } });
    await this.artifacts.deleteObject(row);
  }
}

function protectedApp(packageId: string): AppLibraryError {
  return new AppLibraryError(
    403,
    'protected_app',
    `${packageId} is one of the farm's own apps; it is never installed from the library`,
  );
}

function storageError(err: unknown): unknown {
  if (err instanceof ArtifactStorageUnavailable) {
    return new AppLibraryError(503, 'artifact_storage_unavailable', 'no artifact storage');
  }
  return err;
}

/** What the caller is told when a Node command did not succeed. */
function commandError(err: unknown): AppLibraryError {
  if (!(err instanceof CommandError)) {
    return new AppLibraryError(500, 'internal_error', 'internal error');
  }
  switch (err.code) {
    case 'failed': {
      const code = err.nodeCode ?? 'failed';
      const message = err.message.replace(/^[^:]+:\s*/, '');
      return new AppLibraryError(NODE_CODE_STATUS[code] ?? 502, code, message);
    }
    case 'rejected':
      // Refused at acknowledgement, e.g. lease_not_current or unknown_device.
      return new AppLibraryError(409, 'rejected_by_node', err.message);
    case 'node_offline':
      return new AppLibraryError(503, 'node_offline', err.message);
    default:
      // The Node may have done it anyway; never retried under a new command id.
      return new AppLibraryError(504, err.code, err.message, {
        outcomeUnknown: err.outcomeUnknown,
      });
  }
}

function view(row: any): AppView {
  return {
    id: row.id,
    platform: row.platform,
    packageId: row.packageId,
    version: row.version,
    buildNumber: row.buildNumber,
    name: row.name,
    sizeBytes: Number(row.sizeBytes),
    sha256: row.sha256,
    artifactId: row.artifactId,
    signing: row.signing ?? null,
    buildTarget: row.buildTarget === 'simulator' ? 'simulator' : 'device',
    createdBy: { type: row.createdByType, id: row.createdById },
    createdAt: row.createdAt.toISOString(),
    teamId: row.teamId ?? null,
  };
}
