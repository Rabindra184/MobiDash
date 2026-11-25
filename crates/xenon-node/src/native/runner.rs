//! Runs a test: one lane per device role, all at once, meeting at barriers and passing values and
//! signals between them. Each lane polls its agent for implicit waits, asserts, records audio and
//! screenshots, and the run ends with a timeline written as timeline.json next to the evidence
//! files, with a group summary saying which role's step stopped the run.

use super::agent::{self, Agent, Reply};
use super::sound;
use super::test::{Action, Platform, Role, Step, Test};
use anyhow::Result;
use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tokio::time::sleep;

const POLL: Duration = Duration::from_millis(250);
/// How long a lane waits for the others to finish their steps before its teardown runs anyway.
const END_OF_STEPS_TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub name: String,
    /// Substituted for `${runId}` in the test.
    pub run_id: String,
    pub started_at: String,
    /// passed, failed or unsupported (nothing failed, but a step could not run here).
    pub status: String,
    pub duration_ms: u64,
    pub devices: BTreeMap<String, DeviceRecord>,
    pub steps: Vec<StepRecord>,
    /// How the lanes did together (MLT-009).
    pub group: GroupRecord,
}

/// The run as a group: per role, the step that stopped the run, and what the lanes shared. Never
/// a shared value itself: those may be one-time codes or credentials.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GroupRecord {
    /// The first step that failed on its own; steps that failed only because of it carry the
    /// code `group_aborted`. Absent when nothing failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause: Option<Cause>,
    pub roles: BTreeMap<String, RoleSummary>,
    /// Signals in the order they fired.
    pub signals: Vec<SharedEvent>,
    /// Shared values by name, with who last wrote them; never the value.
    pub data: Vec<SharedEvent>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Cause {
    pub role: String,
    pub index: usize,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub error: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RoleSummary {
    /// passed, failed, unsupported, or skipped when none of its steps ran.
    pub status: String,
    pub passed: usize,
    pub failed: usize,
    pub skipped: usize,
    pub unsupported: usize,
    /// Until its last step ended, since the test started.
    pub duration_ms: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SharedEvent {
    pub name: String,
    /// The role that fired or wrote it; `data` for a value the test file gave.
    pub by: String,
    pub offset_ms: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRecord {
    pub platform: String,
    pub udid: String,
    /// How long its agent took to start; absent when no step needed the agent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_start_ms: Option<u64>,
}

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StepRecord {
    /// Position in the test: steps first, then teardown.
    pub index: usize,
    /// The role it ran on (a barrier is recorded once per role).
    pub device: String,
    pub label: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub teardown: bool,
    /// passed, failed, skipped or unsupported.
    pub status: String,
    /// Milliseconds since the test started.
    pub offset_ms: u64,
    pub duration_ms: u64,
    /// Agent round trips, including polls while waiting.
    pub attempts: u32,
    /// Time spent inside the agent across those round trips.
    pub agent_ms: u64,
    /// Host-to-agent round trips, so transport overhead is roundTripMs minus agentMs.
    pub round_trip_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element: Option<Value>,
    /// Stable error code: unsupported, not_heard, blocked_by_app, …
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<String>,
    /// What a step measured or kept: audio scores, the WAV file, the capture source.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Value>,
}

/// A step error with a stable code. `unsupported` marks the step unsupported instead of failed.
#[derive(Debug)]
pub struct Coded {
    pub code: &'static str,
    pub message: String,
}

impl std::fmt::Display for Coded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for Coded {}

pub fn coded(code: &'static str, message: impl Into<String>) -> anyhow::Error {
    Coded {
        code,
        message: message.into(),
    }
    .into()
}

/// What the lanes share: barriers (identified by step index, so a name may repeat), signals,
/// values, and the cause of the run's failure. When a lane fails, the others stop waiting.
pub struct Shared {
    lanes: usize,
    arrived: Mutex<HashMap<usize, usize>>,
    notify: Notify,
    aborted: AtomicBool,
    cause: Mutex<Option<Cause>>,
    /// Roles whose steps have all run (or been skipped).
    finished: Mutex<Vec<String>>,
    signals: Mutex<Vec<SharedEvent>>,
    values: Mutex<BTreeMap<String, (String, SharedEvent)>>,
}

impl Shared {
    pub fn new(lanes: usize) -> Self {
        Self::with_data(lanes, &BTreeMap::new())
    }

    pub fn with_data(lanes: usize, data: &BTreeMap<String, String>) -> Self {
        let values = data
            .iter()
            .map(|(name, value)| {
                let event = SharedEvent {
                    name: name.clone(),
                    by: "data".into(),
                    offset_ms: 0,
                };
                (name.clone(), (value.clone(), event))
            })
            .collect();
        Shared {
            lanes,
            arrived: Mutex::new(HashMap::new()),
            notify: Notify::new(),
            aborted: AtomicBool::new(false),
            cause: Mutex::new(None),
            finished: Mutex::new(Vec::new()),
            signals: Mutex::new(Vec::new()),
            values: Mutex::new(values),
        }
    }

    /// Stop every lane's remaining steps. The first cause given is the run's cause.
    pub fn abort(&self, cause: Option<Cause>) {
        if let Some(cause) = cause {
            self.cause.lock().unwrap().get_or_insert(cause);
        }
        self.aborted.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn cause(&self) -> Option<Cause> {
        self.cause.lock().unwrap().clone()
    }

    pub fn set(&self, name: &str, value: String, by: &str, offset_ms: u64) {
        let event = SharedEvent {
            name: name.into(),
            by: by.into(),
            offset_ms,
        };
        self.values
            .lock()
            .unwrap()
            .insert(name.into(), (value, event));
    }

    /// A shared value, or `unset_variable` when nothing has written it yet.
    pub fn get(&self, name: &str) -> Result<String> {
        self.values
            .lock()
            .unwrap()
            .get(name)
            .map(|(value, _)| value.clone())
            .ok_or_else(|| {
                coded(
                    "unset_variable",
                    format!(
                        "'{name}' has not been set yet: write it, signal, and awaitSignal before reading it"
                    ),
                )
            })
    }

    pub fn signal(&self, name: &str, by: &str, offset_ms: u64) {
        let mut signals = self.signals.lock().unwrap();
        if !signals.iter().any(|s| s.name == name) {
            signals.push(SharedEvent {
                name: name.into(),
                by: by.into(),
                offset_ms,
            });
        }
        drop(signals);
        self.notify.notify_waiters();
    }

    /// Waits until `name` has fired (before or after this call), another lane failed, every role
    /// in `signallers` other than `me` finished its steps without firing it, or the timeout passed.
    pub async fn await_signal(
        &self,
        name: &str,
        me: &str,
        signallers: &[String],
        timeout: Duration,
    ) -> Result<()> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.signals.lock().unwrap().iter().any(|s| s.name == name) {
                return Ok(());
            }
            if self.aborted() {
                return Err(coded(
                    "group_aborted",
                    format!("another device failed before signalling '{name}'"),
                ));
            }
            let nobody_left = {
                let finished = self.finished.lock().unwrap();
                signallers
                    .iter()
                    .filter(|r| r.as_str() != me)
                    .all(|r| finished.contains(r))
            };
            if nobody_left {
                return Err(coded(
                    "no_signal",
                    format!("every device that signals '{name}' finished without signalling it"),
                ));
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                anyhow::bail!(
                    "'{name}' was not signalled within {} ms",
                    timeout.as_millis()
                );
            }
        }
    }

    fn group(&self) -> (Vec<SharedEvent>, Vec<SharedEvent>) {
        let signals = self.signals.lock().unwrap().clone();
        let data = self
            .values
            .lock()
            .unwrap()
            .values()
            .map(|(_, event)| event.clone())
            .collect();
        (signals, data)
    }

    pub fn aborted(&self) -> bool {
        self.aborted.load(Ordering::SeqCst)
    }

    /// Waits until every lane has finished its steps, failed or not, so no lane's teardown
    /// (closing an app, say) cuts into a step another lane is still running.
    pub async fn end_of_steps(&self, role: &str, timeout: Duration) {
        self.finished.lock().unwrap().push(role.into());
        *self.arrived.lock().unwrap().entry(usize::MAX).or_default() += 1;
        self.notify.notify_waiters();
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.arrived.lock().unwrap()[&usize::MAX] >= self.lanes {
                return;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return;
            }
        }
    }

    pub async fn arrive(&self, index: usize, name: &str, timeout: Duration) -> Result<()> {
        *self.arrived.lock().unwrap().entry(index).or_default() += 1;
        self.notify.notify_waiters();
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.arrived.lock().unwrap()[&index] >= self.lanes {
                return Ok(());
            }
            if self.aborted() {
                return Err(coded(
                    "group_aborted",
                    format!("another device failed before reaching barrier '{name}'"),
                ));
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                anyhow::bail!(
                    "not every device reached barrier '{name}' within {} ms",
                    timeout.as_millis()
                );
            }
        }
    }
}

/// One role's device and what its steps have started on it.
pub struct Lane<'a> {
    pub role: &'a Role,
    test: &'a Test,
    pub udid: String,
    pub adb: String,
    pub out: &'a Path,
    pub started: Instant,
    agent: Option<Agent>,
    agent_start_ms: Option<u64>,
    /// Running `listen` recordings by name, with the index of the step that started them.
    pub recordings: HashMap<String, (usize, crate::audio::capture::Recording)>,
}

pub async fn run(
    test: &Test,
    devices: &BTreeMap<String, String>,
    run_id: &str,
    out: &Path,
) -> Result<Report> {
    let started = Instant::now();
    let started_at = chrono::Local::now().to_rfc3339();
    let adb = std::env::var("XENON_ADB").unwrap_or_else(|_| "adb".into());
    let shared = Shared::with_data(test.roles.len(), &test.data);
    let lanes = test.roles.iter().map(|role| Lane {
        role,
        test,
        udid: devices[&role.name].clone(),
        adb: adb.clone(),
        out,
        started,
        agent: None,
        agent_start_ms: None,
        recordings: HashMap::new(),
    });
    let results = futures_util::future::join_all(lanes.map(|lane| lane.run(test, &shared))).await;

    let mut steps = Vec::new();
    let mut device_records = BTreeMap::new();
    for (records, device) in results {
        steps.extend(records);
        device_records.insert(device.0, device.1);
    }
    steps.sort_by_key(|s| (s.index, s.device.clone()));
    let (signals, data) = shared.group();
    let group = GroupRecord {
        cause: shared.cause(),
        roles: summarise(&steps, device_records.keys()),
        signals,
        data,
    };
    let status = if steps.iter().any(|s| s.status == "failed") {
        "failed"
    } else if steps.iter().any(|s| s.status == "unsupported") {
        "unsupported"
    } else {
        "passed"
    };
    let report = Report {
        name: test.name.clone(),
        run_id: run_id.to_string(),
        started_at,
        status: status.into(),
        duration_ms: started.elapsed().as_millis() as u64,
        devices: device_records,
        steps,
        group,
    };
    std::fs::write(
        out.join("timeline.json"),
        serde_json::to_vec_pretty(&report)?,
    )?;
    Ok(report)
}

/// Per role: how many steps passed, failed, were skipped or unsupported, and its status.
fn summarise<'r>(
    steps: &[StepRecord],
    roles: impl Iterator<Item = &'r String>,
) -> BTreeMap<String, RoleSummary> {
    roles
        .map(|role| {
            let mut summary = RoleSummary::default();
            for step in steps.iter().filter(|s| &s.device == role) {
                match step.status.as_str() {
                    "passed" => summary.passed += 1,
                    "failed" => summary.failed += 1,
                    "unsupported" => summary.unsupported += 1,
                    _ => summary.skipped += 1,
                }
                summary.duration_ms = summary.duration_ms.max(step.offset_ms + step.duration_ms);
            }
            summary.status = if summary.failed > 0 {
                "failed"
            } else if summary.unsupported > 0 {
                "unsupported"
            } else if summary.passed == 0 && summary.skipped > 0 {
                "skipped"
            } else {
                "passed"
            }
            .into();
            (role.clone(), summary)
        })
        .collect()
}

impl<'a> Lane<'a> {
    async fn run(
        mut self,
        test: &Test,
        shared: &Shared,
    ) -> (Vec<StepRecord>, (String, DeviceRecord)) {
        let mut records = Vec::new();
        let mine =
            |step: &Step| step.role.is_none() || step.role.as_deref() == Some(&self.role.name);
        let all = test
            .steps
            .iter()
            .enumerate()
            .map(|(i, s)| (i, s, false))
            .chain(
                test.teardown
                    .iter()
                    .enumerate()
                    .map(|(i, s)| (test.steps.len() + i, s, true)),
            );
        let mut failed = false;
        let mut steps_done = false;
        for (index, step, teardown) in all {
            if !mine(step) {
                continue;
            }
            if teardown && !steps_done {
                shared
                    .end_of_steps(&self.role.name, END_OF_STEPS_TIMEOUT)
                    .await;
                steps_done = true;
            }
            let mut record = StepRecord {
                index,
                device: self.role.name.clone(),
                label: step.label(),
                teardown,
                offset_ms: self.started.elapsed().as_millis() as u64,
                ..Default::default()
            };
            // Teardown always runs; other steps stop at this lane's or another lane's failure.
            if !teardown && (failed || shared.aborted()) {
                record.status = "skipped".into();
                records.push(record);
                continue;
            }
            let step_started = Instant::now();
            let outcome = self.execute(step, index, &mut record, shared).await;
            record.duration_ms = step_started.elapsed().as_millis() as u64;
            match outcome {
                Ok(()) => record.status = "passed".into(),
                Err(error) => {
                    let code = error.downcast_ref::<Coded>().map(|c| c.code);
                    record.code = code.map(String::from);
                    record.error = Some(match error.downcast_ref::<Coded>() {
                        Some(c) => c.message.clone(),
                        None => format!("{error:#}"),
                    });
                    if code == Some("unsupported") {
                        record.status = "unsupported".into();
                    } else {
                        record.status = "failed".into();
                        if !teardown {
                            failed = true;
                            // Only a failure of its own is the run's cause.
                            let cause = (code != Some("group_aborted")).then(|| Cause {
                                role: self.role.name.clone(),
                                index,
                                label: record.label.clone(),
                                code: record.code.clone(),
                                error: record.error.clone().unwrap_or_default(),
                            });
                            shared.abort(cause);
                        }
                        // Evidence of the screen at the moment of failure, if an agent runs.
                        if self.agent.is_some() {
                            if let Ok(name) = self.screenshot(&mut record, index, "failure").await {
                                record.screenshot = Some(name);
                            }
                        }
                    }
                }
            }
            records.push(record);
        }
        // A lane without teardown steps of its own still counts as done.
        if !steps_done {
            shared
                .end_of_steps(&self.role.name, END_OF_STEPS_TIMEOUT)
                .await;
        }
        // Recordings no step checked are still evidence.
        for (name, (listen_index, recording)) in std::mem::take(&mut self.recordings) {
            let file = sound::save(
                &recording.stop(),
                self.out,
                listen_index,
                &self.role.name,
                &name,
            );
            if let (Ok(file), Some(r)) =
                (file, records.iter_mut().find(|r| r.index == listen_index))
            {
                let evidence = r.evidence.get_or_insert_with(|| json!({}));
                evidence["wav"] = json!(file);
            }
        }
        if let Some(agent) = &mut self.agent {
            agent.shutdown().await;
        }
        let device = DeviceRecord {
            platform: format!("{:?}", self.role.platform).to_lowercase(),
            udid: self.udid.clone(),
            agent_start_ms: self.agent_start_ms,
        };
        (records, (self.role.name.clone(), device))
    }

    async fn agent(&mut self) -> Result<&mut Agent> {
        if self.agent.is_none() {
            eprintln!(
                "starting the {:?} agent on {} ({})",
                self.role.platform, self.udid, self.role.name
            );
            let agent = agent::start(self.role.platform, &self.udid).await?;
            self.agent_start_ms = Some(agent.started_ms);
            self.agent = Some(agent);
        }
        Ok(self.agent.as_mut().unwrap())
    }

    async fn call(&mut self, record: &mut StepRecord, command: Value) -> Result<Reply> {
        let reply = self.agent().await?.call(command).await?;
        record.attempts += 1;
        record.agent_ms += reply.body["agentMs"].as_u64().unwrap_or(0);
        record.round_trip_ms += reply.ms;
        Ok(reply)
    }

    /// Calls until `done` accepts the reply or the step times out; errors other than
    /// element_not_found and stale_element end the step at once.
    async fn poll(
        &mut self,
        record: &mut StepRecord,
        step: &Step,
        command: Value,
        done: impl Fn(&Reply) -> bool,
        what: &str,
    ) -> Result<Reply> {
        let deadline = Instant::now() + step.timeout;
        loop {
            let reply = self.call(record, command.clone()).await?;
            if done(&reply) {
                return Ok(reply);
            }
            if !reply.ok() && !matches!(reply.code(), "element_not_found" | "stale_element") {
                anyhow::bail!(reply.message());
            }
            if Instant::now() >= deadline {
                anyhow::bail!("{what} within {} ms", step.timeout.as_millis());
            }
            sleep(POLL).await;
        }
    }

    async fn once(&mut self, record: &mut StepRecord, command: Value) -> Result<Reply> {
        let reply = self.call(record, command).await?;
        if reply.ok() {
            Ok(reply)
        } else {
            anyhow::bail!(reply.message())
        }
    }

    async fn execute(
        &mut self,
        step: &Step,
        index: usize,
        record: &mut StepRecord,
        shared: &Shared,
    ) -> Result<()> {
        let found = |r: &Reply| r.ok() && r.body["found"] == true;
        // Shared values are read now, when the step runs, not when the test was loaded.
        let action = step.action.resolve(&|name| shared.get(name))?;
        let offset_ms = self.started.elapsed().as_millis() as u64;
        match &action {
            Action::LaunchApp(app) => {
                self.once(record, json!({ "command": "launchApp", "appId": app }))
                    .await?;
            }
            Action::TerminateApp(app) => {
                self.once(record, json!({ "command": "terminateApp", "appId": app }))
                    .await?;
            }
            Action::PressKey(key) => {
                self.once(record, json!({ "command": "pressKey", "key": key }))
                    .await?;
            }
            Action::Wait(duration) => sleep(*duration).await,
            Action::Tap(target) => {
                let command = json!({ "command": "tap", "target": target });
                let reply = self
                    .poll(record, step, command, Reply::ok, "no element to tap")
                    .await?;
                record.element = Some(reply.body["element"].clone());
            }
            Action::Type(text, target) => {
                let mut command = json!({ "command": "type", "text": text });
                if let Some(target) = target {
                    command["target"] = target.clone();
                }
                self.poll(record, step, command, Reply::ok, "no field to type into")
                    .await?;
            }
            Action::WaitFor(target) | Action::AssertVisible(target) => {
                let command = json!({ "command": "find", "target": target });
                let reply = self
                    .poll(record, step, command, found, "element not visible")
                    .await?;
                record.element = Some(reply.body["element"].clone());
            }
            Action::AssertNotVisible(target) => {
                let command = json!({ "command": "find", "target": target });
                let gone = |r: &Reply| r.ok() && r.body["found"] == false;
                self.poll(record, step, command, gone, "element still visible")
                    .await?;
            }
            Action::AssertText(target, expected) => {
                let command = json!({ "command": "find", "target": target });
                let matches = |r: &Reply| found(r) && r.body["element"]["text"] == json!(expected);
                // Said as written, so a shared value never reaches the timeline.
                let what = match &step.action {
                    Action::AssertText(_, written) => format!("text never became '{written}'"),
                    _ => unreachable!("resolve keeps the action's kind"),
                };
                let reply = self.poll(record, step, command, matches, &what).await?;
                record.element = Some(reply.body["element"].clone());
            }
            Action::AssertApp(app) => {
                let command = json!({ "command": "currentApp" });
                let is = |r: &Reply| r.ok() && r.body["appId"] == json!(app);
                let what = format!("{app} not in the foreground");
                self.poll(record, step, command, is, &what).await?;
            }
            Action::Screenshot(name) => {
                record.screenshot = Some(self.screenshot(record, index, name).await?);
            }
            Action::OpenUrl { url, app_id } => {
                if self.role.platform != Platform::Android {
                    return Err(coded("unsupported", "openUrl is built for Android only"));
                }
                sound::open_url(&self.adb, &self.udid, url, app_id.as_deref()).await?;
            }
            Action::Barrier(name) => shared.arrive(index, name, step.timeout).await?,
            Action::Listen { name, window } => {
                sound::listen(self, index, name, *window, record).await?;
            }
            Action::ExpectHeard(spec) => {
                sound::expect_heard(self, index, spec, step.timeout, record).await?;
            }
            Action::Play(file) => sound::play(self.role, file, step.timeout).await?,
            Action::Set { name, value } => {
                shared.set(name, value.clone(), &self.role.name, offset_ms)
            }
            Action::StoreText { target, name } => {
                let command = json!({ "command": "find", "target": target });
                let reply = self
                    .poll(record, step, command, found, "element not visible")
                    .await?;
                let text = reply.body["element"]["text"]
                    .as_str()
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| coded("no_text", "the element has no text to store"))?
                    .to_string();
                shared.set(name, text, &self.role.name, offset_ms);
            }
            Action::Signal(name) => shared.signal(name, &self.role.name, offset_ms),
            Action::AwaitSignal(name) => {
                let signallers = self.test.signallers(name);
                shared
                    .await_signal(name, &self.role.name, &signallers, step.timeout)
                    .await?
            }
        }
        Ok(())
    }

    async fn screenshot(
        &mut self,
        record: &mut StepRecord,
        index: usize,
        name: &str,
    ) -> Result<String> {
        let reply = self
            .once(record, json!({ "command": "screenshot" }))
            .await?;
        let png = base64::engine::general_purpose::STANDARD
            .decode(reply.body["png"].as_str().unwrap_or_default())?;
        let file = format!(
            "{:02}-{}-{}.png",
            index + 1,
            safe(&self.role.name),
            safe(name)
        );
        std::fs::write(self.out.join(&file), png)?;
        Ok(file)
    }
}

pub fn safe(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn a_barrier_releases_once_every_lane_arrives() {
        let shared = Arc::new(Shared::new(2));
        let b = shared.clone();
        let first = tokio::spawn(async move { b.arrive(3, "x", Duration::from_secs(5)).await });
        sleep(Duration::from_millis(50)).await;
        assert!(
            !first.is_finished(),
            "released before the second lane arrived"
        );
        shared.arrive(3, "x", Duration::from_secs(5)).await.unwrap();
        first.await.unwrap().unwrap();
        // The same name at another step is a new barrier.
        let err = shared
            .arrive(7, "x", Duration::from_millis(50))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("within 50 ms"), "{err}");
    }

    #[tokio::test]
    async fn teardown_waits_for_every_lane_even_after_a_failure() {
        let shared = Arc::new(Shared::new(2));
        shared.abort(None);
        let b = shared.clone();
        let first = tokio::spawn(async move { b.end_of_steps("a", Duration::from_secs(5)).await });
        sleep(Duration::from_millis(50)).await;
        assert!(
            !first.is_finished(),
            "teardown started while another lane still ran steps"
        );
        shared.end_of_steps("b", Duration::from_secs(5)).await;
        tokio::time::timeout(Duration::from_secs(1), first)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn a_failed_lane_releases_the_others_with_an_error() {
        let shared = Arc::new(Shared::new(2));
        let b = shared.clone();
        let waiting = tokio::spawn(async move { b.arrive(1, "x", Duration::from_secs(30)).await });
        sleep(Duration::from_millis(20)).await;
        shared.abort(None);
        let err = tokio::time::timeout(Duration::from_secs(2), waiting)
            .await
            .expect("still waiting after abort")
            .unwrap()
            .unwrap_err();
        assert!(err.to_string().contains("another device failed"), "{err}");
    }

    async fn run_source(source: &str) -> Report {
        let test = super::super::test::parse(source).unwrap();
        let devices = test
            .roles
            .iter()
            .map(|r| (r.name.clone(), format!("fake-{}", r.name)))
            .collect();
        let out = tempfile::tempdir().unwrap();
        tokio::time::timeout(
            Duration::from_secs(10),
            run(&test, &devices, "r1", out.path()),
        )
        .await
        .expect("the run did not end")
        .unwrap()
    }

    fn status_of<'r>(report: &'r Report, role: &str, label: &str) -> &'r StepRecord {
        report
            .steps
            .iter()
            .find(|s| s.device == role && s.label == label)
            .unwrap_or_else(|| panic!("no step '{label}' on {role}"))
    }

    #[tokio::test]
    async fn a_value_written_on_one_lane_is_read_on_another_after_its_signal() {
        let report = run_source(
            r#"
name: hand-over
data: { prefix: otp }
devices: { a: { platform: android }, b: { platform: android } }
steps:
  - wait: { device: a, ms: 100 }
  - set: { device: a, name: code, value: '${vars.prefix}-4711' }
  - signal: { device: a, name: ready }
  - awaitSignal: { device: b, name: ready }
  - set: { device: b, name: copy, value: '${vars.code}' }
"#,
        )
        .await;
        assert_eq!(
            report.status,
            "passed",
            "{:?}",
            report
                .steps
                .iter()
                .map(|s| (&s.label, &s.error))
                .collect::<Vec<_>>()
        );
        assert!(report.group.cause.is_none());
        assert_eq!(report.group.signals.len(), 1);
        assert_eq!(report.group.signals[0].by, "a");
        let names: Vec<_> = report
            .group
            .data
            .iter()
            .map(|d| (d.name.as_str(), d.by.as_str()))
            .collect();
        assert_eq!(
            names,
            vec![("code", "a"), ("copy", "b"), ("prefix", "data")]
        );
        // Values never reach the timeline.
        let json = serde_json::to_string(&report).unwrap();
        assert!(!json.contains("4711"), "{json}");
        assert_eq!(report.group.roles["b"].status, "passed");
    }

    #[tokio::test]
    async fn a_failing_lane_releases_a_waiter_and_is_named_the_cause() {
        let report = run_source(
            r#"
name: broken
devices: { a: { platform: android }, b: { platform: android } }
steps:
  - wait: { device: a, ms: 200 }
  - set: { device: a, name: early, value: '${vars.late}' }
  - signal: { device: a, name: ready }
  - awaitSignal: { device: b, name: ready, timeoutMs: 30000 }
  - set: { device: b, name: late, value: x }
"#,
        )
        .await;
        assert_eq!(report.status, "failed");
        let cause = report.group.cause.as_ref().unwrap();
        assert_eq!((cause.role.as_str(), cause.index), ("a", 1));
        assert_eq!(cause.code.as_deref(), Some("unset_variable"));
        let waiter = status_of(&report, "b", "awaitSignal ready");
        assert_eq!(waiter.code.as_deref(), Some("group_aborted"));
        assert_eq!(status_of(&report, "a", "signal ready").status, "skipped");
        assert_eq!(status_of(&report, "b", "set late").status, "skipped");
        assert_eq!(report.group.roles["a"].status, "failed");
        assert_eq!(report.group.roles["a"].failed, 1);
        assert_eq!(report.group.roles["b"].skipped, 1);
    }

    #[tokio::test]
    async fn a_signal_fired_before_anyone_waits_still_releases_the_waiter() {
        let report = run_source(
            r#"
name: latched
devices: { a: { platform: android }, b: { platform: android } }
steps:
  - signal: { device: a, name: early }
  - wait: { device: b, ms: 200 }
  - awaitSignal: { device: b, name: early, timeoutMs: 1000 }
"#,
        )
        .await;
        assert_eq!(report.status, "passed");
    }

    #[tokio::test]
    async fn a_wait_fails_at_once_when_no_device_is_left_to_signal() {
        let shared = Arc::new(Shared::new(2));
        let s = shared.clone();
        let waiting = tokio::spawn(async move {
            s.await_signal("x", "b", &["a".into()], Duration::from_secs(30))
                .await
        });
        sleep(Duration::from_millis(20)).await;
        let s = shared.clone();
        // Lane a finishes its steps without signalling; it then waits for b at end of steps.
        let done = tokio::spawn(async move { s.end_of_steps("a", Duration::from_secs(5)).await });
        let err = tokio::time::timeout(Duration::from_secs(2), waiting)
            .await
            .expect("still waiting with nobody left to signal")
            .unwrap()
            .unwrap_err();
        assert_eq!(err.downcast_ref::<Coded>().unwrap().code, "no_signal");
        shared.end_of_steps("b", Duration::from_secs(5)).await;
        done.await.unwrap();
    }

    #[test]
    fn the_first_cause_wins() {
        let shared = Shared::new(2);
        let cause = |role: &str| Cause {
            role: role.into(),
            index: 0,
            label: "x".into(),
            code: None,
            error: "e".into(),
        };
        shared.abort(Some(cause("a")));
        shared.abort(Some(cause("b")));
        shared.abort(None);
        assert_eq!(shared.cause().unwrap().role, "a");
    }
}
