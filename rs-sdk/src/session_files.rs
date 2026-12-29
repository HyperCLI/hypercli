//! Session files — durable, published conversation file metadata and transfers.
//!
//! Mirror of the ts-sdk `session-files.ts` contract (PLAN.files.md): every
//! published file of a platform session is visible to every current member
//! through the agents gateway under `/sessions/{id}/files`. `stat` and `list`
//! read the same committed metadata; `upload` returns only after the Backend
//! commits the publication; `request_tomd`/`request_summarize` are the only
//! operations that queue processing; `share` mints an expiring public link as
//! a deliberate user action. Parsing is strict — a malformed payload is a
//! contract change and fails loudly. The share URL never appears in `Debug`
//! output.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::rooms::canonical_uuid;
use crate::{HyperCliClient, HyperCliError};

/// The five processing states shared by `tomd_status` and `summary_status`.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionFileProcessingState {
    Notrun,
    Queued,
    Running,
    Errored,
    Done,
}

/// Exactly one verified uploader identity — never both, never neither.
#[derive(Clone, Debug, Eq, PartialEq, Deserialize)]
pub struct SessionFileUploader {
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
}

impl SessionFileUploader {
    fn validate(&self) -> Result<(), HyperCliError> {
        let exactly_one = match (&self.user_id, &self.agent_id) {
            (Some(user), None) => !user.is_empty(),
            (None, Some(agent)) => !agent.is_empty(),
            _ => false,
        };
        if exactly_one {
            Ok(())
        } else {
            Err(invalid("uploaded_by"))
        }
    }
}

/// Metadata retained after deletion. Reject mixed live/deleted responses.
#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all(serialize = "camelCase"))]
pub struct SessionFileTombstone {
    pub session_id: String,
    pub file_id: String,
    pub path: String,
    pub created_at: String,
    pub modified_at: String,
    pub deleted_at: String,
}

/// One stat response. Deleted files have no revision or content fields.
pub enum SessionFileMetadata {
    Live(Box<SessionFileStat>),
    Deleted(SessionFileTombstone),
}

impl SessionFileMetadata {
    pub fn live(&self) -> Option<&SessionFileStat> {
        match self {
            Self::Live(stat) => Some(stat),
            Self::Deleted(_) => None,
        }
    }

    pub fn tombstone(&self) -> Option<&SessionFileTombstone> {
        match self {
            Self::Deleted(row) => Some(row),
            Self::Live(_) => None,
        }
    }
}

/// Metadata for one immutable revision of a session file (backend `stat`).
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct SessionFileStat {
    pub session_id: String,
    pub file_id: String,
    pub revision_id: String,
    pub path: String,
    pub filename: String,
    #[serde(default)]
    pub member_url: Option<String>,
    #[serde(default)]
    pub content_type: Option<String>,
    pub size_bytes: u64,
    pub sha256: String,
    pub uploaded_by: SessionFileUploader,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub uploaded_at: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub modified_at: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub summary_md: Option<String>,
    #[serde(default)]
    pub keywords_md: Option<String>,
    pub summary_status: SessionFileProcessingState,
    #[serde(default)]
    pub summarized_at: Option<String>,
    pub tomd_status: SessionFileProcessingState,
    #[serde(default)]
    pub part_count: Option<u64>,
}

impl SessionFileStat {
    /// Derived from `summary_status` alone — there is no second stored flag.
    pub fn is_summarized(&self) -> bool {
        self.summary_status == SessionFileProcessingState::Done
    }

    /// Validate the strict DTO contract after deserialization: identity
    /// fields non-empty, lowercase-hex digest, exactly one uploader identity,
    /// RFC 3339 timestamps, non-empty keywords. A violation is a contract
    /// change and fails loudly.
    pub fn validate(&self) -> Result<(), HyperCliError> {
        if self.deleted_at.is_some() {
            return Err(invalid("deleted file"));
        }
        if let Some(location) = &self.member_url {
            let name = self.filename.trim_matches([' ', '.']);
            let encoded = urlenc(if name.is_empty() { "file" } else { name });
            let valid = ["https://files.hypercli.com", "https://files.dev.hypercli.com"]
                .iter()
                .any(|origin| {
                    location.strip_prefix(&format!("{origin}/file-content/member/"))
                        .and_then(|tail| tail.strip_suffix(&format!("/{encoded}?session_id={}", self.session_id)))
                        .is_some_and(|id| canonical_uuid(id).as_deref() == Some(id))
                });
            if !valid {
                return Err(invalid("member_url"));
            }
        }
        for (field, value) in [
            ("session_id", &self.session_id),
            ("file_id", &self.file_id),
            ("revision_id", &self.revision_id),
            ("path", &self.path),
            ("filename", &self.filename),
        ] {
            if value.is_empty() {
                return Err(invalid(field));
            }
        }
        let hex = self.sha256.chars().count() == 64
            && self.sha256.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase());
        if !hex {
            return Err(invalid("sha256"));
        }
        self.uploaded_by.validate()?;
        for (field, value) in [
            ("created_at", &self.created_at),
            ("uploaded_at", &self.uploaded_at),
            ("published_at", &self.published_at),
            ("deleted_at", &self.deleted_at),
            ("modified_at", &self.modified_at),
            ("summarized_at", &self.summarized_at),
        ] {
            if let Some(stamp) = value {
                if !rfc3339(stamp) {
                    return Err(invalid(field));
                }
            }
        }
        if self.keywords.iter().any(|keyword| keyword.is_empty()) {
            return Err(invalid("keywords"));
        }
        Ok(())
    }
}

/// One page of the session file listing; `generation` pins the snapshot.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct SessionFilePage {
    pub items: Vec<SessionFileStat>,
    #[serde(default)]
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub generation: String,
}

impl SessionFilePage {
    fn validate(&self) -> Result<(), HyperCliError> {
        if self.generation.is_empty() {
            return Err(invalid("generation"));
        }
        match (&self.next_cursor, self.has_more) {
            (Some(cursor), true) if !cursor.is_empty() && !self.items.is_empty() => {}
            (None, false) => {}
            _ => return Err(invalid("page")),
        }
        for item in &self.items {
            item.validate()?;
        }
        Ok(())
    }
}

/// A minted public link; the URL is hidden from `Debug` output.
#[derive(Clone, PartialEq, Deserialize)]
pub struct SessionFileShare {
    pub url: String,
    pub share_id: String,
    pub revision_id: String,
    pub part_number: Option<u32>,
    pub expires_at: String,
}

impl std::fmt::Debug for SessionFileShare {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionFileShare")
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

impl SessionFileShare {
    fn validate(&self) -> Result<(), HyperCliError> {
        if !self.url.starts_with("https://") || self.share_id.is_empty() || self.revision_id.is_empty() || !rfc3339(&self.expires_at) {
            return Err(invalid("share url"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct SessionFileTask {
    pub session_id: String,
    pub request_id: String,
    pub revision_id: String,
    pub kind: String,
    pub status: SessionFileProcessingState,
    pub replay: bool,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct SessionFileWithdrawal {
    pub share_id: String,
    pub withdrawn: bool,
    pub withdrawn_at: String,
}

fn request_key(value: Option<&str>) -> Result<String, HyperCliError> {
    match value {
        None => Ok(Uuid::new_v4().to_string()),
        Some(key) if (1..=128).contains(&key.len()) && key.bytes().all(|b| (32..=126).contains(&b)) => Ok(key.to_owned()),
        _ => Err(invalid("request_id")),
    }
}

/// Resolve a file by current path or by immutable file id, never both.
#[derive(Clone, Copy, Debug)]
pub enum SessionFileSelector<'a> {
    Path(&'a str),
    FileId(&'a str),
}

impl SessionFileSelector<'_> {
    fn params(&self, revision_id: Option<&str>) -> Result<Vec<(&'static str, String)>, HyperCliError> {
        let mut params = match self {
            Self::Path(path) => {
                checked_relative_path(path)?;
                vec![("path", (*path).to_owned())]
            }
            Self::FileId("") => return Err(invalid("file_id")),
            Self::FileId(file_id) => vec![("file_id", (*file_id).to_owned())],
        };
        if let Some(revision) = revision_id {
            if revision.is_empty() { return Err(invalid("revision_id")); }
            params.push(("revision_id", revision.to_owned()));
        }
        Ok(params)
    }
}

/// Listing filters; ordering applies across the whole listing before pagination.
#[derive(Clone, Debug, Default)]
pub struct SessionFileListOptions {
    pub prefix: Option<String>,
    pub summarized: bool,
    /// UTC RFC 3339 timestamp, or a duration (`24h`, `30m`, `90s`, `7d`) resolved once.
    pub modified_since: Option<String>,
    pub sort_modified: bool,
    pub desc: bool,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

/// Options for one explicit sync run.
#[derive(Clone, Debug, Default)]
pub struct SessionFileSyncOptions {
    pub prefix: Option<String>,
    pub overwrite: bool,
    pub remove: bool,
    pub lock_wait: Option<Duration>,
}

/// One failed transfer in the sync report.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionFileSyncFailure {
    pub path: String,
    pub reason: String,
}

/// The five-bucket local sync report (paths relative to the destination root).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionFileSyncReport {
    pub written: Vec<String>,
    pub unchanged: Vec<String>,
    pub conflicting: Vec<String>,
    pub removed: Vec<String>,
    pub failed: Vec<SessionFileSyncFailure>,
    pub prune_blocked_reason: Option<String>,
}

const RFC3339: &str = r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$";
const DURATION: &str = r"^(\d{1,10})([dhms])$";
const MANIFEST_VERSION: u32 = 1;
const LOCK_POLL: Duration = Duration::from_millis(250);
const LOCK_WAIT: Duration = Duration::from_secs(10);

fn invalid(field: &str) -> HyperCliError {
    HyperCliError::InvalidResponse(format!("Invalid session file {field}"))
}

fn rfc3339_pattern() -> &'static regex::Regex {
    static RFC3339_PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    RFC3339_PATTERN.get_or_init(|| regex::Regex::new(RFC3339).unwrap())
}

fn duration_pattern() -> &'static regex::Regex {
    static DURATION_PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    DURATION_PATTERN.get_or_init(|| regex::Regex::new(DURATION).unwrap())
}

fn rfc3339(value: &str) -> bool {
    rfc3339_pattern().is_match(value)
}

fn sha256_hex(content: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(content);
    let digest = hasher.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Resolve the cutoff once per listing: RFC 3339 passes through, durations
/// (`7d`, `24h`, `30m`, `90s`) become a UTC cutoff.
pub fn resolve_session_file_modified_since(value: &str) -> Result<String, HyperCliError> {
    if rfc3339(value) {
        return Ok(value.to_owned());
    }
    let duration = duration_pattern()
        .captures(value)
        .ok_or_else(|| HyperCliError::InvalidResponse(
            "Invalid modified_since: pass a UTC RFC 3339 timestamp or a duration like '24h'".into(),
        ))?;
    let amount: u64 = duration[1].parse().map_err(|_| invalid("modified_since"))?;
    let unit_ms = match &duration[2] {
        "d" => 86_400_000u64,
        "h" => 3_600_000,
        "m" => 60_000,
        _ => 1_000,
    };
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| HyperCliError::Transport(error.to_string()))?
        .as_millis() as u64;
    let cutoff = now_ms.saturating_sub(amount.saturating_mul(unit_ms));
    let seconds = cutoff / 1_000;
    let millis = cutoff % 1_000;
    let civil = time_from_unix(seconds as i64);
    Ok(format!("{civil}.{millis:03}Z"))
}

/// Minimal UTC civil-time formatting for the duration cutoff (no chrono dep).
fn time_from_unix(seconds: i64) -> String {
    let days = seconds.div_euclid(86_400);
    let time_of_day = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = time_of_day / 3_600;
    let minute = (time_of_day % 3_600) / 60;
    let second = time_of_day % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}")
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    // Howard Hinnant's days_from_civil inverse.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = if month <= 2 { year + 1 } else { year };
    (year, month, day)
}

fn checked_relative_path(value: &str) -> Result<Vec<String>, HyperCliError> {
    if value.is_empty()
        || (value.as_bytes().get(1) == Some(&b':') && value.as_bytes()[0].is_ascii_alphabetic())
        || value.contains('\\')
        || value.contains('\0')
        || value.starts_with('/')
        || value.split('/').next() == Some(".tomd")
        || value.split('/').any(|segment| matches!(segment, "" | "." | ".."))
    {
        return Err(HyperCliError::InvalidResponse(format!(
            "unsafe session file path: {value}"
        )));
    }
    Ok(value.split('/').map(str::to_owned).collect())
}

fn within_prefix(rel_path: &str, prefix: Option<&str>) -> bool {
    let Some(prefix) = prefix else { return true; };
    let boundary = if prefix.ends_with('/') { prefix.to_owned() } else { format!("{prefix}/") };
    rel_path.starts_with(&boundary)
}

fn hyper_home() -> PathBuf {
    if let Some(home) = std::env::var_os("HYPER_HOME") {
        let home = PathBuf::from(home);
        if !home.as_os_str().is_empty() {
            return home;
        }
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".hypercli")
}

#[derive(Deserialize, Serialize)]
struct SyncManifestEntry {
    revision_id: String,
    sha256: String,
}

#[derive(Deserialize, Serialize)]
struct SyncManifest {
    version: u32,
    session_id: String,
    generation: String,
    entries: std::collections::BTreeMap<String, SyncManifestEntry>,
}

/// Blocking session-files surface for one platform session. The session UUID
/// is validated once, at construction.
pub struct SessionFilesClient<'client> {
    pub(crate) client: &'client HyperCliClient,
    session_id: String,
}

impl HyperCliClient {
    /// The session files surface for one platform session. The UUID is
    /// validated once here; every method is scoped to that session.
    pub fn session_files(&self, session_id: &str) -> Result<SessionFilesClient<'_>, HyperCliError> {
        let id = canonical_uuid(session_id)
            .ok_or_else(|| HyperCliError::InvalidResponse("Invalid session UUID".into()))?;
        Ok(SessionFilesClient { client: self, session_id: id })
    }
}

impl SessionFilesClient<'_> {
    /// Resolve one file's committed metadata by current path or file id — even
    /// when it has never been synced locally. Never downloads bytes or starts
    /// conversion or summarization.
    pub fn stat(
        &self,
        selector: SessionFileSelector<'_>,
        revision_id: Option<&str>,
    ) -> Result<SessionFileStat, HyperCliError> {
        match self.metadata(selector, revision_id)? {
            SessionFileMetadata::Live(stat) => Ok(*stat),
            SessionFileMetadata::Deleted(_) => Err(invalid("deleted file")),
        }
    }

    /// Resolve metadata in a single request; a revision pin always requires a live file.
    pub fn metadata(
        &self,
        selector: SessionFileSelector<'_>,
        revision_id: Option<&str>,
    ) -> Result<SessionFileMetadata, HyperCliError> {
        let row = self.get_json("files/stat", &selector.params(revision_id)?)?;
        if !row["deleted_at"].is_null() {
            if revision_id.is_some() {
                return Err(invalid("deleted revision"));
            }
            let id = row["file_id"].as_str().and_then(canonical_uuid)
                .ok_or_else(|| invalid("file_id"))?;
            let deleted = self.parse_tombstone(row, &id)?;
            match selector {
                SessionFileSelector::FileId(file) if file == deleted.file_id => {}
                SessionFileSelector::Path(path) if path == deleted.path => {}
                _ => return Err(invalid("mismatched tombstone")),
            }
            return Ok(SessionFileMetadata::Deleted(deleted));
        }
        let stat = Self::parse_stat(row)?;
        let matches = match selector {
            SessionFileSelector::FileId(id) => id == stat.file_id,
            SessionFileSelector::Path(path) => path == stat.path,
        };
        if !matches || stat.session_id != self.session_id || revision_id.is_some_and(|id| id != stat.revision_id) {
            return Err(invalid("mismatched stat"));
        }
        Ok(SessionFileMetadata::Live(Box::new(stat)))
    }

    /// One authorized listing page. Filters and ordering apply across the
    /// whole listing before pagination.
    pub fn list(&self, options: &SessionFileListOptions) -> Result<SessionFilePage, HyperCliError> {
        let mut params: Vec<(&str, String)> = Vec::new();
        if let Some(prefix) = &options.prefix {
            let prefix = prefix.strip_suffix('/').unwrap_or(prefix);
            checked_relative_path(prefix)?;
            params.push(("prefix", prefix.to_owned()));
        }
        if options.summarized {
            params.push(("summarized", "true".to_owned()));
        }
        if let Some(modified_since) = &options.modified_since {
            params.push(("modified_since", resolve_session_file_modified_since(modified_since)?));
        }
        if options.sort_modified {
            params.push(("sort", "modified".to_owned()));
        }
        if options.desc {
            params.push(("descending", "true".to_owned()));
        }
        if let Some(limit) = options.limit {
            if !(1..=1000).contains(&limit) { return Err(invalid("limit")); }
            params.push(("limit", limit.to_string()));
        }
        if let Some(cursor) = &options.cursor {
            params.push(("cursor", cursor.clone()));
        }
        let row = self.get_json("files", &params)?;
        if row.get("next_cursor").is_none() {
            return Err(invalid("missing listing cursor"));
        }
        let page: SessionFilePage = serde_json::from_value(row)
            .map_err(|_| invalid("page"))?;
        page.validate()?;
        if page.items.iter().any(|item| item.session_id != self.session_id || !within_prefix(&item.path, options.prefix.as_deref())) {
            return Err(invalid("listing: foreign session or prefix"));
        }
        Ok(page)
    }

    /// Publish a local file at a session-relative destination. Returns only
    /// the publication-committed metadata; `request_id` deduplicates retries.
    pub fn upload(
        &self,
        local_path: impl AsRef<Path>,
        dest_path: &str,
        request_id: Option<&str>,
    ) -> Result<SessionFileStat, HyperCliError> {
        let local_path = local_path.as_ref();
        let size = std::fs::metadata(local_path)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?.len();
        crate::client::check_upload_size(size, crate::SESSION_FILE_MAX_BYTES, "Session")?;
        let content = std::fs::read(local_path)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        let filename = local_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("file");
        self.upload_bytes(&content, dest_path, Some(filename), None, request_id)
    }

    /// Publish in-memory bytes at a session-relative destination. Same
    /// publication-commit and dedup contract as [`Self::upload`].
    pub fn upload_bytes(
        &self,
        content: &[u8],
        dest_path: &str,
        filename: Option<&str>,
        content_type: Option<&str>,
        request_id: Option<&str>,
    ) -> Result<SessionFileStat, HyperCliError> {
        crate::client::check_upload_size(content.len() as u64, crate::SESSION_FILE_MAX_BYTES, "Session")?;
        checked_relative_path(dest_path)?;
        let request_id = request_key(request_id)?;
        let filename = filename.unwrap_or_else(|| dest_path.rsplit('/').next().unwrap_or("file"));
        let content_type = content_type.unwrap_or("application/octet-stream");
        let query = [("path", dest_path.to_owned()), ("filename", filename.to_owned()),
                     ("content_type", content_type.to_owned()), ("request_id", request_id.clone())];
        let url = self.url("files/upload", &query);
        let row = self.request_json(self.client.http.post(url)
            .header("Content-Type", "application/octet-stream").body(content.to_vec()), 202)?;
        let digest = sha256_hex(content);
        if row["session_id"] != self.session_id || query.iter().any(|(key, value)| row[*key].as_str() != Some(value))
            || !row["published"].is_boolean() || !row["replay"].is_boolean()
            || (row["published"] == true && row["replay"] != true) || row["sha256"] != digest
            || row["size_bytes"].as_u64() != Some(content.len() as u64)
            || !row["expires_at"].as_str().is_some_and(rfc3339) {
            return Err(invalid("draft receipt"));
        }
        let stat = self.publish_checked(&request_id, Some(dest_path))?;
        if stat.sha256 != digest || stat.size_bytes != content.len() as u64 || stat.filename != filename
            || stat.content_type.as_deref() != Some(content_type) {
            return Err(invalid("mismatched publication"));
        }
        Ok(stat)
    }

    /// Publish or retry a staged request without uploading its bytes again.
    pub fn publish(&self, request_id: &str) -> Result<SessionFileStat, HyperCliError> {
        self.publish_checked(&request_key(Some(request_id))?, None)
    }

    fn publish_checked(&self, request_id: &str, path: Option<&str>) -> Result<SessionFileStat, HyperCliError> {
        let row = self.post("files/publish", json!({"request_id": request_id}), 201)?;
        if row["session_id"] != self.session_id || row["request_id"] != request_id || row["published"] != true
            || !row["replay"].is_boolean() || path.is_some_and(|expected| row["path"] != expected)
            || !row["published_at"].as_str().is_some_and(rfc3339) {
            return Err(invalid("publication receipt"));
        }
        let file = row["file_id"].as_str().filter(|v| !v.is_empty()).ok_or_else(|| invalid("file_id"))?;
        let rev = row["revision_id"].as_str().filter(|v| !v.is_empty()).ok_or_else(|| invalid("revision_id"))?;
        let stat = self.stat(SessionFileSelector::FileId(file), Some(rev))?;
        if row["path"] != stat.path || stat.published_at.as_deref() != row["published_at"].as_str()
            || stat.member_url.as_deref() != row["member_url"].as_str() {
            return Err(invalid("mismatched publication"));
        }
        Ok(stat)
    }

    /// Fetch one immutable original's bytes over the authenticated member transport.
    pub fn get_original(
        &self,
        selector: SessionFileSelector<'_>,
        revision_id: Option<&str>,
    ) -> Result<Vec<u8>, HyperCliError> {
        self.get_bytes("files/original", &selector.params(revision_id)?)
    }

    /// Fetch one committed, ordered Markdown part (one-based).
    pub fn get_markdown_part(
        &self,
        selector: SessionFileSelector<'_>,
        part: u32,
        revision_id: Option<&str>,
    ) -> Result<Vec<u8>, HyperCliError> {
        if part == 0 {
            return Err(invalid("Markdown part"));
        }
        let mut params = selector.params(revision_id)?;
        params.push(("part", part.to_string()));
        self.get_bytes("files/markdown", &params)
    }

    pub fn request_tomd(&self, selector: SessionFileSelector<'_>, revision: Option<&str>) -> Result<SessionFileTask, HyperCliError> {
        self.request_tomd_with_id(selector, revision, None)
    }

    pub fn request_tomd_with_id(&self, selector: SessionFileSelector<'_>, revision: Option<&str>, request_id: Option<&str>) -> Result<SessionFileTask, HyperCliError> {
        self.task("tomd", selector, revision, request_id)
    }

    pub fn request_summarize(&self, selector: SessionFileSelector<'_>, revision: Option<&str>) -> Result<SessionFileTask, HyperCliError> {
        self.request_summarize_with_id(selector, revision, None)
    }

    pub fn request_summarize_with_id(&self, selector: SessionFileSelector<'_>, revision: Option<&str>, request_id: Option<&str>) -> Result<SessionFileTask, HyperCliError> {
        self.task("summary", selector, revision, request_id)
    }

    fn task(&self, kind: &str, selector: SessionFileSelector<'_>, revision: Option<&str>, request_id: Option<&str>) -> Result<SessionFileTask, HyperCliError> {
        let key = request_key(request_id)?;
        let mut body = json!({"request_id": key});
        for (name, value) in selector.params(revision)? {
            body[name] = Value::String(value);
        }
        let leaf = if kind == "summary" { "files/summarize" } else { "files/tomd" };
        let task: SessionFileTask = serde_json::from_value(self.post(leaf, body, 202)?)
            .map_err(|_| invalid("task receipt"))?;
        if task.session_id != self.session_id || task.request_id != key || task.kind != kind
            || task.revision_id.is_empty() || revision.is_some_and(|id| id != task.revision_id)
            || task.status == SessionFileProcessingState::Notrun {
            return Err(invalid("task receipt"));
        }
        Ok(task)
    }

    pub fn share(&self, selector: SessionFileSelector<'_>, revision: Option<&str>, ttl_seconds: Option<u64>) -> Result<SessionFileShare, HyperCliError> {
        self.share_part(selector, revision, ttl_seconds, None)
    }

    /// Omit the lifetime for the server default; parts are one-based.
    pub fn share_part(&self, selector: SessionFileSelector<'_>, revision: Option<&str>, ttl_seconds: Option<u64>, part: Option<u32>) -> Result<SessionFileShare, HyperCliError> {
        let mut body = json!({});
        for (name, value) in selector.params(revision)? {
            body[name] = Value::String(value);
        }
        if let Some(ttl) = ttl_seconds {
            if !(1..=604800).contains(&ttl) { return Err(invalid("share ttl_seconds")); }
            body["ttl_seconds"] = json!(ttl);
        }
        if let Some(number) = part {
            if number == 0 { return Err(invalid("share part_number")); }
            body["part_number"] = json!(number);
        }
        let row = self.post("files/share", body, 201)?;
        if row.get("part_number").is_none() { return Err(invalid("share part_number")); }
        let share: SessionFileShare = serde_json::from_value(row).map_err(|_| invalid("share receipt"))?;
        share.validate()?;
        if share.part_number != part || revision.is_some_and(|id| id != share.revision_id) {
            return Err(invalid("share receipt"));
        }
        Ok(share)
    }

    pub fn delete(&self, file_id: &str) -> Result<SessionFileTombstone, HyperCliError> {
        let id = canonical_uuid(file_id).ok_or_else(|| invalid("file_id"))?;
        let url = self.url(&format!("files/{id}"), &[]);
        self.parse_tombstone(self.request_json(self.client.http.delete(url), 200)?, &id)
    }

    pub fn tombstone(&self, file_id: &str) -> Result<SessionFileTombstone, HyperCliError> {
        let id = canonical_uuid(file_id).ok_or_else(|| invalid("file_id"))?;
        self.parse_tombstone(self.get_json(&format!("files/metadata/{id}"), &[])?, &id)
    }

    fn parse_tombstone(&self, value: Value, id: &str) -> Result<SessionFileTombstone, HyperCliError> {
        let row: SessionFileTombstone = serde_json::from_value(value).map_err(|_| invalid("tombstone"))?;
        if row.session_id != self.session_id || row.file_id != id
            || ![&row.created_at, &row.modified_at, &row.deleted_at].iter().all(|v| rfc3339(v)
                && chrono::DateTime::parse_from_rfc3339(v).is_ok()) {
            return Err(invalid("tombstone"));
        }
        checked_relative_path(&row.path)?;
        Ok(row)
    }

    pub fn withdraw_share(&self, share_id: &str) -> Result<SessionFileWithdrawal, HyperCliError> {
        let id = canonical_uuid(share_id).ok_or_else(|| invalid("share_id"))?;
        let url = self.url(&format!("files/shares/{id}"), &[]);
        let receipt: SessionFileWithdrawal = serde_json::from_value(self.request_json(self.client.http.delete(url), 200)?)
            .map_err(|_| invalid("withdrawal receipt"))?;
        if !receipt.withdrawn || receipt.share_id != id || !rfc3339(&receipt.withdrawn_at) {
            return Err(invalid("withdrawal receipt"));
        }
        Ok(receipt)
    }

    /// One explicit run pulling the session's published originals into
    /// `dest_dir`. Resolve all pages before writing and confirm the same
    /// authorized listing after transfers before pruning. Writes are
    /// temp-plus-atomic-rename, never through symlinks, and every fetched
    /// body is verified against the stat digest. Pruning touches only
    /// unchanged, previously synced paths absent from the complete listing
    /// and is blocked by an invalid or missing manifest, partial pagination,
    /// a changed listing, or any transfer failure. Five-bucket report; a
    /// repeat run is a no-op.
    pub fn sync_to_dir(
        &self,
        dest_dir: impl AsRef<Path>,
        options: &SessionFileSyncOptions,
    ) -> Result<SessionFileSyncReport, HyperCliError> {
        let raw = dest_dir.as_ref();
        std::fs::create_dir_all(raw)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        // The destination itself may not be a symlink (the ts-sdk lstat check);
        // canonicalize afterwards only stabilizes the manifest key.
        let meta = std::fs::symlink_metadata(raw)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(HyperCliError::InvalidResponse(
                "session file sync destination is not a directory".into(),
            ));
        }
        let root = std::fs::canonicalize(raw)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        if std::fs::symlink_metadata(&root)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?
            .file_type()
            .is_symlink()
            || !root.is_dir()
        {
            return Err(HyperCliError::InvalidResponse(
                "session file sync destination is not a directory".into(),
            ));
        }
        let (manifest_path, lock_path) = self.state_paths(&root)?;
        let lock = Self::acquire_lock(&lock_path, options.lock_wait.unwrap_or(LOCK_WAIT))?;
        let result = self.sync_locked(&root, options, &manifest_path);
        let _ = std::fs::remove_file(&lock);
        result
    }

    /// Local tracking paths for one destination: the manifest file and its
    /// sibling lock, outside the synced tree and keyed by (endpoint,
    /// principal, session, root). Exposed for diagnostics and CLI reporting.
    pub fn sync_state_paths(
        &self,
        dest_dir: impl AsRef<Path>,
    ) -> Result<(PathBuf, PathBuf), HyperCliError> {
        let root = std::fs::canonicalize(dest_dir.as_ref())
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        self.state_paths(&root)
    }

    // ---------- internals ----------

    fn session_id(&self) -> &str {
        &self.session_id
    }

    fn url(&self, leaf: &str, params: &[(&str, String)]) -> String {
        let base = format!("sessions/{}/{}", self.session_id, leaf);
        self.client.endpoint(&base) + &query_suffix(params)
    }

    fn get_json(&self, leaf: &str, params: &[(&str, String)]) -> Result<Value, HyperCliError> {
        let url = self.url(leaf, params);
        self.request_json(self.client.http.get(url), 200)
    }

    fn get_bytes(&self, leaf: &str, params: &[(&str, String)]) -> Result<Vec<u8>, HyperCliError> {
        let url = self.url(leaf, params);
        let response = self
            .client
            .http
            .get(&url)
            .bearer_auth(self.client.api_key.expose_secret())
            .send()
            .map_err(|_| HyperCliError::Transport("Session file download failed".into()))?;
        let status = response.status();
        if status.as_u16() != 200 || response.headers().contains_key("content-range") {
            return Err(HyperCliError::Status(status));
        }
        let body = response
            .bytes()
            .map_err(|_| HyperCliError::Transport("Session file download failed".into()))?;
        Ok(body.to_vec())
    }

    fn post(&self, leaf: &str, body: Value, status: u16) -> Result<Value, HyperCliError> {
        self.request_json(self.client.http.post(self.url(leaf, &[])).json(&body), status)
    }

    // Keep signed share links, paths and upload bytes out of traces.
    fn request_json(&self, request: reqwest::blocking::RequestBuilder, expected: u16) -> Result<Value, HyperCliError> {
        let response = request.bearer_auth(self.client.api_key.expose_secret()).send()
            .map_err(|_| HyperCliError::Transport("Session file request failed".into()))?;
        if response.status().as_u16() != expected || response.headers().contains_key("content-range") {
            return Err(HyperCliError::Status(response.status()));
        }
        response.json().map_err(|_| invalid("receipt"))
    }

    fn parse_stat(row: Value) -> Result<SessionFileStat, HyperCliError> {
        let stat: SessionFileStat = serde_json::from_value(row)
            .map_err(|_| invalid("stat"))?;
        stat.validate()?;
        Ok(stat)
    }

    fn state_paths(&self, root: &Path) -> Result<(PathBuf, PathBuf), HyperCliError> {
        let dir = hyper_home().join("session-file-sync");
        std::fs::create_dir_all(&dir)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        let mut hasher = Sha256::new();
        hasher.update(self.client.api_base.as_str().as_bytes());
        hasher.update(b"\n");
        hasher.update(self.client.api_key.expose_secret().as_bytes());
        hasher.update(b"\n");
        hasher.update(self.session_id().as_bytes());
        hasher.update(b"\n");
        hasher.update(root.to_string_lossy().as_bytes());
        let key: String = hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect();
        Ok((dir.join(format!("{key}.json")), dir.join(format!("{key}.lock"))))
    }

    fn acquire_lock(lock_path: &Path, wait: Duration) -> Result<PathBuf, HyperCliError> {
        let deadline = Instant::now() + wait;
        loop {
            let created = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(lock_path);
            match created {
                Ok(_) => return Ok(lock_path.to_path_buf()),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(HyperCliError::Transport(error.to_string())),
            }
            if Instant::now() >= deadline {
                return Err(HyperCliError::InvalidResponse(
                    "another session file sync holds the lock for this destination".into(),
                ));
            }
            std::thread::sleep(LOCK_POLL);
        }
    }

    fn read_manifest(&self, manifest_path: &Path) -> Option<SyncManifest> {
        let content = std::fs::read_to_string(manifest_path).ok()?;
        let manifest: SyncManifest = serde_json::from_str(&content).ok()?;
        if manifest.version != MANIFEST_VERSION || manifest.session_id != self.session_id {
            return None;
        }
        if manifest.generation.is_empty() || manifest.entries.iter().any(|(path, entry)| {
            checked_relative_path(path).is_err() || entry.revision_id.is_empty() || entry.sha256.len() != 64
                || !entry.sha256.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        }) {
            return None;
        }
        Some(manifest)
    }

    fn symlink_on_path(root: &Path, target: &Path) -> bool {
        let Some(relative) = target.strip_prefix(root).ok() else {
            return false;
        };
        let mut current = root.to_path_buf();
        for segment in relative.components() {
            current = current.join(segment);
            if std::fs::symlink_metadata(&current)
                .map(|meta| meta.file_type().is_symlink())
                .unwrap_or(false)
            {
                return true;
            }
        }
        false
    }

    fn read_local_file(target: &Path) -> Option<Vec<u8>> {
        let meta = std::fs::symlink_metadata(target).ok()?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return None;
        }
        std::fs::read(target).ok()
    }

    fn atomic_write(root: &Path, target: &Path, body: &[u8]) -> Result<(), HyperCliError> {
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        }
        if Self::symlink_on_path(root, target) {
            return Err(HyperCliError::InvalidResponse(format!(
                "refusing to write through a symlink: {}",
                target.display()
            )));
        }
        let temp = target.with_file_name(format!(
            ".{}.{}.hyper-sync-tmp",
            target.file_name().and_then(|name| name.to_str()).unwrap_or("file"),
            Uuid::new_v4()
        ));
        let write = std::fs::write(&temp, body)
            .and_then(|_| std::fs::rename(&temp, target));
        if write.is_err() {
            let _ = std::fs::remove_file(&temp);
            return Err(HyperCliError::Transport("atomic session file write failed".into()));
        }
        Ok(())
    }

    fn snapshot(&self, options: &SessionFileSyncOptions) -> Result<(String, Vec<SessionFileStat>), HyperCliError> {
        let mut listing: Vec<SessionFileStat> = Vec::new();
        let mut generation = String::new();
        let mut cursor: Option<String> = None;
        let mut seen = std::collections::BTreeSet::new();
        loop {
            let page = self.list(&SessionFileListOptions {
                prefix: options.prefix.clone(),
                cursor: cursor.clone(),
                ..SessionFileListOptions::default()
            })?;
            if generation.is_empty() {
                generation = page.generation.clone();
            }
            if page.generation != generation {
                return Err(invalid("session file listing changed during sync; nothing was pruned"));
            }
            if cursor.is_some() && page.items.is_empty() {
                return Err(invalid("empty listing continuation"));
            }
            listing.extend(page.items);
            cursor = page.next_cursor;
            let Some(token) = &cursor else { break; };
            if !seen.insert(token.clone()) { return Err(invalid("repeated listing cursor")); }
        }
        Ok((generation, listing))
    }

    fn sync_locked(
        &self,
        root: &Path,
        options: &SessionFileSyncOptions,
        manifest_path: &Path,
    ) -> Result<SessionFileSyncReport, HyperCliError> {
        let mut report = SessionFileSyncReport::default();
        let manifest = self.read_manifest(manifest_path);
        if manifest.is_none() {
            report.prune_blocked_reason = Some("missing or invalid local sync manifest".into());
        }
        let (generation, listing) = self.snapshot(options)?;
        if let Some(previous) = &manifest {
            if previous.generation != generation {
                let number = |g: &str| g.parse::<u64>().ok().filter(|n| n.to_string() == g)
                    .ok_or_else(|| invalid("incomparable listing generation"));
                if number(&generation)? < number(&previous.generation)? {
                    return Err(invalid("regressed listing generation"));
                }
            }
        }
        let listed_paths: std::collections::BTreeSet<String> =
            listing.iter().map(|stat| stat.path.clone()).collect();

        if listed_paths.len() != listing.len() { return Err(invalid("duplicate listing path")); }
        let mut transfer_failure = false;
        for stat in &listing {
            let target = match checked_relative_path(&stat.path)
                .map(|segments| segments.iter().fold(root.to_path_buf(), |acc, segment| acc.join(segment)))
            {
                Ok(target) if target.starts_with(root) => target,
                _ => {
                    report.failed.push(SessionFileSyncFailure {
                        path: stat.path.clone(),
                        reason: "unsafe path from listing".into(),
                    });
                    transfer_failure = true;
                    continue;
                }
            };
            if Self::symlink_on_path(root, &target) {
                report.failed.push(SessionFileSyncFailure {
                    path: stat.path.clone(),
                    reason: "refusing to write through a symlink".into(),
                });
                transfer_failure = true;
                continue;
            }
            match Self::read_local_file(&target) {
                Some(existing) if existing.len() as u64 == stat.size_bytes && sha256_hex(&existing) == stat.sha256 => {
                    report.unchanged.push(stat.path.clone());
                    continue;
                }
                Some(_) if !options.overwrite => {
                    report.conflicting.push(stat.path.clone());
                    continue;
                }
                _ => {}
            }
            let fetch = self
                .get_original(SessionFileSelector::FileId(&stat.file_id), Some(&stat.revision_id))
                .and_then(|body| {
                    if body.len() as u64 == stat.size_bytes && sha256_hex(&body) == stat.sha256 {
                        Ok(body)
                    } else {
                        Err(invalid("downloaded body failed digest verification"))
                    }
                });
            match fetch {
                Ok(body) => match Self::atomic_write(root, &target, &body) {
                    Ok(()) => report.written.push(stat.path.clone()),
                    Err(error) => {
                        report.failed.push(SessionFileSyncFailure {
                            path: stat.path.clone(),
                            reason: error.to_string(),
                        });
                        transfer_failure = true;
                    }
                },
                Err(error) => {
                    report.failed.push(SessionFileSyncFailure {
                        path: stat.path.clone(),
                        reason: error.to_string(),
                    });
                    transfer_failure = true;
                }
            }
        }
        if transfer_failure && report.prune_blocked_reason.is_none() {
            report.prune_blocked_reason = Some("a transfer failed during this run".into());
        }

        // Track synced paths, revisions and digests: exact syncs overwrite
        // their entry; conflicts and failures keep the last-synced entry.
        let mut entries: std::collections::BTreeMap<String, SyncManifestEntry> = Default::default();
        for stat in &listing {
            if report.written.contains(&stat.path) || report.unchanged.contains(&stat.path) {
                entries.insert(
                    stat.path.clone(),
                    SyncManifestEntry { revision_id: stat.revision_id.clone(), sha256: stat.sha256.clone() },
                );
            }
        }
        if let Some(manifest) = &manifest {
            for (path, entry) in &manifest.entries {
                entries.entry(path.clone()).or_insert(SyncManifestEntry {
                    revision_id: entry.revision_id.clone(),
                    sha256: entry.sha256.clone(),
                });
            }
        }

        if options.remove {
            if let Some(manifest) = &manifest {
                if report.prune_blocked_reason.is_none() {
                    let absent: Vec<_> = manifest.entries.keys().filter(|path| {
                        within_prefix(path, options.prefix.as_deref()) && !listed_paths.contains(*path)
                    }).collect();
                    if !absent.is_empty() {
                        let (confirmed, current) = self.snapshot(options)?;
                        if confirmed != generation || current != listing {
                            return Err(invalid("listing changed before prune"));
                        }
                    }
                    for path in absent {
                        let Ok(segments) = checked_relative_path(path) else {
                            continue;
                        };
                        let target = segments.iter().fold(root.to_path_buf(), |acc, segment| acc.join(segment));
                        if Self::symlink_on_path(root, &target) {
                            report.failed.push(SessionFileSyncFailure {
                                path: path.clone(),
                                reason: "refusing to prune a symlink".into(),
                            });
                            continue;
                        }
                        match Self::read_local_file(&target) {
                            None => {
                                entries.remove(path);
                            }
                            Some(existing) if sha256_hex(&existing) != manifest.entries[path].sha256 => {
                                report.conflicting.push(path.clone());
                            }
                            Some(_) => match std::fs::remove_file(&target) {
                                Ok(()) => {
                                    report.removed.push(path.clone());
                                    entries.remove(path);
                                }
                                Err(error) => report.failed.push(SessionFileSyncFailure {
                                    path: path.clone(),
                                    reason: error.to_string(),
                                }),
                            },
                        }
                    }
                }
            }
        }

        let next = SyncManifest {
            version: MANIFEST_VERSION,
            session_id: self.session_id.to_owned(),
            generation,
            entries,
        };
        let content = serde_json::to_string_pretty(&next)
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        std::fs::write(manifest_path, content)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        Ok(report)
    }
}

fn query_suffix(params: &[(&str, String)]) -> String {
    if params.is_empty() {
        return String::new();
    }
    let query: Vec<String> = params
        .iter()
        .map(|(key, value)| {
            format!(
                "{}={}",
                urlenc(key),
                urlenc(value)
            )
        })
        .collect();
    format!("?{}", query.join("&"))
}

/// Minimal percent-encoding for query strings (unreserved characters kept).
fn urlenc(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char)
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}
