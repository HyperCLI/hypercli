#[path = "support/room_peer.rs"]
mod room_peer;
use hypercli_sdk::{ClientConfig, HyperCliClient, SessionOperationError};
use serde_json::{json, Value};

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/session-operations.json")).unwrap()
}

fn client(base: &str) -> HyperCliClient {
    HyperCliClient::new_with_product_api_base(
        ClientConfig {
            api_base: base.parse().unwrap(),
            api_key: "fixture".into(),
            trace_file: None,
            timeout: None,
        },
        base.parse().unwrap(),
    )
    .unwrap()
}

#[tokio::test]
async fn operations() {
    let f = fixture();
    let s = f["session"].as_str().unwrap();
    let a = f["agent"].as_str().unwrap();
    let r = f["room"].as_str().unwrap();
    let mut server = mockito::Server::new_async().await;
    let cli = client(&format!("{}/agents", server.url()));
    let api = cli.sessions();
    let peer = room_peer::Server::new("fixture");
    let product = client(&peer.url());
    let rooms = product.rooms();
    let deleted = peer
        .mock(json!({"op":"deleteSession","sessionId":s}))
        .expect(1)
        .with_body(f["sessionDeleted"][1].to_string())
        .create();
    assert_eq!(
        json!(rooms.delete_session(s).await.unwrap()),
        f["sessionDeleted"][1]
    );
    deleted.assert();
    let renamed = peer
        .mock(json!({"op":"renameSession","sessionId":s}))
        .match_body(mockito::Matcher::Json(json!({"title":null})))
        .with_body(json!({"id":s}).to_string())
        .create();
    rooms.rename_session(s, None).await.unwrap();
    renamed.assert();
    macro_rules! route {
        ($verb:expr,$path:expr,$status:expr,$body:expr) => {{
            server
                .mock($verb, format!("/agents{}", $path).as_str())
                .match_header("authorization", "Bearer fixture")
                .match_body("")
                .with_status($status)
                .with_body($body)
                .expect(1)
                .create_async()
                .await
        }};
    }
    let m = route!(
        "POST",
        format!("/sessions/{s}/messages/7/resubmit"),
        200,
        f["queued"].to_string()
    );
    api.resubmit_session_message(s, 7, None).await.unwrap();
    m.assert_async().await;
    let m = route!(
        "POST",
        format!("/sessions/{s}/messages/7/resubmit?agent_id={a}"),
        200,
        f["queued"].to_string()
    );
    let receipt = api.resubmit_session_message(s, 7, Some(a)).await.unwrap();
    assert_eq!(json!(receipt), f["queued"]);
    m.assert_async().await;
    for body in f["sessionDeleted"].as_array().unwrap() {
        let m = route!("DELETE", format!("/sessions/{s}"), 200, body.to_string());
        assert_eq!(json!(api.delete_session(s).await.unwrap()), *body);
        m.assert_async().await;
        for (field, invalid) in [
            ("id", r),
            ("room_id", s),
            ("status", "live"),
            ("extra", "x"),
        ] {
            let mut bad = body.clone();
            bad[field] = json!(invalid);
            let m = route!("DELETE", format!("/sessions/{s}"), 200, bad.to_string());
            assert!(api.delete_session(s).await.is_err());
            m.assert_async().await;
        }
    }
    for timestamp in f["invalidDeletedAt"].as_array().unwrap() {
        let mut bad = f["sessionDeleted"][0].clone();
        bad["deleted_at"] = timestamp.clone();
        let m = route!("DELETE", format!("/sessions/{s}"), 200, bad.to_string());
        assert!(api.delete_session(s).await.is_err(), "{timestamp}");
        m.assert_async().await;
    }
    let m = route!("POST", format!("/sessions/{s}/import"), 202, "");
    api.request_session_import(s).await.unwrap();
    m.assert_async().await;
    let m = peer
        .mock(json!({"op":"getRoomEvents","sessionId":s}))
        .with_body(f["events"].to_string())
        .create();
    assert_eq!(json!(rooms.get_room_events(s).await.unwrap()), f["events"]);
    m.assert();
    for c in f["capabilities"].as_array().unwrap() {
        let m = route!(
            "GET",
            format!("/sessions/{s}/capabilities?agent_id={a}"),
            200,
            c.to_string()
        );
        assert_eq!(
            json!(api.get_session_prompt_capabilities(s, a).await.unwrap()),
            *c
        );
        m.assert_async().await;
    }
    let m = peer
        .mock(json!({"op":"deleteRoom","roomId":r}))
        .with_body(f["deleted"].to_string())
        .create();
    let deleted = rooms.delete_room_with_prompt(r).await.unwrap();
    assert_eq!(deleted.room.status, "deleted");
    assert_eq!(deleted.prompt_conflict, Some(true));
    m.assert();

    for case in f["invalidImport"].as_array().unwrap() {
        let m = route!(
            "POST",
            format!("/sessions/{s}/import"),
            case[0].as_u64().unwrap() as usize,
            case[1].as_str().unwrap()
        );
        assert!(api.request_session_import(s).await.is_err());
        m.assert_async().await;
    }
    let mut bad = f["queued"].clone();
    bad["seq"] = json!(9);
    let m = route!(
        "POST",
        format!("/sessions/{s}/messages/7/resubmit"),
        200,
        bad.to_string()
    );
    assert!(api.resubmit_session_message(s, 7, None).await.is_err());
    m.assert_async().await;
    let m = peer
        .mock(json!({"op":"getRoomEvents","sessionId":s}))
        .with_body("[{\"seq\":7}]")
        .create();
    assert!(rooms.get_room_events(s).await.is_err());
    m.assert();
    let mut bad = f["capabilities"][0].clone();
    bad["agent_id"] = json!(r);
    let m = route!(
        "GET",
        format!("/sessions/{s}/capabilities?agent_id={a}"),
        200,
        bad.to_string()
    );
    assert!(api.get_session_prompt_capabilities(s, a).await.is_err());
    m.assert_async().await;
    for (field, wrong) in [("id", s), ("status", "live")] {
        let mut bad = f["deleted"].clone();
        bad[field] = json!(wrong);
        let m = peer
            .mock(json!({"op":"deleteRoom","roomId":r}))
            .with_body(bad.to_string())
            .create();
        assert!(rooms.delete_room(r).await.is_err());
        m.assert();
    }
}

#[tokio::test]
async fn writes_preserve_errors_without_replay_or_redirect() {
    let f = fixture();
    let s = f["session"].as_str().unwrap();
    let r = f["room"].as_str().unwrap();
    let mut server = mockito::Server::new_async().await;
    let cli = client(&format!("{}/agents", server.url()));
    let peer = room_peer::Server::new("fixture");
    let product = client(&peer.url());
    let target = server.mock("POST", "/other").expect(0).create_async().await;
    for status in f["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n.as_u64().unwrap() as usize)
        .chain([307, 308, 421])
    {
        let receipt = peer
            .mock(json!({"op":"deleteRoom","roomId":r}))
            .with_status(status)
            .with_body(json!({"detail":f["detail"]}).to_string())
            .create();
        let error = product.rooms().delete_room(r).await.unwrap_err();
        assert_eq!(error.status().unwrap().as_u16() as usize, status);
        assert!(matches!(error,SessionOperationError::Http{detail,..} if detail==f["detail"]));
        receipt.assert();
        for (verb, path) in [
            ("POST", format!("/agents/sessions/{s}/import")),
            ("POST", format!("/agents/sessions/{s}/messages/7/resubmit")),
        ] {
            let mock = server
                .mock(verb, path.as_str())
                .with_status(status)
                .with_header("location", "/other")
                .with_body(json!({"detail":f["detail"]}).to_string())
                .expect(1)
                .create_async()
                .await;
            let error = if path.ends_with("/import") {
                cli.sessions().request_session_import(s).await.unwrap_err()
            } else {
                cli.sessions()
                    .resubmit_session_message(s, 7, None)
                    .await
                    .unwrap_err()
            };
            assert_eq!(error.status().unwrap().as_u16() as usize, status);
            assert!(matches!(error,SessionOperationError::Http{detail,..} if detail==f["detail"]));
            mock.assert_async().await;
        }
    }
    target.assert_async().await;
}

#[tokio::test]
async fn reject_non_object_records_and_non_literal_discriminators() {
    let f = fixture();
    let s = f["session"].as_str().unwrap();
    let a = f["agent"].as_str().unwrap();
    let mut server = mockito::Server::new_async().await;
    let cli = client(&format!("{}/agents", server.url()));
    let peer = room_peer::Server::new("fixture");
    let product = client(&peer.url());
    let mut accepted = Vec::new();
    for (group, method, suffix) in [
        ("invalidResubmit", "POST", "messages/7/resubmit".to_owned()),
        (
            "invalidCapabilities",
            "GET",
            format!("capabilities?agent_id={a}"),
        ),
        ("invalidEvents", "GET", "room/events".to_owned()),
    ] {
        let path = format!("/agents/sessions/{s}/{suffix}");
        for (index, body) in f[group].as_array().unwrap().iter().enumerate() {
            if group == "invalidEvents" {
                let m = peer
                    .mock(json!({"op":"getRoomEvents","sessionId":s}))
                    .with_body(body.to_string())
                    .create();
                assert!(matches!(
                    product.rooms().get_room_events(s).await,
                    Err(SessionOperationError::Client(
                        hypercli_sdk::HyperCliError::InvalidResponse(_)
                    ))
                ));
                m.assert();
                continue;
            }
            let mock = server
                .mock(method, path.as_str())
                .with_body(body.to_string())
                .expect(1)
                .create_async()
                .await;
            let result = match group {
                "invalidResubmit" => cli
                    .sessions()
                    .resubmit_session_message(s, 7, None)
                    .await
                    .map(drop),
                "invalidCapabilities" => cli
                    .sessions()
                    .get_session_prompt_capabilities(s, a)
                    .await
                    .map(drop),
                _ => unreachable!(),
            };
            mock.assert_async().await;
            if !matches!(
                result,
                Err(SessionOperationError::Client(
                    hypercli_sdk::HyperCliError::InvalidResponse(_)
                ))
            ) {
                accepted.push(format!("{group}[{index}]"));
            }
        }
    }
    assert!(accepted.is_empty(), "accepted: {accepted:?}");
}

#[tokio::test]
async fn resubmit_only_sends_positive_safe_sequences() {
    let f = fixture();
    let s = f["session"].as_str().unwrap();
    let mut server = mockito::Server::new_async().await;
    let cli = client(&format!("{}/agents", server.url()));
    let max = f["maxSeq"].as_u64().unwrap();
    let mut receipt = f["queued"].clone();
    receipt["seq"] = json!(max);
    let path = |seq| format!("/agents/sessions/{s}/messages/{seq}/resubmit");
    let mock = server
        .mock("POST", path(max).as_str())
        .with_body(receipt.to_string())
        .expect(1)
        .create_async()
        .await;
    assert_eq!(
        cli.sessions()
            .resubmit_session_message(s, max, None)
            .await
            .unwrap()
            .seq,
        max
    );
    mock.assert_async().await;
    for seq in f["invalidSeq"].as_array().unwrap() {
        let seq = seq.as_u64().unwrap();
        let mock = server
            .mock("POST", path(seq).as_str())
            .expect(0)
            .create_async()
            .await;
        assert!(cli
            .sessions()
            .resubmit_session_message(s, seq, None)
            .await
            .is_err());
        mock.assert_async().await;
    }
}
