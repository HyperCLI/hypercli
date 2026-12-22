use hypercli_sdk::{AvailableGpu, ClientConfig, HyperCliClient};
use mockito::Server;
use serde_json::json;

fn client(server: &Server) -> HyperCliClient {
    HyperCliClient::new_with_product_api_base(
        ClientConfig {
            api_base: format!("{}/agents", server.url()).parse().unwrap(),
            api_key: "fixture".into(),
            trace_file: None,
            timeout: None,
        },
        server.url().parse().unwrap(),
    )
    .unwrap()
}

fn list(gpu: Option<&str>, region: Option<&str>) -> Vec<AvailableGpu> {
    let mut server = Server::new();
    let types = json!({
        "a": {"name": "Alpha", "configs": [
            {"gpu_count": 2, "cpu_cores": 1.5, "memory_gb": 12, "storage_gb": 90,
             "regions": ["west", "west-2"]},
            {"gpu_count": 2, "memory_gb": 24, "regions": ["west"]},
            {"gpu_count": 4, "regions": []}
        ]},
        "ab": {"configs": [{"regions": ["west"]}]}
    });
    let regions = json!({"west": {"description": "West", "country": "XX"}});
    let pricing = json!({"a_x2": {
        "west": {"interruptible": 0, "on-demand": 1.25},
        "west-2": {"on-demand": 2.5}
    }});
    let mocks = [
        ("/instances/types", types),
        ("/instances/regions", regions),
        ("/instances/pricing", pricing),
    ]
    .map(|(path, data)| {
        server
            .mock("GET", path)
            .with_body(data.to_string())
            .expect(1)
            .create()
    });
    let rows = client(&server)
        .instances()
        .list_available(gpu, region)
        .unwrap();
    for mock in mocks {
        mock.assert();
    }
    rows
}

#[test]
fn list_available_keeps_each_configuration_and_joins_regional_prices() {
    let rows = list(None, None);
    assert_eq!(rows.len(), 4);
    assert_eq!(
        rows[0],
        AvailableGpu {
            gpu_type: "a".into(),
            gpu_name: "Alpha".into(),
            gpu_count: 2,
            cpu_cores: 1.5,
            memory_gb: 12.0,
            storage_gb: 90.0,
            region: "west".into(),
            region_name: "West".into(),
            country: "XX".into(),
            price_spot: Some(0.0),
            price_on_demand: Some(1.25),
        }
    );
    assert_eq!(rows[1].region_name, "west-2");
    assert_eq!(rows[1].country, "");
    assert_eq!(rows[1].price_spot, None);
    assert_eq!(rows[1].price_on_demand, Some(2.5));
    assert_eq!(rows[2].memory_gb, 24.0);
    assert_eq!(rows[3].gpu_name, "ab");
    assert_eq!(rows[3].price_spot, None);
    assert_eq!(rows[3].price_on_demand, None);
}

#[test]
fn list_available_filters_exact_ids_independently_and_together() {
    let rows = list(None, None);
    assert_eq!(list(Some("a"), None), rows[..3]);
    assert_eq!(list(None, Some("west-2")), rows[1..2]);
    assert_eq!(
        list(Some("a"), Some("west")),
        [rows[0].clone(), rows[2].clone()]
    );
    assert!(list(Some("A"), None).is_empty());
    assert!(list(None, Some("West")).is_empty());
}

#[test]
fn list_available_propagates_catalog_errors() {
    let mut server = Server::new();
    let types = server
        .mock("GET", "/instances/types")
        .with_body("{}")
        .create();
    let regions = server
        .mock("GET", "/instances/regions")
        .with_body("{}")
        .create();
    let pricing = server
        .mock("GET", "/instances/pricing")
        .with_status(403)
        .create();
    let error = client(&server)
        .instances()
        .list_available(None, None)
        .unwrap_err();
    assert_eq!(error.status().unwrap().as_u16(), 403);
    types.assert();
    regions.assert();
    pricing.assert();
}
