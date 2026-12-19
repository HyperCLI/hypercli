//! Offline CLI surface tests for the hyper-proxy binary: approve dispatch
//! (new verb, short flag and compat alias), the reserved-verb handle guard,
//! and the agent-side client modes against an in-process relay fixture.
use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::host_access::{
    HostAccessRequest, HostChoice, HostPublisher, HostPublisherEvent, HostRuntime, OwnerControl,
    Resource,
};
use serde_json::{json, Value};
use std::{num::NonZeroU16, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::Command,
    time::timeout,
};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{ErrorResponse, Request, Response},
        Message,
    },
    WebSocketStream,
};
use url::Url;
use uuid::Uuid;

const BIN: &str = env!("CARGO_BIN_EXE_hyper-proxy");
const AGENT: &str = "470a6379-999d-4108-98ce-4016e4c34cf6";
const SESSION: &str = "22222222-2222-4222-8222-222222222222";
const REQUEST: &str = "170c172b-f301-4c71-8590-61ae780efbb6";
const HANDLE: &str = "beb1354b-18d8-47d1-9717-a822b15ab66a";
const BEARER: &str = "runtime-key";
const PROOF: &str = "runtime-proof";

type Socket = WebSocketStream<TcpStream>;

#[allow(clippy::result_large_err)] // the tungstenite handshake callback returns a large error type
fn path_ok(
    expected: &str,
) -> impl Fn(&Request, Response) -> Result<Response, ErrorResponse> + Clone + '_ {
    let expected = expected.to_owned();
    move |request: &Request, response: Response| {
        assert_eq!(
            request.uri().path_and_query().unwrap().as_str(),
            expected,
            "unexpected relay path"
        );
        Ok(response)
    }
}

async fn next_json(socket: &mut Socket) -> Value {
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

async fn send_json(socket: &mut Socket, value: Value) {
    socket.send(Message::text(value.to_string())).await.unwrap();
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

/// One ask/allow turn: an embedded interactive publisher, the local owner
/// control endpoint, and the real binary driving the approval.
async fn approval_turn(form: &[&str]) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base: Url = format!("ws://{}/ws", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    let instance = Uuid::new_v4();
    let peer = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut host = accept_hdr_async(stream, path_ok("/ws/hosts/control"))
            .await
            .unwrap();
        let hello = next_json(&mut host).await;
        assert_eq!(hello["name"], "workstation");
        assert_eq!(hello["role"], "host");
        send_json(&mut host, json!({"type":"advertised","host_proof":"proof"})).await;

        let (stream, _) = listener.accept().await.unwrap();
        let mut ask = accept_hdr_async(stream, path_ok("/ws/hosts/control"))
            .await
            .unwrap();
        let ask_hello = next_json(&mut ask).await;
        assert_eq!(ask_hello["type"], "ask");
        send_json(
            &mut host,
            json!({"type":"request","handle":HANDLE,"request_id":ask_hello["request_id"],
                   "agent":AGENT,"session_id":ask_hello["session_id"],
                   "operation":ask_hello["operation"]}),
        )
        .await;
        // The CLI approval drives the publisher's allow; the relay turns it
        // into the owner choice for both principals.
        let decision = next_json(&mut host).await;
        assert_eq!(decision["type"], "allow");
        assert_eq!(decision["handle"], HANDLE);
        send_json(
            &mut host,
            json!({"type":"choice","handle":HANDLE,"choice":"approved"}),
        )
        .await;
        send_json(
            &mut ask,
            json!({"type":"choice","choice":"approved","request_id":ask_hello["request_id"],
                   "exposure":HANDLE,"approval":decision["approval"],"ttl_ms":300000}),
        )
        .await;
    });

    let (events, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut publisher = HostPublisher::register_with_requests(
        base.clone(),
        "owner".into(),
        "workstation",
        Some(events),
    )
    .await
    .unwrap();
    publisher
        .enable_owner_control(OwnerControl::named(instance))
        .unwrap();
    let runtime = HostRuntime::new(base, "runtime".into(), PROOF.into());
    let asking = tokio::spawn(async move { runtime.request_access(request()).await });

    let HostPublisherEvent::Request(notice) = rx.recv().await.unwrap() else {
        panic!("expected a forwarded request");
    };
    assert_eq!(notice.handle, Uuid::parse_str(HANDLE).unwrap());

    let instance_env = ("HYPER_OWNER_CONTROL_INSTANCE", instance.to_string());
    let listing = Command::new(BIN)
        .arg("requests")
        .env(instance_env.0, &instance_env.1)
        .output()
        .await
        .unwrap();
    assert!(listing.status.success(), "requests failed: {listing:?}");
    let reviews: Value = serde_json::from_slice(&listing.stdout).unwrap();
    assert_eq!(reviews.as_array().unwrap().len(), 1);
    assert_eq!(reviews[0]["request_id"], notice.request_id.to_string());
    let id = reviews[0]["id"].as_str().unwrap().to_owned();

    let mut args: Vec<&str> = form.to_vec();
    args.push(&id);
    let approval = Command::new(BIN)
        .args(&args)
        .env(instance_env.0, instance_env.1)
        .output()
        .await
        .unwrap();
    assert!(approval.status.success(), "{form:?} failed: {approval:?}");
    assert_eq!(String::from_utf8_lossy(&approval.stdout).trim(), "approved");

    assert!(matches!(
        asking.await.unwrap().unwrap(),
        HostChoice::Approved { .. }
    ));
    peer.await.unwrap();
}

#[tokio::test]
async fn approve_verb_short_flag_and_compat_alias_drive_owner_control() {
    timeout(Duration::from_secs(20), approval_turn(&["approve", "-r"]))
        .await
        .unwrap();
    timeout(
        Duration::from_secs(20),
        approval_turn(&["approve", "--request"]),
    )
    .await
    .unwrap();
    timeout(
        Duration::from_secs(20),
        approval_turn(&["allow", "--request"]),
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn allow_has_no_short_flag() {
    let result = Command::new(BIN)
        .args(["allow", "-r", REQUEST])
        .output()
        .await
        .unwrap();
    assert_eq!(result.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&result.stderr).contains("hyper-proxy serve"));
}

#[tokio::test]
async fn reserved_verbs_are_rejected_as_host_handles() {
    let agent = Uuid::new_v4().to_string();
    for verb in [
        "serve", "requests", "approve", "allow", "publish", "connect", "exec", "cdp", "ls",
        "update", "help", "version",
    ] {
        let result = Command::new(BIN)
            .args([verb, &agent, "connect", "5173"])
            .output()
            .await
            .unwrap();
        assert!(
            !result.status.success(),
            "handle '{verb}' was not rejected: {result:?}"
        );
        let stderr = String::from_utf8_lossy(&result.stderr);
        assert!(stderr.contains("reserved"), "{verb}: {stderr}");
        assert!(stderr.contains(verb), "{verb}: {stderr}");
    }
    // A reserved word outside the legacy publish shape is a usage error.
    let result = Command::new(BIN)
        .args(["cdp", "workstation", "9222"])
        .output()
        .await
        .unwrap();
    assert_eq!(result.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&result.stderr).contains("hyper-proxy serve"));

    // The serve mode's handle gets the same guard.
    let result = Command::new(BIN)
        .args(["serve", "connect"])
        .output()
        .await
        .unwrap();
    assert_eq!(result.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&result.stderr);
    assert!(stderr.contains("reserved"), "{stderr}");
    let result = Command::new(BIN)
        .args(["serve", "update"])
        .output()
        .await
        .unwrap();
    assert!(String::from_utf8_lossy(&result.stderr).contains("reserved"));

    // An unreserved handle still reaches the legacy positional parser.
    let result = Command::new(BIN)
        .args(["workstation", &agent, "connect", "not-a-port"])
        .output()
        .await
        .unwrap();
    assert_eq!(result.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&result.stderr);
    assert!(!stderr.contains("reserved"), "{stderr}");
    assert!(stderr.contains("hyper-proxy serve"));
}

#[tokio::test]
async fn client_modes_require_hosted_runtime_credentials() {
    let exposure = Uuid::new_v4().to_string();
    for mode in [
        vec!["exec", exposure.as_str()],
        vec!["connect", "workstation", "5173"],
        vec!["ls"],
    ] {
        let result = Command::new(BIN)
            .args(&mode)
            .env_remove("HYPER_AGENTS_API_KEY")
            .env_remove("HYPER_HOST_RUNTIME_PROOF")
            .env_remove("HYPER_ACP_WS_URL")
            .output()
            .await
            .unwrap();
        assert_eq!(result.status.code(), Some(1), "{mode:?}: {result:?}");
        assert!(
            String::from_utf8_lossy(&result.stderr).contains("Hosted runtime required"),
            "{mode:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );

        let result = Command::new(BIN)
            .args(&mode)
            .env_remove("HYPER_ACP_WS_URL")
            .env("HYPER_AGENTS_API_KEY", BEARER)
            .env("HYPER_HOST_RUNTIME_PROOF", "")
            .output()
            .await
            .unwrap();
        assert_eq!(result.status.code(), Some(1), "{mode:?}: {result:?}");
        assert!(
            String::from_utf8_lossy(&result.stderr).contains("Hosted runtime required"),
            "{mode:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );

        // The credential pair is checked before the relay URL, mirroring
        // host.ts:88-94: a malformed HYPER_ACP_WS_URL must not outrank a
        // missing key or proof.
        let result = Command::new(BIN)
            .args(&mode)
            .env_remove("HYPER_AGENTS_API_KEY")
            .env_remove("HYPER_HOST_RUNTIME_PROOF")
            .env("HYPER_ACP_WS_URL", "not a valid url")
            .output()
            .await
            .unwrap();
        assert_eq!(result.status.code(), Some(1), "{mode:?}: {result:?}");
        assert!(
            String::from_utf8_lossy(&result.stderr).contains("Hosted runtime required"),
            "{mode:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
}

/// Relay fixture for the exec client mode: approves the exact-exec claim,
/// pairs the stream leg and answers the exec byte protocol.
fn exec_relay(
    listener: TcpListener,
    piped: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    exit: i32,
) -> tokio::task::JoinHandle<Vec<u8>> {
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut control = accept_hdr_async(stream, path_ok("/ws/hosts/control"))
            .await
            .unwrap();
        let hello = next_json(&mut control).await;
        assert_eq!(hello["role"], "runtime");
        assert_eq!(hello["bearer"], BEARER);
        assert_eq!(hello["proof"], PROOF);
        assert_eq!(
            hello["kind"],
            if piped { "exec_with_stdin" } else { "exec" }
        );
        send_json(
            &mut control,
            json!({"type":"approved","operation":{"kind":"exec","argv":["/bin/true"],
                   "cwd":"/tmp","timeout":30,"piped_stdin":piped}}),
        )
        .await;
        let opened = next_json(&mut control).await;
        assert_eq!(opened["type"], "open");
        send_json(
            &mut control,
            json!({"type":"open","client_id":opened["client_id"],"ticket":"exec-ticket"}),
        )
        .await;

        let (stream, _) = listener.accept().await.unwrap();
        let mut stream = accept_hdr_async(stream, path_ok("/ws/hosts/streams"))
            .await
            .unwrap();
        let paired = next_json(&mut stream).await;
        assert_eq!(paired["ticket"], "exec-ticket");
        assert_eq!(paired["role"], "runtime");
        stream.send(Message::text("ready")).await.unwrap();

        let mut received = Vec::new();
        loop {
            match stream.next().await.unwrap().unwrap() {
                Message::Binary(bytes) if bytes == b"F".to_vec() => break,
                Message::Binary(bytes) if bytes.first() == Some(&b'I') => {
                    received.extend_from_slice(&bytes[1..]);
                }
                Message::Ping(_) | Message::Pong(_) => (),
                other => panic!("unexpected exec stream frame {other:?}"),
            }
        }
        let mut frame = vec![b'O'];
        frame.extend_from_slice(&stdout);
        stream.send(Message::binary(frame)).await.unwrap();
        let mut frame = vec![b'E'];
        frame.extend_from_slice(&stderr);
        stream.send(Message::binary(frame)).await.unwrap();
        let mut frame = vec![b'X'];
        frame.extend_from_slice(&exit.to_be_bytes());
        stream.send(Message::binary(frame)).await.unwrap();
        received
    })
}

async fn exec_turn(
    flags: &[&str],
    stdin: Option<Vec<u8>>,
    piped: bool,
    exit: i32,
) -> (std::process::Output, Vec<u8>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let exposure = Uuid::new_v4().to_string();
    // The query and fragment belong to the ACP socket, not the host relay.
    let relay = exec_relay(
        listener,
        piped,
        b"out\x00\xff".to_vec(),
        b"err\x00".to_vec(),
        exit,
    );
    let mut command = Command::new(BIN);
    command
        .arg("exec")
        .arg(&exposure)
        .args(flags)
        .env("HYPER_AGENTS_API_KEY", BEARER)
        .env("HYPER_HOST_RUNTIME_PROOF", PROOF)
        .env(
            "HYPER_ACP_WS_URL",
            format!("ws://127.0.0.1:{port}/ws?token=acp-only#attachment"),
        )
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    if let Some(bytes) = stdin {
        let mut pipe = child.stdin.take().unwrap();
        pipe.write_all(&bytes).await.unwrap();
        drop(pipe);
    }
    let output = child.wait_with_output().await.unwrap();
    (output, relay.await.unwrap())
}

#[tokio::test]
async fn exec_client_mode_streams_stdin_and_maps_the_remote_exit() {
    let (output, received) = timeout(
        Duration::from_secs(20),
        exec_turn(&["--stdin"], Some(b"payload\x00\xff".to_vec()), true, 7),
    )
    .await
    .unwrap();
    assert_eq!(received, b"payload\x00\xff");
    assert_eq!(output.status.code(), Some(7));
    assert_eq!(output.stdout, b"out\x00\xff");
    assert_eq!(output.stderr, b"err\x00");

    // A negative remote status is a signal: report 128 + signal.
    let (output, _) = timeout(Duration::from_secs(20), exec_turn(&[], None, false, -15))
        .await
        .unwrap();
    assert_eq!(output.status.code(), Some(143));
}

#[tokio::test]
async fn exec_client_mode_json_shape_matches_the_live_e2e_contract() {
    let (output, _) = timeout(
        Duration::from_secs(20),
        exec_turn(&["--json"], None, false, 7),
    )
    .await
    .unwrap();
    assert_eq!(output.status.code(), Some(7));
    assert!(output.stderr.is_empty());
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        json!({
            "exitCode": 7,
            "stdoutBase64": base64(b"out\x00\xff"),
            "stderrBase64": base64(b"err\x00"),
        })
    );
}

fn base64(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[tokio::test]
async fn exec_stdin_is_bounded_like_the_ts_cli() {
    let exposure = Uuid::new_v4().to_string();
    let mut child = Command::new(BIN)
        .args(["exec", &exposure, "--stdin"])
        .env_remove("HYPER_ACP_WS_URL")
        .env("HYPER_AGENTS_API_KEY", BEARER)
        .env("HYPER_HOST_RUNTIME_PROOF", PROOF)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut pipe = child.stdin.take().unwrap();
    pipe.write_all(&vec![b'x'; 262_145]).await.unwrap();
    drop(pipe);
    let output = child.wait_with_output().await.unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("262144-byte limit"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(unix)]
fn kill(child: &tokio::process::Child, signal: i32) {
    let pid = child.id().expect("child pid");
    unsafe { libc::kill(pid as i32, signal) };
}

/// Relay fixture for the connect client mode: approves the named connect
/// claim, acknowledges the bind, and echoes every paired leg.
fn connect_relay(listener: TcpListener) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut control = accept_hdr_async(stream, path_ok("/ws/hosts/control"))
            .await
            .unwrap();
        let hello = next_json(&mut control).await;
        assert_eq!(hello["role"], "runtime");
        assert_eq!(hello["bearer"], BEARER);
        assert_eq!(hello["proof"], PROOF);
        assert_eq!(hello["name"], "workstation");
        assert_eq!(hello["operation"]["kind"], "connect");
        send_json(
            &mut control,
            json!({"type":"approved","operation":hello["operation"]}),
        )
        .await;
        let ready = next_json(&mut control).await;
        assert_eq!(ready["type"], "ready");

        loop {
            let frame = match control.next().await {
                Some(Ok(Message::Text(text))) => {
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    if frame["type"] == "ping" {
                        send_json(&mut control, json!({"type": "pong"})).await;
                        continue;
                    }
                    frame
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                other => panic!("unexpected connect control frame {other:?}"),
            };
            assert_eq!(frame["type"], "open");
            send_json(
                &mut control,
                json!({"type":"open","client_id":frame["client_id"],"ticket":"connect-ticket"}),
            )
            .await;

            let (stream, _) = listener.accept().await.unwrap();
            let mut leg = accept_hdr_async(stream, path_ok("/ws/hosts/streams"))
                .await
                .unwrap();
            let paired = next_json(&mut leg).await;
            assert_eq!(paired["ticket"], "connect-ticket");
            leg.send(Message::text("ready")).await.unwrap();
            // Echo application bytes; an empty frame is the directional FIN.
            while let Some(Ok(message)) = leg.next().await {
                match message {
                    Message::Binary(bytes) => {
                        let fin = bytes.is_empty();
                        leg.send(Message::binary(bytes)).await.unwrap();
                        if fin {
                            break;
                        }
                    }
                    Message::Ping(_) | Message::Pong(_) => (),
                    _ => break,
                }
            }
        }
    })
}

#[cfg(unix)]
#[tokio::test]
async fn connect_client_mode_forwards_and_exits_130_on_sigint() {
    connect_client_turn(libc::SIGINT, 130).await;
}

#[cfg(unix)]
#[tokio::test]
async fn connect_client_mode_exits_zero_on_sigterm() {
    connect_client_turn(libc::SIGTERM, 0).await;
}

#[cfg(unix)]
async fn connect_client_turn(signal: i32, expected: i32) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let relay = connect_relay(listener);
    let mut child = Command::new(BIN)
        .args(["connect", "workstation", "5173"])
        .env("HYPER_AGENTS_API_KEY", BEARER)
        .env("HYPER_HOST_RUNTIME_PROOF", PROOF)
        .env(
            "HYPER_ACP_WS_URL",
            format!("ws://127.0.0.1:{port}/ws?token=acp-only#attachment"),
        )
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();

    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut address = String::new();
    timeout(Duration::from_secs(10), stdout.read_line(&mut address))
        .await
        .unwrap()
        .unwrap();
    let address = address.trim();
    let mut client = timeout(Duration::from_secs(10), TcpStream::connect(address))
        .await
        .unwrap()
        .unwrap();
    client.write_all(b"two verified").await.unwrap();
    let mut echoed = vec![0u8; 12];
    timeout(Duration::from_secs(10), client.read_exact(&mut echoed))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(echoed, b"two verified");

    kill(&child, signal);
    let status = timeout(Duration::from_secs(10), child.wait())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(status.code(), Some(expected));
    relay.await.unwrap();
}

/// Relay fixture for the ls client mode: answers the control `"list"` hello
/// with the hosts envelope `HostRuntime::list_hosts` consumes.
fn ls_relay(listener: TcpListener, hosts: Value) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut control = accept_hdr_async(stream, path_ok("/ws/hosts/control"))
            .await
            .unwrap();
        let hello = next_json(&mut control).await;
        assert_eq!(hello["role"], "runtime");
        assert_eq!(hello["bearer"], BEARER);
        assert_eq!(hello["proof"], PROOF);
        assert_eq!(hello["type"], "list");
        send_json(&mut control, json!({"type":"hosts","hosts":hosts})).await;
    })
}

#[tokio::test]
async fn ls_client_mode_prints_the_terminal_safe_hosts_envelope() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let relay = ls_relay(
        listener,
        json!([
            {"handle":"workstation","accepts_requests":true},
            {"handle":"wörkstation"}
        ]),
    );
    let output = Command::new(BIN)
        .arg("ls")
        .env("HYPER_AGENTS_API_KEY", BEARER)
        .env("HYPER_HOST_RUNTIME_PROOF", PROOF)
        .env(
            "HYPER_ACP_WS_URL",
            format!("ws://127.0.0.1:{port}/ws?token=acp-only#attachment"),
        )
        .output()
        .await
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    // terminal_safe escapes non-ASCII (so untrusted handles cannot inject C1
    // or bidi controls into a terminal); ASCII handles print verbatim and a
    // missing accepts_request serializes as null.
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "{\"hosts\":[{\"handle\":\"workstation\",\"accepts_requests\":true},{\"handle\":\"w\\u00f6rkstation\",\"accepts_requests\":null}]}"
    );
    relay.await.unwrap();
}
