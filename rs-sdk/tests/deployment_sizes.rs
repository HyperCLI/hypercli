use hypercli_sdk::{
    AgentCapacity, AgentSize, ClientConfig, CreateDeploymentRequest, Deployment, DeploymentSize,
    HyperCliClient, ManagedRuntime,
};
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

fn atlas_capacity_wire() -> Value {
    json!({
        "items": [{
            "id": "agent-atlas",
            "state": "STOPPED",
            "requested_size": "atlas",
            "slot_type": "atlas",
            "meta": {"persona": "atlas"}
        }],
        "total_agents": 1,
        "max_agents_per_account": 4,
        "running_agents": 0,
        "slots": {
            "atlas": {"granted": 1, "used": 0, "available": 1},
            "large": {"granted": 2, "used": 1, "available": 1}
        },
        "agent_slots": [{
            "id": "slot-large",
            "entitlement_id": "entitlement-large",
            "plan_id": "pro",
            "size": "large",
            "agent_id": "agent-ordinary",
            "occupied": true,
            "expires_at": null
        }],
        "pooled_tpd": 1000000
    })
}

#[test]
fn public_list_decodes_the_complete_capacity_wire_shape_with_an_atlas_item() {
    let mut server = mockito::Server::new();
    let response = server
        .mock("GET", "/agents/deployments")
        .match_header("authorization", "Bearer test-key")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(atlas_capacity_wire().to_string())
        .create();

    let capacity = client(&server).list_deployments_with_capacity().unwrap();

    assert_eq!(capacity.items.len(), 1);
    assert_eq!(capacity.items[0].id, "agent-atlas");
    assert_eq!(
        capacity.items[0].requested_size,
        Some(DeploymentSize::Atlas)
    );
    assert_eq!(capacity.items[0].slot_type.as_deref(), Some("atlas"));
    assert_eq!(
        capacity.items[0]
            .meta
            .extra
            .get("persona")
            .and_then(Value::as_str),
        Some("atlas")
    );
    assert_eq!(capacity.total_agents, 1);
    assert_eq!(capacity.max_agents_per_account, 4);
    assert_eq!(capacity.running_agents, 0);
    assert_eq!(capacity.slots["atlas"].available, 1);
    assert_eq!(capacity.slots["large"].available, 1);
    assert_eq!(capacity.agent_slots.len(), 1);
    assert_eq!(capacity.agent_slots[0].id, "slot-large");
    assert_eq!(capacity.pooled_tpd, 1_000_000);
    response.assert();
}

#[test]
fn public_detail_decodes_an_atlas_deployment() {
    let mut server = mockito::Server::new();
    let response = server
        .mock("GET", "/agents/deployments/agent-atlas")
        .match_header("authorization", "Bearer test-key")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            json!({
                "id": "agent-atlas",
                "state": "STOPPED",
                "requested_size": "atlas",
                "slot_type": "atlas",
                "meta": {"persona": "atlas"}
            })
            .to_string(),
        )
        .create();

    let deployment = client(&server).get_deployment("agent-atlas").unwrap();

    assert_eq!(deployment.id, "agent-atlas");
    assert_eq!(deployment.requested_size, Some(DeploymentSize::Atlas));
    assert_eq!(deployment.slot_type.as_deref(), Some("atlas"));
    assert_eq!(
        deployment.meta.extra.get("persona").and_then(Value::as_str),
        Some("atlas")
    );
    response.assert();
}

#[test]
fn deployment_decodes_every_ordinary_requested_size() {
    for (wire, expected) in [
        ("small", DeploymentSize::Small),
        ("medium", DeploymentSize::Medium),
        ("large", DeploymentSize::Large),
    ] {
        let deployment: Deployment = serde_json::from_value(json!({
            "id": "agent-ordinary",
            "state": "RUNNING",
            "requested_size": wire
        }))
        .unwrap();
        assert_eq!(deployment.requested_size, Some(expected));
        assert_eq!(deployment.slot_type, None);
    }
}

#[test]
fn ordinary_create_serializes_the_three_agent_sizes() {
    for (size, wire) in [
        (AgentSize::Small, "small"),
        (AgentSize::Medium, "medium"),
        (AgentSize::Large, "large"),
    ] {
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        request.size = Some(size);
        assert_eq!(serde_json::to_value(request).unwrap()["size"], json!(wire));
    }
}

#[test]
fn atlas_is_rejected_as_an_ordinary_agent_slot_size() {
    assert!(serde_json::from_value::<AgentSize>(json!("atlas")).is_err());

    let error = serde_json::from_value::<AgentCapacity>(json!({
        "items": [],
        "agent_slots": [{"id": "slot-atlas", "size": "atlas"}]
    }))
    .unwrap_err();

    assert!(error.to_string().contains("atlas"));
}

#[test]
fn largest_available_size_ignores_atlas_and_selects_only_ordinary_sizes() {
    for (slots, expected) in [
        (
            json!({"atlas": {"granted": 1, "used": 0, "available": 1}}),
            None,
        ),
        (
            json!({
                "atlas": {"granted": 1, "used": 0, "available": 1},
                "small": {"granted": 1, "used": 0, "available": 1}
            }),
            Some(AgentSize::Small),
        ),
        (
            json!({
                "atlas": {"granted": 1, "used": 0, "available": 1},
                "small": {"granted": 1, "used": 0, "available": 1},
                "medium": {"granted": 1, "used": 0, "available": 1}
            }),
            Some(AgentSize::Medium),
        ),
        (
            json!({
                "atlas": {"granted": 1, "used": 0, "available": 1},
                "small": {"granted": 1, "used": 0, "available": 1},
                "medium": {"granted": 1, "used": 0, "available": 1},
                "large": {"granted": 1, "used": 0, "available": 1}
            }),
            Some(AgentSize::Large),
        ),
    ] {
        let capacity: AgentCapacity = serde_json::from_value(json!({
            "items": [],
            "slots": slots
        }))
        .unwrap();
        assert_eq!(capacity.largest_available_size(), expected);
    }
}
