import { randomUUID } from 'crypto';
import { createLogger, type nodeProtocol } from '@xenon-device-management/core';
import type { ArtifactStore, UploadTarget } from './ArtifactStore';
import { hexToBase64 } from './checksum';
import { recordRecordingPart } from '../telemetry/tracing';
import { can, type Principal } from '../auth/principal';
import type { ArtifactStorageConfig } from './config';
import type { ArtifactExpiryPolicy } from '../retention/RetentionSettings';
import { FAILED_KEEP_DAYS, PENDING_GRACE_MS, DAY_MS } from '../retention/policy';
import { MANUAL_NOT_KEPT_MESSAGE, type ManualSessions } from '../session/manualSessions';

const log = createLogger('ArtifactService');

type UploadRequest = nodeProtocol.ArtifactUploadRequestPayload;
type UploadComplete = nodeProtocol.ArtifactUploadCompletePayload;
type HubArtifactPayload = nodeProtocol.HubArtifactPayload;

/** What Nodes upload (protocol v1), plus `app` for app library uploads, which only REST creates. */
export type ArtifactKind = UploadRequest['kind'] | 'app';
export const ARTIFACT_KINDS: readonly ArtifactKind[] = [
  'screenshot',
  'video',
  'device_log',
  'other',
  'app',
  'network_capture',
];

/**
 * Kinds only some callers may read (docs/adr/0034): a session's network capture shows the app's
 * traffic and the hosts other apps on the phone reached, so it needs `devices:control`.
 */
export const RESTRICTED_KINDS: readonly string[] = ['network_capture'];

/** The kinds a caller may not read: the one place that rule is applied. */
export const hiddenKindsFor = (principal: Principal): readonly string[] =>
  can(principal, 'devices:control') ? [] : RESTRICTED_KINDS;

/** A media type without line breaks or other header-breaking characters (RFC 6838 tokens). */
const TOKEN = '[A-Za-z0-9!#$&^_.+-]+';
const CONTENT_TYPE = new RegExp(`^${TOKEN}/${TOKEN}(\\s*;\\s*${TOKEN}=(${TOKEN}|"[^"\\r\\n]*"))*$`);

/** Bucket key for an artifact: built from the row only, never from anything a client sent. */
export function objectKeyFor(organizationId: string, artifactId: string): string {
  return `orgs/${organizationId}/artifacts/${artifactId}`;
}

/** The last path segment, without control characters: a name to show, never a path. */
export function displayName(raw: string | undefined): string | null {
  if (!raw) return null;
  const base = raw.split(/[/\\]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\x00-\x1f\x7f]/g, '').trim();
  return clean === '' || clean === '.' || clean === '..' ? null : clean.slice(0, 255);
}

export interface ArtifactView {
  id: string;
  kind: string;
  name: string | null;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  sessionId: string | null;
  deviceId: string | null;
  nodeId: string | null;
  createdAt: string;
  completedAt: string | null;
  expiresAt: string | null;
  /** A video's first frame on the Hub's clock (docs/adr/0037); null when the Node did not say. */
  mediaStartedAt: string | null;
}

export interface ListFilter {
  sessionId?: string;
  deviceId?: string;
  kind?: string;
  limit?: number;
  /** Id of the last artifact of the previous page. */
  after?: string;
  /** Kinds the caller may not read: left out (`RESTRICTED_KINDS`). */
  hidden?: readonly string[];
  /** Left out: artifacts of these devices, and these artifacts (team pools, ADR-0038). */
  excludeDeviceIds?: readonly string[];
  excludeIds?: readonly string[];
}

export class ArtifactStorageUnavailable extends Error {
  constructor() {
    super('artifact storage is not configured');
    this.name = 'ArtifactStorageUnavailable';
  }
}

/**
 * Artifacts: rows in `artifacts`, bytes in the bucket (docs/adr/0012-artifact-storage.md). Every
 * read takes the organisation; Node uploads take the organisation from the Node's row.
 */
export class ArtifactService {
  constructor(
    private readonly db: any,
    private readonly store: ArtifactStore | null,
    private readonly config: Pick<ArtifactStorageConfig, 'maxBytes' | 'sse'> | null,
    /** Retention (docs/adr/0051); absent, an available artifact never expires. */
    private readonly retention: ArtifactExpiryPolicy | null = null,
    /** Unkept or purged manual sessions take no uploads; absent, every session's are taken. */
    private readonly manual: Pick<ManualSessions, 'refusesUploads'> | null = null,
  ) {}

  get storageConfigured(): boolean {
    return this.store !== null;
  }

  // ── Node uploads (protocol messages artifact.upload_request / artifact.upload_complete) ───

  async requestUpload(nodeId: string, req: UploadRequest): Promise<HubArtifactPayload> {
    const refuse = (code: string, message: string): HubArtifactPayload => ({
      request_id: req.request_id,
      status: 'error',
      error: { code, message },
    });
    if (!this.store || !this.config) {
      return refuse('storage_unavailable', 'the Hub has no artifact storage configured');
    }
    if (req.size_bytes > this.config.maxBytes) {
      return refuse('too_large', `artifacts are limited to ${this.config.maxBytes} bytes`);
    }
    if (!CONTENT_TYPE.test(req.content_type)) {
      return refuse('invalid_request', 'content_type is not a media type');
    }

    const node = await this.db.node.findUnique({
      where: { id: nodeId },
      select: { organizationId: true },
    });
    if (!node) return refuse('unknown_device', 'unknown Node');
    const organizationId: string = node.organizationId;
    const device = await this.db.device.findFirst({
      where: { nodeId, udid: req.device_udid, organizationId },
      select: { id: true },
    });
    if (!device) {
      return refuse('unknown_device', `device ${req.device_udid} is not attached to this Node`);
    }
    if (req.session_id !== undefined) {
      // Any lease state: a recording finishes after its session's lease has ended. Read only.
      const lease = await this.db.deviceLease.findFirst({
        where: {
          organizationId,
          deviceId: device.id,
          ownerType: 'session',
          ownerId: req.session_id,
        },
        select: { id: true },
      });
      if (!lease) {
        return refuse('unknown_session', `session ${req.session_id} did not run on this device`);
      }
      // The Hub keeps a manual session before asking the Node for anything that uploads, so an
      // upload for one still unkept (a log at its end, a late part) is never stored, nor one
      // for a manual session the sweep already purged (its lease outlives it).
      if (this.manual && (await this.manual.refusesUploads(req.session_id, organizationId))) {
        return refuse('manual_not_kept', MANUAL_NOT_KEPT_MESSAGE);
      }
    }

    const existing = await this.db.artifact.findUnique({
      where: { nodeId_nodeRequestId: { nodeId, nodeRequestId: req.request_id } },
    });
    const row = existing ?? (await this.create(nodeId, organizationId, device.id, req));
    if (
      row.sha256 !== req.sha256 ||
      Number(row.sizeBytes) !== req.size_bytes ||
      row.contentType !== req.content_type
    ) {
      return refuse('invalid_request', 'request_id was already used for different content');
    }
    return this.answer(req.request_id, row);
  }

  async completeUpload(nodeId: string, done: UploadComplete): Promise<HubArtifactPayload> {
    const refuse = (code: string, message: string): HubArtifactPayload => ({
      request_id: done.request_id,
      status: 'error',
      artifact_id: done.artifact_id,
      error: { code, message },
    });
    if (!this.store || !this.config) {
      return refuse('storage_unavailable', 'the Hub has no artifact storage configured');
    }
    const row = await this.db.artifact.findFirst({
      where: { id: done.artifact_id, nodeId, nodeRequestId: done.request_id },
    });
    if (!row) return refuse('unknown_artifact', 'no such upload from this Node');
    if (row.status !== 'PENDING') return this.answer(done.request_id, row);

    const verified = await this.verify(row);
    if (verified.status === 'not_uploaded') {
      return refuse('not_uploaded', 'the object is not in storage yet');
    }
    // Counted only by the call that settled the row: a repeated or concurrent upload_complete
    // finds it settled already.
    if (row.kind === 'video' && verified.settled) {
      recordRecordingPart(
        verified.status === 'available' ? 'stored' : 'rejected',
        row.mediaStartedAt ? 'exact' : 'approximate',
        Number(row.sizeBytes),
      );
    }
    if (verified.status === 'failed') return refuse('verification_failed', verified.problem);
    return this.answer(done.request_id, verified.row);
  }

  /**
   * Check a PENDING row's object against what was declared and mark it AVAILABLE, or delete the
   * object and mark it FAILED. Rows already settled are returned as they are.
   */
  async verify(row: any): Promise<
    /** `settled`: this call moved the row out of PENDING (false when another call did). */
    | { status: 'available'; row: any; settled?: boolean }
    | { status: 'not_uploaded' }
    | { status: 'failed'; problem: string; settled?: boolean }
  > {
    if (!this.store || !this.config) throw new ArtifactStorageUnavailable();
    if (row.status === 'AVAILABLE') return { status: 'available', row };
    if (row.status !== 'PENDING') {
      return { status: 'failed', problem: row.failureReason ?? 'upload rejected' };
    }
    const stored = await this.store.head(row.objectKey);
    if (!stored) return { status: 'not_uploaded' };
    const problem =
      stored.size !== Number(row.sizeBytes)
        ? 'size differs from the declared size'
        : stored.serverSideEncryption !== this.config.sse
          ? 'object is not encrypted at rest as required'
          : stored.sha256Base64 !== hexToBase64(row.sha256)
            ? 'stored checksum missing or different from the declared SHA-256'
            : null;
    if (problem) {
      // Never serve an object that does not match its row; the producer may start a new upload.
      const settled = await this.fail(row, problem);
      return { status: 'failed', problem, settled };
    }
    const completedAt = new Date();
    const expiresAt =
      (await this.retention?.artifactExpiry(row.organizationId, row.kind, completedAt)) ?? null;
    const moved = await this.db.artifact.updateMany({
      where: { id: row.id, status: 'PENDING' },
      data: { status: 'AVAILABLE', completedAt, expiresAt },
    });
    log.info(
      `artifact ${row.id} (${row.kind}, ${row.sizeBytes} bytes) stored for ${row.organizationId}`,
    );
    return {
      status: 'available',
      row: await this.db.artifact.findUnique({ where: { id: row.id } }),
      settled: (moved?.count ?? 0) > 0,
    };
  }

  /** Delete a row's object and mark the row FAILED, e.g. when its content is not acceptable. */
  async fail(row: any, problem: string): Promise<boolean> {
    await this.store?.delete(row.objectKey).catch((err) => {
      log.warn(`could not delete rejected artifact ${row.id}: ${err?.message ?? err}`);
    });
    const moved = await this.db.artifact.updateMany({
      where: { id: row.id, status: { in: ['PENDING', 'AVAILABLE'] } },
      data: {
        status: 'FAILED',
        failureReason: problem,
        completedAt: new Date(),
        // Kept a while so the reason can be read, then removed by the retention sweep.
        expiresAt: new Date(Date.now() + FAILED_KEEP_DAYS * DAY_MS),
      },
    });
    log.warn(`artifact ${row.id} rejected: ${problem}`);
    return (moved?.count ?? 0) > 0;
  }

  // ── Uploads by people and service accounts (the app library, XEN-111) ───

  /**
   * A PENDING artifact of `organizationId` and a presigned PUT for it. The caller has checked
   * the permission; the key is built from the new row only.
   */
  async createUpload(
    organizationId: string,
    createdBy: { type: string; id: string },
    spec: { kind: string; name: string | null; contentType: string; size: number; sha256: string },
  ): Promise<{ row: any; upload: UploadTarget }> {
    if (!this.store || !this.config) throw new ArtifactStorageUnavailable();
    const id = randomUUID();
    const row = await this.db.artifact.create({
      data: {
        id,
        organizationId,
        kind: spec.kind,
        objectKey: objectKeyFor(organizationId, id),
        contentType: spec.contentType,
        sizeBytes: BigInt(spec.size),
        sha256: spec.sha256,
        name: displayName(spec.name ?? undefined),
        createdByType: createdBy.type,
        createdById: createdBy.id,
      },
    });
    return { row, upload: await this.uploadTarget(row) };
  }

  /**
   * A fresh presigned PUT for a PENDING row (the previous one may have expired). Moves the row's
   * `expires_at` past the URL's expiry, so the retention sweep never abandons an upload whose URL
   * still works (docs/adr/0051).
   */
  async uploadTarget(row: any): Promise<UploadTarget> {
    if (!this.store) throw new ArtifactStorageUnavailable();
    const target = await this.store.presignUpload({
      key: row.objectKey,
      contentType: row.contentType,
      size: Number(row.sizeBytes),
      sha256Hex: row.sha256,
    });
    await this.db.artifact.updateMany({
      where: { id: row.id, status: 'PENDING' },
      data: { expiresAt: new Date(target.expiresAt.getTime() + PENDING_GRACE_MS) },
    });
    return target;
  }

  /** Bytes of a stored object, for reading an archive's index without fetching all of it. */
  rangeReader(row: any): (offset: number, length: number) => Promise<Buffer> {
    if (!this.store) throw new ArtifactStorageUnavailable();
    const store = this.store;
    return (offset, length) => store.readRange(row.objectKey, offset, length);
  }

  /** A short-lived signed GET for any row of the organisation the caller already resolved. */
  presignDownloadFor(row: any, ttlSeconds?: number): Promise<{ url: string; expiresAt: Date }> {
    if (!this.store) throw new ArtifactStorageUnavailable();
    return this.store.presignDownload(
      {
        key: row.objectKey,
        contentType: row.contentType,
        fileName: row.name ?? `${row.kind}-${row.id}`,
      },
      ttlSeconds,
    );
  }

  /** Remove an object from the bucket; a failure is logged, since the row is already gone. */
  async deleteObject(row: any): Promise<void> {
    await this.store?.delete(row.objectKey).catch((err) => {
      log.warn(`could not delete the object of artifact ${row.id}: ${err?.message ?? err}`);
    });
  }

  // ── Reads, always within one organisation ───

  async list(organizationId: string, filter: ListFilter = {}): Promise<ArtifactView[]> {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = { organizationId, status: 'AVAILABLE' };
    if (filter.sessionId) where.sessionId = filter.sessionId;
    if (filter.deviceId) where.deviceId = filter.deviceId;
    if (filter.kind) where.kind = filter.kind;
    const excluded: Record<string, unknown>[] = [];
    if (filter.excludeDeviceIds?.length) {
      excluded.push({
        OR: [{ deviceId: null }, { deviceId: { notIn: [...filter.excludeDeviceIds] } }],
      });
    }
    if (filter.excludeIds?.length) excluded.push({ id: { notIn: [...filter.excludeIds] } });
    if (excluded.length) where.AND = excluded;
    if (filter.hidden?.length) {
      where.kind =
        filter.kind && !filter.hidden.includes(filter.kind)
          ? filter.kind
          : { notIn: filter.hidden };
      if (filter.kind && filter.hidden.includes(filter.kind)) return [];
    }
    let cursor: { createdAt: Date; id: string } | null = null;
    if (filter.after) {
      cursor = await this.db.artifact.findFirst({
        where: { id: filter.after, organizationId },
        select: { createdAt: true, id: true },
      });
      // An unknown or foreign cursor is an empty page, not an error that confirms it exists.
      if (!cursor) return [];
    }
    const rows = await this.db.artifact.findMany({
      where: cursor
        ? {
            ...where,
            OR: [
              { createdAt: { lt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { lt: cursor.id } },
            ],
          }
        : where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return rows.map(view);
  }

  async get(
    organizationId: string,
    id: string,
    hidden: readonly string[] = [],
  ): Promise<ArtifactView | null> {
    const row = await this.find(organizationId, id);
    return row && !hidden.includes(row.kind) ? view(row) : null;
  }

  /** A short-lived signed GET for an artifact of this organisation; null when there is none. */
  async downloadUrl(
    organizationId: string,
    id: string,
    hidden: readonly string[] = [],
  ): Promise<{ url: string; expiresAt: Date } | null> {
    const row = await this.find(organizationId, id);
    // A kind the caller may not read answers exactly as an unknown id.
    if (!row || hidden.includes(row.kind)) return null;
    if (!this.store) throw new ArtifactStorageUnavailable();
    return this.store.presignDownload({
      key: row.objectKey,
      contentType: row.contentType,
      fileName: row.name ?? `${row.kind}-${row.id}`,
    });
  }

  /** An artifact's bytes as a stream; null when the caller may not read it or there is none. */
  async open(
    organizationId: string,
    id: string,
    hidden: readonly string[],
  ): Promise<NodeJS.ReadableStream | null> {
    const row = await this.find(organizationId, id);
    if (!row || hidden.includes(row.kind)) return null;
    if (!this.store) throw new ArtifactStorageUnavailable();
    return this.store.open(row.objectKey);
  }

  /**
   * `length` bytes of an artifact from `offset` (a recording's index, ADR-0036); null when the
   * caller may not read it or there is none. The range must lie inside the object.
   */
  async readRange(
    organizationId: string,
    id: string,
    hidden: readonly string[],
    offset: number,
    length: number,
  ): Promise<Buffer | null> {
    const row = await this.readable(organizationId, id, hidden, offset, length);
    return row ? this.store!.readRange(row.objectKey, offset, length) : null;
  }

  /** As `readRange`, as a stream: a cut recording's samples, never buffered whole. */
  async openRange(
    organizationId: string,
    id: string,
    hidden: readonly string[],
    offset: number,
    length: number,
  ): Promise<NodeJS.ReadableStream | null> {
    const row = await this.readable(organizationId, id, hidden, offset, length);
    return row ? this.store!.openRange(row.objectKey, offset, length) : null;
  }

  private async readable(
    organizationId: string,
    id: string,
    hidden: readonly string[],
    offset: number,
    length: number,
  ): Promise<any | null> {
    const row = await this.find(organizationId, id);
    if (!row || hidden.includes(row.kind)) return null;
    if (!this.store) throw new ArtifactStorageUnavailable();
    const ok =
      Number.isSafeInteger(offset) &&
      Number.isSafeInteger(length) &&
      offset >= 0 &&
      length > 0 &&
      offset + length <= Number(row.sizeBytes);
    if (!ok) throw new RangeError(`range ${offset}+${length} is outside artifact ${id}`);
    return row;
  }

  /**
   * The last `maxBytes` of an artifact of `kind` (a device log's end is where a failure is), with
   * its whole size and where the returned bytes start; null when the caller may not read it, it
   * is another kind, or there is none.
   */
  async readTail(
    organizationId: string,
    id: string,
    kind: string,
    maxBytes: number,
    hidden: readonly string[],
  ): Promise<{ bytes: Buffer; size: number; from: number; row: ArtifactView } | null> {
    const row = await this.find(organizationId, id);
    if (!row || hidden.includes(row.kind) || row.kind !== kind) return null;
    if (!this.store) throw new ArtifactStorageUnavailable();
    const size = Number(row.sizeBytes);
    const from = Math.max(0, size - maxBytes);
    const bytes =
      size > from ? await this.store.readRange(row.objectKey, from, size - from) : Buffer.alloc(0);
    return { bytes, size, from, row: view(row) };
  }

  private find(organizationId: string, id: string): Promise<any | null> {
    return this.db.artifact.findFirst({ where: { id, organizationId, status: 'AVAILABLE' } });
  }

  private async create(
    nodeId: string,
    organizationId: string,
    deviceId: string,
    req: UploadRequest,
  ): Promise<any> {
    const id = randomUUID();
    try {
      return await this.db.artifact.create({
        data: {
          id,
          organizationId,
          kind: req.kind,
          objectKey: objectKeyFor(organizationId, id),
          contentType: req.content_type,
          sizeBytes: BigInt(req.size_bytes),
          sha256: req.sha256,
          name: displayName(req.name),
          sessionId: req.session_id ?? null,
          deviceId,
          nodeId,
          nodeRequestId: req.request_id,
          createdByType: 'node',
          createdById: nodeId,
          mediaStartedAt: mediaStartOf(req),
        },
      });
    } catch (err: any) {
      // The same request_id raced in twice: the first row wins.
      if (err?.code !== 'P2002') throw err;
      return this.db.artifact.findUnique({
        where: { nodeId_nodeRequestId: { nodeId, nodeRequestId: req.request_id } },
      });
    }
  }

  private async answer(requestId: string, row: any): Promise<HubArtifactPayload> {
    if (row.status === 'AVAILABLE') {
      return { request_id: requestId, status: 'ok', artifact_id: row.id, state: 'available' };
    }
    if (row.status === 'FAILED') {
      return {
        request_id: requestId,
        status: 'error',
        artifact_id: row.id,
        state: 'failed',
        error: {
          code: 'verification_failed',
          message: `${row.failureReason ?? 'upload rejected'}; send a new request_id`,
        },
      };
    }
    const target = await this.uploadTarget(row);
    return {
      request_id: requestId,
      status: 'ok',
      artifact_id: row.id,
      state: 'pending',
      upload: {
        url: target.url,
        method: 'PUT',
        headers: target.headers,
        expires_at: target.expiresAt.toISOString(),
      },
    };
  }
}

function view(row: any): ArtifactView {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    contentType: row.contentType,
    sizeBytes: Number(row.sizeBytes),
    sha256: row.sha256,
    sessionId: row.sessionId,
    deviceId: row.deviceId,
    nodeId: row.nodeId,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    mediaStartedAt: row.mediaStartedAt?.toISOString() ?? null,
  };
}

/**
 * A video's first frame moved onto the Hub's clock: the Node's time plus how far its clock is
 * behind ours when it sent the request. Only with both times, and only for a plausible result.
 */
export function mediaStartOf(
  req: { media_started_at?: number; sent_at?: number },
  now = Date.now(),
): Date | null {
  if (req.media_started_at === undefined || req.sent_at === undefined) return null;
  if (req.media_started_at > req.sent_at) return null;
  const at = req.media_started_at + (now - req.sent_at);
  // A recording lasts at most a day before its upload is given up.
  return at <= now && now - at <= 2 * 86_400_000 ? new Date(at) : null;
}
