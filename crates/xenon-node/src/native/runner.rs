//! Runs a test: one lane per device role, all at once, meeting at barriers. Each lane polls its
//! agent for implicit waits, asserts, records audio and screenshots, and the run ends with a
//! timeline written as timeline.json next to the evidence files.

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

/// Barrier bookkeeping shared by the lanes. A barrier is identified by its step index, so a
/// name may repeat. When a lane fails, the others stop waiting.
pub struct Barriers {
    lanes: usize,
    arrived: Mutex<HashMap<usize, usize>>,
    notify: Notify,
    aborted: AtomicBool,
}

impl Barriers {
    pub fn new(lanes: usize) -> Self {
        Barriers {
            lanes,
            arrived: Mutex::new(HashMap::new()),
            notify: Notify::new(),
            aborted: AtomicBool::new(false),
        }
    }

    pub fn abort(&self) {
        self.aborted.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn aborted(&self) -> bool {
        self.aborted.load(Ordering::SeqCst)
    }

    /// Waits until every lane has finished its steps, failed or not, so no lane's teardown
    /// (closing an app, say) cuts into a step another lane is still running.
    pub async fn end_of_steps(&self, timeout: Duration) {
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
                anyhow::bail!("another device failed before reaching barrier '{name}'");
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
    let barriers = Barriers::new(test.roles.len());
    let lanes = test.roles.iter().map(|role| Lane {
        role,
        udid: devices[&role.name].clone(),
        adb: adb.clone(),
        out,
        started,
        agent: None,
        agent_start_ms: None,
        recordings: HashMap::new(),
    });
    let results = futures_util::future::join_all(lanes.map(|lane| lane.run(test, &barriers))).await;

    let mut steps = Vec::new();
    let mut device_records = BTreeMap::new();
    for (records, device) in results {
        steps.extend(records);
        device_records.insert(device.0, device.1);
    }
    steps.sort_by_key(|s| (s.index, s.device.clone()));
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
    };
    std::fs::write(
        out.join("timeline.json"),
        serde_json::to_vec_pretty(&report)?,
    )?;
    Ok(report)
}

impl<'a> Lane<'a> {
    async fn run(
        mut self,
        test: &Test,
        barriers: &Barriers,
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
                barriers.end_of_steps(END_OF_STEPS_TIMEOUT).await;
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
            if !teardown && (failed || barriers.aborted()) {
                record.status = "skipped".into();
                records.push(record);
                continue;
            }
            let step_started = Instant::now();
            let outcome = self.execute(step, index, &mut record, barriers).await;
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
                            barriers.abort();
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
            barriers.end_of_steps(END_OF_STEPS_TIMEOUT).await;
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
        barriers: &Barriers,
    ) -> Result<()> {
        let found = |r: &Reply| r.ok() && r.body["found"] == true;
        match &step.action {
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
                let what = format!("text never became '{expected}'");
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
            Action::Barrier(name) => barriers.arrive(index, name, step.timeout).await?,
            Action::Listen { name, window } => {
                sound::listen(self, index, name, *window, record).await?;
            }
            Action::ExpectHeard(spec) => {
                sound::expect_heard(self, index, spec, step.timeout, record).await?;
            }
            Action::Play(file) => sound::play(self.role, file, step.timeout).await?,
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
        let barriers = Arc::new(Barriers::new(2));
        let b = barriers.clone();
        let first = tokio::spawn(async move { b.arrive(3, "x", Duration::from_secs(5)).await });
        sleep(Duration::from_millis(50)).await;
        assert!(
            !first.is_finished(),
            "released before the second lane arrived"
        );
        barriers
            .arrive(3, "x", Duration::from_secs(5))
            .await
            .unwrap();
        first.await.unwrap().unwrap();
        // The same name at another step is a new barrier.
        let err = barriers
            .arrive(7, "x", Duration::from_millis(50))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("within 50 ms"), "{err}");
    }

    #[tokio::test]
    async fn teardown_waits_for_every_lane_even_after_a_failure() {
        let barriers = Arc::new(Barriers::new(2));
        barriers.abort();
        let b = barriers.clone();
        let first = tokio::spawn(async move { b.end_of_steps(Duration::from_secs(5)).await });
        sleep(Duration::from_millis(50)).await;
        assert!(
            !first.is_finished(),
            "teardown started while another lane still ran steps"
        );
        barriers.end_of_steps(Duration::from_secs(5)).await;
        tokio::time::timeout(Duration::from_secs(1), first)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn a_failed_lane_releases_the_others_with_an_error() {
        let barriers = Arc::new(Barriers::new(2));
        let b = barriers.clone();
        let waiting = tokio::spawn(async move { b.arrive(1, "x", Duration::from_secs(30)).await });
        sleep(Duration::from_millis(20)).await;
        barriers.abort();
        let err = tokio::time::timeout(Duration::from_secs(2), waiting)
            .await
            .expect("still waiting after abort")
            .unwrap()
            .unwrap_err();
        assert!(err.to_string().contains("another device failed"), "{err}");
    }
}
