//! Starting the on-device agents and talking to them: one JSON command per line, one reply per
//! line, over a forwarded local port (adb forward / iproxy).
//!
//! Environment:
//!   XENON_ANDROID_AGENT        directory holding agent-debug.apk and agent-debug-androidTest.apk,
//!                              default native/android-agent/agent/build/outputs/apk (searched)
//!   XENON_IOS_AGENT_XCTESTRUN  .xctestrun printed by native/ios-agent/build.sh
//!   XENON_ADB                  adb binary, default "adb"

use super::test::Platform;
use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use sha2::Digest;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};

const ANDROID_DEVICE_PORT: u16 = 6790;
const IOS_DEVICE_PORT: u16 = 8300;
const ANDROID_PACKAGE: &str = "dev.xenon.agent";
const START_TIMEOUT: Duration = Duration::from_secs(120);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(120);
/// SHA-256 of the agent APKs last installed on the device.
const AGENT_DIGEST_FILE: &str = "/data/local/tmp/xenon-agent.sha256";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

pub struct Agent {
    pub platform: Platform,
    pub udid: String,
    pub started_ms: u64,
    host_port: u16,
    connection: Option<(
        BufReader<tokio::net::tcp::OwnedReadHalf>,
        tokio::net::tcp::OwnedWriteHalf,
    )>,
    next_id: u64,
    children: Vec<Child>,
    adb: String,
}

/// A reply, with how long the round trip took.
pub struct Reply {
    pub body: Value,
    pub ms: u64,
}

impl Reply {
    pub fn ok(&self) -> bool {
        self.body["status"] == "ok"
    }
    pub fn code(&self) -> &str {
        self.body["code"].as_str().unwrap_or("")
    }
    pub fn message(&self) -> String {
        let message = self.body["message"].as_str().unwrap_or("agent error");
        format!("{}: {message}", self.code())
    }
}

pub async fn start(platform: Platform, udid: &str) -> Result<Agent> {
    let started = Instant::now();
    let host_port = crate::automation::free_port().await?;
    let adb = std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".into());
    let mut agent = Agent {
        platform,
        udid: udid.to_string(),
        started_ms: 0,
        host_port,
        connection: None,
        next_id: 1,
        children: Vec::new(),
        adb,
    };
    // A failed start must not leave the port forward or the instrumentation behind.
    if let Err(e) = agent.wait_ready(started).await {
        agent.shutdown().await;
        return Err(e);
    }
    agent.started_ms = started.elapsed().as_millis() as u64;
    Ok(agent)
}

impl Agent {
    async fn wait_ready(&mut self, started: Instant) -> Result<()> {
        let platform = self.platform;
        match platform {
            Platform::Android => self.start_android().await?,
            Platform::Ios => self.start_ios().await?,
        }
        let agent = self;
        // The forward accepts connections before the agent listens; wait for a real reply.
        loop {
            if agent.connect().await.is_ok() {
                if let Ok(reply) = agent.call(json!({ "command": "info" })).await {
                    if reply.ok() {
                        break;
                    }
                }
            }
            agent.connection = None;
            if let Some(status) = agent
                .children
                .first_mut()
                .and_then(|c| c.try_wait().ok().flatten())
            {
                bail!("the {platform:?} agent exited before it was ready ({status})");
            }
            if started.elapsed() > START_TIMEOUT {
                bail!("the {platform:?} agent did not answer within {START_TIMEOUT:?}");
            }
            sleep(Duration::from_millis(300)).await;
        }
        Ok(())
    }

    async fn adb(&self, args: &[&str]) -> Result<String> {
        let out = Command::new(&self.adb)
            .args(["-s", &self.udid])
            .args(args)
            .stdin(Stdio::null())
            .output()
            .await
            .context("running adb")?;
        if !out.status.success() {
            bail!(
                "adb {} failed: {}",
                args.join(" "),
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    async fn start_android(&mut self) -> Result<()> {
        let (app, test) = android_apks()?;
        // Reinstall only when the APKs changed: each install can raise a Play Protect dialog
        // that blocks `adb install` until someone answers it on the device.
        let mut digest = sha2::Sha256::new();
        for apk in [&app, &test] {
            digest
                .update(std::fs::read(apk).with_context(|| format!("reading {}", apk.display()))?);
        }
        let digest = format!("{:x}", digest.finalize());
        let installed = self
            .adb(&["shell", "cat", AGENT_DIGEST_FILE])
            .await
            .unwrap_or_default();
        let present = self
            .adb(&["shell", "pm", "path", &format!("{ANDROID_PACKAGE}.test")])
            .await
            .is_ok_and(|out| out.contains("package:"));
        if installed.trim() != digest || !present {
            for apk in [&app, &test] {
                timeout(
                    INSTALL_TIMEOUT,
                    self.adb(&["install", "-r", "-t", &apk.to_string_lossy()]),
                )
                .await
                .map_err(|_| {
                    anyhow!(
                        "installing {} took over {INSTALL_TIMEOUT:?} (a dialog on the device may be waiting)",
                        apk.display()
                    )
                })?
                .with_context(|| format!("installing {}", apk.display()))?;
            }
            self.adb(&["shell", &format!("echo {digest} > {AGENT_DIGEST_FILE}")])
                .await?;
        }
        // A previous run may still hold the device port.
        let _ = self
            .adb(&["shell", "am", "force-stop", ANDROID_PACKAGE])
            .await;
        self.adb(&[
            "forward",
            &format!("tcp:{}", self.host_port),
            &format!("tcp:{ANDROID_DEVICE_PORT}"),
        ])
        .await?;
        let child = Command::new(&self.adb)
            .args(["-s", &self.udid, "shell", "am", "instrument", "-w"])
            .args(["-e", "port", &ANDROID_DEVICE_PORT.to_string()])
            .args(["-e", "class", "dev.xenon.agent.AgentServer"])
            .arg(format!(
                "{ANDROID_PACKAGE}.test/androidx.test.runner.AndroidJUnitRunner"
            ))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("starting the Android agent")?;
        self.children.push(child);
        Ok(())
    }

    async fn start_ios(&mut self) -> Result<()> {
        let xctestrun = std::env::var("XENON_IOS_AGENT_XCTESTRUN")
            .map(PathBuf::from)
            .context(
                "set XENON_IOS_AGENT_XCTESTRUN to the path native/ios-agent/build.sh prints",
            )?;
        let log = std::env::temp_dir().join(format!("xenon-ios-agent-{}.log", self.udid));
        let log_file = std::fs::File::create(&log)?;
        let xcodebuild = Command::new("xcodebuild")
            .arg("test-without-building")
            .arg("-xctestrun")
            .arg(&xctestrun)
            .arg("-destination")
            .arg(format!("id={}", self.udid))
            .env("TEST_RUNNER_XENON_AGENT_PORT", IOS_DEVICE_PORT.to_string())
            .stdin(Stdio::null())
            .stdout(log_file.try_clone()?)
            .stderr(log_file)
            .kill_on_drop(true)
            .spawn()
            .context("starting xcodebuild for the iOS agent")?;
        let iproxy = Command::new("iproxy")
            .arg(format!("{}:{IOS_DEVICE_PORT}", self.host_port))
            .args(["-u", &self.udid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("starting iproxy (brew install libimobiledevice)")?;
        self.children.push(xcodebuild);
        self.children.push(iproxy);
        Ok(())
    }

    async fn connect(&mut self) -> Result<()> {
        let stream = TcpStream::connect(("127.0.0.1", self.host_port)).await?;
        stream.set_nodelay(true)?;
        let (read, write) = stream.into_split();
        self.connection = Some((BufReader::new(read), write));
        Ok(())
    }

    /// Sends one command and waits for its reply.
    pub async fn call(&mut self, mut command: Value) -> Result<Reply> {
        let id = self.next_id;
        self.next_id += 1;
        command["id"] = json!(id);
        let (read, write) = self
            .connection
            .as_mut()
            .ok_or_else(|| anyhow!("not connected to the agent"))?;
        let started = Instant::now();
        let mut line = command.to_string();
        line.push('\n');
        write.write_all(line.as_bytes()).await?;
        let mut reply = String::new();
        let n = timeout(COMMAND_TIMEOUT, read.read_line(&mut reply))
            .await
            .map_err(|_| anyhow!("the agent did not answer within {COMMAND_TIMEOUT:?}"))??;
        if n == 0 {
            bail!("the agent closed the connection");
        }
        let body: Value = serde_json::from_str(&reply).context("agent reply is not JSON")?;
        if body["id"] != json!(id) {
            bail!("agent reply id {} does not match {id}", body["id"]);
        }
        Ok(Reply {
            body,
            ms: started.elapsed().as_millis() as u64,
        })
    }

    /// Stops the agent and removes the port forward. The host-side processes die on drop; the
    /// on-device Android instrumentation does not, so it is stopped explicitly.
    pub async fn shutdown(&mut self) {
        self.connection = None;
        if self.platform == Platform::Android {
            let _ = self
                .adb(&["shell", "am", "force-stop", ANDROID_PACKAGE])
                .await;
            let _ = self
                .adb(&["forward", "--remove", &format!("tcp:{}", self.host_port)])
                .await;
        }
        for child in &mut self.children {
            let _ = child.kill().await;
        }
        self.children.clear();
    }
}

fn android_apks() -> Result<(PathBuf, PathBuf)> {
    let dir = std::env::var("XENON_ANDROID_AGENT")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("native/android-agent/agent/build/outputs/apk"));
    let find = |name: &str| -> Option<PathBuf> {
        [
            dir.join(name),
            dir.join("debug").join(name),
            dir.join("androidTest/debug").join(name),
        ]
        .into_iter()
        .find(|p| p.is_file())
    };
    match (find("agent-debug.apk"), find("agent-debug-androidTest.apk")) {
        (Some(app), Some(test)) => Ok((app, test)),
        _ => bail!(
            "Android agent APKs not found under {} (build native/android-agent, or set XENON_ANDROID_AGENT)",
            dir.display()
        ),
    }
}
