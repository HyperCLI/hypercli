use hypercli_sdk::{ClientConfig, HyperCliClient, HyperCliError};

fn check_decode_error(
    path: &str,
    operation: &str,
    body: &str,
    expected: &str,
    request: impl FnOnce(&HyperCliClient) -> HyperCliError,
) {
    let mut server = mockito::Server::new();
    let dir = tempfile::tempdir().unwrap();
    let trace = dir.path().join("trace.jsonl");
    let client = HyperCliClient::with_http_builders(
        ClientConfig {
            api_base: format!("{}/agents", server.url()).parse().unwrap(),
            api_key: "".into(),
            trace_file: Some(trace.clone()),
            timeout: None,
        },
        format!("{}/product", server.url()).parse().unwrap(),
        reqwest::blocking::Client::builder().no_proxy(),
        reqwest::Client::builder().no_proxy(),
    )
    .unwrap();
    let response = server.mock("GET", path).with_body(body).create();
    let error = request(&client);
    response.assert();
    let log = std::fs::read_to_string(trace).unwrap();
    assert!(matches!(error, HyperCliError::InvalidResponse(_)));
    assert!(!error.to_string().contains("canary"), "{error}");
    assert!(!format!("{error:?}").contains("canary"));
    assert!(!log.contains("canary"));
    assert_eq!(
        error.to_string(),
        format!("HyperCLI returned an invalid response: {expected}")
    );
    let event: serde_json::Value = serde_json::from_str(&log).unwrap();
    assert_eq!(event["operation"], operation);
    assert_eq!(event["method"], "GET");
    assert_eq!(event["response"]["status"], 200);
    assert_eq!(event["outcome"], "decode_error");
    assert_eq!(event["error"], error.to_string());
}

#[test]
fn truncated_routes_omit_token() {
    check_decode_error(
        "/agents/deployments/demo/routes",
        "get_deployment_routes",
        "{\"routes\":{\"desktop\":{\n\"token\":\"route-canary\",",
        "invalid JSON (Eof at line 2 column 23)",
        |client| client.get_deployment_routes("demo").unwrap_err(),
    );
}

#[test]
fn truncated_invoice_omits_notes() {
    check_decode_error(
        "/product/api/billing/invoices/demo",
        "billing.get_invoice",
        r#"{"notes":"invoice-canary","#,
        "invalid JSON (Eof at line 1 column 26)",
        |client| client.billing().get_invoice("demo").unwrap_err(),
    );
}

#[test]
fn non_json_omits_page_contents() {
    check_decode_error(
        "/agents/deployments/demo",
        "get_deployment",
        "<html>page-canary</html>",
        "invalid JSON (Syntax at line 1 column 1)",
        |client| client.get_deployment("demo").unwrap_err(),
    );
}

#[test]
fn typed_invoice_mismatch_omits_values_and_keys() {
    check_decode_error(
        "/product/api/billing/invoices/demo",
        "billing.get_invoice",
        r#"{"amount":"invoice-canary","key-canary":true}"#,
        "unexpected JSON shape; response was object with fields: 2",
        |client| client.billing().get_invoice("demo").unwrap_err(),
    );
}

#[test]
fn typed_agents_mismatch_omits_scalars_and_nested_values() {
    for (body, shape) in [
        (r#""agents-canary""#, "JSON string"),
        (
            r#"{"capabilities":"agents-canary"}"#,
            "object with fields: 1",
        ),
        (r#"{"capabilities":[314159265]}"#, "object with fields: 1"),
    ] {
        check_decode_error(
            "/agents/me",
            "me",
            body,
            &format!("unexpected JSON shape; response was {shape}"),
            |client| client.agents_me().unwrap_err(),
        );
    }
}

#[test]
fn safe_route_reason_survives_without_untrusted_field_names() {
    check_decode_error(
        "/agents/deployments/demo",
        "get_deployment",
        r#"{"id":"demo","routes":"route-canary","key-canary":0}"#,
        "deployment routes must be an object; response was object with fields: 3",
        |client| client.get_deployment("demo").unwrap_err(),
    );
}

#[test]
fn entitlement_mismatch_is_a_traced_decode_error() {
    check_decode_error(
        "/agents/entitlements/instances",
        "entitlements/instances",
        r#"{"items":"entitlement-canary"}"#,
        "unexpected JSON shape; response was JSON string",
        |client| client.entitlement_instances().unwrap_err(),
    );
}

#[test]
fn model_mismatch_is_a_traced_decode_error() {
    check_decode_error(
        "/product/v1/models",
        "models.list",
        r#"{"data":[{"id":314159265}, "model-canary"]}"#,
        "unexpected JSON shape; response was array of 2 items",
        |client| client.models().list().unwrap_err(),
    );
}

#[test]
fn log_mismatches_omit_transport_and_capture_values() {
    for (body, expected) in [
        (
            r#"{"transport":"transport-canary"}"#,
            "unknown deployment logs transport",
        ),
        (
            r#"{"transport":"runner","captures":"log-canary"}"#,
            "unexpected JSON shape; response was object with fields: 2",
        ),
    ] {
        check_decode_error(
            "/agents/deployments/demo/logs",
            "get_deployment_logs",
            body,
            expected,
            |client| {
                client
                    .get_deployment_logs("demo", &Default::default())
                    .unwrap_err()
            },
        );
    }
}
