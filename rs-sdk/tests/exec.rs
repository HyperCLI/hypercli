//! Public exec contracts against local, synthetic peers.
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::{ClientConfig, ExecDeploymentRequest, HyperCliClient, HyperCliError};
use mockito::{Matcher, Server};
use secrecy::SecretString;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};
use url::Url;

fn client(server: &Server, timeout: Duration) -> HyperCliClient {
    HyperCliClient::with_http_builders(
        ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("fixture"),
            trace_file: None,
            timeout: Some(timeout),
        },
        Url::parse(&server.url()).unwrap(),
        reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(timeout),
        reqwest::Client::builder().no_proxy().timeout(timeout),
    )
    .unwrap()
}

const ARGV: [&str; 6] = ["tool", "", "--", "--json", " a b ", "$x;*"];

async fn agent_peer(server: &mut Server) -> (TcpListener, mockito::Mock) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws/exec/a", listener.local_addr().unwrap());
    let token = server
        .mock("POST", "/agents/deployments/a/exec/token")
        .with_body(
            json!({
                "agent_id": "a",
                "ws_url": url,
                "token": "fixture",
                "expires_at": "2030-01-01T00:00:00Z"
            })
            .to_string(),
        )
        .expect(1)
        .create_async()
        .await;
    (listener, token)
}

#[tokio::test]
async fn agent_exec_distinguishes_omitted_empty_and_binary_stdin() {
    let bytes = [0, 0xff, b'\n', 1].repeat(65_536);
    for stdin in [None, Some(&[][..]), Some(bytes.as_slice())] {
        let mut server = Server::new_async().await;
        let (listener, token) = agent_peer(&mut server).await;
        let sdk = client(&server, Duration::from_secs(5));
        let mut request = ExecDeploymentRequest::new(ARGV);
        request.timeout = 300;
        let mut expected = json!({"command":ARGV,"timeout":300,"dry_run":false});
        if let Some(input) = stdin {
            expected["stdin"] = json!(STANDARD.encode(input));
        }
        let peer = async {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            let message = socket.next().await.unwrap().unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(message.to_text().unwrap()).unwrap(),
                expected
            );
            // Cross the generic timeout and the requested runtime, within the reply allowance.
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(301)).await;
            tokio::time::resume();
            let reply = json!({"event":"agent_exec_result","ok":true,"exit_code":37,"stdout":"x\0","stderr":"y\n\n"});
            socket
                .send(Message::Text(reply.to_string().into()))
                .await
                .unwrap();
            socket.close(None).await.unwrap();
        };
        let run = async {
            match stdin {
                None => sdk.exec_deployment("a", &request).await,
                Some(_) => sdk.exec_deployment_with_stdin("a", &request, stdin).await,
            }
            .unwrap()
        };
        let (result, ()) = tokio::join!(run, peer);
        assert_eq!(result.stdout, "x\0");
        assert_eq!(result.stderr, "y\n\n");
        assert_eq!(result.exit_code, 37);
        token.assert_async().await;
    }
}

#[tokio::test]
async fn agent_exec_does_not_repeat_after_lost_reply() {
    let mut server = Server::new_async().await;
    let (listener, token) = agent_peer(&mut server).await;
    let sdk = client(&server, Duration::from_secs(5));
    let request = ExecDeploymentRequest::new(ARGV);
    let peer = async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = accept_async(stream).await.unwrap();
        assert!(socket.next().await.unwrap().unwrap().is_text());
        socket.close(None).await.unwrap();
    };
    let (result, ()) = tokio::join!(
        sdk.exec_deployment_with_stdin("a", &request, Some(b"data")),
        peer
    );
    assert!(matches!(result, Err(HyperCliError::InvalidResponse(_))));
    token.assert_async().await;
}

#[tokio::test]
async fn agent_exec_rejects_invalid_input_before_mint() {
    let mut server = Server::new_async().await;
    let token = server
        .mock("POST", "/agents/deployments/a/exec/token")
        .expect(0)
        .create_async()
        .await;
    let sdk = client(&server, Duration::from_secs(5));
    let mut request = ExecDeploymentRequest::new(ARGV);
    for (timeout, size) in [(30, 262_145), (0, 0), (301, 0)] {
        request.timeout = timeout;
        let error = sdk
            .exec_deployment_with_stdin("a", &request, Some(&vec![0; size]))
            .await
            .unwrap_err();
        assert!(matches!(error, HyperCliError::InvalidResponse(_)));
    }
    token.assert_async().await;
}

#[test]
fn job_exec_outlasts_short_http_timeout_and_preserves_result() {
    let mut server = Server::new();
    let peer = server
        .mock("POST", "/api/jobs/job-1/exec")
        .match_body(Matcher::Json(json!({"command":ARGV,"timeout":300})))
        .with_chunked_body(|writer| {
            std::thread::sleep(Duration::from_millis(300));
            writer.write_all(
                br#"{"job_id":"job-1","stdout":"x\u0000","stderr":"y\n\n","exit_code":37}"#,
            )
        })
        .expect(1)
        .create();
    let sdk = client(&server, Duration::from_millis(100));
    let result = sdk
        .jobs()
        .exec("job-1", &ARGV.map(String::from), 300)
        .unwrap();
    assert_eq!(result.job_id, "job-1");
    assert_eq!(result.stdout, "x\0");
    assert_eq!(result.stderr, "y\n\n");
    assert_eq!(result.exit_code, 37);
    peer.assert();
}

#[test]
fn job_exec_does_not_repeat_on_service_error() {
    let mut server = Server::new();
    let peer = server
        .mock("POST", "/api/jobs/job-1/exec")
        .with_status(503)
        .expect(1)
        .create();
    let sdk = client(&server, Duration::from_secs(5));
    let error = sdk
        .jobs()
        .exec("job-1", &ARGV.map(String::from), 1)
        .unwrap_err();
    assert_eq!(
        error.status(),
        Some(reqwest::StatusCode::SERVICE_UNAVAILABLE)
    );
    peer.assert();
}
