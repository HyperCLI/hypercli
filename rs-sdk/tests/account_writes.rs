use hypercli_sdk::{ClientConfig, HyperCliClient, HyperCliError, Nullable, UserProfilePatch};
use mockito::{Matcher, Server};
use secrecy::SecretString;
use serde_json::json;
use std::time::Duration;
use url::Url;

fn client(server: &Server, dir: &tempfile::TempDir) -> HyperCliClient {
    HyperCliClient::with_http_builders(
        ClientConfig {
            api_base: Url::parse(&format!("{}/prefix/agents", server.url())).unwrap(),
            api_key: SecretString::from("fixture"),
            trace_file: Some(dir.path().join("trace.jsonl")),
            timeout: None,
        },
        Url::parse(&format!("{}/product", server.url())).unwrap(),
        reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(Duration::from_millis(300)),
        reqwest::Client::builder().no_proxy(),
    )
    .unwrap()
}

#[test]
fn raw_account_image_and_bodyless_delete() {
    let mut server = Server::new();
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    let path = "/prefix/agents/users/profile-image";
    let bytes = b"\xff\x00private-image";
    let upload = server
        .mock("POST", path)
        .match_header("authorization", "Bearer fixture")
        .match_header("content-type", "image/webp")
        .match_request(move |request| request.body().unwrap() == bytes)
        .with_body(r#"{"id":"u","avatar_url":"https://cdn.invalid/u","s3_key":"private"}"#)
        .expect(1)
        .create();
    let delete = server
        .mock("DELETE", path)
        .match_header("authorization", "Bearer fixture")
        .match_body("")
        .with_body(r#"{"id":"u","avatar_url":null,"s3_key":null}"#)
        .expect(1)
        .create();
    let image = sdk
        .user()
        .upload_profile_image(bytes, "image/webp")
        .unwrap();
    assert_eq!(image.s3_key.as_deref(), Some("private"));
    let cleared = sdk.user().delete_profile_image().unwrap();
    assert_eq!(cleared.id, "u");
    assert_eq!((cleared.avatar_url, cleared.s3_key), (None, None));
    upload.assert();
    delete.assert();
    assert!(!dir.path().join("trace.jsonl").exists());
}

#[test]
fn sparse_patch_preserves_omission_null_and_empty() {
    let mut server = Server::new();
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    for (profile, display_name, expected) in [
        (None, Some("private"), json!({"display_name":"private"})),
        (Some(Nullable::Null), None, json!({"profile":null})),
        (
            Some(Nullable::Value(String::new())),
            Some("  "),
            json!({"profile":"","display_name":"  "}),
        ),
    ] {
        let patch = server
            .mock("PATCH", "/prefix/agents/users/profile")
            .match_header("authorization", "Bearer fixture")
            .match_body(Matcher::Json(expected))
            .with_body(r#"{"id":"u","profile":"stored","display_name":"server"}"#)
            .expect(1)
            .create();
        let result = sdk
            .user()
            .patch_profile(&UserProfilePatch {
                profile,
                display_name: display_name.map(str::to_owned),
            })
            .unwrap();
        assert_eq!(result.display_name.as_deref(), Some("server"));
        patch.assert();
        patch.remove();
    }
    assert!(!dir.path().join("trace.jsonl").exists());
}

#[test]
fn trial_uses_only_supplied_urls() {
    let mut server = Server::new();
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    let url = "https://example.invalid/?private";
    for (success, cancel, expected) in [
        (None, None, json!({})),
        (Some(url), None, json!({"success_url":url})),
        (None, Some(url), json!({"cancel_url":url})),
        (
            Some(url),
            Some(url),
            json!({"success_url":url,"cancel_url":url}),
        ),
    ] {
        let checkout = server
            .mock("POST", "/prefix/agents/stripe/trial")
            .match_header("authorization", "Bearer fixture")
            .match_body(Matcher::Json(expected))
            .with_body(r#"{"checkout_url":"https://checkout.invalid/private"}"#)
            .expect(1)
            .create();
        let result = sdk.create_stripe_trial_checkout(success, cancel).unwrap();
        assert_eq!(result.checkout_url, "https://checkout.invalid/private");
        checkout.assert();
        checkout.remove();
    }
    assert!(!dir.path().join("trace.jsonl").exists());
}

#[test]
fn writes_do_not_replay_redirect_or_echo_failures() {
    let mut server = Server::new();
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    let sink = server.mock("POST", "/sink").expect(0).create();
    for (method, path, status) in [
        ("POST", "stripe/trial", 307),
        ("POST", "stripe/trial", 409),
        ("POST", "stripe/trial", 502),
        ("POST", "stripe/trial", 200),
        ("PATCH", "users/profile", 403),
        ("POST", "users/profile-image", 413),
        ("DELETE", "users/profile-image", 200),
    ] {
        let mock = server
            .mock(method, format!("/prefix/agents/{path}").as_str())
            .with_status(status)
            .with_header("location", "/sink")
            .with_body(r#"{"id":"u","detail":"private"}"#)
            .expect(1)
            .create();
        let error = match (method, path) {
            (_, "stripe/trial") => sdk
                .create_stripe_trial_checkout(Some("private"), None)
                .unwrap_err(),
            ("PATCH", _) => sdk.user().update_profile(Some("private")).unwrap_err(),
            ("POST", _) => sdk
                .user()
                .upload_profile_image(b"private", "image/png")
                .unwrap_err(),
            _ => sdk.user().delete_profile_image().unwrap_err(),
        };
        assert!(!format!("{error:?}").contains("private"));
        if status == 200 {
            assert!(matches!(error, HyperCliError::InvalidResponse(_)));
        } else {
            assert_eq!(error.status().unwrap().as_u16() as usize, status);
        }
        mock.assert();
        mock.remove();
    }
    sink.assert();
    let lost = server
        .mock("POST", "/prefix/agents/stripe/trial")
        .with_body_from_request(|_| {
            std::thread::sleep(Duration::from_millis(600));
            b"{}".to_vec()
        })
        .expect(1)
        .create();
    assert!(matches!(
        sdk.create_stripe_trial_checkout(None, None),
        Err(HyperCliError::Transport(_))
    ));
    lost.assert();
    assert!(!dir.path().join("trace.jsonl").exists());
}
