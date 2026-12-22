use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::{
    ArtifactAnswer, ArtifactInteraction, ArtifactResolutionRequest, ClientConfig, HyperCliClient,
    SessionMessage, SessionObserverEvent,
};
use mockito::Matcher;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::{handshake::server::Request, Message};

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/session-artifacts.json")).unwrap()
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

#[test]
fn product_history_narrows_only_matching_publications() {
    let f = fixture();
    let wire = &f["revision"];
    let mut row: SessionMessage = serde_json::from_value(json!({
        "session_id": wire["sessionId"], "seq": 1, "role": "assistant",
        "participant_kind": "agent", "participant_id": "publisher",
        "acp": {"type":"artifact", "revision":wire}
    }))
    .unwrap();
    let revision = row.artifact_revision().unwrap();
    assert_eq!(json!(revision.receipt.unwrap().option_ids), f["canonical"]);
    assert_eq!(row.acp["revision"], *wire);
    for value in f["supported"].as_array().unwrap() {
        row.acp["revision"]["artifact"]["interaction"] = value.clone();
        assert!(matches!(
            row.artifact_revision().unwrap().artifact.interaction,
            Some(ArtifactInteraction::Text { .. } | ArtifactInteraction::Reply { .. })
        ));
    }
    for value in f["inert"].as_array().unwrap() {
        row.acp["revision"]["artifact"]["interaction"] = value.clone();
        assert!(row
            .artifact_revision()
            .unwrap()
            .artifact
            .interaction
            .is_none());
    }
    row.acp["revision"]["sessionId"] = json!("foreign");
    assert!(row.artifact_revision().is_none());
    row.acp = f["privateRefusal"].clone();
    assert!(row.artifact_revision().is_none() && row.artifact_resolution().is_none());
}

fn resolution_row(author: &Value, frame: &Value) -> Value {
    let mut row = author.clone();
    row["session_id"] = frame["sessionId"].clone();
    row["seq"] = json!(2);
    row["acp"] = frame.clone();
    row
}

#[test]
fn resolution_attribution_in_history() {
    let f = fixture();
    let authors = &f["attribution"];
    for (decision, receipt) in [
        ("answered", &f["revision"]["receipt"]),
        ("dismissed", &f["receipts"]["identity"]),
        ("expired", &Value::Null),
    ] {
        let mut frame = f["expired"].clone();
        frame["decision"] = json!(decision);
        frame["receipt"] = receipt.clone();
        let expired = decision == "expired";
        let omitted = json!({"role":"assistant"});
        let cases = [
            (&authors["human"], !expired),
            (&authors["expiry"], expired),
            (&omitted, expired),
        ];
        let invalid = authors["invalid"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| (a, false));
        for (author, valid) in cases.into_iter().chain(invalid) {
            let mut row: SessionMessage =
                serde_json::from_value(resolution_row(author, &frame)).unwrap();
            let event = row.artifact_resolution();
            assert_eq!(event.is_some(), valid, "{decision}: {author}");
            assert_eq!(row.acp, frame);
            assert!(row.artifact_revision().is_none());
            if valid {
                assert_eq!(json!(event.unwrap().receipt), *receipt);
                row.acp["sessionId"] = json!("foreign");
                assert!(row.artifact_resolution().is_none());
                row.acp = frame.clone();
                row.acp.as_object_mut().unwrap().remove("receipt");
                assert!(row.artifact_resolution().is_none());
            }
        }
    }
}

#[tokio::test]
async fn observer_preserves_resolution_attribution() {
    let f = fixture();
    let sid = f["expired"]["sessionId"].as_str().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/agents", listener.local_addr().unwrap());
    let api = tokio::task::spawn_blocking(move || client(&base))
        .await
        .unwrap();
    let peer = async {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        ws.send(Message::Text(r#"{"type":"ready"}"#.into()))
            .await
            .unwrap();
        let mut ack: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        ack["type"] = json!("sessionSubscribed");
        ws.send(Message::Text(ack.to_string().into()))
            .await
            .unwrap();
        let authors = &f["attribution"];
        let mut answer = f["expired"].clone();
        answer["decision"] = json!("answered");
        answer["receipt"] = f["revision"]["receipt"].clone();
        for (i, (author, frame)) in [
            (&json!({"role":"assistant","participant_kind":"agent","participant_id":"publisher"}), &answer),
            (&json!({"role":"user","participant_kind":"user","participant_id":"other"}), &answer),
            (&authors["human"], &answer),
            (&authors["expiry"], &f["expired"]),
        ].into_iter().enumerate() {
            let mut row = resolution_row(author, frame);
            row["seq"] = json!(i + 2);
            let event = json!({"type":"sessionMessage","sessionId":sid,"message":row});
            ws.send(Message::Text(event.to_string().into())).await.unwrap();
        }
        ws.close(None).await.unwrap();
    };
    let mut outcomes = Vec::new();
    let sessions = api.sessions();
    let subscription = sessions.subscribe_session(sid, Default::default(), |event| {
        if let SessionObserverEvent::Message(row) = event {
            outcomes.push(row.artifact_resolution().is_some());
        }
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let (_, result) = tokio::join!(peer, subscription);
        result.unwrap();
    })
    .await
    .unwrap();
    assert_eq!(outcomes, [false, false, true, true]);
}

#[test]
fn committed_receipts_require_the_exact_answer_variant() {
    let f = fixture();
    let cases = &f["receipts"];
    let bounds = json!([["answered", {"text":"🦀".repeat(241)}],["dismissed",{"requestId":"x".repeat(129)}]]);
    for (valid, rows) in [
        (true, &cases["good"]),
        (false, &cases["bad"]),
        (false, &bounds),
    ] {
        for case in rows.as_array().unwrap() {
            let mut frame = f["expired"].clone();
            frame["decision"] = case[0].clone();
            if let Some(fields) = case[1].as_object() {
                frame["receipt"] = cases["identity"].clone();
                frame["receipt"]
                    .as_object_mut()
                    .unwrap()
                    .extend(fields.clone());
            }
            let author = &f["attribution"][if case[0] == "expired" {
                "expiry"
            } else {
                "human"
            }];
            let row: SessionMessage =
                serde_json::from_value(resolution_row(author, &frame)).unwrap();
            assert_eq!(row.artifact_resolution().is_some(), valid, "{case}");
            assert_eq!(row.acp, frame);
        }
    }
}

#[test]
fn version_read_and_observer() {
    let f = fixture();
    let mut server = mockito::Server::new();
    let api = client(&format!("{}/agents", server.url()));
    let sid = f["revision"]["sessionId"].as_str().unwrap();
    let aid = f["revision"]["artifactId"].as_str().unwrap();
    let path = format!("/agents/sessions/{sid}/artifacts/{aid}");
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        for version in f["versions"].as_array().unwrap() {
            let mut wire = f["revision"].clone();
            wire["artifact"]["v"] = version.clone();
            let row: SessionMessage = serde_json::from_value(json!({
                "session_id":sid,"seq":1,"role":"assistant","acp":{"type":"artifact","revision":wire}
            })).unwrap();
            let get = server.mock("GET", path.as_str()).with_body(wire.to_string()).create();
            let read = api.sessions().artifact_revision(sid, aid, None).await;
            get.assert();
            let supported = version.as_f64() == Some(1.0);
            assert_eq!(row.artifact_revision().is_some(), supported);
            if version.is_boolean() {
                assert!(read.is_err());
                continue;
            }
            let read = read.unwrap();
            assert_eq!(read.artifact.interaction.is_some(), supported);
            assert_eq!(read.artifact.extra["futureDisplay"], true);
            assert_eq!(json!(read.artifact.data), wire["artifact"]["data"]);
            let post = server.mock("POST",format!("{path}/resolutions").as_str()).with_body(wire.to_string()).create();
            let req = ArtifactResolutionRequest { rev:1, request_id:"selection".into(), answer:ArtifactAnswer::MultiSelect(vec!["z".into(),"a".into()]) };
            assert_eq!(json!(api.sessions().resolve_artifact(sid, aid, &req).await.unwrap()), wire);
            post.assert();
        }
    });
}

#[test]
fn authenticated_reads_and_resolution_evidence() {
    let f = fixture();
    let wire = &f["revision"];
    let sid = wire["sessionId"].as_str().unwrap();
    let aid = wire["artifactId"].as_str().unwrap();
    let path = format!("/agents/sessions/{sid}/artifacts/{aid}");
    let mut server = mockito::Server::new();
    let api = client(&format!("{}/agents", server.url()));
    let sessions = api.sessions();
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        for (rev, suffix) in [(None, ""), (Some(1), "/revisions/1")] {
            let get = server
                .mock("GET", format!("{path}{suffix}").as_str())
                .match_header("authorization", "Bearer fixture")
                .with_body(wire.to_string())
                .create();
            let read = sessions.artifact_revision(sid, aid, rev).await.unwrap();
            assert_eq!(json!(read.receipt.unwrap().option_ids), f["canonical"]);
            assert_eq!(read.artifact.extra["futureDisplay"], true);
            get.assert();
        }
        let wrong = server
            .mock("GET", format!("{path}/revisions/2").as_str())
            .with_body(wire.to_string())
            .create();
        assert!(sessions.artifact_revision(sid, aid, Some(2)).await.is_err());
        wrong.assert();
        let mut newer = wire.clone();
        newer["rev"] = json!(2);
        let default = server
            .mock("GET", path.as_str())
            .with_body(newer.to_string())
            .create();
        assert!(sessions.artifact_revision(sid, aid, None).await.is_err());
        default.assert();
        let post_path = format!("{path}/resolutions");
        let answers = [
            ArtifactAnswer::MultiSelect(vec!["a".into(), "z".into()]),
            ArtifactAnswer::Choose(" yes ".into()),
            ArtifactAnswer::Answer("\u{feff} 🦀!\n".into()),
            ArtifactAnswer::Dismiss,
        ];
        for (index, answer) in answers.into_iter().enumerate() {
            let body = &f["requests"][index];
            let request = ArtifactResolutionRequest {
                rev: 1,
                request_id: body["requestId"].as_str().unwrap().to_owned(),
                answer,
            };
            let count = if index == 0 { 2 } else { 1 };
            let post = server
                .mock("POST", post_path.as_str())
                .match_header("authorization", "Bearer fixture")
                .match_body(Matcher::Json(body.clone()))
                .with_body(wire.to_string())
                .expect(count)
                .create();
            for _ in 0..count {
                let result = sessions.resolve_artifact(sid, aid, &request).await.unwrap();
                assert_eq!(json!(result), *wire);
            }
            post.assert();
        }
        let mut request = ArtifactResolutionRequest {
            rev: 1,
            request_id: "selection".into(),
            answer: ArtifactAnswer::Dismiss,
        };
        let marker = "answer-marker-29e7b6";
        request.answer = ArtifactAnswer::Answer(marker.into());
        for status in f["refusals"].as_object().unwrap().values() {
            let status = status.as_u64().unwrap() as u16;
            let post = server
                .mock("POST", post_path.as_str())
                .match_body(Matcher::PartialJson(json!({"text":marker})))
                .with_body(json!({"detail":[{"input":marker}]}).to_string())
                .with_status(status.into())
                .create();
            let err = sessions
                .resolve_artifact(sid, aid, &request)
                .await
                .unwrap_err();
            assert_eq!(err.status().unwrap().as_u16(), status);
            assert!(!format!("{err} {err:?}").contains(marker));
            assert!(std::error::Error::source(&err).is_none());
            post.assert();
        }
        let post = server.mock("POST", post_path.as_str()).expect(0).create();
        for answer in [
            ArtifactAnswer::MultiSelect(vec![]),
            ArtifactAnswer::MultiSelect(vec!["a".into(), "a".into()]),
            ArtifactAnswer::Choose(" ".into()),
            ArtifactAnswer::Answer("\u{feff} ".into()),
            ArtifactAnswer::Answer("🦀".repeat(241)),
        ] {
            request.answer = answer;
            assert!(sessions.resolve_artifact(sid, aid, &request).await.is_err());
        }
        post.assert();
    });
}

#[test]
fn foreign_references_do_not_fetch() {
    let f = fixture();
    let wire = &f["revision"];
    let sid = wire["sessionId"].as_str().unwrap();
    let uri = wire["uri"].as_str().unwrap();
    let api = client(f["base"].as_str().unwrap());
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        for bad in [
            uri.replace("example.test", "foreign.test"),
            uri.replace(sid, "other"),
            uri.replace("https:", "http:"),
            uri.replace("example", "user@example"),
            format!("{uri}?key=x"),
            format!("{uri}#link"),
            format!("{uri}\n"),
            uri.replace("revisions/1", "revisions/2"),
        ] {
            assert!(api
                .sessions()
                .read_artifact_reference(sid, &bad)
                .await
                .unwrap()
                .is_none());
        }
    });
}

#[test]
#[expect(
    clippy::result_large_err,
    reason = "tungstenite fixes the handshake callback error type"
)]
fn proxy_notices_never_enter_native_updates_or_block_initialize() {
    let f = fixture();
    let api = client(f["base"].as_str().unwrap());
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        for enabled in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("ws://{}/ws/acp?agent_id=a", listener.local_addr().unwrap());
            let notice = f["notice"].clone();
            let peer = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_hdr_async(stream, move |req: &Request, response| {
                    assert_eq!(req.uri().query().unwrap(), if enabled {"agent_id=a&artifact_notices=1"} else {"agent_id=a"});
                    Ok(response)
                }).await.unwrap();
                let init: Value = serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
                assert_eq!(init["method"], "initialize");
                for frame in [
                    json!({"type":"artifactPublished","sessionId":2}), notice,
                    json!({"type":"artifactPublished","sessionId":"overflow"}),
                    json!({"jsonrpc":"2.0","id":init["id"],"result":{"protocolVersion":1,"agentCapabilities":{}}}),
                ] {
                    ws.send(Message::Text(frame.to_string().into())).await.unwrap();
                }
            });
            let (tx, mut rx) = tokio::sync::mpsc::channel(1);
            let acp = if enabled {
                api.connect_acp_with_artifact_notices(&url, "", "a", tx).await.unwrap()
            } else {
                api.connect_acp(&url, "", "a").await.unwrap()
            };
            let mut updates = acp.take_updates().unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(5), acp.initialize()).await.unwrap().unwrap();
            if enabled {
                assert_eq!(rx.try_recv().unwrap(), f["notice"]["sessionId"]);
            }
            assert!(rx.try_recv().is_err());
            assert!(updates.try_recv().is_err());
            peer.await.unwrap();
        }
    });
}
