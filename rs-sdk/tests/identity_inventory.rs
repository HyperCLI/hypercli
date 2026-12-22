use hypercli_sdk::{AgentCapacity, AuthMe, Deployment, HyperAgentSubscriptionSummary};
use serde_json::json;

#[test]
fn deployment_preserves_top_level_routes_without_debug_disclosure() {
    let data = json!({"id":"a","routes":{"desktop":{"prefix":"live","token":"route-canary"}},
        "launch_config":{"routes":{"shell":{"prefix":"stored"}}}});
    let row: Deployment = serde_json::from_value(data.clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&row).unwrap()["routes"],
        data["routes"]
    );
    assert_eq!(row.routes()["desktop"]["prefix"], "live");
    assert!(!row.routes().contains_key("shell"));
    assert!(!format!("{row:?}").contains("route-canary"));
    assert!(!format!("{:?}", row.routes).contains("route-canary"));
}

#[test]
fn only_absent_or_null_routes_fall_back_to_stored_routes() {
    let mut data = json!({"id":"a","launch_config":{"routes":{"shell":{"prefix":"stored"}}}});
    let parse = |value| serde_json::from_value::<Deployment>(value).unwrap();
    assert_eq!(parse(data.clone()).routes()["shell"]["prefix"], "stored");
    data["routes"] = json!(null);
    assert_eq!(parse(data.clone()).routes()["shell"]["prefix"], "stored");
    data["routes"] = json!({});
    assert!(parse(data).routes().is_empty());
    assert!(parse(json!({"id":"a"})).routes().is_empty());
    assert!(parse(json!({"id":"a","launch_config":{"routes":[]}}))
        .routes()
        .is_empty());
}

#[test]
fn inventory_requires_items_or_a_bare_array() {
    for malformed in [json!({}), json!({"total_agents":0}), json!({"items":null})] {
        assert!(serde_json::from_value::<AgentCapacity>(malformed).is_err());
    }
    for empty in [json!([]), json!({"items":[]})] {
        assert!(serde_json::from_value::<AgentCapacity>(empty)
            .unwrap()
            .items
            .is_empty());
    }
}

#[test]
fn bare_inventory_retains_the_rows() {
    let inventory: AgentCapacity = serde_json::from_value(json!([{"id":"a"}])).unwrap();
    assert_eq!(inventory.items[0].id, "a");
    assert_eq!(inventory.total_agents, 1);
}

#[test]
fn inventory_derives_only_unreported_counts() {
    let items = json!([
        {"id":"a","state":"RUNNING"}, {"id":"b","state":"STARTING"},
        {"id":"c","state":"stopped"}, {"id":"d","state":"ARCHIVING"}
    ]);
    for (data, expected) in [
        (items.clone(), (4, 2)),
        (json!({"items":items}), (4, 2)),
        (
            json!({"items":items,"total_agents":null,"running_agents":null}),
            (4, 2),
        ),
        (json!({"items":items,"total_agents":0}), (0, 2)),
        (json!({"items":items,"running_agents":0}), (4, 0)),
    ] {
        let page: AgentCapacity = serde_json::from_value(data).unwrap();
        assert_eq!((page.total_agents, page.running_agents), expected);
    }
}

#[test]
fn inventory_preserves_resource_values_timestamps_and_capacity() {
    let inventory: AgentCapacity = serde_json::from_value(json!({
        "total_agents": 9, "running_agents": 3, "items": [
            {"id":"a","name":"slug","display_name":"Display","cpu":1.5,"memory":4,
             "created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-02T00:00:00Z",
             "started_at":"2026-01-01T01:00:00Z","stopped_at":"2026-01-02T01:00:00Z"},
            {"id":"b","cpu":null,"memory":null,"started_at":null,"stopped_at":null}
        ]
    }))
    .unwrap();
    assert_eq!((inventory.total_agents, inventory.running_agents), (9, 3));
    let row = &inventory.items[0];
    assert_eq!(row.name, "slug");
    assert_eq!(row.display_name.as_deref(), Some("Display"));
    assert_eq!((row.cpu, row.memory), (Some(1.5), Some(4)));
    assert_eq!(row.created_at.as_deref(), Some("2026-01-01T00:00:00Z"));
    assert_eq!(row.updated_at.as_deref(), Some("2026-01-02T00:00:00Z"));
    assert_eq!(row.started_at.as_deref(), Some("2026-01-01T01:00:00Z"));
    assert_eq!(row.stopped_at.as_deref(), Some("2026-01-02T01:00:00Z"));
    let other = &inventory.items[1];
    assert_eq!((other.cpu, other.memory), (None, None));
    assert!(
        other.display_name.is_none() && other.started_at.is_none() && other.stopped_at.is_none()
    );
}

#[test]
fn product_identity_keeps_source_fields_and_external_id_precedence() {
    let mut data = json!({"user_id":"u","orchestra_user_id":"o","external_id":"explicit",
        "privy_user_id":"p","wallet_address":"0xABC","turnkey_org_id":"org","user_type":"person"});
    let auth: AuthMe = serde_json::from_value(data.clone()).unwrap();
    assert_eq!(auth.orchestra_user_id.as_deref(), Some("o"));
    assert_eq!(auth.privy_user_id.as_deref(), Some("p"));
    assert_eq!(auth.wallet_address.as_deref(), Some("0xABC"));
    assert_eq!(auth.user_type.as_deref(), Some("person"));
    assert_eq!(auth.external_id.as_deref(), Some("explicit"));
    for (field, expected) in [
        ("external_id", "p"),
        ("privy_user_id", "wallet:0xabc"),
        ("wallet_address", "turnkey:org"),
        ("turnkey_org_id", "orchestra:u"),
    ] {
        data[field] = json!("");
        let auth: AuthMe = serde_json::from_value(data.clone()).unwrap();
        assert_eq!(auth.external_id.as_deref(), Some(expected));
    }
}

#[test]
fn auth_runtime_accepts_both_id_aliases() {
    for data in [
        json!({"user_id":"u","runtime":{"runtime":"agent","agentId":"a"}}),
        json!({"user_id":"u","runtime":"agent","runtime_agent_id":"a"}),
        json!({"user_id":"u","runtime":{"runtime":"agent","agent_id":"","agentId":"a"}}),
        json!({"user_id":"u","runtime":"agent","agent_id":"","runtime_agent_id":"a"}),
        json!({"user_id":"u","runtime":{"runtime":"agent","agent_id":"a","agentId":"b"}}),
        json!({"user_id":"u","runtime":"agent","agent_id":"a","runtime_agent_id":"b"}),
    ] {
        let auth: AuthMe = serde_json::from_value(data).unwrap();
        assert_eq!(auth.runtime_agent_id(), Some("a"));
    }
    let owner: AuthMe =
        serde_json::from_value(json!({"user_id":"u","runtime_agent_id":"a"})).unwrap();
    assert!(!owner.is_runtime_agent());
    assert_eq!(owner.runtime_agent_id(), None);
    let nested: AuthMe = serde_json::from_value(json!({
        "user_id":"u","runtime":{"runtime":"agent","agent_id":""},"agent_id":"unrelated"
    }))
    .unwrap();
    assert_eq!(nested.runtime_agent_id(), None);
}

#[test]
fn inventory_only_and_explicit_billing_values_are_distinct() {
    let inventory: HyperAgentSubscriptionSummary = serde_json::from_value(json!({
        "slot_inventory":{"small":{"granted":1,"occupied":1}}
    }))
    .unwrap();
    assert!(inventory.inventory_only);
    assert_eq!(inventory.slot_inventory["small"].used, 1);
    assert!(inventory.reported_billing_fields.is_empty());

    let inactive: HyperAgentSubscriptionSummary = serde_json::from_value(json!({
        "slot_inventory":{}, "active_entitlement_count":0,
        "billing_reset_at":null, "current_subscription_id":null, "entitlement_items":[]
    }))
    .unwrap();
    assert!(!inactive.inventory_only);
    assert!(!inactive.has_active_plan());
    assert_eq!(
        inactive.reported_billing_fields,
        [
            "entitlement_items",
            "current_subscription_id",
            "billing_reset_at"
        ]
    );
}

#[test]
fn legacy_subscription_counts_and_ids_fill_absent_entitlement_fields() {
    let summary: HyperAgentSubscriptionSummary = serde_json::from_value(json!({
        "current_subscription_id":"s","active_subscription_count":2
    }))
    .unwrap();
    assert_eq!(summary.active_entitlement_count, 2);
    assert_eq!(summary.current_entitlement_id.as_deref(), Some("s"));
    let explicit: HyperAgentSubscriptionSummary = serde_json::from_value(json!({
        "current_subscription_id":"s","active_subscription_count":2,
        "current_entitlement_id":null,"active_entitlement_count":0
    }))
    .unwrap();
    assert_eq!(explicit.active_entitlement_count, 0);
    assert_eq!(explicit.current_entitlement_id, None);
    assert_eq!(
        explicit.reported_billing_fields,
        ["current_subscription_id"]
    );
}
