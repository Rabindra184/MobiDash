//! OpenTelemetry spans of the Node (docs/adr/0040), joined to the Hub's traces.
//!
//! Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set: a
//! Node exports only to the collector its operator names, over OTLP HTTP/protobuf through the
//! Node's own rustls client, outbound like everything else it does (constitution rule 4). The
//! queue is bounded and a full one drops spans; the flush at shutdown waits a few seconds at most.
//!
//! Only spans made here are exported: they use [`TARGET`], the OpenTelemetry layer admits nothing
//! else (no log line becomes a span event, no other crate's span is sent), and the log output
//! never shows them. Their attributes are set one by one from [`attr`], the Hub's names, never
//! from a command's params: no credential, lease token, signed URL or body goes on a span.

use opentelemetry::propagation::{Extractor, TextMapPropagator};
use opentelemetry::trace::{Status, TraceContextExt, TracerProvider as _};
use opentelemetry::{Context, KeyValue};
use opentelemetry_otlp::{WithExportConfig, WithHttpConfig};
use opentelemetry_sdk::propagation::TraceContextPropagator;
use opentelemetry_sdk::resource::{EnvResourceDetector, TelemetryResourceDetector};
use opentelemetry_sdk::runtime;
use opentelemetry_sdk::trace::span_processor_with_async_runtime::BatchSpanProcessor;
use opentelemetry_sdk::trace::{BatchConfigBuilder, SdkTracerProvider};
use opentelemetry_sdk::Resource;
use std::time::Duration;
use tracing::Span;
use tracing_opentelemetry::OpenTelemetrySpanExt;
use tracing_subscriber::registry::LookupSpan;
use tracing_subscriber::Layer;

/// The target of every span the Node exports; nothing else reaches the exporter.
pub const TARGET: &str = "xenon_node::otel";

/// Attribute names, as the Hub spells them (`packages/hub/src/telemetry/tracing.ts`), so one
/// dashboard reads both.
pub mod attr {
    pub const SESSION_ID: &str = "xenon.session_id";
    pub const DEVICE_UDID: &str = "xenon.device.udid";
    pub const DEVICE_PLATFORM: &str = "xenon.device.platform";
    pub const COMMAND: &str = "xenon.command";
    pub const HTTP_METHOD: &str = "http.request.method";
    pub const HTTP_STATUS: &str = "http.response.status_code";
    pub const WEBDRIVER_ERROR: &str = "xenon.webdriver.error";
    /// The Node's own: what kind of artifact an upload carried, and its size.
    pub const ARTIFACT_KIND: &str = "xenon.artifact.kind";
    pub const ARTIFACT_BYTES: &str = "xenon.artifact.size_bytes";
}

/// The Hub's bounds for an inbound `traceparent` and `tracestate` (ADR-0040).
const MAX_TRACEPARENT: usize = 256;
const MAX_TRACESTATE: usize = 512;
/// How long the Node waits at shutdown for its last spans to leave.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(3);
/// One export's limit, so a dead collector never holds a batch for long.
const EXPORT_TIMEOUT: Duration = Duration::from_secs(5);
/// Spans waiting to be exported; more are dropped (constitution rule 13).
const MAX_QUEUE: usize = 2048;
const MAX_BATCH: usize = 512;

/// Whether the environment asks for spans: an OTLP endpoint is set, and the SDK is not disabled.
pub fn enabled(env: impl Fn(&str) -> Option<String>) -> bool {
    let set = |name: &str| env(name).is_some_and(|v| !v.trim().is_empty());
    let disabled = env("OTEL_SDK_DISABLED").is_some_and(|v| v.trim().eq_ignore_ascii_case("true"));
    !disabled && (set("OTEL_EXPORTER_OTLP_ENDPOINT") || set("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"))
}

/// Where spans go: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` as it is, else
/// `OTEL_EXPORTER_OTLP_ENDPOINT` with `/v1/traces` added. Resolved here rather than by the SDK,
/// which falls back to `http://localhost:4318` for a value it cannot read. Err names the variable
/// and why, never its value (it may carry credentials).
pub fn endpoint(env: impl Fn(&str) -> Option<String>) -> Result<String, String> {
    let read = |name: &str| {
        env(name)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    // The value as configured is checked, before any path is added to it.
    let check = |name: &str, url: &str| -> Result<(), String> {
        let parsed = reqwest::Url::parse(url)
            .map_err(|_| format!("{name} is not a URL; spans are not exported"))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(format!(
                "{name} must be an http:// or https:// URL; spans are not exported"
            ));
        }
        if parsed.host_str().is_none_or(str::is_empty) || !url.contains("://") {
            return Err(format!("{name} names no host; spans are not exported"));
        }
        Ok(())
    };
    if let Some(url) = read("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") {
        check("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", &url)?;
        return Ok(url);
    }
    let Some(base) = read("OTEL_EXPORTER_OTLP_ENDPOINT") else {
        return Err("no OTLP endpoint is set".into());
    };
    check("OTEL_EXPORTER_OTLP_ENDPOINT", &base)?;
    Ok(format!("{}/v1/traces", base.trim_end_matches('/')))
}

/// An endpoint as it may be logged: scheme, host and port only.
pub fn endpoint_for_log(url: &str) -> String {
    match reqwest::Url::parse(url) {
        Ok(u) => format!(
            "{}://{}{}",
            u.scheme(),
            u.host_str().unwrap_or(""),
            u.port().map(|p| format!(":{p}")).unwrap_or_default()
        ),
        Err(_) => "an unreadable address".into(),
    }
}

/// The service name: `OTEL_SERVICE_NAME`, else `service.name` in `OTEL_RESOURCE_ATTRIBUTES`,
/// else `xenon-node`.
pub fn service_name(otel_service_name: Option<&str>, resource_attributes: Option<&str>) -> String {
    if let Some(name) = otel_service_name.map(str::trim).filter(|n| !n.is_empty()) {
        return name.to_string();
    }
    resource_attributes
        .into_iter()
        .flat_map(|attrs| attrs.split(','))
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| key.trim() == "service.name")
        .map(|(_, value)| value.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "xenon-node".to_string())
}

/// The Node's resource: its service and version, host and process, then whatever
/// `OTEL_RESOURCE_ATTRIBUTES` says (which wins), then the service name.
pub fn resource() -> Resource {
    let name = service_name(
        std::env::var("OTEL_SERVICE_NAME").ok().as_deref(),
        std::env::var("OTEL_RESOURCE_ATTRIBUTES").ok().as_deref(),
    );
    let mut defaults = vec![
        KeyValue::new("service.version", env!("CARGO_PKG_VERSION")),
        KeyValue::new("process.pid", i64::from(std::process::id())),
        KeyValue::new("os.type", std::env::consts::OS),
    ];
    if let Some(host) = host_name() {
        defaults.push(KeyValue::new("host.name", host));
    }
    Resource::builder_empty()
        .with_attributes(defaults)
        .with_detectors(&[
            Box::new(TelemetryResourceDetector),
            Box::new(EnvResourceDetector::new()),
        ])
        .with_service_name(name)
        .build()
}

#[cfg(unix)]
fn host_name() -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is ours and its length is passed; gethostname NUL-terminates within it
    // or leaves it untouched past the name.
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) };
    if rc != 0 {
        return None;
    }
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    let name = String::from_utf8_lossy(&buf[..end]).trim().to_string();
    (!name.is_empty()).then_some(name)
}

#[cfg(not(unix))]
fn host_name() -> Option<String> {
    std::env::var("COMPUTERNAME").ok().filter(|n| !n.is_empty())
}

/// The running exporter; flush it with [`Telemetry::shutdown`].
pub struct Telemetry {
    provider: SdkTracerProvider,
}

impl Telemetry {
    /// Export to OTLP HTTP/protobuf at `endpoint` (from [`endpoint`]); headers and sampler come
    /// from the standard `OTEL_*` variables. Needs a Tokio runtime.
    pub fn start(endpoint: &str, resource: Resource) -> anyhow::Result<Self> {
        // The Node's reqwest (rustls, the OS trust store), with no redirects: spans go to the
        // address the operator configured and nowhere else.
        let client = reqwest::Client::builder()
            .timeout(EXPORT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        // The SDK's own error would quote the endpoint; say only that it failed.
        let exporter = opentelemetry_otlp::SpanExporter::builder()
            .with_http()
            .with_protocol(opentelemetry_otlp::Protocol::HttpBinary)
            .with_http_client(client)
            .with_endpoint(endpoint)
            .build()
            .map_err(|_| anyhow::anyhow!("the OTLP exporter could not be built"))?;
        let config = BatchConfigBuilder::default()
            .with_max_queue_size(MAX_QUEUE)
            .with_max_export_batch_size(MAX_BATCH)
            .with_max_export_timeout(EXPORT_TIMEOUT)
            .build();
        // The async-runtime processor: the export runs on Tokio, where reqwest's client lives.
        let processor = BatchSpanProcessor::builder(exporter, runtime::Tokio)
            .with_batch_config(config)
            .build();
        let provider = SdkTracerProvider::builder()
            .with_span_processor(processor)
            .with_resource(resource)
            .build();
        Ok(Telemetry { provider })
    }

    /// The layer that turns the Node's [`TARGET`] spans into OpenTelemetry spans.
    pub fn layer<S>(&self) -> impl Layer<S>
    where
        S: tracing::Subscriber + for<'a> LookupSpan<'a>,
    {
        otel_layer(&self.provider)
    }

    /// Export what is queued, waiting [`SHUTDOWN_WAIT`] at most. The SDK's shutdown blocks, so
    /// it runs on a thread of its own that the process does not wait for.
    pub async fn shutdown(self) {
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let provider = self.provider;
        let spawned = std::thread::Builder::new()
            .name("otel-shutdown".into())
            .spawn(move || {
                let _ = done_tx.send(provider.shutdown());
            });
        if spawned.is_err() {
            return;
        }
        match tokio::time::timeout(SHUTDOWN_WAIT, done_rx).await {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(e))) => tracing::warn!(error = %e, "spans not all exported at shutdown"),
            _ => tracing::warn!("gave up exporting spans at shutdown"),
        }
    }
}

/// The OpenTelemetry layer over `provider`, admitting the Node's own spans only.
pub fn otel_layer<S>(provider: &SdkTracerProvider) -> impl Layer<S>
where
    S: tracing::Subscriber + for<'a> LookupSpan<'a>,
{
    tracing_opentelemetry::layer()
        .with_tracer(provider.tracer("xenon-node"))
        .with_location(false)
        .with_threads(false)
        .with_tracked_inactivity(false)
        .with_level(false)
        .with_target(false)
        // The hint keeps the global maximum level RUST_LOG's when nothing above INFO is traced.
        .with_filter(
            tracing_subscriber::filter::filter_fn(|meta| meta.is_span() && meta.target() == TARGET)
                .with_max_level_hint(tracing::Level::INFO),
        )
}

/// For the log output: everything but the Node's exported spans.
pub fn not_exported(meta: &tracing::Metadata<'_>) -> bool {
    meta.target() != TARGET
}

/// Libraries that log what they carry below `info`, so `RUST_LOG` cannot take them there:
/// `tungstenite` every frame and the upgrade request (the Node's credential, command results,
/// clipboard text, device log lines), `idevice` the messages to and from an iPhone (pairing
/// material, files read from it).
const LOGS_PAYLOADS: [&str; 2] = ["tungstenite", "idevice"];

fn no_payloads(meta: &tracing::Metadata<'_>) -> bool {
    let library = meta.target().split("::").next().unwrap_or_default();
    // Levels order by verbosity: DEBUG and TRACE are greater than INFO.
    *meta.level() <= tracing::Level::INFO || !LOGS_PAYLOADS.contains(&library)
}

/// The Node's log output, filtered by `filter` (`RUST_LOG`): the filter never decides what spans
/// are exported, the Node's exported spans never show in the log, and no filter makes a library
/// log payloads.
pub fn log_layer<S>(filter: tracing_subscriber::EnvFilter) -> impl Layer<S>
where
    S: tracing::Subscriber + for<'a> LookupSpan<'a>,
{
    log_layer_to(filter, std::io::stdout)
}

/// [`log_layer`] written to `writer`.
pub fn log_layer_to<S, W>(filter: tracing_subscriber::EnvFilter, writer: W) -> impl Layer<S>
where
    S: tracing::Subscriber + for<'a> LookupSpan<'a>,
    W: for<'a> tracing_subscriber::fmt::MakeWriter<'a> + Send + Sync + 'static,
{
    use tracing_subscriber::filter::FilterExt;
    tracing_subscriber::fmt::layer()
        .with_writer(writer)
        .with_filter(
            filter.and(
                // No hint of its own would leave the global maximum level unbounded (TRACE).
                tracing_subscriber::filter::filter_fn(|meta| {
                    not_exported(meta) && no_payloads(meta)
                })
                .with_max_level_hint(tracing::level_filters::LevelFilter::TRACE),
            ),
        )
}

struct Carrier<'a> {
    traceparent: &'a str,
    tracestate: Option<&'a str>,
}

impl Extractor for Carrier<'_> {
    fn get(&self, key: &str) -> Option<&str> {
        match key {
            "traceparent" => Some(self.traceparent),
            "tracestate" => self.tracestate,
            _ => None,
        }
    }
    fn keys(&self) -> Vec<&str> {
        vec!["traceparent", "tracestate"]
    }
}

/// The context a W3C `traceparent` (and `tracestate`) names, read by OpenTelemetry's own
/// propagator so the specification's rules hold (version ff, all-zero ids, malformed values are
/// no context). None for anything unreadable: the span then starts a trace of its own.
pub fn remote_context(traceparent: &str, tracestate: Option<&str>) -> Option<Context> {
    // Bounded before trimming, as the Hub does.
    if traceparent.len() > MAX_TRACEPARENT {
        return None;
    }
    let traceparent = traceparent.trim();
    if traceparent.is_empty() {
        return None;
    }
    let tracestate = tracestate.filter(|s| !s.is_empty() && s.len() <= MAX_TRACESTATE);
    let carrier = Carrier {
        traceparent,
        tracestate,
    };
    let cx = TraceContextPropagator::new().extract_with_context(&Context::new(), &carrier);
    cx.span().span_context().is_valid().then_some(cx)
}

/// [`remote_context`] of a protocol `trace` object (`automation.start`'s param).
pub fn context_of_value(trace: Option<&serde_json::Value>) -> Option<Context> {
    let trace = trace?;
    let parent = trace.get("traceparent")?.as_str()?;
    remote_context(parent, trace.get("tracestate").and_then(|v| v.as_str()))
}

/// [`remote_context`] of a tunnel request's `trace`.
pub fn context_of(trace: Option<&xenon_proto::TraceContext>) -> Option<Context> {
    let trace = trace?;
    remote_context(&trace.traceparent, trace.tracestate.as_deref())
}

/// Parent `span` to `parent` when there is one. Before the span is entered, or it has no effect.
pub fn set_parent(span: &Span, parent: Option<Context>) {
    if let Some(parent) = parent {
        let _ = span.set_parent(parent);
    }
}

/// The span's context, to parent later spans to (a no-op context when nothing is exported).
pub fn context(span: &Span) -> Option<Context> {
    let cx = span.context();
    let sc = cx.span().span_context().clone();
    // Only the ids are kept, not the span: a session holds this for as long as it runs.
    sc.is_valid()
        .then(|| Context::new().with_remote_span_context(sc))
}

pub fn set_attribute(span: &Span, key: &'static str, value: impl Into<opentelemetry::Value>) {
    span.set_attribute(key, value);
}

/// Mark the span failed, with a short reason.
pub fn set_error(span: &Span, message: impl Into<String>) {
    span.set_status(Status::error(message.into()));
}

/// The span of the Node starting an Appium session for `automation.start`.
pub fn automation_start(
    parent: Option<Context>,
    session_id: &str,
    udid: &str,
    platform: &str,
) -> Span {
    let span = tracing::info_span!(target: TARGET, "xenon.node.automation.start");
    set_parent(&span, parent);
    span.set_attribute(attr::SESSION_ID, session_id.to_string());
    span.set_attribute(attr::DEVICE_UDID, udid.to_string());
    span.set_attribute(attr::DEVICE_PLATFORM, platform.to_string());
    span
}

/// Waiting for Appium to answer: a child of the current span (the session's start).
pub fn appium_start() -> Span {
    tracing::info_span!(target: TARGET, "xenon.node.appium.start")
}

/// Starting the session's WebDriverAgent: a child of the current span.
pub fn wda_start() -> Span {
    tracing::info_span!(target: TARGET, "xenon.node.wda.start")
}

/// One WebDriver request through the tunnel, named by its route without ids, as the Hub names
/// its command spans.
pub fn command(parent: Option<Context>, method: &str, path: &str) -> Span {
    let route = route_of(path);
    let span = tracing::info_span!(
        target: TARGET,
        "xenon.node.command",
        otel.name = %format!("xenon.node.command {route}"),
        otel.kind = "server",
    );
    set_parent(&span, parent);
    span.set_attribute(attr::HTTP_METHOD, method.to_string());
    span.set_attribute(attr::COMMAND, route);
    span
}

/// End a command span with Appium's status: 4xx and 5xx are errors with W3C's error code.
pub fn command_reply(span: &Span, status: u16, body: &str) {
    // Nothing is traced: no need to read Appium's body.
    if span.is_disabled() {
        return;
    }
    span.set_attribute(attr::HTTP_STATUS, i64::from(status));
    if status >= 400 {
        // W3C's codes are short words; anything longer is not one, and is left off.
        let error = serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v["value"]["error"].as_str().map(str::to_string))
            .filter(|e| e.len() <= 64);
        if let Some(error) = &error {
            span.set_attribute(attr::WEBDRIVER_ERROR, error.clone());
        }
        set_error(span, error.unwrap_or_else(|| format!("status {status}")));
    }
}

/// A device's cleanup after a lease (no context comes with it: a trace of its own). Not the
/// lease's end reason: a person may have written it.
pub fn cleanup(udid: &str) -> Span {
    let span = tracing::info_span!(target: TARGET, "xenon.node.cleanup");
    span.set_attribute(attr::DEVICE_UDID, udid.to_string());
    span
}

/// The end of an Appium session (its logs and captures uploaded), under the session's start.
pub fn session_stop(parent: Option<Context>, udid: &str) -> Span {
    let span = tracing::info_span!(target: TARGET, "xenon.node.session.stop");
    set_parent(&span, parent);
    span.set_attribute(attr::DEVICE_UDID, udid.to_string());
    span
}

/// What a failed start still uploads (its logs): a trace of its own that follows from the start,
/// so the start's span ends when the start does, not when the uploads do.
pub fn after_failed_start() -> Span {
    let span = tracing::info_span!(target: TARGET, parent: None, "xenon.node.start.evidence");
    span.follows_from(Span::current());
    span
}

/// One artifact upload: a child of the current span. Never the signed URL.
pub fn artifact_upload(kind: &str, session_id: Option<&str>) -> Span {
    let span = tracing::info_span!(target: TARGET, "xenon.node.artifact.upload");
    span.set_attribute(attr::ARTIFACT_KIND, kind.to_string());
    if let Some(session) = session_id {
        span.set_attribute(attr::SESSION_ID, session.to_string());
    }
    span
}

/// Longer path segments are not route words: they are named `:seg`.
const MAX_SEGMENT: usize = 64;

/// The WebDriver route of a tunnelled path, without ids: `/session/abc/element/def/click` is
/// `/element/:id/click`, as the Hub names the same command (`routeOf`); `/session` (a create)
/// stays `/session`, a session's own `DELETE` is `/`.
pub fn route_of(path: &str) -> String {
    let path = path.split('?').next().unwrap_or("");
    let rest = match path.strip_prefix("/session/") {
        Some(after) => after.find('/').map_or("", |i| &after[i..]),
        None => path,
    };
    let parts: Vec<&str> = rest.split('/').collect();
    let named: Vec<String> = parts
        .iter()
        .enumerate()
        .map(|(i, part)| {
            if part.is_empty() {
                return String::new();
            }
            let before = if i > 0 { parts[i - 1] } else { "" };
            // A cookie's, attribute's, property's or CSS property's name is the test's own.
            if ["cookie", "attribute", "property", "css"].contains(&before) {
                return ":name".to_string();
            }
            let id = if ["element", "elements", "shadow", "frame", "window"].contains(&before) {
                part.len() >= 8
                    && part
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            } else {
                part.len() >= 16 && part.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
            };
            if id {
                ":id".to_string()
            } else if part.len() > MAX_SEGMENT {
                ":seg".to_string()
            } else {
                part.to_string()
            }
        })
        .collect();
    let joined = named.join("/");
    if joined.is_empty() {
        "/".to_string()
    } else {
        joined
    }
}

/// The process environment as a lookup, for [`enabled`].
pub fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry::trace::{SpanId, TraceId};
    use opentelemetry_sdk::trace::InMemorySpanExporter;
    use tracing_subscriber::layer::SubscriberExt;

    const TRACE: &str = "4bf92f3577b34da6a3ce929d0e0e4736";
    const PARENT: &str = "00f067aa0ba902b7";

    fn tp() -> String {
        format!("00-{TRACE}-{PARENT}-01")
    }

    #[test]
    fn reads_a_valid_traceparent_and_nothing_malformed() {
        let cx = remote_context(&tp(), Some("vendor=opaque")).unwrap();
        let sc = cx.span().span_context().clone();
        assert_eq!(sc.trace_id(), TraceId::from_hex(TRACE).unwrap());
        assert_eq!(sc.span_id(), SpanId::from_hex(PARENT).unwrap());
        assert!(sc.is_remote() && sc.is_sampled());
        assert_eq!(sc.trace_state().get("vendor"), Some("opaque"));
        for bad in [
            String::new(),
            "nonsense".into(),
            format!("ff-{TRACE}-{PARENT}-01"),
            format!("00-{}-{PARENT}-01", "0".repeat(32)),
            format!("00-{TRACE}-{}-01", "0".repeat(16)),
            format!("00-{TRACE}-{PARENT}"),
            format!("00-{TRACE}-{PARENT}-01{}", " ".repeat(300)),
            "x".repeat(MAX_TRACEPARENT + 1),
        ] {
            assert!(remote_context(&bad, None).is_none(), "accepted {bad:?}");
        }
        // An overlong tracestate is dropped, the parent kept.
        let cx = remote_context(&tp(), Some(&"a=b,".repeat(200))).unwrap();
        assert!(cx.span().span_context().trace_state().get("a").is_none());
    }

    #[test]
    fn reads_the_protocol_trace_object() {
        let value = serde_json::json!({ "traceparent": tp() });
        assert!(context_of_value(Some(&value)).is_some());
        assert!(context_of_value(Some(&serde_json::json!({ "traceparent": 7 }))).is_none());
        assert!(context_of_value(Some(&serde_json::json!("nope"))).is_none());
        assert!(context_of_value(None).is_none());
        let proto = xenon_proto::TraceContext {
            traceparent: tp(),
            tracestate: None,
        };
        assert!(context_of(Some(&proto)).is_some());
    }

    #[test]
    fn is_off_unless_an_otlp_endpoint_is_set() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(k, _)| *k == name)
                    .map(|(_, v)| v.to_string())
            }
        };
        assert!(!enabled(env(&[])));
        assert!(!enabled(env(&[("OTEL_EXPORTER_OTLP_ENDPOINT", " ")])));
        assert!(enabled(env(&[(
            "OTEL_EXPORTER_OTLP_ENDPOINT",
            "http://collector:4318"
        )])));
        assert!(enabled(env(&[(
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
            "http://collector:4318/v1/traces"
        )])));
        assert!(!enabled(env(&[
            ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318"),
            ("OTEL_SDK_DISABLED", "true"),
        ])));
    }

    #[test]
    fn resolves_the_endpoint_itself_and_refuses_one_it_cannot_read() {
        let env = |pairs: Vec<(&'static str, &'static str)>| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(k, _)| *k == name)
                    .map(|(_, v)| v.to_string())
            }
        };
        let base = "OTEL_EXPORTER_OTLP_ENDPOINT";
        let traces = "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT";
        assert_eq!(
            endpoint(env(vec![(base, " http://collector:4318/ ")])).unwrap(),
            "http://collector:4318/v1/traces"
        );
        assert_eq!(
            endpoint(env(vec![
                (base, "http://collector:4318"),
                (traces, "https://traces.example.test/otlp")
            ]))
            .unwrap(),
            "https://traces.example.test/otlp"
        );
        for (name, bad) in [
            (base, "collector:4318"),
            (base, "ftp://collector"),
            (base, "http://"),
            (traces, "not a url"),
            (traces, "grpc://collector:4317"),
        ] {
            let err = endpoint(env(vec![(name, bad)])).unwrap_err();
            assert!(err.starts_with(name), "{err}");
            assert!(!err.contains(bad), "the value leaked: {err}");
        }
        assert!(endpoint(env(vec![])).is_err());
        assert_eq!(
            endpoint_for_log("https://user:secret@collector:4318/v1/traces?k=v"),
            "https://collector:4318"
        );
    }

    #[test]
    fn rust_log_still_caps_the_global_max_level() {
        use tracing::level_filters::LevelFilter;
        let (_exporter, provider) = capture();
        use tracing::Subscriber as _;
        // The log's level, raised to INFO only by the exported spans: never TRACE, which would
        // make every debug! and trace! call site evaluate its filters. The subscriber's hint is
        // what LevelFilter::current() follows once it is the global default (main.rs); read
        // directly, since the global maximum is shared with tests running alongside.
        let current = |log: &str, spans: bool| {
            tracing_subscriber::registry()
                .with(log_layer(tracing_subscriber::EnvFilter::new(log)))
                .with(spans.then(|| otel_layer(&provider)))
                .max_level_hint()
        };
        assert_eq!(current("warn", true), Some(LevelFilter::INFO));
        assert_eq!(current("debug", true), Some(LevelFilter::DEBUG));
        assert_eq!(current("warn", false), Some(LevelFilter::WARN));
        assert_eq!(current("trace", false), Some(LevelFilter::TRACE));
    }

    #[test]
    fn names_the_service_xenon_node_unless_told_otherwise() {
        assert_eq!(service_name(None, None), "xenon-node");
        assert_eq!(service_name(Some(""), None), "xenon-node");
        assert_eq!(service_name(None, Some("service.name=lab-a,x=y")), "lab-a");
        assert_eq!(
            service_name(Some("lab-b"), Some("service.name=lab-a")),
            "lab-b"
        );
        assert_eq!(service_name(None, Some("deployment=prod")), "xenon-node");
    }

    #[test]
    fn names_routes_without_ids_as_the_hub_does() {
        assert_eq!(route_of("/session"), "/session");
        assert_eq!(
            route_of("/session/5a1b2c3d-0000-4444-8888-aaaaaaaaaaaa"),
            "/"
        );
        assert_eq!(route_of("/session/appium-1/source"), "/source");
        assert_eq!(
            route_of("/session/appium-1/element/0D4C2B3A-ffff-1111-2222-aaaaaaaaaaaa/click"),
            "/element/:id/click"
        );
        assert_eq!(
            route_of("/session/s/window/CDwindow-1234567890"),
            "/window/:id"
        );
        assert_eq!(route_of("/session/s/execute/sync?x=1"), "/execute/sync");
        assert_eq!(route_of("/status"), "/status");
        assert_eq!(
            route_of("/session/s/cookie/my-session-cookie"),
            "/cookie/:name"
        );
        assert_eq!(
            route_of("/session/s/element/0D4C2B3A-ffff/attribute/content-desc"),
            "/element/:id/attribute/:name"
        );
        assert_eq!(
            route_of("/session/s/element/0D4C2B3A-ffff/property/value"),
            "/element/:id/property/:name"
        );
        assert_eq!(
            route_of("/session/s/element/0D4C2B3A-ffff/css/color"),
            "/element/:id/css/:name"
        );
        assert_eq!(
            route_of(&format!("/session/s/appium/{}", "x".repeat(65))),
            "/appium/:seg"
        );
        assert_eq!(
            route_of(&format!("/session/s/appium/{}", "x".repeat(64))),
            format!("/appium/{}", "x".repeat(64))
        );
    }

    fn capture() -> (InMemorySpanExporter, SdkTracerProvider) {
        let exporter = InMemorySpanExporter::default();
        let provider = SdkTracerProvider::builder()
            .with_simple_exporter(exporter.clone())
            .build();
        (exporter, provider)
    }

    #[test]
    fn a_command_span_joins_the_hubs_and_carries_the_hubs_attributes() {
        let (exporter, provider) = capture();
        let subscriber = tracing_subscriber::registry().with(otel_layer(&provider));
        tracing::subscriber::with_default(subscriber, || {
            let span = command(
                remote_context(&tp(), None),
                "POST",
                "/session/appium-1/element",
            );
            command_reply(
                &span,
                404,
                r#"{"value":{"error":"no such element","message":"secret text"}}"#,
            );
            // Log lines and other targets' spans are never exported.
            span.in_scope(|| tracing::info!("not a span event"));
            let _other = tracing::info_span!("not.exported").entered();
        });
        let spans = exporter.get_finished_spans().unwrap();
        assert_eq!(spans.len(), 1, "{spans:?}");
        let span = &spans[0];
        assert_eq!(span.name, "xenon.node.command /element");
        assert_eq!(
            span.span_context.trace_id(),
            TraceId::from_hex(TRACE).unwrap()
        );
        assert_eq!(span.parent_span_id, SpanId::from_hex(PARENT).unwrap());
        assert!(span.events.is_empty());
        let get = |k: &str| {
            span.attributes
                .iter()
                .find(|kv| kv.key.as_str() == k)
                .map(|kv| kv.value.to_string())
        };
        assert_eq!(get(attr::COMMAND).as_deref(), Some("/element"));
        assert_eq!(get(attr::HTTP_STATUS).as_deref(), Some("404"));
        assert_eq!(
            get(attr::WEBDRIVER_ERROR).as_deref(),
            Some("no such element")
        );
        assert!(matches!(span.status, Status::Error { .. }));
        // Appium's message (which may quote what the test typed) is not on the span.
        assert!(!format!("{span:?}").contains("secret text"));
    }

    #[test]
    fn a_span_with_no_readable_parent_starts_its_own_trace() {
        let (exporter, provider) = capture();
        let subscriber = tracing_subscriber::registry().with(otel_layer(&provider));
        tracing::subscriber::with_default(subscriber, || {
            let _span = cleanup("pixel").entered();
        });
        let spans = exporter.get_finished_spans().unwrap();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].parent_span_id, SpanId::INVALID);
        assert_eq!(spans[0].name, "xenon.node.cleanup");
    }

    #[test]
    fn rust_log_filters_the_log_only_never_the_spans() {
        let (exporter, provider) = capture();
        // The Node's own stack (main.rs), with a log filter that would hide every info span.
        let subscriber = tracing_subscriber::registry()
            .with(log_layer(tracing_subscriber::EnvFilter::new("warn")))
            .with(Some(otel_layer(&provider)));
        tracing::subscriber::with_default(subscriber, || {
            let span = command(remote_context(&tp(), None), "GET", "/session/a/source");
            command_reply(&span, 200, "{}");
        });
        let spans = exporter.get_finished_spans().unwrap();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].parent_span_id, SpanId::from_hex(PARENT).unwrap());
    }

    #[test]
    fn the_resource_names_the_node_and_its_version() {
        let resource = resource();
        let get = |k: &'static str| resource.get(&opentelemetry::Key::new(k));
        assert_eq!(
            get("service.version").map(|v| v.to_string()).as_deref(),
            Some(env!("CARGO_PKG_VERSION"))
        );
        assert!(get("service.name").is_some());
        assert!(get("process.pid").is_some());
    }

    /// The real exporter, over the Node's own HTTP client, to a local listener: what a
    /// collector would receive.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn exports_over_otlp_http_and_flushes_at_shutdown() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let received = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut seen = Vec::new();
            let mut buf = [0u8; 8192];
            // Read the head (and as much of the body as comes), then answer 200.
            while !seen.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                seen.extend_from_slice(&buf[..n]);
            }
            socket
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n")
                .await
                .unwrap();
            String::from_utf8_lossy(&seen).to_string()
        });
        let telemetry = Telemetry::start(
            &format!("http://127.0.0.1:{port}/v1/traces"),
            Resource::builder_empty().build(),
        )
        .unwrap();
        let subscriber = tracing_subscriber::registry().with(telemetry.layer());
        tracing::subscriber::with_default(subscriber, || {
            let _span = cleanup("pixel").entered();
        });
        telemetry.shutdown().await;
        let head = tokio::time::timeout(Duration::from_secs(5), received)
            .await
            .expect("no export arrived")
            .unwrap();
        assert!(head.starts_with("POST /v1/traces "), "{head}");
        assert!(
            head.to_ascii_lowercase()
                .contains("content-type: application/x-protobuf"),
            "{head}"
        );
    }
}
