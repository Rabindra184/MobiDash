//! Android device discovery through `adb track-devices`.

use crate::audio::android as audio;
use crate::process_tree::ProcessTree;
use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::watch;
use tokio::time::{sleep, timeout};
use tracing::{debug, info, warn};
use xenon_proto::{AudioCapability, DeviceType, Platform, ReportedDevice};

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
    manufacturer: Option<String>,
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
    // Which ABIs the agent's shaper must be built for here (ADR-0049); kept Node-side.
    let abilist = getprop("ro.product.cpu.abilist").await.unwrap_or_default();
    crate::vpn_shaping::note_device(serial, &os_version, &abilist);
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
        manufacturer,
        name,
    })
}

/// True when adb can talk to the device right now.
pub async fn is_ready(adb_path: &str, serial: &str) -> bool {
    adb(adb_path, &["-s", serial, "get-state"]).await.as_deref() == Some("device")
}

/// Audio capabilities probed per attached device (ADR-0017), and the probes still running.
#[derive(Default)]
struct AudioProbes {
    done: HashMap<String, AudioCapability>,
    running: HashSet<String>,
}

async fn to_inventory(
    adb_path: &str,
    snapshot: &[(String, String)],
    known: &mut HashMap<String, Facts>,
    probes: &Mutex<AudioProbes>,
    inventory: &Arc<watch::Sender<Vec<ReportedDevice>>>,
) -> Vec<ReportedDevice> {
    let mut devices = Vec::new();
    for (serial, state) in snapshot {
        let usable = state == "device";
        if usable && !known.contains_key(serial) {
            match describe(adb_path, serial).await {
                Some(facts) => {
                    info!(serial, model = ?facts.model, os = facts.os_version, "device attached");
                    known.insert(serial.clone(), facts);
                    // In the background: the device is re-stamped when the probe ends.
                    crate::emulator_ca::spawn_attach_probe(adb_path, serial, inventory.clone());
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
            manufacturer: facts.and_then(|f| f.manufacturer.clone()),
            name: facts.and_then(|f| f.name.clone()),
            device_type: Some(if serial.starts_with("emulator-") {
                DeviceType::Emulator
            } else {
                DeviceType::Real
            }),
            // Ready only once adb can use it and we know what it is.
            ready: usable && facts.is_some(),
            audio: probes.lock().unwrap().done.get(serial).cloned(),
            capabilities: None,
        });
    }
    devices.sort_by(|a, b| a.udid.cmp(&b.udid));
    devices
}

/// Probe a newly attached device's audio capture in the background, then fill it into the
/// inventory. Probing takes a few seconds, so the device is reported (and usable) before it ends.
fn spawn_probe(
    adb_path: &str,
    serial: &str,
    probes: &Arc<Mutex<AudioProbes>>,
    inventory: &Arc<watch::Sender<Vec<ReportedDevice>>>,
) {
    {
        let mut p = probes.lock().unwrap();
        if p.done.contains_key(serial) || !p.running.insert(serial.to_string()) {
            return;
        }
    }
    let (adb_path, serial) = (adb_path.to_string(), serial.to_string());
    let (probes, inventory) = (probes.clone(), inventory.clone());
    tokio::spawn(async move {
        let capability = audio::probe(&adb_path, &serial).await;
        info!(serial, capture = ?capability.capture, reason = ?capability.reason, "audio probed");
        {
            let mut p = probes.lock().unwrap();
            p.running.remove(&serial);
            p.done.insert(serial.clone(), capability.clone());
        }
        inventory.send_if_modified(
            |devices| match devices.iter_mut().find(|d| d.udid == serial) {
                Some(device) if device.audio.as_ref() != Some(&capability) => {
                    device.audio = Some(capability);
                    true
                }
                _ => false,
            },
        );
    });
}

/// Keep `inventory` equal to the Android devices adb can see, for as long as the Node runs.
/// With `probe_audio`, each device's audio capture is probed once per attach.
pub async fn discover(
    adb_path: String,
    inventory: watch::Sender<Vec<ReportedDevice>>,
    probe_audio: bool,
) {
    let inventory = Arc::new(inventory);
    let probes = Arc::new(Mutex::new(AudioProbes::default()));
    let mut known: HashMap<String, Facts> = HashMap::new();
    loop {
        let mut command = Command::new(&adb_path);
        command
            .arg("track-devices")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        // A tree, not kill_on_drop: a Node killed outright left `adb track-devices` running, one
        // more each time; orphans from a day earlier were still there.
        match ProcessTree::spawn(command, Duration::from_secs(1)) {
            Ok(mut tracker) => {
                let mut stdout = tracker.take_stdout().expect("stdout is piped");
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    match stdout.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            for snapshot in parse_frames(&mut buf) {
                                let seen: Vec<&String> = snapshot.iter().map(|(s, _)| s).collect();
                                known.retain(|serial, _| {
                                    let keep = seen.contains(&serial);
                                    if !keep {
                                        crate::emulator_ca::forget(serial);
                                        crate::vpn_shaping::forget_device(serial);
                                    }
                                    keep
                                });
                                // A device that left is probed again when it comes back.
                                probes
                                    .lock()
                                    .unwrap()
                                    .done
                                    .retain(|serial, _| seen.contains(&serial));
                                let devices = to_inventory(
                                    &adb_path, &snapshot, &mut known, &probes, &inventory,
                                )
                                .await;
                                debug!(count = devices.len(), "adb snapshot");
                                if probe_audio {
                                    for d in devices.iter().filter(|d| d.ready) {
                                        spawn_probe(&adb_path, &d.udid, &probes, &inventory);
                                    }
                                }
                                inventory.send_if_modified(|current| {
                                    let changed = *current != devices;
                                    *current = devices;
                                    changed
                                });
                            }
                        }
                    }
                }
                tracker.stop().await;
                warn!("adb track-devices exited; restarting");
            }
            Err(e) => warn!(error = %e, adb = adb_path, "could not run adb"),
        }
        // Without adb nothing is reachable until it comes back.
        known.clear();
        probes.lock().unwrap().done.clear();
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
