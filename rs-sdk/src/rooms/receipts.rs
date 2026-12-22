use super::{RoomCreateOptions, RoomMemberTarget, RoomParticipantReceipt};
use crate::{ClientConfig, HyperCliClient};
use mockito::{Matcher, Server};
use secrecy::SecretString;
use serde_json::json;
use url::Url;

fn client(server: &Server) -> HyperCliClient {
    HyperCliClient::new(ClientConfig {
        api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
        api_key: SecretString::from("test-key"),
        trace_file: None,
        timeout: None,
    })
    .unwrap()
}

#[test]
fn guided_creation_preserves_parent_prompt_and_child_id() {
    let mut server = Server::new();
    let text = "  調査\r\n";
    let request = server
        .mock("POST", "/agents/rooms")
        .match_body(Matcher::Json(json!({
            "agents":["a"], "title":null, "purpose":"ops", "style":"", "rules":[],
            "token_limit":null, "agent_turn_limit":null, "firstMessage":text
        })))
        .with_body(
            json!({
                "id":"p", "session_id":"c", "status":"live", "prompt":text, "prompt_conflict":false
            })
            .to_string(),
        )
        .create();
    let client = client(&server);
    let options = RoomCreateOptions {
        purpose: Some("ops".into()),
        first_message: Some(text.into()),
        ..Default::default()
    };
    let receipt = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(
            client
                .rooms()
                .create_guided_room_with_prompt(&["a".into()], &options),
        )
        .unwrap();
    request.assert();
    assert_eq!(receipt.room.session_id.as_deref(), Some("c"));
    assert_eq!(receipt.prompt.as_deref(), Some(text));
    assert_eq!(receipt.prompt_conflict, Some(false));
}

#[test]
fn granular_patch_preserves_null_zero_and_empty_prompt() {
    let mut server = Server::new();
    let body = json!({"prompt":"", "token_limit":null, "agent_turn_limit":0});
    let request = server
        .mock("PATCH", "/agents/rooms/p")
        .match_body(Matcher::Json(body.clone()))
        .with_body(
            json!({
                "id":"p", "status":"live", "prompt":"", "prompt_conflict":true,
                "token_limit":null, "agent_turn_limit":0
            })
            .to_string(),
        )
        .create();
    let client = client(&server);
    let receipt = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(
            client
                .rooms()
                .update_room_parent_with_prompt("p", body.as_object().unwrap()),
        )
        .unwrap();
    request.assert();
    assert_eq!(receipt.room.token_limit, None);
    assert_eq!(receipt.room.agent_turn_limit, Some(0));
    assert_eq!(receipt.prompt.as_deref(), Some(""));
    assert_eq!(receipt.prompt_conflict, Some(true));
}

#[test]
fn participant_receipt_preserves_period_and_conflict() {
    let mut server = Server::new();
    let request = server
        .mock("POST", "/agents/sessions/c/room/participants")
        .match_body(Matcher::Json(
            json!({"email":"a@example.org", "member_grant_id":"period"}),
        ))
        .with_body(
            json!({
                "id":"c", "session_id":"c", "room_id":"p", "kind":"room", "status":"live",
                "agents":[], "users":[], "agent_turn_limit":25, "setup_revision":1,
                "prompt":"exact\r\n", "prompt_conflict":true
            })
            .to_string(),
        )
        .create();
    let client = client(&server);
    let target = RoomMemberTarget::Email("a@example.org".into());
    let receipt = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(
            client
                .rooms()
                .add_room_participant_with_prompt("c", &target, Some("period")),
        )
        .unwrap();
    request.assert();
    assert!(matches!(receipt.room, RoomParticipantReceipt::Joined(_)));
    assert_eq!(receipt.prompt.as_deref(), Some("exact\r\n"));
    assert_eq!(receipt.prompt_conflict, Some(true));
}

#[test]
fn unjoined_participant_receipt_omits_prompt_metadata() {
    let mut server = Server::new();
    let request = server
        .mock("POST", "/agents/sessions/c/room/participants")
        .match_body(Matcher::Json(json!({"user_id":"u"})))
        .with_body(
            json!({
                "id":"c", "room_id":"p", "title":null, "has_access":false,
                "prompt":"private", "prompt_conflict":true
            })
            .to_string(),
        )
        .create();
    let client = client(&server);
    let target = RoomMemberTarget::UserId("u".into());
    let receipt = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(
            client
                .rooms()
                .add_room_participant_with_prompt("c", &target, None),
        )
        .unwrap();
    request.assert();
    assert!(matches!(receipt.room, RoomParticipantReceipt::Unjoined(_)));
    assert_eq!(receipt.prompt, None);
    assert_eq!(receipt.prompt_conflict, None);
}
