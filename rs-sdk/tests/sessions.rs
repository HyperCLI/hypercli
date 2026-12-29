//! Platform HTTP contract tests. Construct/drop the blocking parent transport
//! outside Tokio; session operations themselves use its injected async client.
use hypercli_sdk::{
    ClientConfig, HyperCliClient, SessionListOptions, SessionMessagesOptions, SessionRecord,
    SessionSearchOptions,
};
use mockito::Matcher;
use reqwest::header::{HeaderMap, HeaderValue};
use secrecy::SecretString;
use serde_json::json;
use url::Url;

#[path = "support/room_peer.rs"]
mod room_peer;
fn client(server: &mockito::ServerGuard) -> HyperCliClient {
    client_at(&server.url())
}

fn client_at(origin: &str) -> HyperCliClient {
    let mut headers = HeaderMap::new();
    headers.insert("x-caller-transport", HeaderValue::from_static("injected"));
    HyperCliClient::with_http_builders(
        ClientConfig {
            api_base: Url::parse(&format!("{origin}/agents")).unwrap(),
            api_key: SecretString::from("test-key"),
            trace_file: None,
            timeout: None,
        },
        Url::parse(origin).unwrap(),
        reqwest::blocking::Client::builder().no_proxy(),
        reqwest::Client::builder()
            .no_proxy()
            .default_headers(headers),
    )
    .unwrap()
}

#[test]
fn session_goal_control_uses_product_rest() {
    use hypercli_sdk::SessionObjective;
    let mut server = mockito::Server::new();
    let state = json!({"sessionId":"s","goal":"check","goalActive":true,
        "private":false,"stale":false,"canEdit":true});
    let get = server.mock("GET", "/agents/sessions/s/goal")
        .match_header("authorization", "Bearer test-key")
        .with_body(state.to_string())
        .create();
    let put = server.mock("PUT", "/agents/sessions/s/goal")
        .match_body(Matcher::Json(json!({"goal":"check","goal_active":true})))
        .with_body(state.to_string())
        .create();
    let pause = server
        .mock("PUT", "/agents/sessions/s/goal")
        .match_body(Matcher::Json(json!({"goal":"check","goal_active":false,
            "expected":{"goal":"check","goal_active":true}})))
        .with_body(
            json!({"sessionId":"s","goal":"check","goalActive":false,
            "private":false,"stale":false,"canEdit":true})
            .to_string(),
        )
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let api = client.sessions();
        let objective = SessionObjective::Plain("check".into());
        let saved = api.set_session_goal("s", Some(&objective), true).await.unwrap();
        assert!(saved.goal_active && saved.goal == Some(objective));
        assert!(saved == api.get_session_goal("s").await.unwrap());
        let paused = api
            .set_session_goal_if_current(&saved, saved.goal.as_ref(), false)
            .await
            .unwrap();
        assert!(!paused.goal_active && paused.goal == saved.goal);
    });
    get.assert();
    put.assert();
    pause.assert();
}

#[test]
fn shared_session_context_dtos() {
    let data: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/session-context.json")).unwrap();
    let sid = data["sessionId"].as_str().unwrap();
    let mut server = mockito::Server::new();
    let api = client(&server);
    let sessions = api.sessions();
    let mut get = |path: &str, body: &serde_json::Value, status| {
        server
            .mock("GET", format!("/agents/sessions/{sid}/{path}").as_str())
            .match_header("authorization", "Bearer test-key")
            .match_header("x-caller-transport", "injected")
            .with_status(status)
            .with_body(body.to_string())
            .create()
    };
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let request = get("room/prompt", &data["roomPrompt"], 200);
        assert_eq!(
            sessions.get_room_prompt(sid).await.unwrap(),
            data["roomPrompt"]["prompt"]
        );
        request.assert();
        let request = get("persona", &data["persona"], 200);
        let persona = sessions.get_session_persona(sid).await.unwrap();
        assert_eq!(persona.persona_id.as_deref(), Some("reviewer"));
        assert_eq!(persona.soul.as_deref(), data["persona"]["soul"].as_str());
        request.assert();
        let peer = room_peer::Server::new("test-key");
        let room_api = client_at(&peer.url());
        let sessions = room_api.sessions();
        let roster = |data: &serde_json::Value, status| {
            peer.mock(json!({"op":"getRoomParticipants","sessionId":sid}))
                .with_status(status)
                .with_body(data.to_string())
                .create()
        };
        assert!(sessions.get_room_participants("..").await.is_err());
        let request = roster(&data["roster"], 200);
        let result = sessions
            .get_room_participants(&sid.to_uppercase())
            .await
            .unwrap();
        assert_eq!(serde_json::to_value(result).unwrap(), data["roster"]);
        request.assert();
        for (key, value) in [
            ("kind", json!("other")),
            ("role", json!("agent")),
            ("id", json!(1)),
            ("handle", json!("")),
            ("name", json!(null)),
        ] {
            let mut bad = data["roster"].clone();
            bad["participants"][1][key] = value;
            let request = roster(&bad, 200);
            assert!(sessions.get_room_participants(sid).await.is_err());
            request.assert();
        }
        let request = roster(&data["roster"], 403);
        assert!(sessions.get_room_participants(sid).await.is_err());
        request.assert();
    });
}

#[test]
fn session_context_is_authenticated_and_exact() {
    let mut server = mockito::Server::new();
    let sid = "0bdf514d-bbf1-4a2d-adfc-f50ca3c8ac92";
    let other = "11111111-1111-4111-8111-111111111111";
    let api = client(&server);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let sessions = api.sessions();
    let mut get = |path: &str, body: serde_json::Value, status| {
        server
            .mock("GET", format!("/agents/sessions/{sid}/{path}").as_str())
            .match_header("authorization", "Bearer test-key")
            .match_header("x-caller-transport", "injected")
            .with_status(status)
            .with_body(body.to_string())
            .create()
    };
    runtime.block_on(async {
        let context = json!({"session_id":sid,"agent_id":other,"mode":"DM","markdown":"current"});
        let request = get("whoami", context.clone(), 200);
        assert_eq!(sessions.whoami(sid, None).await.unwrap(), context);
        request.assert();
        let reference = sessions.session_reference(other, sid).unwrap();
        assert_eq!(sessions.parse_session_reference(&reference).unwrap(), (other.to_owned(), sid.to_owned()));
        assert!(sessions.parse_session_reference(&reference.replace("/agents/", "/another/")).is_err());
        assert!(sessions.get_room_prompt("..").await.is_err());
        for text in ["", "  調査\r\n  "] {
            let request = get("room/prompt", json!({"prompt": text}), 200);
            assert_eq!(sessions.get_room_prompt(sid).await.unwrap(), text);
            request.assert();
        }
        let persona = json!({"agent_id": other, "user": {"id":"owner","profile":" user "}, "soul":"", "persona":null});
        let request = get("persona", persona, 200);
        let resolution = sessions.get_session_persona(sid).await.unwrap();
        assert_eq!(resolution.agent_id, other);
        assert_eq!(resolution.user, " user ");
        assert_eq!(resolution.soul.as_deref(), Some(""));
        request.assert();
        let request = get("room/prompt", json!({"prompt": null}), 200);
        assert!(sessions.get_room_prompt(sid).await.is_err());
        request.assert();
        let request = get("persona", json!({}), 200);
        assert!(sessions.get_session_persona(sid).await.is_err());
        request.assert();
        let request = get("persona", json!(null), 403);
        assert!(sessions.get_session_persona(sid).await.is_err());
        request.assert();
    });
}

#[test]
fn session_meta_update_omission_and_read_contract() {
    use hypercli_sdk::SessionUpdate;
    assert_eq!(
        serde_json::to_value(SessionUpdate::default()).unwrap(),
        json!({})
    );
    assert_eq!(
        serde_json::to_value(SessionUpdate {
            meta: Some(serde_json::Map::new()),
            ..Default::default()
        })
        .unwrap(),
        json!({"meta": {}})
    );
    let patch = SessionUpdate {
        title: Some(None),
        mode: Some("auto".into()),
        meta: Some(
            json!({"resolved": ["a"], "remove": null})
                .as_object()
                .unwrap()
                .clone(),
        ),
    };
    let mut server = mockito::Server::new();
    let row = json!({"id": "s/id", "meta": {"resolved": ["a"]}, "mode": "auto"});
    let update = server
        .mock("PATCH", "/agents/sessions/s%2Fid")
        .match_header("authorization", "Bearer test-key")
        .match_body(Matcher::Json(
            json!({"title": null, "mode": "auto", "meta": {"resolved": ["a"], "remove": null}}),
        ))
        .with_body(row.to_string())
        .create();
    let detail = server
        .mock("GET", "/agents/sessions/s%2Fid")
        .with_body(row.to_string())
        .create();
    let list = server
        .mock("GET", "/agents/sessions")
        .with_body(json!({"items": [row], "has_more": false}).to_string())
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let updated = client
            .sessions()
            .update_session("s/id", &patch)
            .await
            .unwrap();
        assert_eq!(updated.meta["resolved"], json!(["a"]));
        assert_eq!(
            client.sessions().get_session("s/id").await.unwrap(),
            updated
        );
        assert_eq!(
            client
                .sessions()
                .list_sessions(&SessionListOptions::default())
                .await
                .unwrap()
                .items,
            vec![updated]
        );
    });
    update.assert();
    detail.assert();
    list.assert();
    let old: SessionRecord = serde_json::from_value(json!({"id":"old"})).unwrap();
    assert!(old.meta.is_empty());
    for invalid in [json!(null), json!([]), json!(1)] {
        assert!(
            serde_json::from_value::<SessionRecord>(json!({"id":"s", "meta": invalid})).is_err()
        );
    }
}

#[test]
fn setup_reads_exact_agent_and_session_and_defaults_only_omitted_servers() {
    let mut server = mockito::Server::new();
    let setup = server
        .mock("GET", "/agents/sessions/s%2Fid/setup")
        .match_query(Matcher::UrlEncoded("agent_id".into(), "a".into()))
        .match_header("authorization", "Bearer test-key")
        .match_header("x-caller-transport", "injected")
        .with_body(
            json!({"session_id":"s/id", "agent_id":"a", "setup":{"cwd":"/original"}}).to_string(),
        )
        .create();
    let client = client(&server);
    let result = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(client.sessions().get_setup("s/id", "a"))
        .unwrap();
    let retained = result.setup.unwrap();
    assert_eq!(retained.cwd, "/original");
    assert!(retained.mcp_servers.is_empty());
    setup.assert();
    for invalid in [
        json!([]),
        json!({}),
        json!({"cwd":"/x", "mcpServers":{}}),
        json!({"cwd":"/x", "mcpServers":null}),
        json!({"cwd":1,"mcpServers":[]}),
    ] {
        assert!(
            serde_json::from_value::<hypercli_sdk::SessionSetupResponse>(
                json!({"session_id":"s", "agent_id":"a", "setup":invalid})
            )
            .is_err()
        );
    }
}

#[test]
fn list_and_detail_preserve_opaque_external_references() {
    for fields in [
        json!({"external_url": "  opaque:Thread/%2f?x=A+B#片  "}),
        json!({"external_url": ""}),
        json!({"external_url": null}),
        json!({}),
    ] {
        let mut row = json!({"id": "s", "source": "future-source"});
        row.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let mut server = mockito::Server::new();
        let detail = server
            .mock("GET", "/agents/sessions/s")
            .with_status(200)
            .with_body(row.to_string())
            .create();
        let catalog = server
            .mock("GET", "/agents/sessions")
            .with_status(200)
            .with_body(json!({"items": [row], "has_more": false}).to_string())
            .create();
        let client = client(&server);
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let state = client.sessions().get_session("s").await.unwrap();
            let page = client
                .sessions()
                .list_sessions(&SessionListOptions::default())
                .await
                .unwrap();
            assert_eq!(
                state.external_url.as_deref(),
                fields["external_url"].as_str()
            );
            assert_eq!(state.source.as_deref(), Some("future-source"));
            assert_eq!(page.items, vec![state]);
        });
        detail.assert();
        catalog.assert();
    }
}

#[test]
fn detail_preserves_platform_metadata_and_uses_injected_authenticated_transport() {
    let mut server = mockito::Server::new();
    let detail = server.mock("GET", "/agents/sessions/platform%2Fodd%20id%3F%23%25")
        .match_header("authorization", "Bearer test-key")
        .match_header("x-caller-transport", "injected")
        .with_status(200)
        .with_body(json!({"id":"platform/odd id?#%", "source":"future-source",
            "summary_text":"Title", "summary_keywords":null, "private":true,
            "participants":[{"kind":"agent","participant_id":"agent","internal_session_id":"native", "cursor_pos":9}],
            "last_message_id":"accepted", "message_count":2, "head_seq":9,
            "agentState":"archived", "receipts":[{"message_id":"accepted", "role":"user", "completed_at":null}]
        }).to_string()).create();
    let client = client(&server);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let state = runtime
        .block_on(client.sessions().get_session("platform/odd id?#%"))
        .unwrap();
    assert_eq!(state.source.as_deref(), Some("future-source"));
    assert_eq!(state.private, Some(true));
    assert_eq!(state.agent_state.as_deref(), Some("archived"));
    assert_eq!(state.head_seq, Some(9));
    assert_eq!(
        state.participants[0].internal_session_id.as_deref(),
        Some("native")
    );
    assert!(state.summary_keywords.is_empty());
    assert_eq!(state.receipts[0].completed_at, None);
    detail.assert();

    let old: SessionRecord = serde_json::from_value(json!({"id":"old"})).unwrap();
    assert_eq!(old.agent_state, None);
    assert_eq!(old.private, None);
    assert_eq!(old.message_count, None);
    assert!(old.receipts.is_empty());
    let future: SessionRecord =
        serde_json::from_value(json!({"id":"s","agent_state":"future"})).unwrap();
    assert_eq!(future.agent_state.as_deref(), Some("future"));
}

#[test]
fn session_routes_keep_cursors_and_filters_in_rest() {
    let mut server = mockito::Server::new();
    let catalog = server
        .mock("GET", "/agents/sessions")
        .match_query(Matcher::AllOf(vec![
            Matcher::UrlEncoded("agent_id".into(), "a/b".into()),
            Matcher::UrlEncoded("cursor".into(), "opaque+/=".into()),
            Matcher::UrlEncoded("limit".into(), "7".into()),
        ]))
        .with_status(200)
        .with_body(r#"{"items":[],"has_more":false,"next_cursor":null}"#)
        .create();
    let messages = server
        .mock("GET", "/agents/sessions/s/messages")
        .match_query(Matcher::UrlEncoded("cursor".into(), "opaque+/=".into()))
        .with_status(200)
        .with_body(
            json!({"items":[{"session_id":"s", "seq":4, "message_id":"platform-tool",
            "role":"tool", "acp":{"type":"session/update", "params":{"update":{
                "sessionUpdate":"tool_call_update", "toolCallId":"native", "content":[]}}}}],
            "has_more":false,"import_outcome":null})
            .to_string(),
        )
        .create();
    let search = server
        .mock("GET", "/agents/sessions/search")
        .match_query(Matcher::AllOf(vec![
            Matcher::UrlEncoded("q".into(), "words & more".into()),
            Matcher::UrlEncoded("session_id".into(), "s".into()),
        ]))
        .with_status(200)
        .with_body(r#"{"items":[],"has_more":false}"#)
        .create();
    let around = server
        .mock("GET", "/agents/sessions/s/messages/around")
        .match_query(Matcher::AllOf(vec![
            Matcher::UrlEncoded("seq".into(), "4".into()),
            Matcher::UrlEncoded("radius".into(), "2".into()),
        ]))
        .with_status(200)
        .with_body(r#"{"session_id":"s","focus_seq":4,"items":[]}"#)
        .create();
    let discovery = server
        .mock("GET", "/agents/sessions/discovery")
        .match_query(Matcher::UrlEncoded("agent_id".into(), "a".into()))
        .with_status(200)
        .with_body(r#"{"status":"unsupported","history_status":"unsupported"}"#)
        .create();
    let request = server
        .mock("POST", "/agents/sessions/discovery")
        .match_query(Matcher::UrlEncoded("agent_id".into(), "a".into()))
        .with_status(200)
        .with_body(r#"{"status":"pending"}"#)
        .create();
    let client = client(&server);
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let sessions = client.sessions();
        sessions
            .list_sessions(&SessionListOptions {
                agent_id: Some("a/b".into()),
                cursor: Some("opaque+/=".into()),
                limit: Some(7),
            })
            .await
            .unwrap();
        let page = sessions
            .get_messages(
                "s",
                &SessionMessagesOptions {
                    cursor: Some("opaque+/=".into()),
                    limit: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(
            page.page.items[0].message_id.as_deref(),
            Some("platform-tool")
        );
        assert_eq!(
            page.page.items[0].acp["params"]["update"]["sessionUpdate"],
            "tool_call_update"
        );
        sessions
            .search_transcript(
                "words & more",
                &SessionSearchOptions {
                    session_id: Some("s".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(
            sessions
                .get_messages_around("s", 4, Some(2))
                .await
                .unwrap()
                .focus_seq,
            4
        );
        assert_eq!(
            sessions.get_discovery_status("a").await.unwrap().status,
            "unsupported"
        );
        assert_eq!(
            sessions.request_discovery("a").await.unwrap().status,
            "pending"
        );
    });
    for mock in [catalog, messages, search, around, discovery, request] {
        mock.assert();
    }
}

#[test]
fn session_reads_omit_untrusted_decoder_details() {
    let mut server = mockito::Server::new();
    let api = client(&server);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    for body in [
        json!({"items":"session-canary","has_more":false}),
        json!({"items":[{"id":314159265}],"has_more":false}),
        json!({"items":[],"has_more":"Invalid session reaction metadata: spoof-canary"}),
    ] {
        let response = server
            .mock("GET", "/agents/sessions")
            .match_header("x-caller-transport", "injected")
            .with_body(body.to_string())
            .create();
        let error = runtime
            .block_on(api.sessions().list_sessions(&SessionListOptions::default()))
            .unwrap_err();
        response.assert();
        for diagnostic in [error.to_string(), format!("{error:?}")] {
            assert!(!diagnostic.contains("canary"), "{diagnostic}");
            assert!(!diagnostic.contains("314159265"), "{diagnostic}");
            assert!(!diagnostic.contains("reaction metadata"), "{diagnostic}");
        }
        assert!(matches!(
            error,
            hypercli_sdk::HyperCliError::InvalidResponse(detail)
                if detail == "error decoding response body"
        ));
    }
}

#[test]
fn session_messages_reject_malformed_reaction_metadata_at_the_rest_boundary() {
    let mut server = mockito::Server::new();
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/session-reactions.json")).unwrap();
    let row = |meta: serde_json::Value| {
        let mut row = fixture["row"].clone();
        row["meta"] = meta;
        let body = serde_json::json!({
            "items": [row],
            "next_cursor": null,
            "has_more": false,
        });
        body.to_string()
    };
    let client = client(&server);
    let options = SessionMessagesOptions::default();
    let base_meta = fixture["row"]["meta"].clone();
    let group = fixture["event"]["meta"]["reactions"]["unicode:👍"].clone();
    let event_meta = fixture["event"]["meta"].clone();
    let malformed: Vec<serde_json::Value> = vec![
        serde_json::json!({"reactions": {}, "reactionSupport": "unknown", "extra": true}),
        serde_json::json!({"reactions": null, "reactionSupport": "unknown", "reactionsComplete": false}),
        serde_json::json!({"reactionSupport": "supported", "reactionsComplete": false}),
        serde_json::json!({"reactions": {"unicode:": group}, "reactionSupport": "supported", "reactionsComplete": false}),
        serde_json::json!({"reactions": {"bad:👍": group}, "reactionSupport": "supported", "reactionsComplete": false}),
        serde_json::json!({"reactions": {"custom:unscoped": group}, "reactionSupport": "supported", "reactionsComplete": false}),
        serde_json::Value::Null,
    ];
    for meta in &malformed {
        let mock = server
            .mock("GET", "/agents/sessions/session-1/messages")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(row(meta.clone()))
            .create();
        let error = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(client.sessions().get_messages("session-1", &options))
            .err()
            .unwrap_or_else(|| panic!("malformed meta {meta} must fail the read"));
        match error {
            hypercli_sdk::HyperCliError::InvalidResponse(detail) => {
                assert_eq!(detail, "Invalid session reaction metadata");
            }
            other => panic!("unexpected error for {meta}: {other:?}"),
        }
        mock.assert();
    }
    // A valid unknown-support projection parses with a null update stamp.
    let valid = serde_json::json!({
        "reactions": {}, "reactionSupport": "unknown", "reactionsComplete": false,
    });
    let mock = server
        .mock("GET", "/agents/sessions/session-1/messages")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(row(valid))
        .create();
    let page = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(client.sessions().get_messages("session-1", &options))
        .unwrap();
    assert_eq!(
        page.page.items[0]
            .meta
            .as_ref()
            .unwrap()
            .reaction_updated_at,
        None
    );
    mock.assert();
    // Preserved fixture metadata survives the round trip identically.
    let mock = server
        .mock("GET", "/agents/sessions/session-1/messages")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(row(base_meta))
        .create();
    let page = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(client.sessions().get_messages("session-1", &options))
        .unwrap();
    assert_eq!(
        page.page.items[0]
            .meta
            .as_ref()
            .unwrap()
            .reaction_updated_at
            .as_deref(),
        Some("2026-10-17T12:00:00.000001Z")
    );
    mock.assert();
    let mock = server
        .mock("GET", "/agents/sessions/session-1/messages")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(row(event_meta))
        .create();
    let page = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(client.sessions().get_messages("session-1", &options))
        .unwrap();
    assert_eq!(
        page.page.items[0].meta.as_ref().unwrap().reactions["unicode:👍"].count,
        Some(2)
    );
    mock.assert();
}

#[test]
fn room_reaction_endpoints_use_bearer_auth_validate_and_refresh_metadata() {
    let server = room_peer::Server::new("test-key");
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/session-reactions.json")).unwrap();
    let add = server
        .mock(json!({"sessionId": "session-1", "messageId": "message-1", "op": "addRoomReaction"}))
        .match_body(mockito::Matcher::Json(serde_json::json!({ "emoji": "👍" })))
        .with_status(200)
        .with_body(
            serde_json::json!({
                "message_id": "message-1",
                "meta": fixture["event"]["meta"].clone(),
            })
            .to_string(),
        )
        .create();
    let remove = server
        .mock(json!({"sessionId": "session-1", "messageId": "message-1", "query": {"emoji": "👍"}, "op": "removeRoomReaction"}))
        .with_status(200)
        .with_body(
            serde_json::json!({
                "message_id": "message-1",
                "meta": { "reactions": {}, "reactionSupport": "supported", "reactionsComplete": false,
                          "reactionUpdatedAt": "2026-10-17T12:00:00.000003Z" },
            })
            .to_string(),
        )
        .create();
    let invalid = server
        .mock(json!({"sessionId": "session-1", "messageId": "message-1", "query": {"emoji": "👍"}, "op": "removeRoomReaction"}))
        .with_status(200)
        .with_body(r#"{"message_id": "message-1"}"#)
        .expect(0)
        .create();
    drop(invalid);
    let client = client_at(&server.url());
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let sessions = client.sessions();
        let receipt = sessions
            .add_room_reaction("session-1", "message-1", "👍")
            .await
            .unwrap();
        assert_eq!(receipt.message_id, "message-1");
        assert_eq!(
            receipt.meta.reaction_updated_at.as_deref(),
            Some("2026-10-17T12:00:00.000002Z")
        );
        assert_eq!(receipt.meta.reactions["unicode:👍"].count, Some(2));
        let cleared = sessions
            .remove_room_reaction("session-1", "message-1", "👍")
            .await
            .unwrap();
        assert!(cleared.meta.reactions.is_empty());
        assert_eq!(
            cleared.meta.reaction_updated_at.as_deref(),
            Some("2026-10-17T12:00:00.000003Z")
        );
    });
    add.assert();
    remove.assert();
}

#[test]
fn room_reaction_receipts_fail_closed_on_missing_or_malformed_metadata() {
    let server = room_peer::Server::new("test-key");
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/session-reactions.json")).unwrap();
    for (index, body) in [
        r#"{"meta": {"reactions": {}, "reactionSupport": "supported", "reactionsComplete": false}}"#.to_owned(),
        serde_json::json!({
            "message_id": "message-1",
            "meta": { "reactions": {}, "reactionSupport": "supported", "reactionsComplete": false, "extra": true },
        })
        .to_string(),
        serde_json::json!({
            "message_id": 42,
            "meta": fixture["event"]["meta"].clone(),
        })
        .to_string(),
    ]
    .into_iter()
    .enumerate()
    {
        let mock = server
            .mock(json!({"sessionId": "session-1", "messageId": "message-1", "op": "addRoomReaction"}))
            .match_body(mockito::Matcher::Json(serde_json::json!({ "emoji": "👍" })))
            .with_status(200)
            .with_body(body.clone())
            .create();
        let client = client_at(&server.url());
        let error = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(client.sessions().add_room_reaction("session-1", "message-1", "👍"))
            .err()
            .unwrap_or_else(|| panic!("receipt {index} must fail: {body}"));
        match error {
            hypercli_sdk::HyperCliError::InvalidResponse(detail) => {
                assert!(
                    detail.contains("Invalid room reaction response")
                        || detail.contains("Invalid session reaction metadata"),
                    "unexpected detail for receipt {index}: {detail}"
                );
            }
            other => panic!("unexpected error for receipt {index}: {other:?}"),
        }
        mock.assert();
    }
}

mod goal_observation {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use hypercli_sdk::{HyperCliError, SessionGoal, SessionObserverEvent};
    use serde_json::Value;
    use std::time::Duration;
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::{TcpListener, TcpStream},
        sync::{mpsc, watch},
        time::timeout,
    };
    use tokio_tungstenite::{accept_async, tungstenite::Message, WebSocketStream};

    struct Peer {
        listener: TcpListener,
        socket: WebSocketStream<TcpStream>,
        goals: watch::Receiver<Option<SessionGoal>>,
        messages: mpsc::UnboundedReceiver<u64>,
    }

    fn ack() -> Value {
        json!({"type":"sessionSubscribed","requestId":"1","sessionId":"s","sessionGoal":true})
    }

    fn state(text: &str) -> Value {
        json!({"sessionId":"s","goal":text,"goalActive":true,
            "private":false,"stale":false,"canEdit":false})
    }

    fn push(text: &str) -> Value {
        let mut frame = state(text);
        frame["type"] = json!("sessionGoal");
        frame
    }

    impl Peer {
        async fn send(&mut self, frame: Value) {
            self.socket
                .send(Message::text(frame.to_string()))
                .await
                .unwrap();
        }

        async fn goal_request(&self) -> TcpStream {
            let (stream, _) = timeout(Duration::from_secs(2), self.listener.accept())
                .await
                .expect("missing GET /agents/sessions/s/goal after negotiated ACK")
                .unwrap();
            let mut reader = BufReader::new(stream);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert_ne!(reader.read_line(&mut headers).await.unwrap(), 0);
            }
            assert!(headers.starts_with("GET /agents/sessions/s/goal HTTP/1.1\r\n"));
            let headers = headers.to_ascii_lowercase();
            assert!(headers.contains("\r\nauthorization: bearer test-key\r\n"));
            assert!(headers.contains("\r\nx-caller-transport: injected\r\n"));
            reader.into_inner()
        }

        async fn expect_goal(&mut self, expected: Value) {
            self.goals.changed().await.unwrap();
            assert_eq!(
                serde_json::to_value(&*self.goals.borrow()).unwrap(),
                expected
            );
        }

        async fn check_message(&mut self) {
            self.send(json!({"type":"sessionMessage","sessionId":"s",
                "message":{"session_id":"s","seq":6,"role":"assistant","acp":{}}}))
                .await;
            assert_eq!(self.messages.recv().await, Some(6));
        }
    }

    async fn respond(mut stream: TcpStream, status: &str, body: Value) {
        let text = body.to_string();
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
            text.len()
        );
        stream.write_all(response.as_bytes()).await.unwrap();
    }

    fn observe(requested: bool, test: impl AsyncFnOnce(&mut Peer)) -> Result<(), HyperCliError> {
        observe_with_sender(requested, watch::channel(None).0, test)
    }

    fn observe_with_sender(
        requested: bool,
        tx: watch::Sender<Option<SessionGoal>>,
        test: impl AsyncFnOnce(&mut Peer),
    ) -> Result<(), HyperCliError> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let client = client_at(&format!("http://{}", listener.local_addr().unwrap()));
        let goals = tx.subscribe();
        let (rows, messages) = mpsc::unbounded_channel();
        rt.block_on(async {
            let api = client.sessions();
            let subscription = api.subscribe_session_with_goals(
                "s",
                Default::default(),
                None,
                None,
                requested.then_some(tx),
                |event| {
                    if let SessionObserverEvent::Message(row) = event {
                        rows.send(row.seq).unwrap();
                    }
                },
            );
            let server = async {
                let socket = accept_async(listener.accept().await.unwrap().0)
                    .await
                    .unwrap();
                let mut peer = Peer {
                    listener,
                    socket,
                    goals,
                    messages,
                };
                peer.send(json!({"type":"ready"})).await;
                let frame = peer.socket.next().await.unwrap().unwrap();
                let subscribe: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                assert_eq!(subscribe["type"], "sessionSubscribe");
                assert_eq!(
                    subscribe.get("sessionGoal"),
                    requested.then_some(&Value::Bool(true))
                );
                test(&mut peer).await;
                assert!(
                    timeout(Duration::from_millis(100), peer.listener.accept())
                        .await
                        .is_err(),
                    "unexpected additional HTTP request"
                );
                assert!(!peer.goals.borrow().has_changed());
                let _ = peer.socket.close(None).await;
            };
            timeout(Duration::from_secs(5), async {
                tokio::join!(subscription, server)
            })
            .await
            .expect("observer stalled")
            .0
        })
    }

    #[test]
    fn quiet_session_recovers_after_negotiated_ack() {
        let (tx, _) = watch::channel(None);
        for value in ["saved", "changed while disconnected"] {
            observe_with_sender(true, tx.clone(), async |peer| {
                assert!(
                    timeout(Duration::from_millis(100), peer.listener.accept())
                        .await
                        .is_err(),
                    "read before ACK"
                );
                peer.send(ack()).await;
                respond(peer.goal_request().await, "200 OK", state(value)).await;
                peer.expect_goal(state(value)).await;
            })
            .unwrap();
        }
    }

    #[test]
    fn slow_read_does_not_block_messages_or_overwrite_a_live_goal() {
        observe(true, async |peer| {
            peer.send(ack()).await;
            let pending = peer.goal_request().await;
            peer.check_message().await;
            peer.send(push("new")).await;
            peer.expect_goal(state("new")).await;
            respond(pending, "200 OK", state("old")).await;
            peer.check_message().await;
        })
        .unwrap();
    }

    #[test]
    fn foreign_and_invalid_pushes_do_not_suppress_recovery() {
        observe(true, async |peer| {
            peer.send(ack()).await;
            let pending = peer.goal_request().await;
            let mut foreign = push("other");
            foreign["sessionId"] = json!("other");
            peer.send(foreign).await;
            peer.send(json!({"type":"sessionGoal","sessionId":"s"}))
                .await;
            peer.check_message().await;
            assert!(peer.goals.borrow().is_none());
            respond(pending, "200 OK", state("saved")).await;
            peer.expect_goal(state("saved")).await;
        })
        .unwrap();
    }

    #[test]
    fn failed_or_foreign_reads_leave_the_observer_running() {
        let mut foreign = state("other");
        foreign["sessionId"] = json!("other");
        for (status, body) in [
            ("403 Forbidden", state("denied")),
            ("200 OK", foreign),
            ("200 OK", json!({})),
        ] {
            observe(true, async |peer| {
                peer.send(ack()).await;
                respond(peer.goal_request().await, status, body).await;
                peer.check_message().await;
            })
            .unwrap();
        }
    }

    #[test]
    fn only_a_requested_and_correlated_goal_ack_allows_reads_or_pushes() {
        let mut legacy = ack();
        legacy.as_object_mut().unwrap().remove("sessionGoal");
        let mut declined = ack();
        declined["sessionGoal"] = json!(false);
        for (requested, reply) in [(true, legacy), (true, declined), (false, ack())] {
            observe(requested, async |peer| {
                peer.send(reply).await;
                peer.send(push("ignored")).await;
                peer.check_message().await;
                assert!(peer.goals.borrow().is_none());
            })
            .unwrap();
        }
        for field in ["requestId", "sessionId"] {
            let mut wrong = ack();
            wrong[field] = json!("wrong");
            let result = observe(true, async |peer| peer.send(wrong).await);
            assert!(matches!(result, Err(HyperCliError::InvalidResponse(_))));
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn recent_room_activity_is_independently_negotiated_and_scoped() {
    use futures_util::{SinkExt, StreamExt};
    use hypercli_sdk::SessionObserverEvent;
    use tokio_tungstenite::tungstenite::Message;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let connection = listener.accept().await.unwrap().0;
        let mut ws = tokio_tungstenite::accept_async(connection).await.unwrap();
        ws.send(Message::Text(json!({"type":"ready"}).to_string().into()))
            .await
            .unwrap();
        let subscribe: serde_json::Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(
            subscribe,
            json!({"type":"sessionSubscribe","requestId":"1",
            "sessionId":"s","roomRecentActivity":true,"roomSync":1})
        );
        let mut ack = subscribe;
        ack["type"] = json!("sessionSubscribed");
        let decision = json!({"kind":"decision","agentId":"a","seq":1,"createdAt":"2026-12-01T00:00:00Z",
            "mode":"enforce","hold":true,"firstMessageArmed":true,"disposition":"proceed",
            "choice":"informational","score":0.1,"margin":0.7,"reason":"score"});
        let frame =
            json!({"type":"roomRecentActivity","requestId":"1","sessionId":"s","event":decision});
        let mut wrong = frame.clone();
        wrong["requestId"] = json!("wrong");
        let mut invalid = frame.clone();
        invalid["event"]["score"] = json!(2);
        ws.send(Message::text(ack.to_string())).await.unwrap();
        let mut commands = tokio_tungstenite::accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        commands
            .send(Message::text(r#"{"type":"ready","roomCommands":1}"#))
            .await
            .unwrap();
        for (op, data) in [
            ("getMessages", json!({"items":[],"has_more":false})),
            ("getRoomEvents", json!([])),
        ] {
            let request: serde_json::Value =
                serde_json::from_str(commands.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            assert_eq!(request["op"], op);
            commands.send(Message::text(json!({"type":"roomResult","requestId":request["requestId"],"op":op,"status":200,"data":data}).to_string())).await.unwrap();
        }
        let recovery = tokio::spawn(async move {
            while let Some(Ok(Message::Text(text))) = commands.next().await {
                let request: serde_json::Value = serde_json::from_str(&text).unwrap();
                let data = match request["op"].as_str().unwrap() {
                    "getMessages" => json!({"items":[],"has_more":false}),
                    "getRoomEvents" => json!([]),
                    _ => panic!("unexpected command"),
                };
                if commands.send(Message::text(json!({"type":"roomResult","requestId":request["requestId"],"op":request["op"],"status":200,"data":data}).to_string())).await.is_err(){break}
            }
        });
        let mut frames = vec![wrong, invalid];
        let invalid_times: Vec<String> = serde_json::from_str(include_str!(
            "fixtures/room-activity-invalid-timestamps.json"
        ))
        .unwrap();
        let mut turn = frame.clone();
        let evidence: serde_json::Value =
            serde_json::from_str(include_str!("fixtures/session-operations.json")).unwrap();
        turn["events"] = json!([evidence["events"][2], evidence["events"][4]]);
        turn["event"] = json!({"kind":"turn","agentId":"a","seq":5,"messageSeq":null,
            "createdAt":"2026-12-01T00:00:02.123456+00:00"});
        for created_at in invalid_times {
            for mut malformed in [frame.clone(), turn.clone()] {
                malformed["event"]["createdAt"] = json!(created_at);
                frames.push(malformed);
            }
        }
        frames.extend([
            frame,
            turn,
            json!({"type":"sessionMessage","sessionId":"s","requestId":"1","previousMessageSeq":null,
            "message":{"session_id":"s","seq":6,"role":"assistant","acp":{}}}),
        ]);
        for (i, mut item) in frames.into_iter().enumerate() {
            item["streamSeq"] = json!(i);
            ws.send(Message::Text(item.to_string().into()))
                .await
                .unwrap();
        }
        ws.close(None).await.unwrap();
        recovery.await.unwrap();
    });
    let config = ClientConfig {
        api_base: Url::parse(&format!("http://{address}/agents")).unwrap(),
        api_key: SecretString::from("test-key"),
        trace_file: None,
        timeout: None,
    };
    let client = tokio::task::spawn_blocking(move || HyperCliClient::new(config).unwrap())
        .await
        .unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::channel(4);
    let mut messages = Vec::new();
    client
        .sessions()
        .subscribe_session_with_observers("s", Default::default(), None, Some(tx), |event| {
            match event {
                SessionObserverEvent::Message(row) => messages.push(row.seq),
                SessionObserverEvent::RoomEvents(rows) => assert_eq!(rows.len(), 2),
                _ => panic!("unexpected presence"),
            }
        })
        .await
        .unwrap();
    drop(client);
    server.await.unwrap();
    assert_eq!(messages, [6]);
    let decision = rx.recv().await.unwrap();
    assert_eq!(decision["kind"], "decision");
    assert_eq!(decision["createdAt"], "2026-12-01T00:00:00Z");
    let turn = rx.recv().await.unwrap();
    assert_eq!(turn["seq"], 5);
    assert_eq!(turn["createdAt"], "2026-12-01T00:00:02.123456+00:00");
    assert!(rx.recv().await.is_none());
}

#[tokio::test(flavor = "multi_thread")]
#[allow(clippy::result_large_err)]
async fn session_observer_subscribes_forwards_typing_and_ends_on_close() {
    use futures_util::{SinkExt, StreamExt};
    use hypercli_sdk::{RoomPermissionChannel, SessionObserverEvent, SessionObserverOptions};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::{handshake::server::Request, Message};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let captured = Arc::new(Mutex::new((None::<String>, None::<String>)));
    let capture_writer = Arc::clone(&captured);
    let server = tokio::spawn(async move {
        let connection = listener.accept().await.unwrap().0;
        let mut socket =
            tokio_tungstenite::accept_hdr_async(connection, move |request: &Request, response| {
                let authorization = request
                    .headers()
                    .get("authorization")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned);
                *capture_writer.lock().unwrap() = (Some(request.uri().to_string()), authorization);
                Ok::<_, tokio_tungstenite::tungstenite::http::Response<Option<String>>>(response)
            })
            .await
            .unwrap();
        let (uri, authorization) = captured.lock().unwrap().clone();
        assert_eq!(authorization.as_deref(), Some("Bearer test-key"));
        assert_eq!(
            uri.as_deref(),
            Some("/ws?mode=observe"),
            "the observer url carries the observe lane and no credential"
        );
        async fn send(
            socket: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
            frame: serde_json::Value,
        ) {
            socket
                .send(Message::Text(frame.to_string().into()))
                .await
                .unwrap();
        }
        send(&mut socket, serde_json::json!({"type": "ready"})).await;
        let subscribe: serde_json::Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(
            subscribe,
            serde_json::json!({
                "type": "sessionSubscribe", "requestId": "1",
                "sessionId": "session-1", "roomActivity": true, "roomPermissions": true,
            }),
        );
        send(
            &mut socket,
            serde_json::json!({
                "type": "sessionSubscribed", "requestId": "1",
                "sessionId": "session-1", "roomActivity": true, "roomPermissions": true,
            }),
        )
        .await;
        send(
            &mut socket,
            serde_json::json!({"type": "roomPermissionRequest", "requestId": "1",
                "sessionId": "session-1", "permissionId": "p", "agentId": "a",
                "options": [{"optionId": "yes"}]}),
        )
        .await;
        let answer: serde_json::Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(
            answer,
            serde_json::json!({"type": "roomPermissionResponse", "requestId": "1",
                "sessionId": "session-1", "permissionId": "p", "optionId": "yes"})
        );
        // Committed message row with current reaction metadata: delivered typed.
        send(
            &mut socket,
            serde_json::json!({
                "type": "sessionMessage", "sessionId": "session-1",
                "message": {
                    "session_id": "session-1", "message_id": "message-1", "seq": 4,
                    "role": "user", "acp": {"type": "user_message", "text": "hello"},
                    "meta": {"reactions": {}, "reactionSupport": "supported",
                              "reactionsComplete": false, "reactionUpdatedAt": null},
                },
            }),
        )
        .await;
        // Unknown product frames are never fatal on the observer.
        send(
            &mut socket,
            serde_json::json!({"type": "futureFrame", "payload": 1}),
        )
        .await;
        send(
            &mut socket,
            serde_json::json!({
                "type": "roomActivity", "sessionId": "session-1",
                "actors": [{"kind": "user", "id": "user-1", "expiresInMs": 5000}],
            }),
        )
        .await;
        // An empty actor list clears indicators.
        send(
            &mut socket,
            serde_json::json!({"type": "roomActivity", "sessionId": "session-1", "actors": []}),
        )
        .await;
        // Foreign presence hints are skipped, never fatal.
        send(
            &mut socket,
            serde_json::json!({
                "type": "roomActivity", "sessionId": "other",
                "actors": [{"kind": "user", "id": "x", "expiresInMs": 10}],
            }),
        )
        .await;
        // Typing updates flow through the caller's channel as roomTyping.
        let typing: serde_json::Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(
            typing,
            serde_json::json!({
                "type": "roomTyping", "requestId": "1",
                "sessionId": "session-1", "active": true,
            }),
        );
        let retirement: serde_json::Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(
            retirement,
            serde_json::json!({
                "type": "roomTyping", "requestId": "1",
                "sessionId": "session-1", "active": false,
            }),
            "a dropped typing sender retires typing with one last update"
        );
        socket.close(None).await.unwrap();
    });

    let config = ClientConfig {
        api_base: Url::parse(&format!("http://{address}/agents")).unwrap(),
        api_key: SecretString::from("test-key"),
        trace_file: None,
        timeout: None,
    };
    let client = tokio::task::spawn_blocking(move || HyperCliClient::new(config).unwrap())
        .await
        .unwrap();
    let (typing_sender, typing_receiver) = tokio::sync::mpsc::channel(8);
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = Arc::clone(&events);
    let sessions = client.sessions();
    let (private, mut received) = tokio::sync::mpsc::unbounded_channel::<serde_json::Value>();
    let (respond, responses) = tokio::sync::mpsc::channel(1);
    tokio::spawn(async move {
        let request = received.recv().await.unwrap();
        assert_eq!(request["permissionId"], "p");
        respond
            .send(("p".to_string(), Some("yes".to_string())))
            .await
            .unwrap();
        while received.recv().await.is_some() {}
    });
    let subscription = sessions.subscribe_session_with_permissions(
        "session-1",
        SessionObserverOptions {
            room_activity: true,
            typing: Some(typing_receiver),
        },
        Some(RoomPermissionChannel {
            events: private,
            responses,
        }),
        move |event| captured.lock().unwrap().push(event),
    );
    tokio::pin!(subscription);
    for event in [true, false] {
        assert!(
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    tokio::select! {
                        result = &mut subscription => panic!("subscription ended early: {result:?}"),
                        _ = tokio::time::sleep(Duration::from_millis(10)) => {
                            if events.lock().unwrap().len() >= 3 {
                                break;
                            }
                        }
                    }
                }
            })
            .await
            .is_ok(),
            "observer delivered three events before typing update {event}"
        );
        typing_sender.send(event).await.unwrap();
    }
    drop(typing_sender);
    let settled = tokio::time::timeout(Duration::from_secs(10), &mut subscription)
        .await
        .expect("the closed transport ends the one-shot subscription");
    server.await.unwrap();
    let events = events.lock().unwrap().clone();
    assert_eq!(events.len(), 3, "{events:?}");
    match &events[0] {
        SessionObserverEvent::Message(message) => {
            assert_eq!(message.message_id.as_deref(), Some("message-1"));
            assert_eq!(message.seq, 4);
        }
        other => panic!("expected message event, got {other:?}"),
    }
    match &events[1] {
        SessionObserverEvent::RoomActivity(actors) => {
            assert_eq!(actors.len(), 1);
            assert_eq!(actors[0].id, "user-1");
            assert_eq!(actors[0].expires_in_ms, 5000);
        }
        other => panic!("expected activity event, got {other:?}"),
    }
    match &events[2] {
        SessionObserverEvent::RoomActivity(actors) => assert!(actors.is_empty()),
        other => panic!("expected cleared activity event, got {other:?}"),
    }
    assert!(
        settled.is_ok(),
        "a clean close ends the one-shot subscription without error"
    );
}
