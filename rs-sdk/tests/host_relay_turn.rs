//! tools/run_host_relay_turn.py selects the public wire fixture or the mono
//! product relay. The SDK, host child processes and TCP endpoints are real in both.
use hypercli_sdk::host_access::*;
use std::{net::Ipv4Addr, num::NonZeroU16, path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use url::Url;
use uuid::Uuid;

const AGENT: &str = "470a6379-999d-4108-98ce-4016e4c34cf6";

async fn register_publisher(
    base: Url,
    name: &str,
    helper: bool,
) -> Result<HostPublisher, HostError> {
    if helper {
        HostPublisher::register_with_helper(
            base,
            "test-owner".into(),
            name,
            None,
            env!("CARGO_BIN_EXE_hyper-proxy").into(),
        )
        .await
    } else {
        HostPublisher::register(base, "test-owner".into(), name).await
    }
}

#[tokio::test]
#[ignore = "requires local host relay with test principals"]
async fn packaged_helper_connect_exec_and_revocation() {
    timeout(Duration::from_secs(60), turns(true))
        .await
        .expect("helper turn timed out");
    timeout(Duration::from_secs(20), disconnect(true))
        .await
        .expect("helper disconnect timed out");
}

async fn assert_forward_closed(forward: Forward) {
    // Join the task that owns this listener. Another listener can reuse its address immediately.
    assert!(matches!(
        forward.closed().await,
        Err(HostError::Transport(_))
    ));
}

async fn assert_stream_closed(socket: &mut TcpStream) {
    // Closing a live socket can deliver FIN or reset, depending on the OS.
    match timeout(Duration::from_secs(2), socket.read(&mut [0]))
        .await
        .unwrap()
    {
        Ok(0) => (),
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
            ) =>
        {
            ()
        }
        other => panic!("expected closed stream, got {other:?}"),
    }
}

#[tokio::test]
#[ignore = "requires product host relay with test principals (HOST_TEST_WS)"]
async fn control_disconnect_is_not_a_stop_receipt() {
    timeout(Duration::from_secs(15), disconnect(false))
        .await
        .expect("disconnect turn timed out");
}

async fn disconnect(helper: bool) {
    let base: Url = std::env::var("HOST_TEST_WS").unwrap().parse().unwrap();
    let agent = Uuid::parse_str(AGENT).unwrap();
    let name = if helper {
        "helper-disconnect"
    } else {
        "disconnect-test"
    };
    let rt = HostRuntime::new(base.clone(), "test-runtime".into(), "test-proof".into());
    let register = || register_publisher(base.clone(), name, helper);
    let owner = register().await.unwrap();
    let service = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = NonZeroU16::new(service.local_addr().unwrap().port()).unwrap();
    let req = ConnectRequest {
        host: name.into(),
        port,
        local_port: None,
    };
    let _tcp = owner
        .publish(agent, Resource::Connect { port })
        .await
        .unwrap();
    let forward = rt.connect(req.clone()).await.unwrap();
    let mut local = TcpStream::connect(forward.address).await.unwrap();
    let (mut peer, _) = service.accept().await.unwrap();
    peer.write_all(b"T").await.unwrap();
    assert_eq!(local.read_u8().await.unwrap(), b'T');

    let started = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let command = Resource::Exec {
        argv: vec![std::env::var("HOST_TEST_PYTHON").unwrap(), "-c".into(),
            format!("import socket,time; s=socket.create_connection(('127.0.0.1',{})); s.sendall(b'R'); time.sleep(20)",started.local_addr().unwrap().port())],
        cwd:None, piped_stdin:false,timeout_seconds:NonZeroU16::new(25).unwrap()
    };
    let running = owner.publish(agent, command.clone()).await.unwrap();
    let idle = owner.publish(agent, command).await.unwrap();
    let by_id = |exposure| ExecRequest {
        exposure,
        stdin: None,
    };
    let call = by_id(running.id);
    let runtime = rt.clone();
    let exec = tokio::spawn(async move { runtime.exec(call).await });
    let (mut witness, _) = started.accept().await.unwrap();
    assert_eq!(witness.read_u8().await.unwrap(), b'R');

    // Drop the control owner while all publication handles are still live.
    // No withdraw frame, remote PID inspection, or acknowledgement.
    drop(owner);
    let old_id = forward.id;
    assert_forward_closed(forward).await;
    assert!(matches!(
        exec.await.unwrap(),
        Err(HostError::Transport(_)) | Ok(ExecResult::Failed(ExecFailure::Unknown {}))
    ));
    assert_stream_closed(&mut witness).await;
    assert_stream_closed(&mut local).await;
    assert_stream_closed(&mut peer).await;
    assert!(matches!(
        rt.connect(req.clone()).await,
        Err(HostError::Unavailable)
    ));
    let unavailable = ExecResult::Failed(ExecFailure::Unavailable {});
    assert_eq!(rt.exec(by_id(idle.id)).await.unwrap(), unavailable);

    let replacement = register().await.unwrap();
    assert!(matches!(
        rt.connect(req.clone()).await,
        Err(HostError::Unavailable)
    ));
    assert_eq!(rt.exec(by_id(idle.id)).await.unwrap(), unavailable);
    let fresh = replacement
        .publish(agent, Resource::Connect { port })
        .await
        .unwrap();
    let new_forward = rt.connect(req).await.unwrap();
    assert_ne!(new_forward.id, old_id);
    let mut local = TcpStream::connect(new_forward.address).await.unwrap();
    let (mut peer, _) = service.accept().await.unwrap();
    peer.write_all(b"N").await.unwrap();
    assert_eq!(local.read_u8().await.unwrap(), b'N');
    fresh.close().await.unwrap();
}

#[tokio::test]
#[ignore = "requires product host relay with test principals (HOST_TEST_WS)"]
async fn real_sdk_turns_without_desktop_or_cli() {
    timeout(Duration::from_secs(30), turns(false))
        .await
        .expect("turn timed out");
}

async fn turns(helper: bool) {
    let base = Url::parse(&std::env::var("HOST_TEST_WS").unwrap()).unwrap();
    let agent = Uuid::parse_str(AGENT).unwrap();
    let name = if helper {
        "helper-test"
    } else {
        "portable-test"
    };
    let rt = |key: &'static str| HostRuntime::new(base.clone(), key.into(), "test-proof".into());
    let intended = rt("test-runtime");
    let foreign = rt("test-foreign");
    let sibling = rt("test-sibling");
    let register = || register_publisher(base.clone(), name, helper);
    let owner = register().await.unwrap();
    let service = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = NonZeroU16::new(service.local_addr().unwrap().port()).unwrap();
    let req = ConnectRequest {
        host: name.into(),
        port,
        local_port: None,
    };
    assert!(matches!(
        intended.connect(req.clone()).await,
        Err(HostError::Unavailable)
    ));
    let port_resource = Resource::Connect { port };
    let tcp_offer = owner.publish(agent, port_resource.clone()).await.unwrap();
    assert!(matches!(
        owner.publish(agent, port_resource.clone()).await,
        Err(HostError::Unavailable)
    ));
    for outsider in [&foreign, &sibling] {
        assert!(matches!(
            outsider.connect(req.clone()).await,
            Err(HostError::Unavailable)
        ));
    }
    let host_io = tokio::spawn(async {
        let (mut client, _) = service.accept().await.unwrap();
        let mut buf = vec![];
        client.read_to_end(&mut buf).await.unwrap();
        assert_eq!(buf, [0, 255, 1]);
        client.write_all(&[255, 0, 9]).await.unwrap();
        client.shutdown().await.unwrap();
        service
    });
    // Let the forward bind atomically; a port released before the relay claim can be reused.
    let forward = intended.connect(req.clone()).await.unwrap();
    assert_eq!(forward.address.ip(), Ipv4Addr::LOCALHOST);
    assert_ne!(forward.address.port(), 0);
    let mut local = TcpStream::connect(forward.address).await.unwrap();
    local.write_all(&[0, 255, 1]).await.unwrap();
    local.shutdown().await.unwrap();
    let mut reply = vec![];
    local.read_to_end(&mut reply).await.unwrap();
    assert_eq!(reply, [255, 0, 9]);
    let service = host_io.await.unwrap();
    let exec = |exposure| ExecRequest {
        exposure,
        stdin: Some(Binary(vec![0, 255])),
    };
    let unavailable = ExecResult::Failed(ExecFailure::Unavailable {});
    assert_eq!(
        intended.exec(exec(Uuid::new_v4())).await.unwrap(),
        unavailable
    );
    let python = PathBuf::from(
        std::env::var_os("HOST_TEST_PYTHON")
            .expect("absolute Python executable for the literal argv fixture"),
    );
    assert!(python.is_absolute());
    let cwd = tempfile::tempdir().unwrap();
    let program = r#"import os,sys
assert sys.argv[1:] == ['', '--flag', 'two words']
assert sys.stdin.buffer.read() == bytes([0,255])
open('ran','ab').write(b'1')
sys.stdout.buffer.write(bytes([0,255,1]))
sys.stderr.buffer.write(bytes([255,0,2]))
sys.exit(7)"#;
    let resource = Resource::Exec {
        argv: vec![
            python.to_str().unwrap(),
            "-c",
            program,
            "",
            "--flag",
            "two words",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect(),
        cwd: Some(cwd.path().display().to_string()),
        timeout_seconds: NonZeroU16::new(4).unwrap(),
        piped_stdin: true,
    };
    assert_eq!(
        intended
            .exec_named(name, resource.clone(), Some(Binary(vec![0, 255])))
            .await
            .unwrap(),
        unavailable
    );
    let publication = owner.publish(agent, resource.clone()).await.unwrap();
    let id = publication.id;
    for outsider in [&sibling, &foreign] {
        assert_eq!(outsider.exec(exec(id)).await.unwrap(), unavailable);
    }
    assert!(!cwd.path().join("ran").exists());
    assert_eq!(
        intended.exec(exec(id)).await.unwrap(),
        ExecResult::Exited {
            stdout: Binary(vec![0, 255, 1]),
            stderr: Binary(vec![255, 0, 2]),
            exit: 7
        }
    );
    assert_eq!(intended.exec(exec(id)).await.unwrap(), unavailable);
    publication.close().await.unwrap();
    assert_eq!(
        intended
            .exec_named(name, resource.clone(), None)
            .await
            .unwrap(),
        unavailable
    );
    assert_eq!(std::fs::read(cwd.path().join("ran")).unwrap(), b"1");
    let idle = owner.publish(agent, resource).await.unwrap();
    let revoked = idle.id;
    idle.close().await.unwrap();
    assert_eq!(intended.exec(exec(revoked)).await.unwrap(), unavailable);
    assert_eq!(std::fs::read(cwd.path().join("ran")).unwrap(), b"1");
    // Both exec closures left the same listener usable. Leave its second stream active.
    let mut local = TcpStream::connect(forward.address).await.unwrap();
    let (mut peer, _) = service.accept().await.unwrap();
    local.write_all(b"X").await.unwrap();
    assert_eq!(peer.read_u8().await.unwrap(), b'X');
    tcp_offer.close().await.unwrap();
    assert_forward_closed(forward).await;
    assert_stream_closed(&mut peer).await;
    assert_stream_closed(&mut local).await;
    assert!(matches!(
        intended.connect(req.clone()).await,
        Err(HostError::Unavailable)
    ));
    let idle_offer = owner.publish(agent, port_resource.clone()).await.unwrap();
    let idle_listener = intended.connect(req.clone()).await.unwrap();
    idle_offer.close().await.unwrap();
    assert_forward_closed(idle_listener).await;
    assert!(matches!(
        intended.connect(req.clone()).await,
        Err(HostError::Unavailable)
    ));

    // A claim consumes its offer even if the requested local port is busy.
    // Compare the platform's bind error: the SDK must never substitute another port.
    let reserved = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let busy = reserved.local_addr().unwrap();
    let expected = TcpListener::bind(busy).await.unwrap_err();
    assert_eq!(expected.kind(), std::io::ErrorKind::AddrInUse);
    let busy_offer = owner.publish(agent, port_resource).await.unwrap();
    match intended
        .connect(ConnectRequest {
            local_port: NonZeroU16::new(busy.port()),
            ..req
        })
        .await
    {
        Err(HostError::Transport(message)) => assert_eq!(message, expected.to_string()),
        Err(error) => panic!("unexpected busy-port error: {error}"),
        Ok(other) => panic!("requested {busy}, unexpectedly bound {}", other.address),
    }
    busy_offer.close().await.unwrap();

    audit_exec(&owner, &intended, agent, name, python.to_str().unwrap()).await;
}

async fn audit_exec(
    owner: &HostPublisher,
    rt: &HostRuntime,
    agent: Uuid,
    name: &str,
    python: &str,
) {
    let exec = |script: &str, cwd: Option<String>, piped, seconds| Resource::Exec {
        argv: vec![python.into(), "-c".into(), script.into()],
        cwd,
        piped_stdin: piped,
        timeout_seconds: NonZeroU16::new(seconds).unwrap(),
    };
    // Test host-side executable search as well as native argument quoting.
    // The test runner prepends the interpreter directory to the publisher PATH.
    let path = std::path::Path::new(python);
    let bare = if cfg!(windows) {
        path.file_stem()
    } else {
        path.file_name()
    }
    .unwrap()
    .to_str()
    .unwrap();
    let literal = r#"space "quote" & | ; %VAR% $(unused) trailing\"#;
    let mut op = exec(
        "import os,sys; os.write(1,sys.argv[1].encode()); sys.exit(7)",
        None,
        false,
        4,
    );
    if let Resource::Exec { argv, .. } = &mut op {
        argv[0] = bare.to_owned();
        argv.push(literal.to_owned());
    }
    let offer = owner.publish(agent, op.clone()).await.unwrap();
    assert_eq!(
        rt.exec_named(name, op, None).await.unwrap(),
        ExecResult::Exited {
            exit: 7,
            stdout: Binary(literal.as_bytes().to_vec()),
            stderr: Binary(vec![]),
        }
    );
    offer.close().await.unwrap();
    #[cfg(windows)]
    for shim in ["not-a-direct-program.cmd", "not-a-direct-program.bat"] {
        let mut op = exec("", None, false, 3);
        if let Resource::Exec { argv, .. } = &mut op {
            argv[0] = shim.into();
        }
        assert!(owner.publish(agent, op).await.is_err());
    }
    let (left, right) = tokio::try_join!(
        owner.publish(agent, exec("raise SystemExit(4)", None, false, 3)),
        owner.publish(agent, exec("raise SystemExit(5)", None, false, 3))
    )
    .unwrap();
    assert_ne!(left.id, right.id);
    left.close().await.unwrap();
    assert!(matches!(
        rt.exec(ExecRequest {
            exposure: right.id,
            stdin: None
        })
        .await
        .unwrap(),
        ExecResult::Exited { exit: 5, .. }
    ));
    right.close().await.unwrap();
    for cwd in [None, Some(".".to_owned())] {
        let operation = exec("import sys; sys.exit(7)", cwd, false, 3);
        let offer = owner.publish(agent, operation.clone()).await.unwrap();
        let mut different = operation.clone();
        if let Resource::Exec { cwd, .. } = &mut different {
            *cwd = Some("unpublished-directory".into());
        }
        assert_eq!(
            rt.exec_named(name, different, None).await.unwrap(),
            ExecResult::Failed(ExecFailure::Unavailable {})
        );
        assert_eq!(
            rt.exec(ExecRequest {
                exposure: offer.id,
                stdin: Some(Binary(vec![]))
            })
            .await
            .unwrap(),
            ExecResult::Failed(ExecFailure::Unavailable {})
        );
        assert!(matches!(
            rt.exec_named(name, operation, None).await.unwrap(),
            ExecResult::Exited { exit: 7, .. }
        ));
        offer.close().await.unwrap();
    }
    let operation = exec("import os; os.read(0,1); os.close(0); os.write(1,b'\\xff'); os.write(2,b'\\x00'); os._exit(9)",None,true,4);
    let offer = owner.publish(agent, operation.clone()).await.unwrap();
    assert_eq!(
        rt.exec_named(name, operation, Some(Binary(vec![3; 512 * 1024])))
            .await
            .unwrap(),
        ExecResult::Exited {
            stdout: Binary(vec![255]),
            stderr: Binary(vec![0]),
            exit: 9
        }
    );
    offer.close().await.unwrap();

    for withdraw in [true, false] {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let worker = format!("import socket,time; s=socket.create_connection(('127.0.0.1',{port})); s.sendall(b'W'); time.sleep(20)");
        let script = format!("import subprocess,sys,time; subprocess.Popen([sys.executable,'-c',{worker:?}]); time.sleep(20)");
        let offer = owner
            .publish(
                agent,
                exec(&script, None, false, if withdraw { 10 } else { 2 }),
            )
            .await
            .unwrap();
        let exposure = offer.id;
        let runtime = rt.clone();
        let task = tokio::spawn(async move {
            runtime
                .exec(ExecRequest {
                    exposure,
                    stdin: None,
                })
                .await
        });
        let (mut worker, _) = listener.accept().await.unwrap();
        assert_eq!(worker.read_u8().await.unwrap(), b'W');
        if withdraw {
            offer.close().await.unwrap();
            assert!(!matches!(
                task.await.unwrap(),
                Ok(ExecResult::Exited { .. })
            ));
        } else {
            assert_eq!(
                task.await.unwrap().unwrap(),
                ExecResult::Failed(ExecFailure::TimedOut {})
            );
            offer.close().await.unwrap();
        }
        // The worker alone owns this socket, so killing only its parent cannot pass.
        assert_stream_closed(&mut worker).await;
    }
}

#[tokio::test]
#[ignore = "requires local host relay with test principals"]
async fn standalone_owner_eof_closes_running_share() {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let ws: Url = std::env::var("HOST_TEST_WS").unwrap().parse().unwrap();
    let mut api = ws.clone();
    api.set_scheme("http").unwrap();
    api.set_path("/agents");
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let script = format!("import socket,time; s=socket.create_connection(('127.0.0.1',{})); s.sendall(b'S'); time.sleep(20)", listener.local_addr().unwrap().port());
    let mut owner = tokio::process::Command::new(env!("CARGO_BIN_EXE_hyper-proxy"))
        .args([
            "standalone-test",
            AGENT,
            "exec",
            "--",
            &std::env::var("HOST_TEST_PYTHON").unwrap(),
            "-c",
            &script,
        ])
        .env("HYPER_AGENTS_API_BASE", api.as_str())
        .env("HYPER_API_KEY", "test-owner")
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    timeout(Duration::from_secs(10), async {
        let mut lines = BufReader::new(owner.stdout.take().unwrap()).lines();
        let id = Uuid::parse_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert!(timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err());
        let rt = HostRuntime::new(ws, "test-runtime".into(), "test-proof".into());
        let call = tokio::spawn(async move {
            rt.exec(ExecRequest {
                exposure: id,
                stdin: None,
            })
            .await
        });
        let (mut witness, _) = listener.accept().await.unwrap();
        assert_eq!(witness.read_u8().await.unwrap(), b'S');
        // Kill just the publisher. No orderly withdrawal: only pipe EOF and socket loss.
        owner.kill().await.unwrap();
        assert_stream_closed(&mut witness).await;
        assert!(!matches!(
            call.await.unwrap(),
            Ok(ExecResult::Exited { .. })
        ));
    })
    .await
    .expect("standalone share did not terminate");
}

#[tokio::test]
#[ignore = "requires local host relay with test principals"]
async fn missing_helper_withdraws_only_its_offer_without_an_inline_fallback() {
    let ws: Url = std::env::var("HOST_TEST_WS").unwrap().parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let owner = HostPublisher::register_with_helper(
        ws.clone(),
        "test-owner".into(),
        "missing-worker",
        None,
        dir.path().join("absent"),
    )
    .await
    .unwrap();
    let port = NonZeroU16::new(2222).unwrap();
    assert!(owner
        .publish(Uuid::parse_str(AGENT).unwrap(), Resource::Connect { port })
        .await
        .is_err());
    let rt = HostRuntime::new(ws, "test-runtime".into(), "test-proof".into());
    assert!(matches!(
        rt.connect(ConnectRequest {
            host: "missing-worker".into(),
            port,
            local_port: None
        })
        .await,
        Err(HostError::Unavailable)
    ));
}

#[tokio::test]
#[ignore = "requires local host relay with test principals"]
async fn unexpected_worker_exit_closes_only_its_command_tree() {
    let ws: Url = std::env::var("HOST_TEST_WS").unwrap().parse().unwrap();
    let name = "worker-exit";
    let owner = register_publisher(ws.clone(), name, true).await.unwrap();
    let rt = HostRuntime::new(ws, "test-runtime".into(), "test-proof".into());
    let witness = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = witness.local_addr().unwrap().port();
    let service = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let service_port = NonZeroU16::new(service.local_addr().unwrap().port()).unwrap();
    let agent = Uuid::parse_str(AGENT).unwrap();
    let survivor = owner
        .publish(agent, Resource::Connect { port: service_port })
        .await
        .unwrap();
    let descendant = format!("import socket,time; s=socket.create_connection(('127.0.0.1',{port})); s.sendall(b'C'); time.sleep(20)");
    // The test child knows its own parent, not a process discovered by global name.
    let program = format!("import os,socket,subprocess,sys,time; s=socket.create_connection(('127.0.0.1',{port})); s.sendall(os.getppid().to_bytes(4,'big')); subprocess.Popen([sys.executable,'-c',{descendant:?}]); time.sleep(20)");
    let grant = owner
        .publish(
            agent,
            Resource::Exec {
                argv: vec![
                    std::env::var("HOST_TEST_PYTHON").unwrap(),
                    "-c".into(),
                    program,
                ],
                cwd: None,
                timeout_seconds: NonZeroU16::new(25).unwrap(),
                piped_stdin: false,
            },
        )
        .await
        .unwrap();
    timeout(Duration::from_secs(10), async {
        let runtime = rt.clone();
        let id = grant.id;
        let call = tokio::spawn(async move {
            runtime
                .exec(ExecRequest {
                    exposure: id,
                    stdin: None,
                })
                .await
        });
        let (mut child, _) = witness.accept().await.unwrap();
        let worker_pid = child.read_u32().await.unwrap();
        let (mut grandchild, _) = witness.accept().await.unwrap();
        assert_eq!(grandchild.read_u8().await.unwrap(), b'C');
        #[cfg(unix)]
        assert_eq!(unsafe { libc::kill(worker_pid as i32, libc::SIGKILL) }, 0);
        #[cfg(windows)]
        unsafe {
            use windows_sys::Win32::{
                Foundation::CloseHandle,
                System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE},
            };
            let handle = OpenProcess(PROCESS_TERMINATE, 0, worker_pid);
            assert!(!handle.is_null());
            assert_ne!(TerminateProcess(handle, 1), 0);
            CloseHandle(handle);
        }
        assert_stream_closed(&mut child).await;
        assert_stream_closed(&mut grandchild).await;
        assert!(!matches!(
            call.await.unwrap(),
            Ok(ExecResult::Exited { .. })
        ));
        let forward = rt
            .connect(ConnectRequest {
                host: name.into(),
                port: service_port,
                local_port: None,
            })
            .await
            .unwrap();
        let mut local = TcpStream::connect(forward.address).await.unwrap();
        let (mut peer, _) = service.accept().await.unwrap();
        peer.write_all(b"S").await.unwrap();
        assert_eq!(local.read_u8().await.unwrap(), b'S');
        survivor.close().await.unwrap();
    })
    .await
    .expect("worker exit was not isolated");
}
