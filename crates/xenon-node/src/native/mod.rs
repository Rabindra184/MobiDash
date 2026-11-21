//! Xenon's native automation runtime (ADR-0009, docs/spec/automation-runtime.md): runs a Xenon test
//! against the on-device agent, without Appium. Waits, retries and assertions live here; the
//! agents only find, act and report.

pub mod agent;
pub mod runner;
pub mod test;

use anyhow::{bail, Context, Result};
use std::path::PathBuf;

const USAGE: &str = "usage: xenon-node run-test <test.yaml> --udid <udid> [--out <dir>]";

/// `xenon-node run-test …`. Returns the process exit code: 0 passed, 1 failed.
pub async fn cli(args: &[String]) -> Result<i32> {
    let mut file = None;
    let mut udid = None;
    let mut out = None;
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--udid" => udid = it.next().cloned(),
            "--out" => out = it.next().map(PathBuf::from),
            "-h" | "--help" => {
                println!("{USAGE}");
                return Ok(0);
            }
            other if file.is_none() && !other.starts_with('-') => file = Some(PathBuf::from(other)),
            other => bail!("unexpected argument '{other}'\n{USAGE}"),
        }
    }
    let file = file.context(USAGE)?;
    let udid = udid.context(USAGE)?;
    let source =
        std::fs::read_to_string(&file).with_context(|| format!("reading {}", file.display()))?;
    let test = test::parse(&source).with_context(|| format!("in {}", file.display()))?;
    let out = out.unwrap_or_else(|| {
        PathBuf::from("xenon-results").join(format!(
            "{}-{}",
            test.name,
            chrono::Local::now().format("%Y%m%d-%H%M%S")
        ))
    });
    std::fs::create_dir_all(&out)?;

    let platform = test.platform;
    eprintln!("starting the {platform:?} agent on {udid}");
    let mut agent = agent::start(platform, &udid).await?;
    let report = runner::run(&test, &mut agent, &udid, &out).await;
    agent.shutdown().await;
    let report = report?;
    for step in &report.steps {
        eprintln!(
            "  {:>3}. {:<8} {:<40} {:>6} ms  {}",
            step.index + 1,
            step.status,
            step.label,
            step.duration_ms,
            step.error.as_deref().unwrap_or("")
        );
    }
    eprintln!(
        "{} {} in {} ms (agent start {} ms); timeline at {}",
        report.name,
        report.status,
        report.duration_ms,
        agent.started_ms,
        out.join("timeline.json").display()
    );
    Ok(if report.status == "passed" { 0 } else { 1 })
}
