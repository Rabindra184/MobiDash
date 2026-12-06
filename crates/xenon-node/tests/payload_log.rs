//! What goes over the Node's connections stays out of its log, even with `RUST_LOG=trace`. A file
//! of its own: it installs the process's global log subscriber.

use futures_util::{SinkExt, StreamExt};
use idevice::xpc::{XPCMessage, XPCObject};
use std::io::Write;
use std::sync::{Arc, Mutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn hex(text: &str) -> String {
    text.bytes().map(|b| format!("{b:02x}")).collect()
}

#[tokio::test]
async fn payloads_are_not_logged_at_trace_level() {
    let log = Log::default();
    let writer = log.clone();
    tracing_subscriber::registry()
        .with(xenon_node::telemetry::log_layer_to(
            tracing_subscriber::EnvFilter::new("trace,tungstenite=trace,idevice=trace"),
            move || writer.clone(),
        ))
        // As in `main.rs`, where the spans layer is absent without an OTLP endpoint.
        .with(None::<tracing_subscriber::layer::Identity>)
        .init();

    // A channel to the Hub, as the Node opens one: its credential on the upgrade request.
    let (ours, theirs) = tokio::io::duplex(64 * 1024);
    let hub = tokio::spawn(async move {
        let mut socket = tokio_tungstenite::accept_async(theirs).await.unwrap();
        let asked = socket.next().await.unwrap().unwrap();
        socket.send(asked).await.unwrap();
    });
    let mut request = "ws://hub.test/ws/nodes".into_client_request().unwrap();
    request
        .headers_mut()
        .insert("authorization", "Bearer node-credential".parse().unwrap());
    let (mut node, _) = tokio_tungstenite::client_async(request, ours)
        .await
        .unwrap();
    node.send(Message::Text("copied-secret".into()))
        .await
        .unwrap();
    node.next().await.unwrap().unwrap();
    hub.await.unwrap();

    // A message from an iPhone, as its library decodes one.
    let reply = XPCMessage::new(None, Some(XPCObject::String("phone-secret".into())), None);
    XPCMessage::decode(&reply.encode(1).unwrap()).unwrap();

    tracing::trace!("the Node's own trace line");

    let written = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    assert!(
        written.contains("the Node's own trace line") && written.contains("tokio_tungstenite"),
        "trace logging is off, so this test proves nothing"
    );
    let leaked: Vec<&str> = ["copied-secret", "node-credential", "phone-secret"]
        .into_iter()
        .filter(|secret| written.contains(secret) || written.contains(&hex(secret)))
        .collect();
    assert!(leaked.is_empty(), "in the log: {leaked:?}");
}
