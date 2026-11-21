//! One scrcpy-server session on an Android device: H.264 video out, touch/key/text in.
//! Speaks the scrcpy 2.7 socket protocol; the server jar is embedded (see vendor/README.md).

use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};
use tracing::debug;

const SERVER_JAR: &[u8] = include_bytes!("../vendor/scrcpy-server-2.7.jar");
const SERVER_VERSION: &str = "2.7";
const DEVICE_JAR: &str = "/data/local/tmp/xenon-scrcpy-server.jar";

// Android MotionEvent actions, as scrcpy expects them.
pub const ACTION_DOWN: u8 = 0;
pub const ACTION_UP: u8 = 1;
pub const ACTION_MOVE: u8 = 2;

pub struct Frame {
    /// Codec configuration (SPS/PPS) rather than a picture.
    pub config: bool,
    pub keyframe: bool,
    pub pts_us: u64,
    pub data: Vec<u8>,
}

pub struct Session {
    /// Taken by the stream's frame reader; see `stream.rs`.
    pub video: Option<TcpStream>,
    /// Taken by the stream, which writes input to it.
    pub control: Option<TcpStream>,
    pub width: u32,
    pub height: u32,
    serial: String,
    adb: String,
    forward: String,
    _server: Child,
}

impl Drop for Session {
    fn drop(&mut self) {
        // The server process dies with its adb shell (kill_on_drop); the port forward does not.
        let _ = std::process::Command::new(&self.adb)
            .args(["-s", &self.serial, "forward", "--remove", &self.forward])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Write the embedded server jar to a host temp file once, and return its path.
fn host_jar() -> Result<PathBuf> {
    let path = std::env::temp_dir().join(format!("xenon-scrcpy-server-{SERVER_VERSION}.jar"));
    let current = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if current != SERVER_JAR.len() as u64 {
        let tmp = path.with_extension("jar.tmp");
        std::fs::write(&tmp, SERVER_JAR)?;
        std::fs::rename(&tmp, &path)?;
    }
    Ok(path)
}

async fn adb(adb: &str, serial: &str, args: &[&str]) -> Result<String> {
    let output = timeout(
        Duration::from_secs(20),
        Command::new(adb)
            .arg("-s")
            .arg(serial)
            .args(args)
            .stdin(Stdio::null())
            .output(),
    )
    .await
    .context("adb timed out")??;
    if !output.status.success() {
        bail!(
            "adb {:?}: {}",
            args,
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Start scrcpy-server on the device and connect to its video and control sockets.
pub async fn start(adb_path: &str, serial: &str, max_size: u32) -> Result<Session> {
    let jar = host_jar()?;
    push(adb_path, serial, &jar).await?;

    // A per-session id gives each run its own abstract socket name on the device.
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH)?.subsec_nanos();
    let scid = format!("{:08x}", nanos & 0x7fff_ffff);

    let mut server = Command::new(adb_path)
        .args(["-s", serial, "shell"])
        .arg(format!("CLASSPATH={DEVICE_JAR}"))
        .args([
            "app_process",
            "/",
            "com.genymobile.scrcpy.Server",
            SERVER_VERSION,
        ])
        .arg(format!("scid={scid}"))
        .args(["tunnel_forward=true", "audio=false", "control=true"])
        .arg(format!("max_size={max_size}"))
        .args([
            "max_fps=60",
            "send_device_meta=false",
            "send_dummy_byte=true",
            "clipboard_autosync=false",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("starting scrcpy-server")?;
    if let Some(out) = server.stdout.take() {
        let serial = serial.to_string();
        tokio::spawn(async move {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                debug!(serial, "scrcpy: {line}");
            }
        });
    }

    let port: u16 = adb(
        adb_path,
        serial,
        &["forward", "tcp:0", &format!("localabstract:scrcpy_{scid}")],
    )
    .await?
    .parse()
    .context("reading the forwarded port")?;
    let forward = format!("tcp:{port}");

    // adb accepts the TCP connection before the server listens and then drops it, so readiness
    // is the dummy byte on the first (video) socket.
    let mut video = None;
    for _ in 0..80 {
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)).await {
            let mut dummy = [0u8; 1];
            if let Ok(Ok(_)) =
                timeout(Duration::from_millis(500), stream.read_exact(&mut dummy)).await
            {
                video = Some(stream);
                break;
            }
        }
        sleep(Duration::from_millis(100)).await;
    }
    let Some(mut video) = video else {
        let _ = adb(adb_path, serial, &["forward", "--remove", &forward]).await;
        bail!("scrcpy-server did not become ready");
    };
    // Sockets are assigned in connection order: video first, control second.
    let control = TcpStream::connect(("127.0.0.1", port)).await?;
    video.set_nodelay(true)?;
    control.set_nodelay(true)?;

    // Codec metadata: codec id, width, height (u32 big-endian each).
    let mut meta = [0u8; 12];
    timeout(Duration::from_secs(10), video.read_exact(&mut meta))
        .await
        .context("no video metadata")??;
    let width = u32::from_be_bytes(meta[4..8].try_into()?);
    let height = u32::from_be_bytes(meta[8..12].try_into()?);

    Ok(Session {
        video: Some(video),
        control: Some(control),
        width,
        height,
        serial: serial.to_string(),
        adb: adb_path.to_string(),
        forward,
        _server: server,
    })
}

async fn push(adb_path: &str, serial: &str, jar: &Path) -> Result<()> {
    let jar = jar.to_str().context("temp path is not UTF-8")?;
    adb(adb_path, serial, &["push", jar, DEVICE_JAR])
        .await
        .context("pushing scrcpy-server")?;
    Ok(())
}

/// Read one frame packet: 8-byte pts with flag bits, 4-byte length, payload.
/// Also used for the iOS capture helper, which writes the same layout.
pub async fn read_frame<R: tokio::io::AsyncRead + Unpin>(video: &mut R) -> Result<Frame> {
    let mut header = [0u8; 12];
    video
        .read_exact(&mut header)
        .await
        .context("video socket closed")?;
    let raw = u64::from_be_bytes(header[0..8].try_into()?);
    let len = u32::from_be_bytes(header[8..12].try_into()?) as usize;
    if len > 16 * 1024 * 1024 {
        bail!("implausible frame size {len}");
    }
    let mut data = vec![0u8; len];
    video.read_exact(&mut data).await?;
    Ok(Frame {
        config: raw >> 63 == 1,
        keyframe: (raw >> 62) & 1 == 1,
        pts_us: raw & ((1 << 62) - 1),
        data,
    })
}

pub fn touch(action: u8, x: i32, y: i32, width: u16, height: u16) -> Vec<u8> {
    let mut m = Vec::with_capacity(32);
    m.push(2); // inject touch event
    m.push(action);
    m.extend_from_slice(&(-2i64).to_be_bytes()); // scrcpy's generic finger pointer id
    m.extend_from_slice(&x.to_be_bytes());
    m.extend_from_slice(&y.to_be_bytes());
    m.extend_from_slice(&width.to_be_bytes());
    m.extend_from_slice(&height.to_be_bytes());
    let pressure: u16 = if action == ACTION_UP { 0 } else { 0xffff };
    m.extend_from_slice(&pressure.to_be_bytes());
    m.extend_from_slice(&0u32.to_be_bytes()); // action button
    m.extend_from_slice(&0u32.to_be_bytes()); // buttons
    m
}

/// Key down then key up.
pub fn key_press(keycode: u32) -> Vec<u8> {
    let mut m = Vec::with_capacity(28);
    for action in [ACTION_DOWN, ACTION_UP] {
        m.push(0); // inject keycode
        m.push(action);
        m.extend_from_slice(&keycode.to_be_bytes());
        m.extend_from_slice(&0u32.to_be_bytes()); // repeat
        m.extend_from_slice(&0u32.to_be_bytes()); // meta state
    }
    m
}

pub fn text(text: &str) -> Vec<u8> {
    let mut m = vec![1]; // inject text
    m.extend_from_slice(&(text.len() as u32).to_be_bytes());
    m.extend_from_slice(text.as_bytes());
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_control_messages_in_the_scrcpy_layout() {
        let t = touch(ACTION_MOVE, 100, 200, 576, 1280);
        assert_eq!(t.len(), 32);
        assert_eq!(&t[..2], &[2, ACTION_MOVE]);
        assert_eq!(&t[10..14], &100i32.to_be_bytes());
        assert_eq!(&t[18..20], &576u16.to_be_bytes());
        assert_eq!(&t[22..24], &[0xff, 0xff]);
        assert_eq!(&touch(ACTION_UP, 0, 0, 1, 1)[22..24], &[0, 0]);

        let k = key_press(3);
        assert_eq!(k.len(), 28);
        assert_eq!(&k[..6], &[0, ACTION_DOWN, 0, 0, 0, 3]);
        assert_eq!(&k[14..16], &[0, ACTION_UP]);

        assert_eq!(text("hi"), vec![1, 0, 0, 0, 2, b'h', b'i']);
    }

    #[test]
    fn the_embedded_jar_is_the_pinned_server() {
        // A zip file, not a placeholder.
        assert_eq!(&SERVER_JAR[..2], b"PK");
        assert_eq!(SERVER_JAR.len(), 71_200);
    }
}
