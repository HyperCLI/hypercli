use hypercli_sdk::{get_webhook_result, WebhookResultError};
use mockito::{Matcher, Server};
use secrecy::SecretString;
use serde_json::{json, Value};

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/webhooks-results.json")).unwrap()
}

#[tokio::test]
async fn receiver_contract() {
    let fixture = fixture();
    let cases = fixture["cases"].as_object().unwrap();
    assert_eq!(cases.len(), 11);
    for case in cases.values() {
        let mut server = Server::new_async().await;
        let request = &case["request"];
        let path = request["path"].as_str().unwrap();
        let parts: Vec<_> = path.split('/').collect();
        let response = &case["response"];
        let status = response["status"].as_u64().unwrap() as usize;
        let Some(auth) = request["headers"]["Authorization"].as_str() else {
            let mock = server.mock("GET", path).expect(0).create_async().await;
            let result = get_webhook_result(
                parts[3],
                parts[5],
                &SecretString::from(""),
                Some(&server.url()),
            )
            .await;
            assert!(matches!(result, Err(WebhookResultError::InvalidInput)));
            mock.assert_async().await;
            continue;
        };
        let mut mock = server
            .mock("GET", path)
            .match_header("authorization", auth)
            .match_header("cookie", Matcher::Missing)
            .match_header("x-api-key", Matcher::Missing)
            .with_status(status)
            .with_body(response["body"].to_string())
            .expect(1);
        if let Some(retry) = response["headers"]["retry-after"].as_str() {
            mock = mock.with_header("Retry-After", retry);
        }
        let mock = mock.create_async().await;
        let secret = SecretString::from(auth.strip_prefix("Bearer ").unwrap());
        let call = get_webhook_result(parts[3], parts[5], &secret, Some(&server.url())).await;
        mock.assert_async().await;
        if status == 200 {
            let lookup = call.unwrap();
            assert_eq!(
                serde_json::to_value(lookup.result).unwrap(),
                response["body"]
            );
            assert_eq!(
                lookup.retry_after_seconds,
                (response["body"]["state"] == "queued").then_some(1)
            );
        } else {
            let WebhookResultError::Http {
                status: actual,
                detail,
                ..
            } = call.unwrap_err()
            else {
                panic!("expected receiver HTTP error");
            };
            assert_eq!(actual.as_u16() as usize, status);
            assert_eq!(detail, response["body"]["detail"]);
        }
    }
}

#[tokio::test]
async fn cancellation_and_invalid_receipts() {
    let fixture = fixture();
    let secret = SecretString::from(fixture["webhookSecret"].as_str().unwrap());
    let mut cancelled = fixture["cases"]["settledFailed"]["response"]["body"].clone();
    cancelled["state"] = json!("cancelled");
    cancelled["requestId"] = json!("r");
    for changes in [
        json!({}),
        json!({"requestId":"other"}),
        json!({"state":"queued"}),
        json!({"state":"accepted"}),
        json!({"usage":-1}),
        json!({"usage":true}),
        json!({"usage":9007199254740992_u64}),
        json!({"error":null}),
        json!({"stopReason":null}),
        json!({"settledAt":" "}),
        json!({"settledAt":null}),
        json!({"message":fixture["webhookSecret"]}),
        json!({"error":{"code":"cancel","message":fixture["webhookSecret"]}}),
    ] {
        let mut body = cancelled.clone();
        body.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        let mut server = Server::new_async().await;
        let mock = server
            .mock("GET", "/agents/webhooks/w/results/r")
            .with_body(body.to_string())
            .expect(1)
            .create_async()
            .await;
        let call = get_webhook_result("w", "r", &secret, Some(&server.url())).await;
        mock.assert_async().await;
        if body == cancelled {
            assert_eq!(
                serde_json::to_value(call.unwrap().result).unwrap(),
                cancelled
            );
        } else {
            assert!(matches!(call, Err(WebhookResultError::InvalidResponse)));
        }
    }
}

#[tokio::test]
async fn queued_hints_require_one_bounded_delta_and_matching_uuid() {
    let fixture = fixture();
    let secret = SecretString::from(fixture["webhookSecret"].as_str().unwrap());
    let id = fixture["queuedRequestId"].as_str().unwrap().to_uppercase();
    let path = format!("/agents/webhooks/w/results/{id}");
    let mut server = Server::new_async().await;
    for (headers, expected) in [
        (vec![], None),
        (vec!["0"], Some(0)),
        (vec!["2147483647"], Some(2147483647)),
        (vec!["2147483648"], None),
        (vec!["00000000001"], None),
        (vec!["-1"], None),
        (vec!["1.5"], None),
        (vec!["1", "2"], None),
        (vec!["Wed, 21 Oct 2015 07:28:00 GMT"], None),
    ] {
        let mut mock = server
            .mock("GET", path.as_str())
            .with_body(fixture["cases"]["queuedUnsettled"]["response"]["body"].to_string())
            .expect(1);
        for header in headers {
            mock = mock.with_header("Retry-After", header);
        }
        let mock = mock.create_async().await;
        let lookup = get_webhook_result("w", &id, &secret, Some(&server.url()))
            .await
            .unwrap();
        assert_eq!(lookup.retry_after_seconds, expected);
        mock.assert_async().await;
        mock.remove_async().await;
    }
}

#[tokio::test]
async fn no_redirect_retry_or_diagnostic_echo() {
    let fixture = fixture();
    let raw = fixture["webhookSecret"].as_str().unwrap();
    let secret = SecretString::from(raw);
    for status in [201, 307, 401, 404, 429, 500, 503] {
        let mut server = Server::new_async().await;
        let target = server.mock("GET", "/other").expect(0).create_async().await;
        let mock = server
            .mock("GET", "/agents/webhooks/w/results/r")
            .with_status(status)
            .with_header("Location", "/other")
            .with_header("Retry-After", if status == 429 { "7" } else { raw })
            .with_body(json!({"detail":raw}).to_string())
            .expect(1)
            .create_async()
            .await;
        let err = get_webhook_result("w", "r", &secret, Some(&server.url()))
            .await
            .unwrap_err();
        mock.assert_async().await;
        target.assert_async().await;
        assert!(!format!("{err:?} {err}").contains(raw));
        let WebhookResultError::Http {
            status: actual,
            retry_after_seconds,
            ..
        } = err
        else {
            panic!("expected HTTP error");
        };
        assert_eq!(actual.as_u16() as usize, status);
        assert_eq!(retry_after_seconds, (status == 429).then_some(7));
    }
}
