use hypercli_sdk::{
    runner_api_base_from_control_url, runner_client_config, ClientConfig, HyperCliClient,
    RunnerRegisterRequest,
};
use secrecy::ExposeSecret;
use serde_json::Value;

fn client(server: &mockito::Server) -> HyperCliClient {
    client_with_key(server, "key")
}

fn client_with_key(server: &mockito::Server, key: &str) -> HyperCliClient {
    HyperCliClient::new(ClientConfig {
        api_base: format!("{}/prefix/agents", server.url()).parse().unwrap(),
        api_key: key.to_owned().into(),
        trace_file: None,
        timeout: None,
    })
    .unwrap()
}

#[tokio::test]
async fn diagnostics_redact_credentials_and_preserve_partial_progress() {
    let sentinel = "T_FAKE.928+";
    let mut server = mockito::Server::new_async().await;
    let client = client_with_key(&server, sentinel);
    let api = client.runners();
    let root = "/prefix/agents/runners";
    let invalid = server
        .mock("GET", root)
        .with_body(sentinel)
        .create_async()
        .await;
    let error = api.list().await.unwrap_err();
    assert!(!format!("{error} {error:?}").contains(sentinel));
    assert!(std::error::Error::source(&error).is_none());
    invalid.assert_async().await;

    let f: Value = serde_json::from_str(include_str!("fixtures/runner_registration.json")).unwrap();
    let id = f["runner_id"].as_str().unwrap();
    let mut partial = f["partial"].clone();
    partial["detail"]["message"] = format!("kept {sentinel}").into();
    partial["detail"]["remaining_agents"][0]["reason"] =
        format!("busy {sentinel}/{sentinel}").into();
    let mock = server
        .mock("DELETE", format!("{root}/{id}").as_str())
        .with_status(409)
        .with_body(partial.to_string())
        .expect(1)
        .create_async()
        .await;
    let error = api.delete(id).await.unwrap_err();
    mock.assert_async().await;
    assert!(!format!("{error} {error:?}").contains(sentinel));
    assert!(std::error::Error::source(&error).is_none());
    let hypercli_sdk::RunnerDeleteError::Incomplete(detail) = error else {
        panic!("expected partial progress")
    };
    assert_eq!(detail.message, "kept [REDACTED]");
    assert_eq!(detail.deleted_agents[0], f["deleted"]["deleted_agents"][0]);
    assert_eq!(
        detail.remaining_agents[0].reason,
        "busy [REDACTED]/[REDACTED]"
    );
    assert_eq!(
        detail.remaining_agents[1].reason,
        "Agent delete did not complete"
    );
    for (i, agent) in detail.remaining_agents.iter().enumerate() {
        assert_eq!(
            agent.agent_id,
            partial["detail"]["remaining_agents"][i]["agent_id"]
        );
    }
}

#[tokio::test]
async fn refusals_and_redirects_do_not_replay_mutations() {
    let f: Value = serde_json::from_str(include_str!("fixtures/runner_registration.json")).unwrap();
    let id = f["runner_id"].as_str().unwrap();
    let mut server = mockito::Server::new_async().await;
    let client = client(&server);
    let api = client.runners();
    let root = "/prefix/agents/runners";
    let path = format!("{root}/{id}");
    let request = serde_json::from_value(f["request"].clone()).unwrap();
    for status in [307, 308, 401, 403, 404, 409, 422, 429, 503] {
        for method in ["POST", "PATCH", "DELETE"] {
            let mock = server
                .mock(
                    method,
                    if method == "POST" {
                        root
                    } else {
                        path.as_str()
                    },
                )
                .with_status(status)
                .with_header("location", "/redirect")
                .with_body(r#"{"detail":"key"}"#)
                .expect(1)
                .create_async()
                .await;
            let actual = match method {
                "POST" => api.register(&request).await.unwrap_err().status(),
                "PATCH" => api
                    .update(id, &Default::default())
                    .await
                    .unwrap_err()
                    .status(),
                _ => api.delete(id).await.unwrap_err().status(),
            };
            assert_eq!(actual.unwrap().as_u16(), status as u16);
            mock.assert_async().await;
        }
    }
}

#[tokio::test]
async fn malformed_replies_and_wrong_identities_fail_closed() {
    use serde_json::json;
    let f: Value = serde_json::from_str(include_str!("fixtures/runner_registration.json")).unwrap();
    let id = f["runner_id"].as_str().unwrap();
    let mut server = mockito::Server::new_async().await;
    let client = client(&server);
    let api = client.runners();
    let root = "/prefix/agents/runners";
    let path = format!("{root}/{id}");
    for data in [json!({"runners":[]}), json!([f["base"]]), json!([null])] {
        let mock = server
            .mock("GET", root)
            .with_body(data.to_string())
            .create_async()
            .await;
        assert!(api.list().await.is_err());
        mock.assert_async().await;
    }
    let mut inventory = f["base"].clone();
    inventory
        .as_object_mut()
        .unwrap()
        .extend(f["presence"].as_object().unwrap().clone());
    for fields in [
        json!({"private":true,"enrolled":false}),
        json!({"connected":"false"}),
        json!({"pairing_eligible":false}),
        json!({"connection_scope":"other"}),
        json!({"runner_id":f["base"]["owner_user_id"]}),
        json!({"meta":null}),
        json!({"created_at":"invalid"}),
    ] {
        let mut row = inventory.clone();
        row.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let mock = server
            .mock("GET", path.as_str())
            .with_body(row.to_string())
            .create_async()
            .await;
        assert!(api.get(id).await.is_err());
        mock.assert_async().await;
    }
    for (field, value) in [
        ("ok", json!(1)),
        ("assignments_removed", json!(true)),
        ("runner_id", f["base"]["owner_user_id"].clone()),
    ] {
        let mut receipt = f["deleted"].clone();
        receipt[field] = value;
        let mock = server
            .mock("DELETE", path.as_str())
            .with_body(receipt.to_string())
            .expect(1)
            .create_async()
            .await;
        assert!(api.delete(id).await.is_err());
        mock.assert_async().await;
    }
    let mut partial = f["partial"].clone();
    partial["detail"]["deleted_agents"] = json!([]);
    let mock = server
        .mock("DELETE", path.as_str())
        .with_status(409)
        .with_body(partial.to_string())
        .expect(1)
        .create_async()
        .await;
    assert!(
        matches!(api.delete(id).await, Err(hypercli_sdk::RunnerDeleteError::Incomplete(detail)) if detail.deleted_agents.is_empty())
    );
    mock.assert_async().await;
    assert!(api.delete("../x").await.unwrap_err().status().is_none());
}

#[test]
fn typed_runner_patch_preserves_omission_null_and_value() {
    use hypercli_sdk::{Nullable, RunnerAvatarPatch, RunnerUiPatch, RunnerUpdateRequest};
    use serde_json::json;

    let request = RunnerUpdateRequest {
        ui: Some(Nullable::Value(RunnerUiPatch {
            display_name: Some(Nullable::Null),
            avatar: Some(Nullable::Value(RunnerAvatarPatch {
                icon_index: Some(Nullable::Value(0)),
                ..Default::default()
            })),
            ..Default::default()
        })),
    };
    assert_eq!(
        serde_json::to_value(request).unwrap(),
        json!({"ui":{"display_name":null,"avatar":{"icon_index":0}}})
    );
}

#[tokio::test]
async fn registry_wire_contract() {
    use hypercli_sdk::{
        Nullable, RunnerAvatarPatch, RunnerDeleteError, RunnerUiPatch, RunnerUpdateRequest,
    };
    use serde_json::json;
    let f: Value = serde_json::from_str(include_str!("fixtures/runner_registration.json")).unwrap();
    let id = f["runner_id"].as_str().unwrap();
    let mut server = mockito::Server::new_async().await;
    let client = client(&server);
    let api = client.runners();
    let root = "/prefix/agents/runners";
    let path = format!("{root}/{id}");
    let mut inventory = f["base"].clone();
    inventory
        .as_object_mut()
        .unwrap()
        .extend(f["presence"].as_object().unwrap().clone());
    let mut private = inventory.clone();
    inventory["kind"] = json!("future");
    inventory["tags"] = json!(["private"]);
    private
        .as_object_mut()
        .unwrap()
        .extend(f["private"].as_object().unwrap().clone());
    let list = server
        .mock("GET", root)
        .match_header("authorization", "Bearer key")
        .with_body(json!([inventory, private]).to_string())
        .create_async()
        .await;
    let rows = api.list().await.unwrap();
    assert_eq!(rows[0].kind, "future");
    assert_eq!(rows[0].private, None);
    assert_eq!(rows[1].enrolled, Some(false));
    assert_ne!(rows[0].runner_id, rows[1].runner_id);
    list.assert_async().await;
    private["ready"] = json!(true);
    private["enrolled"] = json!(true);
    private["agent_placement"] = json!(true);
    private["pairing_eligible"] = json!(false);
    let private_id = f["private"]["runner_id"].as_str().unwrap();
    let get = server
        .mock("GET", format!("{root}/{private_id}").as_str())
        .match_header("authorization", "Bearer key")
        .with_body(private.to_string())
        .create_async()
        .await;
    let capable = api.get(private_id).await.unwrap();
    assert_eq!(capable.pairing_eligible, Some(false));
    assert_eq!(capable.agent_placement, Some(true));
    get.assert_async().await;
    let ui = |patch| RunnerUpdateRequest {
        ui: Some(Nullable::Value(patch)),
    };
    for (request, body) in [
        (RunnerUpdateRequest::default(), json!({})),
        (
            RunnerUpdateRequest {
                ui: Some(Nullable::Null),
            },
            json!({"ui":null}),
        ),
        (ui(RunnerUiPatch::default()), json!({"ui":{}})),
        (
            ui(RunnerUiPatch {
                display_name: Some(Nullable::Null),
                description: Some(Nullable::Value("Build box".into())),
                avatar: Some(Nullable::Value(RunnerAvatarPatch {
                    image: Some(Nullable::Null),
                    icon_index: Some(Nullable::Value(0)),
                })),
            }),
            f["patch"].clone(),
        ),
        (
            ui(RunnerUiPatch {
                avatar: Some(Nullable::Value(RunnerAvatarPatch {
                    image: Some(Nullable::Value("img".into())),
                    ..Default::default()
                })),
                ..Default::default()
            }),
            json!({"ui":{"avatar":{"image":"img"}}}),
        ),
        (
            ui(RunnerUiPatch {
                avatar: Some(Nullable::Null),
                ..Default::default()
            }),
            json!({"ui":{"avatar":null}}),
        ),
    ] {
        let mut response = f["base"].clone();
        if body["ui"].is_object() {
            response["meta"] = body.clone();
        }
        let patch = server
            .mock("PATCH", path.as_str())
            .match_header("authorization", "Bearer key")
            .match_body(mockito::Matcher::Json(body.clone()))
            .with_body(response.to_string())
            .expect(1)
            .create_async()
            .await;
        let updated = api.update(id, &request).await.unwrap();
        if body == f["patch"] {
            assert_eq!(updated.meta.ui.unwrap().avatar.unwrap().icon_index, Some(0));
        }
        patch.assert_async().await;
    }
    for (key, status) in [("live", 409), ("partial", 409), ("deleted", 200)] {
        let delete = server
            .mock("DELETE", path.as_str())
            .match_header("authorization", "Bearer key")
            .match_body("")
            .with_status(status)
            .with_body(f[key].to_string())
            .expect(1)
            .create_async()
            .await;
        match (key, api.delete(id).await) {
            ("live", Err(RunnerDeleteError::LiveSocket)) => (),
            ("partial", Err(RunnerDeleteError::Incomplete(detail))) => {
                assert_eq!(detail.deleted_agents[0], f["deleted"]["deleted_agents"][0]);
                assert_eq!(
                    detail.remaining_agents[1].reason,
                    "Agent delete did not complete"
                );
            }
            ("deleted", Ok(receipt)) => assert_eq!(receipt.assignments_removed, 2),
            other => panic!("{other:?}"),
        }
        delete.assert_async().await;
    }
}

#[test]
fn shared_registration_construction_and_response() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/runner_registration.json")).unwrap();
    let mut server = mockito::Server::new();
    let client = client(&server);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    for (known, private) in [(false, false), (false, true), (true, false), (true, true)] {
        let mut body = fixture["request"].clone();
        let identity = if private {
            &fixture["private"]
        } else {
            &fixture["base"]
        };
        if known {
            body["runner_id"] = identity["runner_id"].clone();
        }
        if private {
            body["private"] = true.into();
        }
        let mut expected = body.clone();
        expected["private"] = private.into();
        let mut response = fixture["base"].clone();
        response["runner_id"] = identity["runner_id"].clone();
        response["tags"] = identity["tags"].clone();
        let mock = server
            .mock("POST", "/prefix/agents/runners")
            .match_header("authorization", "Bearer key")
            .match_body(mockito::Matcher::Json(expected))
            .with_status(200)
            .with_body(response.to_string())
            .expect(1)
            .create();
        let request: RunnerRegisterRequest = serde_json::from_value(body).unwrap();
        let runner = runtime
            .block_on(client.runners().register(&request))
            .unwrap();
        assert_eq!(runner.runner_id, identity["runner_id"]);
        assert_eq!(serde_json::json!(runner.tags), identity["tags"]);
        assert_eq!(runner.private, None);
        mock.assert();
    }
}

#[test]
fn custom_control_authority_and_token_are_preserved_for_registration() {
    for (control, expected) in [
        (
            "wss://api.agents.hypercli.com/ws/runners",
            "https://api.hypercli.com/agents",
        ),
        (
            "wss://api.agents.dev.hypercli.com/ws/runners",
            "https://api.dev.hypercli.com/agents",
        ),
        (
            "ws://127.0.0.1:1234/prefix/ws/runners",
            "http://127.0.0.1:1234/prefix/agents",
        ),
        ("wss://custom.test/control", "https://custom.test/agents"),
    ] {
        let url = format!("{control}?token=inline%26key#fragment");
        let base = runner_api_base_from_control_url(&url).unwrap();
        assert_eq!(base.as_str(), expected);
        let config = runner_client_config(&url, base).unwrap();
        assert_eq!(config.api_key.expose_secret(), "inline&key");
    }
}
