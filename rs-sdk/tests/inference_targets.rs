//! Per-agent inference-target CRUD over the deployments surface. The three
//! hardcoded loopback lanes (coding/default/decision) are stored as launch env
//! metadata plus one launch secrets key each; key material travels in the
//! request body and is never echoed back.

use hypercli_sdk::{AgentInferenceTargetInput, ClientConfig, HyperCliClient};
use secrecy::SecretString;
use serde_json::{json, Value};
use url::Url;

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
fn inference_targets_parse_metadata_and_key_presence_only() {
    let mut server = mockito::Server::new();
    let response = server
        .mock("GET", "/agents/deployments/agent-1/inference-targets")
        .match_header("authorization", "Bearer test-key")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "agent_id": "agent-1",
                "launch_epoch": 7,
                "targets": [
                    {
                        "name": "coding",
                        "base_url": "https://upstream.example",
                        "model": "provider/openrouter",
                        "has_key": true
                    },
                    {"name": "decision", "base_url": "https://decide.example", "has_key": false}
                ],
            })
            .to_string(),
        )
        .create();

    let listed = client(&server)
        .deployment_inference_targets("agent-1")
        .unwrap();

    assert_eq!(listed.agent_id, "agent-1");
    assert_eq!(listed.launch_epoch, 7);
    assert_eq!(listed.targets.len(), 2);
    let coding = &listed.targets[0];
    assert_eq!(coding.name, "coding");
    assert_eq!(coding.base_url, "https://upstream.example");
    assert_eq!(coding.model.as_deref(), Some("provider/openrouter"));
    assert!(coding.has_key);
    let decision = &listed.targets[1];
    assert_eq!(decision.model, None);
    assert!(!decision.has_key);
    response.assert();
}

#[test]
fn set_inference_target_sends_the_whole_target_and_parses_the_receipt() {
    let mut server = mockito::Server::new();
    let response = server
        .mock(
            "PUT",
            "/agents/deployments/agent-1/inference-targets/coding",
        )
        .match_header("authorization", "Bearer test-key")
        .match_body(mockito::Matcher::PartialJson(json!({
            "base_url": "https://upstream.example",
            "model": "provider/openrouter",
            "key": "lane-key"
        })))
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "agent_id": "agent-1",
                "name": "coding",
                "present": true,
                "key_present": true,
                "launch_epoch": 7
            })
            .to_string(),
        )
        .create();

    let mutation = client(&server)
        .set_deployment_inference_target(
            "agent-1",
            "coding",
            AgentInferenceTargetInput {
                base_url: "https://upstream.example",
                model: Some("provider/openrouter"),
                key: Some("lane-key"),
            },
        )
        .unwrap();

    assert_eq!(mutation.agent_id, "agent-1");
    assert_eq!(mutation.name, "coding");
    assert!(mutation.present && mutation.key_present);
    assert_eq!(mutation.launch_epoch, 7);
    response.assert();
}

#[test]
fn remove_inference_target_sends_delete_and_parses_the_receipt() {
    let mut server = mockito::Server::new();
    let response = server
        .mock(
            "DELETE",
            "/agents/deployments/agent-1/inference-targets/decision",
        )
        .match_header("authorization", "Bearer test-key")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "agent_id": "agent-1",
                "name": "decision",
                "present": false,
                "key_present": false,
                "launch_epoch": 7
            })
            .to_string(),
        )
        .create();

    let mutation = client(&server)
        .remove_deployment_inference_target("agent-1", "decision")
        .unwrap();

    assert!(!mutation.present && !mutation.key_present);
    response.assert();
}

#[test]
fn inference_target_inputs_validate_client_side_without_touching_the_network() {
    let mut server = mockito::Server::new();
    let sdk = client(&server);
    let empty_slot = sdk.set_deployment_inference_target(
        "agent-1",
        " ",
        AgentInferenceTargetInput {
            base_url: "https://u",
            model: None,
            key: None,
        },
    );
    assert!(empty_slot.is_err());
    let empty_url = sdk.set_deployment_inference_target(
        "agent-1",
        "coding",
        AgentInferenceTargetInput {
            base_url: " ",
            model: None,
            key: None,
        },
    );
    assert!(empty_url.is_err());
    assert!(sdk
        .remove_deployment_inference_target("agent-1", "")
        .is_err());
}

#[test]
fn inference_target_errors_surface_as_typed_failures() {
    let mut server = mockito::Server::new();
    let response = server
        .mock(
            "PUT",
            "/agents/deployments/agent-1/inference-targets/coding",
        )
        .with_status(409)
        .with_header("content-type", "application/json")
        .with_body(
            json!({"detail": "Agent inference targets can only be changed while stopped"})
                .to_string(),
        )
        .create();

    let error = client(&server)
        .set_deployment_inference_target(
            "agent-1",
            "coding",
            AgentInferenceTargetInput {
                base_url: "https://u",
                model: None,
                key: None,
            },
        )
        .unwrap_err();

    let message = format!("{error}");
    assert!(message.contains("409"), "{message}");
    response.assert();
}

#[test]
fn wire_shapes_stay_backward_compatible() {
    // The listing must keep tolerating a missing optional model and an empty
    // targets array for agents with no configured target yet.
    let list: hypercli_sdk::AgentInferenceTargetList =
        serde_json::from_value(json!({"agent_id": "agent-1", "targets": []})).unwrap();
    assert!(list.targets.is_empty());
    assert_eq!(list.launch_epoch, 0);
}
