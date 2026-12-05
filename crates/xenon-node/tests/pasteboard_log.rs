//! Nothing the pasteboard thread handles reaches the log, whatever `RUST_LOG` says
//! (docs/adr/0029). Only that thread: this is not about what is sent on to the Hub. A file of its
//! own: it installs the process's global log subscriber.

use idevice::xpc::{XPCMessage, XPCObject};
use std::io::Write;
use std::sync::{Arc, Mutex};
use xenon_node::ios_pasteboard::unlogged;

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

/// What the library does with a reply from the phone.
fn decode(text: &str) {
    let message = XPCMessage::new(None, Some(XPCObject::String(text.into())), None);
    XPCMessage::decode(&message.encode(1).unwrap()).unwrap();
}

/// What is dropped with the thread's runtime, such as a tunnel still running on it.
struct DecodesWhenDropped;

impl Drop for DecodesWhenDropped {
    fn drop(&mut self) {
        decode("copied-at-teardown");
    }
}

#[tokio::test]
async fn what_the_pasteboard_thread_decodes_is_never_logged() {
    let log = Log::default();
    let writer = log.clone();
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_writer(move || writer.clone())
        .init();

    decode("logged-elsewhere");
    unlogged("pasteboard-test".into(), || async {
        decode("copied-secret");
        // The user-space tunnel runs as a task of the same runtime.
        tokio::spawn(async { decode("copied-in-a-task") })
            .await
            .unwrap();
        let held = DecodesWhenDropped;
        tokio::spawn(async move {
            let _held = held;
            std::future::pending::<()>().await
        });
    })
    .await
    .unwrap();
    // Time for a teardown that came after the answer.
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;

    let written = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    assert!(
        written.contains("logged-elsewhere"),
        "the library no longer logs what it decodes; this test proves nothing"
    );
    assert!(!written.contains("copied-secret"), "{written}");
    assert!(!written.contains("copied-in-a-task"), "{written}");
    assert!(!written.contains("copied-at-teardown"), "{written}");
}
