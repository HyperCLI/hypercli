use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::{ClientConfig, DeploymentShellSession, HyperCliClient, HyperCliError};
use mockito::{Matcher, Server};
use secrecy::SecretString;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::{
    handshake::server::{Request, Response},
    Message,
};
use url::Url;

const ID: &str = "11111111-1111-4111-8111-111111111111";
const TICKET: &str = "private-ticket+/=";

fn client(server: &Server, dir: &tempfile::TempDir) -> HyperCliClient {
    let config = ClientConfig {
        api_base: Url::parse(&format!("{}/prefix/agents", server.url())).unwrap(),
        api_key: SecretString::from("fixture-account"),
        trace_file: Some(dir.path().join("trace.jsonl")),
        timeout: Some(Duration::from_secs(3)),
    };
    HyperCliClient::new_with_product_api_base(config, Url::parse(&server.url()).unwrap()).unwrap()
}

fn ticket(listener: &TcpListener, shell: &str) -> Value {
    json!({
        "agent_id": ID, "shell": shell, "token": TICKET,
        "expires_at": "2035-01-01T00:00:00Z",
        "ws_url": format!("ws://{}/product/ws/shell/{ID}", listener.local_addr().unwrap())
    })
}

fn mint(server: &mut Server, shell: &str) -> mockito::Mock {
    server
        .mock(
            "POST",
            format!("/prefix/agents/deployments/{ID}/shell/token").as_str(),
        )
        .match_header("authorization", "Bearer fixture-account")
        .match_body(Matcher::Json(json!({"shell": shell})))
        .expect(1)
}

#[tokio::test]
async fn deployment_shell_preserves_duplex_frames_and_normal_close() {
    let mut server = Server::new_async().await;
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let shell = "/opt/a+b &sh";
    let request = mint(&mut server, shell)
        .with_body(ticket(&listener, shell).to_string())
        .create_async()
        .await;
    let peer = async {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_hdr_async(tcp, |req: &Request, res: Response| {
            assert_eq!(req.uri().path(), format!("/product/ws/shell/{ID}"));
            assert_eq!(
                req.uri().query(),
                Some("token=private-ticket%2B%2F%3D&shell=%2Fopt%2Fa%2Bb+%26sh")
            );
            assert!(!req.headers().contains_key("authorization"));
            Ok(res)
        })
        .await
        .unwrap();
        assert_eq!(
            ws.next().await.unwrap().unwrap(),
            Message::binary(b"\xff\x00\x1b[8;1;2t".to_vec())
        );
        assert_eq!(
            ws.next().await.unwrap().unwrap(),
            Message::text("\x1b[8;24;80t")
        );
        ws.send(Message::Ping(vec![7].into())).await.unwrap();
        assert_eq!(
            ws.next().await.unwrap().unwrap(),
            Message::Pong(vec![7].into())
        );
        ws.send(Message::text("\x1b[32mλ\r\n")).await.unwrap();
        ws.send(Message::binary(vec![255, 0])).await.unwrap();
        ws.close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
            code: 1000.into(),
            reason: "Shell closed".into(),
        }))
        .await
        .unwrap();
        assert!(matches!(
            ws.next().await.unwrap().unwrap(),
            Message::Close(Some(frame)) if u16::from(frame.code) == 1000
        ));
    };
    let user = async {
        let mut session: DeploymentShellSession =
            sdk.deployment_shell(ID, Some(shell)).await.unwrap();
        assert!(session.resize(0, 80).await.is_err());
        assert!(session.resize(24, 4097).await.is_err());
        assert!(session.send(&vec![0; 65537]).await.is_err());
        session.send(b"\xff\x00\x1b[8;1;2t").await.unwrap();
        session.resize(24, 80).await.unwrap();
        assert_eq!(
            session.next_output().await.unwrap().unwrap(),
            "\x1b[32mλ\r\n".as_bytes()
        );
        assert_eq!(session.next_output().await.unwrap().unwrap(), [255, 0]);
        assert!(session.next_output().await.unwrap().is_none());
        assert!(session.send(b"x").await.is_err());
    };
    tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(peer, user) })
        .await
        .unwrap();
    request.assert_async().await;
}

fn safe(error: &HyperCliError) {
    let rendered = format!("{error} {error:?}");
    for private in [
        "fixture-account",
        "private-ticket",
        "private-output",
        "token=",
    ] {
        assert!(!rendered.contains(private));
    }
}

#[tokio::test]
async fn rejects_unbound_or_malformed_tickets_before_dial() {
    let mut server = Server::new_async().await;
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = ticket(&listener, "/bin/bash");
    let url = base["ws_url"].as_str().unwrap();
    let malformed_objects = [
        ("shell", json!("/bin/sh")),
        ("shell", Value::Null),
        ("agent_id", json!("other")),
        ("token", json!(" ")),
        ("expires_at", json!("")),
        ("dry_run", json!(false)),
        ("extra", json!(TICKET)),
        ("ws_url", json!(url.replace("ws://", "http://"))),
        ("ws_url", json!(url.replace("ws://", "ws://user:pass@"))),
        ("ws_url", json!(url.replace("ws://", "ws:/"))),
        ("ws_url", json!(url.replace("/shell/", "/exec/"))),
        ("ws_url", json!(url.replace(ID, "other"))),
        ("ws_url", json!(format!("{url}?token=private-ticket"))),
        ("ws_url", json!(format!("{url}#fragment"))),
        ("ws_url", json!("not a URL")),
    ]
    .into_iter()
    .map(|(field, value)| {
        let mut body = base.clone();
        body[field] = value;
        body.to_string()
    });
    // Every value is valid, so only the wire shape can prevent a dial.
    let positional =
        |ws_url: &str| json!([ID, TICKET, base["expires_at"], ws_url, "/bin/bash"]).to_string();
    let duplicate = format!(r#"{{"token":"{TICKET}",{}"#, &base.to_string()[1..]);
    for body in malformed_objects.chain([
        positional(url),
        positional(&url.replace("/product/", "/agents/")),
        duplicate,
    ]) {
        let mock = mint(&mut server, "/bin/bash")
            .with_body(body)
            .create_async()
            .await;
        tokio::select! {
            result = sdk.deployment_shell(ID, None) => {
                let error = result.err().expect("invalid ticket accepted");
                safe(&error);
                assert!(matches!(error, HyperCliError::InvalidResponse(_)));
            }
            _ = listener.accept() => panic!("dialed with an invalid ticket"),
        }
        mock.assert_async().await;
    }
    assert!(!dir.path().join("trace.jsonl").exists());
}

#[tokio::test]
async fn abnormal_closes_and_transport_loss_are_not_success() {
    let mut server = Server::new_async().await;
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    // 1005 represents a close without a status; 0 simulates transport loss.
    for code in [1008, 1009, 1011, 4400, 4401, 4403, 4404, 4409, 1005, 0] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let request = mint(&mut server, "/bin/bash")
            .with_body(ticket(&listener, "/bin/bash").to_string())
            .create_async()
            .await;
        let peer = async {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            if code == 1005 {
                ws.close(None).await.unwrap();
                assert_eq!(ws.next().await.unwrap().unwrap(), Message::Close(None));
            } else if code != 0 {
                ws.close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
                    code: code.into(),
                    reason: "private-output".into(),
                }))
                .await
                .unwrap();
                assert!(matches!(
                    ws.next().await.unwrap().unwrap(),
                    Message::Close(Some(frame)) if u16::from(frame.code) == code
                ));
            }
        };
        let user = async {
            let mut session = sdk.deployment_shell(ID, None).await.unwrap();
            let error = session.next_output().await.unwrap_err();
            safe(&error);
            assert!(matches!(error, HyperCliError::Transport(_)));
            if code != 0 && code != 1005 {
                assert!(error.to_string().contains(&code.to_string()));
            }
            assert!(session.send(b"x").await.is_err());
            assert!(session.next_output().await.unwrap().is_none());
        };
        tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(peer, user) })
            .await
            .unwrap();
        request.assert_async().await;
    }
}

#[tokio::test]
async fn explicit_close_sends_only_a_close_frame_after_boundary_input() {
    let mut server = Server::new_async().await;
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let request = mint(&mut server, "/bin/bash")
        .with_body(ticket(&listener, "/bin/bash").to_string())
        .create_async()
        .await;
    let peer = async {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
        assert_eq!(
            ws.next().await.unwrap().unwrap(),
            Message::text("\x1b[8;1;4096t")
        );
        assert_eq!(
            ws.next().await.unwrap().unwrap(),
            Message::binary(vec![7; 65536])
        );
        assert!(matches!(ws.next().await, Some(Ok(Message::Close(_)))));
    };
    let user = async {
        let mut session = sdk.deployment_shell(ID, None).await.unwrap();
        session.resize(1, 4096).await.unwrap();
        session.send(&vec![7; 65536]).await.unwrap();
        session.close().await.unwrap();
        session.close().await.unwrap();
        assert!(session.resize(1, 1).await.is_err());
    };
    tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(peer, user) })
        .await
        .unwrap();
    request.assert_async().await;
}

#[tokio::test]
async fn refuses_without_retry_or_credential_disclosure() {
    let mut server = Server::new_async().await;
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    for status in [401, 403, 404, 409, 422, 503] {
        let request = mint(&mut server, "/bin/bash")
            .with_status(status)
            .with_body(TICKET)
            .create_async()
            .await;
        let error = sdk.deployment_shell(ID, None).await.err().unwrap();
        assert_eq!(error.status().unwrap().as_u16(), status as u16);
        safe(&error);
        request.assert_async().await;
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let request = mint(&mut server, "/bin/bash")
        .with_body(ticket(&listener, "/bin/bash").to_string())
        .create_async()
        .await;
    let peer = async {
        let (mut tcp, _) = listener.accept().await.unwrap();
        use tokio::io::AsyncWriteExt;
        tcp.write_all(
            b"HTTP/1.1 403 Forbidden\r\nX-Secret: private-ticket\r\nContent-Length: 0\r\n\r\n",
        )
        .await
        .unwrap();
    };
    let (_, result) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(peer, sdk.deployment_shell(ID, None))
    })
    .await
    .unwrap();
    let error = result.err().unwrap();
    safe(&error);
    assert!(matches!(error, HyperCliError::Transport(_)));
    request.assert_async().await;
    assert!(!dir.path().join("trace.jsonl").exists());
}

#[tokio::test]
async fn stalled_upgrade_times_out_without_reminting() {
    let mut server = Server::new_async().await;
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let request = mint(&mut server, "/bin/bash")
        .with_body(ticket(&listener, "/bin/bash").to_string())
        .create_async()
        .await;
    let connection = sdk.deployment_shell(ID, None);
    tokio::pin!(connection);
    let (_tcp, _) = tokio::select! {
        result = listener.accept() => result.unwrap(),
        _ = &mut connection => panic!("connection finished before upgrade"),
    };
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(11)).await;
    let error = connection.await.err().unwrap();
    safe(&error);
    assert!(matches!(error, HyperCliError::Transport(detail) if detail.contains("timed out")));
    request.assert_async().await;
}

async fn stalled_mint(partial_body: bool, builder_timeout: Option<Duration>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::time::{timeout, Instant};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = Url::parse(&format!("http://{}/agents", listener.local_addr().unwrap())).unwrap();
    let mut builder = reqwest::Client::builder().no_proxy();
    if let Some(limit) = builder_timeout {
        builder = builder.timeout(limit);
    }
    let sdk = HyperCliClient::with_http_builders(
        ClientConfig {
            api_base: base.clone(),
            api_key: SecretString::from("fixture-account"),
            trace_file: None,
            timeout: None,
        },
        base,
        reqwest::blocking::Client::builder().no_proxy(),
        builder,
    )
    .unwrap();
    let started = Instant::now();
    let mint = sdk.deployment_shell(ID, None);
    tokio::pin!(mint);
    let peer = async {
        let (mut tcp, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"}") {
            assert_ne!(tcp.read_buf(&mut request).await.unwrap(), 0);
        }
        assert!(
            request.starts_with(format!("POST /agents/deployments/{ID}/shell/token ").as_bytes())
        );
        if partial_body {
            tcp.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{\"token\":\"private-ticket",
            )
            .await
            .unwrap();
        }
        tcp
    };
    let _peer = tokio::select! {
        tcp = timeout(Duration::from_secs(3), peer) => tcp.unwrap(),
        _ = &mut mint => panic!("mint finished before the request was read"),
    };
    // Advance only after the actual HTTP request is on the wire.
    tokio::time::pause();
    let limit = builder_timeout.unwrap_or(Duration::from_secs(15));
    let error = tokio::select! {
        result = timeout(limit + Duration::from_secs(2), &mut mint) => {
            result.expect("stalled ticket exceeded mint deadline").err().unwrap()
        }
        _ = listener.accept() => panic!("ticket request retried"),
    };
    assert!(started.elapsed() >= limit);
    safe(&error);
    assert!(matches!(error, HyperCliError::Transport(_)));
}

#[tokio::test]
async fn stalled_injected_mint_headers_are_bounded() {
    stalled_mint(false, None).await;
}

#[tokio::test]
async fn stalled_injected_mint_body_is_bounded() {
    stalled_mint(true, None).await;
}

#[tokio::test]
async fn shorter_injected_mint_deadline_is_preserved() {
    stalled_mint(false, Some(Duration::from_secs(1))).await;
}

#[tokio::test]
async fn shorter_injected_body_deadline_is_preserved() {
    stalled_mint(true, Some(Duration::from_secs(1))).await;
}
