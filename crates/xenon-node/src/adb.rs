//! Android device discovery through `adb track-devices`.

use std::collections::HashMap;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::watch;
use tokio::time::{sleep, timeout};
use tracing::{debug, info, warn};
use xenon_proto::{DeviceType, Platform, ReportedDevice};

const ADB_TIMEOUT: Duration = Duration::from_secs(10);

/// One `adb track-devices` frame: 4 hex digits of length, then `serial\tstate\n` lines.
/// Consumes complete frames from `buf` and leaves any partial one in place.
pub fn parse_frames(buf: &mut Vec<u8>) -> Vec<Vec<(String, String)>> {
    let mut snapshots = Vec::new();
    while buf.len() >= 4 {
        let Some(len) = std::str::from_utf8(&buf[..4])
            .ok()
            .and_then(|s| usize::from_str_radix(s, 16).ok())
        else {
            // Not the framing we expect: drop it and wait for the next frame.
            buf.clear();
            break;
        };
        if buf.len() < 4 + len {
            break;
        }
        let payload = String::from_utf8_lossy(&buf[4..4 + len]).into_owned();
        buf.drain(..4 + len);
        snapshots.push(
            payload
                .lines()
                .filter_map(|line| {
                    let (serial, state) = line.split_once('\t')?;
                    Some((serial.to_string(), state.trim().to_string()))
                })
                .collect(),
        );
    }
    snapshots
}

#[derive(Debug, Clone)]
struct Facts {
    os_version: String,
    model: Option<String>,
    name: Option<String>,
}

async fn adb(adb: &str, args: &[&str]) -> Option<String> {
    let output = timeout(
        ADB_TIMEOUT,
        Command::new(adb).args(args).stdin(Stdio::null()).output(),
    )
    .await
    .ok()?
    .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

async fn describe(adb_path: &str, serial: &str) -> Option<Facts> {
    let getprop = |prop: &'static str| {
        let serial = serial.to_string();
        let adb_path = adb_path.to_string();
        async move { adb(&adb_path, &["-s", &serial, "shell", "getprop", prop]).await }
    };
    let os_version = getprop("ro.build.version.release").await?;
    let model = getprop("ro.product.model").await.filter(|s| !s.is_empty());
    let manufacturer = getprop("ro.product.manufacturer")
        .await
        .filter(|s| !s.is_empty());
    let name = match (&manufacturer, &model) {
        (Some(m), Some(model)) => Some(format!("{m} {model}")),
        _ => model.clone(),
    };
    Some(Facts {
        os_version,
        model,
        name,
    })
}

/// True when adb can talk to the device right now.
pub async fn is_ready(adb_path: &str, serial: &str) -> bool {
    adb(adb_path, &["-s", serial, "get-state"]).await.as_deref() == Some("device")
}

async fn to_inventory(
    adb_path: &str,
    snapshot: &[(String, String)],
    known: &mut HashMap<String, Facts>,
) -> Vec<ReportedDevice> {
    let mut devices = Vec::new();
    for (serial, state) in snapshot {
        let usable = state == "device";
        if usable && !known.contains_key(serial) {
            match describe(adb_path, serial).await {
                Some(facts) => {
                    info!(serial, model = ?facts.model, os = facts.os_version, "device attached");
                    known.insert(serial.clone(), facts);
                }
                None => warn!(serial, "device attached but could not be described yet"),
            }
        }
        let facts = known.get(serial);
        devices.push(ReportedDevice {
            udid: serial.clone(),
            platform: Platform::Android,
            os_version: facts.map(|f| f.os_version.clone()).unwrap_or_default(),
            model: facts.and_then(|f| f.model.clone()),
            name: facts.and_then(|f| f.name.clone()),
            device_type: Some(if serial.starts_with("emulator-") {
                DeviceType::Emulator
            } else {
                DeviceType::Real
            }),
            // Ready only once adb can use it and we know what it is.
            ready: usable && facts.is_some(),
            capabilities: None,
        });
    }
    devices.sort_by(|a, b| a.udid.cmp(&b.udid));
    devices
}

/// Keep `inventory` equal to the Android devices adb can see, for as long as the Node runs.
pub async fn discover(adb_path: String, inventory: watch::Sender<Vec<ReportedDevice>>) {
    let mut known: HashMap<String, Facts> = HashMap::new();
    loop {
        match Command::new(&adb_path)
            .arg("track-devices")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(mut child) => {
                let mut stdout = child.stdout.take().expect("stdout is piped");
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    match stdout.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            for snapshot in parse_frames(&mut buf) {
                                let seen: Vec<&String> = snapshot.iter().map(|(s, _)| s).collect();
                                known.retain(|serial, _| seen.contains(&serial));
                                let devices = to_inventory(&adb_path, &snapshot, &mut known).await;
                                debug!(count = devices.len(), "adb snapshot");
                                inventory.send_if_modified(|current| {
                                    let changed = *current != devices;
                                    *current = devices;
                                    changed
                                });
                            }
                        }
                    }
                }
                warn!("adb track-devices exited; restarting");
            }
            Err(e) => warn!(error = %e, adb = adb_path, "could not run adb"),
        }
        // Without adb nothing is reachable until it comes back.
        known.clear();
        inventory.send_if_modified(|current| !std::mem::take(current).is_empty());
        sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::parse_frames;

    #[test]
    fn parses_complete_frames_and_keeps_a_partial_one() {
        let mut buf =
            b"0034381103b720057ece\tdevice\n48241FDAS000BM\tunauthorized\n0000001".to_vec();
        let snapshots = parse_frames(&mut buf);
        assert_eq!(snapshots.len(), 2);
        assert_eq!(
            snapshots[0],
            vec![
                ("381103b720057ece".to_string(), "device".to_string()),
                ("48241FDAS000BM".to_string(), "unauthorized".to_string()),
            ]
        );
        assert!(snapshots[1].is_empty(), "0000 is an empty device list");
        assert_eq!(buf, b"001");
        buf.extend_from_slice(b"6emulator-5554\toffline\n");
        assert_eq!(
            parse_frames(&mut buf),
            vec![vec![("emulator-5554".to_string(), "offline".to_string())]]
        );
        assert!(buf.is_empty());
    }

    #[test]
    fn drops_garbage_instead_of_looping() {
        let mut buf = b"zzzzjunk".to_vec();
        assert!(parse_frames(&mut buf).is_empty());
        assert!(buf.is_empty());
    }
}
