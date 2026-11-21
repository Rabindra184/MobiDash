//! Device screen streams: on stream.open the Node starts scrcpy on the device and opens an
//! outbound media channel to the Hub, sending H.264 frames and applying input the Hub forwards.

use crate::leases::LeaseBook;
use crate::scrcpy::{self, ACTION_DOWN, ACTION_MOVE, ACTION_UP};
use anyhow::{anyhow, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::AsyncWriteExt;
use tokio::task::AbortHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tracing::{info, warn};
use xenon_proto::{
    encode_media_frame, Command, CommandResult, InputEvent, MediaInput, MediaMeta, TouchAction,
};

pub struct Streams {
    adb: String,
    /// e.g. ws://hub:4723/ws/nodes/media/
    media_base: String,
    identity: Mutex<Option<(String, String)>>,
    running: Mutex<HashMap<String, AbortHandle>>,
    book: Arc<Mutex<LeaseBook>>,
}

/// The media channel prefix on the same Hub as the Node endpoint.
pub fn media_base(hub_url: &str) -> String {
    let origin = match hub_url.find("://") {
        Some(i) => match hub_url[i + 3..].find('/') {
            Some(j) => &hub_url[..i + 3 + j],
            None => hub_url,
        },
        None => hub_url,
    };
    format!("{origin}{}", xenon_proto::NODE_MEDIA_WS_PREFIX)
}

impl Streams {
    pub fn new(adb: String, hub_url: &str, book: Arc<Mutex<LeaseBook>>) -> Self {
        Streams {
            adb,
            media_base: media_base(hub_url),
            identity: Mutex::new(None),
            running: Mutex::new(HashMap::new()),
            book,
        }
    }

    /// The credential the media channel authenticates with; set once the Hub welcomes the Node.
    pub fn set_identity(&self, node_id: &str, credential: &str) {
        *self.identity.lock().unwrap() = Some((node_id.to_string(), credential.to_string()));
    }

    pub async fn open(self: Arc<Self>, command: &Command) -> CommandResult {
        let id = &command.command_id;
        let Some(stream_id) = command
            .params
            .get("stream_id")
            .and_then(Value::as_str)
            .map(String::from)
        else {
            return CommandResult::error(id, "invalid_params", "stream_id is required");
        };
        let max_size = command
            .params
            .get("max_size")
            .and_then(Value::as_u64)
            .unwrap_or(1280)
            .clamp(320, 4096) as u32;
        if self.running.lock().unwrap().contains_key(&stream_id) {
            return CommandResult::ok(id, object(json!({ "stream_id": stream_id })));
        }
        match self
            .clone()
            .start(&command.device_udid, &stream_id, max_size)
            .await
        {
            Ok((width, height)) => CommandResult::ok(
                id,
                object(json!({ "stream_id": stream_id, "width": width, "height": height })),
            ),
            Err(e) => {
                warn!(device = command.device_udid, error = %e, "could not start stream");
                CommandResult::error(id, "stream_failed", format!("{e:#}"))
            }
        }
    }

    pub fn close(&self, command: &Command) -> CommandResult {
        let stream_id = command
            .params
            .get("stream_id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if let Some(task) = self.running.lock().unwrap().remove(stream_id) {
            task.abort();
            info!(
                device = command.device_udid,
                stream_id, "stream closed by Hub"
            );
        }
        CommandResult::ok(&command.command_id, Map::new())
    }

    /// Stop every stream, e.g. when the Hub connection is lost and the Hub forgets them.
    pub fn close_all(&self) {
        for (_, task) in self.running.lock().unwrap().drain() {
            task.abort();
        }
    }

    async fn start(
        self: Arc<Self>,
        udid: &str,
        stream_id: &str,
        max_size: u32,
    ) -> Result<(u32, u32)> {
        let (node_id, credential) = self
            .identity
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| anyhow!("not connected to the Hub"))?;
        let mut session = scrcpy::start(&self.adb, udid, max_size).await?;

        let mut request = format!("{}{}", self.media_base, stream_id).into_client_request()?;
        request
            .headers_mut()
            .insert("x-xenon-node-id", HeaderValue::from_str(&node_id)?);
        request.headers_mut().insert(
            "x-xenon-node-credential",
            HeaderValue::from_str(&credential)?,
        );
        let (socket, _) = connect_async(request)
            .await
            .context("opening the media channel")?;
        let (mut sink, mut inbound) = socket.split();

        let meta = MediaMeta {
            codec: "h264".into(),
            width: session.width,
            height: session.height,
        };
        sink.send(WsMessage::Text(serde_json::to_string(&meta)?))
            .await?;
        let (width, height) = (session.width, session.height);
        info!(device = udid, stream_id, width, height, "stream started");

        let udid = udid.to_string();
        let stream_key = stream_id.to_string();
        let streams = self.clone();
        // read_frame is not cancellation-safe: dropped mid-frame it loses bytes and the stream
        // desynchronizes. It runs in its own task and hands over whole frames, so the select
        // below can wake for input at any time.
        let mut video = session
            .video
            .take()
            .expect("a new session has its video socket");
        let (frames_tx, mut frames) = tokio::sync::mpsc::channel(120);
        let reader = tokio::spawn(async move {
            loop {
                let frame = scrcpy::read_frame(&mut video).await;
                let failed = frame.is_err();
                if frames_tx.send(frame).await.is_err() || failed {
                    return;
                }
            }
        });
        let task = tokio::spawn(async move {
            let _reader = AbortOnDrop(reader);
            let outcome: Result<()> = async {
                loop {
                    tokio::select! {
                        frame = frames.recv() => {
                            let frame = frame.ok_or_else(|| anyhow!("video reader stopped"))??;
                            let bytes = encode_media_frame(frame.config, frame.keyframe, frame.pts_us, &frame.data);
                            sink.send(WsMessage::Binary(bytes)).await?;
                        }
                        message = inbound.next() => match message {
                            None | Some(Ok(WsMessage::Close(_))) => return Ok(()),
                            Some(Err(e)) => return Err(e.into()),
                            Some(Ok(WsMessage::Text(text))) => {
                                if let Some(bytes) = streams.control_bytes(&udid, &text, session.width, session.height) {
                                    session.control.write_all(&bytes).await?;
                                }
                            }
                            Some(Ok(_)) => {}
                        },
                    }
                }
            }
            .await;
            match outcome {
                Ok(()) => info!(device = udid, "stream ended by Hub"),
                Err(e) => warn!(device = udid, error = %e, "stream stopped"),
            }
            streams.running.lock().unwrap().remove(&stream_key);
            // Dropping the session stops scrcpy and removes its port forward.
        });
        self.running
            .lock()
            .unwrap()
            .insert(stream_id.to_string(), task.abort_handle());
        Ok((width, height))
    }

    /// Turn a forwarded input event into scrcpy control bytes, if the lease allows it.
    fn control_bytes(&self, udid: &str, text: &str, width: u32, height: u32) -> Option<Vec<u8>> {
        let input: MediaInput = match serde_json::from_str(text) {
            Ok(input) => input,
            Err(e) => {
                warn!(device = udid, error = %e, "ignoring malformed input");
                return None;
            }
        };
        let token: u64 = input.fencing_token.parse().ok()?;
        // The Hub already checked the lease; the Node checks again so a stale Hub cannot drive it.
        if !self.book.lock().unwrap().allows_input(udid, token) {
            warn!(
                device = udid,
                token, "refusing input from a lease that is not current"
            );
            return None;
        }
        Some(match input.event {
            InputEvent::Touch { action, x, y } => {
                let action = match action {
                    TouchAction::Down => ACTION_DOWN,
                    TouchAction::Move => ACTION_MOVE,
                    TouchAction::Up => ACTION_UP,
                };
                let clamp =
                    |v: f64, max: u32| v.round().clamp(0.0, max.saturating_sub(1) as f64) as i32;
                scrcpy::touch(
                    action,
                    clamp(x, width),
                    clamp(y, height),
                    width as u16,
                    height as u16,
                )
            }
            InputEvent::Key { keycode } => scrcpy::key_press(keycode),
            InputEvent::Text { text } => scrcpy::text(&text.chars().take(300).collect::<String>()),
        })
    }
}

/// Stops a spawned task when its owner goes away, so an aborted stream also stops its reader.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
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
    use xenon_proto::CommandType;

    fn grant(token: u64) -> Command {
        Command {
            command_id: format!("g{token}"),
            command_type: CommandType::LeaseGrant,
            device_udid: "pixel".into(),
            fencing_token: token.to_string(),
            deadline: "2999-01-01T00:00:00Z".into(),
            params: Map::new(),
        }
    }

    #[test]
    fn derives_the_media_prefix_from_the_node_endpoint() {
        assert_eq!(
            media_base("ws://hub:4723/ws/nodes"),
            "ws://hub:4723/ws/nodes/media/"
        );
        assert_eq!(
            media_base("wss://hub.example.com/ws/nodes"),
            "wss://hub.example.com/ws/nodes/media/"
        );
    }

    #[test]
    fn applies_input_only_under_the_current_lease() {
        let book = Arc::new(Mutex::new(LeaseBook::default()));
        let streams = Streams::new("adb".into(), "ws://hub/ws/nodes", book.clone());
        let touch = |token: u64| {
            format!(
                r#"{{"type":"input","fencing_token":"{token}","event":{{"kind":"touch","action":"down","x":5000,"y":-3}}}}"#
            )
        };
        // No lease at all: refused.
        assert!(streams
            .control_bytes("pixel", &touch(1), 576, 1280)
            .is_none());

        book.lock().unwrap().apply(&grant(5));
        let bytes = streams
            .control_bytes("pixel", &touch(5), 576, 1280)
            .expect("current lease");
        // Coordinates are clamped to the screen.
        assert_eq!(&bytes[10..14], &575i32.to_be_bytes());
        assert_eq!(&bytes[14..18], &0i32.to_be_bytes());

        // A newer lease supersedes the old token.
        book.lock().unwrap().apply(&grant(6));
        assert!(streams
            .control_bytes("pixel", &touch(5), 576, 1280)
            .is_none());
        assert!(streams
            .control_bytes("pixel", &touch(6), 576, 1280)
            .is_some());
        assert!(streams
            .control_bytes("pixel", "not json", 576, 1280)
            .is_none());
    }
}
