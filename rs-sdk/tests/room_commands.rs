use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::{ClientConfig, HyperCliClient};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{Request, Response},
        Message,
    },
    WebSocketStream,
};

fn client(listener: &TcpListener) -> HyperCliClient {
    let base =
        url::Url::parse(&format!("http://{}/agents", listener.local_addr().unwrap())).unwrap();
    HyperCliClient::new_with_product_api_base(
        ClientConfig {
            api_base: base.clone(),
            api_key: "fixture".into(),
            trace_file: None,
            timeout: Some(std::time::Duration::from_secs(2)),
        },
        base,
    )
    .unwrap()
}
async fn peer(listener: &TcpListener, ready: Value) -> WebSocketStream<TcpStream> {
    let (stream, _) = listener.accept().await.unwrap();
    #[allow(clippy::result_large_err)]
    let check = |req: &Request, res: Response| {
        assert_eq!(req.uri().to_string(), "/ws?mode=observe&roomCommands=1");
        assert_eq!(req.headers()["authorization"], "Bearer fixture");
        Ok(res)
    };
    let mut socket = accept_hdr_async(stream, check).await.unwrap();
    socket.send(Message::text(ready.to_string())).await.unwrap();
    socket
}
async fn next(socket: &mut WebSocketStream<TcpStream>) -> Value {
    let cmd: Value =
        serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(cmd["type"], "roomCommand");
    assert!(!cmd["requestId"].as_str().unwrap().is_empty());
    cmd
}
#[tokio::test]
async fn reuses_negotiated_socket_for_room_commands() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = client(&listener);
    let server = async {
        let mut socket = peer(&listener, json!({"type":"ready","roomCommands":1})).await;
        let mut prior = Value::Null;
        for cursor in ["one", "two"] {
            let cmd = next(&mut socket).await;
            assert_eq!(cmd["op"], "listRooms");
            assert_eq!(cmd["query"], json!({"cursor":cursor}));
            assert_ne!(cmd["requestId"], prior);
            prior = cmd["requestId"].clone();
            reply(&mut socket, &cmd, json!({"items":[],"next_cursor":null})).await;
        }
    };
    tokio::join!(server, async {
        for cursor in ["one", "two"] {
            api.rooms().list_rooms(Some(cursor)).await.unwrap();
        }
    });
}

async fn send(socket: &mut WebSocketStream<TcpStream>, frame: Value) {
    socket.send(Message::text(frame.to_string())).await.unwrap();
}
async fn reply(socket: &mut WebSocketStream<TcpStream>, cmd: &Value, data: Value) {
    send(socket,json!({"type":"roomResult","requestId":cmd["requestId"],"op":cmd["op"],"status":200,"data":data})).await;
}

#[tokio::test]
async fn no_downgrade_on_incompatible_ready_or_lost_write() {
    for version in [json!(false), json!(1)] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api = client(&listener);
        let server = async {
            let mut socket = peer(&listener, json!({"type":"ready","roomCommands":version})).await;
            if version == 1 {
                let cmd = next(&mut socket).await;
                assert_eq!(cmd["op"], "createRoomMessage");
                uuid::Uuid::parse_str(cmd["body"]["message_id"].as_str().unwrap()).unwrap();
                assert_eq!(cmd["body"]["body"], "hello");
                socket.close(None).await.unwrap();
            } else {
                assert!(!matches!(socket.next().await, Some(Ok(Message::Text(_)))))
            }
        };
        let rooms = api.rooms();
        let options = Default::default();
        let (_, result) = tokio::join!(server, rooms.create_room_message("s", "hello", &options));
        let error = result.unwrap_err().to_string();
        assert!(
            error.contains(if version == 1 {
                "outcome unknown"
            } else {
                "unavailable"
            }),
            "{error}"
        );
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(20), listener.accept())
                .await
                .is_err()
        );
    }
}
#[tokio::test]
async fn cancelled_exchange_cannot_satisfy_another_call() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = client(&listener);
    let rooms = api.rooms();
    let mut abandoned = Box::pin(rooms.list_rooms(None));
    let (mut socket, old) = tokio::select! {
        _ = &mut abandoned => panic!("premature response"),
        pair = async {
            let mut socket = peer(&listener, json!({"type":"ready","roomCommands":1})).await;
            let old = next(&mut socket).await;
            (socket, old)
        } => pair
    };
    drop(abandoned);
    let server = async {
        let cmd = next(&mut socket).await;
        assert_ne!(old["requestId"], cmd["requestId"]);
        reply(&mut socket, &old, json!({"items":[],"next_cursor":"stale"})).await;
        reply(&mut socket, &cmd, json!({"items":[],"next_cursor":"fresh"})).await;
        let mut wrong = next(&mut socket).await;
        wrong["op"] = json!("getRoom");
        reply(&mut socket, &wrong, json!({"items":[]})).await;
    };
    tokio::join!(server, async {
        assert_eq!(
            rooms.list_rooms(None).await.unwrap().next_cursor.as_deref(),
            Some("fresh")
        );
        assert!(rooms.list_rooms(None).await.is_err());
    });
}

fn turn(message: Option<u64>) -> Value {
    let f: Value = serde_json::from_str(include_str!("fixtures/session-operations.json")).unwrap();
    let mut completed = f["events"][4].clone();
    completed["seq"] = json!(31);
    completed["attempt_id"] = f["events"][2]["attempt_id"].clone();
    completed["agent_id"] = f["agent"].clone();
    json!({
        "type":"roomRecentActivity","sessionId":"s","requestId":"1","streamSeq":1,
        "events":[f["events"][2],completed],
        "event":{"kind":"turn","seq":31,"agentId":f["agent"],"messageSeq":message,
                 "createdAt":completed["created_at"]}
    })
}

fn speech(seq: u64) -> Value {
    let agent = "00000000-0000-4000-8000-000000000002";
    let id = "00000000000040008000000000000008";
    json!({"session_id":"s","seq":seq,"role":"assistant","message_id":id,
        "participant_kind":"agent","participant_id":agent,
        "acp":{"type":"room_message","role":"assistant","messageId":id,"authorId":agent,
            "senderKind":"agent","body":"spoken","attemptId":"try","epochId":"epoch"}})
}

type Socket = WebSocketStream<TcpStream>;

async fn synchronized(
    id: &str,
    serve: impl AsyncFnOnce(&mut Socket, &mut Socket),
) -> (
    Result<(), hypercli_sdk::HyperCliError>,
    Vec<hypercli_sdk::SessionObserverEvent>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = client(&listener);
    let mut events = Vec::new();
    let rooms = api.rooms();
    let observe = rooms.subscribe_session(id, Default::default(), |event| events.push(event));
    let server = async {
        let mut stream = tokio_tungstenite::accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        send(&mut stream, json!({"type":"ready"})).await;
        let mut ack: Value =
            serde_json::from_str(stream.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        ack["type"] = json!("sessionSubscribed");
        send(&mut stream, ack).await;
        let mut commands = peer(&listener, json!({"type":"ready","roomCommands":1})).await;
        serve(&mut stream, &mut commands).await;
        stream.close(None).await.unwrap();
        let _ = stream.next().await;
    };
    let result = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        tokio::pin!(observe);
        tokio::select! {
            result = &mut observe => result,
            () = server => observe.await,
        }
    })
    .await
    .unwrap();
    (result, events)
}

async fn snapshot(socket: &mut Socket, items: Value) {
    let read = next(socket).await;
    assert_eq!(read["op"], "getMessages");
    reply(socket, &read, json!({"items":items,"has_more":false})).await;
    let events = next(socket).await;
    assert_eq!(events["op"], "getRoomEvents");
    reply(socket, &events, json!([])).await;
}

#[tokio::test]
async fn sync_correlates_canonical_live_and_revoked_frames() {
    use hypercli_sdk::SessionObserverEvent::*;
    let id = "AAAAAAAAAAAA40008000000000000001";
    let canonical = uuid::Uuid::parse_str(id).unwrap().to_string();
    let (result, events) = synchronized(id, async |stream, commands| {
        let _pending = next(commands).await;
        send(stream, json!({"type":"roomSyncGap","sessionId":canonical,"requestId":"old","reason":"revoked"})).await;
        send(stream, json!({"type":"sessionMessage","sessionId":canonical,"requestId":"1","streamSeq":1,
            "previousMessageSeq":null,"message":{"session_id":canonical,"seq":7,"role":"user","acp":{}}})).await;
        send(stream, json!({"type":"roomSyncGap","sessionId":canonical,"requestId":"1","reason":"revoked"})).await;
    }).await;
    result.unwrap();
    assert!(
        matches!(events.as_slice(), [Message(_), RoomRevoked]),
        "{events:?}"
    );
}

#[tokio::test]
async fn sync_ignores_foreign_subscription_errors() {
    let (result, events) = synchronized("s", async |stream, commands| {
        let _pending = next(commands).await;
        for (request, session) in [("old", "s"), ("1", "foreign")] {
            send(
                stream,
                json!({"type":"sessionSubscriptionError","sessionId":session,"requestId":request}),
            )
            .await;
        }
        send(
            stream,
            json!({"type":"roomSyncGap","sessionId":"s","requestId":"1","reason":"revoked"}),
        )
        .await;
    })
    .await;
    result.unwrap();
    assert_eq!(events, [hypercli_sdk::SessionObserverEvent::RoomRevoked]);
}

#[tokio::test]
async fn sync_rejects_unresolved_speech_and_predecessors() {
    for frame in [
        turn(Some(9)),
        json!({"type":"sessionMessage","sessionId":"s","requestId":"1","streamSeq":1,
        "previousMessageSeq":9,"message":{"session_id":"s","seq":12,"role":"assistant","acp":{}}}),
    ] {
        let (result, _) = synchronized("s", async |stream, commands| {
            snapshot(commands, json!([])).await;
            send(stream, frame).await;
            snapshot(commands, json!([])).await;
            let _ = tokio::time::timeout(std::time::Duration::from_secs(1), commands.next()).await;
        })
        .await;
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("Incomplete Room history"));
    }
}

#[tokio::test]
async fn sync_sequence_alone_cannot_cover_agent_speech() {
    for (field, invalid) in [
        ("/role", "user"),
        ("/acp/type", "artifact"),
        ("/acp/role", "user"),
        ("/participant_kind", "user"),
        ("/acp/senderKind", "user"),
        ("/participant_id", "other"),
        ("/acp/authorId", "other"),
        ("/acp/epochId", "other"),
        ("/acp/attemptId", "other"),
        ("/acp/body", ""),
        ("/message_id", "other"),
    ] {
        let mut row = speech(9);
        *row.pointer_mut(field).unwrap() = json!(invalid);
        if field == "/participant_id" {
            row["acp"]["authorId"] = json!(invalid);
        }
        let (result, _) = synchronized("s", async |stream, commands| {
            snapshot(commands, json!([])).await;
            send(stream, turn(Some(9))).await;
            snapshot(commands, json!([row])).await;
            let _ =
                tokio::time::timeout(std::time::Duration::from_millis(300), commands.next()).await;
        })
        .await;
        assert!(
            result.is_err_and(|e| e.to_string().contains("Incomplete Room history")),
            "{field}"
        );
    }
}

#[tokio::test]
async fn sync_checks_cached_speech_before_accepting_a_turn() {
    for valid in [false, true] {
        let row = if valid {
            speech(9)
        } else {
            json!({"session_id":"s","seq":9,"role":"assistant","acp":{}})
        };
        let (result, events) = synchronized("s", async |stream, commands| {
            let _pending = next(commands).await;
            send(
                stream,
                json!({"type":"sessionMessage","sessionId":"s","requestId":"1","streamSeq":1,
            "previousMessageSeq":null,"message":row}),
            )
            .await;
            let mut frame = turn(Some(9));
            frame["streamSeq"] = json!(2);
            send(stream, frame).await;
            send(
                stream,
                json!({"type":"roomSyncGap","sessionId":"s","requestId":"1","reason":"revoked"}),
            )
            .await;
        })
        .await;
        result.unwrap();
        use hypercli_sdk::SessionObserverEvent::*;
        if valid {
            assert!(matches!(
                events.as_slice(),
                [Message(_), RoomEvents(_), RoomRevoked]
            ));
        } else {
            assert!(matches!(events.as_slice(), [Message(_), RoomRevoked]));
        }
    }
}

#[tokio::test]
async fn sync_bounds_distinct_cursors_without_progress() {
    for mode in ["empty", "overlap", "cycle", "endless"] {
        let (result, events) = synchronized("s", async |_, commands| {
            for position in 1..=257 {
                let cmd = next(commands).await;
                assert_eq!(cmd["op"], "getMessages");
                let seq = if mode == "overlap" { 1 } else { 300 - position };
                let cursor = if mode == "cycle" { 1 } else { position };
                let items = if mode == "empty" {
                    json!([])
                } else {
                    json!([{"session_id":"s","seq":seq,"role":"assistant","acp":{}}])
                };
                reply(
                    commands,
                    &cmd,
                    json!({"items":items,"next_cursor":cursor.to_string(),"has_more":true}),
                )
                .await;
            }
        })
        .await;
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Incomplete Room history"),
            "{mode}"
        );
        assert!(events.is_empty());
    }
}

#[tokio::test]
async fn sync_discards_pending_history_on_command_denial() {
    for status in [401, 403, 404] {
        let (result,events) = synchronized("s", async |_,commands| {
            let cmd = next(commands).await;
            reply(commands,&cmd,json!({"items":[{"session_id":"s","seq":1,"role":"user","acp":{}}],"has_more":false})).await;
            let events = next(commands).await;
            assert_eq!(events["op"],"getRoomEvents");
            send(commands,json!({"type":"roomResult","requestId":events["requestId"],"op":"getRoomEvents","status":status,"data":{"detail":"denied"}})).await;
            let _ = commands.next().await;
        }).await;
        assert_eq!(result.unwrap_err().status().unwrap().as_u16(), status);
        assert_eq!(events, [hypercli_sdk::SessionObserverEvent::RoomRevoked]);
    }
}

#[tokio::test]
async fn sync_rejects_mixed_turns_before_recording_evidence() {
    for (field, invalid) in [
        ("/events/1/attempt_id", json!("different")),
        ("/events/1/agent_id", json!("different")),
        ("/events/1/epoch_id", json!("different")),
        ("/events/0/attempt_id", Value::Null),
        ("/event/agentId", json!("different")),
        ("/event/messageSeq", json!(31)),
        ("/event/messageSeq", json!(3)),
        ("/event/createdAt", json!("2026-12-01T10:00:00.000001Z")),
    ] {
        let mut bad = turn(None);
        *bad.pointer_mut(field).unwrap() = invalid;
        let (result, events) = synchronized("s", async |stream, commands| {
            let _pending = next(commands).await;
            send(stream, bad).await;
            send(
                stream,
                json!({"type":"roomRosterChanged","sessionId":"s","requestId":"1"}),
            )
            .await;
            let mut good = turn(None);
            good["streamSeq"] = json!(2);
            good["event"]["createdAt"] = json!("2026-12-01T11:00:00+01:00");
            send(stream, good).await;
            send(
                stream,
                json!({"type":"roomSyncGap","sessionId":"s","requestId":"1","reason":"revoked"}),
            )
            .await;
        })
        .await;
        result.unwrap();
        use hypercli_sdk::SessionObserverEvent::*;
        assert!(
            matches!(
                events.as_slice(),
                [RoomRosterChanged, RoomEvents(_), RoomRevoked]
            ),
            "{field}: {events:?}"
        );
    }
}

#[tokio::test]
async fn sync_stops_at_confirmed_overlap_only_after_covering_links() {
    let row = |seq| json!({"session_id":"s","seq":seq,"role":"assistant","acp":{}});
    let (result, events) = synchronized("s", async |stream, commands| {
        snapshot(commands, json!([row(100000)])).await;
        // A live row is not a history checkpoint. Even a confirmed checkpoint
        // cannot finish this recovery while the predecessor is outstanding.
        send(
            stream,
            json!({"type":"sessionMessage","sessionId":"s","requestId":"1",
            "streamSeq":2,"previousMessageSeq":99999,"message":row(100003)}),
        )
        .await;
        for (cursor, items) in [
            ("a", json!([row(100003)])),
            ("b", json!([row(100002), row(100000)])),
            ("c", json!([row(99999)])),
        ] {
            let cmd = next(commands).await;
            assert_eq!(cmd["op"], "getMessages");
            reply(
                commands,
                &cmd,
                json!({"items":items,"next_cursor":cursor,"has_more":true}),
            )
            .await;
        }
        let cmd = next(commands).await;
        assert_eq!(cmd["op"], "getRoomEvents");
        reply(commands, &cmd, json!([])).await;
        send(
            stream,
            json!({"type":"roomSyncGap","sessionId":"s","requestId":"1","reason":"incomplete"}),
        )
        .await;
        let cmd = next(commands).await;
        reply(
            commands,
            &cmd,
            json!({"items":[row(100005),row(100003)],"has_more":true,"next_cursor":"huge-tail"}),
        )
        .await;
        let cmd = next(commands).await;
        assert_eq!(cmd["op"], "getRoomEvents");
        reply(commands, &cmd, json!([])).await;
        send(
            stream,
            json!({"type":"roomSyncGap","sessionId":"s","requestId":"1","reason":"incomplete"}),
        )
        .await;
        assert_eq!(next(commands).await["op"], "getMessages");
        send(
            stream,
            json!({"type":"roomSyncGap","sessionId":"s","requestId":"1","reason":"revoked"}),
        )
        .await;
    })
    .await;
    result.unwrap();
    let mut seqs: Vec<_> = events
        .into_iter()
        .filter_map(|event| match event {
            hypercli_sdk::SessionObserverEvent::Message(row) => Some(row.seq),
            _ => None,
        })
        .collect();
    seqs.sort_unstable();
    assert_eq!(seqs, [99999, 100000, 100002, 100003, 100005]);
}

#[tokio::test]
async fn sync_refreshes_newer_reactions_once_across_overlapping_pages() {
    let row = |tick| {
        json!({"session_id":"s","seq":7,"role":"assistant","acp":{},
        "meta":{"reactionSupport":"supported","reactionsComplete":true,"reactions":{},
                "reactionUpdatedAt":format!("2026-10-17T12:00:00.00000{tick}Z")}})
    };
    let (result, events) = synchronized("s", async |stream, commands| {
        snapshot(commands, json!([])).await;
        send(
            stream,
            json!({"type":"sessionMessage","sessionId":"s","requestId":"1","streamSeq":1,
            "previousMessageSeq":null,"message":row(2)}),
        )
        .await;
        send(
            stream,
            json!({"type":"roomSyncGap","sessionId":"s","requestId":"1","reason":"incomplete"}),
        )
        .await;
        let cmd = next(commands).await;
        reply(
            commands,
            &cmd,
            json!({"items":[row(1)],"has_more":true,"next_cursor":"older"}),
        )
        .await;
        snapshot(commands, json!([row(3)])).await;
        send(
            stream,
            json!({"type":"roomSyncGap","sessionId":"s","requestId":"1","reason":"incomplete"}),
        )
        .await;
        snapshot(commands, json!([row(2)])).await;
        send(
            stream,
            json!({"type":"roomSyncGap","sessionId":"s","requestId":"1","reason":"revoked"}),
        )
        .await;
    })
    .await;
    result.unwrap();
    let stamps: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            hypercli_sdk::SessionObserverEvent::Message(row) => {
                row.meta.as_ref()?.reaction_updated_at.as_deref()
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        stamps,
        ["2026-10-17T12:00:00.000002Z", "2026-10-17T12:00:00.000003Z"]
    );
}

#[tokio::test]
async fn sync_recovers_overlapping_pages_predecessors_and_revocation() {
    use hypercli_sdk::{RoomObserverOptions, SessionObserverEvent};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = client(&listener);
    let (refresh, rx) = tokio::sync::mpsc::channel(1);
    let (tx, mut seen) = tokio::sync::mpsc::unbounded_channel();
    let server = async {
        let mut stream = tokio_tungstenite::accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        send(&mut stream, json!({"type":"ready"})).await;
        let mut ack: Value =
            serde_json::from_str(stream.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["roomSync"], 1);
        ack["type"] = json!("sessionSubscribed");
        send(&mut stream, ack).await;
        let mut socket = peer(&listener, json!({"type":"ready","roomCommands":1})).await;
        let row = |seq| json!({"session_id":"s","seq":seq,"role":"assistant","acp":{}});
        let live = |n, seq, previous: Option<u64>| json!({"type":"sessionMessage","sessionId":"s","requestId":"1","streamSeq":n,"previousMessageSeq":previous,"message":row(seq)});
        let read = next(&mut socket).await;
        assert_eq!(read["op"], "getMessages");
        send(&mut stream, live(1, 7, None)).await;
        assert_eq!(seen.recv().await, Some(7));
        reply(
            &mut socket,
            &read,
            json!({"items":[row(7)],"next_cursor":"older","has_more":true}),
        )
        .await;
        let read = next(&mut socket).await;
        assert_eq!(read["query"]["cursor"], "older");
        reply(
            &mut socket,
            &read,
            json!({"items":[row(7),row(2)],"has_more":false}),
        )
        .await;
        let events = next(&mut socket).await;
        assert_eq!(events["op"], "getRoomEvents");
        reply(&mut socket, &events, json!([])).await;
        assert_eq!(seen.recv().await, Some(2));
        send(
            &mut stream,
            json!({"type":"roomRosterChanged","sessionId":"s","requestId":"1"}),
        )
        .await;
        assert_eq!(seen.recv().await, Some(0));
        for (i, seq) in [9, 15, 20, 25, 30].into_iter().enumerate() {
            match i {
                0 => {
                    send(&mut stream, live(2, 12, Some(9))).await;
                    assert_eq!(seen.recv().await, Some(12));
                }
                1 => {
                    send(&mut stream, live(4, 17, Some(12))).await;
                    assert_eq!(seen.recv().await, Some(17));
                }
                2 => send(&mut stream, json!({
                    "type":"roomSyncGap", "sessionId":"s", "requestId":"1", "reason":"incomplete"
                })).await,
                3 => refresh.send(()).await.unwrap(),
                _ => {
                    let mut frame = turn(Some(seq));
                    frame["streamSeq"] = json!(5);
                    send(&mut stream,frame).await;
                    assert_eq!(seen.recv().await, Some(88));
                }
            }
            let read = next(&mut socket).await;
            assert_eq!(read["op"], "getMessages");
            let recovered = if seq == 30 { speech(seq) } else { row(seq) };
            reply(
                &mut socket,
                &read,
                json!({"items":[recovered,row(7)],"has_more":false}),
            )
            .await;
            let events = next(&mut socket).await;
            assert_eq!(events["op"], "getRoomEvents");
            reply(&mut socket, &events, json!([])).await;
            assert_eq!(seen.recv().await, Some(seq));
        }
        refresh.send(()).await.unwrap();
        assert_eq!(next(&mut socket).await["op"], "getMessages");
        send(
            &mut stream,
            json!({"type":"roomSyncGap","requestId":"1","sessionId":"s","reason":"revoked"}),
        )
        .await;
        assert_eq!(seen.recv().await, Some(99));
    };
    let rooms = api.rooms();
    let observe = rooms.subscribe_session(
        "s",
        RoomObserverOptions {
            refresh: Some(rx),
            ..Default::default()
        },
        |e| {
            tx.send(match e {
                SessionObserverEvent::Message(row) => row.seq,
                SessionObserverEvent::RoomRosterChanged => 0,
                SessionObserverEvent::RoomEvents(rows) if rows.len() == 2 => 88,
                SessionObserverEvent::RoomRevoked => 99,
                _ => panic!("unexpected event"),
            })
            .unwrap()
        },
    );
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let (_, result) = tokio::join!(server, observe);
        result.unwrap()
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn shared_operations_are_explicit_and_permission_errors_preserve_detail() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = client(&listener);
    let room = "00000000-0000-4000-8000-000000000003";
    let user = "00000000-0000-4000-8000-000000000004";
    let grant = "00000000-0000-4000-8000-000000000005";
    let server = async {
        let mut socket = peer(&listener, json!({"type":"ready","roomCommands":1})).await;
        let request = next(&mut socket).await;
        assert_eq!(request["op"], "me");
        reply(&mut socket, &request, json!({"user_id":user})).await;
        let request = next(&mut socket).await;
        assert_eq!(request["op"], "enrollRoomMember");
        assert_eq!(request["roomId"], room);
        assert_eq!(request["body"], json!({"user_id":user}));
        reply(
            &mut socket,
            &request,
            json!({"room_id":room,"subject_id":user,"member_grant_id":grant}),
        )
        .await;
        let goal = json!({"sessionId":"s","goal":null,"goalActive":false,"private":false,"stale":false,"canEdit":true});
        for op in ["getSessionGoal", "setSessionGoal"] {
            let request = next(&mut socket).await;
            assert_eq!(request["op"], op);
            assert_eq!(request["sessionId"], "s");
            if op == "setSessionGoal" {
                assert_eq!(
                    request["body"],
                    json!({"goal":null,"goal_active":false,"expected":{"goal":null,"goal_active":false}})
                )
            }
            reply(&mut socket, &request, goal.clone()).await;
        }
        let request = next(&mut socket).await;
        assert_eq!(request["op"], "setRoomPermission");
        assert_eq!(
            request["body"],
            json!({"agent_id":"a","native_session_id":"n","mode":"ask","grant_id":grant,"expected_revision":3})
        );
        send(&mut socket,json!({"type":"roomResult","requestId":request["requestId"],"op":request["op"],"status":503,"data":{"detail":{"reason":"offline"}}})).await;
        let request = next(&mut socket).await;
        assert_eq!(request["op"], "getSession");
        reply(&mut socket, &request, json!({"id":"s"})).await;
    };
    tokio::join!(server, async {
        let rooms = api.rooms();
        assert_eq!(rooms.me().await.unwrap().user_id, user);
        assert_eq!(
            rooms
                .enroll_room_member(room, &hypercli_sdk::RoomMemberTarget::UserId(user.into()))
                .await
                .unwrap()
                .member_grant_id,
            grant
        );
        let goal = rooms.get_session_goal("s").await.unwrap();
        rooms
            .set_session_goal_if_current(&goal, None, false)
            .await
            .unwrap();
        let participant=serde_json::from_value(json!({"kind":"agent","participant_id":"a","internal_session_id":"n","room_permission":{"grant_id":grant,"revision":3,"mode":"ask"}})).unwrap();
        let error = api
            .sessions()
            .set_room_permission("s", &participant, "ask")
            .await
            .unwrap_err();
        assert!(
            matches!(error,hypercli_sdk::HyperCliError::RoomStatus{status,detail} if status==503 && detail["reason"]=="offline")
        );
        assert_eq!(rooms.get_session("s").await.unwrap().id, "s");
    });
}

#[tokio::test]
async fn sync_requires_numeric_ack_before_delivery() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = client(&listener);
    let server = async {
        let mut socket = tokio_tungstenite::accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        send(&mut socket, json!({"type":"ready"})).await;
        let mut ack: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(ack["roomSync"], 1);
        ack["roomSync"] = json!(true);
        ack["type"] = json!("sessionSubscribed");
        send(&mut socket, ack).await;
    };
    let rooms = api.rooms();
    let (_, result) = tokio::join!(
        server,
        rooms.subscribe_session("s", Default::default(), |_| panic!("unnegotiated delivery"))
    );
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("Room sync v1 unavailable"));
}
