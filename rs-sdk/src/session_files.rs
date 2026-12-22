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

/// Metadata for one immutable revision of a session file (backend `stat`).
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct SessionFileStat {
    pub session_id: String,
    pub file_id: String,
    pub revision_id: String,
    pub path: String,
    pub filename: String,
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
            (Some(cursor), true) if !cursor.is_empty() => {}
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
    #[serde(default)]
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
        if !self.url.starts_with("https://") {
            return Err(invalid("share url"));
        }
        Ok(())
    }
}

/// Resolve a file by current path or by immutable file id, never both.
#[derive(Clone, Copy, Debug)]
pub enum SessionFileSelector<'a> {
    Path(&'a str),
    FileId(&'a str),
}

impl SessionFileSelector<'_> {
    fn params(&self, revision_id: Option<&str>) -> Vec<(&'static str, String)> {
        let mut params = match self {
            Self::Path(path) => vec![("path", (*path).to_owned())],
            Self::FileId(file_id) => vec![("file_id", (*file_id).to_owned())],
        };
        if let Some(revision) = revision_id {
            params.push(("revision_id", revision.to_owned()));
        }
        params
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
        || value.contains('\\')
        || value.contains('\0')
        || value.starts_with('/')
        || value.split('/').any(|segment| segment == "." || segment == "..")
    {
        return Err(HyperCliError::InvalidResponse(format!(
            "unsafe session file path: {value}"
        )));
    }
    let segments: Vec<String> = value.split('/').filter(|segment| !segment.is_empty()).map(str::to_owned).collect();
    if segments.is_empty() {
        return Err(HyperCliError::InvalidResponse(format!("unsafe session file path: {value}")));
    }
    Ok(segments)
}

fn within_prefix(rel_path: &str, prefix: Option<&str>) -> bool {
    let Some(prefix) = prefix else { return true; };
    let boundary = if prefix.ends_with('/') { prefix.to_owned() } else { format!("{prefix}/") };
    rel_path == prefix.trim_end_matches('/') || rel_path.starts_with(&boundary)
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
        let row = self.get_json("files/stat", &selector.params(revision_id))?;
        Self::parse_stat(row)
    }

    /// One authorized listing page. Filters and ordering apply across the
    /// whole listing before pagination.
    pub fn list(&self, options: &SessionFileListOptions) -> Result<SessionFilePage, HyperCliError> {
        let mut params: Vec<(&str, String)> = Vec::new();
        if let Some(prefix) = &options.prefix {
            if prefix.is_empty() {
                return Err(invalid("prefix"));
            }
            params.push(("prefix", prefix.clone()));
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
            params.push(("desc", "true".to_owned()));
        }
        if let Some(limit) = options.limit {
            params.push(("limit", limit.to_string()));
        }
        if let Some(cursor) = &options.cursor {
            params.push(("cursor", cursor.clone()));
        }
        let row = self.get_json("files", &params)?;
        let page: SessionFilePage = serde_json::from_value(row)
            .map_err(|_| invalid("page"))?;
        page.validate()?;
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
        if dest_path.is_empty() {
            return Err(invalid("destination path"));
        }
        let request_id = request_id
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let filename = filename
            .map(str::to_owned)
            .unwrap_or_else(|| dest_path.rsplit('/').next().unwrap_or("file").to_owned());
        let part = reqwest::blocking::multipart::Part::bytes(content.to_vec())
            .file_name(filename.clone());
        let part = match content_type {
            Some(content_type) => match part.mime_str(content_type) {
                Ok(part) => part,
                Err(error) => return Err(HyperCliError::InvalidResponse(error.to_string())),
            },
            None => part,
        };
        let form = reqwest::blocking::multipart::Form::new()
            .text("path", dest_path.to_owned())
            .text("request_id", request_id.clone())
            .part("file", part);
        let url = self.url("files", &[]);
        let row: Value = self.client.send_json(
            "session_files.upload",
            "POST",
            &url,
            Some(json!({"path": dest_path, "request_id": request_id, "size": content.len()})),
            self.client
                .http
                .post(&url)
                .bearer_auth(self.client.api_key.expose_secret())
                .multipart(form),
        )?;
        Self::parse_stat(row)
    }

    /// Fetch one immutable original's bytes over the authenticated member transport.
    pub fn get_original(
        &self,
        selector: SessionFileSelector<'_>,
        revision_id: Option<&str>,
    ) -> Result<Vec<u8>, HyperCliError> {
        self.get_bytes("files/original", &selector.params(revision_id))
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
        let mut params = selector.params(revision_id);
        params.push(("part", part.to_string()));
        self.get_bytes("files/markdown", &params)
    }

    /// The only operation that queues Markdown conversion. The response stat
    /// reflects the queued (or already committed) `tomd_status`.
    pub fn request_tomd(
        &self,
        selector: SessionFileSelector<'_>,
        revision_id: Option<&str>,
    ) -> Result<SessionFileStat, HyperCliError> {
        self.post_stat("files/tomd", &selector.params(revision_id))
    }

    /// The only operation that queues summarization (one fire-and-forget full
    /// operation); status is read through [`Self::stat`].
    pub fn request_summarize(
        &self,
        selector: SessionFileSelector<'_>,
        revision_id: Option<&str>,
    ) -> Result<SessionFileStat, HyperCliError> {
        self.post_stat("files/summarize", &selector.params(revision_id))
    }

    /// Mint one expiring public link for an immutable original or part. Only a
    /// user principal may mint; the link is printed only by the explicit
    /// share command and never appears in ordinary metadata.
    pub fn share(
        &self,
        selector: SessionFileSelector<'_>,
        revision_id: Option<&str>,
        ttl_seconds: Option<u64>,
    ) -> Result<SessionFileShare, HyperCliError> {
        let mut body: Vec<(&str, Value)> = selector
            .params(revision_id)
            .into_iter()
            .map(|(key, value)| (key, Value::String(value)))
            .collect();
        if let Some(ttl) = ttl_seconds {
            if ttl == 0 {
                return Err(invalid("share ttl_seconds"));
            }
            body.push(("ttl_seconds", json!(ttl)));
        }
        let row: Value = self.client.send_json(
            "session_files.share",
            "POST",
            &self.url("files/share", &[]),
            Some(serde_json::to_value(&body).unwrap_or_default()),
            self.client
                .http
                .post(self.url("files/share", &[]))
                .bearer_auth(self.client.api_key.expose_secret())
                .json(&body),
        )?;
        let share: SessionFileShare = serde_json::from_value(row)
            .map_err(|_| invalid("share receipt"))?;
        share.validate()?;
        Ok(share)
    }

    /// One explicit run pulling the session's published originals into
    /// `dest_dir`. The listing resolves once, generation-locked, before any
    /// write; every page must echo the first page's generation. Writes are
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
        let operation = format!("session_files.{leaf}");
        self.client.send_json(
            &operation,
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
        )
    }

    fn get_bytes(&self, leaf: &str, params: &[(&str, String)]) -> Result<Vec<u8>, HyperCliError> {
        let url = self.url(leaf, params);
        let response = self
            .client
            .http
            .get(&url)
            .bearer_auth(self.client.api_key.expose_secret())
            .send()
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        let status = response.status();
        if !status.is_success() {
            return Err(HyperCliError::Status(status));
        }
        let body = response
            .bytes()
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        Ok(body.to_vec())
    }

    fn post_stat(&self, leaf: &str, params: &[(&str, String)]) -> Result<SessionFileStat, HyperCliError> {
        let body: Vec<(&str, Value)> = params
            .iter()
            .map(|(key, value)| (*key, Value::String(value.clone())))
            .collect();
        let row: Value = self.client.send_json(
            &format!("session_files.{leaf}"),
            "POST",
            &self.url(leaf, &[]),
            Some(serde_json::to_value(&body).unwrap_or_default()),
            self.client
                .http
                .post(self.url(leaf, &[]))
                .bearer_auth(self.client.api_key.expose_secret())
                .json(&body),
        )?;
        Self::parse_stat(row)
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
        if manifest.generation.is_empty() {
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

        // Resolve the complete listing once, generation-locked, before any write.
        let mut listing: Vec<SessionFileStat> = Vec::new();
        let mut generation = String::new();
        let mut cursor: Option<String> = None;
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
                return Err(HyperCliError::InvalidResponse(format!(
                    "session file listing changed during sync (generation {generation} -> {}); nothing was written or pruned",
                    page.generation
                )));
            }
            for item in page.items {
                if item.session_id != self.session_id {
                    return Err(invalid("listing: foreign session"));
                }
                listing.push(item);
            }
            cursor = page.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        let listed_paths: std::collections::BTreeSet<String> =
            listing.iter().map(|stat| stat.path.clone()).collect();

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
                Some(existing) if sha256_hex(&existing) == stat.sha256 => {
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
                    if sha256_hex(&body) == stat.sha256 {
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
                    for path in manifest.entries.keys() {
                        if !within_prefix(path, options.prefix.as_deref()) || listed_paths.contains(path) {
                            continue;
                        }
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
