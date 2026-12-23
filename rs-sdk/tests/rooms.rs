//! Multiparty-room REST contract tests over mockito.

use hypercli_sdk::{
    canonical_uuid, ClientConfig, GrantResource, HyperCliClient, RoomCreateOptions,
    RoomMemberTarget, RoomMessageOptions, RoomUpdateOptions, SessionBudgetPatch,
};
use mockito::Matcher;
use secrecy::SecretString;
use serde_json::json;
use url::Url;

fn client(server: &mockito::ServerGuard) -> HyperCliClient {
    HyperCliClient::new(ClientConfig {
        api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
        api_key: SecretString::from("test-key"),
        trace_file: None,
        timeout: None,
    })
    .unwrap()
}

const PARENT: &str = r#"{
    "id": "11111111-2222-3333-4444-555555555555",
    "title": null, "purpose": "ops", "style": "casual",
    "rules": ["be kind"], "status": "live", "created_at": "2026-01-01T00:00:00Z",
    "token_limit": null, "agent_turn_limit": 25
}"#;

#[test]
fn rename_room_and_session() {
    let mut server = mockito::Server::new();
    let client = client(&server);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    for title in [Some(" 文 "), None] {
        let stored = title.map(str::trim);
        let mut parent: serde_json::Value = serde_json::from_str(PARENT).unwrap();
        parent["id"] = json!("r/id");
        parent["title"] = json!(stored);
        let room = server
            .mock("PATCH", "/agents/rooms/r%2Fid")
            .match_body(Matcher::Json(json!({"title": title})))
            .with_body(parent.to_string())
            .create();
        let child = server
            .mock("PATCH", "/agents/sessions/s%2Fid")
            .match_body(Matcher::Json(json!({"title": title})))
            .with_body(json!({"id":"s/id","summary_text":stored}).to_string())
            .create();
        runtime.block_on(async {
            let row = client.rooms().rename_room("r/id", title).await.unwrap();
            assert_eq!(row.title.as_deref(), stored);
            let session = client
                .sessions()
                .rename_session("s/id", title)
                .await
                .unwrap();
            assert_eq!(session.summary_text.as_deref(), stored);
        });
        room.assert();
        child.assert();
    }
}

#[test]
fn shared_room_draft_vectors() {
    use hypercli_sdk::{format_room_prompt, unroll_room_prompt, RoomPromptDraft};
    let vectors: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("fixtures/room-prompt.json")).unwrap();
    for vector in vectors {
        let text = vector["prompt"].as_str().unwrap();
        if let Some(fields) = vector.get("draft") {
            let draft = RoomPromptDraft::Guided {
                purpose: fields["purpose"].as_str().unwrap().into(),
                style: fields["style"].as_str().unwrap().into(),
                rules: serde_json::from_value(fields["rules"].clone()).unwrap(),
            };
            assert_eq!(format_room_prompt(&draft).unwrap(), text);
        }
        let reopened = unroll_room_prompt(text).unwrap();
        assert_eq!(
            matches!(reopened, RoomPromptDraft::Raw(_)),
            vector["raw"] == true
        );
        assert_eq!(format_room_prompt(&reopened).unwrap(), text);
    }
    assert!(unroll_room_prompt("\0").is_err());
}

#[test]
fn additional_child_and_participant_settings() {
    let mut server = mockito::Server::new();
    let child = server
        .mock("POST", "/agents/rooms/p/sessions")
        .match_body(Matcher::Json(
            json!({"agents":["a"],"title":null,"token_limit":0,"agent_turn_limit":null}),
        ))
        .with_body(r#"{"id":"c","room_id":"p","title":null,"has_access":true,"token_limit":0,"agent_turn_limit":null}"#)
        .create();
    let legacy = server
        .mock("POST", "/agents/rooms/p/sessions")
        .match_body(Matcher::Json(
            json!({"agents":["a"],"title":null,"purpose":"","rules":["one"],
                                         "token_limit":0,"agent_turn_limit":null}),
        ))
        .with_body(r#"{"id":"c","room_id":"p","title":null,"has_access":true,"token_limit":0,"agent_turn_limit":null}"#)
        .create();
    let participant = server
        .mock("POST", "/agents/sessions/c/room/participants")
        .expect(2)
        .with_body(
            json!({"id":"c","session_id":"c","room_id":"p","kind":"room","status":"live",
                         "agents":[],"users":[],"agent_turn_limit":25,"token_limit":null,"setup_revision":1,
                         "configured_agent_turn_limit":null,"configured_token_limit":null,
                         "prompt":"","prompt_conflict":true,"purpose":"old"})
            .to_string(),
        )
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let api = client.rooms();
        let invalid = RoomCreateOptions {
            rules: vec!["\0".into()],
            ..Default::default()
        };
        assert!(api
            .create_room_session("p", &["a".into()], &invalid)
            .await
            .unwrap_err()
            .to_string()
            .contains("Room"));
        assert!(api
            .create_room_with_prompt(&[], "\0", &Default::default())
            .await
            .unwrap_err()
            .to_string()
            .contains("prompt"));
        let mut options = RoomCreateOptions {
            token_limit: Some(0),
            ..Default::default()
        };
        api.create_room_session("p", &["a".into()], &options)
            .await
            .unwrap();
        options.purpose = Some(String::new());
        options.rules.push("one".into());
        api.create_room_session("p", &["a".into()], &options)
            .await
            .unwrap();
        for result in [
            api.add_participant_with_prompt("c", "u", None)
                .await
                .unwrap(),
            api.add_participant_by_email_with_prompt("c", "u@example.com")
                .await
                .unwrap(),
        ] {
            assert_eq!(result.prompt.as_deref(), Some(""));
            assert_eq!(result.prompt_conflict, Some(true));
            let hypercli_sdk::RoomParticipantReceipt::Joined(room) = result.room else {
                panic!("expected the joined room")
            };
            assert_eq!(room.purpose, "old");
        }
    });
    for request in [child, legacy, participant] {
        request.assert();
    }
}

#[test]
fn raw_room_markdown_is_parent_only_and_verbatim() {
    let mut server = mockito::Server::new();
    let text = "  # 調査\r\n\n- text  \n";
    let parent = json!({"id":"p","status":"live","prompt":text,"prompt_conflict":false,
                        "token_limit":null,"agent_turn_limit":null});
    let create = server
        .mock("POST", "/agents/rooms")
        .match_body(Matcher::Json(
            json!({"agents":[],"title":"Title","prompt":text,
                                       "token_limit":null,"agent_turn_limit":null}),
        ))
        .with_body(parent.to_string())
        .create();
    let patch = server
        .mock("PATCH", "/agents/rooms/p")
        .match_body(Matcher::Json(json!({"prompt":"","token_limit":0})))
        .with_body(json!({"id":"p","status":"live","prompt":"","rules":["legacy"],"token_limit":0,"agent_turn_limit":null}).to_string())
        .create();
    let partial = server
        .mock("PATCH", "/agents/rooms/p")
        .match_body(Matcher::Json(json!({"purpose":"one"})))
        .with_body(parent.to_string())
        .create();
    let detail = server
        .mock("GET", "/agents/rooms/p")
        .with_body(parent.to_string())
        .create();
    let child = server.mock("GET", "/agents/sessions/c/room")
        .with_body(json!({"id":"c","session_id":"c","room_id":"p","kind":"room","status":"live",
                         "agents":[],"users":[],"agent_turn_limit":25,"token_limit":null,"setup_revision":1,"prompt":text,
                         "configured_agent_turn_limit":null,"configured_token_limit":null})
                   .to_string()).create();
    let list = server
        .mock("GET", "/agents/rooms")
        .with_body(
            json!({"items":[parent,serde_json::from_str::<serde_json::Value>(PARENT).unwrap()],
                          "next_cursor":"more"})
            .to_string(),
        )
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let api = client.rooms();
        let created = api
            .create_room_with_prompt(
                &[],
                text,
                &hypercli_sdk::RoomPromptCreateOptions {
                    title: Some("Title".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(created.prompt.as_deref(), Some(text));
        assert_eq!(created.prompt_conflict, Some(false));
        assert!(created.room.parent.rules.is_empty());
        assert_eq!(
            api.get_room_with_prompt("p")
                .await
                .unwrap()
                .prompt
                .as_deref(),
            Some(text)
        );
        assert_eq!(
            api.get_room_session_with_prompt("c")
                .await
                .unwrap()
                .prompt
                .as_deref(),
            Some(text)
        );
        let page = api.list_rooms_with_prompt(None).await.unwrap();
        assert_eq!(page.next_cursor.as_deref(), Some("more"));
        assert_eq!(page.items[0].prompt.as_deref(), Some(text));
        assert_eq!(page.items[1].prompt, None);
        assert_eq!(page.items[1].prompt_conflict, None);
        let updated = api
            .update_room_with_prompt(
                "p",
                "",
                &RoomUpdateOptions {
                    token_limit: Some(0),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(updated.prompt.as_deref(), Some(""));
        assert_eq!(updated.room.rules, ["legacy"]);
        let edit = RoomUpdateOptions {
            purpose: Some(Some("one".into())),
            ..Default::default()
        };
        api.update_room("p", &edit).await.unwrap();
        let err = api
            .update_room_with_prompt("p", "", &edit)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("prompt"));
        for bad in [
            json!({"prompt":null}),
            json!({"prompt":42}),
            json!({"prompt":"","rules":[]}),
            json!({"prompt":"\0"}),
        ] {
            let err = api
                .update_room_parent("p", bad.as_object().unwrap())
                .await
                .unwrap_err();
            assert!(err.to_string().contains("prompt"));
        }
        for bad in [
            json!({"rules":["\0"]}),
            json!({"style":1}),
            json!({"rules":"split"}),
        ] {
            let err = api
                .update_room_parent("p", bad.as_object().unwrap())
                .await
                .unwrap_err();
            assert!(err.to_string().contains("Room"));
        }
    });
    for request in [create, patch, partial, detail, list, child] {
        request.assert();
    }
    for bad in [json!(null), json!(42), json!("\0")] {
        let mut row: serde_json::Value = serde_json::from_str(PARENT).unwrap();
        row["prompt"] = bad;
        assert!(hypercli_sdk::room_parent_from_wire(row.as_object().unwrap()).is_err());
    }
    for bad in [json!(null), json!(1)] {
        let mut row: serde_json::Value = serde_json::from_str(PARENT).unwrap();
        row["prompt_conflict"] = bad;
        assert!(hypercli_sdk::room_parent_from_wire(row.as_object().unwrap()).is_err());
    }
}

#[test]
fn room_catalog_creates_reads_and_pages_with_validation() {
    let mut server = mockito::Server::new();
    let create = server
        .mock("POST", "/agents/rooms")
        .match_header("authorization", "Bearer test-key")
        .match_body(Matcher::PartialJson(json!({
            "agents": ["11111111-1111-1111-1111-111111111111"],
            "title": "Ops", "purpose": "", "style": "", "rules": [],
            "token_limit": null, "agent_turn_limit": 0,
        })))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "id": "11111111-2222-3333-4444-555555555555",
                "title": null, "purpose": "ops", "style": "casual",
                "rules": ["be kind"], "status": "live",
                "created_at": "2026-01-01T00:00:00Z",
                "token_limit": null, "agent_turn_limit": 25,
                "viewer_role": "owner",
                "session_id": "99999999-9999-9999-9999-999999999999",
            })
            .to_string(),
        )
        .create();
    let bad_create = server
        .mock("POST", "/agents/rooms")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(PARENT)
        .expect(0)
        .create();
    drop(bad_create);
    let detail = server
        .mock("GET", "/agents/rooms/11111111-2222-3333-4444-555555555555")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(PARENT)
        .create();
    let list = server
        .mock("GET", "/agents/rooms")
        .match_query(Matcher::UrlEncoded("cursor".into(), "page-2".into()))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(json!({"items": [serde_json::from_str::<serde_json::Value>(PARENT).unwrap()], "next_cursor": null}).to_string())
        .create();
    let child = server
        .mock(
            "GET",
            "/agents/rooms/11111111-2222-3333-4444-555555555555/sessions",
        )
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "items": [{
                    "id": "99999999-9999-9999-9999-999999999999",
                    "room_id": "11111111-2222-3333-4444-555555555555",
                    "title": "Ops", "token_limit": null, "agent_turn_limit": null,
                }, {
                    "id": "88888888-8888-8888-8888-888888888888",
                    "room_id": "11111111-2222-3333-4444-555555555555",
                    "title": "Triage", "has_access": false,
                }],
                "next_cursor": null,
            })
            .to_string(),
        )
        .create();
    let room_session = server
        .mock("GET", "/agents/sessions/room%20session/room")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "id": "room session", "room_id": "11111111-2222-3333-4444-555555555555",
                "session_id": "room session", "kind": "room",
                "title": "Ops", "purpose": "ops", "style": "casual", "rules": [],
                "owner_id": "owner-1", "agents": [{"agent_id": "agent-1", "name": "Rose"}],
                "users": [{"user_id": "user-1", "name": "Uma", "role": "owner"}],
                "token_limit": null, "agent_turn_limit": 25,
                "configured_token_limit": null, "configured_agent_turn_limit": null,
                "status": "live", "setup_revision": 3,
            })
            .to_string(),
        )
        .create();
    let update = server
        .mock(
            "PATCH",
            "/agents/rooms/11111111-2222-3333-4444-555555555555",
        )
        .match_body(Matcher::PartialJson(json!({
            "purpose": "runbook", "status": "archived", "token_limit": 1000,
        })))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(PARENT)
        .create();
    let client = client(&server);
    let options = RoomCreateOptions {
        title: Some("Ops".into()),
        agent_turn_limit: Some(0),
        ..Default::default()
    };
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let created = client
            .rooms()
            .create_room(
                &["11111111-1111-1111-1111-111111111111".to_owned()],
                &options,
            )
            .await
            .unwrap();
        assert_eq!(created.parent.id, "11111111-2222-3333-4444-555555555555");
        assert_eq!(created.parent.agent_turn_limit, Some(25));
        assert_eq!(created.parent.viewer_role.as_deref(), Some("owner"));
        assert_eq!(
            created.session_id.as_deref(),
            Some("99999999-9999-9999-9999-999999999999")
        );
        let detail = client
            .rooms()
            .get_room("11111111-2222-3333-4444-555555555555")
            .await
            .unwrap();
        assert_eq!(detail.id, created.parent.id);
        assert_eq!(detail.viewer_role, None);
        assert_eq!(detail.rules, vec!["be kind".to_owned()]);
        let page = client.rooms().list_rooms(Some("page-2")).await.unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.next_cursor, None);
        let children = client
            .rooms()
            .list_room_sessions("11111111-2222-3333-4444-555555555555", None)
            .await
            .unwrap();
        assert_eq!(children.items[0].id, "99999999-9999-9999-9999-999999999999");
        assert_eq!(children.items[0].has_access, None);
        assert_eq!(children.items[1].has_access, Some(false));
        assert_eq!(children.items[1].title.as_deref(), Some("Triage"));
        assert_eq!(children.items[1].agent_turn_limit, None);
        let record = client
            .rooms()
            .get_room_session("room session")
            .await
            .unwrap();
        assert_eq!(record.id, "room session");
        assert_eq!(record.agent_turn_limit, 25);
        assert_eq!(record.setup_revision, 3);
        assert_eq!(record.users[0].role, "owner");
        let patched = client
            .rooms()
            .update_room(
                "11111111-2222-3333-4444-555555555555",
                &RoomUpdateOptions {
                    purpose: Some(Some("runbook".into())),
                    status: Some("archived".into()),
                    token_limit: Some(1000),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(patched.purpose, "ops");
    });
    for mock in [create, detail, list, child, room_session, update] {
        mock.assert();
    }
}

#[test]
fn grant_pages_distinguish_empty_arrays_from_invalid_responses() {
    let mut server = mockito::Server::new();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        for (cursor, body) in [
            ("empty", "[]"),
            ("wrapped", r#"{"items":[]}"#),
            ("bad", "[{}]"),
        ] {
            let page = server
                .mock("GET", "/agents/rooms/room-9/grants")
                .match_query(Matcher::UrlEncoded("cursor".into(), cursor.into()))
                .with_body(body)
                .create();
            let result = client
                .rooms()
                .list_grants(GrantResource::Rooms, "room-9", Some(cursor))
                .await;
            page.assert();
            if cursor == "empty" {
                assert!(result.unwrap().is_empty());
            } else {
                assert!(matches!(
                    result,
                    Err(hypercli_sdk::HyperCliError::InvalidResponse(_))
                ));
            }
        }
    });
}

#[test]
fn room_admin_appointment_uses_the_current_membership_and_propagates_denial() {
    let mut server = mockito::Server::new();
    let body = json!({
        "subject_type": "user", "subject_id": "user-1",
        "member_grant_id": "member-1", "role": "admin",
    });
    let mut receipt = body.clone();
    receipt["id"] = json!("admin-1");
    receipt["room_id"] = json!("room-9");
    receipt["created_at"] = json!("2026-01-01T00:00:00Z");
    receipt["created_by_type"] = json!("user");
    receipt["created_by_id"] = json!("owner-1");
    let appoint = server
        .mock("POST", "/agents/rooms/room-9/grants/admin-1")
        .match_body(Matcher::Json(body.clone()))
        .with_body(receipt.to_string())
        .create();
    receipt["id"] = json!("member-2");
    receipt["role"] = json!("member");
    let demote = server
        .mock("POST", "/agents/rooms/room-9/grants/member-2")
        .match_body(Matcher::Json(json!({
            "subject_type": "user", "subject_id": "user-1",
            "member_grant_id": "admin-1", "role": "member",
        })))
        .with_body(receipt.to_string())
        .create();
    let denied = server
        .mock("POST", "/agents/rooms/room-9/grants/admin-2")
        .match_body(Matcher::Json(body))
        .with_status(403)
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let rooms = client.rooms();
        let grant = rooms
            .issue_room_admin("room-9", "admin-1", "user-1", "member-1")
            .await
            .unwrap();
        assert_eq!(grant.id, "admin-1");
        assert_eq!(grant.role, "admin");
        assert_eq!(grant.member_grant_id.as_deref(), Some("member-1"));
        let member = rooms
            .demote_room_admin("room-9", "member-2", "user-1", &grant.id)
            .await
            .unwrap();
        assert_eq!(member.role, "member");
        assert_eq!(member.member_grant_id.as_deref(), Some("member-1"));
        assert!(matches!(
            rooms
                .issue_room_admin("room-9", "admin-2", "user-1", " ")
                .await,
            Err(hypercli_sdk::HyperCliError::InvalidResponse(_))
        ));
        assert!(matches!(
            rooms
                .issue_room_admin("room-9", "admin-2", "user-1", "member-1")
                .await,
            Err(hypercli_sdk::HyperCliError::Status(status)) if status == 403
        ));
    });
    appoint.assert();
    demote.assert();
    denied.assert();
}

#[test]
fn unjoined_admin_adds_a_member_without_receiving_the_roster() {
    let mut server = mockito::Server::new();
    let participant = server
        .mock("POST", "/agents/sessions/child/room/participants")
        .match_body(Matcher::Json(json!({
            "user_id": "user-1", "member_grant_id": "admin-1"
        })))
        .with_body(
            json!({"id":"child","room_id":"parent","title":"Triage","has_access":false})
                .to_string(),
        )
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let receipt = client
            .rooms()
            .add_room_participant(
                "child",
                &RoomMemberTarget::UserId("user-1".into()),
                Some("admin-1"),
            )
            .await
            .unwrap();
        let hypercli_sdk::RoomParticipantReceipt::Unjoined(child) = receipt else {
            panic!("expected an unjoined summary")
        };
        assert_eq!(child.has_access, Some(false));
        assert_eq!(child.title.as_deref(), Some("Triage"));
    });
    participant.assert();
}

#[test]
fn all_participant_methods_match_sparse_receipts_by_uuid() {
    let mut server = mockito::Server::new();
    let id = "2f5d8a10-97c3-4a1e-8b4d-9a2f6c0e7d31";
    let upper = id.to_uppercase();
    let compact = id.replace('-', "");
    let post = server
        .mock(
            "POST",
            Matcher::Regex("^/agents/sessions/[^/]+/room/participants$".into()),
        )
        .with_body(json!({"id":id,"room_id":"parent","title":null,"has_access":false}).to_string())
        .expect(6)
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let rooms = client.rooms();
        let by_id = rooms
            .add_participant_with_prompt(&compact, "user", None)
            .await
            .unwrap();
        let by_email = rooms
            .add_participant_by_email_with_prompt(&upper, "u@example.org")
            .await
            .unwrap();
        assert_eq!((by_id.prompt, by_email.prompt_conflict), (None, None));
        for result in [
            by_id.room,
            by_email.room,
            rooms.add_participant(&upper, "user", None).await.unwrap(),
            rooms
                .add_participant_by_email(&compact, "u@example.org")
                .await
                .unwrap(),
            rooms
                .add_room_participant(id, &RoomMemberTarget::UserId("user".into()), None)
                .await
                .unwrap(),
        ] {
            let hypercli_sdk::RoomParticipantReceipt::Unjoined(child) = result else {
                panic!("expected a limited receipt")
            };
            assert_eq!(child.id, id);
            assert_eq!(child.has_access, Some(false));
        }
        let other = "2f5d8a10-97c3-4a1e-8b4d-9a2f6c0e7d32";
        assert!(matches!(
            rooms.add_participant(other, "user", None).await,
            Err(hypercli_sdk::HyperCliError::InvalidResponse(_))
        ));
    });
    post.assert();
}

#[test]
fn agent_chat_join_checks_the_child_and_agent_receipt() {
    let mut server = mockito::Server::new();
    let session = "11111111-2222-3333-4444-555555555555";
    let agent = "88888888-8888-8888-8888-888888888888";
    let path = format!("/agents/sessions/{session}/room/agents");
    let receipt = json!({
        "session_id": session, "agent_id": agent,
        "member_grant_id": "11111111-1111-1111-1111-111111111111",
        "grant_id": "99999999-9999-9999-9999-999999999999",
    });
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let rooms = client.rooms();
        for field in ["", "session_id", "agent_id", "grant_id", "member_grant_id"] {
            let mut response = receipt.clone();
            if !field.is_empty() {
                response[field] = json!("invalid");
            }
            let join = server
                .mock("POST", path.as_str())
                .match_body(Matcher::Json(json!({"agent_id": agent})))
                .with_body(response.to_string())
                .create();
            let result = rooms.add_room_agent(session, agent).await;
            join.assert();
            if field.is_empty() {
                assert_eq!(result.unwrap().grant_id, receipt["grant_id"]);
            } else {
                assert!(matches!(
                    result,
                    Err(hypercli_sdk::HyperCliError::InvalidResponse(_))
                ));
            }
        }
    });
}

#[test]
fn budgets_and_members_reference_the_grant_and_budget_contracts() {
    let mut server = mockito::Server::new();
    let budgets = server
        .mock("GET", "/agents/sessions/session-1/budgets")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "agent_turn_limit": null, "token_limit": 2000,
                "effective_agent_turn_limit": 25, "effective_token_limit": 2000,
            })
            .to_string(),
        )
        .create();
    let patch_budgets = server
        .mock("PATCH", "/agents/sessions/session-1/budgets")
        .match_body(Matcher::Json(
            json!({"agent_turn_limit": 5, "token_limit": null}),
        ))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "agent_turn_limit": 5, "token_limit": null,
                "effective_agent_turn_limit": 5, "effective_token_limit": null,
            })
            .to_string(),
        )
        .create();
    let enroll = server
        .mock("POST", "/agents/rooms/room-9/members")
        .expect(0)
        .create();
    let participant = server
        .mock("POST", "/agents/sessions/session-1/room/participants")
        .match_body(Matcher::Json(
            json!({"user_id": "user-1", "member_grant_id": "grant-1"}),
        ))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "id": "session-1", "room_id": "room-9", "session_id": "session-1", "kind": "room",
                "title": null, "purpose": "", "style": "", "rules": [], "owner_id": "owner-1",
                "agents": [], "users": [],
                "token_limit": null, "agent_turn_limit": 3,
                "configured_token_limit": null, "configured_agent_turn_limit": null,
                "status": "live", "setup_revision": 0,
            })
            .to_string(),
        )
        .create();
    let participant_email = server
        .mock("POST", "/agents/sessions/session-1/room/participants")
        .match_body(Matcher::Json(json!({"email": "uma@example.test"})))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "id": "session-1", "room_id": "room-9", "session_id": "session-1", "kind": "room",
                "title": null, "purpose": "", "style": "", "rules": [], "owner_id": "owner-1",
                "agents": [], "users": [],
                "token_limit": null, "agent_turn_limit": 3,
                "configured_token_limit": null, "configured_agent_turn_limit": null,
                "status": "live", "setup_revision": 0,
            })
            .to_string(),
        )
        .create();
    let grants = server
        .mock("GET", "/agents/sessions/session-1/grants")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!([{
                "id": "period-1", "room_id": "room-9", "session_id": "session-1",
                "subject_type": "user", "subject_id": "user-1", "role": "member",
                "created_at": "2026-01-01T00:00:00Z", "created_by_type": "user",
                "created_by_id": "owner-1", "revoked_at": null, "revoked_by_type": null,
                "revoked_by_id": null, "member_grant_id": null,
                "issued_under_room_grant_id": null, "revoked_under_room_grant_id": null,
                "removed_with_member_grant_id": null,
            }])
            .to_string(),
        )
        .create();
    let issue = server
        .mock("POST", "/agents/rooms/room-9/grants/grant-1")
        .match_body(Matcher::Json(json!({
            "subject_type": "agent", "subject_id": "agent-2", "member_grant_id": null,
        })))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "id": "grant-1", "room_id": "room-9", "session_id": null,
                "subject_type": "agent", "subject_id": "agent-2", "role": "member",
                "created_at": "2026-01-01T00:00:00Z", "created_by_type": "user",
                "created_by_id": "owner-1", "revoked_at": null, "revoked_by_type": null,
                "revoked_by_id": null, "member_grant_id": null,
                "issued_under_room_grant_id": null, "revoked_under_room_grant_id": null,
                "removed_with_member_grant_id": null,
            })
            .to_string(),
        )
        .create();
    let revoke = server
        .mock("POST", "/agents/rooms/room-9/grants/grant-1/revoke")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "id": "grant-1", "room_id": "room-9", "session_id": null,
                "subject_type": "agent", "subject_id": "agent-2", "role": "member",
                "created_at": "2026-01-01T00:00:00Z", "created_by_type": "user",
                "created_by_id": "owner-1", "revoked_at": "2026-02-01T00:00:00Z",
                "revoked_by_type": "user", "revoked_by_id": "owner-1", "member_grant_id": null,
                "issued_under_room_grant_id": null, "revoked_under_room_grant_id": null,
                "removed_with_member_grant_id": null,
            })
            .to_string(),
        )
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let budgets = client
            .rooms()
            .get_session_budgets("session-1")
            .await
            .unwrap();
        assert_eq!(budgets.effective_agent_turn_limit, 25);
        assert_eq!(budgets.token_limit, Some(2000));
        let patched = client
            .rooms()
            .update_session_budgets(
                "session-1",
                &SessionBudgetPatch {
                    agent_turn_limit: Some(Some(5)),
                    token_limit: Some(None),
                },
            )
            .await
            .unwrap();
        assert_eq!(patched.agent_turn_limit, Some(5));
        assert_eq!(patched.effective_token_limit, None);
        let added = client
            .rooms()
            .add_participant("session-1", "user-1", Some("grant-1"))
            .await
            .unwrap();
        let hypercli_sdk::RoomParticipantReceipt::Joined(room) = added else {
            panic!("expected the joined room")
        };
        assert_eq!(room.agent_turn_limit, 3);
        client
            .rooms()
            .add_participant_by_email("session-1", " uma@example.test ")
            .await
            .unwrap();
        let grants = client
            .rooms()
            .list_grants(GrantResource::Sessions, "session-1", None)
            .await
            .unwrap();
        assert_eq!(grants.len(), 1);
        assert_eq!(grants[0].subject_id, "user-1");
        assert_eq!(grants[0].revoked_at, None);
        let issued = client
            .rooms()
            .issue_member(
                GrantResource::Rooms,
                "room-9",
                "grant-1",
                &hypercli_sdk::RoomGrantSubject {
                    subject_type: "agent",
                    subject_id: "agent-2",
                    member_grant_id: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(issued.id, "grant-1");
        let revoked = client
            .rooms()
            .revoke_member(GrantResource::Rooms, "room-9", "grant-1")
            .await
            .unwrap();
        assert_eq!(revoked.revoked_at.as_deref(), Some("2026-02-01T00:00:00Z"));
    });
    for mock in [
        budgets,
        patch_budgets,
        enroll,
        participant,
        participant_email,
        grants,
        issue,
        revoke,
    ] {
        mock.assert();
    }
}

#[test]
fn room_messages_commit_with_identity_checks_and_attachments_upload() {
    let mut server = mockito::Server::new();
    let message = server
        .mock("POST", "/agents/sessions/77777777-7777-7777-7777-777777777777/room/messages")
        .match_body(Matcher::Json(json!({
            "body": "Ship it",
            "message_id": "77777777777777777777777777777777",
            "reply_to": "66666666666666666666666666666666",
            "mentions": ["11111111-1111-1111-1111-111111111111"],
            "attachment_ids": ["attachment-1"],
        })))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(json!({
            "session_id": "77777777-7777-7777-7777-777777777777",
            "message_id": "77777777-7777-7777-7777-777777777777",
            "seq": 9, "epoch_id": "epoch-1", "sender_id": "user-1",
            "sender_name": "Uma", "body": "Ship it", "reply_to": "66666666666666666666666666666666",
            "mentions": ["11111111-1111-1111-1111-111111111111"],
            "created_at": "2026-01-01T00:00:00Z",
            "fanout": {"11111111-1111-1111-1111-111111111111": true},
        }).to_string())
        .create();
    let attachment = server
        .mock("POST", "/agents/sessions/session-1/room/attachments")
        .match_query(Matcher::AllOf(vec![
            Matcher::UrlEncoded("name".into(), "brief.md".into()),
            Matcher::UrlEncoded("mime_type".into(), "text/markdown".into()),
        ]))
        .match_header("content-type", "application/octet-stream")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(json!({
            "attachment_id": "attachment-1", "name": "brief.md",
            "mime_type": "text/markdown", "size": 12,
            "deliveries": [
                {"agent_id": "11111111-1111-1111-1111-111111111111", "delivered": true, "reason": null},
                {"agent_id": "22222222-2222-2222-2222-222222222222", "delivered": false, "reason": "offline"},
            ],
        }).to_string())
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let posted = client
            .rooms()
            .create_room_message(
                "77777777-7777-7777-7777-777777777777",
                "Ship it",
                &RoomMessageOptions {
                    message_id: Some("77777777777777777777777777777777"),
                    reply_to: Some("66666666666666666666666666666666"),
                    mentions: &["11111111-1111-1111-1111-111111111111".to_owned()],
                    attachment_ids: &["attachment-1".to_owned()],
                },
            )
            .await
            .unwrap();
        assert_eq!(posted.message_id, "77777777-7777-7777-7777-777777777777");
        assert_eq!(posted.session_id, "77777777-7777-7777-7777-777777777777");
        assert_eq!(posted.sender_kind, "user");
        assert_eq!(
            posted.fanout.get("11111111-1111-1111-1111-111111111111"),
            Some(&true)
        );
        let uploaded = client
            .rooms()
            .upload_room_attachment(
                "session-1",
                b"release notes".to_vec(),
                "brief.md",
                "text/markdown",
            )
            .await
            .unwrap();
        assert_eq!(uploaded.attachment_id, "attachment-1");
        assert_eq!(uploaded.deliveries[1].reason.as_deref(), Some("offline"));
        assert!(!uploaded.deliveries[1].delivered);
    });
    message.assert();
    attachment.assert();
}

#[test]
fn canonical_uuid_normalizes_only_public_identities() {
    assert_eq!(
        canonical_uuid("123E4567E89B12D3A456426614174000").as_deref(),
        Some("123e4567-e89b-12d3-a456-426614174000")
    );
    assert_eq!(
        canonical_uuid("123e4567-e89b-12d3-a456-426614174000").as_deref(),
        Some("123e4567-e89b-12d3-a456-426614174000")
    );
    assert_eq!(canonical_uuid("not-a-uuid"), None);
    assert_eq!(canonical_uuid(""), None);
    assert_eq!(canonical_uuid("123e4567e89b12d3a45642661417400"), None);
    assert_eq!(
        canonical_uuid("123e4567-e89b-12d3-a456-426614174000-extra"),
        None
    );
}

#[test]
fn receipt_violations_fail_closed() {
    let mut server = mockito::Server::new();
    let echo_three = server
        .mock("POST", "/agents/rooms")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "id": "room-1", "title": null, "purpose": "", "style": "", "rules": [],
                "status": "live", "created_at": "2026-01-01T00:00:00Z",
                "token_limit": null, "agent_turn_limit": 25,
                "session_id": "room-1",
            })
            .to_string(),
        )
        .create();
    let message_mismatch = server
        .mock("POST", "/agents/sessions/session-1/room/messages")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "session_id": "session-1", "message_id": "different-message", "seq": 1,
                "epoch_id": "e", "sender_id": "u", "body": "x", "fanout": {},
            })
            .to_string(),
        )
        .create();
    let invalid_member = server
        .mock(
            "GET",
            "/agents/room-invitations/11111111-2222-3333-4444-555555555555",
        )
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "invitation_id": "11111111-2222-3333-4444-555555555555",
                "room_id": "11111111-2222-3333-4444-555555555556",
                "created_at": "2026-01-01T00:00:00Z", "expires_at": "2026-01-08T00:00:00Z",
                "session_ids": [], "status": "accepted", "member_grant_id": " ",
            })
            .to_string(),
        )
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let agents = vec!["11111111-1111-1111-1111-111111111111".to_owned()];
        let error = client
            .rooms()
            .create_room(&agents, &RoomCreateOptions::default())
            .await
            .expect_err("session_id equal to room id must invalidate the creation receipt");
        assert!(format!("{error:?}").contains("Invalid room creation receipt"));
        let error = client
            .rooms()
            .create_room_message(
                "session-1",
                "x",
                &RoomMessageOptions {
                    message_id: Some("requested-message"),
                    ..Default::default()
                },
            )
            .await
            .expect_err("receipt identity must match the submitted message");
        assert!(format!("{error:?}").contains("does not identify the submitted message"));
        let error = client
            .rooms()
            .get_room_invitation("11111111-2222-3333-4444-555555555555")
            .await
            .expect_err("blank member grant ids invalidate invitation receipts");
        assert!(format!("{error:?}").contains("Invalid room invitation UUID"));
    });
    echo_three.assert();
    message_mismatch.assert();
    invalid_member.assert();
}

#[test]
fn room_and_child_creation_send_verbatim_first_message_and_reject_nul() {
    let mut server = mockito::Server::new();
    let verbatim = "  \tFirst message text\r\n  ";
    let parent_with_session = json!({
        "id": "11111111-2222-3333-4444-555555555555",
        "session_id": "99999999-9999-9999-9999-999999999999",
        "title": null, "purpose": "", "style": "", "rules": [],
        "status": "live", "created_at": "2026-01-01T00:00:00Z",
        "token_limit": null, "agent_turn_limit": null,
    });
    let create = server
        .mock("POST", "/agents/rooms")
        .match_body(Matcher::Json(json!({
            "agents": ["a"], "title": null, "purpose": "", "style": "", "rules": [],
            "token_limit": null, "agent_turn_limit": null, "firstMessage": verbatim,
        })))
        .with_status(201)
        .with_body(parent_with_session.to_string())
        .create();
    let create_prompt = server
        .mock("POST", "/agents/rooms")
        .match_body(Matcher::Json(json!({
            "agents": ["a"], "prompt": "## Rules", "title": null,
            "token_limit": null, "agent_turn_limit": null, "firstMessage": "   ",
        })))
        .with_status(201)
        .with_body(parent_with_session.to_string())
        .create();
    let child = server
        .mock("POST", "/agents/rooms/p/sessions")
        .match_body(Matcher::Json(json!({
            "agents": ["a"], "title": null,
            "token_limit": null, "agent_turn_limit": null, "firstMessage": verbatim,
        })))
        .with_status(201)
        .with_body(r#"{"id":"c","room_id":"p","title":null,"has_access":true,"token_limit":null,"agent_turn_limit":null}"#)
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let api = client.rooms();
        api.create_room(
            &["a".into()],
            &RoomCreateOptions {
                first_message: Some(verbatim.into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        api.create_room_with_prompt(
            &["a".into()],
            "## Rules",
            &hypercli_sdk::RoomPromptCreateOptions {
                first_message: Some("   ".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        api.create_room_session(
            "p",
            &["a".into()],
            &RoomCreateOptions {
                first_message: Some(verbatim.into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(api
            .create_room(
                &["a".into()],
                &RoomCreateOptions {
                    first_message: Some("bad\0".into()),
                    ..Default::default()
                },
            )
            .await
            .is_err());
        assert!(api
            .create_room_session(
                "p",
                &["a".into()],
                &RoomCreateOptions {
                    first_message: Some("bad\0".into()),
                    ..Default::default()
                },
            )
            .await
            .is_err());
    });
    create.assert();
    create_prompt.assert();
    child.assert();
}
