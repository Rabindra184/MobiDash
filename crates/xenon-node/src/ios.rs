//! iOS devices on a macOS Node: discovery through `xcrun devicectl`, screen capture through the
//! XenonCapture helper app, and input through the Xenon input runner (docs/adr/0006, 0007).

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch};
use tokio::time::{sleep, timeout};
use tracing::{info, warn};
use xenon_proto::{DeviceType, InputEvent, Platform, ReportedDevice, TouchAction};

// ── Discovery ─────────────────────────────────────────────────────────────────
//
// Through usbmuxd (libimobiledevice's `idevice_id` / `ideviceinfo`), not `xcrun devicectl`:
// polling devicectl makes macOS drop the iPhone's screen-capture device after a few seconds, and
// `ideviceinfo` blocks while a capture runs. So the Node polls only the cheap USB device list and
// reads each device's details once, when it first appears.

#[derive(Debug, Clone, PartialEq)]
struct Facts {
    name: Option<String>,
    os_version: String,
    product_type: Option<String>,
}

const IOS_TOOL_TIMEOUT: Duration = Duration::from_secs(10);

async fn run(program: &str, args: &[&str]) -> Option<String> {
    let output = timeout(
        IOS_TOOL_TIMEOUT,
        Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// UDIDs of the iOS devices on USB, from `idevice_id -l`.
pub fn parse_udids(output: &str) -> Vec<String> {
    let mut udids: Vec<String> = output
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .map(String::from)
        .collect();
    udids.sort();
    udids.dedup();
    udids
}

/// None until the device trusts this host: lockdown refuses to answer before that.
async fn describe(udid: &str) -> Option<Facts> {
    let key = |k: &'static str| async move { run("ideviceinfo", &["-u", udid, "-k", k]).await };
    let os_version = key("ProductVersion").await.filter(|v| !v.is_empty())?;
    Some(Facts {
        name: key("DeviceName").await.filter(|v| !v.is_empty()),
        os_version,
        product_type: key("ProductType").await.filter(|v| !v.is_empty()),
    })
}

fn to_reported(udid: &str, facts: Option<&Facts>) -> ReportedDevice {
    ReportedDevice {
        udid: udid.to_string(),
        platform: Platform::Ios,
        os_version: facts.map(|f| f.os_version.clone()).unwrap_or_default(),
        model: facts.and_then(|f| f.product_type.clone()),
        name: facts.and_then(|f| f.name.clone()),
        device_type: Some(DeviceType::Real),
        // A device that has not trusted this Mac is visible but cannot be used.
        ready: facts.is_some(),
    }
}

/// Keep `inventory` equal to the USB-connected iOS devices, for as long as the Node runs.
pub async fn discover(inventory: watch::Sender<Vec<ReportedDevice>>) {
    let mut known: std::collections::HashMap<String, Facts> = std::collections::HashMap::new();
    let mut warned = false;
    loop {
        match run("idevice_id", &["-l"]).await {
            Some(output) => {
                warned = false;
                let udids = parse_udids(&output);
                known.retain(|udid, _| udids.contains(udid));
                for udid in &udids {
                    if !known.contains_key(udid) {
                        if let Some(facts) = describe(udid).await {
                            info!(udid, model = ?facts.product_type, os = facts.os_version, "iOS device attached");
                            known.insert(udid.clone(), facts);
                        }
                    }
                }
                let devices: Vec<ReportedDevice> =
                    udids.iter().map(|u| to_reported(u, known.get(u))).collect();
                inventory.send_if_modified(|current| {
                    let changed = *current != devices;
                    *current = devices;
                    changed
                });
            }
            None if !warned => {
                warn!("cannot list iOS devices: install libimobiledevice (brew install libimobiledevice)");
                warned = true;
            }
            None => {}
        }
        sleep(Duration::from_secs(3)).await;
    }
}

// ── Screen capture ───────────────────────────────────────────────────────────

pub struct Capture {
    /// Taken by the stream's frame reader.
    pub video: Option<TcpStream>,
    pub width: u32,
    pub height: u32,
    /// `open -W`; the helper itself exits when its connection closes.
    _launcher: Child,
}

fn helper_binary(app: &Path) -> PathBuf {
    app.join("Contents/MacOS/xenon-ios-capture")
}

pub async fn start_capture(
    app: &Path,
    udid: &str,
    device_name: Option<&str>,
    max_size: u32,
) -> Result<Capture> {
    if !helper_binary(app).exists() {
        bail!(
            "iOS capture helper not found at {} (build native/ios-capture)",
            app.display()
        );
    }
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let token = format!("{:x}{:x}", nanos, std::process::id());
    let log = std::env::temp_dir().join(format!("xenon-capture-{udid}.log"));

    // Through LaunchServices, so the helper is its own app with its own camera permission.
    let launcher = Command::new("open")
        .args(["-n", "-g", "-W"])
        .arg(app)
        .arg("--stderr")
        .arg(&log)
        // The helper picks the capture device by name itself; see its main.swift.
        .args([
            "--args",
            "serve",
            "--device-name",
            device_name.unwrap_or("iPhone"),
        ])
        .args(["--connect", &format!("127.0.0.1:{port}"), "--token", &token])
        .args(["--max-size", &max_size.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("launching the capture helper")?;

    // Generous: the first run on a host waits for an operator to allow camera access.
    let (stream, _) = timeout(Duration::from_secs(45), listener.accept())
        .await
        .map_err(|_| anyhow!("capture helper did not connect; see {}", log.display()))??;
    stream.set_nodelay(true)?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    timeout(Duration::from_secs(5), reader.read_line(&mut line)).await??;
    if line.trim_end() != token {
        bail!("unexpected connection on the capture port");
    }
    // The helper sends the codec meta once the first frame shows the device's size.
    let mut meta = [0u8; 12];
    timeout(Duration::from_secs(20), reader.read_exact(&mut meta))
        .await
        .map_err(|_| anyhow!("no frames from the capture helper; see {}", log.display()))??;
    if &meta[..4] != b"h264" {
        bail!("capture helper sent an unexpected header");
    }
    let width = u32::from_be_bytes(meta[4..8].try_into()?);
    let height = u32::from_be_bytes(meta[8..12].try_into()?);
    if !reader.buffer().is_empty() {
        bail!("capture helper sent frames before its header was read");
    }
    Ok(Capture {
        video: Some(reader.into_inner()),
        width,
        height,
        _launcher: launcher,
    })
}

// ── Input runner ─────────────────────────────────────────────────────────────

/// One HTTP request to the input runner on localhost. Connection-per-request keeps it simple;
/// the runner answers in a few milliseconds.
async fn http(port: u16, method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value)> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
    let body = body.map(|b| b.to_string()).unwrap_or_default();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await?;
    let mut response = Vec::new();
    timeout(Duration::from_secs(20), stream.read_to_end(&mut response)).await??;
    let text = String::from_utf8_lossy(&response);
    let (head, payload) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| anyhow!("malformed HTTP response"))?;
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    Ok((status, serde_json::from_str(payload).unwrap_or(Value::Null)))
}

/// The Xenon input runner (a second XCTest runner, not Appium's WebDriverAgent) on one device.
pub struct InputRunner {
    port: u16,
    /// Screen size in points, the unit the runner's gestures use.
    pub points: (f64, f64),
    _xcodebuild: Child,
    _iproxy: Child,
}

impl InputRunner {
    pub async fn start(xctestrun: &Path, udid: &str, port: u16) -> Result<InputRunner> {
        let log = std::env::temp_dir().join(format!("xenon-input-runner-{udid}.log"));
        let log_file = std::fs::File::create(&log)?;
        let xcodebuild = Command::new("xcodebuild")
            .arg("test-without-building")
            .arg("-xctestrun")
            .arg(xctestrun)
            .arg("-destination")
            .arg(format!("id={udid}"))
            .env("TEST_RUNNER_USE_PORT", port.to_string())
            .env("TEST_RUNNER_MJPEG_SERVER_PORT", (port + 1).to_string())
            .stdin(Stdio::null())
            .stdout(log_file.try_clone()?)
            .stderr(log_file)
            .kill_on_drop(true)
            .spawn()
            .context("starting xcodebuild for the input runner")?;
        let iproxy = Command::new("iproxy")
            .arg(format!("{port}:{port}"))
            .args(["-u", udid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("starting iproxy (brew install libimobiledevice)")?;

        let started = Instant::now();
        loop {
            if let Ok((200, status)) = http(port, "GET", "/status", None).await {
                if status["value"]["ready"] == true {
                    break;
                }
            }
            if started.elapsed() > Duration::from_secs(120) {
                bail!(
                    "input runner did not start within 2 minutes; see {}",
                    log.display()
                );
            }
            sleep(Duration::from_millis(500)).await;
        }
        let (_, session) = http(
            port,
            "POST",
            "/session",
            Some(json!({ "capabilities": { "alwaysMatch": {} } })),
        )
        .await?;
        let id = session["sessionId"]
            .as_str()
            .or_else(|| session["value"]["sessionId"].as_str());
        let id = id.ok_or_else(|| anyhow!("input runner did not create a session"))?;
        let (_, size) = http(port, "GET", &format!("/session/{id}/window/size"), None).await?;
        let points = (
            size["value"]["width"].as_f64().unwrap_or(0.0),
            size["value"]["height"].as_f64().unwrap_or(0.0),
        );
        if points.0 <= 0.0 || points.1 <= 0.0 {
            bail!("input runner reported no screen size");
        }
        info!(
            udid,
            port,
            width = points.0,
            height = points.1,
            ms = started.elapsed().as_millis() as u64,
            "input runner ready"
        );
        Ok(InputRunner {
            port,
            points,
            _xcodebuild: xcodebuild,
            _iproxy: iproxy,
        })
    }

    async fn post(&self, path: &str, body: Value) -> Result<()> {
        let (status, reply) = http(self.port, "POST", path, Some(body)).await?;
        if status != 200 {
            bail!("input runner {path} answered {status}: {reply}");
        }
        Ok(())
    }
}

/// What a finished gesture becomes on iOS. The runner takes whole gestures, not a live stream
/// of touches, so a drag is sent when the finger lifts.
#[derive(Debug, Clone, PartialEq)]
pub enum Gesture {
    Tap {
        x: f64,
        y: f64,
    },
    Hold {
        x: f64,
        y: f64,
        seconds: f64,
    },
    Swipe {
        from: (f64, f64),
        to: (f64, f64),
        seconds: f64,
    },
}

/// Collects touch events (in points) into gestures.
#[derive(Debug, Default)]
pub struct GestureBuilder {
    down: Option<((f64, f64), Instant)>,
    last: (f64, f64),
}

impl GestureBuilder {
    pub fn touch(&mut self, action: TouchAction, at: (f64, f64), now: Instant) -> Option<Gesture> {
        match action {
            TouchAction::Down => {
                self.down = Some((at, now));
                self.last = at;
                None
            }
            TouchAction::Move => {
                self.last = at;
                None
            }
            TouchAction::Up => {
                let (from, started) = self.down.take()?;
                let to = at;
                let seconds = now.duration_since(started).as_secs_f64();
                let distance = ((to.0 - from.0).powi(2) + (to.1 - from.1).powi(2)).sqrt();
                Some(if distance < 10.0 {
                    if seconds < 0.5 {
                        Gesture::Tap {
                            x: from.0,
                            y: from.1,
                        }
                    } else {
                        Gesture::Hold {
                            x: from.0,
                            y: from.1,
                            seconds: seconds.min(5.0),
                        }
                    }
                } else {
                    Gesture::Swipe {
                        from,
                        to,
                        seconds: seconds.clamp(0.05, 1.0),
                    }
                })
            }
        }
    }
}

// Android key codes the dashboard sends.
const KEY_HOME: u32 = 3;
const KEY_APP_SWITCHER: u32 = 187;

/// Apply input to an iOS device for one stream. Runs in its own task so a slow runner never
/// holds up video. Events that arrive before the runner is ready are dropped with a warning.
pub async fn input_task(
    runner: watch::Receiver<Option<std::sync::Arc<InputRunner>>>,
    stream_size: (u32, u32),
    mut events: mpsc::Receiver<InputEvent>,
    udid: String,
) {
    let mut gestures = GestureBuilder::default();
    let mut warned = false;
    while let Some(event) = events.recv().await {
        let Some(runner) = runner.borrow().clone() else {
            if !warned {
                warn!(
                    udid,
                    "input ignored: the iOS input runner is not ready (or not configured)"
                );
                warned = true;
            }
            continue;
        };
        let to_points = |x: f64, y: f64| {
            (
                (x * runner.points.0 / stream_size.0 as f64).clamp(0.0, runner.points.0 - 1.0),
                (y * runner.points.1 / stream_size.1 as f64).clamp(0.0, runner.points.1 - 1.0),
            )
        };
        let result = match event {
            InputEvent::Touch { action, x, y } => match gestures.touch(action, to_points(x, y), Instant::now()) {
                Some(Gesture::Tap { x, y }) => runner.post("/wda/tap", json!({ "x": x, "y": y })).await,
                Some(Gesture::Hold { x, y, seconds }) => {
                    runner.post("/wda/touchAndHold", json!({ "x": x, "y": y, "duration": seconds })).await
                }
                Some(Gesture::Swipe { from, to, seconds }) => {
                    runner
                        .post(
                            "/wda/swipe",
                            json!({ "startX": from.0, "startY": from.1, "endX": to.0, "endY": to.1, "delay": seconds }),
                        )
                        .await
                }
                None => Ok(()),
            },
            InputEvent::Key { keycode: KEY_HOME } => runner.post("/wda/homescreen", json!({})).await,
            InputEvent::Key { keycode: KEY_APP_SWITCHER } => {
                runner
                    .post(
                        "/wda/appSwitcher",
                        json!({ "screenWidth": runner.points.0, "screenHeight": runner.points.1 }),
                    )
                    .await
            }
            InputEvent::Key { .. } => Ok(()), // no iOS equivalent (Back, Enter, ...)
            InputEvent::Text { text } => runner.post("/wda/type", json!({ "text": text })).await,
        };
        if let Err(e) = result {
            warn!(udid, error = %e, "iOS input failed");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_usb_udids_and_marks_untrusted_devices_not_ready() {
        let out = "00008150-000E78612168C01C\n\n  00008030-001A2B3C4D5E6F70  \nERROR: something\n00008150-000E78612168C01C\n";
        assert_eq!(
            parse_udids(out),
            vec![
                "00008030-001A2B3C4D5E6F70".to_string(),
                "00008150-000E78612168C01C".to_string()
            ]
        );
        let facts = Facts {
            name: Some("Lab 1".into()),
            os_version: "27.2".into(),
            product_type: Some("iPhone18,2".into()),
        };
        let trusted = to_reported("u1", Some(&facts));
        assert!(trusted.ready);
        assert_eq!(
            (trusted.platform, trusted.os_version.as_str()),
            (Platform::Ios, "27.2")
        );
        assert_eq!(trusted.name.as_deref(), Some("Lab 1"));
        let untrusted = to_reported("u2", None);
        assert!(!untrusted.ready);
        assert_eq!(untrusted.os_version, "");
    }

    #[test]
    fn turns_touches_into_taps_holds_and_swipes() {
        let t0 = Instant::now();
        let ms = |n| t0 + Duration::from_millis(n);
        let mut g = GestureBuilder::default();
        assert_eq!(g.touch(TouchAction::Down, (100.0, 200.0), t0), None);
        assert_eq!(
            g.touch(TouchAction::Up, (103.0, 201.0), ms(120)),
            Some(Gesture::Tap { x: 100.0, y: 200.0 })
        );

        g.touch(TouchAction::Down, (50.0, 50.0), t0);
        assert_eq!(
            g.touch(TouchAction::Up, (52.0, 50.0), ms(900)),
            Some(Gesture::Hold {
                x: 50.0,
                y: 50.0,
                seconds: 0.9
            })
        );

        g.touch(TouchAction::Down, (200.0, 800.0), t0);
        g.touch(TouchAction::Move, (200.0, 500.0), ms(100));
        assert_eq!(
            g.touch(TouchAction::Up, (200.0, 300.0), ms(10)),
            Some(Gesture::Swipe {
                from: (200.0, 800.0),
                to: (200.0, 300.0),
                seconds: 0.05
            })
        );
        // A lift without a press is ignored.
        assert_eq!(g.touch(TouchAction::Up, (1.0, 1.0), ms(1)), None);
    }
}
