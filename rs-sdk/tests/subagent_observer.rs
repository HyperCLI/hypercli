use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::{subagents::*, ClientConfig, HyperCliClient, SubagentTail, SubagentTranscript};
use secrecy::SecretString;
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{Request as Handshake, Response},
        Message,
    },
    WebSocketStream,
};
use url::Url;

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/subagent-observation.json")).unwrap()
}

fn history_fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/subagent-history.json")).unwrap()
}

async fn peer(listener: TcpListener) -> WebSocketStream<TcpStream> {
    authenticated_peer(listener, "signed.in.human").await
}

async fn authenticated_peer(listener: TcpListener, token: &str) -> WebSocketStream<TcpStream> {
    handshake(listener, token, fixture()["ready"].clone()).await
}

async fn handshake(listener: TcpListener, token: &str, ready: Value) -> WebSocketStream<TcpStream> {
    let (stream, _) = listener.accept().await.unwrap();
    let mut socket = accept_hdr_async(stream, |req: &Handshake, resp: Response| {
        assert_eq!(
            req.uri().to_string(),
            "/ws?mode=observe&subagentStream=1&subagentHistory=1"
        );
        assert_eq!(req.headers()["authorization"], format!("Bearer {token}"));
        Ok(resp)
    })
    .await
    .unwrap();
    send(&mut socket, ready).await;
    socket
}

async fn send(socket: &mut WebSocketStream<TcpStream>, frame: Value) {
    socket
        .send(Message::Text(frame.to_string().into()))
        .await
        .unwrap();
}

async fn request(socket: &mut WebSocketStream<TcpStream>, index: usize) -> Value {
    expect_request(socket, fixture()["requests"][index].clone()).await
}

async fn expect_request(socket: &mut WebSocketStream<TcpStream>, mut expected: Value) -> Value {
    let mut frame: Value =
        serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    let id = frame.as_object_mut().unwrap().remove("requestId").unwrap();
    expected.as_object_mut().unwrap().remove("requestId");
    assert_eq!(frame, expected);
    id
}

async fn reply(socket: &mut WebSocketStream<TcpStream>, index: usize) {
    let mut response = fixture()["responses"][index].clone();
    response["requestId"] = request(socket, index).await;
    send(socket, response).await;
}

fn with_client(test: impl AsyncFnOnce(&HyperCliClient, TcpListener)) {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
    let base = Url::parse(&format!("http://{}/agents", listener.local_addr().unwrap())).unwrap();
    let api = HyperCliClient::new(ClientConfig {
        api_base: base,
        api_key: SecretString::from("product-key"),
        trace_file: None,
        timeout: None,
    })
    .unwrap();
    rt.block_on(test(&api, listener));
}

#[test]
fn selected_history_handoff() {
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let mut h = history_fixture();
            h["events"][0]["item"]["seq"] = json!(14);
            h["events"][2]["item"]["seq"] = json!(15);
            let mut socket = handshake(listener, "product-key", h["ready"].clone()).await;
            let mut read = h["read"].clone();
            read["requestId"] = request(&mut socket, 1).await;
            send(&mut socket, read).await;
            reply(&mut socket, 2).await;
            for (key, cursor) in [
                ("tail", None),
                ("empty", Some("items")),
                ("older", Some("more")),
                ("prior", Some("runs")),
            ] {
                let mut expected = fixture()["requests"][1].clone();
                if key != "prior" {
                    expected["type"] = json!("subagentTail");
                }
                if let Some(cursor) = cursor {
                    expected["cursor"] = json!(cursor);
                }
                let mut frame = if key == "empty" {
                    for event in &h["events"].as_array().unwrap()[..2] {
                        send(&mut socket, event.clone()).await;
                    }
                    json!({"type":"subagentTailResult","asOf":"k3","coverage":"complete","hasMore":true,"nextCursor":"more","items":[]})
                } else if key == "tail" {
                    let mut page = h["tail"].clone();
                    page["items"].as_array_mut().unwrap().insert(0, json!({
                        "seq":13,"order":11,"revision":2,"runId":"r2","itemId":"a",
                        "acp":{"type":"session/update","params":{"sessionId":"c7","update":{
                            "sessionUpdate":"tool_call_update","toolCallId":"a","status":"completed"
                        }}}
                    }));
                    page
                } else {
                    h[key].clone()
                };
                frame["requestId"] = expect_request(&mut socket, expected).await;
                send(&mut socket, frame).await;
            }
            reply(&mut socket, 0).await;
            send(&mut socket, h["events"][2].clone()).await;
            reply(&mut socket, 5).await;
        });
        let reader = api.sessions().session_subagents("dm1").await.unwrap();
        let (view, mut watch) = reader.subscribe_transcript("c7").await.unwrap();
        let state = view.snapshot().unwrap();
        assert_eq!(state.position.0, "k5");
        assert_eq!(state.ordered_runs()[0].stop_reason, Some(StopReason::Error));
        assert_eq!(state.items[1].exit_code, Some(0));
        reader.list(None, None).await.unwrap();
        assert_eq!(watch.next_event().await.unwrap().position.0, "k6");
        reader.unsubscribe(&watch.subscription_id).await.unwrap();
        reader.close().await;
        task.await.unwrap();
    });
}

async fn selected_tail(ws: &mut WebSocketStream<TcpStream>, h: &Value) -> Value {
    let rid = expect_request(
        ws,
        json!({"type":"subagentSubscribe","sessionId":"dm1","childId":"c8"}),
    )
    .await;
    send(ws, json!({"type":"subagentSubscribed","requestId":rid,"subscriptionId":"sibling","position":"p"})).await;
    let mut read = h["read"].clone();
    read["requestId"] = request(ws, 1).await;
    send(ws, read).await;
    reply(ws, 2).await;
    let mut tail = h["tail"].clone();
    tail["requestId"] = expect_request(
        ws,
        json!({"type":"subagentTail","sessionId":"dm1","childId":"c7"}),
    )
    .await;
    tail
}

async fn release_sibling(ws: &mut WebSocketStream<TcpStream>) {
    let rid = expect_request(
        ws,
        json!({"type":"subagentUnsubscribe","subscriptionId":"sibling"}),
    )
    .await;
    send(
        ws,
        json!({"type":"subagentUnsubscribed","requestId":rid,"subscriptionId":"sibling"}),
    )
    .await;
}

#[test]
fn selected_history_cancellation_and_page_failures_release_only_own_watch() {
    for mode in ["cancel", "cycle", "gap", "denied", "gap_then_denied"] {
        with_client(async |api, listener| {
            let (reached, cancel) = tokio::sync::oneshot::channel();
            let (released, done) = tokio::sync::oneshot::channel();
            let task = tokio::spawn(async move {
                let h = history_fixture();
                let mut ws = handshake(listener, "product-key", h["ready"].clone()).await;
                let mut tail = selected_tail(&mut ws, &h).await;
                if mode == "cancel" {
                    reached.send(()).unwrap();
                } else if mode.ends_with("denied") {
                    if mode == "gap_then_denied" {
                        send(&mut ws, json!({"type":"subagentError","subscriptionId":"watch","code":"resync_required"})).await;
                    }
                    send(&mut ws, json!({"type":"subagentError","requestId":tail["requestId"],"code":"denied"})).await;
                } else {
                    if mode == "gap" {
                        tail["asOf"] = json!("wrong");
                    }
                    send(&mut ws, tail.clone()).await;
                    if mode == "cycle" {
                        let expected = json!({"type":"subagentTail","sessionId":"dm1","childId":"c7","cursor":"items"});
                        tail["requestId"] = expect_request(&mut ws, expected).await;
                        send(&mut ws, tail).await;
                    }
                }
                if !mode.ends_with("denied") {
                    reply(&mut ws, 5).await;
                }
                released.send(()).unwrap();
                release_sibling(&mut ws).await;
            });
            let reader = api.sessions().session_subagents("dm1").await.unwrap();
            let sibling = reader.subscribe("c8", None, None).await.unwrap();
            if mode == "cancel" {
                tokio::select! {
                    result = cancel => result.unwrap(),
                    _ = reader.subscribe_transcript("c7") => panic!("returned before Tail"),
                }
            } else {
                let code = reader.subscribe_transcript("c7").await.err().unwrap();
                assert_eq!(
                    code,
                    if mode.ends_with("denied") {
                        ErrorCode::Denied
                    } else {
                        ErrorCode::ResyncRequired
                    }
                );
            }
            tokio::time::timeout(std::time::Duration::from_secs(3), done)
                .await
                .unwrap()
                .unwrap();
            reader.unsubscribe(&sibling.subscription_id).await.unwrap();
            reader.close().await;
            task.await.unwrap();
        });
    }
}

#[test]
fn failed_hydration_requires_confirmed_cleanup_before_resync() {
    for (withdrawal, response, expected) in [
        (Some("revoked"), "not_found", ErrorCode::Revoked),
        (Some("denied"), "not_found", ErrorCode::Denied),
        (None, "not_found", ErrorCode::NotFound),
        (None, "invalid_request", ErrorCode::InvalidRequest),
        (None, "resync_required", ErrorCode::InvalidRequest),
        (None, "unavailable", ErrorCode::InvalidRequest),
        (None, "disconnect", ErrorCode::InvalidRequest),
        (None, "denied", ErrorCode::Denied),
        (None, "ok", ErrorCode::ResyncRequired),
    ] {
        with_client(async |api, listener| {
            let task = tokio::spawn(async move {
                let h = history_fixture();
                let mut ws = handshake(listener, "product-key", h["ready"].clone()).await;
                let mut tail = selected_tail(&mut ws, &h).await;
                tail["asOf"] = json!("wrong");
                send(&mut ws, tail).await;
                let rid = request(&mut ws, 5).await;
                if response == "disconnect" {
                    ws.close(None).await.unwrap();
                    return;
                }
                if let Some(code) = withdrawal {
                    send(
                        &mut ws,
                        json!({"type":"subagentError","subscriptionId":"watch","code":code}),
                    )
                    .await;
                }
                let result = if response == "ok" {
                    json!({"type":"subagentUnsubscribed","requestId":rid,"subscriptionId":"watch"})
                } else {
                    json!({"type":"subagentError","requestId":rid,"code":response})
                };
                send(&mut ws, result).await;
                release_sibling(&mut ws).await;
            });
            let reader = api.sessions().session_subagents("dm1").await.unwrap();
            let sibling = reader.subscribe("c8", None, None).await.unwrap();
            let code = reader.subscribe_transcript("c7").await.err().unwrap();
            assert_eq!(code, expected, "{withdrawal:?} / {response}");
            if response != "disconnect" {
                reader.unsubscribe(&sibling.subscription_id).await.unwrap();
            }
            reader.close().await;
            task.await.unwrap();
        });
    }
}

#[test]
fn negotiated_history() {
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let history = history_fixture();
            let mut socket = handshake(listener, "product-key", history["ready"].clone()).await;
            for (key, index) in [
                ("read", 1),
                ("subscribe", 2),
                ("tail", 3),
                ("prior", 1),
                ("older", 4),
            ] {
                let mut expected = fixture()["requests"][index].clone();
                if key == "prior" {
                    expected["cursor"] = json!("runs");
                }
                if key == "older" {
                    expected["cursor"] = json!("items");
                }
                let mut frame = if key == "subscribe" {
                    fixture()["responses"][2].clone()
                } else {
                    history[key].clone()
                };
                frame["requestId"] = expect_request(&mut socket, expected).await;
                send(&mut socket, frame).await;
                if key == "subscribe" {
                    for event in history["events"].as_array().unwrap() {
                        send(&mut socket, event.clone()).await;
                    }
                }
            }
            let _ = socket.next().await;
        });
        let reader = api.sessions().session_subagents("dm1").await.unwrap();
        assert!(reader.history());
        let read = reader.read("c7", None, None).await.unwrap();
        let runs = read.next_cursor.clone();
        let view = SubagentTranscript::new(read);
        let _watch = reader
            .subscribe("c7", None, Some(view.clone()))
            .await
            .unwrap();
        let page = reader.tail("c7", None, None, Some(20)).await.unwrap();
        let items = page.next_cursor.clone();
        view.merge_tail(page).unwrap();
        assert_eq!(view.snapshot().unwrap().items[0].item_id, "a");
        view.merge_read(reader.read("c7", runs, None).await.unwrap())
            .unwrap();
        view.merge_tail(reader.tail("c7", None, items, None).await.unwrap())
            .unwrap();
        let state = view.snapshot().unwrap();
        assert_eq!(state.current_run_id, "r2");
        assert_eq!(state.position.0, "k6");
        assert_eq!(state.runs["r1"].stop_reason, Some(StopReason::Error));
        assert_eq!(state.ordered_runs()[0].run_id, "r1");
        assert_eq!(
            state.runs["r2"]
                .assignment
                .as_ref()
                .unwrap()
                .parent_session_id,
            "dm1"
        );
        let rows = serde_json::to_value(state.items).unwrap();
        assert_eq!(rows[0]["phase"], "progress");
        assert_eq!(rows[1]["exitCode"], 0);
        assert_eq!(rows[1]["result"], "Checks passed");
        assert_eq!(rows[2]["action"]["kind"], "file");
        assert_eq!(rows[3]["phase"], "final");
        reader.close().await;
        task.await.unwrap();
    });
}

#[test]
fn malformed_history_ack_is_not_a_legacy_peer() {
    for ack in history_fixture()["badAcks"].as_array().unwrap() {
        let ready = json!({"type":"ready", "subagentStream":1, "subagentHistory":ack});
        with_client(async move |api, listener| {
            let task = tokio::spawn(async move {
                let mut socket = handshake(listener, "product-key", ready).await;
                assert!(!matches!(socket.next().await, Some(Ok(Message::Text(_)))));
            });
            assert!(matches!(
                api.sessions().session_subagents("dm1").await,
                Err(ErrorCode::Unsupported)
            ));
            task.await.unwrap();
        });
    }
}

#[test]
fn history_requires_ack_and_closed_fields() {
    for negotiated in [false, true] {
        with_client(async move |api, listener| {
            let history = history_fixture();
            let mut frames = vec![];
            if negotiated {
                frames.push(fixture()["responses"][1].clone());
                let mut assignment = history["read"].clone();
                assignment["assignment"]["extra"] = json!(1);
                frames.push(assignment);
                let mut early = history["older"].clone();
                early["items"][0]["result"] = json!("Too early");
                frames.push(early);
                for patch in history["invalidCommandFields"].as_array().unwrap() {
                    let mut row = history["events"][0]["item"].clone();
                    row.as_object_mut()
                        .unwrap()
                        .extend(patch.as_object().unwrap().clone());
                    let mut page = history["tail"].clone();
                    page["items"] = json!([row]);
                    frames.push(page);
                }
            } else {
                frames.push(history["read"].clone());
                frames.push(history["tail"].clone());
            }
            let replies = frames.clone();
            let task = tokio::spawn(async move {
                let ready = if negotiated {
                    history["ready"].clone()
                } else {
                    fixture()["ready"].clone()
                };
                let mut socket = handshake(listener, "product-key", ready).await;
                for mut frame in replies {
                    let index = if frame["type"] == "subagentReadResult" {
                        1
                    } else {
                        3
                    };
                    frame["requestId"] = request(&mut socket, index).await;
                    send(&mut socket, frame).await;
                }
                let _ = socket.next().await;
            });
            let reader = api.sessions().session_subagents("dm1").await.unwrap();
            assert_eq!(reader.history(), negotiated);
            for frame in frames {
                let err = if frame["type"] == "subagentReadResult" {
                    reader.read("c7", None, None).await.unwrap_err()
                } else {
                    reader.tail("c7", None, None, Some(20)).await.unwrap_err()
                };
                assert_eq!(err, ErrorCode::InvalidRequest);
            }
            reader.close().await;
            task.await.unwrap();
        });
    }
}

#[test]
fn history_conflicts_invalidate_transcript() {
    let tail = |value: Value| {
        let Frame::SubagentTailResult {
            as_of,
            items,
            coverage,
            next_cursor,
            has_more,
            ..
        } = serde_json::from_value(value).unwrap()
        else {
            panic!("expected Tail")
        };
        SubagentTail {
            as_of,
            items,
            coverage,
            next_cursor,
            has_more,
        }
    };
    for mismatch in [
        "cut",
        "coverage",
        "slot",
        "revision",
        "current",
        "run",
        "regression",
    ] {
        let mut history = history_fixture();
        let Frame::SubagentReadResult(read) =
            serde_json::from_value(history["read"].clone()).unwrap()
        else {
            panic!("expected Read")
        };
        let view = SubagentTranscript::new(read.clone());
        view.merge_tail(tail(history["tail"].clone())).unwrap();
        let event = |v: Value| {
            let Frame::SubagentEvent(e) = serde_json::from_value(v).unwrap() else {
                panic!("expected event")
            };
            e
        };
        let failure = match mismatch {
            "regression" => {
                view.merge_tail(tail(history["older"].clone())).unwrap();
                let mut next = history["events"][0].clone();
                next["item"].as_object_mut().unwrap().remove("action");
                view.apply(event(next.clone())).unwrap();
                let completed = &view.snapshot().unwrap().items[1];
                assert!(completed.action.is_some());
                assert_eq!(completed.exit_code, Some(0));
                next["item"] = history["older"]["items"][0].clone();
                next["item"]["seq"] = json!(14);
                next["item"]["revision"] = json!(6);
                next["previousPosition"] = json!("k4");
                next["position"] = json!("k5");
                view.apply(event(next))
            }
            "run" => {
                let mut altered = read;
                altered.current.order = Some(20);
                view.merge_read(altered)
            }
            "slot" => {
                history["events"][0]["item"]["order"] = json!(12);
                view.apply(event(history["events"][0].clone()))
            }
            "current" => {
                view.apply(event(history["events"][0].clone())).unwrap();
                history["events"][1]["currentRunId"] = json!("r1");
                view.apply(event(history["events"][1].clone()))
            }
            _ => {
                view.apply(event(history["events"][0].clone())).unwrap();
                match mismatch {
                    "revision" => history["older"]["items"][0]["order"] = json!(9),
                    "coverage" => history["older"]["coverage"] = json!("partial"),
                    _ => history["older"]["asOf"] = json!("other"),
                }
                view.merge_tail(tail(history["older"].clone()))
            }
        };
        assert_eq!(failure, Err(ErrorCode::ResyncRequired));
        assert!(matches!(view.snapshot(), Err(ErrorCode::ResyncRequired)));
    }
}

#[test]
fn observer_requires_current_stream_before_sending_commands() {
    for ready in fixture()["unsupportedReady"].as_array().unwrap() {
        let ready = ready.clone();
        with_client(async move |api, listener| {
            let task = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                send(&mut socket, ready).await;
                assert!(!matches!(socket.next().await, Some(Ok(Message::Text(_)))));
            });
            assert!(matches!(
                api.sessions().session_subagents("dm1").await,
                Err(ErrorCode::Unsupported)
            ));
            task.await.unwrap();
        });
    }
}

#[test]
fn observer_uses_configured_or_explicit_api_key() {
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let mut socket = authenticated_peer(listener, "product-key").await;
            reply(&mut socket, 0).await;
        });
        let reader = api.sessions().session_subagents("dm1").await.unwrap();
        assert!(!reader.list(None, None).await.unwrap().items.is_empty());
        reader.close().await;
        task.await.unwrap();
    });
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let mut socket = authenticated_peer(listener, "explicit-key").await;
            reply(&mut socket, 0).await;
        });
        let reader = api
            .sessions()
            .open_session_subagents("dm1", &SecretString::from("explicit-key"))
            .await
            .unwrap();
        assert!(!reader.list(None, None).await.unwrap().items.is_empty());
        reader.close().await;
        task.await.unwrap();
    });
}

#[test]
fn product_reader_replays_selected_history_and_withdraws_queued_events() {
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let mut socket = peer(listener).await;
            for index in 0..=2 {
                reply(&mut socket, index).await;
            }
            for event in fixture()["events"].as_array().unwrap() {
                send(&mut socket, event.clone()).await;
            }
            for index in 3..=6 {
                reply(&mut socket, index).await;
            }
            let _ = socket.next().await;
        });
        let reader = api
            .sessions()
            .open_session_subagents("dm1", &SecretString::from("signed.in.human"))
            .await
            .unwrap();
        assert_eq!(
            reader.list(None, None).await.unwrap().items[0].child_id,
            "c7"
        );
        let view = SubagentTranscript::new(reader.read("c7", None, None).await.unwrap());
        let mut watch = reader
            .subscribe("c7", None, Some(view.clone()))
            .await
            .unwrap();
        view.merge_tail(reader.tail("c7", None, None, Some(20)).await.unwrap())
            .unwrap();
        view.merge_tail(
            reader
                .tail("c7", None, Some(Cursor("older".into())), None)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(view.snapshot().unwrap().position, Position("k9".into()));
        assert_eq!(
            watch.next_event().await.unwrap().position,
            Position("k4".into())
        );
        reader.unsubscribe(&watch.subscription_id).await.unwrap();
        assert!(watch.next_event().await.is_err());
        assert_eq!(
            reader
                .tail("c7", Some("r0"), None, None)
                .await
                .unwrap()
                .coverage,
            Coverage::Unavailable
        );
        reader.close().await;
        task.await.unwrap();
    });
}

#[test]
fn revoked_watch_fences_queued_changes_and_late_tail() {
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let mut socket = peer(listener).await;
            reply(&mut socket, 1).await;
            reply(&mut socket, 2).await;
            let rid = request(&mut socket, 3).await;
            send(&mut socket, fixture()["events"][0].clone()).await;
            send(&mut socket, fixture()["errors"][2].clone()).await;
            let mut tail = fixture()["responses"][3].clone();
            tail["requestId"] = rid;
            send(&mut socket, tail).await;
            reply(&mut socket, 0).await;
            let _ = socket.next().await;
        });
        let reader = api
            .sessions()
            .open_session_subagents("dm1", &SecretString::from("signed.in.human"))
            .await
            .unwrap();
        let view = SubagentTranscript::new(reader.read("c7", None, None).await.unwrap());
        let mut watch = reader
            .subscribe("c7", None, Some(view.clone()))
            .await
            .unwrap();
        assert_eq!(
            reader.tail("c7", None, None, Some(20)).await.unwrap_err(),
            ErrorCode::Revoked
        );
        assert_eq!(watch.next_event().await.unwrap_err(), ErrorCode::Revoked);
        assert_eq!(view.snapshot().unwrap_err(), ErrorCode::Revoked);
        assert!(!reader.list(None, None).await.unwrap().items.is_empty());
        reader.close().await;
        task.await.unwrap();
    });
}

#[test]
fn empty_credential_and_non_observer_replies_are_rejected() {
    with_client(async |api, listener| {
        assert!(matches!(
            api.sessions()
                .open_session_subagents("dm1", &SecretString::from(""))
                .await,
            Err(ErrorCode::Denied)
        ));
        let task = tokio::spawn(async move {
            let mut socket = peer(listener).await;
            let rid = request(&mut socket, 0).await;
            send(
                &mut socket,
                json!({"type":"sessionSubscriptionError","requestId":rid}),
            )
            .await;
            let _ = socket.next().await;
        });
        let reader = api
            .sessions()
            .open_session_subagents("dm1", &SecretString::from("signed.in.human"))
            .await
            .unwrap();
        assert_eq!(
            reader.list(None, None).await.unwrap_err(),
            ErrorCode::InvalidRequest
        );
        reader.close().await;
        task.await.unwrap();
    });
}

#[test]
fn failed_acknowledgements_and_discontinuity_never_advance_the_cache() {
    for case in ["gap", "mismatch", "early", "closed"] {
        with_client(async |api, listener| {
            let task = tokio::spawn(async move {
                let mut socket = peer(listener).await;
                reply(&mut socket, 1).await;
                let id = request(&mut socket, 2).await;
                if case == "closed" {
                    return;
                }
                let mut ack = fixture()["responses"][2].clone();
                ack["requestId"] = id;
                if case == "mismatch" {
                    ack["position"] = json!("k7");
                }
                if case != "early" {
                    send(&mut socket, ack).await;
                }
                if case != "mismatch" {
                    send(&mut socket, fixture()["events"][1].clone()).await;
                }
                if case != "early" {
                    reply(&mut socket, 5).await;
                }
                let _ = socket.next().await;
            });
            let reader = api
                .sessions()
                .open_session_subagents("dm1", &SecretString::from("signed.in.human"))
                .await
                .unwrap();
            let view = SubagentTranscript::new(reader.read("c7", None, None).await.unwrap());
            let watch = reader.subscribe("c7", None, Some(view.clone())).await;
            let error = match watch {
                Err(code) => code,
                Ok(mut watch) => watch.next_event().await.unwrap_err(),
            };
            if case == "closed" {
                assert_eq!(error, ErrorCode::Unavailable);
            } else {
                assert_eq!(error, ErrorCode::ResyncRequired);
                assert_eq!(view.snapshot().unwrap_err(), ErrorCode::ResyncRequired);
            }
            reader.close().await;
            task.await.unwrap();
        });
    }
}

fn late_denial(cancel: bool, unsubscribe: bool) {
    with_client(async |api, listener| {
        let (seen, arrived) = tokio::sync::oneshot::channel();
        let (release, wait) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let mut socket = peer(listener).await;
            reply(&mut socket, 1).await;
            reply(&mut socket, 2).await;
            let id = request(&mut socket, 1).await;
            seen.send(()).unwrap();
            if unsubscribe {
                reply(&mut socket, 5).await;
            }
            wait.await.unwrap();
            send(
                &mut socket,
                json!({"type":"subagentError","requestId":id,"code":"denied"}),
            )
            .await;
            reply(&mut socket, 0).await;
            let _ = socket.next().await;
        });
        let reader = api
            .sessions()
            .open_session_subagents("dm1", &SecretString::from("signed.in.human"))
            .await
            .unwrap();
        let view = SubagentTranscript::new(reader.read("c7", None, None).await.unwrap());
        let watch = reader
            .subscribe("c7", None, Some(view.clone()))
            .await
            .unwrap();
        {
            let mut read = Box::pin(reader.read("c7", None, None));
            tokio::select! {
                _ = &mut read => panic!("read completed before denial"),
                seen = arrived => seen.unwrap(),
            }
            let pending = if cancel {
                drop(read);
                None
            } else {
                Some(read)
            };
            if unsubscribe {
                reader.unsubscribe(&watch.subscription_id).await.unwrap();
            }
            assert_eq!(view.snapshot().unwrap().position, Position("k3".into()));
            release.send(()).unwrap();
            if let Some(read) = pending {
                assert_eq!(read.await.unwrap_err(), ErrorCode::Denied);
            }
        }
        assert!(!reader.list(None, None).await.unwrap().items.is_empty());
        assert_eq!(view.snapshot().err(), Some(ErrorCode::Denied));
        reader.close().await;
        task.await.unwrap();
    });
}

#[test]
fn late_read_denial_after_cancel() {
    late_denial(true, false);
}
#[test]
fn late_read_denial_after_unsubscribe() {
    late_denial(false, true);
}
#[test]
fn late_read_denial_after_both() {
    late_denial(true, true);
}

fn invalid_live(event: Value, expected: ErrorCode) {
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let mut socket = peer(listener).await;
            reply(&mut socket, 2).await;
            send(&mut socket, event).await;
            let _ = socket.next().await;
        });
        let reader = api
            .sessions()
            .open_session_subagents("dm1", &SecretString::from("signed.in.human"))
            .await
            .unwrap();
        let mut watch = reader
            .subscribe("c7", Some(Position("k3".into())), None)
            .await
            .unwrap();
        let received = tokio::time::timeout(std::time::Duration::from_secs(3), watch.next_event())
            .await
            .unwrap();
        assert_eq!(received.unwrap_err(), expected);
        reader.close().await;
        task.await.unwrap();
    });
}

#[test]
fn malformed_live_position() {
    let mut event = fixture()["events"][0].clone();
    event["position"] = json!("");
    invalid_live(event, ErrorCode::ResyncRequired);
}

#[test]
fn malformed_live_timestamp() {
    let mut event = fixture()["events"][0].clone();
    event["status"]["startedAt"] = json!("not a timestamp");
    invalid_live(event, ErrorCode::ResyncRequired);
}

#[test]
fn malformed_events_require_unambiguous_watch_identity() {
    invalid_live(fixture()["invalid"][1].clone(), ErrorCode::ResyncRequired);
    let mut event = fixture()["invalid"][1].clone();
    event["subscriptionId"] = json!("unrecognized");
    invalid_live(event, ErrorCode::InvalidRequest);
    let mut event = fixture()["invalid"][1].clone();
    event["requestId"] = Value::Null;
    invalid_live(event, ErrorCode::InvalidRequest);
}

#[test]
fn undecodable_event_releases_only_its_watch() {
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let mut socket = peer(listener).await;
            reply(&mut socket, 1).await;
            reply(&mut socket, 2).await;
            let mut subscribe = fixture()["requests"][2].clone();
            subscribe["childId"] = json!("c8");
            let mut ack = fixture()["responses"][2].clone();
            ack["requestId"] = expect_request(&mut socket, subscribe).await;
            ack["subscriptionId"] = json!("sibling");
            send(&mut socket, ack).await;

            let mut list = fixture()["responses"][0].clone();
            list["requestId"] = request(&mut socket, 0).await;
            let mut event = fixture()["events"][0].clone();
            send(&mut socket, event.clone()).await;
            let mut bad = event.clone();
            bad["previousPosition"] = json!("k4");
            bad["position"] = json!("k5");
            bad["status"]["state"] = json!("bogus");
            send(&mut socket, bad.clone()).await;
            reply(&mut socket, 5).await;
            send(&mut socket, bad).await; // Already retired. No second unsubscribe.
            event["subscriptionId"] = json!("sibling");
            send(&mut socket, event).await;
            send(&mut socket, list).await;
            reply(&mut socket, 0).await;
            let _ = socket.next().await;
        });
        let reader = api
            .sessions()
            .open_session_subagents("dm1", &SecretString::from("signed.in.human"))
            .await
            .unwrap();
        let view = SubagentTranscript::new(reader.read("c7", None, None).await.unwrap());
        let mut watch = reader
            .subscribe("c7", None, Some(view.clone()))
            .await
            .unwrap();
        let mut sibling = reader
            .subscribe("c8", Some(Position("k3".into())), None)
            .await
            .unwrap();
        let pending = reader.list(None, None).await;
        assert_eq!(
            watch.next_event().await.unwrap_err(),
            ErrorCode::ResyncRequired
        );
        assert_eq!(view.snapshot().unwrap_err(), ErrorCode::ResyncRequired);
        assert!(!pending.unwrap().items.is_empty());
        assert_eq!(
            sibling.next_event().await.unwrap().position,
            Position("k4".into())
        );
        assert!(!reader.list(None, None).await.unwrap().items.is_empty());
        reader.close().await;
        task.await.unwrap();
    });
}

#[test]
fn malformed_pages_and_wrong_child_are_not_exposed() {
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let mut socket = peer(listener).await;
            for (key, value) in [
                ("hasMore", json!(true)),
                ("arrivalChildId", json!("foreign")),
                ("coverage", Value::Null),
            ] {
                let mut frame = fixture()["responses"][0].clone();
                frame["requestId"] = request(&mut socket, 0).await;
                frame[key] = value;
                send(&mut socket, frame).await;
            }
            let mut frame = fixture()["responses"][3].clone();
            frame["requestId"] = request(&mut socket, 3).await;
            frame["items"][0]["acp"]["params"]["sessionId"] = json!("sibling");
            send(&mut socket, frame).await;
            let _ = socket.next().await;
        });
        let reader = api
            .sessions()
            .open_session_subagents("dm1", &SecretString::from("signed.in.human"))
            .await
            .unwrap();
        for _ in 0..3 {
            assert_eq!(
                reader.list(None, None).await.unwrap_err(),
                ErrorCode::InvalidRequest
            );
        }
        assert_eq!(
            reader.tail("c7", None, None, Some(20)).await.unwrap_err(),
            ErrorCode::ResyncRequired
        );
        reader.close().await;
        task.await.unwrap();
    });
}

#[test]
fn roster_is_negotiated_and_separate_from_child_detail() {
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let mut socket = authenticated_peer(listener, "product-key").await;
            let rid = expect_request(
                &mut socket,
                json!({"type":"subagentRoster", "sessionId":"dm1"}),
            )
            .await;
            let mut ack = fixture()["responses"][2].clone();
            ack["requestId"] = rid;
            send(&mut socket, ack).await;
            send(&mut socket, fixture()["roster"].clone()).await;
            socket.next().await;
        });
        let reader = api.sessions().session_subagents("dm1").await.unwrap();
        let mut watch = reader.subscribe_roster().await.unwrap();
        let Change::Roster { roster, .. } = watch.next_event().await.unwrap().change else {
            panic!()
        };
        assert_eq!(roster[0].state, State::Running);
        assert_eq!(roster[1].stop_reason, Some(StopReason::EndTurn));
        reader.close().await;
        task.await.unwrap();
    });
}

#[test]
fn denial_fences_queued_roster_and_descendant() {
    with_client(async |api, listener| {
        let task = tokio::spawn(async move {
            let mut socket = authenticated_peer(listener, "product-key").await;
            for (index, sid) in ["watch", "c8", "c9"].iter().enumerate() {
                let mut expected = json!({"type":"subagentRoster", "sessionId":"dm1"});
                if index > 0 {
                    expected["type"] = json!("subagentSubscribe");
                    expected["childId"] = json!(sid);
                }
                let rid = expect_request(&mut socket, expected).await;
                let mut ack = fixture()["responses"][2].clone();
                ack["requestId"] = rid;
                ack["subscriptionId"] = json!(sid);
                send(&mut socket, ack).await;
                let mut event = if index == 0 {
                    fixture()["roster"].clone()
                } else {
                    fixture()["events"][0].clone()
                };
                if index == 0 {
                    event["roster"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!({"childId":"c9","state":"idle"}));
                }
                event["subscriptionId"] = json!(sid);
                send(&mut socket, event).await;
            }
            let rid = request(&mut socket, 1).await;
            send(
                &mut socket,
                json!({"type":"subagentError","requestId":rid,"code":"denied"}),
            )
            .await;
            socket.next().await;
        });
        let reader = api.sessions().session_subagents("dm1").await.unwrap();
        let mut roster = reader.subscribe_roster().await.unwrap();
        let mut branch = reader.subscribe("c8", None, None).await.unwrap();
        let mut sibling = reader.subscribe("c9", None, None).await.unwrap();
        assert_eq!(
            reader.read("c7", None, None).await.unwrap_err(),
            ErrorCode::Denied
        );
        assert_eq!(roster.next_event().await.unwrap_err(), ErrorCode::Denied);
        assert_eq!(branch.next_event().await.unwrap_err(), ErrorCode::Denied);
        assert_eq!(sibling.next_event().await.unwrap().position.0, "k4");
        reader.close().await;
        task.await.unwrap();
    });
}
