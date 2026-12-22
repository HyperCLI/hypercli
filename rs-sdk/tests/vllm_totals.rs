use hypercli_sdk::{ClientConfig, HyperCliClient, VllmTotals};
use mockito::{Matcher, Server, ServerGuard};
use secrecy::SecretString;
use serde_json::json;
use url::Url;

const RAW: &str = include_str!("fixtures/vllm-totals.prom");
const SCRIPT: &str = "import sys, urllib.request; sys.stdout.write(urllib.request.urlopen(sys.argv[1], timeout=10).read().decode('utf-8'))";

fn client(server: &ServerGuard) -> HyperCliClient {
    let base = Url::parse(&server.url()).unwrap();
    HyperCliClient::new_with_product_api_base(
        ClientConfig {
            api_base: base.clone(),
            api_key: SecretString::from("fixture-key"),
            trace_file: None,
            timeout: None,
        },
        base,
    )
    .unwrap()
}

fn mock_exec(server: &mut ServerGuard, port: u16, timeout: u32) -> mockito::Mock {
    server
        .mock("POST", "/api/jobs/job-1/exec")
        .match_header("authorization", "Bearer fixture-key")
        .match_body(Matcher::Json(json!({
            "command": ["python3", "-c", SCRIPT, format!("http://127.0.0.1:{port}/metrics")],
            "timeout": timeout
        })))
        .with_body(json!({"job_id":"job-1","stdout": RAW, "stderr":"", "exit_code": 0}).to_string())
        .create()
}

#[test]
fn live_totals_sum_distinct_counter_series_and_stamp_receipt() {
    let mut server = Server::new();
    let exec = mock_exec(&mut server, 8123, 17);
    let client = client(&server);
    let jobs = client.jobs();
    let totals = jobs
        .vllm_totals("job-1", "alpha", Some(8123), Some(17))
        .unwrap();
    exec.assert();
    let stamp = regex::Regex::new(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$").unwrap();
    assert!(stamp.is_match(&totals.fetched_at));
    assert_eq!(
        totals,
        VllmTotals {
            model: "alpha".into(),
            fetched_at: totals.fetched_at.clone(),
            prompt_tokens: Some(200),
            generation_tokens: Some(7),
            successful_requests: Some(7),
            preemptions: Some(0),
            prefix_cache_queries: Some(22),
            prefix_cache_hits: Some(5),
        }
    );

    let default_exec = mock_exec(&mut server, 8000, 30).expect(3);
    for (model, generation_tokens) in [("beta\"v2", Some(0)), ("missing", None)] {
        let sparse = jobs.vllm_totals("job-1", model, None, None).unwrap();
        assert_eq!(
            sparse,
            VllmTotals {
                model: model.into(),
                fetched_at: sparse.fetched_at.clone(),
                generation_tokens,
                ..Default::default()
            }
        );
    }
    assert!(jobs
        .vllm_totals("job-1", "conflict", None, None)
        .unwrap_err()
        .to_string()
        .contains("conflicting samples"));
    default_exec.assert();
}

#[test]
fn counters_use_exact_decimal_values_within_the_u64_range() {
    let mut server = Server::new();
    let exec = mock_exec(&mut server, 8000, 30).expect(5);
    let client = client(&server);
    let jobs = client.jobs();
    let exact = jobs.vllm_totals("job-1", "exact", None, None).unwrap();
    assert_eq!(
        exact,
        VllmTotals {
            model: "exact".into(),
            fetched_at: exact.fetched_at.clone(),
            successful_requests: Some(11),
            preemptions: Some(0),
            prefix_cache_hits: Some(1234),
            ..Default::default()
        }
    );
    for (model, expected) in [("wide", 1 << 53), ("max_u64", u64::MAX)] {
        assert_eq!(
            jobs.vllm_totals("job-1", model, None, None)
                .unwrap()
                .prompt_tokens,
            Some(expected)
        );
    }
    for model in ["above_u64", "excessive"] {
        assert!(jobs
            .vllm_totals("job-1", model, None, None)
            .unwrap_err()
            .to_string()
            .contains("exceeds u64 range"));
    }
    exec.assert();
}

#[test]
fn missing_exec_exit_code_cannot_produce_a_receipt() {
    let mut server = Server::new();
    let exec = server
        .mock("POST", "/api/jobs/job-1/exec")
        .with_body(json!({"job_id":"job-1","stdout": RAW,"stderr":""}).to_string())
        .create();
    let client = client(&server);
    assert!(client
        .jobs()
        .vllm_totals("job-1", "alpha", None, None)
        .is_err());
    exec.assert();
}

#[test]
fn invalid_targets_and_exec_failures_are_errors() {
    let mut server = Server::new();
    let client = client(&server);
    let jobs = client.jobs();
    assert!(jobs
        .vllm_totals("job-1", " ", None, None)
        .unwrap_err()
        .to_string()
        .contains("model"));
    assert!(jobs
        .vllm_totals("job-1", "alpha", Some(0), None)
        .unwrap_err()
        .to_string()
        .contains("port"));
    let exec = server
        .mock("POST", "/api/jobs/job-1/exec")
        .with_body(
            json!({"job_id":"job-1","exit_code": 2, "stderr": "unavailable", "stdout": RAW})
                .to_string(),
        )
        .create();
    let error = jobs.vllm_totals("job-1", "alpha", None, None).unwrap_err();
    assert!(error
        .to_string()
        .contains("vLLM metrics exec exited 2: unavailable"));
    exec.assert();
    let refused = server
        .mock("POST", "/api/jobs/job-2/exec")
        .with_status(403)
        .create();
    assert!(jobs.vllm_totals("job-2", "alpha", None, None).is_err());
    refused.assert();
}
