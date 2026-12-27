use hypercli_sdk::{ClientConfig, CreateDeploymentRequest, HyperCliClient, ManagedRuntime};
use mockito::{Matcher, Server};
use secrecy::SecretString;
use serde_json::{json, Value};
use url::Url;

#[test]
fn session_import_is_a_typed_top_level_deployment_field() {
    use hypercli_sdk::{Deployment, SessionImportPolicy, UpdateDeploymentRequest};

    let mut create = CreateDeploymentRequest::new(ManagedRuntime::Codex);
    assert!(json!(create).get("session_import").is_none());
    assert!(json!(UpdateDeploymentRequest::default())
        .get("session_import")
        .is_none());
    let mut row = json!({"id":"a","state":"RUNNING"});
    let legacy: Deployment = serde_json::from_value(row.clone()).unwrap();
    assert_eq!(legacy.session_import, SessionImportPolicy::All);
    for (mode, wire) in [
        (SessionImportPolicy::All, "all"),
        (SessionImportPolicy::None, "none"),
        (SessionImportPolicy::Hypercli, "hypercli"),
    ] {
        create.session_import = Some(mode);
        assert_eq!(json!(create)["session_import"], wire);
        let patch = UpdateDeploymentRequest {
            session_import: Some(mode),
            ..Default::default()
        };
        assert_eq!(json!(patch), json!({"session_import":wire}));
        row["session_import"] = json!(wire);
        let agent: Deployment = serde_json::from_value(row.clone()).unwrap();
        assert_eq!(agent.session_import, mode);
    }
    row["session_import"] = json!("invalid");
    assert!(serde_json::from_value::<Deployment>(row).is_err());
}

#[test]
fn opt_in_acp_frames_keep_metadata_and_report_permission_abstention() {
    use futures_util::{SinkExt, StreamExt};
    use hypercli_sdk::AcpClient;
    use tokio_tungstenite::{accept_async, tungstenite::Message};
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url=format!("ws://{}",listener.local_addr().unwrap());
        let peer=tokio::spawn(async move {
            let mut socket=accept_async(listener.accept().await.unwrap().0).await.unwrap();
            let request=socket.next().await.unwrap().unwrap();
            let init:Value=serde_json::from_str(request.to_text().unwrap()).unwrap();
            assert_eq!(init["method"],"initialize");
            for frame in [
                json!({"jsonrpc":"2.0","id":init["id"],"result":{"protocolVersion":1}}),
                json!({"jsonrpc":"2.0","method":"session/update","_meta":{"example":"retained"},"params":{"sessionId":"a","update":{}}}),
                json!({"jsonrpc":"2.0","method":"session/request_permission","id":"p","params":{"sessionId":"a","options":[]}}),
            ]{
                socket.send(Message::text(frame.to_string())).await.unwrap();
            }
            let response=socket.next().await.unwrap().unwrap();
            let reply:Value=serde_json::from_str(response.to_text().unwrap()).unwrap();
            assert_eq!(reply["id"],"p");
            assert_eq!(reply["result"]["outcome"]["outcome"],"cancelled");
        });
        tokio::time::timeout(std::time::Duration::from_secs(5),async {
            let acp=AcpClient::connect(&url,"fixture").await.unwrap();
            let mut stream=acp.take_update_frames().unwrap();
            assert!(acp.take_updates().is_none());
            acp.initialize().await.unwrap();
            assert_eq!(stream.recv().await.unwrap()["_meta"]["example"],"retained");
            assert_eq!(stream.recv().await.unwrap()["method"],"session/request_permission");
            peer.await.unwrap();
            acp.close();
        }).await.unwrap();
    });
}

#[test]
fn managed_creation_matches_shared_process_contract() {
    let table: Value =
        serde_json::from_str(include_str!("fixtures/runtime-agent-commands.json")).unwrap();
    for (name, row) in table["runtimes"].as_object().unwrap() {
        let runtime = serde_json::from_value(json!(name)).unwrap();
        let request = CreateDeploymentRequest::managed(runtime, true);
        assert_eq!(json!(request.command), row["process_argv"], "{name}");
        assert_eq!(
            json!(request.env.contains_key("HYPER_WORKSPACES_DIR")),
            row["workspaces_sync_env"],
            "{name}"
        );
        assert_eq!(request.executor.as_deref(), Some("process"));
        assert!(request.image.is_none());
        assert!(json!(request).get("private").is_none());
        let hosted = CreateDeploymentRequest::managed(runtime, false);
        assert!(!hosted.env.contains_key("HYPER_WORKSPACES_DIR"), "{name}");
        assert!(json!(hosted).get("image").is_none(), "{name}");
        let mut docker = hosted.clone();
        docker.executor = Some("docker".into());
        assert!(json!(docker).get("image").is_none(), "{name}");
        docker.image = Some("registry.example.test/agent:prod".into());
        assert_eq!(json!(docker)["image"], "registry.example.test/agent:prod");
        assert!(hosted.executor.is_none());
        assert!(hosted.sync_include.is_none() || hosted.sync_exclude.is_none());
        if runtime.default_buzz_image().is_some() {
            assert_eq!(hosted.command, ["/usr/local/bin/hyper-acp"]);
        }
    }
}

#[test]
fn managed_hermes_syncs_the_whole_root_unless_a_policy_is_supplied() {
    for runtime in [ManagedRuntime::HermesAgent, ManagedRuntime::HermesAcp] {
        for process in [false, true] {
            let mut request = CreateDeploymentRequest::managed(runtime, process);
            let defaults = json!(request);
            assert_eq!(defaults["sync_root"], "/home/hermes");
            assert!(defaults.get("sync_include").is_none());
            assert!(
                defaults.get("sync_exclude").is_none(),
                "{runtime:?} process={process}"
            );

            request.sync_include = Some(vec!["work/**".into()]);
            let included = json!(request);
            assert_eq!(included["sync_include"], json!(["work/**"]));
            assert!(included.get("sync_exclude").is_none());

            request.sync_include = None;
            request.sync_exclude = Some(vec!["shared/**".into(), "tmp/**".into()]);
            let excluded = json!(request);
            assert_eq!(excluded["sync_exclude"], json!(["shared/**", "tmp/**"]));
            assert!(excluded.get("sync_include").is_none());
        }
    }
}

fn client(server: &Server) -> HyperCliClient {
    HyperCliClient::new_with_product_api_base(
        ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("fixture"),
            trace_file: None,
            timeout: None,
        },
        Url::parse(&server.url()).unwrap(),
    )
    .unwrap()
}

#[test]
fn creation_preserves_private_selection_and_runner_fields_on_the_wire() {
    let mut server = Server::new();
    let client = client(&server);
    let mut req = CreateDeploymentRequest::managed(ManagedRuntime::Codex, true);
    req.private = true;
    req.cwd = Some("/home/test directory".into());
    req.runner = Some(hypercli_sdk::RunnerTargetSpec {
        tags: vec!["local".into()],
        runner_id: None,
    });
    req.config.insert("model".into(), "test".into());
    req.env.insert(
        "HYPER_WORKSPACES_DIR".into(),
        "/home/node/custom-shared".into(),
    );
    let post=server.mock("POST","/agents/deployments")
        .match_body(Matcher::PartialJson(json!({"private":true,"executor":"process","cwd":"/home/test directory","runtime":"codex","runner":{"tags":["local"]},"config":{"model":"test"},"env":{"HYPER_WORKSPACES_DIR":"/home/node/custom-shared"},"command":["hyper-acp","--agent-command","codex"]})))
        .with_body(json!({"id":"agent","runtime":"codex","private":true,"state":"STOPPED",
            "kind":"host","launch_config":{"executor":"process"},
            "runner":{"tags":["local"],"runner_id":"11111111-2222-4333-8444-555555555555"}}).to_string()).expect(1).create();
    let row = client.create_deployment(&req).unwrap();
    assert!(row.private);
    assert_eq!(row.kind, hypercli_sdk::PlacementKind::Host);
    assert!(json!(req).get("kind").is_none());
    req.kind = hypercli_sdk::PlacementKind::Agent;
    assert_eq!(json!(req)["kind"], "agent");
    for kind in [json!("agent"), Value::Null, json!("runner"), json!(1)] {
        assert!(
            serde_json::from_value::<hypercli_sdk::Deployment>(json!({"id":"a","kind":kind}))
                .is_err()
        );
    }
    assert_eq!(row.state, "STOPPED");
    post.assert();
}

#[test]
fn private_runner_create_matches_the_resolved_placement() {
    use hypercli_sdk::{Deployment, PlacementKind, RunnerTargetSpec};
    let mut server = Server::new();
    let client = client(&server);
    let id = "11111111-2222-4333-8444-555555555555";
    let runner = json!({"tags":["local"],"runner_id":id});
    let legacy = json!({"id":"a","private":true,"runner":runner});
    assert_eq!(
        serde_json::from_value::<Deployment>(legacy.clone())
            .unwrap()
            .kind,
        PlacementKind::Host
    );
    for (kind, executor, other) in [
        (PlacementKind::Agent, "docker", "process"),
        (PlacementKind::Agent, "process", "docker"),
        (PlacementKind::Host, "process", "docker"),
    ] {
        let mut req =
            CreateDeploymentRequest::managed(ManagedRuntime::Codex, executor == "process");
        req.private = true;
        req.kind = kind;
        req.executor = Some(executor.into());
        req.runner = Some(RunnerTargetSpec {
            tags: vec!["local".into()],
            runner_id: Some(id.into()),
        });
        let row = json!({"id":"a","private":true,"kind":kind,"runner":runner,
            "launch_config":{"executor":executor}});
        let mut check = |response: Value, ok: bool| {
            let post = server
                .mock("POST", "/agents/deployments")
                .match_body(Matcher::PartialJson(
                    json!({"executor":executor,"runner":runner}),
                ))
                .with_body(response.to_string())
                .expect(1)
                .create();
            assert_eq!(client.create_deployment(&req).is_ok(), ok, "{response}");
            post.assert();
        };
        check(row.clone(), true);
        for config in [
            json!({"executor":other}),
            json!({}),
            json!({"executor":null}),
        ] {
            let mut bad = row.clone();
            bad["launch_config"] = config;
            check(bad, false);
        }
        let mut missing = row.clone();
        missing.as_object_mut().unwrap().remove("kind");
        check(missing, false);
        let mut wrong = row.clone();
        wrong["runner"]["runner_id"] = json!("22222222-2222-4333-8444-555555555555");
        check(wrong, false);
        let mut incomplete = legacy.clone();
        incomplete["kind"] = json!(kind);
        incomplete["executor"] = json!(executor);
        check(incomplete.clone(), false);
        assert!(serde_json::from_value::<Deployment>(incomplete).is_err());
        let mut wrong_kind = row.clone();
        wrong_kind["kind"] = json!(if kind == PlacementKind::Host {
            "agent"
        } else {
            "host"
        });
        check(wrong_kind, false);
        let mut missing_runner = row;
        missing_runner["runner"] = Value::Null;
        check(missing_runner, false);
    }
}

#[test]
fn private_runner_and_executor_must_be_requested_together() {
    let mut server = Server::new();
    let client = client(&server);
    let post = server
        .mock("POST", "/agents/deployments")
        .expect(0)
        .create();
    for kind in [
        hypercli_sdk::PlacementKind::Host,
        hypercli_sdk::PlacementKind::Agent,
    ] {
        let mut req = CreateDeploymentRequest::managed(ManagedRuntime::Codex, true);
        req.private = true;
        req.kind = kind;
        assert!(client.create_deployment(&req).is_err());
        req.runner = Some(hypercli_sdk::RunnerTargetSpec {
            tags: vec!["local".into()],
            runner_id: None,
        });
        req.executor = None;
        assert!(client.create_deployment(&req).is_err());
    }
    post.assert();
}

#[test]
fn absolute_download_requires_process_transport() {
    let mut server = Server::new();
    let client = client(&server);
    for executor in ["docker", "process"] {
        let token=server.mock("POST","/agents/deployments/test/files/token")
            .with_body(json!({"transport":"runner","executor":executor,"max_bytes":1024,"chunk_bytes":256}).to_string()).expect(1).create();
        let stream = server
            .mock("GET", "/agents/deployments/test/files/stream")
            .match_query(Matcher::AllOf(vec![
                Matcher::UrlEncoded("path".into(), "/home/test file".into()),
                Matcher::UrlEncoded("max_bytes".into(), "1024".into()),
            ]))
            .with_body("data")
            .expect(usize::from(executor == "process"))
            .create();
        let result = client.read_process_deployment_file("test", "/home/test file");
        if executor == "process" {
            assert_eq!(result.unwrap(), b"data");
        } else {
            assert!(result.is_err());
        }
        token.assert();
        stream.assert();
        token.remove();
        stream.remove();
    }
}

fn read_history(
    frame: Value,
    close: bool,
) -> Result<Vec<hypercli_sdk::DeploymentLogsRead>, hypercli_sdk::HyperCliError> {
    use futures_util::SinkExt;
    use hypercli_sdk::{DeploymentLogsReadOptions, DeploymentLogsSubscribeOptions};
    use tokio_tungstenite::{accept_async, tungstenite::Message};
    let mut server = Server::new();
    let client = client(&server);
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("ws://{}/ws/logs/test", listener.local_addr().unwrap());
    let token=server.mock("POST","/agents/deployments/test/logs/token")
        .with_body(json!({"agent_id":"test","token":"fixture","expires_at":"2030-01-01T00:00:00Z","ws_url":url}).to_string()).create();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let result = rt.block_on(async {
        let listener = tokio::net::TcpListener::from_std(listener).unwrap();
        let peer = tokio::spawn(async move {
            let mut socket = accept_async(listener.accept().await.unwrap().0)
                .await
                .unwrap();
            socket.send(Message::text(frame.to_string())).await.unwrap();
            if close {
                socket.close(None).await.unwrap();
                return;
            }
            std::future::pending::<()>().await;
        });
        let mut frames = vec![];
        let options = DeploymentLogsSubscribeOptions {
            follow: false,
            ..Default::default()
        };
        let capture = DeploymentLogsReadOptions {
            source: Some("stdout".into()),
            max_lines: Some(10),
            ..Default::default()
        };
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.subscribe_deployment_log_frames("test", &options, &capture, |frame| {
                frames.push(frame);
                Ok(())
            }),
        )
        .await
        .unwrap();
        peer.abort();
        let _ = peer.await;
        result.map(|_| frames)
    });
    token.assert();
    result
}

#[test]
fn log_history_requires_complete_boundary() {
    use hypercli_sdk::DeploymentLogsRead;
    assert!(read_history(json!({"event":"log","log":"partial"}), true).is_err());
    assert!(read_history(json!({"event":"history_end"}), false)
        .unwrap()
        .is_empty());
    let snapshot = json!({"event":"captured_logs","agent_id":"test","transport":"runner",
    "logs":"hello","unavailable":null,"captures":[{
        "assignment_id":"task","source":"stdout","generation":"current","file_generation":"file",
        "content_base64":"aGVsbG8=","truncated":false,"unavailable":null
    }]});
    let frames = read_history(snapshot.clone(), false).unwrap();
    assert!(
        matches!(frames.as_slice(),[DeploymentLogsRead::Captured(s)] if s.logs.as_deref()==Some("hello"))
    );
    for field in ["logs", "unavailable", "captures"] {
        let mut partial = snapshot.clone();
        partial.as_object_mut().unwrap().remove(field);
        assert!(read_history(partial, false).is_err());
    }
    let mut partial = snapshot.clone();
    partial["captures"][0]["content_base64"] = Value::Null;
    assert!(read_history(partial, false).is_err());
    let mut offline = snapshot;
    offline["captures"] = json!([]);
    assert!(read_history(offline.clone(), false).is_err());
    offline["logs"] = Value::Null;
    offline["unavailable"] = json!("offline");
    let frames = read_history(offline, false).unwrap();
    assert!(
        matches!(frames.as_slice(),[DeploymentLogsRead::Captured(s)] if s.unavailable.as_deref()==Some("offline"))
    );
}
