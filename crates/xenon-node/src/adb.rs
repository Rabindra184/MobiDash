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
use tokio::task::JoinSet;
use tokio::time::{sleep, sleep_until, timeout, Instant};
use tracing::{debug, info, warn};
use xenon_proto::{AudioCapability, DeviceType, Platform, ReportedDevice};

const ADB_TIMEOUT: Duration = Duration::from_secs(10);
/// When a usable device could not be described, it is tried again after this, doubling up to the
/// longest wait: `track-devices` says nothing more until something changes.
const DESCRIBE_RETRY_FIRST: Duration = Duration::from_secs(5);
const DESCRIBE_RETRY_MAX: Duration = Duration::from_secs(60);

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

/// Why a device in this `adb` state cannot be used yet, as the protocol's code. `device` is asked
/// only while its details have not been read.
fn not_ready_reason(state: &str) -> Option<&'static str> {
    match state {
        "unauthorized" => Some("unauthorized"),
        "offline" => Some("offline"),
        s if s.starts_with("no permissions") => Some("no_permissions"),
        "recovery" | "sideload" | "bootloader" | "rescue" => Some("recovery"),
        "authorizing" | "connecting" | "device" => Some("starting"),
        _ => None,
    }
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

/// Keep what a device was found to be.
fn learn(
    adb_path: &str,
    serial: &str,
    facts: Facts,
    known: &mut HashMap<String, Facts>,
    inventory: &Arc<watch::Sender<Vec<ReportedDevice>>>,
) {
    info!(serial, model = ?facts.model, os = facts.os_version, "device attached");
    known.insert(serial.to_string(), facts);
    // In the background: the device is re-stamped when the probe ends.
    crate::emulator_ca::spawn_attach_probe(adb_path, serial, inventory.clone());
}

/// The usable devices of `snapshot` whose details have not been read.
fn undescribed<'a>(
    snapshot: &'a [(String, String)],
    known: &'a HashMap<String, Facts>,
) -> impl Iterator<Item = &'a String> {
    snapshot
        .iter()
        .filter(|(serial, state)| state == "device" && !known.contains_key(serial))
        .map(|(serial, _)| serial)
}

fn to_inventory(
    snapshot: &[(String, String)],
    known: &HashMap<String, Facts>,
    probes: &Mutex<AudioProbes>,
) -> Vec<ReportedDevice> {
    let mut devices = Vec::new();
    for (serial, state) in snapshot {
        let facts = known.get(serial);
        // Ready only once adb can use it and we know what it is.
        let ready = state == "device" && facts.is_some();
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
            ready,
            not_ready_reason: (!ready)
                .then(|| not_ready_reason(state))
                .flatten()
                .map(String::from),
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

/// Report `snapshot` as it is now known, probing the audio of devices that became ready.
fn publish(
    adb_path: &str,
    snapshot: &[(String, String)],
    known: &HashMap<String, Facts>,
    probes: &Arc<Mutex<AudioProbes>>,
    inventory: &Arc<watch::Sender<Vec<ReportedDevice>>>,
    probe_audio: bool,
) {
    let devices = to_inventory(snapshot, known, probes);
    debug!(count = devices.len(), "adb snapshot");
    if probe_audio {
        for d in devices.iter().filter(|d| d.ready) {
            spawn_probe(adb_path, &d.udid, probes, inventory);
        }
    }
    inventory.send_if_modified(|current| {
        let changed = *current != devices;
        *current = devices;
        changed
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
                // What adb said last. A usable device that could not be described is tried again
                // on the side, so that a phone that hangs never delays adb's next list.
                let mut last: Vec<(String, String)> = Vec::new();
                let mut retry = DESCRIBE_RETRY_FIRST;
                let mut retry_at: Option<Instant> = None;
                let mut retrying = JoinSet::new();
                loop {
                    // `read` and `join_next` are cancel safe: the other branches lose nothing.
                    tokio::select! {
                        read = stdout.read(&mut chunk) => {
                            let n = match read {
                                Ok(0) | Err(_) => break,
                                Ok(n) => n,
                            };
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
                                // Only devices that just became usable are described here: one
                                // that failed already is left to the retry.
                                let new: Vec<String> = undescribed(&snapshot, &known)
                                    .filter(|serial| {
                                        !last.iter().any(|(s, state)| s == *serial && state == "device")
                                    })
                                    .cloned()
                                    .collect();
                                for serial in new {
                                    match describe(&adb_path, &serial).await {
                                        Some(facts) => {
                                            learn(&adb_path, &serial, facts, &mut known, &inventory)
                                        }
                                        None => {
                                            warn!(serial, "device attached but could not be described yet");
                                            retry = DESCRIBE_RETRY_FIRST;
                                            retry_at = Some(Instant::now() + retry);
                                        }
                                    }
                                }
                                publish(&adb_path, &snapshot, &known, &probes, &inventory, probe_audio);
                                last = snapshot;
                            }
                        }
                        _ = sleep_until(retry_at.unwrap_or_else(Instant::now)),
                            if retry_at.is_some() && retrying.is_empty() =>
                        {
                            for serial in undescribed(&last, &known) {
                                let (adb_path, serial) = (adb_path.clone(), serial.clone());
                                retrying.spawn(async move {
                                    let facts = describe(&adb_path, &serial).await;
                                    (serial, facts)
                                });
                            }
                            retry = (retry * 2).min(DESCRIBE_RETRY_MAX);
                            retry_at = None;
                        }
                        Some(done) = retrying.join_next() => {
                            match done {
                                // It may have left, or been described, while this ran.
                                Ok((serial, Some(facts)))
                                    if undescribed(&last, &known).any(|s| *s == serial) =>
                                {
                                    learn(&adb_path, &serial, facts, &mut known, &inventory);
                                    publish(&adb_path, &last, &known, &probes, &inventory, probe_audio);
                                }
                                Ok((serial, None)) => debug!(serial, "still could not be described"),
                                _ => {}
                            }
                        }
                    }
                    if undescribed(&last, &known).next().is_none() {
                        retry_at = None;
                        retry = DESCRIBE_RETRY_FIRST;
                    } else if retry_at.is_none() && retrying.is_empty() {
                        retry_at = Some(Instant::now() + retry);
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
    use super::{discover, not_ready_reason, parse_frames};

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

    #[test]
    fn names_why_adb_cannot_use_a_device() {
        let reason = |state| not_ready_reason(state);
        assert_eq!(reason("unauthorized"), Some("unauthorized"));
        assert_eq!(reason("offline"), Some("offline"));
        assert_eq!(
            reason("no permissions (user in plugdev group); see [http://x]"),
            Some("no_permissions")
        );
        for state in ["recovery", "sideload", "bootloader", "rescue"] {
            assert_eq!(reason(state), Some("recovery"));
        }
        // `device` reaches here only while its details have not been read.
        for state in ["authorizing", "connecting", "device"] {
            assert_eq!(reason(state), Some("starting"));
        }
        assert_eq!(reason("something new"), None);
    }

    /// A device whose details could not be read is tried again, though adb says nothing more.
    #[cfg(unix)]
    #[tokio::test]
    async fn describes_a_device_again_after_a_failed_read() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("xenon-adb-retry-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tried = dir.join("tried");
        let _ = std::fs::remove_file(&tried);
        let script = dir.join("adb");
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\n\
                 if [ \"$1\" = track-devices ]; then printf '000dFAKE1\\tdevice\\n'; exec sleep 60; fi\n\
                 if [ \"$5\" = ro.build.version.release ] && [ ! -f '{tried}' ]; then touch '{tried}'; exit 1; fi\n\
                 echo 14\n",
                tried = tried.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let (tx, mut rx) = tokio::sync::watch::channel(Vec::new());
        let task = tokio::spawn(discover(script.display().to_string(), tx, false));
        let first = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            rx.wait_for(|d| !d.is_empty()),
        )
        .await
        .expect("listed")
        .unwrap()
        .clone();
        assert!(!first[0].ready);
        assert_eq!(first[0].not_ready_reason.as_deref(), Some("starting"));
        let ready = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            rx.wait_for(|d| d.first().is_some_and(|d| d.ready)),
        )
        .await
        .expect("described on a later try")
        .unwrap()
        .clone();
        assert_eq!(ready[0].os_version, "14");
        assert_eq!(ready[0].not_ready_reason, None);
        task.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A phone that hangs is retried on the side: adb's next list is still read at once.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_hanging_description_does_not_delay_other_devices() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("xenon-adb-hang-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tried = dir.join("tried");
        let _ = std::fs::remove_file(&tried);
        let script = dir.join("adb");
        // FAKE1 fails at once, then hangs. A second phone appears while the retry hangs.
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\n\
                 if [ \"$1\" = track-devices ]; then printf '000dFAKE1\\tdevice\\n'; sleep 7; \
                 printf '001bFAKE1\\tdevice\\nFAKE2\\toffline\\n'; exec sleep 60; fi\n\
                 if [ ! -f '{tried}' ]; then touch '{tried}'; exit 1; fi\n\
                 exec sleep 30\n",
                tried = tried.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let (tx, mut rx) = tokio::sync::watch::channel(Vec::new());
        let task = tokio::spawn(discover(script.display().to_string(), tx, false));
        let spawned = std::time::Instant::now();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            rx.wait_for(|d| d.len() == 1),
        )
        .await
        .expect("the first phone is listed")
        .unwrap();
        println!("first listed after {:?}", spawned.elapsed());
        // Measured from the first list, so a slow first start of the script does not count.
        let started = std::time::Instant::now();
        tokio::time::timeout(
            std::time::Duration::from_secs(25),
            rx.wait_for(|d| d.len() == 2),
        )
        .await
        .expect("the second phone is listed")
        .unwrap();
        // The retry starts 5 s after the first list and hangs until 15 s after it.
        println!("second listed {:?} after the first", started.elapsed());
        assert!(
            started.elapsed() < std::time::Duration::from_secs(11),
            "listed after {:?}",
            started.elapsed()
        );
        task.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
