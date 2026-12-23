//! Session files contract and sync tests (mirror of ts-sdk session-files).

use std::fs;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, OnceLock};

use hypercli_sdk::{
    ClientConfig, HyperCliClient, SessionFileSelector, SessionFileStat, SessionFileSyncOptions,
    resolve_session_file_modified_since,
};
use mockito::{Matcher, Server};
use secrecy::SecretString;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use url::Url;

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/session-files-contract.json")).unwrap()
}

fn sha256_hex(content: &[u8]) -> String {
    let digest = Sha256::digest(content);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn client(server: &Server) -> HyperCliClient {
    HyperCliClient::with_http_builders(
        ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("fixture"),
            trace_file: None,
            timeout: None,
        },
        Url::parse(&format!("{}/product", server.url())).unwrap(),
        reqwest::blocking::Client::builder().no_proxy(),
        reqwest::Client::builder().no_proxy(),
    )
    .unwrap()
}

fn env_mutex() -> &'static Mutex<()> {
    static ENV_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();
    ENV_MUTEX.get_or_init(|| Mutex::new(()))
}

/// Serialize HYPER_HOME-mutating tests: env is process-global.
struct EnvLock(#[allow(dead_code)] MutexGuard<'static, ()>, Option<String>);

impl EnvLock {
    fn set_home(path: &Path) -> Self {
        let guard = env_mutex().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let previous = std::env::var("HYPER_HOME").ok();
        std::env::set_var("HYPER_HOME", path);
        Self(guard, previous)
    }
}

impl Drop for EnvLock {
    fn drop(&mut self) {
        match self.1.take() {
            Some(previous) => std::env::set_var("HYPER_HOME", previous),
            None => std::env::remove_var("HYPER_HOME"),
        }
    }
}

fn stat_wire(path: &str, body: &[u8]) -> Value {
    json!({
        "session_id": SESSION,
        "file_id": format!("file-{}", path.replace(|c: char| !c.is_alphanumeric(), "-")),
        "revision_id": format!("rev-{path}"),
        "path": path,
        "filename": path.rsplit('/').next().unwrap_or("file"),
        "content_type": "application/octet-stream",
        "size_bytes": body.len(),
        "sha256": sha256_hex(body),
        "uploaded_by": {"user_id": "user-1"},
        "created_at": "2026-12-01T00:00:00Z",
        "uploaded_at": "2026-12-01T00:00:00Z",
        "published_at": "2026-12-01T00:00:00Z",
        "deleted_at": null,
        "modified_at": "2026-12-02T03:04:05Z",
        "summary": null,
        "keywords": [],
        "summary_md": null,
        "keywords_md": null,
        "summary_status": "notrun",
        "summarized_at": null,
        "tomd_status": "notrun",
        "part_count": null,
    })
}

fn page(items: &[Value], generation: &str, next_cursor: Option<&str>) -> Value {
    json!({
        "items": items,
        "next_cursor": next_cursor,
        "has_more": next_cursor.is_some(),
        "generation": generation,
    })
}

const SESSION: &str = "0bdf514d-bbf1-4a2d-adfc-f50ca3c8ac92";

// ---------- contract fixture ----------

#[test]
fn member_location_must_be_bound_to_the_file_and_session() {
    let mut row = stat_wire("a/b/report.pdf", b"alpha");
    let url = format!("https://files.dev.hypercli.com/file-content/member/{SESSION}/report.pdf?session_id={SESSION}");
    row["member_url"] = json!(url);
    let stat: SessionFileStat = serde_json::from_value(row.clone()).unwrap();
    stat.validate().unwrap();
    assert_eq!(stat.member_url.as_ref(), Some(&url));
    row["member_url"] = json!(format!("{url}&sig=private"));
    let bad: SessionFileStat = serde_json::from_value(row).unwrap();
    assert!(bad.validate().is_err());
}

#[test]
fn metadata_rejects_mixed_foreign_or_revision_pinned_tombstones() {
    let stamp = "2026-12-01T00:00:00Z";
    let tomb = json!({"file_id":SESSION, "session_id":SESSION, "path":"dir/name",
                      "created_at":stamp, "modified_at":stamp, "deleted_at":stamp});
    for (field, value) in [
        ("summary", "private"),
        ("session_id", "11111111-1111-4111-8111-111111111111"),
        ("file_id", "11111111-1111-4111-8111-111111111111"),
        ("path", "../name"),
        ("deleted_at", "invalid"),
    ] {
        let mut row = tomb.clone();
        row[field] = json!(value);
        let mut server = Server::new();
        let sdk = client(&server);
        let stat = server.mock("GET", format!("/agents/sessions/{SESSION}/files/stat").as_str())
            .match_query(Matcher::UrlEncoded("file_id".into(), SESSION.into()))
            .with_body(row.to_string()).create();
        assert!(sdk.session_files(SESSION).unwrap()
            .metadata(SessionFileSelector::FileId(SESSION), None).is_err());
        stat.assert();
    }
    let mut server = Server::new();
    let sdk = client(&server);
    let stat = server.mock("GET", format!("/agents/sessions/{SESSION}/files/stat").as_str())
        .match_query(Matcher::Any).with_body(tomb.to_string()).expect(2).create();
    let files = sdk.session_files(SESSION).unwrap();
    let selector = SessionFileSelector::Path("dir/name");
    let metadata = files.metadata(selector, None).unwrap();
    assert_eq!(metadata.tombstone().unwrap().file_id, SESSION);
    assert!(files.metadata(selector, Some(SESSION)).is_err());
    stat.assert();
}

#[test]
fn tombstones_are_uuid_bound_and_partial_pages_are_rejected() {
    let mut server = Server::new();
    let sdk = client(&server);
    let files = sdk.session_files(SESSION).unwrap();
    let base = format!("/agents/sessions/{SESSION}/files");
    let stamp = "2026-12-01T00:00:00Z";
    let tomb = json!({"file_id":SESSION, "session_id":SESSION, "path":"dir/name",
                      "created_at":stamp, "modified_at":stamp, "deleted_at":stamp});
    let _delete = server.mock("DELETE", format!("{base}/{SESSION}").as_str())
        .with_body(tomb.to_string()).create();
    let _metadata = server.mock("GET", format!("{base}/metadata/{SESSION}").as_str())
        .with_body(tomb.to_string()).create();
    let _list = server.mock("GET", base.as_str()).with_status(206)
        .with_body(page(&[], "2", None).to_string()).create();
    assert!(files.list(&Default::default()).is_err());
    assert_eq!(files.delete(SESSION).unwrap(), files.tombstone(SESSION).unwrap());
    assert!(files.delete("dir/name").is_err());
}

#[test]
fn parses_both_fixture_stat_examples() {
    let fixture = fixture();
    let user: SessionFileStat =
        serde_json::from_value(fixture["stat_example_user"].clone()).unwrap();
    let agent: SessionFileStat =
        serde_json::from_value(fixture["stat_example_agent_no_enrichment"].clone()).unwrap();
    assert_eq!(user.uploaded_by.user_id.as_deref(), Some("00000000-0000-4000-8000-000000000001"));
    assert_eq!(agent.uploaded_by.agent_id.as_deref(), Some("00000000-0000-4000-8000-000000000002"));
    assert_eq!(agent.keywords, Vec::<String>::new());
    assert_eq!(agent.part_count, None);
    assert_eq!(agent.content_type, None);
    assert!(user.is_summarized());
    assert!(!agent.is_summarized());
    assert_eq!(user.summarized_at.as_deref(), Some("2026-12-22T13:45:02.123456Z"));
}

#[test]
fn covers_exactly_the_pinned_wire_field_list() {
    // Cross-language parity (the ts/py exact-list asserts): the fixture's
    // stat example carries exactly the pinned snake_case field list — no
    // extra wire fields, none missing.
    let fixture = fixture();
    let mut example: Vec<String> = fixture["stat_example_user"]
        .as_object()
        .expect("stat example must be an object")
        .keys()
        .cloned()
        .collect();
    example.sort_unstable();
    let mut pinned: Vec<String> = fixture["stat_fields"]
        .as_array()
        .expect("stat_fields must be an array")
        .iter()
        .map(|field| field.as_str().expect("field name").to_owned())
        .collect();
    pinned.sort_unstable();
    assert_eq!(example, pinned);
}

#[test]
fn rejects_off_contract_stat_payloads_loudly() {
    let fixture = fixture();
    let base = fixture["stat_example_user"].clone();
    for patch in [
        json!({"uploaded_by": {"user_id": "a", "agent_id": "b"}}),
        json!({"uploaded_by": {}}),
        json!({"tomd_status": "pending"}),
        json!({"summary_status": "finished"}),
        json!({"sha256": "not-hex"}),
        json!({"part_count": "two"}),
        json!({"created_at": "yesterday"}),
        json!({"keywords": "none"}),
        json!({"size_bytes": -1}),
    ] {
        let mut row = base.clone();
        for (key, value) in patch.as_object().unwrap() {
            row[key] = value.clone();
        }
        if let Ok(stat) = serde_json::from_value::<SessionFileStat>(row.clone()) {
            assert!(stat.validate().is_err(), "expected rejection for {row}");
        }
    }
}

#[test]
fn resolves_durations_once_client_side() {
    assert_eq!(
        resolve_session_file_modified_since("2026-12-20T12:00:00Z").unwrap(),
        "2026-12-20T12:00:00Z"
    );
    let cutoff = resolve_session_file_modified_since("24h").unwrap();
    assert!(cutoff.ends_with('Z'));
    assert!(resolve_session_file_modified_since("24x").is_err());
}

// ---------- HTTP surface (mockito) ----------

#[test]
fn stat_and_page_wire_contract() {
    let mut server = Server::new();
    let sdk = client(&server);
    let stat_body = stat_wire("docs/a.txt", b"alpha");
    let stat_mock = server
        .mock("GET", format!("/agents/sessions/{SESSION}/files/stat").as_str())
        .match_query(Matcher::AllOf(vec![
            Matcher::UrlEncoded("path".into(), "docs/a.txt".into()),
            Matcher::UrlEncoded("revision_id".into(), "rev-docs/a.txt".into()),
        ]))
        .with_body(serde_json::to_string(&stat_body).unwrap())
        .expect(1)
        .create();
    let files = sdk.session_files(SESSION).unwrap();
    let stat = files
        .stat(SessionFileSelector::Path("docs/a.txt"), Some("rev-docs/a.txt"))
        .unwrap();
    assert_eq!(stat.path, "docs/a.txt");
    stat_mock.assert();

    let list_mock = server
        .mock("GET", format!("/agents/sessions/{SESSION}/files").as_str())
        .match_query(Matcher::AllOf(vec![
            Matcher::UrlEncoded("prefix".into(), "docs".into()),
            Matcher::UrlEncoded("summarized".into(), "true".into()),
            Matcher::UrlEncoded("sort".into(), "modified".into()),
            Matcher::UrlEncoded("descending".into(), "true".into()),
        ]))
        .with_body(serde_json::to_string(&page(&[stat_body], "gen-1", None)).unwrap())
        .expect(1)
        .create();
    let listed = files
        .list(&hypercli_sdk::SessionFileListOptions {
            prefix: Some("docs/".into()),
            summarized: true,
            sort_modified: true,
            desc: true,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(listed.generation, "gen-1");
    assert_eq!(listed.items.len(), 1);
    list_mock.assert();

    assert!(files.stat(SessionFileSelector::Path("docs//x"), None).is_err());
    assert!(files.stat(SessionFileSelector::FileId(""), None).is_err());
    // Invalid session UUIDs are rejected once, at construction.
    assert!(sdk.session_files("not-a-uuid").is_err());
    assert!(sdk.session_files("..").is_err());
}

#[test]
fn tomd_summarize_and_share_round_trips() {
    let mut server = Server::new();
    let sdk = client(&server);
    let tomd = server
        .mock("POST", format!("/agents/sessions/{SESSION}/files/tomd").as_str())
        .match_body(Matcher::Json(json!({"file_id":"f1","request_id":"req"})))
        .with_status(202)
        .with_body(json!({"session_id":SESSION,"request_id":"req","revision_id":"r","kind":"tomd","status":"queued","replay":false}).to_string())
        .create();
    let share = server
        .mock("POST", format!("/agents/sessions/{SESSION}/files/share").as_str())
        .match_body(Matcher::Json(json!({"file_id":"f1","ttl_seconds":3600})))
        .with_status(201)
        .with_body(json!({"share_id":SESSION,"revision_id":"r","part_number":null,"url":"https://example.test/x?sig=test","expires_at":"2026-12-29T00:00:00Z"}).to_string())
        .create();
    let withdraw = server.mock("DELETE", format!("/agents/sessions/{SESSION}/files/shares/{SESSION}").as_str())
        .with_body(json!({"share_id":SESSION,"withdrawn":true,"withdrawn_at":"2026-12-29T00:00:00Z"}).to_string()).create();
    let files = sdk.session_files(SESSION).unwrap();
    let queued = files.request_tomd_with_id(SessionFileSelector::FileId("f1"), None, Some("req")).unwrap();
    assert_eq!(queued.status, hypercli_sdk::SessionFileProcessingState::Queued);
    let link = files.share(SessionFileSelector::FileId("f1"), None, Some(3600)).unwrap();
    assert_eq!(link.expires_at, "2026-12-29T00:00:00Z");
    // The share URL is hidden from Debug output.
    assert!(!format!("{link:?}").contains("sig="));
    assert!(link.url.contains("sig="));
    tomd.assert();
    share.assert();
    assert!(files.withdraw_share(&link.share_id).unwrap().withdrawn);
    withdraw.assert();
}

#[test]
fn raw_upload_publishes_and_pins_stat() {
    let mut server = Server::new();
    let sdk = client(&server);
    let files = sdk.session_files(SESSION).unwrap();
    let base = format!("/agents/sessions/{SESSION}/files");
    let wire = stat_wire("docs/a.txt", b"alpha");
    let stage = server.mock("POST", format!("{base}/upload").as_str())
        .match_query(Matcher::AllOf(vec![
            Matcher::UrlEncoded("path".into(), "docs/a.txt".into()),
            Matcher::UrlEncoded("filename".into(), "a.txt".into()),
            Matcher::UrlEncoded("content_type".into(), "application/octet-stream".into()),
            Matcher::UrlEncoded("request_id".into(), "key".into()),
        ])).match_body("alpha").with_status(202)
        .with_body(json!({"session_id":SESSION,"path":wire["path"],"filename":"a.txt","content_type":wire["content_type"],
            "size_bytes":5,"sha256":wire["sha256"],"request_id":"key","published":true,"replay":true,"expires_at":wire["created_at"]}).to_string()).create();
    let publish = server.mock("POST", format!("{base}/publish").as_str())
        .match_body(Matcher::Json(json!({"request_id":"key"}))).with_status(201)
        .with_body(json!({"session_id":SESSION,"request_id":"key","published":true,"replay":true,"published_at":wire["published_at"],
            "path":wire["path"],"file_id":wire["file_id"],"revision_id":wire["revision_id"]}).to_string()).expect(2).create();
    let stat = server.mock("GET", format!("{base}/stat").as_str()).match_query(Matcher::AllOf(vec![
        Matcher::UrlEncoded("file_id".into(), "file-docs-a-txt".into()),
        Matcher::UrlEncoded("revision_id".into(), "rev-docs/a.txt".into()),
    ])).with_body(wire.to_string()).expect(2).create();
    let result = files.upload_bytes(b"alpha", "docs/a.txt", None, None, Some("key")).unwrap();
    assert_eq!(files.publish("key").unwrap(), result);
    stage.assert();
    publish.assert();
    stat.assert();
}

#[test]
fn upload_rejects_invalid_committed_replay_flags() {
    let wire = stat_wire("docs/a.txt", b"alpha");
    for (published, replay) in [(json!(true), json!(false)), (json!(true), json!(1)), (json!(1), json!(true))] {
        let mut server = Server::new();
        let sdk = client(&server);
        let stage = server.mock("POST", format!("/agents/sessions/{SESSION}/files/upload").as_str())
            .match_query(Matcher::Any).with_status(202)
            .with_body(json!({
                "session_id": SESSION, "request_id": "key", "path": wire["path"], "filename": "a.txt",
                "content_type": wire["content_type"], "size_bytes": 5, "sha256": wire["sha256"],
                "expires_at": wire["created_at"], "published": published, "replay": replay
            }).to_string()).create();
        let err = sdk.session_files(SESSION).unwrap()
            .upload_bytes(b"alpha", "docs/a.txt", None, None, Some("key")).unwrap_err();
        assert!(err.to_string().contains("Invalid session file draft receipt"));
        stage.assert();
    }
}

// ---------- sync engine ----------

fn sync_fixture(server: &mut Server, pages: Vec<Value>, bodies: Vec<(&'static str, Vec<u8>)>) {
    for body in &pages {
        server
            .mock("GET", format!("/agents/sessions/{SESSION}/files").as_str())
            .match_query(Matcher::Any)
            .with_body(serde_json::to_string(body).unwrap())
            .expect(1)
            .create();
    }
    for (file_id, content) in bodies {
        server
            .mock("GET", format!("/agents/sessions/{SESSION}/files/original").as_str())
            .match_query(Matcher::UrlEncoded("file_id".into(), file_id.into()))
            .with_body(content.clone())
            .expect(1)
            .create();
    }
}

#[test]
fn sync_writes_missing_files_and_repeats_as_noop() {
    let mut server = Server::new();
    let sdk = client(&server);
    let alpha = b"alpha".to_vec();
    let beta = b"beta".to_vec();
    let listing = page(
        &[stat_wire("docs/a.txt", &alpha), stat_wire("nested/b.txt", &beta)],
        "gen-1",
        None,
    );
    sync_fixture(&mut server, vec![listing.clone(), listing], vec![
        ("file-docs-a-txt", alpha.clone()),
        ("file-nested-b-txt", beta.clone()),
    ]);
    let home = tempfile::tempdir().unwrap();
    let _env = EnvLock::set_home(home.path());
    let dest = tempfile::tempdir().unwrap();
    let files = sdk.session_files(SESSION).unwrap();
    let first = files.sync_to_dir(dest.path(), &SessionFileSyncOptions::default()).unwrap();
    assert_eq!(first.written, ["docs/a.txt", "nested/b.txt"]);
    assert_eq!(first.prune_blocked_reason.as_deref(), Some("missing or invalid local sync manifest"));
    assert_eq!(fs::read(dest.path().join("docs/a.txt")).unwrap(), alpha);
    let second = files.sync_to_dir(dest.path(), &SessionFileSyncOptions::default()).unwrap();
    assert!(second.written.is_empty());
    assert_eq!(second.unchanged, ["docs/a.txt", "nested/b.txt"]);
    assert_eq!(second.prune_blocked_reason, None);
}

#[test]
fn sync_conflict_preserved_and_overwritten_on_demand() {
    let mut server = Server::new();
    let sdk = client(&server);
    let remote = b"remote".to_vec();
    let edited = b"edited".to_vec();
    let listing = page(&[stat_wire("docs/c.txt", &remote)], "gen-1", None);
    sync_fixture(&mut server, vec![listing.clone(), listing], vec![("file-docs-c-txt", remote.clone())]);
    let home = tempfile::tempdir().unwrap();
    let _env = EnvLock::set_home(home.path());
    let dest = tempfile::tempdir().unwrap();
    fs::create_dir_all(dest.path().join("docs")).unwrap();
    fs::write(dest.path().join("docs/c.txt"), &edited).unwrap();
    let files = sdk.session_files(SESSION).unwrap();
    let without = files.sync_to_dir(dest.path(), &SessionFileSyncOptions::default()).unwrap();
    assert_eq!(without.conflicting, ["docs/c.txt"]);
    assert_eq!(fs::read(dest.path().join("docs/c.txt")).unwrap(), edited);
    let with_overwrite = files
        .sync_to_dir(dest.path(), &SessionFileSyncOptions { overwrite: true, ..Default::default() })
        .unwrap();
    assert_eq!(with_overwrite.written, ["docs/c.txt"]);
    assert_eq!(fs::read(dest.path().join("docs/c.txt")).unwrap(), remote);
}

#[test]
fn sync_generation_drift_aborts_before_any_write() {
    let mut server = Server::new();
    let sdk = client(&server);
    let alpha = b"alpha".to_vec();
    let first = page(&[stat_wire("docs/a.txt", &alpha)], "gen-1", Some("cursor-1"));
    let second = page(&[], "gen-2", None);
    sync_fixture(&mut server, vec![first, second], vec![("file-docs-a-txt", alpha)]);
    let home = tempfile::tempdir().unwrap();
    let _env = EnvLock::set_home(home.path());
    let dest = tempfile::tempdir().unwrap();
    let error = sdk
        .session_files(SESSION)
        .unwrap()
        .sync_to_dir(dest.path(), &SessionFileSyncOptions::default())
        .unwrap_err();
    assert!(error.to_string().contains("listing changed during sync"));
    assert!(!dest.path().join("docs").exists());
}

#[test]
fn sync_rechecks_older() { check_prune("older"); }

#[test]
fn sync_rechecks_revoked() { check_prune("revoked"); }

#[test]
fn sync_rechecks_changed() { check_prune("changed"); }

#[test]
fn sync_rechecks_different() { check_prune("different"); }

fn check_prune(mode: &str) {
    let home = tempfile::tempdir().unwrap();
    let _env = EnvLock::set_home(home.path());
    {
        let mut server = Server::new();
        let sdk = client(&server);
        let files = sdk.session_files(SESSION).unwrap();
        let dest = tempfile::tempdir().unwrap();
        let seed = page(&[stat_wire("old", b"a")], "10", None);
        sync_fixture(&mut server, vec![seed], vec![("file-old", b"a".to_vec())]);
        files.sync_to_dir(dest.path(), &Default::default()).unwrap();
        let current = stat_wire("new", b"b");
        let first = if mode == "older" { page(&[], "9", None) }
            else { page(std::slice::from_ref(&current), "11", None) };
        sync_fixture(&mut server, vec![first], vec![("file-new", b"b".to_vec())]);
        let final_page = match mode {
            "older" => page(&[], "9", None),
            "changed" => page(&[current], "12", None),
            _ => page(&[], "11", None),
        };
        let confirmation = server.mock("GET", format!("/agents/sessions/{SESSION}/files").as_str())
            .with_status(if mode == "revoked" { 403 } else { 200 })
            .with_body(final_page.to_string()).expect(usize::from(mode != "older")).create();
        let result = files.sync_to_dir(dest.path(), &SessionFileSyncOptions { remove: true, ..Default::default() });
        drop(_env);
        assert!(result.is_err(), "{mode}: {result:?}");
        assert_eq!(fs::read(dest.path().join("old")).unwrap(), b"a");
        if mode != "older" {
            assert_eq!(fs::read(dest.path().join("new")).unwrap(), b"b");
        }
        confirmation.assert();
    }
}

#[test]
fn sync_prunes_only_unchanged_absent_paths() {
    let mut server = Server::new();
    let sdk = client(&server);
    let alpha = b"alpha".to_vec();
    let beta = b"beta".to_vec();
    let seed = page(
        &[stat_wire("docs/a.txt", &alpha), stat_wire("docs/keep/b.txt", &beta)],
        "gen-1",
        None,
    );
    sync_fixture(&mut server, vec![seed], vec![
        ("file-docs-a-txt", alpha.clone()),
        ("file-docs-keep-b-txt", beta.clone()),
    ]);
    let home = tempfile::tempdir().unwrap();
    let _env = EnvLock::set_home(home.path());
    let dest = tempfile::tempdir().unwrap();
    let files = sdk.session_files(SESSION).unwrap();
    files.sync_to_dir(dest.path(), &SessionFileSyncOptions::default()).unwrap();

    // New listing drops docs/a.txt; a.md is untouched locally → pruned.
    let after = page(&[stat_wire("docs/keep/b.txt", &beta)], "gen-1", None);
    server
        .mock("GET", format!("/agents/sessions/{SESSION}/files").as_str())
        .match_query(Matcher::Any)
        .with_body(serde_json::to_string(&after).unwrap())
        .expect(2)
        .create();
    let pruned = files
        .sync_to_dir(dest.path(), &SessionFileSyncOptions { remove: true, ..Default::default() })
        .unwrap();
    assert_eq!(pruned.removed, ["docs/a.txt"]);
    assert!(!dest.path().join("docs/a.txt").exists());
    assert!(dest.path().join("docs/keep/b.txt").exists());

    // An edited local file is never pruned; it is reported conflicting.
    fs::write(dest.path().join("docs/keep/b.txt"), b"edited").unwrap();
    let empty = page(&[], "gen-1", None);
    server
        .mock("GET", format!("/agents/sessions/{SESSION}/files").as_str())
        .match_query(Matcher::Any)
        .with_body(serde_json::to_string(&empty).unwrap())
        .expect(2)
        .create();
    let preserved = files
        .sync_to_dir(dest.path(), &SessionFileSyncOptions { remove: true, ..Default::default() })
        .unwrap();
    assert!(preserved.removed.is_empty());
    assert_eq!(preserved.conflicting, ["docs/keep/b.txt"]);
    assert_eq!(fs::read(dest.path().join("docs/keep/b.txt")).unwrap(), b"edited");
}

#[test]
fn sync_refuses_symlinks_and_verifies_digests() {
    let mut server = Server::new();
    let sdk = client(&server);
    let alpha = b"alpha".to_vec();
    // Seed a valid manifest first so the later failures are the only blockers.
    let seed = page(&[stat_wire("docs/a.txt", &alpha)], "gen-1", None);
    sync_fixture(&mut server, vec![seed], vec![("file-docs-a-txt", alpha.clone())]);
    let home = tempfile::tempdir().unwrap();
    let _env = EnvLock::set_home(home.path());
    let dest = tempfile::tempdir().unwrap();
    let files = sdk.session_files(SESSION).unwrap();
    files.sync_to_dir(dest.path(), &SessionFileSyncOptions::default()).unwrap();

    fs::create_dir_all(dest.path().join("docs")).unwrap();
    fs::write(dest.path().join("docs/outside.txt"), &alpha).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink("docs/outside.txt", dest.path().join("link.txt")).unwrap();
    // The second listing re-lists the synced file (now unchanged), a path
    // occupied by a symlink, and a fresh file whose body fails its digest.
    let listing = page(
        &[
            stat_wire("docs/a.txt", &alpha),
            stat_wire("link.txt", &alpha),
            stat_wire("bad.txt", &alpha),
        ],
        "gen-1",
        None,
    );
    sync_fixture(&mut server, vec![listing], vec![("file-bad-txt", b"tampered".to_vec())]);
    let run = files.sync_to_dir(dest.path(), &SessionFileSyncOptions::default()).unwrap();
    assert_eq!(run.failed.len(), 2);
    assert!(run.failed.iter().any(|failure| failure.path == "link.txt" && failure.reason.contains("symlink")));
    assert!(run.failed.iter().any(|failure| failure.path == "bad.txt" && failure.reason.contains("digest")));
    assert_eq!(run.unchanged, ["docs/a.txt"]);
    assert!(!dest.path().join("bad.txt").exists());
    assert_eq!(run.prune_blocked_reason.as_deref(), Some("a transfer failed during this run"));
    assert!(dest.path().join("link.txt").is_symlink());
}

#[test]
fn sync_lock_serializes_overlapping_runs() {
    let mut server = Server::new();
    let sdk = client(&server);
    let alpha = b"alpha".to_vec();
    let listing = page(&[stat_wire("docs/a.txt", &alpha)], "gen-1", None);
    sync_fixture(&mut server, vec![listing], vec![("file-docs-a-txt", alpha)]);
    let home = tempfile::tempdir().unwrap();
    let _env = EnvLock::set_home(home.path());
    let dest = tempfile::tempdir().unwrap();
    let files = sdk.session_files(SESSION).unwrap();
    let (manifest, lock) = files.sync_state_paths(dest.path()).unwrap();
    fs::write(&lock, b"held").unwrap();
    let blocked = files
        .sync_to_dir(
            dest.path(),
            &SessionFileSyncOptions {
                lock_wait: Some(std::time::Duration::from_millis(50)),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert!(blocked.to_string().contains("holds the lock"));
    fs::remove_file(&lock).unwrap();
    assert!(!manifest.exists());
}
