//! Artifact uploads (docs/adr/0012-artifact-storage.md): ask the Hub for an upload target over the
//! control channel, PUT the file straight to object storage, then report completion.
//!
//! Two layers: [`put`] is plain HTTP against a presigned target; [`Uploads`] runs the
//! request → PUT → complete exchange through the connection loop in `hub.rs`. The upload URL is a
//! bearer secret until it expires, so it never appears in a log line or an error message.

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_LENGTH};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch, Semaphore};
use tokio::time::timeout;
use tracing::{info, warn, Instrument};
use xenon_proto::{
    ArtifactKind, ArtifactState, ArtifactUploadComplete, ArtifactUploadRequest,
    ArtifactUploadTarget, Body, CommandStatus, HubArtifact,
};

/// Below the Hub's 16 requests in flight per connection, so uploads never meet `busy`.
const MAX_CONCURRENT_UPLOADS: usize = 8;
/// How long the Hub may take to answer one request or completion.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);
/// How long an upload waits for the Hub connection to come back before giving up.
const RECONNECT_WAIT: Duration = Duration::from_secs(60);
/// Attempts of the whole exchange when the connection drops in the middle.
const ATTEMPTS: u32 = 3;
/// Bytes of an error response kept for the message; the rest is discarded.
const ERROR_BODY_LIMIT: usize = 512;

/// One file to store, described the way the Hub needs it.
#[derive(Debug, Clone)]
pub struct UploadSpec {
    /// Chosen by the caller and stable across retries (e.g. derived from the command id), so a
    /// repeated request returns the same artifact. Never derive it from the content alone: the same
    /// bytes from two sessions are two artifacts.
    pub request_id: String,
    pub device_udid: String,
    pub session_id: Option<String>,
    pub kind: ArtifactKind,
    pub content_type: String,
    /// Display name; the Hub keeps the last path segment only.
    pub name: Option<String>,
    pub path: PathBuf,
    /// A video's first frame, this Node's clock, epoch ms (docs/adr/0037).
    pub media_started_at: Option<u64>,
}

#[derive(Debug)]
pub enum UploadError {
    /// No Hub connection, or it dropped before the Hub answered.
    Disconnected,
    /// The Hub did not answer in time.
    Timeout,
    /// The Hub refused, with its error code (`unknown_device`, `too_large`, ...).
    Refused { code: String, message: String },
    /// The object store refused the PUT. The body excerpt is the store's, never the URL.
    Store { status: u16, body: String },
    /// Network or file error, with the URL removed.
    Io(String),
}

impl fmt::Display for UploadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            UploadError::Disconnected => write!(f, "not connected to the Hub"),
            UploadError::Timeout => write!(f, "the Hub did not answer in time"),
            UploadError::Refused { code, message } => write!(f, "{code}: {message}"),
            UploadError::Store { status, body } => {
                write!(f, "object store answered {status}: {body}")
            }
            UploadError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for UploadError {}

impl UploadError {
    /// A short name for the failure, with none of its details (for a span's status).
    pub fn code(&self) -> String {
        match self {
            UploadError::Disconnected => "disconnected".into(),
            UploadError::Timeout => "timeout".into(),
            UploadError::Refused { code, .. } if code.len() <= 64 => code.clone(),
            UploadError::Refused { .. } => "refused".into(),
            UploadError::Store { status, .. } => format!("store_{status}"),
            UploadError::Io(_) => "io".into(),
        }
    }
}

/// An HTTP client for object storage: rustls with the OS trust store, no redirects (a redirect
/// would leave the signed request), bounded connect time.
pub fn client() -> Result<reqwest::Client, UploadError> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| UploadError::Io(e.without_url().to_string()))
}

/// Hex SHA-256 and size of a file, read in blocks. Blocking: call from `spawn_blocking`.
pub fn hash_file(path: &Path) -> std::io::Result<(String, u64)> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 16];
    let mut size = 0u64;
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
        size += n as u64;
    }
    let digest = hasher.finalize();
    Ok((digest.iter().map(|b| format!("{b:02x}")).collect(), size))
}

/// PUT `path` (exactly `size` bytes) to a presigned target, streaming it from disk. Sends the
/// target's headers as given plus an explicit Content-Length, which is part of the signature.
pub async fn put(
    client: &reqwest::Client,
    target: &ArtifactUploadTarget,
    path: &Path,
    size: u64,
) -> Result<(), UploadError> {
    if target.method != "PUT" {
        return Err(UploadError::Io(format!(
            "unsupported upload method {:?}",
            target.method
        )));
    }
    let mut headers = HeaderMap::new();
    for (name, value) in &target.headers {
        let name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| UploadError::Io(format!("invalid upload header name {name:?}")))?;
        let value = HeaderValue::from_str(value)
            .map_err(|_| UploadError::Io(format!("invalid value for upload header {name}")))?;
        headers.insert(name, value);
    }
    // A streamed body would go out chunked; the store accepts only the signed length.
    headers.insert(CONTENT_LENGTH, HeaderValue::from(size));
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|e| UploadError::Io(format!("cannot open {}: {e}", path.display())))?;
    let body = reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::new(file));
    // Room for a slow uplink: two minutes plus 256 KiB/s.
    let limit = Duration::from_secs(120 + size / (256 * 1024));
    let response = client
        .put(&target.url)
        .headers(headers)
        .body(body)
        .timeout(limit)
        .send()
        .await
        .map_err(|e| UploadError::Io(e.without_url().to_string()))?;
    let status = response.status();
    if status.is_success() {
        return Ok(());
    }
    let mut excerpt = Vec::new();
    let mut response = response;
    while let Ok(Some(chunk)) = response.chunk().await {
        excerpt.extend_from_slice(&chunk);
        if excerpt.len() >= ERROR_BODY_LIMIT {
            excerpt.truncate(ERROR_BODY_LIMIT);
            break;
        }
    }
    Err(UploadError::Store {
        status: status.as_u16(),
        body: String::from_utf8_lossy(&excerpt).into_owned(),
    })
}

/// Uploads through the Hub connection. The connection loop calls [`Uploads::attach`] when a
/// connection is up, [`Uploads::deliver`] for every `hub.artifact`, and [`Uploads::detach`] when
/// it ends; producers call [`Uploads::upload`].
pub struct Uploads {
    outgoing: Mutex<Option<mpsc::Sender<Body>>>,
    connected: watch::Sender<bool>,
    waiting: Mutex<HashMap<String, oneshot::Sender<HubArtifact>>>,
    slots: Semaphore,
    client: reqwest::Client,
}

impl Uploads {
    pub fn new() -> Result<Self, UploadError> {
        Ok(Uploads {
            outgoing: Mutex::new(None),
            connected: watch::channel(false).0,
            waiting: Mutex::new(HashMap::new()),
            slots: Semaphore::new(MAX_CONCURRENT_UPLOADS),
            client: client()?,
        })
    }

    /// A connection is up; messages for the Hub go to `outgoing`.
    pub fn attach(&self, outgoing: mpsc::Sender<Body>) {
        *self.outgoing.lock().unwrap() = Some(outgoing);
        self.connected.send_replace(true);
    }

    /// The connection ended: every waiting exchange fails with `Disconnected` (dropping its
    /// sender) and is retried once a connection is back.
    pub fn detach(&self) {
        *self.outgoing.lock().unwrap() = None;
        self.connected.send_replace(false);
        self.waiting.lock().unwrap().clear();
    }

    /// Hand a `hub.artifact` to the exchange waiting for it; an unexpected one is dropped.
    pub fn deliver(&self, answer: HubArtifact) {
        let waiter = self.waiting.lock().unwrap().remove(&answer.request_id);
        match waiter {
            Some(waiter) => {
                let _ = waiter.send(answer);
            }
            None => warn!(
                request_id = answer.request_id,
                "hub.artifact for no pending upload"
            ),
        }
    }

    /// Send a message that needs no answer (`session.metrics`); false when not connected or the
    /// outgoing queue is full, so the caller keeps it for later.
    pub fn send(&self, body: Body) -> bool {
        match self.outgoing.lock().unwrap().as_ref() {
            Some(tx) => tx.try_send(body).is_ok(),
            None => false,
        }
    }

    /// True while a Hub connection is up.
    pub fn is_connected(&self) -> bool {
        *self.connected.borrow()
    }

    /// Wait until a Hub connection is up, at most `limit`.
    pub async fn wait_connected(&self, limit: Duration) -> bool {
        let mut rx = self.connected.subscribe();
        let up = timeout(limit, rx.wait_for(|up| *up)).await.is_ok();
        up
    }

    /// Store one file; returns its artifact id once the Hub has verified the object. Traced as a
    /// child of the current span (docs/adr/0040): its kind, size and session, never its URL.
    pub async fn upload(&self, spec: &UploadSpec) -> Result<String, UploadError> {
        let kind = serde_json::to_value(spec.kind)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        let span = crate::telemetry::artifact_upload(&kind, spec.session_id.as_deref());
        let result = self.upload_traced(spec).instrument(span.clone()).await;
        if let Err(e) = &result {
            crate::telemetry::set_error(&span, e.code());
        }
        result
    }

    async fn upload_traced(&self, spec: &UploadSpec) -> Result<String, UploadError> {
        let _slot = self
            .slots
            .acquire()
            .await
            .map_err(|_| UploadError::Io("uploads are shut down".into()))?;
        let path = spec.path.clone();
        let (sha256, size) = tokio::task::spawn_blocking(move || hash_file(&path))
            .await
            .map_err(|e| UploadError::Io(e.to_string()))?
            .map_err(|e| UploadError::Io(format!("cannot read {}: {e}", spec.path.display())))?;
        if size == 0 {
            return Err(UploadError::Io("an artifact cannot be empty".into()));
        }
        crate::telemetry::set_attribute(
            &tracing::Span::current(),
            crate::telemetry::attr::ARTIFACT_BYTES,
            size as i64,
        );
        let mut attempt = 0;
        loop {
            attempt += 1;
            match self.attempt(spec, &sha256, size).await {
                Err(UploadError::Disconnected) if attempt < ATTEMPTS => {
                    warn!(
                        request_id = spec.request_id,
                        attempt, "Hub connection lost during an upload; retrying"
                    );
                    if !self.wait_connected(RECONNECT_WAIT).await {
                        return Err(UploadError::Disconnected);
                    }
                }
                other => return other,
            }
        }
    }

    async fn attempt(
        &self,
        spec: &UploadSpec,
        sha256: &str,
        size: u64,
    ) -> Result<String, UploadError> {
        let request = ArtifactUploadRequest {
            request_id: spec.request_id.clone(),
            device_udid: spec.device_udid.clone(),
            session_id: spec.session_id.clone(),
            kind: spec.kind,
            content_type: spec.content_type.clone(),
            size_bytes: size,
            sha256: sha256.to_string(),
            name: spec.name.clone(),
            // Only a time the Hub can correct: stamped at every attempt, never at finalise.
            media_started_at: spec.media_started_at,
            sent_at: spec.media_started_at.map(|_| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0)
            }),
        };
        let granted = accepted(
            self.exchange(&spec.request_id, Body::ArtifactUploadRequest(request))
                .await?,
        )?;
        let artifact_id = granted
            .artifact_id
            .clone()
            .ok_or_else(|| UploadError::Io("hub.artifact without artifact_id".into()))?;
        if granted.state == Some(ArtifactState::Available) {
            return Ok(artifact_id); // a retry of an upload that already finished
        }
        let target = granted
            .upload
            .as_ref()
            .ok_or_else(|| UploadError::Io("hub.artifact without an upload target".into()))?;
        put(&self.client, target, &spec.path, size).await?;
        let done = accepted(
            self.exchange(
                &spec.request_id,
                Body::ArtifactUploadComplete(ArtifactUploadComplete {
                    request_id: spec.request_id.clone(),
                    artifact_id: artifact_id.clone(),
                }),
            )
            .await?,
        )?;
        if done.state != Some(ArtifactState::Available) {
            return Err(UploadError::Io(format!(
                "upload not confirmed (state {:?})",
                done.state
            )));
        }
        info!(
            artifact_id,
            kind = ?spec.kind,
            size,
            device = spec.device_udid,
            "artifact stored"
        );
        Ok(artifact_id)
    }

    /// Send one message and wait for the `hub.artifact` with the same request id.
    async fn exchange(&self, request_id: &str, body: Body) -> Result<HubArtifact, UploadError> {
        let outgoing = self
            .outgoing
            .lock()
            .unwrap()
            .clone()
            .ok_or(UploadError::Disconnected)?;
        let (tx, rx) = oneshot::channel();
        {
            let mut waiting = self.waiting.lock().unwrap();
            if waiting.contains_key(request_id) {
                return Err(UploadError::Io(format!(
                    "an upload with request_id {request_id} is already running"
                )));
            }
            waiting.insert(request_id.to_string(), tx);
        }
        if outgoing.send(body).await.is_err() {
            self.waiting.lock().unwrap().remove(request_id);
            return Err(UploadError::Disconnected);
        }
        match timeout(ANSWER_TIMEOUT, rx).await {
            Ok(Ok(answer)) => Ok(answer),
            Ok(Err(_)) => Err(UploadError::Disconnected),
            Err(_) => {
                self.waiting.lock().unwrap().remove(request_id);
                Err(UploadError::Timeout)
            }
        }
    }
}

fn accepted(answer: HubArtifact) -> Result<HubArtifact, UploadError> {
    match answer.status {
        CommandStatus::Ok => Ok(answer),
        CommandStatus::Error => {
            let (code, message) = answer
                .error
                .map(|e| (e.code, e.message))
                .unwrap_or_else(|| ("unknown".into(), "refused without a reason".into()));
            Err(UploadError::Refused { code, message })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::io::Write;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// What the fake store saw: the request head (lowercased header names) and the body.
    struct Seen {
        head: String,
        body: Vec<u8>,
    }

    /// A one-request HTTP server answering `status`; returns its URL and what it received.
    async fn store(status: u16, answer: &'static str) -> (String, oneshot::Receiver<Seen>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://{}/bucket/orgs/o/artifacts/a?X-Amz-Signature=deadbeef",
            listener.local_addr().unwrap()
        );
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let mut buf = [0u8; 4096];
            let (head, length) = loop {
                let n = socket.read(&mut buf).await.unwrap();
                raw.extend_from_slice(&buf[..n]);
                if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&raw[..end]).to_lowercase();
                    let length = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length: "))
                        .map(|v| v.trim().parse::<usize>().unwrap())
                        .unwrap_or(0);
                    raw.drain(..end + 4);
                    break (head, length);
                }
            };
            while raw.len() < length {
                let n = socket.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
            }
            let reply = format!(
                "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                answer.len()
            );
            socket.write_all(reply.as_bytes()).await.unwrap();
            let _ = tx.send(Seen { head, body: raw });
        });
        (url, rx)
    }

    fn target(url: String) -> ArtifactUploadTarget {
        let mut headers = BTreeMap::new();
        headers.insert("content-type".into(), "image/png".into());
        headers.insert("x-amz-server-side-encryption".into(), "AES256".into());
        headers.insert(
            "x-amz-checksum-sha256".into(),
            "n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=".into(),
        );
        ArtifactUploadTarget {
            url,
            method: "PUT".into(),
            headers,
            expires_at: "2026-11-22T10:00:00Z".into(),
        }
    }

    fn file(bytes: &[u8]) -> tempfile::NamedTempFile {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        f.write_all(bytes).unwrap();
        f
    }

    #[test]
    fn hashes_a_file_in_blocks() {
        let f = file(b"test");
        let (sha, size) = hash_file(f.path()).unwrap();
        assert_eq!(
            sha,
            "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
        );
        assert_eq!(size, 4);
    }

    #[tokio::test]
    async fn puts_with_the_signed_headers_and_an_explicit_length_not_chunked() {
        let (url, seen) = store(200, "").await;
        let f = file(b"hello artifact");
        put(&client().unwrap(), &target(url), f.path(), 14)
            .await
            .unwrap();
        let seen = seen.await.unwrap();
        assert!(seen
            .head
            .starts_with("put /bucket/orgs/o/artifacts/a?x-amz-signature=deadbeef "));
        assert!(
            seen.head.contains("\r\ncontent-length: 14"),
            "{}",
            seen.head
        );
        assert!(!seen.head.contains("transfer-encoding"), "{}", seen.head);
        assert!(seen.head.contains("\r\ncontent-type: image/png"));
        assert!(seen
            .head
            .contains("\r\nx-amz-server-side-encryption: aes256"));
        assert!(seen.head.contains("\r\nx-amz-checksum-sha256: "));
        assert_eq!(seen.body, b"hello artifact");
    }

    #[tokio::test]
    async fn a_refused_put_reports_the_store_answer_and_never_the_signed_url() {
        let (url, _seen) = store(403, "<Error><Code>SignatureDoesNotMatch</Code></Error>").await;
        let f = file(b"x");
        let err = put(&client().unwrap(), &target(url), f.path(), 1)
            .await
            .unwrap_err();
        let text = err.to_string();
        assert!(
            text.contains("403") && text.contains("SignatureDoesNotMatch"),
            "{text}"
        );
        assert!(
            !text.contains("X-Amz-Signature") && !text.contains("deadbeef"),
            "{text}"
        );
    }

    #[tokio::test]
    async fn a_network_error_does_not_leak_the_signed_url() {
        // Nothing listens on this port.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let url = format!("http://127.0.0.1:{port}/b/k?X-Amz-Signature=deadbeef");
        let f = file(b"x");
        let err = put(&client().unwrap(), &target(url), f.path(), 1)
            .await
            .unwrap_err();
        let text = err.to_string();
        assert!(
            !text.contains("deadbeef") && !text.contains("X-Amz"),
            "{text}"
        );
    }

    #[tokio::test]
    async fn refuses_a_method_other_than_put() {
        let mut t = target("http://127.0.0.1:9/k".into());
        t.method = "POST".into();
        let f = file(b"x");
        assert!(put(&client().unwrap(), &t, f.path(), 1).await.is_err());
    }

    fn spec(path: &Path) -> UploadSpec {
        UploadSpec {
            request_id: "req-1".into(),
            device_udid: "pixel".into(),
            session_id: Some("s1".into()),
            kind: ArtifactKind::Screenshot,
            content_type: "image/png".into(),
            name: Some("shot.png".into()),
            path: path.to_path_buf(),
            media_started_at: None,
        }
    }

    #[tokio::test]
    async fn runs_request_put_complete_through_the_connection() {
        let uploads = std::sync::Arc::new(Uploads::new().unwrap());
        let (tx, mut rx) = mpsc::channel(8);
        uploads.attach(tx);
        let (url, seen) = store(200, "").await;
        let f = file(b"test");
        let running = {
            let uploads = uploads.clone();
            let spec = spec(f.path());
            tokio::spawn(async move { uploads.upload(&spec).await })
        };
        // The Hub's side: a grant, then the confirmation.
        match rx.recv().await.unwrap() {
            Body::ArtifactUploadRequest(r) => {
                assert_eq!(r.size_bytes, 4);
                assert_eq!(
                    r.sha256,
                    "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
                );
                assert_eq!(r.session_id.as_deref(), Some("s1"));
                uploads.deliver(HubArtifact {
                    request_id: r.request_id,
                    status: CommandStatus::Ok,
                    artifact_id: Some("art-1".into()),
                    state: Some(ArtifactState::Pending),
                    upload: Some(target(url)),
                    error: None,
                });
            }
            other => panic!("expected an upload request, got {other:?}"),
        }
        match rx.recv().await.unwrap() {
            Body::ArtifactUploadComplete(c) => {
                assert_eq!(c.artifact_id, "art-1");
                uploads.deliver(HubArtifact {
                    request_id: c.request_id,
                    status: CommandStatus::Ok,
                    artifact_id: Some("art-1".into()),
                    state: Some(ArtifactState::Available),
                    upload: None,
                    error: None,
                });
            }
            other => panic!("expected a completion, got {other:?}"),
        }
        assert_eq!(running.await.unwrap().unwrap(), "art-1");
        assert_eq!(seen.await.unwrap().body, b"test");
    }

    #[tokio::test]
    async fn reports_the_hubs_refusal_code() {
        let uploads = std::sync::Arc::new(Uploads::new().unwrap());
        let (tx, mut rx) = mpsc::channel(8);
        uploads.attach(tx);
        let f = file(b"x");
        let running = {
            let uploads = uploads.clone();
            let spec = spec(f.path());
            tokio::spawn(async move { uploads.upload(&spec).await })
        };
        if let Body::ArtifactUploadRequest(r) = rx.recv().await.unwrap() {
            uploads.deliver(HubArtifact {
                request_id: r.request_id,
                status: CommandStatus::Error,
                artifact_id: None,
                state: None,
                upload: None,
                error: Some(xenon_proto::CommandError {
                    code: "unknown_session".into(),
                    message: "no".into(),
                }),
            });
        }
        match running.await.unwrap() {
            Err(UploadError::Refused { code, .. }) => assert_eq!(code, "unknown_session"),
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn fails_at_once_without_a_connection_and_retries_after_a_drop() {
        let uploads = std::sync::Arc::new(Uploads::new().unwrap());
        let f = file(b"x");
        // Never connected: the retry waits for a connection, which does not come in this test,
        // so check the first attempt's answer directly.
        assert!(matches!(
            uploads.attempt(&spec(f.path()), "00", 1).await,
            Err(UploadError::Disconnected)
        ));
        // Connected, then dropped while waiting: the request is sent again on the new connection
        // with the same request_id.
        let (tx, mut rx) = mpsc::channel(8);
        uploads.attach(tx);
        let running = {
            let uploads = uploads.clone();
            let spec = spec(f.path());
            tokio::spawn(async move { uploads.upload(&spec).await })
        };
        let first = match rx.recv().await.unwrap() {
            Body::ArtifactUploadRequest(r) => r.request_id,
            other => panic!("{other:?}"),
        };
        uploads.detach();
        let (tx, mut rx) = mpsc::channel(8);
        uploads.attach(tx);
        match rx.recv().await.unwrap() {
            Body::ArtifactUploadRequest(r) => {
                assert_eq!(r.request_id, first);
                uploads.deliver(HubArtifact {
                    request_id: r.request_id,
                    status: CommandStatus::Ok,
                    artifact_id: Some("art-9".into()),
                    state: Some(ArtifactState::Available),
                    upload: None,
                    error: None,
                });
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(running.await.unwrap().unwrap(), "art-9");
    }
}
