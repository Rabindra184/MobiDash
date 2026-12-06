import { createHash } from 'crypto';
import { createReadStream, createWriteStream, promises as fsp } from 'fs';
import http from 'http';
import https from 'https';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { UsageError } from './args';

/**
 * Every Hub operation the CLI calls, by its `operationId` in `openapi/xenon-v1.yaml`. A test
 * fails when an entry here is not in that document with the same method and path, so the CLI
 * cannot drift from what the Hub is described to serve.
 */
export const OPERATIONS = {
  getMe: ['GET', '/xenon/api/v1/me'],
  listDevices: ['GET', '/xenon/api/v1/devices'],
  listNodes: ['GET', '/xenon/api/v1/nodes'],
  listSessions: ['GET', '/xenon/api/v1/sessions'],
  createSession: ['POST', '/xenon/api/v1/sessions'],
  getSession: ['GET', '/xenon/api/v1/sessions/{sessionId}'],
  renewSession: ['POST', '/xenon/api/v1/sessions/{sessionId}/renew'],
  endSession: ['DELETE', '/xenon/api/v1/sessions/{sessionId}'],
  listSessionCommands: ['GET', '/xenon/api/v1/sessions/{sessionId}/commands'],
  getSessionFailure: ['GET', '/xenon/api/v1/sessions/{sessionId}/failure'],
  listReservations: ['GET', '/xenon/api/reservation'],
  reserveDevice: ['POST', '/xenon/api/reservation/{udid}/reserve'],
  releaseDevice: ['POST', '/xenon/api/reservation/{udid}/release'],
  listApps: ['GET', '/xenon/api/v1/apps'],
  startAppUpload: ['POST', '/xenon/api/v1/apps/uploads'],
  completeAppUpload: ['POST', '/xenon/api/v1/apps/uploads/{uploadId}/complete'],
  deleteApp: ['DELETE', '/xenon/api/v1/apps/{appId}'],
  installApp: ['POST', '/xenon/api/v1/apps/{appId}/install'],
  uninstallApp: ['POST', '/xenon/api/v1/apps/{appId}/uninstall'],
  launchApp: ['POST', '/xenon/api/v1/apps/{appId}/launch'],
  terminateApp: ['POST', '/xenon/api/v1/apps/{appId}/terminate'],
  listArtifacts: ['GET', '/xenon/api/v1/artifacts'],
  getArtifact: ['GET', '/xenon/api/v1/artifacts/{artifactId}'],
  getArtifactDownload: ['GET', '/xenon/api/v1/artifacts/{artifactId}/download'],
  setBuildInfo: ['PUT', '/xenon/api/v1/builds/info'],
  uploadBuildTestResults: ['POST', '/xenon/api/v1/builds/test-results'],
  listBuildTestCases: ['GET', '/xenon/api/v1/builds/test-cases'],
  listSessionTestCases: ['GET', '/xenon/api/v1/sessions/{sessionId}/test-cases'],
} as const satisfies Record<string, readonly [string, string]>;

export type OperationId = keyof typeof OPERATIONS;

/** The Hub answered, but not with success. `status` 0 means it could not be reached at all. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** The body's `error`: a stable code where the route has one. */
    readonly code: string | null,
    message: string,
    readonly body: unknown = null,
    /** The `Retry-After` of a 429, in seconds, when the Hub sent a whole number. */
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface CallOptions {
  path?: Record<string, string>;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** Bytes sent as they are (a report file) with their own content type, instead of `body`. */
  raw?: { contentType: string; data: Buffer };
  /** Statuses besides 2xx whose body is an answer, not a failure (a session's 408 and 503). */
  accept?: number[];
  timeoutMs?: number;
}

export interface CallResult<T = any> {
  status: number;
  body: T;
}

const DEFAULT_TIMEOUT_MS = 60_000;
/** Object storage silent this long is taken as gone, so a stalled store cannot hang a CI job. */
const STORAGE_IDLE_MS = 120_000;

export class HubClient {
  constructor(
    private readonly hub: string,
    private readonly apiKey: string,
    private readonly userAgent = 'xenon-cli',
  ) {}

  /**
   * One request to the Hub. Redirects are refused rather than followed: a custom header goes
   * with a redirect to wherever it points, and the key must never leave the Hub's origin.
   */
  async call<T = any>(operation: OperationId, options: CallOptions = {}): Promise<CallResult<T>> {
    const [method, template] = OPERATIONS[operation];
    const path = template.replace(/\{(\w+)\}/g, (_m, name: string) => {
      const value = options.path?.[name];
      if (value === undefined || value === '') throw new Error(`missing path value ${name}`);
      // Dots survive encoding and a URL drops dot segments: the request would go elsewhere.
      if (value === '.' || value === '..') throw new UsageError(`${value} is not an id`);
      return encodeURIComponent(value);
    });
    const url = new URL(path, this.hub);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      'X-Xenon-API-Key': this.apiKey,
      Accept: 'application/json',
      'User-Agent': this.userAgent,
    };
    let body: string | Buffer | undefined;
    if (options.raw) {
      headers['Content-Type'] = options.raw.contentType;
      body = options.raw.data;
    } else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (err: any) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      // The cause names the host at most; never the request's headers.
      const why = timedOut ? 'timed out' : (err?.cause?.code ?? err?.cause?.message ?? 'failed');
      throw new ApiError(0, null, `cannot reach the Hub at ${url.host}: ${why}`);
    }
    const text = await res.text();
    let parsed: any = null;
    let isJson = text === '';
    if (text !== '') {
      try {
        parsed = JSON.parse(text);
        isJson = true;
      } catch {
        parsed = null;
      }
    }
    if (res.ok || options.accept?.includes(res.status)) {
      // A sign-in page or a proxy's answer is not "nothing found".
      if (!isJson) {
        throw new ApiError(
          res.status,
          null,
          `${url.host} answered HTTP ${res.status} with something that is not JSON; ` +
            'is XENON_HUB_URL a Xenon Hub?',
        );
      }
      return { status: res.status, body: parsed as T };
    }
    const after = /^\d{1,6}$/.test(res.headers.get('retry-after') ?? '')
      ? Number(res.headers.get('retry-after'))
      : null;
    throw new ApiError(
      res.status,
      errorCode(parsed),
      describeFailure(res.status, parsed),
      parsed,
      after,
    );
  }
}

function errorCode(body: any): string | null {
  return body && typeof body.error === 'string' ? body.error : null;
}

function describeFailure(status: number, body: any): string {
  const error = errorCode(body);
  const message = body && typeof body.message === 'string' ? body.message : null;
  if (status === 401) {
    return 'the Hub refused the API key (401): check XENON_API_KEY and that it is for this Hub';
  }
  const said = message && error && message !== error ? `${error}: ${message}` : (message ?? error);
  if (status === 403) return `not allowed (403)${said ? `: ${said}` : ''}`;
  return said ? `${said} (HTTP ${status})` : `the Hub answered HTTP ${status}`;
}

/** A file's size and lower-case hex SHA-256, read once as a stream. */
export async function fingerprint(path: string): Promise<{ sizeBytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    sizeBytes += (chunk as Buffer).length;
  }
  return { sizeBytes, sha256: hash.digest('hex') };
}

/** Where a signed URL points, safe to show: its scheme and host, never its path or query. */
function storageHost(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

function parseSignedUrl(raw: unknown): URL {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    throw new ApiError(0, null, 'the Hub answered with a storage address that is not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ApiError(0, null, 'the Hub answered with a storage address that is not http(s)');
  }
  return url;
}

/**
 * PUT a file to a presigned URL with exactly the signed headers. `http.request` rather than
 * `fetch`: the signature covers Content-Length, and a streamed `fetch` body is sent chunked.
 * No Xenon credential goes with it, and a failure names the storage host only: the URL is a
 * bearer secret.
 */
export async function putFile(
  target: { url: string; headers?: Record<string, string> },
  path: string,
  sizeBytes: number,
): Promise<void> {
  const url = parseSignedUrl(target.url);
  const headers: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(target.headers ?? {})) {
    if (k.toLowerCase() !== 'content-length') headers[k] = v;
  }
  headers['Content-Length'] = sizeBytes;
  const send = url.protocol === 'https:' ? https.request : http.request;
  await new Promise<void>((resolve, reject) => {
    const fail = (why: string) =>
      reject(new ApiError(0, null, `uploading to ${storageHost(url)} failed: ${why}`));
    const req = send(url, { method: 'PUT', headers }, (res) => {
      res.resume();
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) resolve();
        else fail(`HTTP ${status}`);
      });
      res.on('error', () => fail('the connection broke'));
    });
    req.on('error', (err: any) => fail(err?.code ?? 'the connection broke'));
    req.setTimeout(STORAGE_IDLE_MS, () => {
      fail('no answer from storage');
      req.destroy();
    });
    const file = createReadStream(path);
    file.on('error', () => {
      req.destroy();
      reject(new ApiError(0, null, `cannot read ${path}`));
    });
    file.pipe(req);
  });
}

/** Aborts when `touch` has not been called for `ms`. */
function idleAbort(ms: number): { signal: AbortSignal; touch(): void; stop(): void } {
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), ms);
  return {
    signal: controller.signal,
    touch() {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), ms);
    },
    stop: () => clearTimeout(timer),
  };
}

/**
 * GET a presigned URL into a new file (never over an existing one unless `overwrite`), checking
 * the bytes against the size and SHA-256 the Hub recorded. A partial or wrong file is removed.
 */
export async function downloadFile(
  rawUrl: unknown,
  dest: string,
  expected: { sizeBytes?: number; sha256?: string },
  overwrite: boolean,
): Promise<{ sizeBytes: number; sha256: string }> {
  const url = parseSignedUrl(rawUrl);
  const idle = idleAbort(STORAGE_IDLE_MS);
  let res: Response;
  try {
    // No headers at all: the signature is the credential, and the Hub's key is not for storage.
    res = await fetch(url, { redirect: 'error', signal: idle.signal });
  } catch {
    idle.stop();
    throw new ApiError(0, null, `downloading from ${storageHost(url)} failed`);
  }
  if (!res.ok || !res.body) {
    idle.stop();
    throw new ApiError(0, null, `downloading from ${storageHost(url)} failed: HTTP ${res.status}`);
  }
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const out = createWriteStream(dest, { flags: overwrite ? 'w' : 'wx', mode: 0o600 });
  try {
    await pipeline(
      Readable.fromWeb(res.body as any),
      async function* (source) {
        for await (const chunk of source) {
          idle.touch();
          hash.update(chunk as Buffer);
          sizeBytes += (chunk as Buffer).length;
          yield chunk;
        }
      },
      out,
    );
  } catch (err: any) {
    idle.stop();
    if (err?.code === 'EEXIST') {
      throw new ApiError(0, null, `${dest} already exists; pass --force to replace it`);
    }
    await fsp.rm(dest, { force: true });
    throw new ApiError(0, null, `writing ${dest} failed: ${err?.code ?? 'the download broke'}`);
  }
  idle.stop();
  const sha256 = hash.digest('hex');
  const wrongSize = expected.sizeBytes !== undefined && expected.sizeBytes !== sizeBytes;
  const wrongHash =
    typeof expected.sha256 === 'string' &&
    /^[0-9a-f]{64}$/i.test(expected.sha256) &&
    expected.sha256.toLowerCase() !== sha256;
  if (wrongSize || wrongHash) {
    await fsp.rm(dest, { force: true });
    throw new ApiError(0, null, 'the downloaded file does not match what the Hub recorded');
  }
  return { sizeBytes, sha256 };
}
