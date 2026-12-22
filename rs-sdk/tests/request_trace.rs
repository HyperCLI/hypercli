use base64::{engine::general_purpose::STANDARD, Engine};
use hypercli_sdk::{
    ClientConfig, CreateJobOptions, HyperCliClient, HyperCliError, Nullable,
    UpdateDeploymentRequest,
};
use mockito::{Matcher, Server};
use serde_json::{json, Value};

fn check_trace(
    operation: &str,
    method: &str,
    path: &str,
    body: Value,
    response: Value,
    send: impl Fn(&HyperCliClient) -> Result<(), HyperCliError>,
) {
    let mut server = Server::new();
    let dir = tempfile::tempdir().unwrap();
    let trace = dir.path().join("trace.jsonl");
    let client = HyperCliClient::new_with_product_api_base(
        ClientConfig {
            api_base: format!("{}/agents", server.url()).parse().unwrap(),
            api_key: "test-credential".to_owned().into(),
            trace_file: Some(trace.clone()),
            timeout: None,
        },
        server.url().parse().unwrap(),
    )
    .unwrap();
    for status in [200, 422] {
        let mock = server
            .mock(method, path)
            .match_body(Matcher::Json(body.clone()))
            .with_status(status)
            .with_header("x-request-id", "trace-test")
            .with_body(if status == 200 {
                response.to_string()
            } else {
                json!({"detail":"invalid request"}).to_string()
            })
            .expect(1)
            .create();
        let result = send(&client);
        mock.assert();
        if status == 200 {
            result.unwrap();
        } else {
            assert_eq!(result.unwrap_err().status().unwrap().as_u16(), 422);
        }
    }

    let log = std::fs::read_to_string(trace).unwrap();
    assert_eq!(log.lines().count(), 2);
    let mut leaked = Vec::new();
    for (line, (status, outcome)) in log.lines().zip([(200, "success"), (422, "http_error")]) {
        let event: Value = serde_json::from_str(line).unwrap();
        assert_eq!(event["operation"], operation);
        assert_eq!(event["method"], method);
        assert_eq!(event["url"], format!("{}{path}", server.url()));
        assert_eq!(event["response"]["status"], status);
        assert_eq!(event["response"]["headers"]["x-request-id"], "trace-test");
        assert_eq!(event["outcome"], outcome);
        assert!(event["duration_ms"].is_u64());
        if line.contains("trace-canary")
            || line.contains(&STANDARD.encode("trace-canary-command"))
            || event.get("request") != Some(&Value::Null)
        {
            leaked.push(status);
        }
    }
    assert!(leaked.is_empty(), "request data in traces for {leaked:?}");
}

#[test]
fn deployment_patch_omits_request() {
    let patch = UpdateDeploymentRequest {
        soul: Some(Nullable::Value("trace-canary-soul".into())),
        role: Some(Nullable::Value("trace-canary-role".into())),
        persona: Some(Nullable::Null),
        ..Default::default()
    };
    check_trace(
        "update_deployment",
        "PATCH",
        "/agents/deployments/d1",
        json!({"soul":"trace-canary-soul","role":"trace-canary-role","persona":null}),
        json!({"id":"d1","runtime":"opencode","state":"running"}),
        |client| client.update_deployment("d1", &patch).map(drop),
    );
}

#[test]
fn job_create_omits_request() {
    let mut options = CreateJobOptions::new("example/image");
    options.command = Some("trace-canary-command".into());
    options.env = Some([("LABEL".into(), "trace-canary-env".into())].into());
    check_trace(
        "jobs.create",
        "POST",
        "/api/jobs",
        json!({
            "docker_image":"example/image","gpu_type":"l40s","gpu_count":1,
            "interruptible":true,"command":STANDARD.encode("trace-canary-command"),
            "env_vars":{"LABEL":"trace-canary-env"}
        }),
        json!({"job_id":"j1","state":"running"}),
        |client| client.jobs().create(&options).map(drop),
    );
}

#[test]
fn job_exec_omits_request() {
    check_trace(
        "jobs.exec",
        "POST",
        "/api/jobs/j1/exec",
        json!({"command":["echo","trace-canary-arg"],"timeout":15}),
        json!({"job_id":"j1","stdout":"","stderr":"","exit_code":0}),
        |client| {
            client
                .jobs()
                .exec("j1", &["echo".into(), "trace-canary-arg".into()], 15)
                .map(drop)
        },
    );
}
