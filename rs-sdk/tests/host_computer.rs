//! Offline computer-use surface tests: the wire resource, the observe client
//! mode against an in-process relay fixture, and the `--computer-stdio` share
//! worker against a fixture cua-driver that reports the clamp it observed.
use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::host_access::{
    ComputerObserve, ComputerRequest, ComputerScope, ComputerVerb, HostRuntime, Resource,
};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    process::Command,
    time::timeout,
};
use tokio_tungstenite::{accept_hdr_async, tungstenite::Message};
use url::Url;
use uuid::Uuid;

const BIN: &str = env!("CARGO_BIN_EXE_hyper-proxy");
const BEARER: &str = "runtime-key";
const PROOF: &str = "runtime-proof";
const EXPOSURE: &str = "beb1354b-18d8-47d1-9717-a822b15ab66a";

fn round_trip<T: Serialize + DeserializeOwned>(wire: Value) -> T {
    let value = serde_json::from_value::<T>(wire.clone()).unwrap();
    assert_eq!(serde_json::to_value(&value).unwrap(), wire);
    value
}

fn computer() -> Value {
    json!({
        "kind": "computer",
        "verbs": ["get_window_state", "list_windows", "list_apps", "verify_state"],
        "scope": "desktop",
        "duration_seconds": 300,
        "max_actions": 3,
        "screenshots": true,
    })
}

#[test]
fn computer_resource_wire_defaults_and_exact_fields() {
    round_trip::<Resource>(computer());
    // Screenshots default off; every other field is explicit.
    let minimal: Resource = serde_json::from_value(
        json!({"kind":"computer","verbs":["list_apps"],"scope":"window",
            "duration_seconds":1,"max_actions":1}),
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(minimal).unwrap(),
        json!({"kind":"computer","verbs":["list_apps"],"scope":"window",
            "duration_seconds":1,"max_actions":1,"screenshots":false})
    );
    // Deny unknown fields and mistyped values.
    for invalid in [
        json!({"kind":"computer","verbs":["click"],"scope":"desktop","duration_seconds":30,"max_actions":1}),
        json!({"kind":"computer","verbs":["list_apps"],"scope":"display","duration_seconds":30,"max_actions":1}),
        json!({"kind":"computer","verbs":["list_apps"],"scope":"desktop","duration_seconds":0,"max_actions":1}),
        json!({"kind":"computer","verbs":["list_apps"],"scope":"desktop","max_actions":1}),
        json!({"kind":"computer","verbs":["list_apps"],"scope":"desktop","duration_seconds":30}),
        json!({"kind":"computer","verbs":["list_apps"],"scope":"desktop","duration_seconds":30,"max_actions":0}),
        json!({"kind":"computer","verbs":["list_apps"],"scope":"desktop","duration_seconds":30,"max_actions":1,"screenshots":"no"}),
        json!({"kind":"computer","verbs":["list_apps"],"scope":"desktop","duration_seconds":30,"max_actions":1,"cwd":"/tmp"}),
        json!({"kind":"computer","verbs":"list_apps","scope":"desktop","duration_seconds":30,"max_actions":1}),
    ] {
        let outcome = serde_json::from_value::<Resource>(invalid.clone());
        assert!(outcome.is_err(), "{invalid}");
    }
    // The resource rides the owner command unchanged.
    round_trip::<hypercli_sdk::host_access::wire::OwnerCommand>(json!({
        "type":"publish","publisher":EXPOSURE,"agent":EXPOSURE,"operation":computer()
    }));
    // The claim lookup is exact and kind-tagged.
    round_trip::<hypercli_sdk::host_access::wire::Lookup>(json!({
        "request_id":EXPOSURE,"exposure":EXPOSURE,"kind":"computer"
    }));
    let request = ComputerRequest {
        exposure: Uuid::parse_str(EXPOSURE).unwrap(),
    };
    let id = Uuid::new_v4();
    assert_eq!(
        request.lookup(id),
        round_trip::<hypercli_sdk::host_access::wire::Lookup>(json!({
            "request_id":id.to_string(),"exposure":EXPOSURE,"kind":"computer"
        }))
    );
    assert!(serde_json::from_value::<ComputerRequest>(json!({"exposure":"not-a-uuid"})).is_err());
    assert!(
        serde_json::from_value::<ComputerRequest>(json!({"exposure":EXPOSURE,"verb":"x"})).is_err()
    );
}

/// A fixture cua-driver: answers `manifest` with the contract-floor shape and
/// `mcp` with line-delimited JSON-RPC that reports the exact clamp it saw.
fn fixture_driver(dir: &std::path::Path) -> std::path::PathBuf {
    let path = dir.join("cua-driver-fixture.py");
    std::fs::write(
        &path,
        r#"#!/usr/bin/env python3
import json, sys

if sys.argv[1:2] == ["manifest"]:
    print(json.dumps({
        "schema_version": "1",
        "binary_version": "0.78.1-fixture",
        "binary_path": sys.argv[0],
        "features": {"wayland_native": False, "portal_input": False, "portal_capture": False},
        "mcp_invocation": {"command": sys.argv[0], "args": ["mcp", "--legacy-mcp"]},
        "subcommands": [{"name": "mcp", "description": "fixture", "args": []}],
    }))
    sys.exit(0)

import os
clamp = {
    "permission_mode": os.environ.get("CUA_DRIVER_PERMISSION_MODE"),
    "telemetry": os.environ.get("CUA_DRIVER_RS_TELEMETRY_ENABLED"),
    "manifest": os.environ.get("CUA_DRIVER_CAPABILITY_MANIFEST_FILE"),
    "manifest_approved": os.environ.get("CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED"),
    "text_only": "--text-only" in sys.argv,
    "argv": sys.argv[1:],
}
if clamp["manifest"]:
    with open(clamp["manifest"]) as handle:
        clamp["manifest_text"] = handle.read()
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    if request.get("method") == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {},
                  "serverInfo": {"name": "fixture-driver", "version": "0"}}
    else:
        params = request.get("params", {})
        result = {
            "content": [{"type": "text", "text": "fixture observation"}],
            "structuredContent": {"fixture": True, "tool": params.get("name"),
                                  "arguments": params.get("arguments"), "clamp": clamp},
            "isError": False,
        }
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
"#,
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755));
    }
    path
}

/// Drive one `--computer-stdio` worker end to end against the fixture driver.
#[tokio::test]
async fn computer_worker_clamps_and_serves_the_carriage() {
    let dir = tempfile::tempdir().unwrap();
    let driver = fixture_driver(dir.path());
    let operation = computer();
    let resource: Resource = serde_json::from_value(operation.clone()).unwrap();

    let mut child = Command::new(BIN)
        .arg("--computer-stdio")
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HYPER_CUA_DRIVER", &driver)
        .env("TMPDIR", dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let bytes = serde_json::to_vec(&resource).unwrap();
    stdin.write_u32(bytes.len() as u32).await.unwrap();
    stdin.write_all(&bytes).await.unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let ready = timeout(Duration::from_secs(20), stdout.read_u8())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ready, 1, "worker did not report readiness");

    // Rendezvous record: port + token + parent proof + deadline.
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let token = Uuid::new_v4();
    let parent_proof = Uuid::new_v4();
    let mut record = [0u8; 42];
    record[..2].copy_from_slice(&listener.local_addr().unwrap().port().to_be_bytes());
    record[2..18].copy_from_slice(token.as_bytes());
    record[18..34].copy_from_slice(parent_proof.as_bytes());
    let deadline = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
        + 60_000;
    record[34..].copy_from_slice(&deadline.to_be_bytes());
    stdin.write_all(&record).await.unwrap();

    let (stream, _) = listener.accept().await.unwrap();
    let mut stream = stream;
    let mut proof = [0u8; 16];
    stream.read_exact(&mut proof).await.unwrap();
    assert_eq!(proof, *token.as_bytes());
    stream.write_all(parent_proof.as_bytes()).await.unwrap();

    // The worker wraps its side as a raw WebSocket client (no HTTP
    // handshake on the rendezvous lane); play the raw server side.
    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
        stream,
        tokio_tungstenite::tungstenite::protocol::Role::Server,
        Some(
            tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
                .max_frame_size(Some(65536))
                .max_message_size(Some(65536)),
        ),
    )
    .await;
    // One carriage request: 4-byte BE length + JSON, chunked below 64 KiB.
    let request = json!({"id":1,"verb":"list_apps","arguments":{}});
    let body = serde_json::to_vec(&request).unwrap();
    let mut frame = (body.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(&body);
    ws.send(Message::binary(frame.clone())).await.unwrap();
    let reply = timeout(Duration::from_secs(20), async {
        loop {
            match ws.next().await.unwrap().unwrap() {
                Message::Binary(bytes) => break bytes,
                Message::Ping(_) | Message::Pong(_) => (),
                other => panic!("unexpected worker frame {other:?}"),
            }
        }
    })
    .await
    .unwrap();
    let message = decode_carriage(&reply);
    assert_eq!(message["id"], 1);
    assert_eq!(message["ok"], true);
    let structured = &message["result"]["structuredContent"];
    assert_eq!(structured["tool"], "list_apps");
    assert_eq!(structured["arguments"], json!({}));

    // The clamp the driver actually observed (this grant allows screenshots,
    // so the driver is not launched --text-only).
    let clamp = &structured["clamp"];
    assert_eq!(clamp["permission_mode"], "bounded");
    assert_eq!(clamp["telemetry"], "0");
    assert_eq!(clamp["manifest_approved"], "1");
    assert_eq!(clamp["text_only"], false);
    assert_eq!(clamp["argv"], json!(["mcp", "--legacy-mcp", "--direct"]));
    let manifest = clamp["manifest_text"].as_str().unwrap();
    assert!(manifest.contains("version: 3"), "{manifest}");
    assert!(manifest.contains("expires_after: 300s"), "{manifest}");
    assert!(manifest.contains("idle_timeout: 300s"), "{manifest}");
    assert!(manifest.contains("display: true"), "{manifest}");
    for tool in [
        "get_window_state",
        "list_windows",
        "list_apps",
        "verify_state",
    ] {
        assert!(manifest.contains(tool), "{manifest}");
    }
    assert!(!manifest.contains("click"), "{manifest}");

    // A verb outside the grant is refused without reaching the driver.
    let request = json!({"id":2,"verb":"click","arguments":{}});
    let refused = send_and_receive(&mut ws, &request).await;
    assert_eq!(refused["id"], 2);
    assert_eq!(refused["ok"], false);
    assert!(refused["error"]["code"].is_string());

    // The action budget: 3 actions granted, 1 spent, so 2 more succeed and
    // the fourth is refused by the worker, not the driver.
    for id in 3..=4 {
        let reply = send_and_receive(
            &mut ws,
            &json!({"id":id,"verb":"list_windows","arguments":{}}),
        )
        .await;
        assert_eq!(reply["ok"], true, "{reply}");
    }
    let exhausted = send_and_receive(
        &mut ws,
        &json!({"id":5,"verb":"list_windows","arguments":{}}),
    )
    .await;
    assert_eq!(exhausted["ok"], false);
    assert_eq!(exhausted["error"]["code"], "action_budget_exhausted");

    // Screenshots are refused while the grant's flag is off (fixture op has
    // it on, so request one explicitly on a screenshots-off worker below).
    drop(ws);
    drop(stdin);
    let output = timeout(Duration::from_secs(20), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
}

async fn send_and_receive(
    ws: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    request: &Value,
) -> Value {
    let body = serde_json::to_vec(request).unwrap();
    let mut frame = (body.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(&body);
    ws.send(Message::binary(frame)).await.unwrap();
    timeout(Duration::from_secs(20), async {
        loop {
            match ws.next().await.unwrap().unwrap() {
                Message::Binary(bytes) => break decode_carriage(&bytes),
                Message::Ping(_) | Message::Pong(_) => (),
                other => panic!("unexpected worker frame {other:?}"),
            }
        }
    })
    .await
    .unwrap()
}

fn decode_carriage(bytes: &[u8]) -> Value {
    assert!(bytes.len() > 4, "carriage reply too short: {bytes:?}");
    let length = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    assert_eq!(bytes.len(), length + 4, "carriage reply length mismatch");
    serde_json::from_slice(&bytes[4..]).unwrap()
}

/// Screenshots off by default: the driver runs `--text-only` and an
/// explicit screenshot request is refused before the driver.
#[tokio::test]
async fn computer_worker_refuses_screenshots_when_not_granted() {
    let dir = tempfile::tempdir().unwrap();
    let driver = fixture_driver(dir.path());
    let resource: Resource = serde_json::from_value(json!({
        "kind":"computer","verbs":["get_window_state"],"scope":"window",
        "duration_seconds":30,"max_actions":8
    }))
    .unwrap();

    let mut child = Command::new(BIN)
        .arg("--computer-stdio")
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HYPER_CUA_DRIVER", &driver)
        .env("TMPDIR", dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let bytes = serde_json::to_vec(&resource).unwrap();
    stdin.write_u32(bytes.len() as u32).await.unwrap();
    stdin.write_all(&bytes).await.unwrap();
    let mut stdout = child.stdout.take().unwrap();
    assert_eq!(
        timeout(Duration::from_secs(20), stdout.read_u8())
            .await
            .unwrap()
            .unwrap(),
        1
    );

    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let token = Uuid::new_v4();
    let parent_proof = Uuid::new_v4();
    let mut record = [0u8; 42];
    record[..2].copy_from_slice(&listener.local_addr().unwrap().port().to_be_bytes());
    record[2..18].copy_from_slice(token.as_bytes());
    record[18..34].copy_from_slice(parent_proof.as_bytes());
    let deadline = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
        + 60_000;
    record[34..].copy_from_slice(&deadline.to_be_bytes());
    stdin.write_all(&record).await.unwrap();
    let (stream, _) = listener.accept().await.unwrap();
    let mut stream = stream;
    let mut proof = [0u8; 16];
    stream.read_exact(&mut proof).await.unwrap();
    stream.write_all(parent_proof.as_bytes()).await.unwrap();
    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
        stream,
        tokio_tungstenite::tungstenite::protocol::Role::Server,
        Some(
            tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
                .max_frame_size(Some(65536))
                .max_message_size(Some(65536)),
        ),
    )
    .await;

    let refusal = send_and_receive(
        &mut ws,
        &json!({"id":1,"verb":"get_window_state",
                "arguments":{"pid":12,"window_id":3,"include_screenshot":true}}),
    )
    .await;
    assert_eq!(refusal["ok"], false);
    assert_eq!(refusal["error"]["code"], "screenshots_not_granted");
    // A plain window observation still reaches the driver, text-only.
    let reply = send_and_receive(
        &mut ws,
        &json!({"id":2,"verb":"get_window_state","arguments":{"pid":12,"window_id":3}}),
    )
    .await;
    assert_eq!(reply["ok"], true);
    assert_eq!(
        reply["result"]["structuredContent"]["clamp"]["text_only"],
        true
    );
    drop(ws);
    drop(stdin);
    let output = timeout(Duration::from_secs(20), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
}

/// The driver must be resolved and verified before the worker reports ready;
/// an absent driver is an honest error, not a silent worker.
#[tokio::test]
async fn computer_worker_fails_honestly_without_a_driver() {
    let resource: Resource = serde_json::from_value(json!({
        "kind":"computer","verbs":["list_apps"],"scope":"desktop",
        "duration_seconds":30,"max_actions":1
    }))
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let mut child = Command::new(BIN)
        .arg("--computer-stdio")
        .env_clear()
        .env("PATH", dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let bytes = serde_json::to_vec(&resource).unwrap();
    stdin.write_u32(bytes.len() as u32).await.unwrap();
    stdin.write_all(&bytes).await.unwrap();
    let output = timeout(Duration::from_secs(20), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("cua-driver"), "{stderr}");
}

/// The one-shot observe client mode: claim, pair, observe, JSON on stdout.
#[tokio::test]
async fn computer_client_mode_observes_once_and_exits() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let exposure = Uuid::new_v4().to_string();
    let claimed_exposure = exposure.clone();
    let operation = json!({"kind":"computer","verbs":["list_windows"],"scope":"desktop",
        "duration_seconds":30,"max_actions":1,"screenshots":false});
    let fixture = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut control = accept_hdr_async(
            stream,
            |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                assert_eq!(
                    request.uri().path(),
                    "/ws/hosts/control",
                    "unexpected relay path"
                );
                Ok(response)
            },
        )
        .await
        .unwrap();
        let hello = next_json(&mut control).await;
        assert_eq!(hello["role"], "runtime");
        assert_eq!(hello["bearer"], BEARER);
        assert_eq!(hello["proof"], PROOF);
        assert_eq!(hello["kind"], "computer");
        assert_eq!(
            hello["exposure"],
            json!(claimed_exposure.parse::<Uuid>().unwrap())
        );
        send_json(
            &mut control,
            json!({"type":"approved","operation":operation}),
        )
        .await;
        let opened = next_json(&mut control).await;
        assert_eq!(opened["type"], "open");
        send_json(
            &mut control,
            json!({"type":"open","client_id":opened["client_id"],"ticket":"computer-ticket"}),
        )
        .await;

        let (stream, _) = listener.accept().await.unwrap();
        let mut leg = tokio_tungstenite::accept_hdr_async(
            stream,
            |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                assert_eq!(request.uri().path(), "/ws/hosts/streams");
                Ok(response)
            },
        )
        .await
        .unwrap();
        let paired = next_json(&mut leg).await;
        assert_eq!(paired["ticket"], "computer-ticket");
        leg.send(Message::text("ready")).await.unwrap();
        // Answer one carriage request with a structured observation.
        while let Some(Ok(message)) = leg.next().await {
            if let Message::Binary(bytes) = message {
                let length = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
                let request: Value = serde_json::from_slice(&bytes[4..4 + length]).unwrap();
                let reply = json!({"id":request["id"],"ok":true,
                    "result":{"isError":false,
                        "structuredContent":{"windows":[{"pid":42,"window_id":7}]}},
                        "content":[{"type":"text","text":"observed"}]});
                let body = serde_json::to_vec(&reply).unwrap();
                let mut frame = (body.len() as u32).to_be_bytes().to_vec();
                frame.extend_from_slice(&body);
                leg.send(Message::binary(frame)).await.unwrap();
                break;
            }
        }
    });
    let output = Command::new(BIN)
        .args(["computer", &exposure, "--verb", "list_windows"])
        .env("HYPER_AGENTS_API_KEY", BEARER)
        .env("HYPER_HOST_RUNTIME_PROOF", PROOF)
        .env("HYPER_ACP_WS_URL", format!("ws://127.0.0.1:{port}/ws"))
        .output()
        .await
        .unwrap();
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], true);
    assert_eq!(
        reply["result"]["structuredContent"]["windows"],
        json!([{"pid":42,"window_id":7}])
    );
    fixture.await.unwrap();
}

#[tokio::test]
async fn computer_client_mode_requires_granted_credentials() {
    for mode in [
        vec!["computer", EXPOSURE],
        vec!["computer", EXPOSURE, "--verb", "list_windows"],
    ] {
        let output = Command::new(BIN)
            .args(&mode)
            .env_remove("HYPER_AGENTS_API_KEY")
            .env_remove("HYPER_HOST_RUNTIME_PROOF")
            .env_remove("HYPER_ACP_WS_URL")
            .output()
            .await
            .unwrap();
        assert_eq!(output.status.code(), Some(1), "{mode:?}: {output:?}");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("Hosted runtime required"),
            "{mode:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[tokio::test]
async fn computer_verb_is_reserved_and_the_publication_form_parses() {
    let agent = Uuid::new_v4().to_string();
    // A host handle equal to the verb is rejected loudly.
    let result = Command::new(BIN)
        .args(["computer", &agent, "connect", "5173"])
        .output()
        .await
        .unwrap();
    assert!(!result.status.success());
    let stderr = String::from_utf8_lossy(&result.stderr);
    assert!(stderr.contains("reserved"), "{stderr}");
    let result = Command::new(BIN)
        .args(["serve", "computer"])
        .output()
        .await
        .unwrap();
    let stderr = String::from_utf8_lossy(&result.stderr);
    assert!(stderr.contains("reserved"), "{stderr}");
    // Malformed computer publications are usage errors before any dial.
    for args in [
        vec![
            "workstation".to_string(),
            agent.clone(),
            "computer".to_string(),
            "--scope".to_string(),
            "bogus".to_string(),
        ],
        vec![
            "workstation".to_string(),
            agent.clone(),
            "computer".to_string(),
            "--verbs".to_string(),
            "click".to_string(),
        ],
        vec![
            "workstation".to_string(),
            agent.clone(),
            "computer".to_string(),
            "--verbs".to_string(),
            "list_apps,list_apps".to_string(),
            "--max-actions".to_string(),
            "1".to_string(),
        ],
        vec![
            "workstation".to_string(),
            agent.clone(),
            "computer".to_string(),
            "--verbs".to_string(),
            "".to_string(),
            "--max-actions".to_string(),
            "1".to_string(),
        ],
        vec![
            "workstation".to_string(),
            agent.clone(),
            "computer".to_string(),
            "--duration".to_string(),
            "301".to_string(),
        ],
        vec![
            "workstation".to_string(),
            agent.clone(),
            "computer".to_string(),
        ],
    ] {
        let result = Command::new(BIN).args(&args).output().await.unwrap();
        assert!(!result.status.success(), "{args:?}");
        let stderr = String::from_utf8_lossy(&result.stderr);
        assert!(stderr.contains("hyper-proxy"), "{args:?}: {stderr}");
    }
    // An unknown observe verb in the client mode is a usage error.
    let result = Command::new(BIN)
        .args(["computer", EXPOSURE, "--verb", "click"])
        .env("HYPER_AGENTS_API_KEY", BEARER)
        .env("HYPER_HOST_RUNTIME_PROOF", PROOF)
        .env("HYPER_ACP_WS_URL", "ws://127.0.0.1:1/ws")
        .output()
        .await
        .unwrap();
    assert_eq!(result.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&result.stderr).contains("verb"),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

async fn next_json(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
) -> Value {
    loop {
        match socket.next().await.unwrap().unwrap() {
            Message::Text(text) => {
                let frame: Value = serde_json::from_str(&text).unwrap();
                if frame["type"] == "ping" {
                    send_json(socket, json!({"type": "pong"})).await;
                } else {
                    return frame;
                }
            }
            other => panic!("expected JSON control frame, got {other:?}"),
        }
    }
}

async fn send_json(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    value: Value,
) {
    socket.send(Message::text(value.to_string())).await.unwrap();
}

/// The typed consumer surface: the paired stream speaks the endpoint-owned
/// carriage and returns the driver's result verbatim.
#[tokio::test]
async fn computer_observe_speaks_the_carriage_and_surfaces_refusals() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let exposure = Uuid::new_v4();
    let operation = json!({"kind":"computer","verbs":["list_windows","get_window_state"],
        "scope":"desktop","duration_seconds":30,"max_actions":2,"screenshots":false});
    let fixture = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut control = tokio_tungstenite::accept_async(stream).await.unwrap();
        let hello = next_json(&mut control).await;
        assert_eq!(hello["kind"], "computer");
        send_json(
            &mut control,
            json!({"type":"approved","operation":operation}),
        )
        .await;
        let opened = next_json(&mut control).await;
        send_json(
            &mut control,
            json!({"type":"open","client_id":opened["client_id"],
            "ticket":"computer-ticket"}),
        )
        .await;
        let (stream, _) = listener.accept().await.unwrap();
        let mut leg = tokio_tungstenite::accept_async(stream).await.unwrap();
        let paired = next_json(&mut leg).await;
        assert_eq!(paired["ticket"], "computer-ticket");
        leg.send(Message::text("ready")).await.unwrap();
        // Two requests on one stream, second one a structured refusal.
        for (id, ok) in [(1, true), (2, false)] {
            while let Some(Ok(message)) = leg.next().await {
                if let Message::Binary(bytes) = message {
                    let length =
                        u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
                    let request: Value = serde_json::from_slice(&bytes[4..4 + length]).unwrap();
                    assert_eq!(request["id"], id);
                    let reply = if ok {
                        json!({"id":id,"ok":true,"result":{"isError":false,"structuredContent":{"n":id}}})
                    } else {
                        json!({"id":id,"ok":false,"result":{"isError":true,
                            "structuredContent":{"error":{"code":"outside_manifest","message":"refused"}}}})
                    };
                    let body = serde_json::to_vec(&reply).unwrap();
                    // Split the reply across two chunks to exercise buffering.
                    let mut frame = (body.len() as u32).to_be_bytes().to_vec();
                    frame.extend_from_slice(&body);
                    let split = frame.len() / 2;
                    leg.send(Message::binary(frame[..split].to_vec()))
                        .await
                        .unwrap();
                    leg.send(Message::binary(frame[split..].to_vec()))
                        .await
                        .unwrap();
                    break;
                }
            }
        }
    });
    let runtime = HostRuntime::new(
        Url::parse(&format!("ws://127.0.0.1:{port}/ws")).unwrap(),
        BEARER.into(),
        PROOF.into(),
    );
    let mut observe: ComputerObserve = timeout(
        Duration::from_secs(20),
        runtime.computer(ComputerRequest { exposure }),
    )
    .await
    .unwrap()
    .unwrap();
    let first = timeout(
        Duration::from_secs(20),
        observe.observe(ComputerVerb::ListWindows, &json!({})),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(first["ok"], true);
    assert_eq!(first["result"]["structuredContent"]["n"], 1);
    let refusal = timeout(
        Duration::from_secs(20),
        observe.observe(
            ComputerVerb::GetWindowState,
            &json!({"pid":42,"window_id":7}),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(refusal["ok"], false);
    assert_eq!(
        refusal["result"]["structuredContent"]["error"]["code"],
        "outside_manifest"
    );
    fixture.await.unwrap();
}
