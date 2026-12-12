use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::host_access::*;
use serde_json::{json, Value};
use std::{num::NonZeroU16, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
    time::timeout,
};
use tokio_tungstenite::{
    accept_async,
    tungstenite::{protocol::frame::coding::CloseCode, protocol::CloseFrame, Message},
    WebSocketStream,
};
use uuid::Uuid;

const AGENT: &str = "470a6379-999d-4108-98ce-4016e4c34cf6";
const SESSION: &str = "22222222-2222-4222-8222-222222222222";
const REQUEST: &str = "170c172b-f301-4c71-8590-61ae780efbb6";
const HANDLE: &str = "beb1354b-18d8-47d1-9717-a822b15ab66a";

async fn next_json(socket: &mut WebSocketStream<tokio::net::TcpStream>) -> Value {
    loop {
        match socket.next().await.unwrap().unwrap() {
            Message::Text(text) => {
                let frame: Value = serde_json::from_str(&text).unwrap();
                if frame["type"] == "ping" {
                    send_json(socket, json!({"type":"pong"})).await;
                } else {
                    return frame;
                }
            }
            other => panic!("expected JSON control frame, got {other:?}"),
        }
    }
}

async fn send_json(socket: &mut WebSocketStream<tokio::net::TcpStream>, value: Value) {
    socket.send(Message::text(value.to_string())).await.unwrap();
}

fn selected_tab_wire(value: &Value) -> Vec<u8> {
    let json = serde_json::to_vec(value).unwrap();
    assert!(!json.is_empty() && json.len() <= 1024 * 1024);
    let mut wire = u32::try_from(json.len()).unwrap().to_be_bytes().to_vec();
    wire.extend(json);
    wire
}

fn decode_selected_tab(buffer: &mut Vec<u8>, frames: &mut Vec<Value>) {
    loop {
        if buffer.len() < 4 {
            return;
        }
        let length = u32::from_be_bytes(buffer[..4].try_into().unwrap()) as usize;
        assert!(length > 0 && length <= 1024 * 1024);
        let end = 4 + length;
        if buffer.len() < end {
            return;
        }
        frames.push(serde_json::from_slice(&buffer[4..end]).unwrap());
        buffer.drain(..end);
    }
}

fn request() -> HostAccessRequest {
    HostAccessRequest {
        host: "workstation".into(),
        session_id: SESSION.into(),
        request_id: REQUEST.into(),
        operation: Resource::Connect {
            port: NonZeroU16::new(5173).unwrap(),
        },
    }
}

#[tokio::test]
async fn interactive_connect_preserves_approval_scope_and_selected_tab_byte_streams() {
    use jsonwebtoken::{encode, get_current_timestamp, EncodingKey, Header};
    use tokio_tungstenite::{
        accept_hdr_async,
        tungstenite::handshake::server::{Request, Response},
    };

    // Both request-line and control-frame diagnostics must remain compiled
    // out even if an embedding application enables verbose transport logs.
    assert!(log::STATIC_MAX_LEVEL <= log::LevelFilter::Info);
    let token = encode(
        &Header::default(),
        &json!({
            "op":"connect","port":5173,"sub":format!("agent:{AGENT}"),
            "jti":HANDLE,"exp":get_current_timestamp()+300
        }),
        &EncodingKey::from_secret(&[1; 32]),
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (release_peer, wait_for_client) = tokio::sync::oneshot::channel();
    let runtime = HostRuntime::new(
        format!("ws://{}/ws", listener.local_addr().unwrap())
            .parse()
            .unwrap(),
        "runtime-key".into(),
        "runtime-proof".into(),
    );
    let peer = tokio::spawn(async move {
        let accept = |expected: String| {
            move |req: &Request, response: Response| {
                assert!(req.uri().path_and_query().unwrap().as_str() == expected);
                Ok(response)
            }
        };
        let path = "/ws/hosts/control";
        let (stream, _) = listener.accept().await.unwrap();
        let mut ask = accept_hdr_async(stream, accept(path.into())).await.unwrap();
        assert_eq!(next_json(&mut ask).await["type"], "ask");
        send_json(
            &mut ask,
            json!({"type":"choice","choice":"approved","request_id":REQUEST,
                                    "exposure":HANDLE,"approval":token,"ttl_ms":300000}),
        )
        .await;
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_hdr_async(stream, accept(format!("{path}?token={token}")))
            .await
            .unwrap();
        let first = next_json(&mut ws).await;
        assert!(
            first["role"] == "runtime"
                && first["bearer"] == "runtime-key"
                && first["proof"] == "runtime-proof"
        );
        assert!(first.get("approval").is_none() && first["exposure"] == HANDLE);
        assert_eq!(first["operation"], json!({"kind":"connect","port":5173}));
        send_json(
            &mut ws,
            json!({"type":"approved","operation":first["operation"]}),
        )
        .await;
        assert_eq!(next_json(&mut ws).await["type"], "ready");

        let opened = next_json(&mut ws).await;
        assert_eq!(opened["type"], "open");
        send_json(
            &mut ws,
            json!({"type":"open","client_id":opened["client_id"],"ticket":"selected-tab-ticket"}),
        )
        .await;
        let (stream, _) = listener.accept().await.unwrap();
        let mut paired = accept_hdr_async(stream, accept("/ws/hosts/streams".into()))
            .await
            .unwrap();
        let hello = next_json(&mut paired).await;
        assert_eq!(hello["ticket"], "selected-tab-ticket");
        paired.send(Message::text("ready")).await.unwrap();

        // The runtime emits arbitrary TCP reads, not one WebSocket message per
        // JSON document. Reassemble split and coalesced selected-tab commands.
        let mut uploaded = Vec::new();
        let mut commands = Vec::new();
        while commands.len() < 2 {
            let message = timeout(Duration::from_secs(5), paired.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let Message::Binary(bytes) = message else {
                panic!("expected selected-tab bytes, got {message:?}");
            };
            assert!(bytes.len() <= 32768);
            uploaded.extend(&bytes);
            decode_selected_tab(&mut uploaded, &mut commands);
        }
        assert_eq!(commands[0]["command"]["id"], "split");
        assert_eq!(commands[1]["command"]["id"], "coalesced");

        let result = json!({
            "type":"selected-tab/commandResult","commandId":"oversized",
            "result":{"result":{"value":"x".repeat(70100)}}
        });
        let wire = selected_tab_wire(&result);
        for chunk in wire.chunks(64 * 1024) {
            paired.send(Message::binary(chunk.to_vec())).await.unwrap();
        }
        // Keep the relay control and paired sockets alive until the real TCP
        // client has consumed the result; otherwise their close can cancel the
        // runtime bridge before the fixture observes the downloaded bytes.
        wait_for_client.await.unwrap();
    });
    runtime.request_access(request()).await.unwrap();
    let forward = runtime
        .connect(ConnectRequest {
            host: "workstation".into(),
            port: 5173.try_into().unwrap(),
            local_port: None,
        })
        .await
        .unwrap();
    let mut client = TcpStream::connect(forward.address).await.unwrap();
    let split = selected_tab_wire(&json!({
        "type":"selected-tab/command","command":{"id":"split"}
    }));
    let mut offset = 0;
    for size in [1, 2, 3, 5, 8, 13] {
        client
            .write_all(&split[offset..offset + size])
            .await
            .unwrap();
        offset += size;
    }
    let mut coalesced = split[offset..].to_vec();
    coalesced.extend(selected_tab_wire(&json!({
        "type":"selected-tab/command","command":{"id":"coalesced"}
    })));
    client.write_all(&coalesced).await.unwrap();

    let mut downloaded = Vec::new();
    let mut results = Vec::new();
    let mut chunk = [0; 7777];
    while results.is_empty() {
        let read = timeout(Duration::from_secs(5), client.read(&mut chunk))
            .await
            .unwrap()
            .unwrap();
        assert!(read > 0);
        downloaded.extend(&chunk[..read]);
        decode_selected_tab(&mut downloaded, &mut results);
    }
    assert_eq!(results[0]["commandId"], "oversized");
    assert_eq!(
        results[0]["result"]["result"]["value"]
            .as_str()
            .unwrap()
            .len(),
        70100
    );
    release_peer.send(()).unwrap();
    drop(client);
    drop(forward);
    timeout(Duration::from_secs(5), peer)
        .await
        .unwrap()
        .unwrap();
}

async fn relay(listener: TcpListener, interactive: bool, allow: bool) -> JoinHandle<()> {
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut host = accept_async(stream).await.unwrap();
        let hello = next_json(&mut host).await;
        assert_eq!(
            hello,
            json!({"name":"workstation","accepts_requests":interactive,"role":"host","bearer":"owner","host_proof":""})
        );
        send_json(&mut host, json!({"type":"advertised","host_proof":"proof"})).await;

        let (stream, _) = listener.accept().await.unwrap();
        let mut runtime = accept_async(stream).await.unwrap();
        let ask = next_json(&mut runtime).await;
        assert_eq!(
            ask,
            json!({
                "type":"ask","name":"workstation","session_id":SESSION,
                "request_id":REQUEST,"operation":{"kind":"connect","port":5173},
                "role":"runtime","bearer":"runtime","proof":"runtime-proof"
            })
        );
        assert!(ask.get("approval_seconds").is_none());
        send_json(
            &mut host,
            json!({
                "type":"request","handle":HANDLE,"request_id":REQUEST,"agent":AGENT,
                "session_id":SESSION,"operation":ask["operation"]
            }),
        )
        .await;
        let decision = next_json(&mut host).await;
        assert_eq!(
            decision["type"],
            if interactive && allow {
                "allow"
            } else {
                "decline"
            }
        );
        let approved = interactive && allow;
        assert_eq!(decision["handle"], HANDLE);
        assert_eq!(decision["approval"].is_string(), approved);
        send_json(
            &mut host,
            json!({"type":"choice","handle":HANDLE,"choice":if approved {"approved"} else {"declined"}}),
        )
        .await;
        send_json(
            &mut runtime,
            json!({
                "type":"choice","choice":if approved {"approved"} else {"declined"},
                "approval":decision["approval"],"ttl_ms":300000,"request_id":REQUEST,"exposure":if approved {json!(HANDLE)} else {Value::Null}
            }),
        )
        .await;
        if approved {
            // These notices model a separate consumer. request_access itself has
            // already returned and never opened or consumed the exposure.
            let claim = json!({"type":"claimed","handle":HANDLE,"exposure":HANDLE,
                "expires_at_ms":4_000_000_000_000u64,"agent":AGENT,"attempt":REQUEST,
                "approval":decision["approval"],"operation":ask["operation"]});
            for (field, invalid) in [
                ("agent", json!(HANDLE)),
                ("operation", json!({"kind":"connect","port":1})),
                ("approval", Value::Null),
                ("approval", json!("invalid")),
            ] {
                let mut bad = claim.clone();
                bad[field] = invalid;
                send_json(&mut host, bad).await;
                assert_eq!(next_json(&mut host).await["accepted"], false);
            }
            send_json(&mut host, claim.clone()).await;
            assert_eq!(next_json(&mut host).await["accepted"], true);
            send_json(&mut host, claim).await;
            assert_eq!(next_json(&mut host).await["accepted"], false);
            send_json(
                &mut host,
                json!({"type":"ready","handle":HANDLE,"port":41001}),
            )
            .await;
            send_json(
                &mut host,
                json!({"type":"closed","handle":HANDLE,"state":"closed"}),
            )
            .await;
        }
    })
}

async fn next_event(
    events: &mut tokio::sync::mpsc::UnboundedReceiver<HostPublisherEvent>,
) -> HostPublisherEvent {
    timeout(Duration::from_secs(5), events.recv())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn ask_allow_delivers_choice_without_consuming_exposure() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base: url::Url = format!("ws://{}/ws", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    let peer = relay(listener, true, true).await;
    let (events, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let owner = HostPublisher::register_with_requests(
        base.clone(),
        "owner".into(),
        "workstation",
        Some(events),
    )
    .await
    .unwrap();
    let runtime = HostRuntime::new(base, "runtime".into(), "runtime-proof".into());
    let asking = tokio::spawn(async move { runtime.request_access(request()).await });

    let notice = match next_event(&mut rx).await {
        HostPublisherEvent::Request(notice) => notice,
        other => panic!("expected request notice, got {other:?}"),
    };
    assert_eq!(notice.handle, Uuid::parse_str(HANDLE).unwrap());
    assert_eq!(notice.request_id, Uuid::parse_str(REQUEST).unwrap());
    assert_eq!(notice.agent, Uuid::parse_str(AGENT).unwrap());
    assert_eq!(notice.session_id, Uuid::parse_str(SESSION).unwrap());
    assert_eq!(notice.operation, request().operation);
    owner.allow_once(notice.handle).await.unwrap();
    assert_eq!(
        next_event(&mut rx).await,
        HostPublisherEvent::OwnerChoice {
            handle: notice.handle,
            choice: HostOwnerChoice::Approved,
        }
    );
    assert_eq!(
        asking.await.unwrap().unwrap(),
        HostChoice::Approved {
            request_id: REQUEST.into(),
            exposure: notice.handle,
        }
    );
    assert!(matches!(
        next_event(&mut rx).await,
        HostPublisherEvent::Claimed {
            handle, exposure, expires_at_ms
        } if handle == notice.handle && exposure == handle && expires_at_ms < 4_000_000_000_000
    ));
    assert_eq!(
        next_event(&mut rx).await,
        HostPublisherEvent::Ready {
            handle: notice.handle,
            port: NonZeroU16::new(41001).unwrap(),
        }
    );
    assert_eq!(
        next_event(&mut rx).await,
        HostPublisherEvent::Closed {
            handle: notice.handle,
            state: HostOperationState::Closed,
        }
    );
    peer.await.unwrap();
}

#[tokio::test]
async fn ask_decline_preserves_default_auto_decline() {
    for interactive in [true, false] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base: url::Url = format!("ws://{}/ws", listener.local_addr().unwrap())
            .parse()
            .unwrap();
        let peer = relay(listener, interactive, false).await;
        let (events, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let owner = if interactive {
            HostPublisher::register_with_requests(
                base.clone(),
                "owner".into(),
                "workstation",
                Some(events),
            )
            .await
            .unwrap()
        } else {
            HostPublisher::register(base.clone(), "owner".into(), "workstation")
                .await
                .unwrap()
        };
        let runtime = HostRuntime::new(base, "runtime".into(), "runtime-proof".into());
        let asking = tokio::spawn(async move { runtime.request_access(request()).await });
        if interactive {
            let HostPublisherEvent::Request(notice) = next_event(&mut rx).await else {
                panic!("expected interactive request");
            };
            owner.decline(notice.handle).await.unwrap();
            assert_eq!(
                next_event(&mut rx).await,
                HostPublisherEvent::OwnerChoice {
                    handle: notice.handle,
                    choice: HostOwnerChoice::Declined,
                }
            );
        }
        assert_eq!(
            asking.await.unwrap().unwrap(),
            HostChoice::Declined {
                request_id: REQUEST.into()
            }
        );
        peer.await.unwrap();
    }
}

#[tokio::test]
async fn approved_unclaimed_stop_withdraws_and_closes_after_relay_ack() {
    preclaim_withdrawal(None).await;
}

#[tokio::test]
async fn helper_launch_failure_preserves_approval_and_waits_for_withdraw_ack() {
    let dir = tempfile::tempdir().unwrap();
    preclaim_withdrawal(Some(dir.path().join("absent-helper"))).await;
}

async fn preclaim_withdrawal(missing_helper: Option<std::path::PathBuf>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base: url::Url = format!("ws://{}/ws", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    let (release_pong, wait_for_pong) = tokio::sync::oneshot::channel();
    let peer = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut host = accept_async(stream).await.unwrap();
        let hello = next_json(&mut host).await;
        assert_eq!(
            hello,
            json!({"name":"workstation","accepts_requests":true,"role":"host","bearer":"owner","host_proof":""})
        );
        send_json(&mut host, json!({"type":"advertised","host_proof":"proof"})).await;

        let (stream, _) = listener.accept().await.unwrap();
        let mut runtime = accept_async(stream).await.unwrap();
        let ask = next_json(&mut runtime).await;
        send_json(
            &mut host,
            json!({
                "type":"request","handle":HANDLE,"request_id":REQUEST,"agent":AGENT,
                "session_id":SESSION,"operation":ask["operation"]
            }),
        )
        .await;
        let decision = next_json(&mut host).await;
        assert_eq!(decision["type"], "allow");
        assert_eq!(decision["handle"], HANDLE);
        assert!(decision["approval"].is_string());
        send_json(
            &mut host,
            json!({"type":"choice","handle":HANDLE,"choice":"approved"}),
        )
        .await;
        send_json(
            &mut runtime,
            json!({"type":"choice","choice":"approved","approval":decision["approval"],"ttl_ms":300000,"request_id":REQUEST,"exposure":HANDLE}),
        )
        .await;

        assert_eq!(
            next_json(&mut host).await,
            json!({"type":"withdraw","exposure":HANDLE})
        );
        let ping = timeout(Duration::from_secs(5), host.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let Message::Text(ping) = ping else {
            panic!("expected withdraw acknowledgement ping");
        };
        assert_eq!(
            serde_json::from_str::<Value>(&ping).unwrap(),
            json!({"type":"ping"})
        );
        wait_for_pong.await.unwrap();
        send_json(&mut host, json!({"type":"pong"})).await;
    });
    let (events, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let launch_failed = missing_helper.is_some();
    let owner = match missing_helper {
        None => {
            HostPublisher::register_with_requests(
                base.clone(),
                "owner".into(),
                "workstation",
                Some(events),
            )
            .await
        }
        Some(helper) => {
            HostPublisher::register_with_helper(
                base.clone(),
                "owner".into(),
                "workstation",
                Some(events),
                helper,
            )
            .await
        }
    }
    .unwrap();
    let runtime = HostRuntime::new(base, "runtime".into(), "runtime-proof".into());
    let asking = tokio::spawn(async move { runtime.request_access(request()).await });
    let HostPublisherEvent::Request(notice) = next_event(&mut rx).await else {
        panic!("expected interactive request");
    };
    owner.allow_once(notice.handle).await.unwrap();
    assert_eq!(
        next_event(&mut rx).await,
        HostPublisherEvent::OwnerChoice {
            handle: notice.handle,
            choice: HostOwnerChoice::Approved,
        }
    );
    assert_eq!(
        asking.await.unwrap().unwrap(),
        HostChoice::Approved {
            request_id: REQUEST.into(),
            exposure: notice.handle,
        }
    );

    if !launch_failed {
        owner.stop(notice.handle).await.unwrap();
    }
    assert!(
        rx.try_recv().is_err(),
        "withdrawal closed before relay acknowledgement"
    );
    release_pong.send(()).unwrap();
    assert_eq!(
        next_event(&mut rx).await,
        HostPublisherEvent::Closed {
            handle: notice.handle,
            state: if launch_failed {
                HostOperationState::Unavailable
            } else {
                HostOperationState::Stopped
            },
        }
    );
    peer.await.unwrap();
}

#[tokio::test]
async fn unavailable_transport_is_a_choice_for_the_same_request() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base: url::Url = format!("ws://{}/ws", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    let peer = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut runtime = accept_async(stream).await.unwrap();
        next_json(&mut runtime).await;
        runtime
            .send(Message::Close(Some(CloseFrame {
                code: CloseCode::Policy,
                reason: "Unavailable".into(),
            })))
            .await
            .unwrap();
    });
    let runtime = HostRuntime::new(base, "runtime".into(), "runtime-proof".into());
    assert_eq!(
        runtime.request_access(request()).await.unwrap(),
        HostChoice::Unavailable {
            request_id: REQUEST.into()
        }
    );
    peer.await.unwrap();
}

#[test]
fn access_contract_uses_exact_json_names_and_choices() {
    let request = request();
    assert_eq!(
        serde_json::to_value(&request).unwrap(),
        json!({"host":"workstation","targetSessionId":SESSION,"requestId":REQUEST,
            "operation":{"kind":"connect","port":5173}})
    );
    let mut unknown = serde_json::to_value(request).unwrap();
    unknown["approval_seconds"] = json!(1);
    assert!(serde_json::from_value::<HostAccessRequest>(unknown).is_err());
    for choice in [
        HostChoice::Approved {
            request_id: REQUEST.into(),
            exposure: Uuid::parse_str(HANDLE).unwrap(),
        },
        HostChoice::Declined {
            request_id: REQUEST.into(),
        },
        HostChoice::Expired {
            request_id: REQUEST.into(),
        },
        HostChoice::Unavailable {
            request_id: REQUEST.into(),
        },
    ] {
        let wire = serde_json::to_value(&choice).unwrap();
        assert_eq!(serde_json::from_value::<HostChoice>(wire).unwrap(), choice);
    }
}
