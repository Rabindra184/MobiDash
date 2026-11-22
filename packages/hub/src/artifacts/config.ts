/**
 * Object storage settings for artifacts (docs/adr/0012-artifact-storage.md). Storage is enabled by
 * XENON_S3_BUCKET; every other setting has a default.
 */
export interface ArtifactStorageConfig {
  bucket: string;
  region: string;
  /** Where the Hub itself reaches the store (e.g. http://minio:9000). Unset: AWS S3. */
  endpoint?: string;
  /** Host the presigned URLs name, the one Nodes and browsers reach. Defaults to `endpoint`. */
  publicEndpoint?: string;
  /** Unset: the AWS SDK's default credential chain (environment, instance role, ...). */
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle: boolean;
  /** Server-side encryption every object is written with. */
  sse: 'AES256' | 'aws:kms';
  kmsKeyId?: string;
  uploadTtlSeconds: number;
  downloadTtlSeconds: number;
  maxBytes: number;
  /** Create the bucket on start when it is missing (development only). */
  createBucket: boolean;
}

export const UPLOAD_TTL_DEFAULT_S = 15 * 60;
export const UPLOAD_TTL_MAX_S = 60 * 60;
export const DOWNLOAD_TTL_DEFAULT_S = 60;
export const DOWNLOAD_TTL_MAX_S = 15 * 60;
export const MAX_BYTES_DEFAULT = 2 * 1024 ** 3;
/** A single S3 PUT stores at most 5 GiB; larger files need multipart uploads (ART-008). */
export const MAX_BYTES_LIMIT = 5 * 1024 ** 3;

const truthy = (v: string | undefined) =>
  ['1', 'true', 'yes'].includes((v ?? '').trim().toLowerCase());

function seconds(raw: string | undefined, fallback: number, max: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new Error(`${name} must be a whole number of seconds from 1 to ${max}`);
  }
  return n;
}

export function parseArtifactStorageConfig(
  env: Record<string, string | undefined>,
): ArtifactStorageConfig | undefined {
  const bucket = env.XENON_S3_BUCKET?.trim();
  if (!bucket) return undefined;
  const endpoint = env.XENON_S3_ENDPOINT?.trim() || undefined;
  const sse = (env.XENON_S3_SSE?.trim() || 'AES256') as ArtifactStorageConfig['sse'];
  if (sse !== 'AES256' && sse !== 'aws:kms') {
    throw new Error('XENON_S3_SSE must be AES256 or aws:kms');
  }
  const kmsKeyId = env.XENON_S3_KMS_KEY_ID?.trim() || undefined;
  if (sse === 'aws:kms' && !kmsKeyId)
    throw new Error('XENON_S3_SSE=aws:kms needs XENON_S3_KMS_KEY_ID');
  const accessKeyId = env.XENON_S3_ACCESS_KEY_ID?.trim() || undefined;
  const secretAccessKey = env.XENON_S3_SECRET_ACCESS_KEY || undefined;
  if (!accessKeyId !== !secretAccessKey) {
    throw new Error('set both XENON_S3_ACCESS_KEY_ID and XENON_S3_SECRET_ACCESS_KEY, or neither');
  }
  let maxBytes = MAX_BYTES_DEFAULT;
  if (env.XENON_ARTIFACT_MAX_BYTES?.trim()) {
    maxBytes = Number(env.XENON_ARTIFACT_MAX_BYTES);
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES_LIMIT) {
      throw new Error(`XENON_ARTIFACT_MAX_BYTES must be from 1 to ${MAX_BYTES_LIMIT}`);
    }
  }
  return {
    bucket,
    region: env.XENON_S3_REGION?.trim() || 'us-east-1',
    endpoint,
    publicEndpoint: env.XENON_S3_PUBLIC_ENDPOINT?.trim() || endpoint,
    accessKeyId,
    secretAccessKey,
    forcePathStyle:
      env.XENON_S3_FORCE_PATH_STYLE === undefined
        ? endpoint !== undefined
        : truthy(env.XENON_S3_FORCE_PATH_STYLE),
    sse,
    kmsKeyId,
    uploadTtlSeconds: seconds(
      env.XENON_ARTIFACT_UPLOAD_TTL_S,
      UPLOAD_TTL_DEFAULT_S,
      UPLOAD_TTL_MAX_S,
      'XENON_ARTIFACT_UPLOAD_TTL_S',
    ),
    downloadTtlSeconds: seconds(
      env.XENON_ARTIFACT_DOWNLOAD_TTL_S,
      DOWNLOAD_TTL_DEFAULT_S,
      DOWNLOAD_TTL_MAX_S,
      'XENON_ARTIFACT_DOWNLOAD_TTL_S',
    ),
    maxBytes,
    createBucket: truthy(env.XENON_S3_CREATE_BUCKET),
  };
}
