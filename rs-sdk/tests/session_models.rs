use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::{AcpError, ClientConfig, HyperCliClient, SessionModelError};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};
use tokio_tungstenite::{
    accept_hdr_async, tungstenite::handshake::server::Request, tungstenite::Message,
    WebSocketStream,
};

const S: &str = "11111111-1111-4111-8111-111111111111";
const A: &str = "22222222-2222-4222-8222-222222222222";
const N: &str = "native:opaque";
const NEW: &str = "provider/model:exact";
type Socket = WebSocketStream<TcpStream>;

fn catalog(current: &str) -> Value {
    json!({"configOptions":[{"type":"select","category":"model","id":"opaque/config",
        "name":"Model","currentValue":current,"options":[{"group":"g","name":"Group",
        "options":[{"value":"old","name":"Old"},{"value":NEW,"name":"Display"}]}]}]})
}

fn detail(room: bool, current: &str) -> Value {
    let mut row = json!({"id":S,"meta":{},"participants":[
        {"kind":"agent","participant_id":A,"internal_session_id":N,"native_config":catalog(current)}]});
    if room {
        row["meta"]["room"] = json!({"kind":"room"});
        row["participants"].as_array_mut().unwrap().insert(
            0,
            json!({"kind":"agent","participant_id":"other","internal_session_id":"elsewhere"}),
        );
    }
    row
}

async fn get(listener: &TcpListener, suffix: &str, body: Value) {
    let mut stream = BufReader::new(listener.accept().await.unwrap().0);
    let mut headers = String::new();
    while !headers.ends_with("\r\n\r\n") {
        assert_ne!(stream.read_line(&mut headers).await.unwrap(), 0);
    }
    assert!(headers.starts_with(&format!("GET /agents/sessions/{S}{suffix} HTTP/1.1\r\n")));
    assert!(headers
        .to_lowercase()
        .contains("\r\nauthorization: bearer fixture\r\n"));
    let body = body.to_string();
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await.unwrap();
}

async fn request(ws: &mut Socket, method: &str) -> Value {
    let frame: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(frame["method"], method);
    frame
}

async fn send(ws: &mut Socket, frame: Value) {
    ws.send(Message::text(frame.to_string())).await.unwrap();
}

async fn reply(ws: &mut Socket, req: Value, result: Value) {
    send(ws, json!({"jsonrpc":"2.0","id":req["id"],"result":result})).await;
}

async fn notice(ws: &mut Socket, id: &str, options: Value) {
    send(
        ws,
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":id,
        "update":{"sessionUpdate":"config_option_update","configOptions":options}}}),
    )
    .await;
}

#[expect(clippy::result_large_err, reason = "tungstenite handshake callback")]
async fn open(listener: &TcpListener, room: bool, setup: Value) -> Socket {
    get(listener, "", detail(room, "old")).await;
    get(
        listener,
        &format!("/setup?agent_id={A}"),
        json!({"session_id":S,"agent_id":A,"setup":setup}),
    )
    .await;
    let mut ws = accept_hdr_async(
        listener.accept().await.unwrap().0,
        |req: &Request, response| {
            assert_eq!(req.uri().to_string(), format!("/ws/acp?agent_id={A}"));
            assert_eq!(req.headers()["authorization"], "Bearer fixture");
            Ok(response)
        },
    )
    .await
    .unwrap();
    let init = request(&mut ws, "initialize").await;
    reply(
        &mut ws,
        init,
        json!({"protocolVersion":1,"agentCapabilities":{}}),
    )
    .await;
    ws
}

async fn done(mut ws: Socket) {
    assert!(matches!(
        ws.next().await,
        None | Some(Ok(Message::Close(_)))
    ));
}

fn run<F: std::future::Future<Output = ()>>(test: impl FnOnce(HyperCliClient, TcpListener) -> F) {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let api = HyperCliClient::with_http_builders(
        ClientConfig {
            api_base: format!("{origin}/agents").parse().unwrap(),
            api_key: "fixture".into(),
            timeout: None,
            trace_file: None,
        },
        origin.parse().unwrap(),
        reqwest::blocking::Client::builder().no_proxy(),
        reqwest::Client::builder().no_proxy(),
    )
    .unwrap();
    rt.block_on(async {
        tokio::time::timeout(Duration::from_secs(5), test(api, listener))
            .await
            .unwrap()
    });
}

#[test]
fn identity_is_checked_before_setup_or_dial() {
    run(|api, listener| async move {
        for case in [
            "room",
            "duplicate",
            "unbound",
            "foreign",
            "wrong-agent",
            "ambiguous-dm",
        ] {
            let mut row = detail(false, "old");
            let mut agent = Some(A);
            match case {
                "room" => {
                    row["meta"]["room"] = json!({"kind":"room"});
                    agent = None;
                }
                "duplicate" => {
                    row["meta"]["room"] = json!({"kind":"room"});
                    let duplicate = row["participants"][0].clone();
                    row["participants"].as_array_mut().unwrap().push(duplicate);
                }
                "unbound" => row["participants"][0]["internal_session_id"] = Value::Null,
                "foreign" => row["id"] = json!("foreign"),
                "wrong-agent" => agent = Some("foreign"),
                "ambiguous-dm" => {
                    row = detail(true, "old");
                    row["meta"] = json!({});
                }
                _ => unreachable!(),
            }
            let ((), result) = tokio::join!(
                get(&listener, "", row),
                api.set_session_model(S, agent, NEW)
            );
            assert!(matches!(result, Err(SessionModelError::Binding)), "{case}");
        }
    });
}

#[test]
fn flat_choices_already_current_or_peer_refused() {
    for value in ["old", NEW] {
        run(|api, listener| async move {
            let server = async {
                let mut ws =
                    open(&listener, false, json!({"cwd":"/original","mcpServers":[]})).await;
                let resume = request(&mut ws, "session/resume").await;
                let mut flat = catalog("old");
                flat["configOptions"][0]["options"] =
                    flat["configOptions"][0]["options"][0]["options"].clone();
                reply(&mut ws, resume, flat).await;
                get(&listener, "", detail(false, "old")).await;
                if value == NEW {
                    let set = request(&mut ws, "session/set_config_option").await;
                    send(&mut ws,json!({"jsonrpc":"2.0","id":set["id"],
                        "error":{"code":-32602,"message":"peer declined","data":{"why":"changed"}}})).await;
                }
                done(ws).await;
            };
            let ((), result) = tokio::join!(server, api.set_session_model(S, None, value));
            if value == NEW {
                assert!(
                    matches!(result,Err(SessionModelError::Acp(AcpError::Request {
                    code:Some(-32602), message, data:Some(data), ..
                })) if message=="peer declined" && data["why"]=="changed")
                );
            } else {
                assert_eq!(result.unwrap().current_value, "old");
            }
        });
    }
}

#[test]
fn room_uses_accepted_setup_and_notification_over_delayed_replies() {
    run(|api, listener| async move {
        let server = async {
            let setup = json!({"cwd":"/original","mcpServers":[{"name":"tool","command":"tool","args":[],"env":[]} ]});
            let mut ws = open(&listener, true, setup.clone()).await;
            let resume = request(&mut ws, "session/resume").await;
            assert_eq!(
                resume["params"],
                json!({"sessionId":S,"cwd":"/original","mcpServers":setup["mcpServers"]})
            );
            notice(&mut ws, S, catalog("old")["configOptions"].clone()).await;
            reply(&mut ws, resume, json!({"configOptions":[]})).await;
            get(&listener, "", detail(true, "old")).await;
            let set = request(&mut ws, "session/set_config_option").await;
            assert_eq!(
                set["params"],
                json!({"sessionId":S,"configId":"opaque/config","value":NEW})
            );
            notice(&mut ws, S, catalog(NEW)["configOptions"].clone()).await;
            notice(&mut ws, "foreign", json!([])).await;
            reply(&mut ws, set, catalog("old")).await;
            get(&listener, "", detail(true, NEW)).await;
            done(ws).await;
        };
        let client = async {
            let model = api.discover_session_model(S, Some(A)).await.unwrap();
            assert_eq!(model.catalog().choices[1].value, NEW);
            assert_eq!(model.select(NEW).await.unwrap().current_value, NEW);
        };
        tokio::join!(server, client);
    });
}

#[test]
fn dm_exact_catalog_fallback_and_reply_only_confirmation() {
    run(|api, listener| async move {
        let server = async {
            let mut ws = open(&listener, false, Value::Null).await;
            let list = request(&mut ws, "session/list").await;
            reply(
                &mut ws,
                list,
                json!({"sessions":[{"sessionId":N,"cwd":"/wrong"}],"nextCursor":"more"}),
            )
            .await;
            let list = request(&mut ws, "session/list").await;
            assert_eq!(list["params"]["cursor"], "more");
            reply(
                &mut ws,
                list,
                json!({"sessions":[{"sessionId":S,"cwd":"/existing"}]}),
            )
            .await;
            let resume = request(&mut ws, "session/resume").await;
            assert_eq!(
                resume["params"],
                json!({"sessionId":S,"cwd":"/existing","mcpServers":[]})
            );
            reply(&mut ws, resume, catalog("old")).await;
            get(&listener, "", detail(false, "old")).await;
            let set = request(&mut ws, "session/set_config_option").await;
            reply(&mut ws, set, catalog(NEW)).await;
            get(&listener, "", detail(false, NEW)).await;
            done(ws).await;
        };
        let ((), result) = tokio::join!(server, api.set_session_model(S, None, NEW));
        assert_eq!(result.unwrap().current_value, NEW);
    });
}

#[test]
fn no_mutation_without_original_cwd_fresh_model_exact_choice_or_binding() {
    for case in [
        "cwd",
        "missing",
        "cleared",
        "label",
        "binding",
        "stale",
        "duplicate",
        "ambiguous",
    ] {
        run(|api, listener| async move {
            let server = async {
                let mut ws = open(
                    &listener,
                    true,
                    if case == "cwd" {
                        Value::Null
                    } else {
                        json!({"cwd":"/original","mcpServers":[]})
                    },
                )
                .await;
                if case == "cwd" {
                    let list = request(&mut ws, "session/list").await;
                    reply(&mut ws, list, json!({"sessions":[]})).await;
                } else {
                    let resume = request(&mut ws, "session/resume").await;
                    if case == "cleared" {
                        notice(&mut ws, S, json!([])).await;
                    }
                    let mut response = catalog("old");
                    match case {
                        "missing" => response = json!({}),
                        "duplicate" => {
                            response["configOptions"][0]["options"][0]["options"][0]["value"] =
                                json!(NEW)
                        }
                        "ambiguous" => {
                            let duplicate = response["configOptions"][0].clone();
                            response["configOptions"]
                                .as_array_mut()
                                .unwrap()
                                .push(duplicate);
                        }
                        _ => (),
                    }
                    reply(&mut ws, resume, response).await;
                    if matches!(case, "binding" | "stale") {
                        let mut row = detail(true, if case == "stale" { NEW } else { "old" });
                        if case == "binding" {
                            row["participants"][1]["internal_session_id"] = json!("changed");
                        }
                        get(&listener, "", row).await;
                    }
                }
                done(ws).await;
            };
            let ((), result) = tokio::join!(
                server,
                api.set_session_model(S, Some(A), if case == "label" { "Display" } else { NEW })
            );
            match case {
                "cwd" => assert!(matches!(
                    result,
                    Err(SessionModelError::Acp(AcpError::Unavailable { .. }))
                )),
                "label" | "duplicate" => assert!(matches!(result, Err(SessionModelError::Choice))),
                "binding" | "stale" => assert!(matches!(result, Err(SessionModelError::Changed))),
                _ => assert!(matches!(result, Err(SessionModelError::Unavailable))),
            }
        });
    }
}

#[test]
fn earlier_notification_is_not_a_replacement_resume_catalog() {
    run(|api, listener| async move {
        let server = async {
            let mut ws = open(&listener, false, Value::Null).await;
            let list = request(&mut ws, "session/list").await;
            notice(&mut ws, S, catalog("old")["configOptions"].clone()).await;
            reply(
                &mut ws,
                list,
                json!({"sessions":[{"sessionId":S,"cwd":"/original"}]}),
            )
            .await;
            let resume = request(&mut ws, "session/resume").await;
            reply(&mut ws, resume, json!({})).await;
            done(ws).await;
        };
        let ((), result) = tokio::join!(server, api.set_session_model(S, None, NEW));
        assert!(matches!(result, Err(SessionModelError::Unavailable)));
    });
}

#[test]
fn disconnect_during_set_has_unknown_outcome() {
    run(|api, listener| async move {
        let server = async {
            let mut ws = open(&listener, false, json!({"cwd":"/original","mcpServers":[]})).await;
            let resume = request(&mut ws, "session/resume").await;
            reply(&mut ws, resume, catalog("old")).await;
            get(&listener, "", detail(false, "old")).await;
            request(&mut ws, "session/set_config_option").await;
            ws.close(None).await.unwrap();
        };
        let ((), result) = tokio::join!(server, api.set_session_model(S, None, NEW));
        assert!(matches!(result, Err(SessionModelError::Interrupted(_))));
    });
}

#[test]
fn stale_notification_or_unconfirmed_projection_cannot_report_success() {
    for case in ["notice", "persisted", "rebound"] {
        run(|api, listener| async move {
            let server = async {
                let mut ws =
                    open(&listener, false, json!({"cwd":"/original","mcpServers":[]})).await;
                let resume = request(&mut ws, "session/resume").await;
                reply(&mut ws, resume, catalog("old")).await;
                get(&listener, "", detail(false, "old")).await;
                let set = request(&mut ws, "session/set_config_option").await;
                if case == "notice" {
                    notice(&mut ws, S, catalog("old")["configOptions"].clone()).await;
                }
                reply(&mut ws, set, catalog(NEW)).await;
                let mut row = detail(false, if case == "persisted" { "old" } else { NEW });
                if case == "rebound" {
                    row["participants"][0]["internal_session_id"] = json!("changed");
                }
                get(&listener, "", row).await;
                done(ws).await;
            };
            let ((), result) = tokio::join!(server, api.set_session_model(S, None, NEW));
            assert!(
                matches!(result, Err(SessionModelError::Unconfirmed)),
                "{case}"
            );
        });
    }
}
