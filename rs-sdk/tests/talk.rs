use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::talk::*;
use serde_json::{json, Value};
use std::{future::Future, time::Duration};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{Request, Response},
        Message,
    },
    WebSocketStream,
};
use url::Url;

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/talk-wire.json")).unwrap()
}
type Peer = WebSocketStream<TcpStream>;
async fn send(ws: &mut Peer, v: &Value) {
    ws.send(Message::Text(v.to_string().into())).await.unwrap();
}
async fn recv(ws: &mut Peer) -> Value {
    serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap()
}
async fn setup<F: Future<Output = ()> + Send + 'static>(
    role: TalkRole,
    covered: bool,
    edit_fence: Option<bool>,
    script: impl FnOnce(Peer) -> F + Send + 'static,
) -> (TalkSession, tokio::task::JoinHandle<()>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = Url::parse(&format!("ws://{}/ws", l.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move {
        let mut ws = accept_hdr_async(
            l.accept().await.unwrap().0,
            move |req: &Request, res: Response| {
                let url = Url::parse(&format!("http://local{}", req.uri())).unwrap();
                let p = url
                    .query_pairs()
                    .collect::<std::collections::HashMap<_, _>>();
                assert_eq!(url.path(), "/ws/voice/transcribe");
                assert_eq!(p["agent_id"], "a");
                assert_eq!(p["session_id"], "s&1");
                assert_eq!(req.headers()["authorization"], "Bearer test");
                assert_eq!(p["token"], "test");
                if let TalkRole::Publisher { offer_covered } = role {
                    assert_eq!(p["role"], "publisher");
                    assert_eq!(p["protocol"], "2");
                    assert_eq!(
                        p.get("talkFsm").map(|v| v.as_ref()),
                        offer_covered.then_some("2")
                    );
                } else {
                    assert_eq!(p["role"], "observer");
                    assert!(!p.contains_key("talkFsm"));
                }
                Ok(res)
            },
        )
        .await
        .unwrap();
        let mut ready = if role == TalkRole::Observer {
            json!({"event":"talk.ready","role":"observer"})
        } else {
            json!({"event":"ready","protocol":2,"formats":["pcm_s16le"],"results":"post_commit"})
        };
        if covered {
            ready["talkFsm"] = 2.into();
        }
        if let Some(value) = edit_fence {
            ready["editFence"] = value.into();
        }
        send(&mut ws, &ready).await;
        script(ws).await;
    });
    let client = TalkSession::connect(
        url,
        &"test".into(),
        "s&1",
        "a",
        role,
        Duration::from_secs(2),
    )
    .await
    .unwrap();
    (client, server)
}
async fn start(ws: &mut Peer, id: &str) {
    assert_eq!(
        recv(ws).await,
        json!({"event":"start","turn_id":id,"format":"pcm_s16le","sample_rate":16000,"channels":1,"frame_ms":20})
    );
    send(
        ws,
        &json!({"event":"started","turn_id":id,"credit_bytes":640}),
    )
    .await;
}
async fn audio_commit(ws: &mut Peer, id: &str) {
    start(ws, id).await;
    assert_eq!(
        ws.next().await.unwrap().unwrap(),
        Message::Binary(vec![0; 640].into())
    );
    assert_eq!(
        recv(ws).await,
        json!({"event":"commit","turn_id":id,"total_samples":320})
    );
}
async fn record(s: &mut TalkSession, id: &str) {
    s.start_turn(id).await.unwrap();
    s.write_pcm(id, &[0; 640]).await.unwrap();
    s.commit_turn(id).await.unwrap();
}

#[tokio::test]
async fn covered_and_legacy_frames() {
    for covered in [true, false] {
        let (mut client, server) = setup(
            TalkRole::Publisher {
                offer_covered: true,
            },
            covered,
            covered.then_some(true),
            move |mut ws| async move {
                audio_commit(&mut ws, "t").await;
                let f = fixture();
                if covered {
                    for event in f["events"].as_array().unwrap() {
                        send(&mut ws, event).await;
                        if event["event"] == "talk.sealRequested" {
                            assert_eq!(recv(&mut ws).await, f["control"]);
                        }
                    }
                } else {
                    send(&mut ws, &f["legacy"]).await;
                    assert_eq!(
                        recv(&mut ws).await,
                        json!({"event":"talk.control","action":"end","through":"t"})
                    );
                }
            },
        )
        .await;
        assert_eq!(client.covered_talk(), covered);
        record(&mut client, "t").await;
        let f = fixture();
        let frames = if covered {
            f["events"].as_array().unwrap().clone()
        } else {
            vec![f["legacy"].clone()]
        };
        for expected in frames {
            let TalkInput::Talk(e) = client.next_event().await.unwrap() else {
                panic!()
            };
            assert_eq!(e, serde_json::from_value(expected).unwrap());
            if let TalkEvent::SealRequested {
                stream_id,
                basis_seq,
                ..
            } = e
            {
                client
                    .control(
                        ControlAction::End,
                        Some("t"),
                        Some(&Position {
                            stream_id,
                            seq: basis_seq,
                        }),
                        None,
                    )
                    .await
                    .unwrap();
            } else if let TalkEvent::Assessment {
                confidence,
                raw_route,
                superseded: Some(true),
                ..
            } = e
            {
                assert_eq!(confidence, Some(0.71));
                assert_eq!(raw_route.as_deref(), Some("thinking_turn"));
            }
        }
        if !covered {
            assert!(client
                .control(
                    ControlAction::End,
                    Some("t"),
                    None,
                    Some(TalkCause::AppQuietEnd)
                )
                .await
                .is_err());
            client
                .control(ControlAction::End, Some("t"), None, None)
                .await
                .unwrap();
        }
        server.await.unwrap();
    }
}

#[tokio::test]
async fn abort_crossing_and_empty_successor() {
    let (mut s, server) = setup(
        TalkRole::Publisher {
            offer_covered: true,
        },
        true,
        None,
        |mut ws| async move {
            let f = fixture();
            let t = &f["abortCrossing"];
            audio_commit(&mut ws, "t").await;
            assert_eq!(recv(&mut ws).await, json!({"event":"abort","turn_id":"t"}));
            send(&mut ws, &t["lateFinal"]).await;
            audio_commit(&mut ws, "next").await;
            send(&mut ws, &t["nextFinal"]).await;
            start(&mut ws, "empty").await;
            assert_eq!(
                recv(&mut ws).await,
                json!({"event":"abort","turn_id":"empty"})
            );
            send(&mut ws, &json!({"event":"aborted","turn_id":"empty"})).await;
            assert_eq!(recv(&mut ws).await, t["expectedControls"][0]);
        },
    )
    .await;
    record(&mut s, "t").await;
    s.abort_turn("t").await.unwrap();
    assert!(matches!(
        s.next_event().await.unwrap(),
        TalkInput::Transcript { is_final: true, .. }
    ));
    assert!(s
        .control(ControlAction::End, Some("t"), None, None)
        .await
        .is_err());
    record(&mut s, "next").await;
    assert!(matches!(
        s.next_event().await.unwrap(),
        TalkInput::Transcript { is_final: true, .. }
    ));
    s.start_turn("empty").await.unwrap();
    s.abort_turn("empty").await.unwrap();
    assert!(s
        .control(ControlAction::End, Some("next"), None, None)
        .await
        .is_err());
    assert!(matches!(
        s.next_event().await.unwrap(),
        TalkInput::Aborted { .. }
    ));
    for id in ["empty", "t"] {
        assert!(s
            .control(ControlAction::End, Some(id), None, None)
            .await
            .is_err());
    }
    s.control(ControlAction::End, Some("next"), None, None)
        .await
        .unwrap();
    server.await.unwrap();
}

#[tokio::test]
async fn server_discard_fences_only_its_own_current_coverage() {
    for (name, restore) in [
        ("own-discard", false),
        ("foreign-discard", true),
        ("stale-discard", true),
    ] {
        let (mut s, server) = setup(
            TalkRole::Publisher {
                offer_covered: true,
            },
            true,
            None,
            move |mut ws| async move {
                let f = fixture();
                let t = &f["successorAbort"];
                audio_commit(&mut ws, "prior").await;
                send(&mut ws, &t["binding"]).await;
                send(&mut ws, &t["priorFinal"]).await;
                start(&mut ws, "successor").await;
                assert_eq!(
                    recv(&mut ws).await,
                    json!({"event":"abort","turn_id":"successor"})
                );
                send(&mut ws, &t["discards"][name]).await;
                send(&mut ws, &t["ack"]).await;
                if restore {
                    assert_eq!(recv(&mut ws).await, t["end"]);
                }
                audio_commit(&mut ws, "fresh-take").await;
                send(&mut ws, &t["freshBinding"]).await;
                send(&mut ws, &t["discards"]["own-discard"]).await;
                assert_eq!(recv(&mut ws).await, t["freshEnd"]);
            },
        )
        .await;
        record(&mut s, "prior").await;
        assert!(matches!(
            s.next_event().await.unwrap(),
            TalkInput::Talk(TalkEvent::Update { .. })
        ));
        assert!(matches!(
            s.next_event().await.unwrap(),
            TalkInput::Transcript { is_final: true, .. }
        ));
        s.start_turn("successor").await.unwrap();
        s.abort_turn("successor").await.unwrap();
        assert!(matches!(
            s.next_event().await.unwrap(),
            TalkInput::Talk(TalkEvent::Update { .. })
        ));
        assert!(matches!(
            s.next_event().await.unwrap(),
            TalkInput::Aborted { .. }
        ));
        if restore {
            s.control(ControlAction::End, Some("prior"), None, None)
                .await
                .unwrap();
        } else {
            for p in [
                None,
                Some(Position {
                    stream_id: "s".into(),
                    seq: 3,
                }),
            ] {
                assert!(s
                    .control(ControlAction::End, Some("prior"), p.as_ref(), None)
                    .await
                    .is_err());
            }
        }
        record(&mut s, "fresh-take").await;
        for _ in 0..2 {
            assert!(matches!(
                s.next_event().await.unwrap(),
                TalkInput::Talk(TalkEvent::Update { .. })
            ));
        }
        s.control(ControlAction::End, Some("fresh-take"), None, None)
            .await
            .unwrap();
        server.await.unwrap();
    }
}

#[tokio::test]
async fn discard_update_confirms_only_the_requested_edit_position() {
    for edit in [true, false] {
        let (mut client, server) = setup(
            TalkRole::Publisher {
                offer_covered: true,
            },
            true,
            Some(true),
            move |mut ws| async move {
                send(
                    &mut ws,
                    &json!({"event":"talk.update","action":"silence","streamId":"s","seq":4}),
                )
                .await;
                let mut control = json!({"event":"talk.control","action":"discard"});
                let mut update =
                    json!({"event":"talk.update","action":"discard","streamId":"s","seq":5});
                if edit {
                    control["streamId"] = json!("s");
                    control["basisSeq"] = json!(4);
                    update["basisSeq"] = json!(4);
                }
                assert_eq!(recv(&mut ws).await, control);
                send(&mut ws, &update).await;
            },
        )
        .await;
        let TalkInput::Talk(TalkEvent::Update {
            position: basis, ..
        }) = client.next_event().await.unwrap()
        else {
            panic!("expected current position")
        };
        client
            .control(ControlAction::Discard, None, edit.then_some(&basis), None)
            .await
            .unwrap();
        let TalkInput::Talk(TalkEvent::Update {
            position,
            action,
            basis_seq,
            ..
        }) = client.next_event().await.unwrap()
        else {
            panic!("expected discard update")
        };
        assert_eq!(action, "discard");
        assert_eq!(position.stream_id, basis.stream_id);
        assert_eq!(position.seq, basis.seq + 1);
        assert_eq!(basis_seq, edit.then_some(basis.seq));
        server.await.unwrap();
    }
}

#[tokio::test]
async fn edit_fence_checks_ready_and_preserves_successor_coverage() {
    for (covered, flag, empty) in [
        (true, Some(true), true),
        (true, Some(true), false),
        (true, None, false),
        (true, Some(false), false),
        (false, Some(true), false),
    ] {
        let enabled = covered && flag == Some(true);
        let (mut client, server) = setup(TalkRole::Publisher { offer_covered: true }, covered, flag, move |mut ws| async move {
            audio_commit(&mut ws, "successor").await;
            send(&mut ws, &json!({"event":"transcript.final","turn_id":"successor","text":"new"})).await;
            if empty { start(&mut ws, "empty").await; }
            if enabled {
                assert_eq!(recv(&mut ws).await, json!({"event":"talk.control","action":"discard","streamId":"previous","basisSeq":2}));
                send(&mut ws, &json!({"event":"talk.editResult","status":"stale","streamId":"previous","seq":2})).await;
            }
            if empty {
                assert_eq!(recv(&mut ws).await, json!({"event":"abort","turn_id":"empty"}));
                send(&mut ws, &json!({"event":"aborted","turn_id":"empty"})).await;
            }
            assert_eq!(recv(&mut ws).await, json!({"event":"talk.control","action":"end","through":"successor"}));
        }).await;
        assert_eq!(client.supports_edit_fence(), enabled);
        record(&mut client, "successor").await;
        assert!(matches!(
            client.next_event().await.unwrap(),
            TalkInput::Transcript { is_final: true, .. }
        ));
        if empty {
            client.start_turn("empty").await.unwrap();
        }
        let basis = Position {
            stream_id: "previous".into(),
            seq: 2,
        };
        for invalid in [
            Position {
                stream_id: String::new(),
                seq: 2,
            },
            Position {
                stream_id: "previous".into(),
                seq: 0,
            },
        ] {
            assert!(client
                .control(ControlAction::Discard, None, Some(&invalid), None)
                .await
                .is_err());
        }
        assert_eq!(
            client
                .control(ControlAction::Discard, None, Some(&basis), None)
                .await
                .is_ok(),
            enabled
        );
        if enabled {
            assert_eq!(
                client.next_event().await.unwrap(),
                TalkInput::Talk(TalkEvent::EditResult {
                    position: basis,
                    status: EditStatus::Stale
                })
            );
        }
        if empty {
            client.abort_turn("empty").await.unwrap();
            assert!(matches!(
                client.next_event().await.unwrap(),
                TalkInput::Aborted { .. }
            ));
        }
        client
            .control(ControlAction::End, Some("successor"), None, None)
            .await
            .unwrap();
        server.await.unwrap();
    }
}

#[tokio::test]
async fn observer_drops_publisher_only_events() {
    let (mut s, server) = setup(TalkRole::Observer, false, None, |mut ws| async move {
        let f = fixture();
        for i in [3, 4, 10, 12, 13] {
            send(&mut ws, &f["events"][i]).await;
        }
        send(&mut ws, &f["legacy"]).await;
    })
    .await;
    assert!(s.start_turn("x").await.is_err());
    assert!(s
        .control(ControlAction::End, None, None, None)
        .await
        .is_err());
    assert!(matches!(
        s.next_event().await.unwrap(),
        TalkInput::Talk(TalkEvent::Assessment {
            scope: None,
            confidence: None,
            ..
        })
    ));
    server.await.unwrap();
}

#[test]
fn recover_only_author_projection() {
    let f = fixture();
    let dm = session_message_from_event(f["product"].clone()).unwrap();
    let receipt = dm.talk_receipt().unwrap();
    let out = &f["events"][8];
    assert_eq!(
        serde_json::to_value(receipt).unwrap(),
        json!({"streamId":out["streamId"],"seq":out["seq"],"cause":out["cause"],"messageId":out["messageId"],"committedSeq":out["committedSeq"]})
    );
    let mut own = session_message_from_event(f["roomOwner"].clone()).unwrap();
    assert_eq!(own.talk_receipt().unwrap().cause, TalkCause::AppExplicitEnd);
    own.message_id = Some("wrong".into());
    assert!(own.talk_receipt().is_none());
    assert!(session_message_from_event(f["roomMember"].clone())
        .unwrap()
        .talk_receipt()
        .is_none());
    let mut foreign = f["product"].clone();
    foreign["sessionId"] = "other".into();
    assert!(session_message_from_event(foreign).is_none());
}
