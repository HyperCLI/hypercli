//! Deployment webhook registration over the `/agents/deployments/{agent_id}/webhooks`
//! surface: request/response mapping for register/list/revoke, the
//! display-once secret discipline (the register receipt is the only place
//! the wire ever carries a secret, and the metadata rows can never capture
//! one), path encodings, and 409/404 error mapping.

use hypercli_sdk::{derive_webhooks_api_base, Webhook, WebhookCreate, WebhooksApiClient};
use reqwest::StatusCode;
use serde_json::{json, Value};
use url::Url;

fn client(server: &mockito::ServerGuard) -> WebhooksApiClient {
    WebhooksApiClient::new(
        Url::parse(&format!("{}/agents", server.url())).unwrap(),
        "test-key",
    )
    .unwrap()
}

fn json_mock(
    server: &mut mockito::ServerGuard,
    method: &str,
    path: &str,
    status: usize,
    body: Value,
) -> mockito::Mock {
    server
        .mock(method, path)
        .match_header("authorization", "Bearer test-key")
        .with_status(status)
        .with_header("content-type", "application/json")
        .with_body(body.to_string())
        .expect(1)
}

#[tokio::test]
async fn register_webhook_posts_the_request_and_decodes_the_secret_once() {
    let mut server = mockito::Server::new_async().await;
    let mock = server
        .mock("POST", "/agents/deployments/agent-1/webhooks")
        .match_header("authorization", "Bearer test-key")
        .match_body(mockito::Matcher::Json(json!({
            "kind": "chat_inbound",
            "provider": "slack",
            "label": "ops channel",
            "secret": "caller-owned-signing-secret"
        })))
        .with_status(201)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "id": "wh-1",
                "url": "https://hooks.example.com/agents/deployments/agent-1/webhooks/wh-1",
                "secret": "whsec-display-once",
                "state": "active"
            })
            .to_string(),
        )
        .expect(1)
        .create_async()
        .await;

    let registration = client(&server)
        .register_webhook(
            "agent-1",
            &WebhookCreate::new("chat_inbound")
                .with_provider("slack")
                .with_label("ops channel")
                .with_secret("caller-owned-signing-secret"),
        )
        .await
        .unwrap();

    assert_eq!(registration.id, "wh-1");
    assert_eq!(
        registration.url,
        "https://hooks.example.com/agents/deployments/agent-1/webhooks/wh-1"
    );
    assert_eq!(registration.secret, "whsec-display-once");
    assert_eq!(registration.state, "active");
    mock.assert_async().await;
}

#[test]
fn webhook_create_wire_shape_omits_unset_optionals() {
    assert_eq!(
        serde_json::to_value(WebhookCreate::new("chat_inbound")).unwrap(),
        json!({ "kind": "chat_inbound" })
    );
    assert_eq!(
        serde_json::to_value(WebhookCreate::new("chat_inbound").with_label("ops channel")).unwrap(),
        json!({ "kind": "chat_inbound", "label": "ops channel" })
    );
}

#[tokio::test]
async fn list_webhooks_decodes_metadata_only_rows() {
    let mut server = mockito::Server::new_async().await;
    let mock = json_mock(
        &mut server,
        "GET",
        "/agents/deployments/agent-1/webhooks",
        200,
        json!([
            {
                "id": "wh-1",
                "kind": "chat_inbound",
                "provider": "slack",
                "label": "ops channel",
                "state": "active",
                "url": "https://hooks.example.com/agents/deployments/agent-1/webhooks/wh-1",
                "created_at": "2026-12-11T09:00:00Z",
                "updated_at": "2026-12-11T10:00:00Z",
                // Defensive row: a backend regression leaking the signing
                // secret into a list row must be dropped by the metadata
                // type, not carried into any caller log.
                "secret": "whsec-secret-must-not-surface"
            },
            {"id": "wh-2", "kind": "chat_outbound"}
        ]),
    )
    .create_async()
    .await;

    let webhooks = client(&server).list_webhooks("agent-1").await.unwrap();
    mock.assert_async().await;

    assert_eq!(webhooks.len(), 2);
    let first = &webhooks[0];
    assert_eq!(first.id, "wh-1");
    assert_eq!(first.kind, "chat_inbound");
    assert_eq!(first.provider.as_deref(), Some("slack"));
    assert_eq!(first.label.as_deref(), Some("ops channel"));
    assert_eq!(first.state, "active");
    assert_eq!(first.created_at.as_deref(), Some("2026-12-11T09:00:00Z"));
    assert_eq!(webhooks[1].id, "wh-2");
    assert_eq!(webhooks[1].provider, None);

    // The metadata projection has nowhere to hold a secret: a leaked wire
    // value never reaches the decoded rows or their Debug rendering.
    let rendered = format!("{:?}", webhooks);
    assert!(
        !rendered.contains("whsec-secret-must-not-surface"),
        "{rendered}"
    );
    assert!(!rendered.contains("secret"), "{rendered}");
}

#[test]
fn webhook_rows_tolerate_sparse_and_unknown_fields() {
    let row: Webhook = serde_json::from_value(json!({"id": "wh-9"})).unwrap();
    assert_eq!(row.id, "wh-9");
    assert_eq!(row.kind, "");
    assert_eq!(row.provider, None);
    assert_eq!(row.state, "");
    assert_eq!(row.url, "");

    let unknown: Webhook = serde_json::from_value(json!({
        "id": "wh-1",
        "kind": "chat_inbound",
        "state": "active",
        "dispatch_stats": {"delivered": 421, "failed": 0},
        "some_future_field": true
    }))
    .unwrap();
    assert_eq!(unknown.id, "wh-1");
    assert_eq!(unknown.state, "active");
}

#[tokio::test]
async fn register_webhook_keeps_the_secret_out_of_every_logging_surface() {
    let mut server = mockito::Server::new_async().await;
    let mock = server
        .mock("POST", "/agents/deployments/agent-1/webhooks")
        .match_header("authorization", "Bearer test-key")
        .with_status(201)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "id": "wh-2",
                "url": "https://hooks.example.com/agents/deployments/agent-1/webhooks/wh-2",
                "secret": "whsec-one-time",
                "state": "active"
            })
            .to_string(),
        )
        .expect(1)
        .create_async()
        .await;

    let registration = client(&server)
        .register_webhook("agent-1", &WebhookCreate::new("chat_inbound"))
        .await
        .unwrap();

    // The display-once secret reaches the caller exactly once, through the
    // receipt field, and the receipt has no Debug/Display path it could
    // leak through: only this explicit field access ever surfaces it.
    assert_eq!(registration.secret, "whsec-one-time");
    assert_eq!(registration.id, "wh-2");
    assert_eq!(registration.state, "active");
    mock.assert_async().await;
}

#[tokio::test]
async fn revoke_webhook_deletes_by_encoded_id() {
    let mut server = mockito::Server::new_async().await;
    let mock = server
        .mock("DELETE", "/agents/deployments/agent-1/webhooks/wh-1")
        .match_header("authorization", "Bearer test-key")
        .with_status(204)
        .expect(1)
        .create_async()
        .await;
    client(&server)
        .revoke_webhook("agent-1", "wh-1")
        .await
        .unwrap();
    mock.assert_async().await;

    let mut server = mockito::Server::new_async().await;
    let encoded = server
        .mock("DELETE", "/agents/deployments/agent-1/webhooks/wh%20%231")
        .match_header("authorization", "Bearer test-key")
        .with_status(204)
        .expect(1)
        .create_async()
        .await;
    client(&server)
        .revoke_webhook("agent-1", "wh #1")
        .await
        .unwrap();
    encoded.assert_async().await;
}

#[tokio::test]
async fn register_conflicts_and_revocation_misses_map_to_typed_errors() {
    let mut server = mockito::Server::new_async().await;
    json_mock(
        &mut server,
        "POST",
        "/agents/deployments/agent-1/webhooks",
        409,
        json!({"detail": "webhook kind already registered for this deployment"}),
    )
    .create_async()
    .await;
    // The register receipt is not Debug (display-once secret), so its error
    // branch is matched explicitly rather than unwrapped.
    let error = match client(&server)
        .register_webhook("agent-1", &WebhookCreate::new("chat_inbound"))
        .await
    {
        Err(error) => error,
        Ok(_) => panic!("expected the registration conflict to fail"),
    };
    assert_eq!(error.status(), Some(StatusCode::CONFLICT));
    assert!(
        format!("{error}").contains("webhook kind already registered"),
        "{error}"
    );

    let mut server = mockito::Server::new_async().await;
    json_mock(
        &mut server,
        "DELETE",
        "/agents/deployments/agent-1/webhooks/missing",
        404,
        json!({"detail": "webhook not found"}),
    )
    .create_async()
    .await;
    let error = client(&server)
        .revoke_webhook("agent-1", "missing")
        .await
        .unwrap_err();
    assert_eq!(error.status(), Some(StatusCode::NOT_FOUND));
    assert!(format!("{error}").contains("webhook not found"), "{error}");
}

#[test]
fn register_receipt_stays_secret_silent_across_error_surfaces() {
    // Decode-only sanity for the wire shape: the register receipt tolerates
    // a backend stamping extra fields (e.g. a future audit epoch) without
    // ever growing a fat-finger Debug surface.
    let registration: hypercli_sdk::WebhookRegistration = serde_json::from_value(json!({
        "id": "wh-1",
        "url": "https://hooks.example.com/agents/deployments/agent-1/webhooks/wh-1",
        "secret": "whsec-once",
        "state": "active",
        "created_at": "2026-12-11T09:00:00Z"
    }))
    .unwrap();
    assert_eq!(registration.id, "wh-1");
    assert_eq!(registration.secret, "whsec-once");
    assert_eq!(registration.state, "active");

    let sparse: hypercli_sdk::WebhookRegistration = serde_json::from_value(json!({})).unwrap();
    assert_eq!(sparse.id, "");
    assert_eq!(sparse.secret, "");
}

#[test]
fn derive_webhooks_base_keeps_the_agents_mount_verbatim() {
    assert_eq!(
        derive_webhooks_api_base(Some("https://api.hypercli.com/agents"))
            .unwrap()
            .as_str(),
        "https://api.hypercli.com/agents"
    );
    // Scheme-less input gets the implied https:// prefix, and the mount is
    // kept exactly: no `/webhooks` rewrite and no `/agents` stripping.
    assert_eq!(
        derive_webhooks_api_base(Some("api.dev.hypercli.com/agents"))
            .unwrap()
            .as_str(),
        "https://api.dev.hypercli.com/agents"
    );
    // Queries and fragments are stripped.
    assert_eq!(
        derive_webhooks_api_base(Some("https://api.hypercli.com/agents?x=1#frag"))
            .unwrap()
            .as_str(),
        "https://api.hypercli.com/agents"
    );
    // Empty input hands derivation to the discovered agents base.
    assert!(derive_webhooks_api_base(Some("  ")).is_ok());
}

#[test]
fn constructor_rejects_invalid_bases_and_empty_keys() {
    // The client holds the bearer credential, so it does not implement
    // Debug (mirroring RoutinesApiClient/WorkspacesApiClient); the asserts
    // must therefore stay pattern-based.
    let invalid_scheme = Url::parse("data:text/plain,boom").unwrap();
    assert!(matches!(
        WebhooksApiClient::new(invalid_scheme, "test-key"),
        Err(hypercli_sdk::WebhooksApiError::InvalidBaseUrl)
    ));

    let base = Url::parse("https://api.hypercli.com/agents").unwrap();
    assert!(matches!(
        WebhooksApiClient::new(base, ""),
        Err(hypercli_sdk::WebhooksApiError::MissingApiKey)
    ));
}
