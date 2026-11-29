//! Live device logs (docs/adr/0029). `device.logs.open` starts reading the device's log, filters
//! it here, and sends it to the Hub over a log channel the Node opens
//! (`/ws/nodes/logs/{stream_id}`), until `device.logs.close`, the end of the lease it was opened
//! under, a newer lease, a cleanup, or the loss of the Hub connection. Android reads `adb logcat`;
//! an iPhone the syslog relay (`idevicesyslog`, over lockdown, never `devicectl`: ADR-0006). The
//! session's `device_log` artifact (`evidence.rs`) is a reader of its own: closing a live view
//! never touches it.

use crate::device_config::shell;
use crate::tls::HubTls;
use anyhow::{anyhow, Context, Result};
use chrono::DateTime;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::Command as Process;
use tokio::sync::mpsc::{self, error::TryRecvError, error::TrySendError};
use tokio::task::AbortHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tracing::{info, warn};
use xenon_proto::{Command, CommandResult, LogBatch, LogRecord, Platform};

/// Live views one device may have at once.
pub const MAX_PER_DEVICE: usize = 4;
/// Records sent per frame and how often: 2000 records a second at most. An iPhone's unfiltered
/// syslog runs at about 1 MB/s; what does not fit is dropped and counted, never queued without
/// bound.
const SEND_EVERY: Duration = Duration::from_millis(200);
const PER_FRAME: usize = 400;
const QUEUE: usize = 4000;
const MAX_MESSAGE_BYTES: usize = 8192;
/// Lines of Android's buffer read back for a view of the lease whose grant cleared it.
const TAIL_LINES: usize = 1000;
/// The least time between two process listings, which a pid not seen before triggers.
const PID_REFRESH: Duration = Duration::from_millis(250);
const MAX_CONTAINS: usize = 200;
const MAX_PROCESS: usize = 128;

/// What a live view lets through, checked here so a quiet filter costs the Hub nothing.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Filter {
    /// Rank of the lowest level shown (V = 0 … F = 5).
    pub min_level: u8,
    /// An Android package or iOS process name; on Android its `:name` processes too.
    pub process: Option<String>,
    /// Lowercase text the tag or message must contain.
    pub contains: Option<String>,
}

/// The rank of a level letter; anything else counts as Info.
pub fn rank(level: &str) -> u8 {
    match level {
        "V" => 0,
        "D" => 1,
        "I" => 2,
        "W" => 3,
        "E" => 4,
        "F" => 5,
        _ => 2,
    }
}

impl Filter {
    pub fn parse(params: &Map<String, Value>) -> Result<Filter, String> {
        let text = |name: &str| -> Result<Option<String>, String> {
            match params.get(name) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(s)) if s.trim().is_empty() => Ok(None),
                Some(Value::String(s)) => Ok(Some(s.trim().to_string())),
                Some(_) => Err(format!("{name} must be a string")),
            }
        };
        let min_level = match text("min_level")? {
            None => 0,
            Some(l) if ["V", "D", "I", "W", "E", "F"].contains(&l.as_str()) => rank(&l),
            Some(_) => return Err("min_level must be one of V, D, I, W, E, F".into()),
        };
        let process = text("process")?;
        if let Some(p) = &process {
            let ok = p.len() <= MAX_PROCESS
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._:-+ ".contains(c));
            if !ok {
                return Err("process must be a package or process name".into());
            }
        }
        let contains = text("contains")?;
        if contains
            .as_ref()
            .is_some_and(|c| c.chars().count() > MAX_CONTAINS)
        {
            return Err(format!("contains is longer than {MAX_CONTAINS} characters"));
        }
        Ok(Filter {
            min_level,
            process,
            contains: contains.map(|c| c.to_lowercase()),
        })
    }

    pub fn admits(&self, record: &LogRecord) -> bool {
        if rank(&record.level) < self.min_level {
            return false;
        }
        if let Some(want) = &self.process {
            let Some(process) = &record.process else {
                return false;
            };
            let own = process == want
                || process
                    .strip_prefix(want.as_str())
                    .is_some_and(|rest| rest.starts_with(':'));
            if !own {
                return false;
            }
        }
        if let Some(text) = &self.contains {
            if !record.message.to_lowercase().contains(text)
                && !record.tag.to_lowercase().contains(text)
            {
                return false;
            }
        }
        true
    }
}

/// The next whitespace-separated token of `rest`, which moves past it.
fn token<'a>(rest: &mut &'a str) -> &'a str {
    let s = rest.trim_start();
    let end = s.find(char::is_whitespace).unwrap_or(s.len());
    let (t, r) = s.split_at(end);
    *rest = r;
    t
}

fn clip(mut text: String) -> String {
    if text.len() > MAX_MESSAGE_BYTES {
        let mut end = MAX_MESSAGE_BYTES;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    text
}

/// One line of `adb logcat -v threadtime -v year -v UTC`:
/// `2026-11-26 02:04:13.632 +0000  2550  2550 I io_stats: message`.
pub fn parse_logcat(line: &str) -> Option<LogRecord> {
    let mut rest = line;
    let date = token(&mut rest);
    let time = token(&mut rest);
    let zone = token(&mut rest);
    let ts = DateTime::parse_from_str(&format!("{date} {time} {zone}"), "%Y-%m-%d %H:%M:%S%.f %z")
        .ok()?
        .timestamp_millis();
    let pid: u32 = token(&mut rest).parse().ok()?;
    let _tid: u32 = token(&mut rest).parse().ok()?;
    let level = match token(&mut rest) {
        l @ ("V" | "D" | "I" | "W" | "E" | "F") => l.to_string(),
        // Assert: as bad as fatal.
        "A" => "F".to_string(),
        _ => return None,
    };
    // The tag is padded before its colon: `Tag     : message`.
    let body = rest.strip_prefix(' ').unwrap_or(rest);
    let (tag, message) = match body.find(": ") {
        Some(i) => (&body[..i], &body[i + 2..]),
        None => (body.strip_suffix(':').unwrap_or(body), ""),
    };
    Some(LogRecord {
        ts,
        level,
        tag: tag.trim().to_string(),
        pid,
        process: None,
        message: clip(message.to_string()),
    })
}

/// One line of `idevicesyslog --no-colors`:
/// `Nov 26 07:29:15 backboardd(CoreBrightness)[76] <Notice>: message` (older versions put the
/// device name before the process). The time is the phone's local time to the second with no
/// year, so the record carries `now_ms`, when the Node read it.
pub fn parse_syslog(line: &str, now_ms: i64) -> Option<LogRecord> {
    let close = line.find("] <")?;
    let header = &line[..close];
    let after = &line[close + 3..];
    let end = after.find(">:")?;
    let level = match after[..end].to_ascii_lowercase().as_str() {
        "debug" => "D",
        "info" | "notice" => "I",
        "warning" => "W",
        "error" => "E",
        "fault" | "critical" | "alert" | "emergency" => "F",
        _ => return None,
    };
    let message = after[end + 2..]
        .strip_prefix(' ')
        .unwrap_or(&after[end + 2..]);
    let open = header.rfind('[')?;
    let pid: u32 = header[open + 1..].parse().ok()?;
    let who = header[..open].rsplit(' ').next()?;
    let (process, image) = match who.find('(') {
        Some(i) => (&who[..i], who[i + 1..].strip_suffix(')').unwrap_or("")),
        None => (who, ""),
    };
    if process.is_empty() {
        return None;
    }
    Some(LogRecord {
        ts: now_ms,
        level: level.to_string(),
        tag: if image.is_empty() { process } else { image }.to_string(),
        pid,
        process: Some(process.to_string()),
        message: clip(message.to_string()),
    })
}

/// One line of a simulator's `log stream --style compact` (docs/adr/0039):
/// `2026-11-27 14:01:29.458 Df assetsd[74538:2cef50a] [com.apple.xpc:connection] message`. The
/// time is the Mac's local time, which is the simulator's clock.
pub fn parse_simlog(line: &str) -> Option<LogRecord> {
    let mut rest = line;
    let date = token(&mut rest);
    let time = token(&mut rest);
    let naive =
        chrono::NaiveDateTime::parse_from_str(&format!("{date} {time}"), "%Y-%m-%d %H:%M:%S%.f")
            .ok()?;
    let ts = naive
        .and_local_timezone(chrono::Local)
        .earliest()?
        .timestamp_millis();
    let level = match token(&mut rest) {
        "Db" => "D",
        "Df" | "I" => "I",
        "E" => "E",
        "F" | "A" => "F",
        _ => return None,
    };
    let who = token(&mut rest);
    let open = who.rfind('[')?;
    let process = &who[..open];
    let pid: u32 = who[open + 1..].split(':').next()?.parse().ok()?;
    if process.is_empty() {
        return None;
    }
    let body = rest.trim_start();
    // `[subsystem:category]` or `(Library)` names where the line came from, as a tag.
    let (tag, message) = match body.chars().next() {
        Some('[') => match body.find("] ") {
            Some(i) => (&body[1..i], &body[i + 2..]),
            None => (process, body),
        },
        Some('(') => match body.find(") ") {
            Some(i) => (&body[1..i], &body[i + 2..]),
            None => (process, body),
        },
        _ => (process, body),
    };
    Some(LogRecord {
        ts,
        level: level.to_string(),
        tag: tag.to_string(),
        pid,
        process: Some(process.to_string()),
        message: clip(message.to_string()),
    })
}

/// `ps -A -o PID,NAME` as a pid → process name map.
pub fn parse_ps(output: &str) -> HashMap<u32, String> {
    output
        .lines()
        .filter_map(|line| {
            let mut rest = line;
            let pid = token(&mut rest).parse().ok()?;
            let name = rest.trim();
            (!name.is_empty()).then(|| (pid, name.to_string()))
        })
        .collect()
}

/// Android process names by pid. A pid not seen before lists the processes again at once (at
/// most every `PID_REFRESH`), so an app that crashes right after it starts is still named; a pid
/// the listing did not have is not asked about again.
struct PidNames {
    adb: String,
    udid: String,
    names: HashMap<u32, String>,
    unknown: std::collections::HashSet<u32>,
    listed: Option<Instant>,
}

impl PidNames {
    async fn name(&mut self, pid: u32) -> Option<String> {
        if pid == 0 {
            return None;
        }
        if let Some(name) = self.names.get(&pid) {
            return Some(name.clone());
        }
        if self.unknown.contains(&pid) {
            return None;
        }
        if let Some(at) = self.listed {
            let wait = PID_REFRESH.saturating_sub(at.elapsed());
            if !wait.is_zero() {
                tokio::time::sleep(wait).await;
            }
        }
        self.listed = Some(Instant::now());
        if let Ok(out) = shell(&self.adb, &self.udid, "ps -A -o PID,NAME").await {
            self.names.extend(parse_ps(&out));
        }
        let name = self.names.get(&pid).cloned();
        if name.is_none() {
            self.unknown.insert(pid);
        }
        name
    }
}

/// The grant clears (`adb logcat -c`) still running, per device. A logcat reader that attaches
/// while one runs can stay silent for its whole life (seen on a Galaxy S9, Android 10, when the
/// clear took about 3 s and then failed), so the session's device log waits for the clear first.
#[derive(Debug, Default)]
pub struct LogClears {
    running: Mutex<HashMap<String, (u64, tokio::sync::watch::Receiver<()>)>>,
    next: AtomicU64,
}

/// One grant clear in flight; dropping it lets the device's readers start.
pub struct ClearInFlight {
    clears: Arc<LogClears>,
    udid: String,
    id: u64,
    _done: tokio::sync::watch::Sender<()>,
}

impl Drop for ClearInFlight {
    fn drop(&mut self) {
        let mut running = self.clears.running.lock().unwrap();
        // Only this clear's own entry: a newer grant's clear may have replaced it.
        if running.get(&self.udid).map(|(id, _)| *id) == Some(self.id) {
            running.remove(&self.udid);
        }
    }
}

impl LogClears {
    /// Mark a clear of `udid` as running until the returned value is dropped. Called before the
    /// grant is answered, so no session of the lease can start reading before it is marked.
    pub fn begin(self: &Arc<Self>, udid: &str) -> ClearInFlight {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (done, waiter) = tokio::sync::watch::channel(());
        self.running
            .lock()
            .unwrap()
            .insert(udid.to_string(), (id, waiter));
        ClearInFlight {
            clears: self.clone(),
            udid: udid.to_string(),
            id,
            _done: done,
        }
    }

    /// Wait for the device's running clear, if any, but never longer than `limit`: a hung clear
    /// must not hold up a session's start for long. Whether the clear was over in time.
    pub async fn settled(&self, udid: &str, limit: Duration) -> bool {
        let waiter = self
            .running
            .lock()
            .unwrap()
            .get(udid)
            .map(|(_, w)| w.clone());
        let Some(mut waiter) = waiter else {
            return true;
        };
        // The sender is never sent on: `changed` returns (with an error) once it is dropped.
        tokio::time::timeout(limit, waiter.changed()).await.is_ok()
    }
}

struct Running {
    udid: String,
    /// The token of the lease the view was opened under.
    token: u64,
    task: AbortHandle,
}

pub struct LiveLogs {
    adb: String,
    idevicesyslog: String,
    /// e.g. ws://hub:4723/ws/nodes/logs/
    logs_base: String,
    tls: HubTls,
    identity: Mutex<Option<(String, String)>>,
    running: Arc<Mutex<HashMap<String, Running>>>,
    /// Android devices whose log buffer was cleared when this lease (token) was granted: only
    /// their views read the buffer back, so no view sees an earlier lease's lines.
    cleared: Mutex<HashMap<String, u64>>,
    clears: Arc<LogClears>,
}

/// The log channel prefix on the same Hub as the Node endpoint.
pub fn logs_base(hub_url: &str) -> String {
    crate::stream::media_base(hub_url).replace(
        xenon_proto::NODE_MEDIA_WS_PREFIX,
        xenon_proto::NODE_LOGS_WS_PREFIX,
    )
}

fn valid_stream_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

impl LiveLogs {
    pub fn new(adb: &str, hub_url: &str, tls: HubTls) -> Self {
        LiveLogs {
            adb: adb.to_string(),
            idevicesyslog: std::env::var("XENON_IDEVICESYSLOG")
                .unwrap_or_else(|_| "idevicesyslog".into()),
            logs_base: logs_base(hub_url),
            tls,
            identity: Mutex::new(None),
            running: Arc::default(),
            cleared: Mutex::default(),
            clears: Arc::default(),
        }
    }

    /// Share the record of running grant clears with the session device logs (`evidence.rs`).
    pub fn with_clears(mut self, clears: Arc<LogClears>) -> Self {
        self.clears = clears;
        self
    }

    /// Mark a grant clear of `udid` as running; pass it to `clear_for_grant`.
    pub fn begin_clear(&self, udid: &str) -> ClearInFlight {
        self.clears.begin(udid)
    }

    /// At a grant: clear an Android device's log buffer, so what is in it from now on belongs to
    /// this lease. Without that, this lease's views start at the newest line. Clocks are never
    /// compared: the phone's, the Node's and the Hub's may all differ (and a session may set the
    /// phone's).
    /// `in_flight` (from `begin_clear`) is released once the clear is over.
    pub async fn clear_for_grant(
        &self,
        platform: Option<Platform>,
        udid: &str,
        token: u64,
        in_flight: ClearInFlight,
    ) {
        let _in_flight = in_flight;
        self.cleared.lock().unwrap().remove(udid);
        if platform != Some(Platform::Android) {
            return;
        }
        let cleared = crate::device_config::run_tool(
            &self.adb,
            &["-s", udid, "logcat", "-c"],
            Duration::from_secs(5),
        )
        .await;
        match cleared {
            Ok(_) => {
                self.cleared.lock().unwrap().insert(udid.to_string(), token);
            }
            Err(e) => {
                warn!(device = udid, error = %e, "log buffer not cleared; live logs start from now")
            }
        }
    }

    /// Whether a view under `token` may read the device's buffer back.
    pub fn replays(&self, udid: &str, token: u64) -> bool {
        self.cleared.lock().unwrap().get(udid) == Some(&token)
    }

    /// The credential the log channel authenticates with; set once the Hub welcomes the Node.
    pub fn set_identity(&self, node_id: &str, credential: &str) {
        *self.identity.lock().unwrap() = Some((node_id.to_string(), credential.to_string()));
    }

    /// The program and arguments that read the device's log.
    pub fn source(
        &self,
        platform: Platform,
        udid: &str,
        filter: &Filter,
        replay: bool,
    ) -> (String, Vec<String>) {
        match platform {
            Platform::Android => {
                // The buffer back only when this lease's grant cleared it; else from the newest
                // line on.
                let tail = if replay { TAIL_LINES } else { 1 };
                let args = [
                    "-s",
                    udid,
                    "logcat",
                    "-v",
                    "threadtime",
                    "-v",
                    "year",
                    "-v",
                    "UTC",
                    "-T",
                ]
                .iter()
                .map(|s| s.to_string())
                .chain([tail.to_string()])
                .collect();
                (self.adb.clone(), args)
            }
            Platform::Ios if crate::simulator::is_simulator(udid) => (
                "xcrun".to_string(),
                crate::simulator::log_stream_args(udid, filter.process.as_deref()),
            ),
            Platform::Ios => {
                let mut args: Vec<String> = ["-u", udid, "--no-colors"]
                    .iter()
                    .map(|s| s.to_string())
                    .collect();
                // At the source: the unfiltered relay is the firehose.
                if let Some(p) = &filter.process {
                    args.extend(["-p".to_string(), p.clone()]);
                }
                (self.idevicesyslog.clone(), args)
            }
        }
    }

    pub async fn open(&self, command: &Command, platform: Option<Platform>) -> CommandResult {
        let id = &command.command_id;
        let udid = command.device_udid.clone();
        let Some(stream_id) = command
            .params
            .get("stream_id")
            .and_then(Value::as_str)
            .filter(|s| valid_stream_id(s))
            .map(String::from)
        else {
            return CommandResult::error(id, "invalid_params", "stream_id is required");
        };
        let filter = match Filter::parse(&command.params) {
            Ok(f) => f,
            Err(message) => return CommandResult::error(id, "invalid_params", message),
        };
        let Some(platform) = platform else {
            return CommandResult::error(id, "unknown_device", "the device is not attached");
        };
        let source_name = match platform {
            Platform::Android => "logcat",
            Platform::Ios => "syslog",
        };
        {
            let running = self.running.lock().unwrap();
            if running.contains_key(&stream_id) {
                return CommandResult::ok(
                    id,
                    object(json!({ "stream_id": stream_id, "source": source_name })),
                );
            }
            if running.values().filter(|r| r.udid == udid).count() >= MAX_PER_DEVICE {
                return CommandResult::error(
                    id,
                    "too_many_streams",
                    format!("this device already has {MAX_PER_DEVICE} live logs open"),
                );
            }
        }
        let replay = self.replays(&udid, command.fencing_token());
        match self
            .start(&udid, &stream_id, platform, filter, replay)
            .await
        {
            Ok(task) => {
                self.running.lock().unwrap().insert(
                    stream_id.clone(),
                    Running {
                        udid: udid.clone(),
                        token: command.fencing_token(),
                        task,
                    },
                );
                info!(device = udid, stream_id, "live log opened");
                CommandResult::ok(
                    id,
                    object(json!({ "stream_id": stream_id, "source": source_name })),
                )
            }
            Err(e) => {
                warn!(device = udid, error = %e, "could not open a live log");
                CommandResult::error(id, "logs_failed", format!("{e:#}"))
            }
        }
    }

    async fn start(
        &self,
        udid: &str,
        stream_id: &str,
        platform: Platform,
        filter: Filter,
        replay: bool,
    ) -> Result<AbortHandle> {
        let (node_id, credential) = self
            .identity
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| anyhow!("not connected to the Hub"))?;
        let (program, args) = self.source(platform, udid, &filter, replay);
        let mut child = Process::new(&program);
        child
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = child
            .spawn()
            .with_context(|| format!("starting {program}"))?;
        let stdout = child.stdout.take().context("no log output")?;

        let mut request = format!("{}{}", self.logs_base, stream_id).into_client_request()?;
        request
            .headers_mut()
            .insert("x-xenon-node-id", HeaderValue::from_str(&node_id)?);
        request.headers_mut().insert(
            "x-xenon-node-credential",
            HeaderValue::from_str(&credential)?,
        );
        let (socket, _) = self
            .tls
            .connect(request)
            .await
            .context("opening the log channel")?;
        let (mut sink, mut inbound) = socket.split();

        let (records, mut queue) = mpsc::channel::<LogRecord>(QUEUE);
        let dropped = Arc::new(AtomicU64::new(0));
        let pids = (platform == Platform::Android).then(|| PidNames {
            adb: self.adb.clone(),
            udid: udid.to_string(),
            names: HashMap::new(),
            unknown: Default::default(),
            listed: None,
        });
        let reader = tokio::spawn(read_log(
            stdout,
            platform,
            filter,
            pids,
            records,
            dropped.clone(),
        ));

        let running = self.running.clone();
        let key = stream_id.to_string();
        let device = udid.to_string();
        let task = tokio::spawn(async move {
            // Held for its Drop: ending this task kills the reader (`kill_on_drop`).
            let _child = child;
            let _reader = crate::stream::AbortOnDrop(reader);
            let mut tick = tokio::time::interval(SEND_EVERY);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let outcome: Result<&'static str> = async {
                loop {
                    tokio::select! {
                        _ = tick.tick() => {
                            let mut batch = Vec::new();
                            let mut ended = false;
                            while batch.len() < PER_FRAME {
                                match queue.try_recv() {
                                    Ok(r) => batch.push(r),
                                    Err(TryRecvError::Empty) => break,
                                    Err(TryRecvError::Disconnected) => { ended = true; break; }
                                }
                            }
                            let lost = dropped.swap(0, Ordering::Relaxed);
                            if !batch.is_empty() || lost > 0 {
                                let frame = LogBatch { records: batch, dropped: lost };
                                sink.send(WsMessage::Text(serde_json::to_string(&frame)?)).await?;
                            }
                            if ended {
                                let _ = sink.send(WsMessage::Close(None)).await;
                                return Ok("the device's log ended");
                            }
                        }
                        message = inbound.next() => match message {
                            None | Some(Ok(WsMessage::Close(_))) => return Ok("closed by the Hub"),
                            Some(Err(e)) => return Err(e.into()),
                            Some(Ok(_)) => {}
                        },
                    }
                }
            }
            .await;
            match outcome {
                Ok(reason) => info!(device, reason, "live log ended"),
                Err(e) => warn!(device, error = %e, "live log stopped"),
            }
            running.lock().unwrap().remove(&key);
        });
        Ok(task.abort_handle())
    }

    /// `device.logs.close`: only a view of the device the command names.
    pub fn close(&self, command: &Command) -> CommandResult {
        let stream_id = command
            .params
            .get("stream_id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut running = self.running.lock().unwrap();
        if running
            .get(stream_id)
            .is_some_and(|r| r.udid == command.device_udid)
        {
            if let Some(r) = running.remove(stream_id) {
                r.task.abort();
                info!(
                    device = command.device_udid,
                    stream_id, "live log closed by Hub"
                );
            }
        }
        CommandResult::ok(&command.command_id, Map::new())
    }

    /// End the device's views opened under a lease older than `token` (a newer lease was
    /// granted), or with `through`, under `token` too (it ended, or the device is cleaned).
    pub fn close_leases(&self, udid: &str, token: u64, through: bool) {
        self.running.lock().unwrap().retain(|_, r| {
            let ends = r.udid == udid && (r.token < token || (through && r.token == token));
            if ends {
                r.task.abort();
            }
            !ends
        });
    }

    /// Stop every view, e.g. when the Hub connection is lost and the Hub forgets them.
    pub fn close_all(&self) {
        for (_, r) in self.running.lock().unwrap().drain() {
            r.task.abort();
        }
    }

    /// Views open now, for tests and diagnostics.
    pub fn open_count(&self, udid: &str) -> usize {
        self.running
            .lock()
            .unwrap()
            .values()
            .filter(|r| r.udid == udid)
            .count()
    }
}

/// Read the log line by line, parse, look up Android process names, filter, and queue what is
/// left; a full queue drops the record and counts it.
async fn read_log(
    from: impl AsyncRead + Unpin,
    platform: Platform,
    filter: Filter,
    mut pids: Option<PidNames>,
    records: mpsc::Sender<LogRecord>,
    dropped: Arc<AtomicU64>,
) {
    let mut reader = BufReader::new(from);
    let mut line = Vec::new();
    let mut previous: Option<LogRecord> = None;
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let text = String::from_utf8_lossy(&line);
        let text = text.trim_end_matches(['\n', '\r']);
        if text.is_empty() {
            continue;
        }
        let parsed = match platform {
            Platform::Android => parse_logcat(text),
            // An iPhone's relay, or a simulator's compact log: the two never parse as each other.
            Platform::Ios => parse_syslog(text, chrono::Utc::now().timestamp_millis())
                .or_else(|| parse_simlog(text)),
        };
        let mut record = match parsed {
            Some(r) => r,
            // logcat's `--------- beginning of main` banners, idevicesyslog's `[connected]`.
            None if text.starts_with("---------") || text.starts_with('[') => continue,
            // A message over several lines: the rest under the first line's header.
            None => match &previous {
                Some(p) => LogRecord {
                    message: clip(text.to_string()),
                    ..p.clone()
                },
                None => continue,
            },
        };
        if record.process.is_none() {
            if let Some(pids) = pids.as_mut() {
                record.process = pids.name(record.pid).await;
            }
        }
        previous = Some(LogRecord {
            message: String::new(),
            ..record.clone()
        });
        if !filter.admits(&record) {
            continue;
        }
        match records.try_send(record) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => {
                dropped.fetch_add(1, Ordering::Relaxed);
            }
            Err(TrySendError::Closed(_)) => return,
        }
    }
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

    fn params(value: Value) -> Map<String, Value> {
        object(value)
    }

    #[test]
    fn reads_a_logcat_line_in_utc_with_its_padded_tag() {
        let r = parse_logcat(
            "2026-11-26 02:04:13.632 +0000  2550  2551 W ActivityManager: Slow operation: took 10ms",
        )
        .unwrap();
        assert_eq!(r.ts, 1_795_658_653_632);
        assert_eq!((r.pid, r.level.as_str()), (2550, "W"));
        assert_eq!(r.tag, "ActivityManager");
        assert_eq!(r.message, "Slow operation: took 10ms");
        let padded = parse_logcat("2026-11-26 02:04:13.632 +0000  1  1 I io     : x").unwrap();
        assert_eq!((padded.tag.as_str(), padded.message.as_str()), ("io", "x"));
        let bare = parse_logcat("2026-11-26 02:04:13.632 +0000  1  1 A crash:").unwrap();
        assert_eq!((bare.level.as_str(), bare.tag.as_str()), ("F", "crash"));
        assert!(parse_logcat("--------- beginning of main").is_none());
        assert!(parse_logcat("2026-11-26 02:04:13.632 +0000  x  1 I t: m").is_none());
    }

    #[test]
    fn reads_a_simulator_log_line() {
        let r = parse_simlog("2026-11-27 14:01:29.458 Df assetsd[74538:2cef50a] [com.apple.xpc:connection] hello there").unwrap();
        assert_eq!(
            (r.level.as_str(), r.tag.as_str(), r.pid),
            ("I", "com.apple.xpc:connection", 74538)
        );
        assert_eq!(r.process.as_deref(), Some("assetsd"));
        assert_eq!(r.message, "hello there");
        let lib =
            parse_simlog("2026-11-27 14:01:29.455 E log[74539:2cef510] (LoggingSupport) Sending")
                .unwrap();
        assert_eq!(
            (lib.level.as_str(), lib.tag.as_str(), lib.message.as_str()),
            ("E", "LoggingSupport", "Sending")
        );
        assert!(parse_simlog("Timestamp               Ty Process[PID:TID]").is_none());
        // Neither format reads as the other.
        assert!(parse_syslog("2026-11-27 14:01:29.458 Df a[1:2] x", 0).is_none());
        assert!(parse_simlog("Nov 26 07:29:15 a[1] <Notice>: x").is_none());
    }

    #[test]
    fn reads_a_syslog_line_with_or_without_the_device_name() {
        let r = parse_syslog(
            "Nov 26 07:29:15 backboardd(CoreBrightness)[76] <Notice>: brightness: 0.5",
            7,
        )
        .unwrap();
        assert_eq!(r.ts, 7);
        assert_eq!((r.pid, r.level.as_str()), (76, "I"));
        assert_eq!(r.tag, "CoreBrightness");
        assert_eq!(r.process.as_deref(), Some("backboardd"));
        assert_eq!(r.message, "brightness: 0.5");
        let named = parse_syslog("Nov 26 07:29:15 iPhone SpringBoard[57] <Error>: x", 0).unwrap();
        assert_eq!(
            (
                named.tag.as_str(),
                named.process.as_deref(),
                named.level.as_str()
            ),
            ("SpringBoard", Some("SpringBoard"), "E")
        );
        let kernel = parse_syslog("Nov 26 07:29:15 kernel()[0] <Fault>: y", 0).unwrap();
        assert_eq!(
            (kernel.tag.as_str(), kernel.level.as_str()),
            ("kernel", "F")
        );
        assert!(parse_syslog("[connected]", 0).is_none());
        assert!(parse_syslog("just text", 0).is_none());
    }

    #[test]
    fn keeps_a_long_message_to_its_limit_on_a_character_boundary() {
        let long = "é".repeat(MAX_MESSAGE_BYTES);
        let r = parse_syslog(&format!("Nov 26 07:29:15 a[1] <Notice>: {long}"), 0).unwrap();
        assert!(r.message.len() <= MAX_MESSAGE_BYTES);
        assert!(r.message.chars().all(|c| c == 'é'));
    }

    #[test]
    fn lists_android_processes_by_pid() {
        let names = parse_ps("  PID NAME\n    1 init\n 4321 com.example.shop:remote\n");
        assert_eq!(names.get(&1).map(String::as_str), Some("init"));
        assert_eq!(
            names.get(&4321).map(String::as_str),
            Some("com.example.shop:remote")
        );
        assert_eq!(names.len(), 2);
    }

    fn record(level: &str, process: Option<&str>, tag: &str, message: &str, ts: i64) -> LogRecord {
        LogRecord {
            ts,
            level: level.into(),
            tag: tag.into(),
            pid: 1,
            process: process.map(String::from),
            message: message.into(),
        }
    }

    #[test]
    fn filters_by_level_process_text_and_time() {
        let f = Filter::parse(&params(json!({
            "min_level": "W", "process": "com.example.shop", "contains": "CHECKout"
        })))
        .unwrap();
        let shop = Some("com.example.shop");
        assert!(f.admits(&record("E", shop, "Pay", "checkout failed", 100)));
        // Its other processes count; a package that only starts with its name does not.
        assert!(f.admits(&record(
            "W",
            Some("com.example.shop:sync"),
            "x",
            "checkout",
            101
        )));
        assert!(!f.admits(&record(
            "W",
            Some("com.example.shopper"),
            "x",
            "checkout",
            101
        )));
        assert!(!f.admits(&record("I", shop, "Pay", "checkout", 101)));
        assert!(!f.admits(&record("E", None, "Pay", "checkout", 101)));
        assert!(!f.admits(&record("E", shop, "Pay", "paid", 101)));
        // The tag matches too.
        assert!(f.admits(&record("E", shop, "CheckoutFlow", "x", 101)));
        assert!(Filter::parse(&Map::new())
            .unwrap()
            .admits(&record("V", None, "t", "m", 0)));
    }

    #[test]
    fn refuses_a_filter_that_is_not_one() {
        for bad in [
            json!({"min_level": "X"}),
            json!({"min_level": 3}),
            json!({"process": "a;rm -rf /"}),
            json!({"contains": "x".repeat(201)}),
            json!({"contains": 7}),
        ] {
            assert!(Filter::parse(&params(bad.clone())).is_err(), "{bad}");
        }
    }

    #[test]
    fn reads_the_android_buffer_back_only_under_the_lease_whose_grant_cleared_it() {
        let logs = LiveLogs::new("adb", "ws://hub:4723/ws/nodes", HubTls::default());
        let (_, args) = logs.source(Platform::Android, "SER", &Filter::default(), false);
        assert_eq!(
            args.join(" "),
            "-s SER logcat -v threadtime -v year -v UTC -T 1"
        );
        let (_, args) = logs.source(Platform::Android, "SER", &Filter::default(), true);
        assert!(args.join(" ").ends_with("-T 1000"));
        logs.cleared.lock().unwrap().insert("SER".into(), 7);
        assert!(logs.replays("SER", 7));
        assert!(!logs.replays("SER", 8) && !logs.replays("SER", 6) && !logs.replays("X", 7));
        let process = Filter {
            process: Some("SpringBoard".into()),
            ..Filter::default()
        };
        let (program, args) = logs.source(Platform::Ios, "U1", &process, true);
        assert_eq!(program, "idevicesyslog");
        assert_eq!(args.join(" "), "-u U1 --no-colors -p SpringBoard");
        assert_eq!(logs_base("wss://hub/ws/nodes"), "wss://hub/ws/nodes/logs/");
    }

    /// A fake `adb` that records its arguments and exits with `code`.
    fn fake_adb(dir: &std::path::Path, code: i32) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(format!("adb-{code}"));
        std::fs::write(
            &path,
            format!(
                "#!/bin/sh\n[ \"$1\" = warm ] && exit 0\necho \"$@\" >> {}/calls\nexit {code}\n",
                dir.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        // macOS checks a newly written executable at its first exec, which on a loaded machine
        // took 3 to 4.5 s, against the Node's own 5 s limit on `logcat -c`. Run it once first,
        // before anything is recorded in `calls`.
        let warm = std::process::Command::new(&path).arg("warm").status();
        assert!(warm.unwrap().success());
        path.display().to_string()
    }

    #[tokio::test]
    async fn clears_the_android_buffer_at_a_grant_and_replays_only_for_that_lease() {
        let dir = tempfile::tempdir().unwrap();
        let logs = LiveLogs::new(
            &fake_adb(dir.path(), 0),
            "ws://h/ws/nodes",
            HubTls::default(),
        );
        logs.clear_for_grant(Some(Platform::Android), "SER", 5, logs.begin_clear("SER"))
            .await;
        assert!(logs.replays("SER", 5));
        let calls = std::fs::read_to_string(dir.path().join("calls")).unwrap();
        assert_eq!(calls.trim(), "-s SER logcat -c");
        // The next grant forgets the last one before it clears again.
        let failing = LiveLogs::new(
            &fake_adb(dir.path(), 1),
            "ws://h/ws/nodes",
            HubTls::default(),
        );
        failing.cleared.lock().unwrap().insert("SER".into(), 5);
        failing
            .clear_for_grant(
                Some(Platform::Android),
                "SER",
                6,
                failing.begin_clear("SER"),
            )
            .await;
        assert!(!failing.replays("SER", 5) && !failing.replays("SER", 6));
        // An iPhone's syslog relay has no buffer to read back.
        logs.clear_for_grant(Some(Platform::Ios), "U1", 3, logs.begin_clear("U1"))
            .await;
        assert!(!logs.replays("U1", 3));
    }

    #[tokio::test]
    async fn sends_continuations_under_the_first_lines_header_and_counts_what_it_drops() {
        let text = "Nov 26 07:29:15 app[9] <Error>: first\nsecond line\n[connected]\n\
                    Nov 26 07:29:16 other[3] <Notice>: hidden\n";
        let (tx, mut rx) = mpsc::channel(1);
        let dropped = Arc::new(AtomicU64::new(0));
        let filter = Filter {
            process: Some("app".into()),
            ..Filter::default()
        };
        read_log(
            text.as_bytes(),
            Platform::Ios,
            filter,
            None,
            tx,
            dropped.clone(),
        )
        .await;
        let first = rx.recv().await.unwrap();
        assert_eq!(
            (first.message.as_str(), first.level.as_str()),
            ("first", "E")
        );
        // The queue held one: the continuation was dropped and counted, `other` filtered out.
        assert!(rx.recv().await.is_none());
        assert_eq!(dropped.load(Ordering::Relaxed), 1);

        let (tx, mut rx) = mpsc::channel(8);
        let filter = Filter {
            process: Some("app".into()),
            ..Filter::default()
        };
        read_log(text.as_bytes(), Platform::Ios, filter, None, tx, dropped).await;
        let mut got = Vec::new();
        while let Some(r) = rx.recv().await {
            got.push((r.process.unwrap(), r.message));
        }
        assert_eq!(
            got,
            [
                ("app".to_string(), "first".to_string()),
                ("app".to_string(), "second line".to_string())
            ]
        );
    }
}
