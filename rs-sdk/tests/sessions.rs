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

fn client(server: &mockito::ServerGuard) -> HyperCliClient {
    let mut headers = HeaderMap::new();
    headers.insert("x-caller-transport", HeaderValue::from_static("injected"));
    HyperCliClient::with_http_clients(
        ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-key"),
            trace_file: None,
            timeout: None,
        },
        Url::parse(&server.url()).unwrap(),
        reqwest::blocking::Client::builder()
            .no_proxy()
            .build()
            .unwrap(),
        reqwest::Client::builder()
            .no_proxy()
            .default_headers(headers)
            .build()
            .unwrap(),
    )
    .unwrap()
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
fn setup_reads_exact_agent_and_session_and_requires_complete_known_setup() {
    let mut server = mockito::Server::new();
    let setup = server.mock("GET", "/agents/sessions/s%2Fid/setup")
        .match_query(Matcher::UrlEncoded("agent_id".into(), "a".into()))
        .match_header("authorization", "Bearer test-key")
        .match_header("x-caller-transport", "injected")
        .with_body(json!({"session_id":"s/id", "agent_id":"a", "setup":{"cwd":"/original", "mcpServers":[]}}).to_string())
        .create();
    let client = client(&server);
    let result = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(client.sessions().get_setup("s/id", "a"))
        .unwrap();
    assert_eq!(result.setup.unwrap().cwd, "/original");
    setup.assert();
    for invalid in [
        json!([]),
        json!({}),
        json!({"cwd":"/x"}),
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
            "summary_text":"Title", "summary_keywords":null,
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
                assert!(
                    detail.contains("Invalid session reaction metadata"),
                    "unexpected detail for {meta}: {detail}"
                );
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
    let mut server = mockito::Server::new();
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "fixtures/session-reactions.json"
    ))
    .unwrap();
    let add = server
        .mock(
            "POST",
            "/agents/sessions/session-1/room/messages/message-1/reactions",
        )
        .match_header("authorization", "Bearer test-key")
        .match_body(mockito::Matcher::Json(serde_json::json!({ "emoji": "👍" })))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({
                "message_id": "message-1",
                "meta": fixture["event"]["meta"].clone(),
            })
            .to_string(),
        )
        .create();
    let remove = server
        .mock(
            "DELETE",
            "/agents/sessions/session-1/room/messages/message-1/reactions",
        )
        .match_query(mockito::Matcher::UrlEncoded("emoji".into(), "👍".into()))
        .match_header("authorization", "Bearer test-key")
        .with_status(200)
        .with_header("content-type", "application/json")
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
        .mock(
            "DELETE",
            "/agents/sessions/session-1/room/messages/message-1/reactions",
        )
        .match_query(mockito::Matcher::UrlEncoded("emoji".into(), "👍".into()))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(r#"{"message_id": "message-1"}"#)
        .expect(0)
        .create();
    drop(invalid);
    let client = client(&server);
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
    let mut server = mockito::Server::new();
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "fixtures/session-reactions.json"
    ))
    .unwrap();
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
            .mock(
                "POST",
                "/agents/sessions/session-1/room/messages/message-1/reactions",
            )
            .match_header("authorization", "Bearer test-key")
            .match_body(mockito::Matcher::Json(serde_json::json!({ "emoji": "👍" })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(body.clone())
            .create();
        let client = client(&server);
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
