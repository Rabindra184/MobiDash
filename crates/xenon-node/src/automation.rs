//! Appium sessions for the Hub's WebDriver endpoint. On automation.start the Node starts an Appium
//! server for the leased device on a free local port, then opens an outbound tunnel to the Hub and
//! answers each forwarded WebDriver request from that Appium server. Appium runs as a
//! [`ProcessTree`], so the helpers it starts end with it (XEN-056).

use crate::http;
use crate::process_tree::ProcessTree;
use crate::tls::HubSocket;
use anyhow::{anyhow, bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::process::Command as Process;
use tokio::sync::mpsc;
use tokio::task::AbortHandle;
use tokio::time::sleep;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tracing::{info, warn};
use xenon_proto::{Command, CommandResult, TunnelRequest, TunnelResponse};

/// A WebDriver command can take minutes (session creation installs helper apps).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
/// How long Appium gets after SIGTERM to delete its sessions (removing its port forwards and
/// stopping its on-device servers) before what is left of its process group is killed.
const STOP_GRACE: Duration = Duration::from_secs(10);

/// One Appium session: the tunnel task and the Appium process tree it serves.
struct Running {
    device: String,
    task: AbortHandle,
    appium: ProcessTree,
}

impl Running {
    async fn stop(self) {
        self.task.abort();
        self.appium.stop().await;
    }
}

pub struct Automation {
    appium: String,
    appium_args: Vec<String>,
    /// e.g. ws://hub:4723/ws/nodes/tunnel/
    tunnel_base: String,
    tls: crate::tls::HubTls,
    identity: Mutex<Option<(String, String)>>,
    /// Running sessions by tunnel id.
    running: Mutex<HashMap<String, Running>>,
}

/// The tunnel channel prefix on the same Hub as the Node endpoint.
pub fn tunnel_base(hub_url: &str) -> String {
    crate::stream::media_base(hub_url).replace(
        xenon_proto::NODE_MEDIA_WS_PREFIX,
        xenon_proto::NODE_TUNNEL_WS_PREFIX,
    )
}

/// Only WebDriver paths are forwarded to Appium; nothing else on it is reachable through the Hub.
pub fn allowed_path(path: &str) -> bool {
    (path == "/session" || path.starts_with("/session/") || path == "/status")
        && !path.contains("..")
}

impl Automation {
    pub fn new(
        appium: String,
        appium_args: Vec<String>,
        hub_url: &str,
        tls: crate::tls::HubTls,
    ) -> Self {
        Automation {
            appium,
            appium_args,
            tunnel_base: tunnel_base(hub_url),
            tls,
            identity: Mutex::new(None),
            running: Mutex::new(HashMap::new()),
        }
    }

    pub fn set_identity(&self, node_id: &str, credential: &str) {
        *self.identity.lock().unwrap() = Some((node_id.to_string(), credential.to_string()));
    }

    /// Stop every Appium session and wait until their process trees have gone.
    pub async fn close_all(&self) {
        let all: Vec<Running> = self
            .running
            .lock()
            .unwrap()
            .drain()
            .map(|(_, r)| r)
            .collect();
        futures_util::future::join_all(all.into_iter().map(Running::stop)).await;
    }

    /// Stop every Appium session on one device and wait until Appium and every helper it started
    /// (chromedriver, the adb clients of the UiAutomator2 server, xcodebuild) have exited, so a
    /// cleanup that follows never races them. Returns how many were running.
    pub async fn stop_device(&self, udid: &str) -> usize {
        let stopping: Vec<Running> = {
            let mut running = self.running.lock().unwrap();
            let tunnels: Vec<String> = running
                .iter()
                .filter(|(_, r)| r.device == udid)
                .map(|(tunnel, _)| tunnel.clone())
                .collect();
            tunnels.iter().filter_map(|t| running.remove(t)).collect()
        };
        let count = stopping.len();
        futures_util::future::join_all(stopping.into_iter().map(Running::stop)).await;
        count
    }

    pub async fn start(self: Arc<Self>, command: &Command) -> CommandResult {
        let id = &command.command_id;
        let Some(tunnel_id) = command
            .params
            .get("tunnel_id")
            .and_then(Value::as_str)
            .map(String::from)
        else {
            return CommandResult::error(id, "invalid_params", "tunnel_id is required");
        };
        match self.clone().run(&command.device_udid, &tunnel_id).await {
            Ok(port) => CommandResult::ok(
                id,
                object(json!({ "tunnel_id": tunnel_id, "appium_port": port })),
            ),
            Err(e) => {
                warn!(device = command.device_udid, error = %e, "could not start Appium");
                CommandResult::error(id, "automation_failed", format!("{e:#}"))
            }
        }
    }

    pub async fn stop(&self, command: &Command) -> CommandResult {
        let tunnel_id = command
            .params
            .get("tunnel_id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let running = self.running.lock().unwrap().remove(tunnel_id);
        if let Some(running) = running {
            running.stop().await;
            info!(
                device = command.device_udid,
                "Appium session stopped by Hub"
            );
        }
        CommandResult::ok(&command.command_id, Map::new())
    }

    async fn run(self: Arc<Self>, udid: &str, tunnel_id: &str) -> Result<u16> {
        let (node_id, credential) = self
            .identity
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| anyhow!("not connected to the Hub"))?;
        let port = free_port().await?;
        let log = std::env::temp_dir().join(format!("xenon-appium-{udid}.log"));
        let log_file = std::fs::File::create(&log)?;
        let mut command = Process::new(&self.appium);
        command
            .args([
                "--address",
                "127.0.0.1",
                "--port",
                &port.to_string(),
                "--base-path",
                "/",
            ])
            .args(&self.appium_args)
            .stdin(Stdio::null())
            .stdout(log_file.try_clone()?)
            .stderr(log_file);
        let appium = ProcessTree::spawn(command, STOP_GRACE)
            .with_context(|| format!("starting {} (set XENON_APPIUM)", self.appium))?;
        match self
            .connect(udid, port, &log, &node_id, &credential, tunnel_id)
            .await
        {
            Ok(socket) => {
                self.serve(udid, tunnel_id, port, socket, appium);
                Ok(port)
            }
            Err(e) => {
                appium.stop().await;
                Err(e)
            }
        }
    }

    /// Wait for Appium to answer, then open the tunnel to the Hub.
    async fn connect(
        &self,
        udid: &str,
        port: u16,
        log: &std::path::Path,
        node_id: &str,
        credential: &str,
        tunnel_id: &str,
    ) -> Result<HubSocket> {
        let started = Instant::now();
        loop {
            if let Ok(r) = http::request(port, "GET", "/status", None, Duration::from_secs(2)).await
            {
                if r.status == 200 {
                    break;
                }
            }
            if started.elapsed() > Duration::from_secs(90) {
                bail!("Appium did not start within 90 s; see {}", log.display());
            }
            sleep(Duration::from_millis(300)).await;
        }
        info!(
            device = udid,
            port,
            ms = started.elapsed().as_millis() as u64,
            "Appium ready"
        );

        let mut request = format!("{}{}", self.tunnel_base, tunnel_id).into_client_request()?;
        request
            .headers_mut()
            .insert("x-xenon-node-id", HeaderValue::from_str(node_id)?);
        request.headers_mut().insert(
            "x-xenon-node-credential",
            HeaderValue::from_str(credential)?,
        );
        let (socket, _) = self
            .tls
            .connect(request)
            .await
            .context("opening the Appium tunnel")?;
        Ok(socket)
    }

    /// Answer the Hub's WebDriver requests from Appium until the tunnel ends, then stop Appium.
    fn serve(
        self: Arc<Self>,
        udid: &str,
        tunnel_id: &str,
        port: u16,
        socket: HubSocket,
        appium: ProcessTree,
    ) {
        let (mut sink, mut inbound) = socket.split();

        let device = udid.to_string();
        let udid = udid.to_string();
        let key = tunnel_id.to_string();
        let me = self.clone();
        // Held while the task is spawned and registered, so a tunnel that ends at once still
        // finds (and stops) its own entry.
        let mut running = self.running.lock().unwrap();
        let task = tokio::spawn(async move {
            let (replies_tx, mut replies) = mpsc::channel::<TunnelResponse>(64);
            let outcome: Result<()> = async {
                loop {
                    tokio::select! {
                        Some(reply) = replies.recv() => {
                            sink.send(WsMessage::Text(serde_json::to_string(&reply)?)).await?;
                        }
                        message = inbound.next() => match message {
                            None | Some(Ok(WsMessage::Close(_))) => return Ok(()),
                            Some(Err(e)) => return Err(e.into()),
                            Some(Ok(WsMessage::Text(text))) => {
                                let request: TunnelRequest = match serde_json::from_str(&text) {
                                    Ok(r) => r,
                                    Err(e) => { warn!(error = %e, "ignoring malformed tunnel request"); continue }
                                };
                                // Each request runs on its own, so a slow command never blocks others.
                                let replies = replies_tx.clone();
                                tokio::spawn(async move {
                                    let _ = replies.send(answer(port, request).await).await;
                                });
                            }
                            Some(Ok(_)) => {}
                        },
                    }
                }
            }
            .await;
            match outcome {
                Ok(()) => info!(device = udid, "Appium tunnel closed by Hub"),
                Err(e) => warn!(device = udid, error = %e, "Appium tunnel stopped"),
            }
            // Absent if stop(), stop_device() or close_all() took it first; they stop Appium.
            let ended = me.running.lock().unwrap().remove(&key);
            if let Some(ended) = ended {
                ended.appium.stop().await;
            }
        });
        running.insert(
            tunnel_id.to_string(),
            Running {
                device,
                task: task.abort_handle(),
                appium,
            },
        );
    }
}

async fn answer(port: u16, request: TunnelRequest) -> TunnelResponse {
    let refuse = |status: u16, error: &str, message: String| TunnelResponse {
        id: request.id,
        status,
        body: json!({ "value": { "error": error, "message": message, "stacktrace": "" } })
            .to_string(),
    };
    if !matches!(request.method.as_str(), "GET" | "POST" | "DELETE") || !allowed_path(&request.path)
    {
        return refuse(
            403,
            "unknown command",
            format!("{} {} is not forwarded", request.method, request.path),
        );
    }
    match http::request(
        port,
        &request.method,
        &request.path,
        request.body.as_deref(),
        REQUEST_TIMEOUT,
    )
    .await
    {
        Ok(r) => TunnelResponse {
            id: request.id,
            status: r.status,
            body: r.body,
        },
        Err(e) => refuse(
            502,
            "unknown error",
            format!("Appium on the Node did not answer: {e}"),
        ),
    }
}

pub async fn free_port() -> Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    Ok(listener.local_addr()?.port())
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwards_only_webdriver_paths() {
        assert!(allowed_path("/session"));
        assert!(allowed_path("/session/abc/element/1/click"));
        assert!(allowed_path("/status"));
        assert!(!allowed_path("/appium/sessions"));
        assert!(!allowed_path("/session/../appium"));
        assert!(!allowed_path("/"));
    }

    #[test]
    fn derives_the_tunnel_prefix_from_the_node_endpoint() {
        assert_eq!(
            tunnel_base("ws://hub:4723/ws/nodes"),
            "ws://hub:4723/ws/nodes/tunnel/"
        );
    }
}
