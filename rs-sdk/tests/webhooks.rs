use hypercli_sdk::{
    derive_webhooks_api_base, ClientConfig, CreateWebhookRequest, HyperCliClient, Webhook,
    WebhookKind, WebhookRegistration, WebhookRevokeReceipt, WebhookState, WebhooksApiClient,
    WebhooksApiError,
};
use mockito::{Matcher, Server};
use reqwest::StatusCode;
use secrecy::SecretString;
use serde_json::Value;
use url::Url;

const API_KEY: &str = "hyper_api_test_webhooks_key";

fn load_fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/webhooks-registration.json"))
        .expect("fixture must be valid JSON")
}

fn client_for(server: &Server) -> WebhooksApiClient {
    WebhooksApiClient::from_agents_api_base(Some(&server.url()), API_KEY).unwrap()
}

fn kind_from_str(value: &str) -> WebhookKind {
    match value {
        "trigger" => WebhookKind::Trigger,
        "chat" => WebhookKind::Chat,
        other => panic!("unexpected fixture kind: {other}"),
    }
}

fn build_create_request(req: &Value) -> CreateWebhookRequest {
    let body = req["body"]
        .as_object()
        .expect("POST fixture must have body");
    let kind = kind_from_str(body["kind"].as_str().expect("kind must be string"));
    let mut create = match kind {
        WebhookKind::Trigger => CreateWebhookRequest::trigger(),
        WebhookKind::Chat => CreateWebhookRequest::chat(
            body.get("provider")
                .and_then(Value::as_str)
                .expect("chat fixture must have provider"),
        ),
    };
    if kind == WebhookKind::Trigger {
        if let Some(provider) = body.get("provider").and_then(Value::as_str) {
            create = create.with_provider(provider);
        }
    }
    if let Some(label) = body.get("label").and_then(Value::as_str) {
        create = create.with_label(label);
    }
    if let Some(session_id) = body.get("sessionId").and_then(Value::as_str) {
        create = create.with_session_id(session_id);
    }
    if let Some(key) = req["headers"]
        .get("Idempotency-Key")
        .and_then(Value::as_str)
    {
        create = create.with_idempotency_key(key);
    }
    create
}

#[test]
fn derives_agents_prefixed_base_urls_and_rejects_empty_api_key() {
    assert_eq!(
        derive_webhooks_api_base(Some("https://api.hypercli.com"))
            .unwrap()
            .as_str(),
        "https://api.hypercli.com/agents"
    );
    assert_eq!(
        derive_webhooks_api_base(Some("https://api.hypercli.com/agents"))
            .unwrap()
            .as_str(),
        "https://api.hypercli.com/agents"
    );
    assert_eq!(
        derive_webhooks_api_base(Some("https://api.hypercli.com/agents/"))
            .unwrap()
            .as_str(),
        "https://api.hypercli.com/agents"
    );
    assert_eq!(
        derive_webhooks_api_base(Some("https://api.hypercli.com/api"))
            .unwrap()
            .as_str(),
        "https://api.hypercli.com/agents"
    );
    assert_eq!(
        derive_webhooks_api_base(Some("https://api.agents.dev.hypercli.com"))
            .unwrap()
            .as_str(),
        "https://api.agents.dev.hypercli.com/agents"
    );
    assert_eq!(
        derive_webhooks_api_base(Some("http://127.0.0.1:8080/prefix"))
            .unwrap()
            .as_str(),
        "http://127.0.0.1:8080/prefix/agents"
    );

    let err = WebhooksApiClient::new(Url::parse("https://api.hypercli.com/agents").unwrap(), "")
        .unwrap_err();
    assert!(matches!(err, WebhooksApiError::MissingApiKey));
}

#[test]
fn create_request_never_serializes_secret_or_idempotency_key_in_body() {
    let req = CreateWebhookRequest::trigger()
        .with_provider("github")
        .with_label("ci-hook")
        .with_session_id("11111111-2222-4333-8444-555555555555")
        .with_idempotency_key("idem-1");
    let body = serde_json::to_value(&req).unwrap();
    let obj = body.as_object().unwrap();
    assert_eq!(obj.get("kind").and_then(Value::as_str), Some("trigger"));
    assert_eq!(obj.get("provider").and_then(Value::as_str), Some("github"));
    assert_eq!(obj.get("label").and_then(Value::as_str), Some("ci-hook"));
    assert_eq!(
        obj.get("sessionId").and_then(Value::as_str),
        Some("11111111-2222-4333-8444-555555555555")
    );
    assert!(!obj.contains_key("session_id"));
    assert!(!obj.contains_key("secret"));
    assert!(!obj.contains_key("idempotency_key"));
    assert!(!obj.contains_key("idempotencyKey"));
    assert!(!format!("{req:?}").contains("idem-1"));
}

#[tokio::test]
async fn creates_fresh_trigger_returns_display_once_secret_and_redacts_debug() {
    let fixture = load_fixture();
    let agent_id = fixture["agentId"].as_str().unwrap();
    let case = &fixture["cases"]["createTriggerFresh"];
    let req_spec = &case["request"];
    let resp_spec = &case["response"];

    let mut server = Server::new_async().await;
    let mock = server
        .mock(
            req_spec["method"].as_str().unwrap(),
            req_spec["path"].as_str().unwrap(),
        )
        .match_header("authorization", format!("Bearer {API_KEY}").as_str())
        .match_header("content-type", "application/json")
        .match_header("idempotency-key", Matcher::Missing)
        .match_body(Matcher::Json(req_spec["body"].clone()))
        .with_status(resp_spec["status"].as_u64().unwrap() as usize)
        .with_header("content-type", "application/json")
        .with_body(resp_spec["body"].to_string())
        .expect(1)
        .create_async()
        .await;

    // Exercise via HyperCliClient::webhooks() to pin root client wiring too.
    let root = HyperCliClient::new(ClientConfig {
        api_base: derive_webhooks_api_base(Some(&server.url())).unwrap(),
        api_key: SecretString::from(API_KEY.to_owned()),
        trace_file: None,
        timeout: None,
    })
    .unwrap();
    let created = root
        .webhooks()
        .create(agent_id, &build_create_request(req_spec))
        .await
        .unwrap();

    assert_eq!(
        created,
        WebhookRegistration {
            id: "3c8f1a2b-7e4d-4c9a-9b1e-5a6f7c8d9e0f".to_owned(),
            url: "https://api.hypercli.com/agents/webhooks/3c8f1a2b-7e4d-4c9a-9b1e-5a6f7c8d9e0f"
                .to_owned(),
            secret: Some("whsec_fixture_display_once_trigger_fresh_01".to_owned()),
            state: WebhookState::Active,
            kind: WebhookKind::Trigger,
            provider: None,
            label: None,
            session_id: None,
        }
    );
    let debug = format!("{created:?}");
    assert!(
        !debug.contains("whsec_fixture_display_once_trigger_fresh_01"),
        "Debug formatting must redact the display-once secret: {debug}"
    );
    assert!(debug.contains("[REDACTED]"));
    assert!(!debug.contains(&created.url));
    mock.assert_async().await;
}

#[tokio::test]
async fn creates_trigger_with_destination_session_id() {
    let fixture = load_fixture();
    let agent_id = fixture["agentId"].as_str().unwrap();
    let case = &fixture["cases"]["createTriggerWithSessionId"];
    let req_spec = &case["request"];
    let resp_spec = &case["response"];

    let mut server = Server::new_async().await;
    let mock = server
        .mock(
            req_spec["method"].as_str().unwrap(),
            req_spec["path"].as_str().unwrap(),
        )
        .match_header("authorization", format!("Bearer {API_KEY}").as_str())
        .match_header("content-type", "application/json")
        .match_body(Matcher::Json(req_spec["body"].clone()))
        .with_status(resp_spec["status"].as_u64().unwrap() as usize)
        .with_header("content-type", "application/json")
        .with_body(resp_spec["body"].to_string())
        .expect(1)
        .create_async()
        .await;

    let created = client_for(&server)
        .create(agent_id, &build_create_request(req_spec))
        .await
        .unwrap();
    assert_eq!(
        created,
        WebhookRegistration {
            id: "5716d00f-9333-4d95-bfd8-1e079b98e77f".to_owned(),
            url: "https://api.hypercli.com/agents/webhooks/5716d00f-9333-4d95-bfd8-1e079b98e77f"
                .to_owned(),
            secret: Some("whsec_fixture_display_once_trigger_session_04".to_owned()),
            state: WebhookState::Active,
            kind: WebhookKind::Trigger,
            provider: None,
            label: Some("nightly-bound".to_owned()),
            session_id: Some("11111111-2222-4333-8444-555555555555".to_owned()),
        }
    );
    mock.assert_async().await;
}

#[tokio::test]
async fn creates_trigger_with_idempotency_key_and_handles_replay_without_secret() {
    let fixture = load_fixture();
    let agent_id = fixture["agentId"].as_str().unwrap();

    // Fresh create with Idempotency-Key
    let fresh = &fixture["cases"]["createTriggerWithIdempotencyKey"];
    let mut server = Server::new_async().await;
    let fresh_mock = server
        .mock(
            fresh["request"]["method"].as_str().unwrap(),
            fresh["request"]["path"].as_str().unwrap(),
        )
        .match_header("authorization", format!("Bearer {API_KEY}").as_str())
        .match_header("content-type", "application/json")
        .match_header(
            "idempotency-key",
            fresh["request"]["headers"]["Idempotency-Key"]
                .as_str()
                .unwrap(),
        )
        .match_body(Matcher::Json(fresh["request"]["body"].clone()))
        .with_status(fresh["response"]["status"].as_u64().unwrap() as usize)
        .with_header("content-type", "application/json")
        .with_body(fresh["response"]["body"].to_string())
        .expect(1)
        .create_async()
        .await;

    let created = client_for(&server)
        .create(agent_id, &build_create_request(&fresh["request"]))
        .await
        .unwrap();
    assert_eq!(
        created,
        WebhookRegistration {
            id: "4605cffe-8222-4c84-aec7-0d968a87d66e".to_owned(),
            url: "https://api.hypercli.com/agents/webhooks/4605cffe-8222-4c84-aec7-0d968a87d66e"
                .to_owned(),
            secret: Some("whsec_fixture_display_once_trigger_idem_02".to_owned()),
            state: WebhookState::Active,
            kind: WebhookKind::Trigger,
            provider: Some("github".to_owned()),
            label: Some("ci-hook".to_owned()),
            session_id: None,
        }
    );
    fresh_mock.assert_async().await;

    // Idempotent replay with same Idempotency-Key -> secret absent (None)
    let replay = &fixture["cases"]["createTriggerIdempotentReplay"];
    let mut server = Server::new_async().await;
    let replay_mock = server
        .mock(
            replay["request"]["method"].as_str().unwrap(),
            replay["request"]["path"].as_str().unwrap(),
        )
        .match_header("authorization", format!("Bearer {API_KEY}").as_str())
        .match_header("content-type", "application/json")
        .match_header(
            "idempotency-key",
            replay["request"]["headers"]["Idempotency-Key"]
                .as_str()
                .unwrap(),
        )
        .match_body(Matcher::Json(replay["request"]["body"].clone()))
        .with_status(replay["response"]["status"].as_u64().unwrap() as usize)
        .with_header("content-type", "application/json")
        .with_body(replay["response"]["body"].to_string())
        .expect(1)
        .create_async()
        .await;

    let replayed = client_for(&server)
        .create(agent_id, &build_create_request(&replay["request"]))
        .await
        .unwrap();
    assert_eq!(replayed.secret, None);
    assert_eq!(
        replayed,
        WebhookRegistration {
            id: "4605cffe-8222-4c84-aec7-0d968a87d66e".to_owned(),
            url: "https://api.hypercli.com/agents/webhooks/4605cffe-8222-4c84-aec7-0d968a87d66e"
                .to_owned(),
            secret: None,
            state: WebhookState::Active,
            kind: WebhookKind::Trigger,
            provider: Some("github".to_owned()),
            label: Some("ci-hook".to_owned()),
            session_id: None,
        }
    );
    replay_mock.assert_async().await;
}

#[tokio::test]
async fn creates_chat_telegram_webhook() {
    let fixture = load_fixture();
    let agent_id = fixture["agentId"].as_str().unwrap();
    let case = &fixture["cases"]["createChatTelegram"];

    let mut server = Server::new_async().await;
    let mock = server
        .mock(
            case["request"]["method"].as_str().unwrap(),
            case["request"]["path"].as_str().unwrap(),
        )
        .match_header("authorization", format!("Bearer {API_KEY}").as_str())
        .match_header("content-type", "application/json")
        .match_header("idempotency-key", Matcher::Missing)
        .match_body(Matcher::Json(case["request"]["body"].clone()))
        .with_status(case["response"]["status"].as_u64().unwrap() as usize)
        .with_header("content-type", "application/json")
        .with_body(case["response"]["body"].to_string())
        .expect(1)
        .create_async()
        .await;

    let created = client_for(&server)
        .create(agent_id, &build_create_request(&case["request"]))
        .await
        .unwrap();
    assert_eq!(
        created,
        WebhookRegistration {
            id: "6941e475-592b-4ab3-938d-8dec02912ea7".to_owned(),
            url: "https://api.hypercli.com/agents/webhooks/6941e475-592b-4ab3-938d-8dec02912ea7"
                .to_owned(),
            secret: Some("whsec_fixture_display_once_chat_telegram_03".to_owned()),
            state: WebhookState::Active,
            kind: WebhookKind::Chat,
            provider: Some("telegram".to_owned()),
            label: Some("ops-bot".to_owned()),
            session_id: None,
        }
    );
    mock.assert_async().await;
}

#[tokio::test]
async fn lists_webhooks_unwrapping_items_and_mapping_camel_case_timestamps() {
    let fixture = load_fixture();
    let agent_id = fixture["agentId"].as_str().unwrap();
    let case = &fixture["cases"]["listWebhooks"];

    let mut server = Server::new_async().await;
    let mock = server
        .mock(
            case["request"]["method"].as_str().unwrap(),
            case["request"]["path"].as_str().unwrap(),
        )
        .match_header("authorization", format!("Bearer {API_KEY}").as_str())
        .with_status(case["response"]["status"].as_u64().unwrap() as usize)
        .with_header("content-type", "application/json")
        .with_body(case["response"]["body"].to_string())
        .expect(1)
        .create_async()
        .await;

    let items = client_for(&server).list(agent_id).await.unwrap();
    assert_eq!(
        items,
        vec![
            Webhook {
                id: "4605cffe-8222-4c84-aec7-0d968a87d66e".to_owned(),
                kind: WebhookKind::Trigger,
                provider: Some("github".to_owned()),
                label: Some("ci-hook".to_owned()),
                session_id: Some("11111111-2222-4333-8444-555555555555".to_owned()),
                state: WebhookState::Active,
                created_at: Some("2026-12-12T00:00:00+00:00".to_owned()),
                updated_at: Some("2026-12-12T00:00:00+00:00".to_owned()),
            },
            Webhook {
                id: "6941e475-592b-4ab3-938d-8dec02912ea7".to_owned(),
                kind: WebhookKind::Chat,
                provider: Some("telegram".to_owned()),
                label: Some("ops-bot".to_owned()),
                session_id: None,
                state: WebhookState::Revoked,
                created_at: Some("2026-12-12T00:01:00+00:00".to_owned()),
                updated_at: Some("2026-12-12T00:02:00+00:00".to_owned()),
            },
        ]
    );
    mock.assert_async().await;
}

#[tokio::test]
async fn list_rejects_bare_array_response() {
    let fixture = load_fixture();
    let agent_id = fixture["agentId"].as_str().unwrap();
    let path = fixture["cases"]["listWebhooks"]["request"]["path"]
        .as_str()
        .unwrap();

    let mut server = Server::new_async().await;
    let mock = server
        .mock("GET", path)
        .match_header("authorization", format!("Bearer {API_KEY}").as_str())
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body("[]")
        .expect(1)
        .create_async()
        .await;

    let err = client_for(&server).list(agent_id).await.unwrap_err();
    assert!(matches!(err, WebhooksApiError::InvalidResponse(_)));
    mock.assert_async().await;
}

#[tokio::test]
async fn revokes_webhook_and_returns_typed_200_receipt() {
    let fixture = load_fixture();
    let agent_id = fixture["agentId"].as_str().unwrap();
    let case = &fixture["cases"]["revokeWebhook"];
    let path = case["request"]["path"].as_str().unwrap();
    let webhook_id = path.rsplit('/').next().unwrap();

    let mut server = Server::new_async().await;
    let mock = server
        .mock(case["request"]["method"].as_str().unwrap(), path)
        .match_header("authorization", format!("Bearer {API_KEY}").as_str())
        .with_status(case["response"]["status"].as_u64().unwrap() as usize)
        .with_header("content-type", "application/json")
        .with_body(case["response"]["body"].to_string())
        .expect(1)
        .create_async()
        .await;

    let receipt = client_for(&server)
        .revoke(agent_id, webhook_id)
        .await
        .unwrap();
    assert_eq!(
        receipt,
        WebhookRevokeReceipt {
            id: "4605cffe-8222-4c84-aec7-0d968a87d66e".to_owned(),
            state: WebhookState::Revoked,
            kind: WebhookKind::Trigger,
            provider: Some("github".to_owned()),
            label: Some("ci-hook".to_owned()),
            session_id: Some("11111111-2222-4333-8444-555555555555".to_owned()),
        }
    );
    mock.assert_async().await;
}

#[tokio::test]
async fn percent_encodes_agent_and_webhook_path_segments() {
    let fixture = load_fixture();
    let mut body = fixture["cases"]["revokeWebhook"]["response"]["body"].clone();
    body["id"] = "wh#1/2".into();

    let mut server = Server::new_async().await;
    let mock = server
        .mock(
            "DELETE",
            "/agents/deployments/agent%2Fwith%20space/webhooks/wh%231%2F2",
        )
        .match_header("authorization", format!("Bearer {API_KEY}").as_str())
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(body.to_string())
        .expect(1)
        .create_async()
        .await;

    client_for(&server)
        .revoke("agent/with space", "wh#1/2")
        .await
        .unwrap();
    mock.assert_async().await;
}

#[tokio::test]
async fn surfaces_every_error_status_and_detail_from_shared_fixture() {
    let fixture = load_fixture();
    assert_eq!(fixture["cases"].as_object().unwrap().len(), 20);
    let agent_id = fixture["agentId"].as_str().unwrap();
    let missing_agent_id = fixture["missingAgentId"].as_str().unwrap();
    let missing_webhook_id = fixture["missingWebhookId"].as_str().unwrap();

    let error_cases = [
        "error400ChatProviderUnavailable",
        "error400ChatSessionIdForbidden",
        "error400ProviderInvalid",
        "error400IdempotencyKeyInvalid",
        "error401MissingAuth",
        "error403OwnerAccessRequired",
        "error403ServiceCredentialForbidden",
        "error404AgentNotFound",
        "error404WebhookNotFound",
        "error409IdempotencyKeyConflict",
        "error409LabelSessionIdConflict",
        "error409ProviderConflict",
        "error422ExtraFieldForbidden",
    ];

    for name in error_cases {
        let case = &fixture["cases"][name];
        let req_spec = &case["request"];
        let resp_spec = &case["response"];
        let method = req_spec["method"].as_str().unwrap();
        let path = req_spec["path"].as_str().unwrap();
        let expected_status =
            StatusCode::from_u16(resp_spec["status"].as_u64().unwrap() as u16).unwrap();
        let expected_detail = match &resp_spec["body"]["detail"] {
            Value::String(s) => s.clone(),
            other => serde_json::to_string(other).unwrap(),
        };

        let mut server = Server::new_async().await;
        let mut mock_builder = server
            .mock(method, path)
            .match_header("authorization", format!("Bearer {API_KEY}").as_str());
        if let Some(key) = req_spec["headers"]
            .get("Idempotency-Key")
            .and_then(Value::as_str)
        {
            mock_builder = mock_builder.match_header("idempotency-key", key);
        } else {
            mock_builder = mock_builder.match_header("idempotency-key", Matcher::Missing);
        }
        if method == "POST" {
            // A typed caller cannot send the producer's forbidden secret field.
            let mut body = req_spec["body"].clone();
            body.as_object_mut().unwrap().remove("secret");
            mock_builder = mock_builder.match_body(Matcher::Json(body));
        }
        let mock = mock_builder
            .with_status(expected_status.as_u16() as usize)
            .with_header("content-type", "application/json")
            .with_body(resp_spec["body"].to_string())
            .expect(1)
            .create_async()
            .await;

        let client = client_for(&server);
        let err = match method {
            "GET" => {
                let target = if name == "error404AgentNotFound" {
                    missing_agent_id
                } else {
                    agent_id
                };
                client.list(target).await.unwrap_err()
            }
            "DELETE" => client
                .revoke(agent_id, missing_webhook_id)
                .await
                .unwrap_err(),
            "POST" => {
                let req = if name == "error422ExtraFieldForbidden" {
                    CreateWebhookRequest::trigger()
                } else {
                    build_create_request(req_spec)
                };
                client.create(agent_id, &req).await.unwrap_err()
            }
            other => panic!("unexpected method {other}"),
        };

        match &err {
            WebhooksApiError::Api { status, detail } => {
                assert_eq!(*status, expected_status, "status mismatch for {name}");
                assert_eq!(detail, &expected_detail, "detail mismatch for {name}");
            }
            other => panic!("expected Api error for {name}, got {other:?}"),
        }
        assert_eq!(err.status(), Some(expected_status));
        assert_eq!(err.detail(), Some(expected_detail.as_str()));
        for diagnostic in [err.to_string(), format!("{err:?}"), format!("{err:#?}")] {
            assert!(diagnostic.contains(expected_status.as_str()));
            assert!(!diagnostic.contains(&expected_detail));
            assert!(!diagnostic.contains("caller-secret"));
            assert!(!diagnostic.contains("extra_forbidden"));
        }
        mock.assert_async().await;
    }
}

#[tokio::test]
async fn create_rejects_redirects_and_never_retries_or_logs_header_values() {
    let fixture = load_fixture();
    let case = &fixture["cases"]["createTriggerFresh"];
    let agent = fixture["agentId"].as_str().unwrap();
    let key = "private-idempotency-key";
    let request = CreateWebhookRequest::trigger().with_idempotency_key(key);
    let mut server = Server::new_async().await;
    let client = client_for(&server);
    let redirected = server.mock("POST", "/other").expect(0).create_async().await;
    for status in [201, 307, 503] {
        let body = if status == 503 {
            format!("reflected {key} {API_KEY}")
        } else {
            case["response"]["body"].to_string()
        };
        let mock = server
            .mock("POST", case["request"]["path"].as_str().unwrap())
            .match_header("idempotency-key", key)
            .with_status(status)
            .with_header("Location", "/other")
            .with_body(body)
            .expect(1)
            .create_async()
            .await;
        let error = client.create(agent, &request).await.unwrap_err();
        assert_eq!(error.status().unwrap().as_u16() as usize, status);
        let diagnostic = format!("{error} {error:?}");
        assert!(!diagnostic.contains(key));
        assert!(!diagnostic.contains(API_KEY));
        assert!(!diagnostic.contains("whsec_"));
        mock.assert_async().await;
        mock.remove_async().await;
    }
    redirected.assert_async().await;
}

#[tokio::test]
async fn fresh_and_replay_allow_idempotency_key_matching_requested_metadata() {
    let fixture = load_fixture();
    let agent = fixture["agentId"].as_str().unwrap();
    let mut server = Server::new_async().await;
    let client = client_for(&server);
    for (field, key) in [
        ("label", "nightly"),
        ("provider", "github"),
        ("sessionId", "session-a"),
    ] {
        for name in [
            "createTriggerWithIdempotencyKey",
            "createTriggerIdempotentReplay",
        ] {
            let case = &fixture["cases"][name];
            let mut req = case["request"].clone();
            req["headers"]["Idempotency-Key"] = key.into();
            req["body"][field] = key.into();
            let mut body = case["response"]["body"].clone();
            body[field] = key.into();
            let mock = server
                .mock("POST", req["path"].as_str().unwrap())
                .match_header("idempotency-key", key)
                .match_body(Matcher::Json(req["body"].clone()))
                .with_body(body.to_string())
                .expect(1)
                .create_async()
                .await;
            let receipt = client
                .create(agent, &build_create_request(&req))
                .await
                .unwrap();
            assert_eq!(receipt.secret.as_deref(), body["secret"].as_str());
            assert_eq!(receipt.label.as_deref(), body["label"].as_str());
            assert_eq!(receipt.provider.as_deref(), body["provider"].as_str());
            assert_eq!(receipt.session_id.as_deref(), body["sessionId"].as_str());
            mock.assert_async().await;
            mock.remove_async().await;
        }
    }
}

#[tokio::test]
async fn registration_matches_python_strip_only_at_request_boundaries() {
    let fixture = load_fixture();
    let agent = fixture["agentId"].as_str().unwrap();
    let mut server = Server::new_async().await;
    let client = client_for(&server);
    for (name, raw, expected) in [
        (
            "createTriggerFresh",
            [
                " \x1c github\x1d",
                "\x1e\u{a0}night\x1fly ",
                " \x1f session-a\x1c\t",
            ],
            [Some("github"), Some("night\x1fly"), Some("session-a")],
        ),
        (
            "createTriggerFresh",
            ["\x1d ", " \x1e\t", "\x1f\x1c"],
            [None, None, None],
        ),
        (
            "createChatTelegram",
            ["\x1f telegram \x1e", "\x1dops-bot\x1c", " \x1d "],
            [Some("telegram"), Some("ops-bot"), None],
        ),
    ] {
        let case = &fixture["cases"][name];
        let mut req = case["request"].clone();
        let mut body = case["response"]["body"].clone();
        for (i, field) in ["provider", "label", "sessionId"].iter().enumerate() {
            req["body"][*field] = raw[i].into();
            body[*field] = serde_json::json!(expected[i]);
        }
        let request = build_create_request(&req).with_idempotency_key("strip-check");
        for replay in [false, true] {
            if replay {
                body.as_object_mut().unwrap().remove("secret");
            }
            let mock = server
                .mock("POST", req["path"].as_str().unwrap())
                .match_header("idempotency-key", "strip-check")
                .match_body(Matcher::Json(req["body"].clone()))
                .with_body(body.to_string())
                .expect(1)
                .create_async()
                .await;
            let receipt = client.create(agent, &request).await.unwrap();
            assert_eq!(receipt.secret.as_deref(), body["secret"].as_str());
            assert_eq!(receipt.provider.as_deref(), expected[0]);
            assert_eq!(receipt.label.as_deref(), expected[1]);
            assert_eq!(receipt.session_id.as_deref(), expected[2]);
            mock.assert_async().await;
            mock.remove_async().await;
        }
    }
}

#[tokio::test]
async fn registration_rejects_malformed_or_uncorrelated_success() {
    let fixture = load_fixture();
    let agent = fixture["agentId"].as_str().unwrap();
    let case = &fixture["cases"]["createTriggerFresh"];
    let mut server = Server::new_async().await;
    let client = client_for(&server);
    for (field, value) in [
        ("secret", Value::Null),
        ("secret", "".into()),
        ("secret", "bad\nsecret".into()),
        ("secret", API_KEY.into()),
        ("secret", "private-key-reflection".into()),
        ("provider", "private-key-reflection".into()),
        ("label", "private-key-reflection".into()),
        ("sessionId", "private-key-reflection".into()),
        ("state", "revoked".into()),
        ("id", " ".into()),
        ("url", "https://example.test/agents/webhooks/other".into()),
        ("kind", "chat".into()),
        ("sessionId", "other".into()),
        ("label", case["response"]["body"]["secret"].clone()),
    ] {
        let mut body = case["response"]["body"].clone();
        body[field] = value;
        let mock = server
            .mock("POST", case["request"]["path"].as_str().unwrap())
            .with_body(body.to_string())
            .expect(1)
            .create_async()
            .await;
        let error = client
            .create(
                agent,
                &CreateWebhookRequest::trigger().with_idempotency_key("private-key-reflection"),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(error, WebhooksApiError::InvalidResponse(_)),
            "{field}"
        );
        assert!(!format!("{error:?}").contains(API_KEY));
        mock.assert_async().await;
        mock.remove_async().await;
    }
}

#[tokio::test]
async fn replay_requires_a_key_or_label_and_preserves_normalized_metadata() {
    let fixture = load_fixture();
    let agent = fixture["agentId"].as_str().unwrap();
    let case = &fixture["cases"]["createTriggerFresh"];
    let mut server = Server::new_async().await;
    let client = client_for(&server);
    let mut body = case["response"]["body"].clone();
    body.as_object_mut().unwrap().remove("secret");
    for (label, returned, accepted) in [
        (None, None, false),
        (Some(" nightly "), Some("nightly"), true),
        (Some("\x1c nightly\x1f"), Some("nightly"), true),
        (Some("\x1d \x1e"), None, false),
        (Some("night\x1fly"), Some("nightly"), false),
        (Some("nightly"), Some("\x1cnightly"), false),
    ] {
        let mut request = CreateWebhookRequest::trigger();
        if let Some(label) = label {
            request = request.with_label(label);
        }
        body["label"] = serde_json::json!(returned);
        let mock = server
            .mock("POST", case["request"]["path"].as_str().unwrap())
            .with_body(body.to_string())
            .expect(1)
            .create_async()
            .await;
        let result = client.create(agent, &request).await;
        if accepted {
            assert!(result.unwrap().secret.is_none());
        } else {
            assert!(matches!(result, Err(WebhooksApiError::InvalidResponse(_))));
        }
        mock.assert_async().await;
        mock.remove_async().await;
    }
}

#[tokio::test]
async fn list_and_revoke_verify_identity_and_state_before_returning() {
    let fixture = load_fixture();
    let agent = fixture["agentId"].as_str().unwrap();
    let mut server = Server::new_async().await;
    let client = client_for(&server);
    let list = &fixture["cases"]["listWebhooks"];
    for (field, value) in [("id", ""), ("id", " "), ("label", API_KEY)] {
        let mut body = list["response"]["body"].clone();
        body["items"][0][field] = value.into();
        let mock = server
            .mock("GET", list["request"]["path"].as_str().unwrap())
            .with_body(body.to_string())
            .expect(1)
            .create_async()
            .await;
        assert!(matches!(
            client.list(agent).await,
            Err(WebhooksApiError::InvalidResponse(_))
        ));
        mock.assert_async().await;
        mock.remove_async().await;
    }
    let case = &fixture["cases"]["revokeWebhook"];
    let id = case["response"]["body"]["id"]
        .as_str()
        .unwrap()
        .to_uppercase();
    let path = format!("/agents/deployments/{agent}/webhooks/{id}");
    for (field, value, valid) in [
        ("id", "other", false),
        ("state", "active", false),
        ("state", "revoked", true),
    ] {
        let mut body = case["response"]["body"].clone();
        body[field] = value.into();
        let mock = server
            .mock("DELETE", path.as_str())
            .with_body(body.to_string())
            .expect(1)
            .create_async()
            .await;
        let result = client.revoke(agent, &id).await;
        assert_eq!(result.is_ok(), valid);
        mock.assert_async().await;
        mock.remove_async().await;
    }
}
