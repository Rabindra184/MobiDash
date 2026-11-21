//! Runs a test's steps against an agent: implicit waits by polling, assertions, screenshots, and a
//! timeline written as timeline.json next to the step screenshots.

use super::agent::{Agent, Reply};
use super::test::{Action, Step, Test};
use anyhow::Result;
use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use std::time::{Duration, Instant};
use tokio::time::sleep;

const POLL: Duration = Duration::from_millis(250);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub name: String,
    pub platform: String,
    pub udid: String,
    pub started_at: String,
    pub status: String,
    pub duration_ms: u64,
    pub agent_start_ms: u64,
    pub steps: Vec<StepRecord>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StepRecord {
    pub index: usize,
    pub label: String,
    /// passed, failed or skipped.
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<String>,
}

pub async fn run(test: &Test, agent: &mut Agent, udid: &str, out: &Path) -> Result<Report> {
    let started = Instant::now();
    let mut report = Report {
        name: test.name.clone(),
        platform: format!("{:?}", test.platform).to_lowercase(),
        udid: udid.to_string(),
        started_at: chrono::Local::now().to_rfc3339(),
        status: "passed".into(),
        duration_ms: 0,
        agent_start_ms: agent.started_ms,
        steps: Vec::new(),
    };
    let mut failed = false;
    for (index, step) in test.steps.iter().enumerate() {
        let mut record = StepRecord {
            index,
            label: step.label(),
            offset_ms: started.elapsed().as_millis() as u64,
            ..Default::default()
        };
        if failed {
            record.status = "skipped".into();
            report.steps.push(record);
            continue;
        }
        let step_started = Instant::now();
        let outcome = execute(step, agent, &mut record, out, index).await;
        record.duration_ms = step_started.elapsed().as_millis() as u64;
        match outcome {
            Ok(()) => record.status = "passed".into(),
            Err(error) => {
                failed = true;
                record.status = "failed".into();
                record.error = Some(format!("{error:#}"));
                // Evidence of the screen at the moment of failure.
                if let Ok(name) = screenshot(agent, &mut record, out, index, "failure").await {
                    record.screenshot = Some(name);
                }
            }
        }
        report.steps.push(record);
    }
    report.status = if failed { "failed" } else { "passed" }.into();
    report.duration_ms = started.elapsed().as_millis() as u64;
    std::fs::write(
        out.join("timeline.json"),
        serde_json::to_vec_pretty(&report)?,
    )?;
    Ok(report)
}

async fn call(agent: &mut Agent, record: &mut StepRecord, command: Value) -> Result<Reply> {
    let reply = agent.call(command).await?;
    record.attempts += 1;
    record.agent_ms += reply.body["agentMs"].as_u64().unwrap_or(0);
    record.round_trip_ms += reply.ms;
    Ok(reply)
}

/// Calls until `done` accepts the reply or the step times out; errors other than
/// element_not_found and stale_element end the step at once.
async fn poll(
    agent: &mut Agent,
    record: &mut StepRecord,
    step: &Step,
    command: Value,
    done: impl Fn(&Reply) -> bool,
    what: &str,
) -> Result<Reply> {
    let deadline = Instant::now() + step.timeout;
    loop {
        let reply = call(agent, record, command.clone()).await?;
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

fn once(reply: Reply) -> Result<Reply> {
    if reply.ok() {
        Ok(reply)
    } else {
        anyhow::bail!(reply.message())
    }
}

async fn execute(
    step: &Step,
    agent: &mut Agent,
    record: &mut StepRecord,
    out: &Path,
    index: usize,
) -> Result<()> {
    let found = |r: &Reply| r.ok() && r.body["found"] == true;
    match &step.action {
        Action::LaunchApp(app) => {
            once(
                call(
                    agent,
                    record,
                    json!({ "command": "launchApp", "appId": app }),
                )
                .await?,
            )?;
        }
        Action::TerminateApp(app) => {
            once(
                call(
                    agent,
                    record,
                    json!({ "command": "terminateApp", "appId": app }),
                )
                .await?,
            )?;
        }
        Action::PressKey(key) => {
            once(call(agent, record, json!({ "command": "pressKey", "key": key })).await?)?;
        }
        Action::Wait(duration) => sleep(*duration).await,
        Action::Tap(target) => {
            let command = json!({ "command": "tap", "target": target });
            let reply = poll(agent, record, step, command, Reply::ok, "no element to tap").await?;
            record.element = Some(reply.body["element"].clone());
        }
        Action::Type(text, target) => {
            let mut command = json!({ "command": "type", "text": text });
            if let Some(target) = target {
                command["target"] = target.clone();
            }
            poll(
                agent,
                record,
                step,
                command,
                Reply::ok,
                "no field to type into",
            )
            .await?;
        }
        Action::WaitFor(target) | Action::AssertVisible(target) => {
            let command = json!({ "command": "find", "target": target });
            let reply = poll(agent, record, step, command, found, "element not visible").await?;
            record.element = Some(reply.body["element"].clone());
        }
        Action::AssertNotVisible(target) => {
            let command = json!({ "command": "find", "target": target });
            let gone = |r: &Reply| r.ok() && r.body["found"] == false;
            poll(agent, record, step, command, gone, "element still visible").await?;
        }
        Action::AssertText(target, expected) => {
            let command = json!({ "command": "find", "target": target });
            let matches = |r: &Reply| found(r) && r.body["element"]["text"] == json!(expected);
            let what = format!("text never became '{expected}'");
            let reply = poll(agent, record, step, command, matches, &what).await?;
            record.element = Some(reply.body["element"].clone());
        }
        Action::AssertApp(app) => {
            let command = json!({ "command": "currentApp" });
            let is = |r: &Reply| r.ok() && r.body["appId"] == json!(app);
            poll(
                agent,
                record,
                step,
                command,
                is,
                &format!("{app} not in the foreground"),
            )
            .await?;
        }
        Action::Screenshot(name) => {
            record.screenshot = Some(screenshot(agent, record, out, index, name).await?);
        }
    }
    Ok(())
}

async fn screenshot(
    agent: &mut Agent,
    record: &mut StepRecord,
    out: &Path,
    index: usize,
    name: &str,
) -> Result<String> {
    let reply = once(call(agent, record, json!({ "command": "screenshot" })).await?)?;
    let png = base64::engine::general_purpose::STANDARD
        .decode(reply.body["png"].as_str().unwrap_or_default())?;
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let file = format!("{:02}-{safe}.png", index + 1);
    std::fs::write(out.join(&file), png)?;
    Ok(file)
}
