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
        format!("HyperCLI returned an invalid response: invalid JSON ({expected})")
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
        "Eof at line 2 column 23",
        |client| client.get_deployment_routes("demo").unwrap_err(),
    );
}

#[test]
fn truncated_invoice_omits_notes() {
    check_decode_error(
        "/product/api/billing/invoices/demo",
        "billing.get_invoice",
        r#"{"notes":"invoice-canary","#,
        "Eof at line 1 column 26",
        |client| client.billing().get_invoice("demo").unwrap_err(),
    );
}

#[test]
fn non_json_omits_page_contents() {
    check_decode_error(
        "/agents/deployments/demo",
        "get_deployment",
        "<html>page-canary</html>",
        "Syntax at line 1 column 1",
        |client| client.get_deployment("demo").unwrap_err(),
    );
}
