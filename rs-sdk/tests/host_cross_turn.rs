//! Real opposite-language endpoints. The Node peer imports the packed npm export.
use hypercli_sdk::host_access::*;
use serde_json::{json, Value};
use std::{io::ErrorKind, num::NonZeroU16, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::Command,
    time::timeout,
};
use uuid::Uuid;

const AGENT: &str = "470a6379-999d-4108-98ce-4016e4c34cf6";

async fn cross(rust_publishes: bool) {
    let service = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let witness = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = NonZeroU16::new(service.local_addr().unwrap().port()).unwrap();
    let host = if rust_publishes {
        "cross-rust"
    } else {
        "cross-node"
    };
    let base = std::env::var("HOST_TEST_WS").unwrap().parse().unwrap();
    let python = std::env::var("HOST_TEST_PYTHON").unwrap();
    let argv = vec![python.clone(), "-c".into(),
        "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read()+b'\\0'); sys.stderr.buffer.write(bytes([255,0])); sys.exit(17)".into()];
    let running = vec![python, "-c".into(), format!(
        "import socket,time; s=socket.create_connection(('127.0.0.1',{})); s.sendall(b'R'); time.sleep(25)",
        witness.local_addr().unwrap().port())];
    let mut setup =
        json!({"agent":AGENT, "host":host,"port":port,"argv":argv,"runningArgv":running});
    let tcp = tokio::spawn(async move {
        let (mut client, _) = service.accept().await.unwrap();
        let mut bytes = vec![];
        client.read_to_end(&mut bytes).await.unwrap();
        assert_eq!(bytes, [0, 255, 1]);
        client.write_all(&[255, 0, 9]).await.unwrap();
        client.shutdown().await.unwrap();
        let (mut active, _) = service.accept().await.unwrap();
        active.write_all(b"T").await.unwrap();
        active
    });
    let witness = tokio::spawn(async move {
        let (mut s, _) = witness.accept().await.unwrap();
        assert_eq!(s.read_u8().await.unwrap(), b'R');
        s
    });

    let mut node = Command::new("node")
        .arg(std::env::var_os("HOST_TEST_NODE_PEER").unwrap())
        .arg(if rust_publishes {
            "runtime"
        } else {
            "publisher"
        })
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = node.stdin.take().unwrap();
    if rust_publishes {
        let owner = HostPublisher::register(base, "test-owner".into(), host)
            .await
            .unwrap();
        let agent = Uuid::parse_str(AGENT).unwrap();
        let exec = |argv, piped_stdin| Resource::Exec {
            argv,
            cwd: None,
            piped_stdin,
            timeout_seconds: NonZeroU16::new(30).unwrap(),
        };
        let _port = owner
            .publish(agent, Resource::Connect { port })
            .await
            .unwrap();
        let success = owner.publish(agent, exec(argv, true)).await.unwrap();
        let active = owner.publish(agent, exec(running, false)).await.unwrap();
        setup["success"] = json!(success.id);
        setup["running"] = json!(active.id);
        stdin
            .write_all(format!("{setup}\n").as_bytes())
            .await
            .unwrap();
        let _started = witness.await.unwrap();
        let mut target = tcp.await.unwrap();
        drop(owner); // Deliberate control loss, not an acknowledged withdrawal.
        eof(&mut target).await;
    } else {
        stdin
            .write_all(format!("{setup}\n").as_bytes())
            .await
            .unwrap();
        let mut lines = BufReader::new(node.stdout.take().unwrap()).lines();
        let ids: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        let runtime = HostRuntime::new(base, "test-runtime".into(), "test-proof".into());
        let req = ConnectRequest {
            host: host.into(),
            port,
            local_port: None,
        };
        let forward = runtime.connect(req.clone()).await.unwrap();
        let mut stream = TcpStream::connect(forward.address).await.unwrap();
        stream.write_all(&[0, 255, 1]).await.unwrap();
        stream.shutdown().await.unwrap();
        let mut bytes = vec![];
        stream.read_to_end(&mut bytes).await.unwrap();
        assert_eq!(bytes, [255, 0, 9]);
        let success = ExecRequest {
            exposure: serde_json::from_value(ids["success"].clone()).unwrap(),
            stdin: Some(Binary(vec![0, 255, 1])),
        };
        assert_eq!(
            runtime.exec(success.clone()).await.unwrap(),
            ExecResult::Exited {
                stdout: Binary(vec![0, 255, 1, 0]),
                stderr: Binary(vec![255, 0]),
                exit: 17
            }
        );
        assert_eq!(
            runtime.exec(success).await.unwrap(),
            ExecResult::Failed(ExecFailure::Unavailable {})
        );
        let mut active = TcpStream::connect(forward.address).await.unwrap();
        assert_eq!(active.read_u8().await.unwrap(), b'T');
        let runtime2 = runtime.clone();
        let running = ExecRequest {
            exposure: serde_json::from_value(ids["running"].clone()).unwrap(),
            stdin: None,
        };
        let call = tokio::spawn(async move { runtime2.exec(running).await });
        let _started = witness.await.unwrap();
        stdin.write_all(b"disconnect\n").await.unwrap();
        assert!(matches!(
            call.await.unwrap(),
            Err(HostError::Transport(_))
        ));
        assert!(matches!(
            forward.closed().await,
            Err(HostError::Transport(_))
        ));
        eof(&mut active).await;
        eof(&mut tcp.await.unwrap()).await;
        assert!(matches!(
            runtime.connect(req).await,
            Err(HostError::Unavailable)
        ));
    }
    drop(stdin);
    assert!(
        node.wait().await.unwrap().success(),
        "packed Node peer failed"
    );
}

async fn eof(stream: &mut TcpStream) {
    match stream.read(&mut [0]).await {
        Ok(0) => (),
        Err(e)
            if matches!(
                e.kind(),
                ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
            ) =>
        {
            ()
        }
        other => panic!("expected closed TCP stream, got {other:?}"),
    }
}

#[tokio::test]
#[ignore = "tools/run_host_relay_turn.py --fixture --sdk cross"]
async fn rust_publisher_packed_node_runtime() {
    timeout(Duration::from_secs(30), cross(true)).await.unwrap();
}

#[tokio::test]
#[ignore = "tools/run_host_relay_turn.py --fixture --sdk cross"]
async fn packed_node_publisher_rust_runtime() {
    timeout(Duration::from_secs(30), cross(false))
        .await
        .unwrap();
}
