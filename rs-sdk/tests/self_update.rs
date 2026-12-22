//! Offline self-update tests against a mockito release channel: download,
//! checksum verification, version gate, atomic replace, and every refusal.
//! The standalone channel is Linux x86_64 (the same contract `install.sh`
//! ships), so this suite is compiled only there.
#![cfg(all(target_os = "linux", target_arch = "x86_64"))]

use hypercli_sdk::self_update::{self, ReleaseTag, SelfUpdateError, SelfUpdateSpec};
use sha2::{Digest as _, Sha256};
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};

/// A fake release payload: ELF magic (the cheap structural check) plus
/// distinguishing content.
fn fake_binary(payload: &str) -> Vec<u8> {
    let mut bytes = vec![0x7f, b'E', b'L', b'F'];
    bytes.extend_from_slice(payload.as_bytes());
    bytes
}

fn hex_digest(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let hash = Sha256::digest(bytes);
    hash.iter()
        .flat_map(|byte| {
            [
                HEX[(byte >> 4) as usize] as char,
                HEX[(byte & 0x0f) as usize] as char,
            ]
        })
        .collect()
}

/// Serve a release channel: the asset, its `.sha256` sibling, and the
/// `<asset>-version.json` manifest (an explicit 404 when the channel
/// carries none — mockito answers unmatched paths with 501, not 404).
fn serve_release(
    server: &mut mockito::Server,
    asset: &[u8],
    checksum_body: &str,
    manifest: Option<&str>,
) {
    let _ = server
        .mock("GET", "/hyper-runner")
        .with_status(200)
        .with_body(asset.to_vec())
        .create();
    let _ = server
        .mock("GET", "/hyper-runner.sha256")
        .with_status(200)
        .with_body(checksum_body.to_owned())
        .create();
    let manifest_mock = server.mock("GET", "/hyper-runner-version.json");
    let manifest_mock = match manifest {
        Some(body) => manifest_mock.with_status(200).with_body(body.to_owned()),
        None => manifest_mock.with_status(404),
    };
    let _ = manifest_mock.create();
}

fn manifest_for(version: &str) -> String {
    format!(r#"{{"schemaVersion":1,"version":"{version}","target":"linux-x86_64"}}"#)
}

/// A spec pointing at `server` with an explicit replace target.
fn spec_against<'a>(
    base: &'a str,
    current_version: &'a str,
    target: &'a Path,
    allow_downgrade: bool,
) -> SelfUpdateSpec<'a> {
    SelfUpdateSpec {
        current_version,
        asset: "hyper-runner",
        tag: ReleaseTag::Rolling,
        base_url: Some(base),
        target_path: Some(target),
        allow_downgrade,
    }
}

fn assert_mode_0755(path: &Path) {
    let mode = std::fs::metadata(path).unwrap().permissions().mode() & 0o7777;
    assert_eq!(mode, 0o755, "mode of {}", path.display());
}

fn assert_no_tmp_residue(directory: &Path) {
    let residue: Vec<PathBuf> = std::fs::read_dir(directory)
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "tmp"))
        .collect();
    assert!(
        residue.is_empty(),
        "temporary files left behind: {residue:?}"
    );
}

#[test]
fn verified_download_retains_provenance_without_replacing_the_target() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let bytes = fake_binary("verified payload");
    let digest = hex_digest(&bytes);
    serve_release(&mut server, &bytes, &digest, Some(&manifest_for("2.0.0")));
    let root = tempfile::tempdir().unwrap();
    let target = root.path().join("hyper-runner");
    let result =
        self_update::download_verified(&spec_against(&base, "1.0.0", &target, false)).unwrap();
    assert_eq!(result.bytes, bytes);
    assert_eq!(result.digest, digest);
    assert_eq!(result.version.as_deref(), Some("2.0.0"));
    assert_eq!(result.manifest.unwrap()["target"], "linux-x86_64");
    assert!(!target.exists());
}

#[test]
fn happy_path_replaces_target_with_checksum_and_manifest() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("new runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    serve_release(
        &mut server,
        &payload,
        &checksum,
        Some(&manifest_for("999.0.0")),
    );

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    std::fs::write(&target, fake_binary("old runner bytes")).unwrap();

    let report = self_update::update(&spec_against(&base, "0.1.0", &target, false)).unwrap();

    assert_eq!(std::fs::read(&target).unwrap(), payload);
    assert_eq!(report.installed_version.as_deref(), Some("999.0.0"));
    assert_eq!(report.replaced, target.canonicalize().unwrap());
    assert_mode_0755(&target);
    assert_no_tmp_residue(dir.path());
}

#[test]
fn checksum_mismatch_leaves_target_unchanged() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("new runner bytes");
    let digest_of_other_bytes = hex_digest(&fake_binary("different bytes"));
    let checksum = format!("{digest_of_other_bytes}  hyper-runner\n");
    serve_release(
        &mut server,
        &payload,
        &checksum,
        Some(&manifest_for("999.0.0")),
    );

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    let original = fake_binary("old runner bytes");
    std::fs::write(&target, &original).unwrap();

    let error = self_update::update(&spec_against(&base, "0.1.0", &target, false)).unwrap_err();

    let SelfUpdateError::ChecksumMismatch { asset } = error else {
        panic!("expected ChecksumMismatch, got {error:?}");
    };
    assert_eq!(asset, "hyper-runner");
    assert_eq!(std::fs::read(&target).unwrap(), original);
    assert_no_tmp_residue(dir.path());
}

#[test]
fn missing_asset_is_reported_honestly() {
    // A channel with the checksum and manifest but no asset.
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("new runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    let _ = server
        .mock("GET", "/hyper-runner")
        .with_status(404)
        .create();
    let _ = server
        .mock("GET", "/hyper-runner.sha256")
        .with_status(200)
        .with_body(checksum)
        .create();
    let _ = server
        .mock("GET", "/hyper-runner-version.json")
        .with_status(200)
        .with_body(manifest_for("999.0.0"))
        .create();

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    let original = fake_binary("old runner bytes");
    std::fs::write(&target, &original).unwrap();

    let error = self_update::update(&spec_against(&base, "0.1.0", &target, false)).unwrap_err();

    let SelfUpdateError::MissingAsset { asset } = error else {
        panic!("expected MissingAsset, got {error:?}");
    };
    assert_eq!(asset, "hyper-runner");
    assert_eq!(std::fs::read(&target).unwrap(), original);
}

#[test]
fn redirecting_downloads_are_followed() {
    // GitHub release URLs 302 to a signed CDN location; the release client
    // must follow redirects (the deliberate divergence from the SDK's
    // no-redirect API default).
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("cdn runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    let _ = server
        .mock("GET", "/hyper-runner")
        .with_status(302)
        .with_header("location", "/signed-cdn/hyper-runner")
        .create();
    let _ = server
        .mock("GET", "/signed-cdn/hyper-runner")
        .with_status(200)
        .with_body(payload.clone())
        .create();
    let _ = server
        .mock("GET", "/hyper-runner.sha256")
        .with_status(200)
        .with_body(checksum)
        .create();
    let _ = server
        .mock("GET", "/hyper-runner-version.json")
        .with_status(200)
        .with_body(manifest_for("999.0.0"))
        .create();

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    std::fs::write(&target, fake_binary("old runner bytes")).unwrap();

    self_update::update(&spec_against(&base, "0.1.0", &target, false)).unwrap();

    assert_eq!(std::fs::read(&target).unwrap(), payload);
}

#[test]
fn non_writable_directory_is_refused_before_any_download() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("new runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    // The asset is never requested: the writability refusal happens before
    // any download.
    let asset = server
        .mock("GET", "/hyper-runner")
        .expect(0)
        .with_status(200)
        .with_body(payload.clone())
        .create();
    let _ = server
        .mock("GET", "/hyper-runner.sha256")
        .with_status(200)
        .with_body(checksum)
        .create();
    let _ = server
        .mock("GET", "/hyper-runner-version.json")
        .with_status(200)
        .with_body(manifest_for("999.0.0"))
        .create();

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    let original = fake_binary("old runner bytes");
    std::fs::write(&target, &original).unwrap();
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o555)).unwrap();

    let error = self_update::update(&spec_against(&base, "0.1.0", &target, false)).unwrap_err();

    // Restore writability so the tempdir can clean itself up.
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(
        matches!(error, SelfUpdateError::NotReplaceable(_)),
        "{error}"
    );
    assert_eq!(std::fs::read(&target).unwrap(), original);
    asset.assert();
}

#[test]
fn symlink_target_is_refused() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("new runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    serve_release(
        &mut server,
        &payload,
        &checksum,
        Some(&manifest_for("999.0.0")),
    );

    let dir = tempfile::tempdir().unwrap();
    let real = dir.path().join("real-runner");
    let original = fake_binary("old runner bytes");
    std::fs::write(&real, &original).unwrap();
    let link = dir.path().join("hyper-runner");
    std::os::unix::fs::symlink(&real, &link).unwrap();

    let error = self_update::update(&spec_against(&base, "0.1.0", &link, false)).unwrap_err();

    assert!(
        matches!(error, SelfUpdateError::NotReplaceable(_)),
        "{error}"
    );
    assert_eq!(std::fs::read(&real).unwrap(), original);
}

#[test]
fn desktop_app_sidecar_is_refused() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("new runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    serve_release(
        &mut server,
        &payload,
        &checksum,
        Some(&manifest_for("999.0.0")),
    );

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    let original = fake_binary("old runner bytes");
    std::fs::write(&target, &original).unwrap();
    // The desktop app bundles its runner next to the app binary; the app
    // updater owns that copy.
    std::fs::write(dir.path().join("hypercli-desktop"), fake_binary("app")).unwrap();

    let error = self_update::update(&spec_against(&base, "0.1.0", &target, false)).unwrap_err();

    assert!(
        matches!(error, SelfUpdateError::AppManagedRunner),
        "{error}"
    );
    assert_eq!(std::fs::read(&target).unwrap(), original);
}

#[test]
fn checksum_file_formats_parse_the_digest() {
    // sha256sum output (digest + two spaces + filename), upper-case hex,
    // and surrounding whitespace/blank lines all carry the same digest.
    for checksum_body in [
        format!(
            "{}  hyper-runner\n",
            hex_digest(&fake_binary("x")).to_uppercase()
        ),
        format!("\n  {}  \n\n", hex_digest(&fake_binary("x"))),
        format!("{} hyper-runner\n", hex_digest(&fake_binary("x"))),
    ] {
        let mut server = mockito::Server::new();
        let base = server.url();
        let payload = fake_binary("x");
        serve_release(&mut server, &payload, &checksum_body, None);

        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("hyper-runner");
        std::fs::write(&target, fake_binary("old runner bytes")).unwrap();

        self_update::update(&spec_against(&base, "0.1.0", &target, false))
            .unwrap_or_else(|error| panic!("checksum body {checksum_body:?}: {error}"));
        assert_eq!(std::fs::read(&target).unwrap(), payload);
    }
}

#[test]
fn mismatched_checksum_name_and_ambiguous_checksums_are_refused() {
    let payload = fake_binary("runner");
    let digest = hex_digest(&payload);
    for body in [
        format!("{digest}  hyper-acp"),
        format!("{digest}\n{digest}"),
    ] {
        let mut server = mockito::Server::new();
        serve_release(&mut server, &payload, &body, None);
        let base = server.url();
        let request = spec_against(&base, "1.0.0", Path::new("unused"), false);
        assert!(matches!(
            self_update::download_verified(&request),
            Err(SelfUpdateError::Http(_))
        ));
    }
}

#[test]
fn malformed_checksum_file_is_a_channel_error() {
    let mut server = mockito::Server::new();
    let base = server.url();
    serve_release(&mut server, &fake_binary("x"), "not-a-digest\n", None);

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    std::fs::write(&target, fake_binary("old runner bytes")).unwrap();

    let error = self_update::update(&spec_against(&base, "0.1.0", &target, false)).unwrap_err();
    assert!(matches!(error, SelfUpdateError::Http(_)), "{error}");
}

#[test]
fn older_target_is_refused_unless_downgrades_are_allowed() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("older runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    serve_release(
        &mut server,
        &payload,
        &checksum,
        Some(&manifest_for("0.0.5")),
    );

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    let original = fake_binary("old runner bytes");
    std::fs::write(&target, &original).unwrap();

    let error = self_update::update(&spec_against(&base, "0.1.0", &target, false)).unwrap_err();
    match error {
        SelfUpdateError::DowngradeRefused { current, target } => {
            assert_eq!(current, "0.1.0");
            assert_eq!(target, "0.0.5");
        }
        other => panic!("expected DowngradeRefused, got {other:?}"),
    }
    assert_eq!(std::fs::read(&target).unwrap(), original);

    // The explicit opt-in proceeds.
    let report = self_update::update(&spec_against(&base, "0.1.0", &target, true)).unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), payload);
    assert_eq!(report.installed_version.as_deref(), Some("0.0.5"));
}

#[test]
fn equal_target_is_refused_by_default() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("same runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    serve_release(
        &mut server,
        &payload,
        &checksum,
        Some(&manifest_for("0.1.0")),
    );

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    let original = fake_binary("old runner bytes");
    std::fs::write(&target, &original).unwrap();

    let error = self_update::update(&spec_against(&base, "0.1.0", &target, false)).unwrap_err();
    assert!(
        matches!(error, SelfUpdateError::DowngradeRefused { .. }),
        "{error}"
    );
    assert_eq!(std::fs::read(&target).unwrap(), original);
}

#[test]
fn pinned_target_uses_the_pin_when_no_manifest_exists() {
    // Pin-driven binaries (no version manifest on the channel): the pin is
    // the gate's target version and the report's version.
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("pinned runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    serve_release(&mut server, &payload, &checksum, None);

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    std::fs::write(&target, fake_binary("old runner bytes")).unwrap();

    let spec = SelfUpdateSpec {
        current_version: "0.1.0",
        asset: "hyper-runner",
        tag: ReleaseTag::Version("0.2.0".to_owned()),
        base_url: Some(&base),
        target_path: Some(&target),
        allow_downgrade: false,
    };
    let report = self_update::update(&spec).unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), payload);
    assert_eq!(report.installed_version.as_deref(), Some("0.2.0"));

    // An older pin is refused without the opt-in.
    let target2 = dir.path().join("hyper-runner-2");
    std::fs::write(&target2, fake_binary("old runner bytes")).unwrap();
    let spec = SelfUpdateSpec {
        current_version: "0.1.0",
        asset: "hyper-runner",
        tag: ReleaseTag::Version("0.0.9".to_owned()),
        base_url: Some(&base),
        target_path: Some(&target2),
        allow_downgrade: false,
    };
    let error = self_update::update(&spec).unwrap_err();
    assert!(
        matches!(error, SelfUpdateError::DowngradeRefused { .. }),
        "{error}"
    );
}

#[test]
fn check_reports_the_manifest_version_without_touching_disk() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    serve_release(
        &mut server,
        &payload,
        &checksum,
        Some(&manifest_for("999.0.0")),
    );

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");
    std::fs::write(&target, fake_binary("old runner bytes")).unwrap();

    let version = self_update::check(&spec_against(&base, "0.1.0", &target, false)).unwrap();
    assert_eq!(version.as_deref(), Some("999.0.0"));
    // check() touches nothing: the target still holds the original bytes.
    assert_eq!(
        std::fs::read(&target).unwrap(),
        fake_binary("old runner bytes")
    );
}

#[test]
fn check_returns_none_without_a_version_manifest() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let payload = fake_binary("runner bytes");
    let checksum = format!("{}  hyper-runner\n", hex_digest(&payload));
    serve_release(&mut server, &payload, &checksum, None);

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");

    let version = self_update::check(&spec_against(&base, "0.1.0", &target, false)).unwrap();
    assert_eq!(version, None);
}

#[test]
fn check_reports_a_missing_channel_as_missing_asset() {
    let mut server = mockito::Server::new();
    let base = server.url();
    let _ = server
        .mock("GET", "/hyper-runner.sha256")
        .with_status(404)
        .create();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("hyper-runner");

    let error = self_update::check(&spec_against(&base, "0.1.0", &target, false)).unwrap_err();
    assert!(
        matches!(error, SelfUpdateError::MissingAsset { .. }),
        "{error}"
    );
}
