//! The Xenon test format, version 0 (single device). See docs/spec/automation-runtime.md.
//!
//! ```yaml
//! name: settings-search
//! devices:
//!   phone: { platform: android }
//! steps:
//!   - launchApp: { appId: com.android.settings }
//!   - tap: { text: 'Search Settings' }
//!   - type: { text: battery }            # types into the focused field
//!   - assertVisible: { text: { contains: Battery }, timeoutMs: 15000 }
//!   - pressKey: home
//!   - screenshot: { name: results }
//! ```

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::time::Duration;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Android,
    Ios,
}

#[derive(Debug)]
pub struct Test {
    pub name: String,
    pub platform: Platform,
    pub steps: Vec<Step>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    LaunchApp(String),
    TerminateApp(String),
    Tap(Value),
    /// Text, and the field to type into (the focused one when absent).
    Type(String, Option<Value>),
    PressKey(String),
    WaitFor(Value),
    Wait(Duration),
    AssertVisible(Value),
    AssertNotVisible(Value),
    AssertText(Value, String),
    AssertApp(String),
    Screenshot(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Step {
    pub action: Action,
    pub timeout: Duration,
}

impl Step {
    /// A short human label, used in the timeline and console.
    pub fn label(&self) -> String {
        let target = |t: &Value| t.to_string();
        match &self.action {
            Action::LaunchApp(app) => format!("launchApp {app}"),
            Action::TerminateApp(app) => format!("terminateApp {app}"),
            Action::Tap(t) => format!("tap {}", target(t)),
            Action::Type(text, _) => format!("type '{text}'"),
            Action::PressKey(key) => format!("pressKey {key}"),
            Action::WaitFor(t) => format!("waitFor {}", target(t)),
            Action::Wait(d) => format!("wait {} ms", d.as_millis()),
            Action::AssertVisible(t) => format!("assertVisible {}", target(t)),
            Action::AssertNotVisible(t) => format!("assertNotVisible {}", target(t)),
            Action::AssertText(t, text) => format!("assertText {} = '{text}'", target(t)),
            Action::AssertApp(app) => format!("assertApp {app}"),
            Action::Screenshot(name) => format!("screenshot {name}"),
        }
    }
}

pub fn parse(source: &str) -> Result<Test> {
    let doc: Value = serde_yaml::from_str(source).context("not valid YAML")?;
    let name = doc["name"].as_str().unwrap_or("test").to_string();
    let devices = doc["devices"]
        .as_object()
        .ok_or_else(|| anyhow!("'devices' must map a role to its requirements"))?;
    if devices.len() != 1 {
        bail!("this runtime runs single-device tests; multi-device roles are planned");
    }
    let device = devices.values().next().unwrap();
    let platform = match device["platform"].as_str() {
        Some("android") => Platform::Android,
        Some("ios") => Platform::Ios,
        other => bail!("device platform must be android or ios, got {other:?}"),
    };
    let steps = doc["steps"]
        .as_array()
        .ok_or_else(|| anyhow!("'steps' must be a list"))?
        .iter()
        .enumerate()
        .map(|(i, step)| parse_step(step).with_context(|| format!("step {}", i + 1)))
        .collect::<Result<Vec<_>>>()?;
    Ok(Test {
        name,
        platform,
        steps,
    })
}

fn parse_step(step: &Value) -> Result<Step> {
    let map = step
        .as_object()
        .filter(|m| m.len() == 1)
        .ok_or_else(|| anyhow!("a step is a single-key map such as `tap: {{ id: login }}`"))?;
    let (name, args) = map.iter().next().unwrap();
    let timeout = args["timeoutMs"]
        .as_u64()
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_TIMEOUT);
    let string = |key: &str| -> Result<String> {
        args.as_str()
            .or_else(|| args[key].as_str())
            .map(str::to_string)
            .ok_or_else(|| anyhow!("{name} needs '{key}'"))
    };
    let action = match name.as_str() {
        "launchApp" => Action::LaunchApp(string("appId")?),
        "terminateApp" => Action::TerminateApp(string("appId")?),
        "assertApp" => Action::AssertApp(string("appId")?),
        "pressKey" => Action::PressKey(string("key")?),
        "screenshot" => Action::Screenshot(string("name").unwrap_or_else(|_| "screenshot".into())),
        "wait" => Action::Wait(Duration::from_millis(
            args.as_u64()
                .or_else(|| args["ms"].as_u64())
                .ok_or_else(|| anyhow!("wait needs milliseconds"))?,
        )),
        "tap" => Action::Tap(target(args)?),
        "waitFor" => Action::WaitFor(target(args)?),
        "assertVisible" => Action::AssertVisible(target(args)?),
        "assertNotVisible" => Action::AssertNotVisible(target(args)?),
        "assertText" => Action::AssertText(target(&args["target"])?, string("equals")?),
        "type" => Action::Type(
            string("text")?,
            match &args["target"] {
                Value::Null => None,
                t => Some(target(t)?),
            },
        ),
        other => bail!("unknown action '{other}'"),
    };
    Ok(Step { action, timeout })
}

/// Keeps only the locator keys, in the agent's shape.
fn target(args: &Value) -> Result<Value> {
    for key in ["accessibilityId", "id", "text"] {
        match &args[key] {
            Value::Null => continue,
            Value::String(s) => return Ok(json!({ key: s })),
            Value::Object(o) if key == "text" && o["contains"].is_string() => {
                return Ok(json!({ "text": { "contains": o["contains"] } }))
            }
            other => bail!("locator '{key}' has an unsupported value {other}"),
        }
    }
    bail!("needs a locator: accessibilityId, id or text")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_example_test() {
        let test = parse(
            r#"
name: settings-search
devices:
  phone: { platform: android }
steps:
  - launchApp: { appId: com.android.settings }
  - tap: { text: 'Search Settings', timeoutMs: 3000 }
  - type: { text: battery }
  - assertVisible: { text: { contains: Battery } }
  - assertText: { target: { id: title }, equals: Battery }
  - pressKey: home
  - wait: 200
  - screenshot: { name: results }
"#,
        )
        .unwrap();
        assert_eq!(test.platform, Platform::Android);
        assert_eq!(test.steps.len(), 8);
        assert_eq!(
            test.steps[1],
            Step {
                action: Action::Tap(json!({ "text": "Search Settings" })),
                timeout: Duration::from_millis(3000)
            }
        );
        assert_eq!(test.steps[2].action, Action::Type("battery".into(), None));
        assert_eq!(
            test.steps[3].action,
            Action::AssertVisible(json!({ "text": { "contains": "Battery" } }))
        );
        assert_eq!(test.steps[5].action, Action::PressKey("home".into()));
        assert_eq!(
            test.steps[6].action,
            Action::Wait(Duration::from_millis(200))
        );
    }

    #[test]
    fn rejects_unknown_actions_and_missing_locators() {
        let base = "name: t\ndevices: { p: { platform: ios } }\nsteps:\n";
        assert!(parse(&format!("{base}  - fly: {{}}\n")).is_err());
        assert!(parse(&format!("{base}  - tap: {{ timeoutMs: 5 }}\n")).is_err());
        assert!(parse(
            "name: t\ndevices: { a: { platform: ios }, b: { platform: ios } }\nsteps: []\n"
        )
        .is_err());
    }
}
