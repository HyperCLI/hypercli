//! Live public-default and per-Agent base prompt SDK contracts.

use hypercli_sdk::{
    AgentPromptResolution, AgentPromptSource, ClientConfig, CreateDeploymentRequest, Deployment,
    HyperCliClient, ManagedRuntime, Nullable, UpdateDeploymentRequest,
};
use secrecy::SecretString;
use serde_json::{json, Value};
use url::Url;

const DIGEST: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const AGENT_ID: &str = "agent/exact & ?";

fn valid() -> Value {
    json!({
        "schema": "hypercli-prompt/v1",
        "appVersion": "0.16.0",
        "revision": format!("prompt-v1-{DIGEST}"),
        "digest": DIGEST,
        "source": "default",
        "agentId": AGENT_ID,
        "prompt": "# Public default\n",
    })
}

fn client(server: &mockito::ServerGuard) -> HyperCliClient {
    HyperCliClient::new(ClientConfig {
        api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
        api_key: SecretString::from("test-key"),
        trace_file: None,
        timeout: None,
    })
    .unwrap()
}

#[test]
fn resolve_prompt_uses_exact_id_and_existing_authenticated_http() {
    let mut server = mockito::Server::new();
    let response = server
        .mock("GET", "/agents/base/resolve")
        .match_query(mockito::Matcher::UrlEncoded(
            "agent_id".to_owned(),
            AGENT_ID.to_owned(),
        ))
        .match_header("authorization", "Bearer test-key")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(valid().to_string())
        .create();

    let resolved: AgentPromptResolution = client(&server).resolve_prompt(AGENT_ID).unwrap();

    assert_eq!(resolved.schema, "hypercli-prompt/v1");
    assert_eq!(resolved.app_version, "0.16.0");
    assert_eq!(resolved.revision, format!("prompt-v1-{DIGEST}"));
    assert_eq!(resolved.digest, DIGEST);
    assert_eq!(resolved.source, AgentPromptSource::Default);
    assert_eq!(resolved.agent_id.as_deref(), Some(AGENT_ID));
    assert_eq!(resolved.prompt, "# Public default\n");
    response.assert();
}

#[test]
fn empty_default_and_override_prompts_are_returned_without_fallback() {
    for (source, expected, agent_id) in [
        ("default", AgentPromptSource::Default, json!(AGENT_ID)),
        ("override", AgentPromptSource::Override, Value::Null),
    ] {
        let mut server = mockito::Server::new();
        let mut payload = valid();
        payload["source"] = json!(source);
        payload["agentId"] = agent_id;
        payload["prompt"] = json!("");
        let response = server
            .mock("GET", "/agents/base/resolve")
            .match_query(mockito::Matcher::UrlEncoded(
                "agent_id".to_owned(),
                AGENT_ID.to_owned(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(payload.to_string())
            .create();

        let resolved = client(&server).resolve_prompt(AGENT_ID).unwrap();

        assert_eq!(resolved.source, expected);
        assert_eq!(resolved.prompt, "");
        response.assert();
    }
}

#[test]
fn missing_server_agent_id_is_null() {
    let mut server = mockito::Server::new();
    let mut payload = valid();
    payload.as_object_mut().unwrap().remove("agentId");
    server
        .mock("GET", "/agents/base/resolve")
        .match_query(mockito::Matcher::UrlEncoded(
            "agent_id".to_owned(),
            AGENT_ID.to_owned(),
        ))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(payload.to_string())
        .create();

    assert_eq!(
        client(&server).resolve_prompt(AGENT_ID).unwrap().agent_id,
        None
    );
}

#[test]
fn malformed_or_cross_agent_records_are_rejected_without_fallback() {
    let mut missing_prompt = valid();
    missing_prompt.as_object_mut().unwrap().remove("prompt");
    let changed = |field: &str, value: Value| {
        let mut payload = valid();
        payload[field] = value;
        payload
    };
    let payloads = vec![
        Value::Null,
        json!([]),
        json!({}),
        changed("schema", json!("hypercli-prompt/v2")),
        changed("appVersion", json!("")),
        changed("appVersion", json!("2026.1")),
        changed("digest", json!("not-a-digest")),
        changed("digest", json!(DIGEST.to_uppercase())),
        changed("revision", json!(format!("prompt-v1-{}", "b".repeat(64)))),
        changed("source", json!("disabled")),
        changed("prompt", Value::Null),
        missing_prompt,
        changed("agentId", json!(7)),
        changed("agentId", json!("")),
        changed("agentId", json!("some-other-agent")),
    ];

    for payload in payloads {
        let mut server = mockito::Server::new();
        server
            .mock("GET", "/agents/base/resolve")
            .match_query(mockito::Matcher::UrlEncoded(
                "agent_id".to_owned(),
                AGENT_ID.to_owned(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(payload.to_string())
            .create();

        let error = client(&server).resolve_prompt(AGENT_ID).unwrap_err();
        assert!(matches!(
            error,
            hypercli_sdk::HyperCliError::InvalidResponse(_)
        ));
    }

    let server = mockito::Server::new();
    assert!(client(&server).resolve_prompt(" ").is_err());
}

#[test]
fn metadata_create_and_update_keep_omit_null_and_empty_prompt_distinct() {
    let deployment: Deployment = serde_json::from_value(json!({
        "id": "agent-1",
        "state": "STOPPED",
        "meta": {"prompt": ""}
    }))
    .unwrap();
    assert_eq!(deployment.meta.prompt.as_deref(), Some(""));
    let cleared: Deployment = serde_json::from_value(json!({
        "id": "agent-1",
        "state": "STOPPED",
        "meta": {"prompt": null}
    }))
    .unwrap();
    assert_eq!(cleared.meta.prompt, None);

    let mut create = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
    create.meta = Some(json!({"ui": {"description": "preserved"}}));
    create.set_prompt(Nullable::Value(String::new()));
    let body = serde_json::to_value(&create).unwrap();
    assert_eq!(body["meta"]["prompt"], json!(""));
    assert_eq!(body["meta"]["ui"]["description"], json!("preserved"));
    create.set_prompt(Nullable::Null);
    assert_eq!(
        serde_json::to_value(&create).unwrap()["meta"]["prompt"],
        Value::Null
    );

    assert!(serde_json::to_value(UpdateDeploymentRequest::default())
        .unwrap()
        .as_object()
        .unwrap()
        .get("prompt")
        .is_none());
    for (prompt, expected) in [
        (Nullable::Null, Value::Null),
        (Nullable::Value(String::new()), json!("")),
        (
            Nullable::Value("# Override".to_owned()),
            json!("# Override"),
        ),
    ] {
        let update = UpdateDeploymentRequest {
            prompt: Some(prompt),
            ..Default::default()
        };
        assert_eq!(serde_json::to_value(update).unwrap()["prompt"], expected);
    }
}
