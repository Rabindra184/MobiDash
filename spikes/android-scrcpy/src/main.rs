//! Spike S1: drive scrcpy-server's video and control sockets directly from Rust.
//!
//!   android-scrcpy --serial <adb serial>                 # serve viewer on http://localhost:8700
//!   android-scrcpy --serial <adb serial> --measure 20    # swipe the screen and print JSON stats
//!
//! Options: --max-size <px> (default 1280), --port <port> (default 8700).

use anyhow::{bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::{broadcast, mpsc};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::Message;

const JAR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/vendor/scrcpy-server-2.7.jar");
const DEVICE_JAR: &str = "/data/local/tmp/xenon-spike-scrcpy.jar";
const VIEWER_HTML: &str = include_str!("viewer.html");

// Android MotionEvent actions.
const DOWN: u8 = 0;
const UP: u8 = 1;
const MOVE: u8 = 2;

#[derive(Clone)]
struct Frame {
    /// SPS/PPS packet rather than picture data.
    config: bool,
    key: bool,
    pts: u64,
    data: Arc<Vec<u8>>,
    at: Instant,
}

struct Shared {
    tx: broadcast::Sender<Frame>,
    /// Config packet plus every frame since the last keyframe, replayed to late viewers.
    gop: Mutex<Vec<Frame>>,
    width: u16,
    height: u16,
}

struct Session {
    _server: Child,
    video: TcpStream,
    control: TcpStream,
    width: u16,
    height: u16,
}

async fn adb(serial: &str, args: &[&str]) -> Result<String> {
    let out = Command::new("adb").arg("-s").arg(serial).args(args).output().await?;
    if !out.status.success() {
        bail!("adb {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

async fn start_session(serial: &str, max_size: u32) -> Result<Session> {
    adb(serial, &["push", JAR, DEVICE_JAR]).await.context("pushing scrcpy-server")?;

    // A per-session id gives each run its own abstract socket name on the device.
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH)?.subsec_nanos();
    let scid = format!("{:08x}", nanos & 0x7fff_ffff);

    let mut server = Command::new("adb")
        .args(["-s", serial, "shell"])
        .arg(format!("CLASSPATH={DEVICE_JAR}"))
        .args(["app_process", "/", "com.genymobile.scrcpy.Server", "2.7"])
        .arg(format!("scid={scid}"))
        .args(["tunnel_forward=true", "audio=false", "control=true"])
        .arg(format!("max_size={max_size}"))
        .args(["max_fps=60", "send_device_meta=false", "send_dummy_byte=true"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("starting scrcpy-server")?;
    if let Some(out) = server.stdout.take() {
        tokio::spawn(async move {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                eprintln!("[server] {line}");
            }
        });
    }

    let port: u16 = adb(serial, &["forward", "tcp:0", &format!("localabstract:scrcpy_{scid}")])
        .await?
        .parse()
        .context("parsing forwarded port")?;

    // adb accepts the TCP connection before the server is listening and then drops it, so the
    // readiness signal is the dummy byte on the first (video) socket.
    let mut video = None;
    for _ in 0..50 {
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)).await {
            let mut dummy = [0u8; 1];
            if let Ok(Ok(_)) = timeout(Duration::from_millis(500), stream.read_exact(&mut dummy)).await {
                video = Some(stream);
                break;
            }
        }
        sleep(Duration::from_millis(100)).await;
    }
    let mut video = video.context("scrcpy-server never became ready")?;
    // Sockets are assigned in connection order: video first, control second.
    let control = TcpStream::connect(("127.0.0.1", port)).await?;
    video.set_nodelay(true)?;
    control.set_nodelay(true)?;

    // Codec metadata: codec id, width, height (u32 big-endian each).
    let mut meta = [0u8; 12];
    video.read_exact(&mut meta).await?;
    let width = u32::from_be_bytes(meta[4..8].try_into()?) as u16;
    let height = u32::from_be_bytes(meta[8..12].try_into()?) as u16;
    eprintln!("video {width}x{height} codec {}", String::from_utf8_lossy(&meta[0..4]));

    Ok(Session { _server: server, video, control, width, height })
}

/// Reads scrcpy frame packets: 8-byte pts with flag bits, 4-byte length, payload.
async fn pump_video(mut video: TcpStream, shared: Arc<Shared>) -> Result<()> {
    loop {
        let mut header = [0u8; 12];
        video.read_exact(&mut header).await.context("video socket closed")?;
        let raw = u64::from_be_bytes(header[0..8].try_into()?);
        let len = u32::from_be_bytes(header[8..12].try_into()?) as usize;
        let mut data = vec![0u8; len];
        video.read_exact(&mut data).await?;
        let frame = Frame {
            config: raw >> 63 == 1,
            key: (raw >> 62) & 1 == 1,
            pts: raw & ((1 << 62) - 1),
            data: Arc::new(data),
            at: Instant::now(),
        };
        let mut gop = shared.gop.lock().unwrap();
        if frame.config {
            gop.clear();
        } else if frame.key {
            gop.retain(|f| f.config);
        }
        gop.push(frame.clone());
        // Sent while holding the lock so a new viewer never sees a frame twice.
        let _ = shared.tx.send(frame);
    }
}

fn touch_msg(action: u8, x: i32, y: i32, width: u16, height: u16) -> Vec<u8> {
    let mut m = Vec::with_capacity(32);
    m.push(2); // inject touch event
    m.push(action);
    m.extend_from_slice(&(-2i64).to_be_bytes()); // scrcpy's generic finger pointer id
    m.extend_from_slice(&x.to_be_bytes());
    m.extend_from_slice(&y.to_be_bytes());
    m.extend_from_slice(&width.to_be_bytes());
    m.extend_from_slice(&height.to_be_bytes());
    let pressure: u16 = if action == UP { 0 } else { 0xffff };
    m.extend_from_slice(&pressure.to_be_bytes());
    m.extend_from_slice(&0u32.to_be_bytes()); // action button
    m.extend_from_slice(&0u32.to_be_bytes()); // buttons
    m
}

fn key_msg(action: u8, keycode: u32) -> Vec<u8> {
    let mut m = vec![0, action]; // inject keycode
    m.extend_from_slice(&keycode.to_be_bytes());
    m.extend_from_slice(&0u32.to_be_bytes()); // repeat
    m.extend_from_slice(&0u32.to_be_bytes()); // meta state
    m
}

fn text_msg(text: &str) -> Vec<u8> {
    let mut m = vec![1]; // inject text
    m.extend_from_slice(&(text.len() as u32).to_be_bytes());
    m.extend_from_slice(text.as_bytes());
    m
}

async fn swipe(ctl: &mpsc::Sender<Vec<u8>>, shared: &Shared, from_y: i32, to_y: i32, ms: u64) {
    let (w, h) = (shared.width, shared.height);
    let x = w as i32 / 2;
    let steps = 12;
    let _ = ctl.send(touch_msg(DOWN, x, from_y, w, h)).await;
    for i in 1..=steps {
        sleep(Duration::from_millis(ms / steps as u64)).await;
        let y = from_y + (to_y - from_y) * i / steps;
        let _ = ctl.send(touch_msg(MOVE, x, y, w, h)).await;
    }
    let _ = ctl.send(touch_msg(UP, x, to_y, w, h)).await;
}

fn frame_to_ws(frame: &Frame) -> Message {
    let mut out = Vec::with_capacity(9 + frame.data.len());
    out.push(frame.config as u8 | (frame.key as u8) << 1);
    out.extend_from_slice(&frame.pts.to_be_bytes());
    out.extend_from_slice(&frame.data);
    Message::Binary(out.into())
}

async fn handle_viewer(stream: TcpStream, shared: Arc<Shared>, ctl: mpsc::Sender<Vec<u8>>) -> Result<()> {
    let ws = tokio_tungstenite::accept_async(stream).await?;
    let (mut sink, mut source) = ws.split();
    let (backlog, mut rx) = {
        let gop = shared.gop.lock().unwrap();
        (gop.clone(), shared.tx.subscribe())
    };
    let hello = serde_json::json!({ "w": shared.width, "h": shared.height }).to_string();
    sink.send(Message::Text(hello.into())).await?;
    for frame in &backlog {
        sink.send(frame_to_ws(frame)).await?;
    }
    let (w, h) = (shared.width, shared.height);
    loop {
        tokio::select! {
            frame = rx.recv() => match frame {
                Ok(frame) => sink.send(frame_to_ws(&frame)).await?,
                // A viewer that cannot keep up is dropped rather than buffered without bound.
                Err(broadcast::error::RecvError::Lagged(n)) => bail!("viewer lagged by {n} frames"),
                Err(broadcast::error::RecvError::Closed) => break,
            },
            msg = source.next() => match msg {
                Some(Ok(Message::Text(text))) => {
                    let v: serde_json::Value = serde_json::from_str(text.as_str())?;
                    let bytes = match v["t"].as_str() {
                        Some("touch") => touch_msg(
                            v["a"].as_u64().unwrap_or(0) as u8,
                            v["x"].as_f64().unwrap_or(0.0) as i32,
                            v["y"].as_f64().unwrap_or(0.0) as i32,
                            w,
                            h,
                        ),
                        Some("key") => {
                            let code = v["code"].as_u64().unwrap_or(0) as u32;
                            let mut both = key_msg(DOWN, code);
                            both.extend(key_msg(UP, code));
                            both
                        }
                        Some("text") => text_msg(v["s"].as_str().unwrap_or("")),
                        _ => continue,
                    };
                    ctl.send(bytes).await?;
                }
                Some(Ok(Message::Close(_))) | None => break,
                Some(Err(e)) => return Err(e.into()),
                _ => {}
            },
        }
    }
    Ok(())
}

async fn serve(port: u16, shared: Arc<Shared>, ctl: mpsc::Sender<Vec<u8>>) -> Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    eprintln!("viewer: http://localhost:{port}");
    loop {
        let (mut stream, _) = listener.accept().await?;
        let (shared, ctl) = (shared.clone(), ctl.clone());
        tokio::spawn(async move {
            let mut peek = [0u8; 1024];
            let n = stream.peek(&mut peek).await.unwrap_or(0);
            let head = String::from_utf8_lossy(&peek[..n]).to_ascii_lowercase();
            if head.contains("upgrade: websocket") {
                if let Err(e) = handle_viewer(stream, shared, ctl).await {
                    eprintln!("viewer ended: {e}");
                }
            } else {
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    VIEWER_HTML.len(),
                    VIEWER_HTML
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
    }
}

fn cpu_seconds() -> f64 {
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) };
    let tv = |t: libc::timeval| t.tv_sec as f64 + t.tv_usec as f64 / 1e6;
    tv(usage.ru_utime) + tv(usage.ru_stime)
}

fn percentile(values: &mut [f64], p: f64) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(|a, b| a.partial_cmp(b).unwrap());
    values[((values.len() as f64 * p) as usize).min(values.len() - 1)]
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

async fn measure(shared: Arc<Shared>, ctl: mpsc::Sender<Vec<u8>>, seconds: u64, started: Instant) -> Result<()> {
    let mut rx = shared.tx.subscribe();
    let h = shared.height as i32;
    let (low, high) = (h * 7 / 10, h * 3 / 10);

    // The first picture may already be in the GOP cache if the server was quick.
    let first_at = match shared.gop.lock().unwrap().iter().find(|f| !f.config) {
        Some(frame) => Some(frame.at),
        None => None,
    };
    let first_at = match first_at {
        Some(at) => at,
        None => loop {
            let frame = timeout(Duration::from_secs(10), rx.recv()).await.context("no first frame")??;
            if !frame.config {
                break frame.at;
            }
        },
    };
    let time_to_first_frame = first_at.duration_since(started).as_secs_f64() * 1000.0;

    // Input-to-frame latency: wait for a still screen, touch it, time the next frame to arrive.
    let mut latencies = Vec::new();
    for trial in 0..10 {
        let give_up = Instant::now() + Duration::from_secs(3);
        let mut quiet = false;
        while Instant::now() < give_up {
            if timeout(Duration::from_millis(300), rx.recv()).await.is_err() {
                quiet = true;
                break;
            }
        }
        let (from, to) = if trial % 2 == 0 { (low, high) } else { (high, low) };
        let t0 = Instant::now();
        let gesture = {
            let (ctl, shared) = (ctl.clone(), shared.clone());
            tokio::spawn(async move { swipe(&ctl, &shared, from, to, 200).await })
        };
        if let Ok(Ok(frame)) = timeout(Duration::from_secs(2), rx.recv()).await {
            if quiet {
                latencies.push(frame.at.duration_since(t0).as_secs_f64() * 1000.0);
            }
        }
        let _ = gesture.await;
    }

    // Sustained frame rate while the screen is kept moving.
    let stop = Arc::new(AtomicBool::new(false));
    let swiper = {
        let (ctl, shared, stop) = (ctl.clone(), shared.clone(), stop.clone());
        tokio::spawn(async move {
            let mut up = true;
            while !stop.load(Ordering::Relaxed) {
                let (from, to) = if up { (low, high) } else { (high, low) };
                swipe(&ctl, &shared, from, to, 150).await;
                up = !up;
            }
        })
    };
    while timeout(Duration::from_millis(1), rx.recv()).await.is_ok() {} // drop trial leftovers
    let cpu_before = cpu_seconds();
    let begin = Instant::now();
    let deadline = begin + Duration::from_secs(seconds);
    let (mut frames, mut bytes, mut second_frames) = (0u64, 0u64, 0u64);
    let mut intervals = Vec::new();
    let mut per_second = Vec::new();
    let mut last: Option<Instant> = None;
    let mut next_tick = begin + Duration::from_secs(1);
    while Instant::now() < deadline {
        if let Ok(Ok(frame)) = timeout(Duration::from_millis(100), rx.recv()).await {
            if !frame.config {
                frames += 1;
                second_frames += 1;
                bytes += frame.data.len() as u64;
                if let Some(prev) = last {
                    intervals.push(frame.at.duration_since(prev).as_secs_f64() * 1000.0);
                }
                last = Some(frame.at);
            }
        }
        if Instant::now() >= next_tick {
            eprintln!("fps={second_frames}");
            per_second.push(second_frames as f64);
            second_frames = 0;
            next_tick += Duration::from_secs(1);
        }
    }
    let elapsed = begin.elapsed().as_secs_f64();
    let cpu = cpu_seconds() - cpu_before;
    stop.store(true, Ordering::Relaxed);
    let _ = swiper.await;

    let summary = serde_json::json!({
        "width": shared.width,
        "height": shared.height,
        "seconds": round1(elapsed),
        "frames": frames,
        "fps_avg": round1(frames as f64 / elapsed),
        "fps_min_second": percentile(&mut per_second, 0.0),
        "frame_interval_ms_p50": round1(percentile(&mut intervals, 0.5)),
        "frame_interval_ms_p95": round1(percentile(&mut intervals, 0.95)),
        "bitrate_kbps": round1(bytes as f64 * 8.0 / 1000.0 / elapsed),
        "input_to_frame_ms_p50": round1(percentile(&mut latencies, 0.5)),
        "input_to_frame_ms_max": round1(percentile(&mut latencies, 1.0)),
        "input_to_frame_trials": latencies.len(),
        "time_to_first_frame_ms": round1(time_to_first_frame),
        "cpu_percent_of_one_core": round1(cpu / elapsed * 100.0),
    });
    println!("{summary}");
    Ok(())
}

fn option(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let serial = option(&args, "--serial").context("--serial <adb serial> is required")?;
    let max_size: u32 = option(&args, "--max-size").map(|v| v.parse()).transpose()?.unwrap_or(1280);
    let port: u16 = option(&args, "--port").map(|v| v.parse()).transpose()?.unwrap_or(8700);
    let measure_seconds: Option<u64> = option(&args, "--measure").map(|v| v.parse()).transpose()?;

    let started = Instant::now();
    let session = start_session(&serial, max_size).await?;
    let Session { _server, video, control, width, height } = session;

    let (tx, _) = broadcast::channel(1024);
    let shared = Arc::new(Shared { tx, gop: Mutex::new(Vec::new()), width, height });

    // One writer owns the control socket; everyone else goes through a bounded channel.
    let (ctl_tx, mut ctl_rx) = mpsc::channel::<Vec<u8>>(256);
    let (mut control_read, mut control_write) = control.into_split();
    tokio::spawn(async move {
        while let Some(msg) = ctl_rx.recv().await {
            if control_write.write_all(&msg).await.is_err() {
                break;
            }
        }
    });
    // Device-to-host messages (clipboard and the like) are drained and ignored.
    tokio::spawn(async move {
        let mut sink = [0u8; 4096];
        while matches!(control_read.read(&mut sink).await, Ok(n) if n > 0) {}
    });

    let pump = tokio::spawn(pump_video(video, shared.clone()));

    match measure_seconds {
        Some(seconds) => measure(shared, ctl_tx, seconds, started).await?,
        None => {
            tokio::select! {
                result = serve(port, shared, ctl_tx) => result?,
                result = pump => result??,
                _ = tokio::signal::ctrl_c() => {}
            }
        }
    }
    Ok(())
}
