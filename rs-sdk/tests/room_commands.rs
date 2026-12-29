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
                    let f: Value = serde_json::from_str(include_str!("fixtures/session-operations.json")).unwrap();
                    send(&mut stream,json!({
                        "type":"roomRecentActivity", "sessionId":"s", "requestId":"1", "streamSeq":5,
                        "events":[f["events"][2],f["events"][4]],
                        "event":{"kind":"turn", "seq":5, "agentId":f["agent"], "messageSeq":seq,
                                 "createdAt":"2026-12-01T10:00:00Z"}
                    })).await;
                    assert_eq!(seen.recv().await, Some(88));
                }
            }
            let read = next(&mut socket).await;
            assert_eq!(read["op"], "getMessages");
            reply(
                &mut socket,
                &read,
                json!({"items":[row(seq),row(7)],"has_more":false}),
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
