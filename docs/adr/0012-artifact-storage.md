# ADR-0012: Artifact storage in S3-compatible object storage

Status: accepted, 2026-11-22. Task XEN-052; catalogue ART-001–005, SEC-003, SEC-008.

## Context

Screenshots, session videos, device logs and test evidence (ART-001–004) are produced on Nodes,
next to the devices, and read by people and CI through the Hub. They are large, so they must not
travel through the Hub process or Postgres, and they belong to one organisation each (constitution
16, ADR-0011). Recording (XEN-053), dashboard screenshots (XEN-113), the v1 app library (XEN-111)
and execution evidence (XEN-123) all need one place to put files before they can be built.

## Decision

- **S3-compatible object storage, one bucket.** The Hub speaks the S3 API (`@aws-sdk/client-s3`)
  to AWS S3 or MinIO; MinIO is what local development, Docker Compose and CI run. One bucket per
  Hub (`XENON_S3_BUCKET`). Postgres holds the `artifacts` table (metadata, owner, state); bytes live
  only in the bucket.
- **Keys are built by the Hub from the row, never from client input:**
  `orgs/<organization_id>/artifacts/<artifact_id>`. The organisation prefix lets an operator apply
  bucket policies, lifecycle rules or replication per organisation; the artifact id is a random
  UUID, so keys are not guessable and a name a Node or user supplies (kept as `name` for display)
  can never traverse into another prefix.
- **Every artifact belongs to one organisation**, the organisation of the Node that produced it
  (the Node row, never a field of the message). Every REST read filters by the caller's
  organisation; another organisation's artifact is 404, like an unknown id. Reading needs the new
  `artifacts:read` permission, which every role holds (viewers read results; `security.md`).
- **A Node asks for an upload over its control channel**, because Nodes connect outbound only and
  hold no REST credential (constitution 4). Three additive protocol v1 messages:
  1. `artifact.upload_request` (Node → Hub): `request_id` (Node-chosen, idempotent per Node),
     `device_udid`, optional `session_id`, `kind` (`screenshot`, `video`, `device_log`, `other`),
     `content_type`, `size_bytes`, `sha256` (hex), optional `name`.
  2. `hub.artifact` (Hub → Node): `request_id`, `status` `ok`/`error`, and either `artifact_id`,
     `state` and an `upload` target (`url`, `method` `PUT`, `headers` the Node must send exactly,
     `expires_at`), or `error {code, message}`.
  3. `artifact.upload_complete` (Node → Hub) after the PUT: `request_id`, `artifact_id`. The Hub
     answers with `hub.artifact` again (`state: available`, or an error).

  The Hub checks that the device is attached to _this_ Node and, when a `session_id` is given, that
  a v1 session ran on that device (any lease state: a recording finishes after its lease ends).
  Uploads only read leases; they never create, renew or end one (only `LeaseService` does).
  A repeated `request_id` from the same Node returns the same artifact with a fresh URL while it
  is still pending.

- **The presigned PUT pins what may be stored.** The URL signs `Content-Length`, `Content-Type`,
  `x-amz-checksum-sha256` and `x-amz-server-side-encryption`, so the store refuses an upload of
  another size, type or content, or one without encryption. On `upload_complete` the Hub runs
  `HeadObject` and marks the row `AVAILABLE` only when size, the stored SHA-256 checksum (which must
  be reported) and server-side encryption match; otherwise it deletes the object and marks the row `FAILED`. Uploads are capped at
  `XENON_ARTIFACT_MAX_BYTES` (2 GiB by default; a single S3 PUT allows 5 GiB; multipart and
  resumable uploads are ART-008).
- **Encrypted at rest (SEC-003).** Every object is written with SSE-S3 (`AES256`), or SSE-KMS
  with `XENON_S3_SSE=aws:kms` and `XENON_S3_KMS_KEY_ID`. The header is part of the signature, and
  the Hub verifies it on `HeadObject`, so an unencrypted object never becomes available, even if the
  bucket has no default encryption. MinIO needs a KMS key for SSE-S3 (`MINIO_KMS_SECRET_KEY`, set
  in Compose and CI). Customer-managed keys per organisation are SEC-010.
- **Downloads through short-lived signed URLs (ART-005, SEC-008).**
  `GET /xenon/api/v1/artifacts/:id/download` authenticates the caller, checks organisation and
  permission, and answers `{url, expiresAt}` with a presigned GET valid for
  `XENON_ARTIFACT_DOWNLOAD_TTL_S` (60 s by default, at most 15 min) and `Cache-Control: no-store`.
  The URL carries only the SigV4 signature and the storage access key _id_ (never its secret, and
  never a Xenon API key or cookie); it names one object and forces `Content-Disposition:
attachment`. Upload URLs live `XENON_ARTIFACT_UPLOAD_TTL_S` (15 min by default, at most 1 h).
  Signed URLs are bearer secrets for their lifetime: the Hub never logs them, and tests assert
  they expire and do not open another object.
- **One exception: a network capture is also served through the Hub (2026-11-27).**
  `GET /xenon/api/v1/artifacts/:id/har` streams a `network_capture` artifact (ADR-0034), at most
  50 MiB, as JSON with `Cache-Control: no-store`, so the dashboard can show the requests. A page
  cannot read the signed URL itself: the store sends no CORS headers, and adding them to every
  deployment's bucket was the alternative we did not take. The route applies the download
  route's rules (organisation, `devices:control`, team visibility) and answers 404, as for an
  unknown id, for any other kind; 413 above the limit, where `/download` still works. Every other
  kind stays signed-URL only: videos and apps are too large to pass through the Hub.
- **Two endpoints.** SigV4 signs the host, so the Hub may use an internal endpoint for its own
  calls (`XENON_S3_ENDPOINT`, e.g. `http://minio:9000` in Compose) and sign URLs for the address
  Nodes and browsers reach (`XENON_S3_PUBLIC_ENDPOINT`, e.g. `http://localhost:9000`). Path-style
  addressing whenever an endpoint is set.
- **MinIO image.** The upstream `minio/minio` image is no longer published on Docker Hub; Compose
  and CI use `cgr.dev/chainguard/minio` (MinIO built by Chainguard), which behaves the same for the
  S3 calls used here (verified: signed headers, checksum and SSE-S3 enforced).
- **Storage is optional.** Without `XENON_S3_BUCKET` the artifact routes still answer from the
  database, downloads answer 503 `artifact_storage_unavailable`, and Nodes get `hub.artifact` with
  error `storage_unavailable`. The Hub does not create the bucket in production; it checks it on
  start and logs a warning if it is missing (`XENON_S3_CREATE_BUCKET=true` creates it, for
  development).

## Consequences

- One upload path for every producer: a Hub command that makes a file (screenshot, recording,
  log collection) has the Node upload it through these messages and return the `artifact_id` in its
  `command.result`.
- **The Rust Node's uploader** (`crates/xenon-node/src/artifacts.rs`, amended 2026-11-22): `put`
  streams the file with an explicit `Content-Length` (never chunked) and exactly the signed
  headers, follows no redirects, and strips the URL from every error; `Uploads` runs the exchange
  over the control connection, at most 8 at once (below the Hub's 16), failing waiters on
  disconnect and retrying the same `request_id` on the next connection. The caller chooses the
  `request_id` (e.g. from its command id); it is never derived from the content alone. TLS is
  rustls (on `ring`, no OpenSSL) with the **OS trust store**, so an on-premises MinIO behind a
  private CA works once the host trusts that CA. Proven end to end by running the real Node
  (example `upload_artifact`) against the Hub and MinIO in `artifacts.pg.spec.ts`.
- Not built in this change: any producer of artifacts (nothing on the Node calls `Uploads` yet;
  the first is XEN-053/XEN-113), user uploads through REST
  (XEN-111), retention, expiry and cleanup of `PENDING` rows that were never completed (XEN-067,
  ART-006/007), deletion, search, sharing links (ART-009/010), quotas (ART-012).
- Amended 2026-11-22 (XEN-111): people and service accounts now upload too, for the app library
  (`POST /xenon/api/v1/apps/uploads`): the same presigned PUT and `HeadObject` verification, kind
  `app`, created by the principal. The Hub then reads the app's identity with ranged GETs (the zip
  index and one entry), so the file still never passes through the Hub. Deleting a library app
  deletes its artifact row and object: the first deletion path.
- The bucket is shared by all organisations; isolation is enforced by the Hub, which alone holds
  the storage credentials. Per-organisation buckets or customer-managed storage are ART-013.
- Presigned URLs cannot be revoked before they expire; the short download lifetime bounds that.
- `artifacts:read` is a new permission held by every role. API keys narrowed to an explicit scope
  list before it existed do not hold it (add it to read artifacts), and a narrowed key that lacks
  it can no longer grant the viewer role, whose permissions now include it.
- Verified against MinIO only; AWS S3 and SSE-KMS follow the same API but have not been run.

## Producers

- Session recordings (XEN-053, ADR-0018): the recorder uploads each finished MP4.
- Session screenshots (XEN-113): `device.screenshot` captures a PNG and uploads it with
  `request_id` `screenshot:<command_id>`, then answers the `artifact_id` in its `command.result`,
  as decided above. The Hub reads the row back in the caller's organisation and for that session
  before it answers. Android uses `screencap`. An iPhone is captured by the input runner that its
  open stream started (ADR-0007), through the runner's WebDriver session: a full-resolution PNG in
  about 0.2 s. Without an open stream the Node answers `device_unreachable`; `idevicescreenshot`
  needs a mounted developer disk image, and a still mode in the capture helper would need its own
  camera-permission prompt.
