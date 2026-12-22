//! Self-update for HyperCLI standalone binaries: download a release asset,
//! verify its checksum, and atomically replace the invoking executable.
//!
//! The channel is the public `HyperCLI/hypercli` GitHub release download set
//! — the same URLs and `.sha256` digests `install.sh` consumes. Integrity is
//! SHA-256 over TLS (checksum parity with `install.sh`); no signature
//! infrastructure is involved. The functions are blocking, credential-free
//! and stateless: they replace exactly one regular file in place and never
//! start, stop, signal or restart any process. Unix rename semantics keep a
//! running process on the old inode; the operator restarts the binary to
//! activate the update.

use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest as _, Sha256};

/// Default public release download base (the tag segment is appended).
pub const DEFAULT_RELEASE_BASE: &str = "https://github.com/HyperCLI/hypercli/releases/download";

/// Upper bound for a downloaded release asset: 200 MiB.
const MAX_ASSET_BYTES: usize = 200 * 1024 * 1024;
/// Upper bound for a downloaded checksum or version-manifest body.
const MAX_TEXT_BYTES: usize = 64 * 1024;
/// TCP connect timeout for the release channel.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// Whole-request timeout (a bounded download; a large asset on a slow link
/// still needs minutes, so this is deliberately generous).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(900);

/// The release tag to pull from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReleaseTag {
    /// The rolling prerelease (`app-latest`).
    Rolling,
    /// A pinned version (`app-v<version>`).
    Version(String),
}

impl ReleaseTag {
    /// URL path segment for the tag.
    fn path_segment(&self) -> String {
        match self {
            ReleaseTag::Rolling => "app-latest".to_owned(),
            ReleaseTag::Version(version) => format!("app-v{version}"),
        }
    }
}

/// What to update and where: the whole self-update request.
#[derive(Debug)]
pub struct SelfUpdateSpec<'a> {
    /// The consuming binary's `env!("CARGO_PKG_VERSION")`.
    pub current_version: &'a str,
    /// The release asset name (e.g. "hyper-runner").
    pub asset: &'a str,
    /// The release tag to pull from.
    pub tag: ReleaseTag,
    /// Override the download base URL (tests/staging).
    pub base_url: Option<&'a str>,
    /// The file to replace. Defaults to `std::env::current_exe()`.
    pub target_path: Option<&'a std::path::Path>,
    /// Allow replacing with an equal or older version.
    pub allow_downgrade: bool,
}

/// The outcome of a successful [`update`].
#[derive(Debug)]
pub struct SelfUpdateReport {
    /// The version the new binary reports (the release manifest's version
    /// when the channel carries one, else the pin, else `None`).
    pub installed_version: Option<String>,
    /// The path that was replaced.
    pub replaced: std::path::PathBuf,
}

/// Every way a self-update can fail. Failures leave the current binary
/// byte-intact (a failed staging attempt removes its temporary file).
#[derive(Debug, thiserror::Error)]
pub enum SelfUpdateError {
    /// The release channel could not be reached, or served a malformed or
    /// oversized response.
    #[error("release channel request failed: {0}")]
    Http(String),
    /// The named release asset is not on the channel (HTTP 404).
    #[error("release asset `{asset}` not found")]
    MissingAsset { asset: String },
    /// The downloaded bytes do not match the published digest.
    #[error("checksum mismatch for `{asset}` — the release may be corrupted")]
    ChecksumMismatch { asset: String },
    /// The target exists but is not a file this user may replace
    /// (symlink, directory, or no write permission on its directory).
    #[error("target is not a user-replaceable regular file: {0}")]
    NotReplaceable(String),
    /// The target lives inside the desktop app bundle; the app updater owns
    /// that copy.
    #[error("this runner is managed by the desktop app; update the app to update its runner")]
    AppManagedRunner,
    /// The available (or pinned) version is equal to or older than the
    /// current one and the spec did not allow a downgrade.
    #[error("downgrade refused: {current} -> {target} (pass allow_downgrade to override)")]
    DowngradeRefused { current: String, target: String },
    /// The standalone release channel only ships Linux x86_64 binaries in
    /// v1; this platform is refused honestly instead.
    #[error("self-update is not supported on this platform for asset `{0}`")]
    UnsupportedPlatform(String),
    /// Local filesystem failure.
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

/// Check what version is available on the release channel without changing
/// anything: fetches the asset's `.sha256` sibling (an existence probe) and
/// the asset's version manifest when the channel carries one.
///
/// Returns the available version string, or `None` when no version manifest
/// exists for the asset (non-runner binaries are pin-driven). Nothing on
/// disk is read or written.
///
/// # Errors
///
/// Returns a [`SelfUpdateError`] when the channel is unreachable, the
/// checksum sibling is missing or malformed, or a present version manifest
/// cannot be parsed.
pub fn check(spec: &SelfUpdateSpec<'_>) -> Result<Option<String>, SelfUpdateError> {
    let client = release_client(spec)?;
    let base = base_url(spec);
    let checksum_name = format!("{}.sha256", spec.asset);
    let checksum = require(
        fetch_text(
            &client,
            &asset_url(&base, &checksum_name),
            &checksum_name,
            MAX_TEXT_BYTES,
        )?,
        &checksum_name,
    )?;
    parse_digest(&checksum, &checksum_name)?;
    manifest_version(&client, &base, spec.asset)
}

/// Download, verify, and atomically replace the target binary.
///
/// Order of operations: resolve and guard the target, fetch the published
/// digest, resolve the channel version and apply the version gate, download
/// the (bounded) asset, verify its SHA-256, then stage it in the target's
/// own directory (unique tmp file, fsync, mode 0755, rename over the
/// target, fsync the directory) and return the report. Nothing is printed;
/// the caller decides what to say.
///
/// # Errors
///
/// Returns a [`SelfUpdateError`] for every refusal and failure above; the
/// target file is never left half-written.
pub fn update(spec: &SelfUpdateSpec<'_>) -> Result<SelfUpdateReport, SelfUpdateError> {
    if !platform_supported() {
        return Err(SelfUpdateError::UnsupportedPlatform(spec.asset.to_owned()));
    }
    let target = resolve_target(spec.target_path)?;
    let directory = target
        .parent()
        .ok_or_else(|| SelfUpdateError::NotReplaceable(target.display().to_string()))?
        .to_path_buf();
    ensure_not_app_managed(&directory)?;
    ensure_directory_writable(&directory)?;

    let download = download_verified(spec)?;
    stage_and_replace(&target, spec.asset, &download.bytes)?;
    Ok(SelfUpdateReport {
        installed_version: download.version,
        replaced: target,
    })
}

/// A bounded download checked against the existing release checksum. The
/// caller must validate platform, provenance and installation policy before
/// using these bytes. A checksum alone does not establish publisher identity.
#[derive(Debug)]
pub struct VerifiedDownload {
    /// Exact release payload after digest verification.
    pub bytes: Vec<u8>,
    /// Lowercase hexadecimal SHA-256 from the release sibling.
    pub digest: String,
    /// Channel version, or the explicit tag pin when there is no manifest.
    pub version: Option<String>,
    /// Original version manifest for the caller's target and provenance checks.
    pub manifest: Option<serde_json::Value>,
}

/// Fetch an asset without opening or replacing a local file. This is the
/// transport used by [`update`] and callers with their own installation policy.
///
/// # Errors
/// Returns channel, version, checksum or payload errors as in [`update`].
pub fn download_verified(spec: &SelfUpdateSpec<'_>) -> Result<VerifiedDownload, SelfUpdateError> {
    let client = release_client(spec)?;
    let base = base_url(spec);
    let checksum_name = format!("{}.sha256", spec.asset);
    let checksum = require(
        fetch_text(
            &client,
            &asset_url(&base, &checksum_name),
            &checksum_name,
            MAX_TEXT_BYTES,
        )?,
        &checksum_name,
    )?;
    let digest = parse_digest(&checksum, &checksum_name)?;
    let manifest = fetch_manifest(&client, &base, spec.asset)?;
    let target_version = manifest
        .as_ref()
        .and_then(|value| value["version"].as_str())
        .map(str::to_owned)
        .or_else(|| spec.tag.clone().version_pin());
    version_gate(
        spec.current_version,
        target_version.as_deref(),
        spec.allow_downgrade,
    )?;

    let asset_bytes = fetch_asset(&client, &asset_url(&base, spec.asset), spec.asset)?;
    let computed = to_hex(&Sha256::digest(&asset_bytes));
    if computed != digest {
        return Err(SelfUpdateError::ChecksumMismatch {
            asset: spec.asset.to_owned(),
        });
    }
    if !payload_is_elf(&asset_bytes) {
        return Err(SelfUpdateError::Http(format!(
            "{}: release asset is not a Linux ELF binary",
            spec.asset
        )));
    }
    Ok(VerifiedDownload {
        bytes: asset_bytes,
        digest,
        version: target_version,
        manifest,
    })
}

/// The standalone release channel ships Linux x86_64 binaries; other
/// platforms get an honest refusal in v1.
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn platform_supported() -> bool {
    true
}

#[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
fn platform_supported() -> bool {
    false
}

/// Resolve the file to replace: the explicit path or `current_exe()`.
/// Symlinks and non-regular files are refused — self-update replaces the
/// file itself, never a link's destination.
fn resolve_target(explicit: Option<&Path>) -> Result<PathBuf, SelfUpdateError> {
    let raw = match explicit {
        Some(path) => path.to_path_buf(),
        None => std::env::current_exe()?,
    };
    let metadata = std::fs::symlink_metadata(&raw)?;
    if metadata.file_type().is_symlink() {
        return Err(SelfUpdateError::NotReplaceable(format!(
            "{} is a symlink",
            raw.display()
        )));
    }
    let target = raw.canonicalize()?;
    if !target.is_file() {
        return Err(SelfUpdateError::NotReplaceable(format!(
            "{} is not a regular file",
            target.display()
        )));
    }
    Ok(target)
}

/// The desktop app bundles its runner as a sibling of the app binary and
/// updates it through the app updater; a self-update here would fight that
/// owner, so refuse.
fn ensure_not_app_managed(directory: &Path) -> Result<(), SelfUpdateError> {
    if directory.join("hypercli-desktop").is_file() {
        return Err(SelfUpdateError::AppManagedRunner);
    }
    Ok(())
}

/// Refuse before any network traffic when the target's directory is not
/// writable by this user (the directory, not the file, is what a rename
/// needs).
fn ensure_directory_writable(directory: &Path) -> Result<(), SelfUpdateError> {
    if !directory_is_writable(directory) {
        return Err(SelfUpdateError::NotReplaceable(format!(
            "no write permission on {}",
            directory.display()
        )));
    }
    Ok(())
}

#[cfg(unix)]
fn directory_is_writable(directory: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt as _;
    let Ok(path) = CString::new(directory.as_os_str().as_bytes()) else {
        return false;
    };
    let result = unsafe { libc::access(path.as_ptr(), libc::W_OK | libc::X_OK) };
    result == 0
}

#[cfg(not(unix))]
fn directory_is_writable(_directory: &Path) -> bool {
    true
}

/// A dedicated blocking client for the release channel. GitHub release
/// download URLs answer 302 with a signed CDN location, so redirects are
/// followed — the one deliberate divergence from the SDK API client's
/// `Policy::none()` default. As in `HyperCliClient`, the builder is run on
/// a plain thread when called from inside an async context.
fn release_client(spec: &SelfUpdateSpec<'_>) -> Result<reqwest::blocking::Client, SelfUpdateError> {
    let https_only = spec.base_url.is_none_or(|url| url.starts_with("https://"));
    let build = move || {
        reqwest::blocking::Client::builder()
            .https_only(https_only)
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::limited(5))
            .build()
    };
    let client = if tokio::runtime::Handle::try_current().is_err() {
        build()
    } else {
        std::thread::spawn(build)
            .join()
            .map_err(|_| SelfUpdateError::Http("release client build thread panicked".into()))?
    };
    client.map_err(|error| SelfUpdateError::Http(error.to_string()))
}

/// Download base: the explicit override, else the default public release
/// base with the tag segment appended. A trailing slash is tolerated.
fn base_url(spec: &SelfUpdateSpec<'_>) -> String {
    let root = spec
        .base_url
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{DEFAULT_RELEASE_BASE}/{}", spec.tag.path_segment()));
    root.trim_end_matches('/').to_owned()
}

fn asset_url(base: &str, name: &str) -> String {
    format!("{base}/{name}")
}

/// The version published in the asset's `<asset>-version.json` manifest,
/// or `None` when the channel carries no manifest for this asset
/// (non-runner binaries are pin-driven).
fn manifest_version(
    client: &reqwest::blocking::Client,
    base: &str,
    asset: &str,
) -> Result<Option<String>, SelfUpdateError> {
    Ok(fetch_manifest(client, base, asset)?
        .and_then(|value| value["version"].as_str().map(str::to_owned)))
}

fn fetch_manifest(
    client: &reqwest::blocking::Client,
    base: &str,
    asset: &str,
) -> Result<Option<serde_json::Value>, SelfUpdateError> {
    let manifest_name = format!("{asset}-version.json");
    match fetch_text(
        client,
        &asset_url(base, &manifest_name),
        &manifest_name,
        MAX_TEXT_BYTES,
    )? {
        Some(body) => parse_version_manifest(&body, &manifest_name).map(Some),
        None => Ok(None),
    }
}

impl ReleaseTag {
    /// The pinned version, when the tag names one.
    fn version_pin(self) -> Option<String> {
        match self {
            ReleaseTag::Rolling => None,
            ReleaseTag::Version(version) => Some(version),
        }
    }
}

/// Refuse equal or older targets unless the spec allows a downgrade.
/// Versions that do not parse as semver skip the comparison: the gate only
/// refuses what it can order, and never invents version authority.
fn version_gate(
    current: &str,
    target: Option<&str>,
    allow_downgrade: bool,
) -> Result<(), SelfUpdateError> {
    let Some(target) = target else {
        return Ok(());
    };
    if let (Ok(current), Ok(target)) = (
        semver::Version::parse(current),
        semver::Version::parse(target),
    ) {
        if target <= current && !allow_downgrade {
            return Err(SelfUpdateError::DowngradeRefused {
                current: current.to_string(),
                target: target.to_string(),
            });
        }
    }
    Ok(())
}

/// Parse a `.sha256` sibling: one non-empty line holding the hex digest,
/// optionally followed by the filename (`sha256sum` output format).
/// Upper-case hex is accepted.
fn parse_digest(body: &str, name: &str) -> Result<String, SelfUpdateError> {
    let mut lines = body.lines().map(str::trim).filter(|line| !line.is_empty());
    let line = lines
        .next()
        .ok_or_else(|| SelfUpdateError::Http(format!("{name}: empty checksum file")))?;
    let mut fields = line.split_whitespace();
    let digest = fields.next().unwrap_or_default().to_ascii_lowercase();
    if fields.next().is_some_and(|filename| {
        let filename = filename.strip_prefix('*').unwrap_or(filename);
        filename.strip_prefix("./").unwrap_or(filename) != name.trim_end_matches(".sha256")
    }) || fields.next().is_some()
        || lines.next().is_some()
    {
        return Err(SelfUpdateError::Http(format!(
            "{name}: unexpected checksum asset"
        )));
    }
    let well_formed = digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit());
    if !well_formed {
        return Err(SelfUpdateError::Http(format!(
            "{name}: malformed checksum digest"
        )));
    }
    Ok(digest)
}

/// Read the `version` field from a release version manifest.
fn parse_version_manifest(body: &str, name: &str) -> Result<serde_json::Value, SelfUpdateError> {
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|error| SelfUpdateError::Http(format!("{name}: {error}")))?;
    value
        .get("version")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| SelfUpdateError::Http(format!("{name}: missing version field")))?;
    Ok(value)
}

/// Fetch a small text asset from the channel. `None` means HTTP 404; other
/// non-success statuses and transport errors are `Http`.
fn fetch_text(
    client: &reqwest::blocking::Client,
    url: &str,
    name: &str,
    max_bytes: usize,
) -> Result<Option<String>, SelfUpdateError> {
    let response = client
        .get(url)
        .send()
        .map_err(|error| SelfUpdateError::Http(format!("{name}: {error}")))?;
    let status = response.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(SelfUpdateError::Http(format!("{name}: HTTP {status}")));
    }
    let mut body = String::new();
    response
        .take(max_bytes as u64 + 1)
        .read_to_string(&mut body)
        .map_err(|error| SelfUpdateError::Http(format!("{name}: {error}")))?;
    if body.len() > max_bytes {
        return Err(SelfUpdateError::Http(format!(
            "{name}: response exceeds byte limit"
        )));
    }
    Ok(Some(body))
}

/// Turn a 404 (`None`) into `MissingAsset`.
fn require(body: Option<String>, name: &str) -> Result<String, SelfUpdateError> {
    body.ok_or_else(|| SelfUpdateError::MissingAsset {
        asset: name.to_owned(),
    })
}

/// Download the asset with a hard size bound: content-length precheck plus
/// a capped read, mirroring the SDK's bounded file-body pattern.
fn fetch_asset(
    client: &reqwest::blocking::Client,
    url: &str,
    asset: &str,
) -> Result<Vec<u8>, SelfUpdateError> {
    let response = client
        .get(url)
        .send()
        .map_err(|error| SelfUpdateError::Http(format!("{asset}: {error}")))?;
    let status = response.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err(SelfUpdateError::MissingAsset {
            asset: asset.to_owned(),
        });
    }
    if !status.is_success() {
        return Err(SelfUpdateError::Http(format!("{asset}: HTTP {status}")));
    }
    if response
        .content_length()
        .is_some_and(|size| size > MAX_ASSET_BYTES as u64)
    {
        return Err(SelfUpdateError::Http(format!(
            "{asset}: release asset exceeds byte limit"
        )));
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_ASSET_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| SelfUpdateError::Http(format!("{asset}: {error}")))?;
    if bytes.len() > MAX_ASSET_BYTES {
        return Err(SelfUpdateError::Http(format!(
            "{asset}: release asset exceeds byte limit"
        )));
    }
    Ok(bytes)
}

/// Cheap structural check on Linux: the payload must start with the ELF
/// magic bytes. (Full static-musl validation stays with the release build;
/// the checksum already pins the exact bytes.)
#[cfg(target_os = "linux")]
fn payload_is_elf(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x7f, b'E', b'L', b'F'])
}

#[cfg(not(target_os = "linux"))]
fn payload_is_elf(_bytes: &[u8]) -> bool {
    true
}

/// Stage the new bytes in the target's own directory and rename them into
/// place: unique tmp file, write, fsync, mode 0755, rename over the target,
/// fsync the directory. On any failure the tmp file is removed and the
/// target is untouched. A rename over a running binary leaves the running
/// process on the old inode; the next start uses the new file.
fn stage_and_replace(target: &Path, asset: &str, bytes: &[u8]) -> Result<(), SelfUpdateError> {
    let Some(directory) = target.parent() else {
        return Err(SelfUpdateError::NotReplaceable(
            target.display().to_string(),
        ));
    };
    let tmp = directory.join(format!("{asset}.{}.tmp", uuid::Uuid::new_v4()));
    let staged = (|| -> std::io::Result<()> {
        let mut file = std::fs::File::create(&tmp)?;
        std::io::Write::write_all(&mut file, bytes)?;
        file.sync_all()?;
        set_executable_mode(&tmp)
    })();
    if let Err(error) = staged {
        drop(std::fs::remove_file(&tmp));
        return Err(stage_error(target, error));
    }
    if let Err(error) = std::fs::rename(&tmp, target) {
        drop(std::fs::remove_file(&tmp));
        return Err(stage_error(target, error));
    }
    sync_dir(directory).map_err(SelfUpdateError::Io)?;
    Ok(())
}

/// Permission failures while staging mean the target is not user-replaceable;
/// every other error stays an honest I/O error.
fn stage_error(context: &Path, error: std::io::Error) -> SelfUpdateError {
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        SelfUpdateError::NotReplaceable(format!("no write permission for {}", context.display()))
    } else {
        SelfUpdateError::Io(error)
    }
}

#[cfg(unix)]
fn set_executable_mode(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
}

#[cfg(not(unix))]
fn set_executable_mode(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn sync_dir(directory: &Path) -> std::io::Result<()> {
    std::fs::File::open(directory).and_then(|handle| handle.sync_all())
}

#[cfg(not(unix))]
fn sync_dir(_directory: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Lower-case hex encoding of a digest (no `hex` dependency for one call).
fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}
