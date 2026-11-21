//! Contract test: the shared protocol fixtures, also run by the TypeScript Hub's tests.

use serde_json::Value;
use std::path::PathBuf;
use xenon_proto::{encode, parse, parse_hub_message, Body, ProtocolError};

fn fixtures(name: &str) -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../proto/node-v1/fixtures")
        .join(name);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).unwrap()
}

#[test]
fn accepts_every_valid_fixture_and_round_trips_it() {
    let valid = fixtures("valid.json");
    assert!(valid.len() >= 10);
    for (index, fixture) in valid.iter().enumerate() {
        let parsed = parse(&fixture.to_string())
            .unwrap_or_else(|e| panic!("valid fixture {index} rejected: {e}"));
        assert_eq!(parsed.body.type_name(), fixture["type"], "fixture {index}");
        let again = parse(&encode(parsed.seq, &parsed.body)).unwrap();
        assert_eq!(again, parsed, "fixture {index} does not round-trip");
    }
}

#[test]
fn rejects_every_invalid_fixture() {
    for fixture in fixtures("invalid.json") {
        let why = fixture["why"].as_str().unwrap();
        assert!(
            parse(&fixture["message"].to_string()).is_err(),
            "accepted: {why}"
        );
    }
}

#[test]
fn reports_an_unsupported_version_distinctly() {
    let text = r#"{"protocol_version":2,"seq":0,"type":"node.heartbeat","payload":{}}"#;
    assert_eq!(parse(text), Err(ProtocolError::UnsupportedVersion(2)));
}

#[test]
fn keeps_a_64_bit_fencing_token_exact() {
    let command = fixtures("valid.json")
        .into_iter()
        .find(|m| m["type"] == "command")
        .unwrap();
    match parse_hub_message(&command.to_string()).unwrap().body {
        Body::Command(c) => assert_eq!(c.fencing_token(), 9_007_199_254_740_993),
        other => panic!("expected a command, got {other:?}"),
    }
}

#[test]
fn a_node_refuses_messages_only_a_node_may_send() {
    let text = r#"{"protocol_version":1,"seq":0,"type":"node.heartbeat","payload":{}}"#;
    assert!(parse_hub_message(text).is_err());
}
