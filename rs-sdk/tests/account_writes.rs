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
fn account_image_delete_requires_unique_id_and_explicit_nulls() {
    let mut server = Server::new();
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    let path = "/prefix/agents/users/profile-image";
    // Keep the raw JSON: constructing a Value would collapse duplicate keys.
    for body in [
        r#"{"id":"u","avatar_url":"private","avatar_url":null,"s3_key":null}"#,
        r#"{"id":"u","avatar_url":null,"avatar_url":"private","s3_key":null}"#,
        r#"{"id":"u","avatar_url":null,"avatar_url":null,"s3_key":null}"#,
        r#"{"id":"u","avatar_url":null,"s3_key":"private","s3_key":null}"#,
        r#"{"id":"u","avatar_url":null,"s3_key":null,"s3_key":null}"#,
        r#"{"id":"private","id":"u","avatar_url":null,"s3_key":null}"#,
        r#"{"id":"","avatar_url":null,"s3_key":null}"#,
        r#"{"avatar_url":null,"s3_key":null}"#,
        r#"{"id":"u","s3_key":null}"#,
        r#"{"id":"u","avatar_url":null}"#,
        r#"{"id":"u","avatar_url":"private","s3_key":null}"#,
        r#"{"id":"u","avatar_url":null,"s3_key":"private"}"#,
        r#"["u",null,null]"#,
    ] {
        let delete = server
            .mock("DELETE", path)
            .match_body("")
            .with_body(body)
            .expect(1)
            .create();
        let error = sdk.user().delete_profile_image().unwrap_err();
        delete.assert();
        delete.remove();
        assert!(matches!(error, HyperCliError::InvalidResponse(_)));
        let diagnostic = format!("{error} {error:?}");
        assert!(!diagnostic.contains("private") && !diagnostic.contains("fixture"));
    }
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
            .with_body(
                r#"{"id":"u","profile":"stored","display_name":"server","avatar_url":"avatar"}"#,
            )
            .expect(1)
            .create();
        let result = sdk
            .user()
            .patch_profile(&UserProfilePatch {
                profile,
                display_name: display_name.map(str::to_owned),
            })
            .unwrap();
        assert_eq!(result.profile, "stored");
        assert_eq!(result.avatar_url.as_deref(), Some("avatar"));
        assert_eq!(result.display_name.as_deref(), Some("server"));
        patch.assert();
        patch.remove();
    }
    assert!(!dir.path().join("trace.jsonl").exists());
}

fn assert_invalid_profile_receipts(bodies: &[&str]) {
    let mut server = Server::new();
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    for &body in bodies {
        let patch = server
            .mock("PATCH", "/prefix/agents/users/profile")
            .match_body(Matcher::Json(json!({"display_name":"private-request"})))
            .with_body(body)
            .expect(1)
            .create();
        let error = sdk
            .user()
            .patch_profile(&UserProfilePatch {
                display_name: Some("private-request".into()),
                profile: None,
            })
            .unwrap_err();
        patch.assert();
        patch.remove();
        assert!(matches!(error, HyperCliError::InvalidResponse(_)));
        let diagnostic = format!("{error} {error:?}");
        assert!(!diagnostic.contains("private") && !diagnostic.contains("fixture"));
    }
    assert!(!dir.path().join("trace.jsonl").exists());
}

#[test]
fn profile_patch_requires_explicit_profile_and_nonempty_id() {
    assert_invalid_profile_receipts(&[
        r#"{"id":"u"}"#,
        r#"{"id":"u","profile":null,"detail":"private-response"}"#,
        r#"{"id":"u","profile":42}"#,
        r#"{"profile":"private-response"}"#,
        r#"{"id":"","profile":"private-response"}"#,
        r#"["u","private-response",null,null]"#,
    ]);
}

#[test]
fn profile_patch_rejects_duplicate_id() {
    assert_invalid_profile_receipts(&[r#"{"id":"private-first","id":"u","profile":"stored"}"#]);
}

#[test]
fn profile_patch_rejects_duplicate_profile() {
    assert_invalid_profile_receipts(&[r#"{"id":"u","profile":"private-first","profile":""}"#]);
}

#[test]
fn profile_clear_accepts_explicit_empty_and_legacy_get_allows_omission() {
    let mut server = Server::new();
    let dir = tempfile::tempdir().unwrap();
    let sdk = client(&server, &dir);
    let path = "/prefix/agents/users/profile";
    let clear = server
        .mock("PATCH", path)
        .match_body(Matcher::Json(json!({"profile":null})))
        .with_body(r#"{"id":"u","profile":""}"#)
        .expect(1)
        .create();
    assert_eq!(sdk.user().update_profile(None).unwrap().profile, "");
    clear.assert();
    assert!(!dir.path().join("trace.jsonl").exists());

    let read = server.mock("GET", path).with_body(r#"{"id":"u"}"#).create();
    assert_eq!(sdk.user().get_profile().unwrap().profile, "");
    read.assert();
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
        ("PATCH", "users/profile", 200),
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
