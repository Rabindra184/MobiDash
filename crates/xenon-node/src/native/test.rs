//! The Xenon test format, version 0. See docs/spec/automation-runtime.md.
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
//!
//! Several roles run at once, one lane per role; a step names its role with `device:` (optional
//! when there is one role) and `barrier: <name>` holds every lane until all reach it:
//!
//! ```yaml
//! devices:
//!   caller: { platform: android, audioHook: 'http://localhost:8765/cmd/${runId}/caller' }
//!   callee: { platform: android }
//! steps:
//!   - listen: { device: callee, name: phrase, seconds: 20 }
//!   - barrier: listening
//!   - play: { device: caller, file: stimulus.wav }
//!   - expectHeard: { device: callee, recording: phrase, marker: fixtures/chirp.wav, dtmf: '159#' }
//! teardown:
//!   - terminateApp: { device: caller, appId: com.android.chrome }
//! ```

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const BARRIER_TIMEOUT: Duration = Duration::from_secs(60);
/// `expectHeard` waits at most this long, and never past its recording's window.
const EXPECT_HEARD_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Android,
    Ios,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Role {
    pub name: String,
    pub platform: Platform,
    /// The app-side audio source a test provides (ADR-0016): `play` POSTs
    /// `{"type":"play","file":…}` here. Without it a device has no injection route.
    pub audio_hook: Option<String>,
}

#[derive(Debug)]
pub struct Test {
    pub name: String,
    /// Sorted by name.
    pub roles: Vec<Role>,
    pub steps: Vec<Step>,
    /// Runs on every lane after its steps, whether they passed or not.
    pub teardown: Vec<Step>,
}

/// What `expectHeard` checks (see `audio::heard::Expect`), as written in the test.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct HeardSpec {
    /// The `listen` recording to check.
    pub recording: String,
    /// WAV of the marker as played, resolved against the test file's directory.
    pub marker: Option<PathBuf>,
    pub dtmf: Option<String>,
    pub keywords: Vec<String>,
    pub min_keywords: Option<usize>,
    pub phrase: Option<String>,
    pub max_wer: Option<f64>,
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
    /// A URL or deep link, optionally in one app (Android package).
    OpenUrl {
        url: String,
        app_id: Option<String>,
    },
    /// Every lane waits here until all lanes arrive.
    Barrier(String),
    /// Start recording the device's audio for a window; returns once capture is live.
    Listen {
        name: String,
        window: Duration,
    },
    ExpectHeard(HeardSpec),
    /// Play a file through the role's app-side audio hook.
    Play(String),
}

impl Action {
    /// Whether the step needs the on-device agent.
    pub fn uses_agent(&self) -> bool {
        !matches!(
            self,
            Action::Wait(_)
                | Action::OpenUrl { .. }
                | Action::Barrier(_)
                | Action::Listen { .. }
                | Action::ExpectHeard(_)
                | Action::Play(_)
        )
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Step {
    pub action: Action,
    pub timeout: Duration,
    /// The role it runs on; None for a barrier, which every lane takes.
    pub role: Option<String>,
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
            Action::OpenUrl { url, .. } => format!("openUrl {url}"),
            Action::Barrier(name) => format!("barrier {name}"),
            Action::Listen { name, window } => format!("listen {name} {} s", window.as_secs()),
            Action::ExpectHeard(spec) => format!("expectHeard {}", spec.recording),
            Action::Play(file) => format!("play {file}"),
        }
    }
}

/// Parses a test whose relative paths (markers) are relative to the current directory.
pub fn parse(source: &str) -> Result<Test> {
    parse_in(source, Path::new("."))
}

/// Parses a test; relative paths in it resolve against `base` (the test file's directory).
pub fn parse_in(source: &str, base: &Path) -> Result<Test> {
    let doc: Value = serde_yaml::from_str(source).context("not valid YAML")?;
    let name = doc["name"].as_str().unwrap_or("test").to_string();
    let devices = doc["devices"]
        .as_object()
        .ok_or_else(|| anyhow!("'devices' must map a role to its requirements"))?;
    if devices.is_empty() {
        bail!("'devices' needs at least one role");
    }
    let roles = devices
        .iter()
        .map(|(name, device)| {
            let platform = match device["platform"].as_str() {
                Some("android") => Platform::Android,
                Some("ios") => Platform::Ios,
                other => bail!("device '{name}': platform must be android or ios, got {other:?}"),
            };
            Ok(Role {
                name: name.clone(),
                platform,
                audio_hook: device["audioHook"].as_str().map(String::from),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let list = |key: &str| -> Result<Vec<Step>> {
        match &doc[key] {
            Value::Null if key == "teardown" => Ok(Vec::new()),
            Value::Array(steps) => steps
                .iter()
                .enumerate()
                .map(|(i, step)| {
                    parse_step(step, &roles, base).with_context(|| format!("{key} step {}", i + 1))
                })
                .collect(),
            _ => bail!("'{key}' must be a list"),
        }
    };
    let steps = list("steps")?;
    let teardown = list("teardown")?;
    if teardown
        .iter()
        .any(|s| matches!(s.action, Action::Barrier(_)))
    {
        bail!("teardown cannot hold a barrier: it runs even after a lane failed");
    }
    Ok(Test {
        name,
        roles,
        steps,
        teardown,
    })
}

fn parse_step(step: &Value, roles: &[Role], base: &Path) -> Result<Step> {
    let map = step
        .as_object()
        .filter(|m| m.len() == 1)
        .ok_or_else(|| anyhow!("a step is a single-key map such as `tap: {{ id: login }}`"))?;
    let (name, args) = map.iter().next().unwrap();
    let explicit_timeout = args["timeoutMs"].as_u64().map(Duration::from_millis);
    let timeout = explicit_timeout.unwrap_or(DEFAULT_TIMEOUT);
    let string = |key: &str| -> Result<String> {
        args.as_str()
            .or_else(|| args[key].as_str())
            .map(str::to_string)
            .ok_or_else(|| anyhow!("{name} needs '{key}'"))
    };
    let mut timeout = timeout;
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
        "openUrl" => Action::OpenUrl {
            url: string("url")?,
            app_id: args["appId"].as_str().map(String::from),
        },
        "barrier" => {
            timeout = explicit_timeout.unwrap_or(BARRIER_TIMEOUT);
            Action::Barrier(string("name")?)
        }
        "listen" => {
            let seconds = args["seconds"]
                .as_f64()
                .filter(|s| *s > 0.0 && *s <= 300.0)
                .ok_or_else(|| anyhow!("listen needs 'seconds' between 0 and 300"))?;
            Action::Listen {
                name: string("name").unwrap_or_else(|_| "listen".into()),
                window: Duration::from_secs_f64(seconds),
            }
        }
        "expectHeard" => {
            timeout = explicit_timeout.unwrap_or(EXPECT_HEARD_TIMEOUT);
            let spec = HeardSpec {
                recording: string("recording").unwrap_or_else(|_| "listen".into()),
                marker: args["marker"].as_str().map(|p| base.join(p)),
                dtmf: args["dtmf"].as_str().map(String::from),
                keywords: match &args["keywords"] {
                    Value::Null => Vec::new(),
                    Value::Array(words) => words
                        .iter()
                        .map(|w| w.as_str().map(String::from))
                        .collect::<Option<Vec<_>>>()
                        .ok_or_else(|| anyhow!("keywords must be strings"))?,
                    _ => bail!("keywords must be a list"),
                },
                min_keywords: args["minKeywords"].as_u64().map(|n| n as usize),
                phrase: args["phrase"].as_str().map(String::from),
                max_wer: args["maxWer"].as_f64(),
            };
            if spec.marker.is_none()
                && spec.dtmf.is_none()
                && spec.keywords.is_empty()
                && spec.phrase.is_none()
            {
                bail!("expectHeard needs at least one of marker, dtmf, keywords or phrase");
            }
            Action::ExpectHeard(spec)
        }
        "play" => Action::Play(string("file")?),
        other => bail!("unknown action '{other}'"),
    };
    let role = match (&action, args["device"].as_str()) {
        (Action::Barrier(_), Some(_)) => bail!("a barrier holds every device; drop 'device'"),
        (Action::Barrier(_), None) => None,
        (_, Some(device)) => {
            if !roles.iter().any(|r| r.name == device) {
                bail!("unknown device '{device}'");
            }
            Some(device.to_string())
        }
        (_, None) if roles.len() == 1 => Some(roles[0].name.clone()),
        (_, None) => bail!("{name} needs 'device:' (one of the test's roles)"),
    };
    Ok(Step {
        action,
        timeout,
        role,
    })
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
        assert_eq!(test.roles.len(), 1);
        assert_eq!(test.roles[0].platform, Platform::Android);
        assert_eq!(test.steps.len(), 8);
        assert!(test.teardown.is_empty());
        assert_eq!(
            test.steps[1],
            Step {
                action: Action::Tap(json!({ "text": "Search Settings" })),
                timeout: Duration::from_millis(3000),
                role: Some("phone".into()),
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
        assert!(parse("name: t\ndevices: {}\nsteps: []\n").is_err());
    }

    #[test]
    fn parses_roles_barriers_and_audio_steps() {
        let test = parse_in(
            r#"
name: call
devices:
  caller: { platform: android, audioHook: 'http://localhost:8765/cmd/r1/caller' }
  callee: { platform: android }
steps:
  - openUrl: { device: callee, url: 'http://localhost:8765/call.html?role=callee', appId: com.android.chrome }
  - listen: { device: callee, name: phrase, seconds: 20 }
  - barrier: listening
  - play: { device: caller, file: stimulus.wav }
  - expectHeard: { device: callee, recording: phrase, marker: fixtures/chirp.wav, dtmf: '159#',
                   keywords: [ingrid, courier], minKeywords: 1, maxWer: 0.4, phrase: 'Ingrid courier' }
teardown:
  - terminateApp: { device: caller, appId: com.android.chrome }
"#,
            Path::new("/tests"),
        )
        .unwrap();
        assert_eq!(test.roles[0].name, "callee");
        assert_eq!(test.roles[0].audio_hook, None);
        assert_eq!(
            test.roles[1].audio_hook.as_deref(),
            Some("http://localhost:8765/cmd/r1/caller")
        );
        assert_eq!(test.steps[0].role.as_deref(), Some("callee"));
        assert_eq!(
            test.steps[1].action,
            Action::Listen {
                name: "phrase".into(),
                window: Duration::from_secs(20)
            }
        );
        assert_eq!(test.steps[2].role, None);
        assert_eq!(test.steps[2].timeout, BARRIER_TIMEOUT);
        assert_eq!(test.steps[3].action, Action::Play("stimulus.wav".into()));
        let Action::ExpectHeard(spec) = &test.steps[4].action else {
            panic!("{:?}", test.steps[4])
        };
        assert_eq!(
            spec.marker,
            Some(PathBuf::from("/tests/fixtures/chirp.wav"))
        );
        assert_eq!(spec.dtmf.as_deref(), Some("159#"));
        assert_eq!(spec.keywords, vec!["ingrid", "courier"]);
        assert_eq!((spec.min_keywords, spec.max_wer), (Some(1), Some(0.4)));
        assert_eq!(test.steps[4].timeout, EXPECT_HEARD_TIMEOUT);
        assert_eq!(test.teardown.len(), 1);
        assert!(!test.steps[1].action.uses_agent());
        assert!(test.teardown[0].action.uses_agent());
    }

    #[test]
    fn multi_device_steps_must_name_a_known_role() {
        let base = "name: t\ndevices: { a: { platform: android }, b: { platform: android } }\n";
        assert!(parse(&format!("{base}steps:\n  - pressKey: home\n")).is_err());
        assert!(parse(&format!("{base}steps:\n  - wait: {{ device: c, ms: 1 }}\n")).is_err());
        assert!(parse(&format!(
            "{base}steps:\n  - barrier: {{ name: x, device: a }}\n"
        ))
        .is_err());
        assert!(parse(&format!("{base}steps: []\nteardown:\n  - barrier: x\n")).is_err());
        assert!(parse(&format!("{base}steps:\n  - expectHeard: {{ device: a }}\n")).is_err());
        assert!(parse(&format!(
            "{base}steps:\n  - listen: {{ device: a, seconds: 900 }}\n"
        ))
        .is_err());
        assert!(parse(&format!("{base}steps:\n  - wait: {{ device: b, ms: 1 }}\n")).is_ok());
    }
}
