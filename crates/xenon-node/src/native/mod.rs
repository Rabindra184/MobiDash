//! Xenon's native automation runtime (ADR-0009, docs/spec/automation-runtime.md): runs a Xenon test
//! against the on-device agents, without Appium. Waits, retries and assertions live here; the
//! agents only find, act and report.

pub mod agent;
pub mod runner;
pub mod sound;
pub mod test;

use anyhow::{bail, Context, Result};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const USAGE: &str = "usage: xenon-node run-test <test.yaml> (--udid <udid> | --device <role>=<udid> ...) [--out <dir>]";

/// `xenon-node run-test …`. Returns the process exit code: 0 passed, 1 failed, 2 unsupported
/// (nothing failed, but a step could not run on these devices).
pub async fn cli(args: &[String]) -> Result<i32> {
    let mut file = None;
    let mut udid = None;
    let mut assigned: BTreeMap<String, String> = BTreeMap::new();
    let mut out = None;
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--udid" => udid = it.next().cloned(),
            "--device" => {
                let pair = it.next().context(USAGE)?;
                let (role, serial) = pair
                    .split_once('=')
                    .with_context(|| format!("--device takes <role>=<udid>, got '{pair}'"))?;
                assigned.insert(role.to_string(), serial.to_string());
            }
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
    let run_id = format!("r{}", chrono::Local::now().format("%H%M%S%3f"));
    let source =
        std::fs::read_to_string(&file).with_context(|| format!("reading {}", file.display()))?;
    let source = source.replace("${runId}", &run_id);
    let base = file.parent().unwrap_or(Path::new("."));
    let test = test::parse_in(&source, base).with_context(|| format!("in {}", file.display()))?;
    let devices = assign(&test, udid, assigned)?;
    let out = out.unwrap_or_else(|| {
        PathBuf::from("xenon-results").join(format!(
            "{}-{}",
            test.name,
            chrono::Local::now().format("%Y%m%d-%H%M%S")
        ))
    });
    std::fs::create_dir_all(&out)?;

    let report = runner::run(&test, &devices, &run_id, &out).await?;
    for step in &report.steps {
        eprintln!(
            "  {:>3}. {:<8} {:<11} {:<44} {:>6} ms  {}",
            step.index + 1,
            step.device,
            step.status,
            truncate(&step.label, 44),
            step.duration_ms,
            step.error.as_deref().unwrap_or("")
        );
    }
    if let Some(cause) = &report.group.cause {
        eprintln!(
            "stopped by {} at step {} ({}): {}",
            cause.role,
            cause.index + 1,
            cause.label,
            cause.error
        );
    }
    eprintln!(
        "{} {} in {} ms; timeline at {}",
        report.name,
        report.status,
        report.duration_ms,
        out.join("timeline.json").display()
    );
    Ok(match report.status.as_str() {
        "passed" => 0,
        "unsupported" => 2,
        _ => 1,
    })
}

/// Maps every role to a device: `--device role=udid` for each, or `--udid` for a one-role test.
fn assign(
    test: &test::Test,
    udid: Option<String>,
    mut assigned: BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>> {
    if let Some(udid) = udid {
        if test.roles.len() != 1 || !assigned.is_empty() {
            bail!("--udid is for one-device tests; give each role --device <role>=<udid>");
        }
        assigned.insert(test.roles[0].name.clone(), udid);
    }
    for role in &test.roles {
        if !assigned.contains_key(&role.name) {
            bail!(
                "no device for role '{}': pass --device {}=<udid>",
                role.name,
                role.name
            );
        }
    }
    if let Some(extra) = assigned
        .keys()
        .find(|r| !test.roles.iter().any(|t| &t.name == *r))
    {
        bail!("the test has no role '{extra}'");
    }
    let mut seen = std::collections::HashSet::new();
    if let Some(dup) = assigned.values().find(|u| !seen.insert(*u)) {
        bail!("device {dup} is assigned to two roles");
    }
    Ok(assigned)
}

fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        s.chars().take(n - 1).collect::<String>() + "…"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two_roles() -> test::Test {
        test::parse(
            "name: t\ndevices: { a: { platform: android }, b: { platform: android } }\nsteps: []\n",
        )
        .unwrap()
    }

    #[test]
    fn assigns_devices_to_roles() {
        let one =
            test::parse("name: t\ndevices: { p: { platform: android } }\nsteps: []\n").unwrap();
        assert_eq!(
            assign(&one, Some("X".into()), BTreeMap::new()).unwrap()["p"],
            "X"
        );
        let pairs = BTreeMap::from([("a".to_string(), "X".to_string()), ("b".into(), "Y".into())]);
        assert_eq!(assign(&two_roles(), None, pairs.clone()).unwrap(), pairs);
        assert!(assign(&two_roles(), Some("X".into()), BTreeMap::new()).is_err());
        let missing = BTreeMap::from([("a".to_string(), "X".to_string())]);
        assert!(assign(&two_roles(), None, missing).is_err());
        let same = BTreeMap::from([("a".to_string(), "X".to_string()), ("b".into(), "X".into())]);
        assert!(assign(&two_roles(), None, same).is_err());
        let extra = BTreeMap::from([
            ("a".to_string(), "X".to_string()),
            ("b".into(), "Y".into()),
            ("c".into(), "Z".into()),
        ]);
        assert!(assign(&two_roles(), None, extra).is_err());
    }
}
