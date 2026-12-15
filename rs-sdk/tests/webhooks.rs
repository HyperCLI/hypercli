use std::path::Path;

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
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/webhooks-registration.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|err| panic!("failed to read fixture {}: {err}", path.display()));
    serde_json::from_str(&raw).expect("fixture must be valid JSON")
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
    let resp = &fixture["cases"]["revokeWebhook"]["response"];

    let mut server = Server::new_async().await;
    let mock = server
        .mock(
            "DELETE",
            "/agents/deployments/agent%2Fwith%20space/webhooks/wh%231%2F2",
        )
        .match_header("authorization", format!("Bearer {API_KEY}").as_str())
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(resp["body"].to_string())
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
        mock.assert_async().await;
    }
}
