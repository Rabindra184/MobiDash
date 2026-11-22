//! TLS to the Hub (docs/adr/0016-node-mtls-and-enrollment.md). Over `wss://` the Node presents
//! its own client certificate on every channel it opens: control, media and tunnel. The
//! certificate is self-signed and made once per Node, its key never leaves this host; the Hub pins
//! it at enrollment and accepts only that certificate from this Node afterwards. To trust a Hub
//! whose server certificate comes from a private CA, point `XENON_HUB_CA_FILE` at that CA (PEM).

use anyhow::{anyhow, Context, Result};
use chrono::{Datelike, Duration as ChronoDuration, Utc};
use rustls::{ClientConfig, RootCertStore};
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::Response;
use tokio_tungstenite::{
    connect_async_tls_with_config, Connector, MaybeTlsStream, WebSocketStream,
};

/// How long a generated certificate is valid. Rotation is re-enrollment (ADR-0016), so this is
/// long; the pin, not the expiry, is what the Hub revokes.
const CERTIFICATE_YEARS: i32 = 5;

/// The Node's key pair and self-signed certificate.
#[derive(Clone)]
pub struct NodeIdentity {
    pub cert: CertificateDer<'static>,
    key: Arc<PrivateKeyDer<'static>>,
}

impl std::fmt::Debug for NodeIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never the key.
        f.debug_struct("NodeIdentity")
            .field("sha256", &self.sha256())
            .finish()
    }
}

impl NodeIdentity {
    /// SHA-256 of the DER certificate, lowercase hex: what the Hub pins.
    pub fn sha256(&self) -> String {
        hex(&Sha256::digest(self.cert.as_ref()))
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Where the identity of the Node whose state lives at `state_path` is kept.
pub fn identity_paths(state_path: &Path) -> (PathBuf, PathBuf) {
    (
        state_path.with_extension("cert.pem"),
        state_path.with_extension("key.pem"),
    )
}

/// Reads the identity, or makes one and stores it (key mode 0600) when there is none yet.
pub fn load_or_create_identity(
    cert_path: &Path,
    key_path: &Path,
    name: &str,
) -> Result<NodeIdentity> {
    if cert_path.exists() || key_path.exists() {
        let cert = CertificateDer::from_pem_file(cert_path)
            .with_context(|| format!("reading the Node certificate {}", cert_path.display()))?;
        let key = PrivateKeyDer::from_pem_file(key_path)
            .with_context(|| format!("reading the Node key {}", key_path.display()))?;
        return Ok(NodeIdentity {
            cert,
            key: Arc::new(key),
        });
    }
    let (cert_pem, key_pem) = generate(name)?;
    if let Some(dir) = key_path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    write_private(key_path, key_pem.as_bytes())?;
    write_atomic(cert_path, cert_pem.as_bytes(), false)?;
    load_or_create_identity(cert_path, key_path, name)
}

/// A self-signed ECDSA P-256 certificate naming the Node; returns (certificate, key) as PEM.
fn generate(name: &str) -> Result<(String, String)> {
    let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
    let mut params = rcgen::CertificateParams::new(Vec::<String>::new())?;
    let mut dn = rcgen::DistinguishedName::new();
    dn.push(rcgen::DnType::CommonName, format!("xenon-node {name}"));
    params.distinguished_name = dn;
    // A day of slack for a Hub whose clock is behind.
    let from = Utc::now() - ChronoDuration::days(1);
    let to = Utc::now();
    params.not_before = rcgen::date_time_ymd(from.year(), from.month() as u8, from.day() as u8);
    params.not_after = rcgen::date_time_ymd(
        to.year() + CERTIFICATE_YEARS,
        to.month() as u8,
        to.day().min(28) as u8,
    );
    let cert = params.self_signed(&key)?;
    Ok((cert.pem(), key.serialize_pem()))
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    write_atomic(path, bytes, true)
}

/// Write via a temporary file and rename; `private` files are created mode 0600, never wider.
fn write_atomic(path: &Path, bytes: &[u8], private: bool) -> Result<()> {
    let tmp = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if private { 0o600 } else { 0o644 });
    }
    #[cfg(not(unix))]
    let _ = private;
    let mut file = options
        .open(&tmp)
        .with_context(|| format!("writing {}", tmp.display()))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    std::fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))
}

/// How the Node opens WebSockets to the Hub: plain for `ws://`, TLS with the Node's client
/// certificate for `wss://`. Shared by the control, media and tunnel channels.
#[derive(Clone, Debug, Default)]
pub struct HubTls {
    config: Option<Arc<ClientConfig>>,
    identity: Option<NodeIdentity>,
}

pub type HubSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

impl HubTls {
    /// No TLS: `ws://` only.
    pub fn plain() -> Self {
        HubTls::default()
    }

    /// TLS trusting the system's roots plus `extra_ca` (PEM, one or more certificates), and
    /// presenting `identity` to the Hub.
    pub fn new(identity: NodeIdentity, extra_ca: Option<&Path>) -> Result<Self> {
        let mut roots = RootCertStore::empty();
        let native = rustls_native_certs::load_native_certs();
        roots.add_parsable_certificates(native.certs);
        if let Some(path) = extra_ca {
            let mut added = 0;
            for cert in CertificateDer::pem_file_iter(path)
                .with_context(|| format!("reading XENON_HUB_CA_FILE {}", path.display()))?
            {
                roots
                    .add(cert.with_context(|| format!("parsing {}", path.display()))?)
                    .with_context(|| format!("adding the CA in {}", path.display()))?;
                added += 1;
            }
            if added == 0 {
                return Err(anyhow!("{} holds no certificate", path.display()));
            }
        }
        if roots.is_empty() {
            return Err(anyhow!(
                "no trusted root certificates; set XENON_HUB_CA_FILE to the Hub's CA"
            ));
        }
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_client_auth_cert(vec![identity.cert.clone()], identity.key.clone_key())
            .context("using the Node certificate")?;
        Ok(HubTls {
            config: Some(Arc::new(config)),
            identity: Some(identity),
        })
    }

    /// The certificate this Node presents, if it uses TLS.
    pub fn identity(&self) -> Option<&NodeIdentity> {
        self.identity.as_ref()
    }

    pub async fn connect<R>(&self, request: R) -> Result<(HubSocket, Response)>
    where
        R: IntoClientRequest + Unpin,
    {
        let request = request.into_client_request()?;
        let secure = request.uri().scheme_str() == Some("wss");
        let connector = match (&self.config, secure) {
            (Some(config), true) => Some(Connector::Rustls(config.clone())),
            (None, true) => {
                return Err(anyhow!(
                    "a wss:// Hub needs TLS set up (XENON_HUB_URL was not https:// at start)"
                ))
            }
            (_, false) => Some(Connector::Plain),
        };
        Ok(connect_async_tls_with_config(request, None, false, connector).await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_an_identity_once_and_keeps_the_key_private() {
        let dir = tempfile::tempdir().unwrap();
        let (cert, key) = identity_paths(&dir.path().join("node-mac.json"));
        assert!(cert.ends_with("node-mac.cert.pem"));
        let first = load_or_create_identity(&cert, &key, "mac").unwrap();
        let again = load_or_create_identity(&cert, &key, "mac").unwrap();
        assert_eq!(
            first.sha256(),
            again.sha256(),
            "the stored identity is reused"
        );
        assert_eq!(first.sha256().len(), 64);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&key).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert!(!format!("{first:?}").contains("PRIVATE"));
    }

    #[test]
    fn builds_a_client_config_with_an_extra_ca() {
        let dir = tempfile::tempdir().unwrap();
        let (cert, key) = identity_paths(&dir.path().join("node-a.json"));
        let identity = load_or_create_identity(&cert, &key, "a").unwrap();
        // Any certificate will do as a CA here; the Node's own is at hand.
        let tls = HubTls::new(identity, Some(&cert)).unwrap();
        assert!(tls.identity().is_some());
        let empty = dir.path().join("empty.pem");
        std::fs::write(&empty, "").unwrap();
        let (cert2, key2) = identity_paths(&dir.path().join("node-b.json"));
        let other = load_or_create_identity(&cert2, &key2, "b").unwrap();
        assert!(HubTls::new(other, Some(&empty)).is_err());
    }

    #[tokio::test]
    async fn refuses_wss_without_tls_set_up() {
        let err = HubTls::plain()
            .connect("wss://127.0.0.1:1/ws/nodes")
            .await
            .unwrap_err();
        assert!(err.to_string().contains("TLS"));
    }
}
