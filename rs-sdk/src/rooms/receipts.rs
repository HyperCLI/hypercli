use super::{RoomCreateOptions, RoomMemberTarget, RoomParticipantReceipt};
use crate::room_peer::Server;
use crate::{ClientConfig, HyperCliClient};
use mockito::Matcher;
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
fn participant_access_checks_scope_and_rows() {
    let server = Server::new("test-key");
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let rooms = client.rooms();
        let child: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/room-access.json")).unwrap();
        let rid = child["room_id"].as_str().unwrap();
        let sid = child["session_id"].as_str().unwrap();
        let mut parent = child.clone();
        parent["session_id"] = json!(null);
        parent["participants"][0]["access"] = json!("room");
        parent["participants"][0]["can_post"] = json!(false);
        parent["participants"][1]["access"] = json!("room");
        parent["participants"][1]["can_read"] = json!(false);
        parent["participants"][1]["session_grant_id"] = json!(null);
        let path = json!({"op":"listRoomParticipants","roomId":rid});
        let mock = server
            .mock(path.clone())
            .with_body(parent.to_string())
            .create();
        let result = rooms
            .list_room_participants(&rid.replace('-', ""))
            .await
            .unwrap();
        assert_eq!(result.room_id, rid);
        assert!(!result.participants[1].can_read);
        mock.assert();
        parent["room_id"] = json!(sid);
        let mock = server
            .mock(path.clone())
            .with_body(parent.to_string())
            .create();
        assert!(rooms.list_room_participants(rid).await.is_err());
        mock.assert();
        assert!(rooms.list_room_participants("bad/path").await.is_err());
        let path = json!({"op":"listRoomSessionParticipants","sessionId":sid});
        let mock = server
            .mock(path.clone())
            .with_body(child.to_string())
            .create();
        let result = rooms.list_room_session_participants(sid).await.unwrap();
        assert_eq!(result.participants[1].handle, "atlas");
        mock.assert();
        let denied = server
            .mock(path.clone())
            .with_status(403)
            .expect(1)
            .create();
        assert!(matches!(
            rooms.list_room_session_participants(sid).await,
            Err(crate::HyperCliError::RoomStatus {
                status: reqwest::StatusCode::FORBIDDEN,
                ..
            })
        ));
        denied.assert();
        for (pointer, value) in [
            ("/session_id", json!(rid)),
            ("/participants/1/room_role", json!("admin")),
            ("/participants/1/session_grant_id", json!(null)),
            ("/participants/1/can_read", json!(1)),
            ("/participants/1", child["participants"][0].clone()),
        ] {
            let mut bad = child.clone();
            *bad.pointer_mut(pointer).unwrap() = value;
            let mock = server
                .mock(path.clone())
                .with_body(bad.to_string())
                .create();
            assert!(rooms.list_room_session_participants(sid).await.is_err());
            mock.assert();
        }
    });
}

#[test]
fn child_pages_and_budgets_cannot_fabricate_absence() {
    let server = Server::new("test-key");
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let rooms = client.rooms();
        for value in [
            json!({}),
            json!({"items":null}),
            json!({"items":[],"next_cursor":42}),
            json!({"items":[],"next_cursor":false}),
        ] {
            let mock = server
                .mock(json!({"roomId": "r", "op": "listRoomSessions"}))
                .with_body(value.to_string())
                .create();
            assert!(rooms.list_room_sessions("r", None).await.is_err());
            mock.assert();
        }
        for key in [
            "agent_turn_limit",
            "token_limit",
            "effective_token_limit",
            "effective_agent_turn_limit",
        ] {
            let mut value = json!({
                "agent_turn_limit":null, "token_limit":null,
                "effective_token_limit":null, "effective_agent_turn_limit":0
            });
            value.as_object_mut().unwrap().remove(key);
            let mock = server
                .mock(json!({"sessionId": "c", "op": "getSessionBudgets"}))
                .with_body(value.to_string())
                .create();
            assert!(rooms.get_room_session_budgets("c").await.is_err());
            mock.assert();
            let patch = server
                .mock(json!({"sessionId": "c", "op": "updateSessionBudgets"}))
                .with_body(value.to_string())
                .create();
            let changes = super::SessionBudgetPatch {
                token_limit: Some(None),
                agent_turn_limit: None,
            };
            assert!(rooms
                .update_room_session_budgets("c", &changes)
                .await
                .is_err());
            patch.assert();
        }
    });
}

#[test]
fn budgets_are_required_only_on_visible_records() {
    let parent =
        json!({"id":"r","status":"live","rules":[],"token_limit":null,"agent_turn_limit":0});
    let joined = json!({"id":"c","room_id":"r","title":null,"has_access":true,"token_limit":0,"agent_turn_limit":null});
    let detail = json!({"id":"c","room_id":"r","session_id":"c","kind":"room","status":"live",
        "agents":[],"users":[],"rules":[],"setup_revision":1,"token_limit":0,"agent_turn_limit":4,
        "configured_token_limit":0,"configured_agent_turn_limit":null});
    let room = super::room_parent_from_wire(parent.as_object().unwrap()).unwrap();
    assert_eq!((room.token_limit, room.agent_turn_limit), (None, Some(0)));
    let child = super::RoomsClient::child(joined.as_object().unwrap(), "r").unwrap();
    assert_eq!((child.token_limit, child.agent_turn_limit), (Some(0), None));
    let record = super::room_record_from_wire(detail.as_object().unwrap()).unwrap();
    assert_eq!((record.token_limit, record.agent_turn_limit), (Some(0), 4));
    assert_eq!(
        (
            record.configured_token_limit,
            record.configured_agent_turn_limit
        ),
        (Some(0), None)
    );
    for key in ["token_limit", "agent_turn_limit"] {
        let mut bad = parent.clone();
        bad.as_object_mut().unwrap().remove(key);
        assert!(super::room_parent_from_wire(bad.as_object().unwrap()).is_err());
        let mut bad = joined.clone();
        bad.as_object_mut().unwrap().remove(key);
        assert!(super::RoomsClient::child(bad.as_object().unwrap(), "r").is_err());
        bad.as_object_mut().unwrap().remove("has_access");
        assert!(super::RoomsClient::child(bad.as_object().unwrap(), "r").is_err());
    }
    for key in [
        "token_limit",
        "agent_turn_limit",
        "configured_token_limit",
        "configured_agent_turn_limit",
    ] {
        let mut bad = detail.clone();
        bad.as_object_mut().unwrap().remove(key);
        assert!(super::room_record_from_wire(bad.as_object().unwrap()).is_err());
    }
    let sparse = json!({"id":"c","room_id":"r","title":null,"has_access":false});
    let child = super::RoomsClient::child(sparse.as_object().unwrap(), "r").unwrap();
    assert_eq!(
        (child.has_access, child.token_limit, child.agent_turn_limit),
        (Some(false), None, None)
    );
}

#[test]
fn grant_bindings_and_revocation_fields_are_not_interchangeable() {
    let server = Server::new("test-key");
    let client = client(&server);
    let rt = tokio::runtime::Runtime::new().unwrap();
    let rooms = client.rooms();
    let path = json!({"op":"issueSessionMember","sessionId":"c","grantId":"g"});
    let mut period = json!({"id":"g","session_id":"c","subject_type":"agent","subject_id":"a",
        "role":"member","created_at":"2026-01-01","created_by_type":"user","created_by_id":"creator"});
    let subject = super::RoomGrantSubject {
        subject_type: "agent",
        subject_id: "a",
        member_grant_id: Some("p"),
    };
    for binding in [
        json!("other"),
        json!(null),
        json!(""),
        json!(42),
        json!("p"),
    ] {
        period["member_grant_id"] = binding.clone();
        let post = server
            .mock(path.clone())
            .with_body(period.to_string())
            .create();
        let result =
            rt.block_on(rooms.issue_member(super::GrantResource::RoomSessions, "c", "g", &subject));
        assert_eq!(result.is_ok(), binding == "p");
        post.assert();
    }
    period["subject_type"] = json!("user");
    period["member_grant_id"] = json!("original");
    let post = server
        .mock(path.clone())
        .with_body(period.to_string())
        .create();
    let human = super::RoomGrantSubject {
        subject_type: "user",
        ..subject
    };
    let receipt = rt
        .block_on(rooms.issue_member(super::GrantResource::RoomSessions, "c", "g", &human))
        .unwrap();
    assert_eq!(receipt.member_grant_id.as_deref(), Some("original"));
    post.assert();
    period["revoked_at"] = json!("2026-01-02");
    period["revoked_by_type"] = json!("user");
    period["revoked_by_id"] = json!("creator");
    let mut invalid_actor = period.clone();
    invalid_actor["revoked_by_type"] = json!("other");
    assert!(super::grant_period_from_wire(&invalid_actor).is_err());
    for key in [
        "revoked_at",
        "revoked_by_type",
        "revoked_by_id",
        "revoked_under_room_grant_id",
        "removed_with_member_grant_id",
    ] {
        for value in [json!(false), json!(" ")] {
            let mut bad = period.clone();
            bad[key] = value;
            let revoke = server
                .mock(json!({"sessionId": "c", "grantId": "g", "op": "revokeSessionMember"}))
                .with_body(bad.to_string())
                .create();
            assert!(rt
                .block_on(rooms.revoke_member(super::GrantResource::RoomSessions, "c", "g"))
                .is_err());
            revoke.assert();
        }
    }
}

#[test]
fn mismatched_write_receipts_are_rejected() {
    let server = Server::new("test-key");
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let rooms = client.rooms();
        let patch = server
            .mock(json!({"roomId": "r", "op": "updateRoom"}))
            .with_body(r#"{"id":"other","status":"live","rules":[],"token_limit":null,"agent_turn_limit":null}"#)
            .create();
        assert!(rooms.update_room("r", &Default::default()).await.is_err());
        patch.assert();
        for (value, expected) in [
            (
                json!({"id":"r","room_id":"r","token_limit":null,"agent_turn_limit":null}),
                "Invalid room session record",
            ),
            (
                json!({"id":"c","room_id":"r","has_access":false}),
                "Invalid room creation access",
            ),
            (
                json!({"id":" ","room_id":"r","token_limit":null,"agent_turn_limit":null}),
                "Invalid room session record",
            ),
        ] {
            let post = server
                .mock(json!({"roomId": "r", "op": "createRoomSession"}))
                .with_status(201)
                .with_body(value.to_string())
                .create();
            assert!(matches!(
                rooms.create_room_session("r", &["agent".into()], &Default::default()).await,
                Err(crate::HyperCliError::InvalidResponse(detail)) if detail == expected
            ));
            post.assert();
        }
        let receipt = json!({
            "id":"g","room_id":"r","subject_type":"user","subject_id":"u",
            "role":"admin","member_grant_id":"p","created_at":"2026-01-01",
            "created_by_type":"user","created_by_id":"creator"
        });
        for key in ["id", "room_id", "subject_type", "subject_id", "role"] {
            let mut bad = receipt.clone();
            bad[key] = json!("other");
            let post = server
                .mock(json!({"roomId": "r", "grantId": "g", "op": "issueRoomMember"}))
                .with_body(bad.to_string())
                .create();
            assert!(rooms.issue_room_admin("r", "g", "u", "p").await.is_err());
            post.assert();
        }
        let post = server
            .mock(json!({"roomId": "r", "grantId": "g", "op": "revokeRoomMember"}))
            .with_body(receipt.to_string())
            .create();
        assert!(rooms
            .revoke_member(super::GrantResource::Rooms, "r", "g")
            .await
            .is_err());
        post.assert();
        let message_id = "00000000-0000-4000-8000-000000000001";
        let options = super::RoomMessageOptions {
            message_id: Some(message_id),
            ..Default::default()
        };
        for value in [
            json!({"session_id":"c","message_id":message_id}),
            json!({"session_id":"c","message_id":message_id,"body":"hello","seq":1,
                "sender_id":"u","sender_name":"A","epoch_id":"e","fanout":{"a":"false"}}),
        ] {
            let post = server
                .mock(json!({"sessionId": "c", "op": "createRoomMessage"}))
                .with_status(201)
                .with_body(value.to_string())
                .create();
            assert!(matches!(
                rooms.create_room_message("c", "hello", &options).await,
                Err(crate::HyperCliError::InvalidResponse(detail))
                    if detail == "Outcome unknown: invalid room message receipt"
            ));
            post.assert();
        }
    });
}

#[test]
fn guided_creation_preserves_parent_prompt_and_child_id() {
    let server = Server::new("test-key");
    let text = "  調査\r\n";
    let request = server
        .mock(json!({"op": "createRoom"}))
        .with_status(201)
        .match_body(Matcher::Json(json!({
            "agents":["a"], "title":null, "purpose":"ops", "style":"", "rules":[],
            "token_limit":null, "agent_turn_limit":null, "firstMessage":text
        })))
        .with_body(
            json!({
                "id":"p", "session_id":"c", "status":"live", "prompt":text, "prompt_conflict":false,
                "token_limit":null,"agent_turn_limit":null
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
    let server = Server::new("test-key");
    let body = json!({"prompt":"", "token_limit":null, "agent_turn_limit":0});
    let request = server
        .mock(json!({"roomId": "p", "op": "updateRoom"}))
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
    let server = Server::new("test-key");
    let request = server
        .mock(json!({"sessionId": "c", "op": "addRoomParticipant"}))
        .match_body(Matcher::Json(
            json!({"email":"a@example.org", "member_grant_id":"period"}),
        ))
        .with_body(
            json!({
                "id":"c", "session_id":"c", "room_id":"p", "kind":"room", "status":"live",
                "agents":[], "users":[], "agent_turn_limit":25, "token_limit":null,"setup_revision":1,
                "configured_token_limit":null,"configured_agent_turn_limit":null,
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
    let server = Server::new("test-key");
    let request = server
        .mock(json!({"sessionId": "c", "op": "addRoomParticipant"}))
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
