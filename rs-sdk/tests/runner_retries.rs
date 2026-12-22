use hypercli_sdk::{ClientConfig, HyperCliClient};
use reqwest::StatusCode;

fn retry_on_503() -> reqwest::retry::Builder {
    reqwest::retry::for_host("127.0.0.1")
        .no_budget()
        .max_retries_per_request(1)
        .classify_fn(|response| {
            if response.status() == Some(StatusCode::SERVICE_UNAVAILABLE) {
                response.retryable()
            } else {
                response.success()
            }
        })
}

fn client(server: &mockito::Server) -> HyperCliClient {
    HyperCliClient::with_http_builders(
        ClientConfig {
            api_base: format!("{}/agents", server.url()).parse().unwrap(),
            api_key: "test-key".into(),
            trace_file: None,
            timeout: None,
        },
        server.url().parse().unwrap(),
        reqwest::blocking::Client::builder()
            .no_proxy()
            .retry(retry_on_503()),
        reqwest::Client::builder().no_proxy().retry(retry_on_503()),
    )
    .unwrap()
}

#[test]
fn injected_blocking_policy_does_not_retry_status() {
    let mut server = mockito::Server::new();
    let mock = server
        .mock("GET", "/agents/status")
        .with_status(503)
        .expect(1)
        .create();
    let error = client(&server).status().unwrap_err();
    assert_eq!(error.status(), Some(StatusCode::SERVICE_UNAVAILABLE));
    mock.assert();
}

async fn assert_single_attempt(method: &str) {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/runner_registration.json")).unwrap();
    let id = fixture["runner_id"].as_str().unwrap();
    let request = serde_json::from_value(fixture["request"].clone()).unwrap();
    let mut server = mockito::Server::new_async().await;
    let client = client(&server);
    let runners = client.runners();
    let root = "/agents/runners";
    let path = format!("{root}/{id}");
    let endpoint = if method == "POST" { root } else { &path };
    let mock = server
        .mock(method, endpoint)
        .with_status(503)
        .expect(1)
        .create_async()
        .await;
    let status = match method {
        "POST" => runners.register(&request).await.unwrap_err().status(),
        "PATCH" => runners
            .update(id, &Default::default())
            .await
            .unwrap_err()
            .status(),
        "DELETE" => runners.delete(id).await.unwrap_err().status(),
        _ => unreachable!(),
    };
    assert_eq!(status, Some(StatusCode::SERVICE_UNAVAILABLE));
    mock.assert_async().await;
}

#[tokio::test]
async fn injected_policy_does_not_replay_registration() {
    assert_single_attempt("POST").await;
}

#[tokio::test]
async fn injected_policy_does_not_replay_update() {
    assert_single_attempt("PATCH").await;
}

#[tokio::test]
async fn injected_policy_does_not_replay_delete() {
    assert_single_attempt("DELETE").await;
}
