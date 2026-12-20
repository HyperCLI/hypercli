//! An embedded publisher, two real owner CLI invocations and the product
//! authenticated relay service. The Agents matrix supplies the private fixture.
use futures_util::{SinkExt, StreamExt};
use hypercli_sdk::host_access::*;
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::Command,
    time::timeout,
};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use uuid::Uuid;

const BIN: &str = env!("CARGO_BIN_EXE_hyper-proxy");

async fn cli(instance: Uuid, args: &[&str], success: bool) -> Vec<u8> {
    let result = Command::new(BIN)
        .args(args)
        .env("HYPER_OWNER_CONTROL_INSTANCE", instance.to_string())
        .output()
        .await
        .unwrap();
    assert_eq!(
        result.status.success(),
        success,
        "owner command status: {}",
        result.status
    );
    result.stdout
}

async fn refused(ws: &str, hello: Value) {
    let (mut client, _) = connect_async(format!("{ws}/hosts/control")).await.unwrap();
    client.send(Message::text(hello.to_string())).await.unwrap();
    assert!(matches!(client.next().await, Some(Ok(Message::Close(_)))));
}

#[tokio::test]
#[ignore = "requires live Agents relay fixture"]
async fn embedded_publisher_and_owner_cli() {
    timeout(Duration::from_secs(90), exercise()).await.unwrap();
}

async fn exercise() {
    let setup: Value =
        serde_json::from_str(&std::env::var("HOST_APPROVAL_FIXTURE").unwrap()).unwrap();
    let base = setup["base"].as_str().unwrap();
    let ws = base.replacen("http", "ws", 1) + "/ws";
    let proof = setup["proof"].as_str().unwrap();
    let runtime = HostRuntime::new(
        ws.parse().unwrap(),
        "hyper_api_runtime".into(),
        proof.to_owned().into(),
    );
    let instance = Uuid::new_v4();
    let (events, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut publisher = HostPublisher::register_with_helper(
        ws.parse().unwrap(),
        "hyper_api_owner".into(),
        "workstation",
        Some(events),
        PathBuf::from(BIN),
    )
    .await
    .unwrap();
    publisher
        .enable_owner_control(OwnerControl::named(instance))
        .unwrap();
    let mut pending = Vec::new();
    let cases: Vec<Value> =
        serde_json::from_reader(std::fs::File::open(setup["cases"].as_str().unwrap()).unwrap())
            .unwrap();
    for (index, case) in cases.iter().enumerate() {
        let ask: HostAccessRequest = serde_json::from_value(case["ask"].clone()).unwrap();
        let task = {
            let runtime = runtime.clone();
            let ask = ask.clone();
            tokio::spawn(async move { runtime.request_access(ask).await })
        };
        let notice = loop {
            if let Some(HostPublisherEvent::Request(notice)) = rx.recv().await {
                break notice;
            }
        };
        let listed: Vec<PendingApproval> =
            serde_json::from_slice(&cli(instance, &["requests"], true).await).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].request_id, notice.request_id);
        assert_eq!(
            listed[0].operation,
            prepare_operation(ask.operation.clone()).unwrap()
        );
        let id = listed[0].id.to_string();
        if index == 6 {
            // Both selected paths are nonexistent. Receipt and CLI review must
            // work without trying to resolve the directory or find the program.
            let mut altered = listed[0].operation.clone();
            if let Resource::Exec { argv, .. } = &mut altered {
                argv.push("unreviewed".into());
            }
            assert!(publisher
                .allow_reviewed(notice.handle, altered)
                .await
                .is_err());
            cli(instance, &["allow", "--request", &id], false).await;
            publisher.decline(notice.handle).await.unwrap();
            assert!(matches!(
                task.await.unwrap().unwrap(),
                HostChoice::Declined { .. }
            ));
            continue;
        }
        if index == 4 {
            let reviewed = listed[0].operation.clone();
            let mut changed = reviewed.clone();
            if let Resource::Exec { argv, .. } = &mut changed {
                argv.push("not shown to owner".into());
            }
            assert!(publisher
                .allow_reviewed(notice.handle, changed)
                .await
                .is_err());
            publisher
                .allow_reviewed(notice.handle, reviewed)
                .await
                .unwrap();
        } else {
            cli(instance, &["allow", "--request", &id], true).await;
        }
        cli(instance, &["allow", "--request", &id], false).await;
        let HostChoice::Approved { exposure, .. } = task.await.unwrap().unwrap() else {
            panic!("approval missing")
        };
        let hello = json!({"role":"runtime","bearer":"hyper_api_runtime","proof":proof,
            "request_id":Uuid::new_v4(),"exposure":exposure,"operation":ask.operation});
        refused(&ws, hello.clone()).await;
        if index >= 4 {
            pending.push(exposure);
            continue;
        } else if index == 3 {
            // Disconnect with an outstanding, otherwise valid approval. Reuse
            // the name, then try the cached approval against its former exposure.
            drop(publisher);
            tokio::task::yield_now().await;
            let (events, new_rx) = tokio::sync::mpsc::unbounded_channel();
            rx = new_rx;
            publisher = loop {
                if let Ok(publisher) = HostPublisher::register_with_helper(
                    ws.parse().unwrap(),
                    "hyper_api_owner".into(),
                    "workstation",
                    Some(events.clone()),
                    PathBuf::from(BIN),
                )
                .await
                {
                    break publisher;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            };
            publisher
                .enable_owner_control_after_shutdown(OwnerControl::named(instance))
                .await
                .unwrap();
            cli(instance, &["allow", "--request", &id], false).await;
            assert!(matches!(
                runtime
                    .exec(ExecRequest {
                        exposure,
                        stdin: None
                    })
                    .await
                    .unwrap(),
                ExecResult::Failed(_)
            ));
        } else if index == 2 {
            publisher.stop(exposure).await.unwrap();
            loop {
                if matches!(rx.recv().await, Some(HostPublisherEvent::Closed { handle, .. }) if handle == exposure)
                {
                    break;
                }
            }
            let Resource::Connect { port } = ask.operation else {
                panic!("expected port")
            };
            assert!(runtime
                .connect(ConnectRequest {
                    host: ask.host,
                    port,
                    local_port: None
                })
                .await
                .is_err());
        } else {
            match ask.operation {
                Resource::Connect { port } => {
                    let forward = runtime
                        .connect(ConnectRequest {
                            host: ask.host,
                            port,
                            local_port: None,
                        })
                        .await
                        .unwrap();
                    let mut stream = TcpStream::connect(forward.address).await.unwrap();
                    stream.write_all(b"abc\0").await.unwrap();
                    let mut bytes = [0; 4];
                    stream.read_exact(&mut bytes).await.unwrap();
                    assert_eq!(&bytes, b"\0cba");
                    drop(forward);
                }
                Resource::Exec { .. } => {
                    let result = runtime
                        .exec(ExecRequest {
                            exposure,
                            stdin: None,
                        })
                        .await
                        .unwrap();
                    assert_eq!(
                        result,
                        ExecResult::Exited {
                            stdout: Binary(b"out\xff".to_vec()),
                            stderr: Binary(b"err\0".to_vec()),
                            exit: 7
                        }
                    );
                }
                // The observe-only slice has no inline consumption beyond the
                // carriage; this approval turn never publishes a computer op.
                Resource::Computer { .. } => unreachable!("no computer publication here"),
            }
        }
        refused(&ws, hello).await;
    }
    assert_eq!(pending.len(), 2);
    let run = |exposure| {
        runtime.exec(ExecRequest {
            exposure,
            stdin: None,
        })
    };
    let (a, b, duplicate) = tokio::join!(run(pending[0]), run(pending[1]), run(pending[0]));
    let ok = ExecResult::Exited {
        stdout: Binary(b"out\xff".to_vec()),
        stderr: Binary(b"err\0".to_vec()),
        exit: 7,
    };
    assert_eq!(b.unwrap(), ok);
    assert_eq!(
        [a.unwrap(), duplicate.unwrap()]
            .iter()
            .filter(|result| **result == ok)
            .count(),
        1
    );
    drop(publisher);
    tokio::task::yield_now().await;
    cli(instance, &["requests"], false).await;
}
