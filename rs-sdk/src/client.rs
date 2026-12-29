use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use reqwest::blocking::{Client as HttpClient, RequestBuilder};
use reqwest::Client as AsyncHttpClient;
use reqwest::StatusCode;
use secrecy::ExposeSecret;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use thiserror::Error;
use tokio::net::TcpStream;
use tokio::runtime;
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};
use url::Url;

use crate::runtime_auth::{auth_status_command, RuntimeShellTokenResponse};
use crate::types::BUZZ_DEPLOYMENT_TAG;
use crate::{
    parse_agent_log_frame, AgentAccessIdentity, AgentCapacity, AgentDirectoryListing,
    AgentFileEntry, AgentInferenceTargetInput, AgentInferenceTargetList,
    AgentInferenceTargetMutation, AgentLaunchValueMutation, AgentLogFrame,
    AgentSize, AgentsMe, ApiKey, AtlasCreateResult, AuthMe, ClientConfig,
    CompleteDeploymentLaunchConfig, CreateApiKeyRequest, CreateDeploymentRequest,
    DeleteDeploymentResponse, Deployment, DeploymentAccessToken, DeploymentAvatarAudioResponse,
    DeploymentEnvironment,
    DeploymentEvent, DeploymentFileWriteResponse, DeploymentLaunchConfig, DeploymentListFilters,
    DeploymentLogsRead, DeploymentLogsReadOptions, DeploymentLogsToken,
    DeploymentProfileImageResponse, DeploymentRoutes, DeploymentSecret, DeploymentSecretNames,
    DesktopUrl, ExecDeploymentRequest, ExecDeploymentResponse, HyperAgentAgentUsage,
    HyperAgentBillingInfo, HyperAgentBillingProfileFields, HyperAgentBillingProfileResponse,
    HyperAgentCurrentPlan, HyperAgentEntitlement, HyperAgentEntitlementsSummary,
    HyperAgentGrantRedemption, HyperAgentKeyUsage, HyperAgentPayment, HyperAgentPaymentsResponse,
    HyperAgentPlan, HyperAgentStripeBillingPortalResponse, HyperAgentStripeCheckoutResponse,
    HyperAgentSubscriptionList, HyperAgentSubscriptionMutationResult,
    HyperAgentSubscriptionSummary, HyperAgentTypeCatalog, HyperAgentUsageHistory,
    HyperAgentUsageSummary, HyperAgentX402CheckoutResponse, JobLifecycleEvent,
    LifecycleActionRequest, ManagedRuntime, NativeRuntime, RouteConfig, RuntimeAuthError,
    RuntimeAuthStatus, RuntimeLoginSession, RuntimeShellToken, SetDeploymentRoutesRequest,
    SlackInstallStatus, SlackOAuthStartResult, StartDeploymentRequest, UpdateDeploymentRequest,
};

type DeploymentEventSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[path = "deployment_actions.rs"]
mod deployment_actions;

/// Consumer-side settling window before the first request to a newly issued
/// hostname.  The API commits the Cloudflare record and returns immediately;
/// callers avoid a transient NXDOMAIN by waiting locally instead of holding a
/// backend transaction open.
///
/// This is a fixed guess, not a readiness signal. Callers that are about to use
/// the agent's file API should follow it with
/// [`HyperCliClient::wait_deployment_file_api_ready`], which observes the API
/// actually serving instead of assuming a duration.
pub const DEFAULT_HOSTNAME_SETTLE_DELAY: Duration = Duration::from_secs(15);
const DEFAULT_DEPLOYMENT_STATE_POLL_INTERVAL: Duration = Duration::from_secs(5);

/// REST observations from [`HyperCliClient::wait_deployment_state_confirmed`].
#[derive(Debug)]
pub enum DeploymentWaitOutcome {
    Matched(Box<Deployment>),
    Failed(String),
    Deadline { last_state: Option<String> },
}

/// Default per-request HTTP timeout, shared with the Python and TypeScript
/// SDKs. Overridable per client through [`ClientConfig::timeout`] or
/// [`HyperCliClient::new_with_timeout`].
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Total GET/HEAD attempts on transient transport failures. HTTP status
/// failures are never retried.
const TRANSPORT_RETRY_ATTEMPTS: u32 = 3;
/// Base for the linear backoff between transport retries (attempt 1 waits
/// 1x, attempt 2 waits 2x), matching the Python SDK.
const TRANSPORT_RETRY_BACKOFF: Duration = Duration::from_secs(1);

/// A lost response does not imply the server rejected a mutation.
fn is_retryable_read(method: &reqwest::Method) -> bool {
    matches!(*method, reqwest::Method::GET | reqwest::Method::HEAD)
}

/// Retry pre-response transport failures (connect/proxy/timeout), mirroring
/// the Python SDK's retryable `httpx` exception set. Anything else (decode
/// errors, TLS policy rejections, invalid headers) is returned immediately.
fn transport_error_is_retryable(error: &reqwest::Error) -> bool {
    error.is_connect() || error.is_timeout()
}

/// Tuning for [`HyperCliClient::wait_deployment_file_api_ready`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FileApiReadyOptions {
    /// Give up after this long.
    pub timeout: Duration,
    /// Successful listings required in a row before declaring the API ready.
    /// Values below 1 are treated as 1.
    pub consecutive: u32,
    /// Delay between attempts.
    pub poll_interval: Duration,
}

impl Default for FileApiReadyOptions {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(90),
            consecutive: 2,
            poll_interval: Duration::from_secs(1),
        }
    }
}

/// Tuning for [`HyperCliClient::subscribe_deployment_logs`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeploymentLogsSubscribeOptions {
    /// Historical lines to replay before live frames. `0` replays the whole
    /// buffer.
    pub tail_lines: usize,
    /// Container whose logs are tailed.
    pub container: String,
    /// Keep reading live frames after the replayed history; when `false`
    /// the subscription returns once the history marker arrives.
    pub follow: bool,
}

impl Default for DeploymentLogsSubscribeOptions {
    fn default() -> Self {
        Self {
            tail_lines: 100,
            container: "reef".to_owned(),
            follow: true,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeploymentEventTokenResponse {
    token: String,
    ws_url: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OperationToken {
    agent_id: String,
    token: String,
    expires_at: String,
    ws_url: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileToken {
    url: String,
    token: String,
    expires_at: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum FileAccess {
    Reef(FileToken),
    Runner(RunnerFileToken),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RunnerFileToken {
    transport: String,
    #[serde(deserialize_with = "present_executor")]
    executor: Option<String>,
    max_bytes: usize,
    chunk_bytes: usize,
}

fn present_executor<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(de)
}

struct FileChunkReader {
    receive: std::sync::mpsc::Receiver<Vec<u8>>,
    current: std::io::Cursor<Vec<u8>>,
}

impl std::io::Read for FileChunkReader {
    fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
        loop {
            let count = std::io::Read::read(&mut self.current, output)?;
            if count > 0 || output.is_empty() {
                return Ok(count);
            }
            match self.receive.recv() {
                Ok(chunk) => self.current = std::io::Cursor::new(chunk),
                Err(_) => return Ok(0),
            }
        }
    }
}

impl FileAccess {
    fn reef(self) -> Result<FileToken, HyperCliError> {
        match self {
            Self::Reef(token) => Ok(token),
            Self::Runner(_) => Err(HyperCliError::Status(StatusCode::NOT_IMPLEMENTED)),
        }
    }
}

pub struct HyperCliClient {
    pub(crate) api_base: Url,
    product_base: Url,
    pub(crate) api_key: secrecy::SecretString,
    pub(crate) http: HttpClient,
    pub(crate) request_timeout: Duration,
    pub(crate) async_http: AsyncHttpClient,
    pub(crate) room_commands: std::sync::Arc<crate::room_commands::RoomCommands>,
    pub(crate) model_selections: std::sync::Mutex<BTreeSet<(String, String)>>,
    trace_file: Option<PathBuf>,
}

#[derive(Debug, Error)]
pub enum HyperCliError {
    /// The render wait budget expired. No cancellation was requested.
    #[error("Render did not complete within the wait budget (final state: {last_state})")]
    RenderWaitTimeout { last_state: String },
    #[error("HyperCLI request could not be sent: {0}")]
    Transport(String),
    #[error("HyperCLI returned HTTP {0}")]
    Status(StatusCode),
    #[error("Room command returned {status}")]
    RoomStatus { status: StatusCode, detail: Value },
    /// The server may have committed the credit before the error.
    #[error("HTTP {0}: top-up outcome unknown; check balance and transactions before retrying")]
    TopUpOutcomeUnknown(StatusCode),
    /// A fixed runner-file error code. Arbitrary upstream detail is never echoed.
    #[error("HyperCLI file operation returned HTTP {status}: {code}")]
    FileStatus {
        status: StatusCode,
        code: &'static str,
    },
    #[error("HyperCLI returned an invalid response: {0}")]
    InvalidResponse(String),
}

impl HyperCliError {
    pub fn status(&self) -> Option<StatusCode> {
        match self {
            Self::Status(status) | Self::TopUpOutcomeUnknown(status) => Some(*status),
            Self::FileStatus { status, .. } | Self::RoomStatus { status, .. } => Some(*status),
            _ => None,
        }
    }
}

/// Mint the ACP bridge URL for Buzz-tagged launches at the client edge,
/// derived from the client's configured agents base (ts
/// `defaultHyperAcpWsUrl(this.apiBase)` parity): a dev-configured client must
/// never ship a prod-pointing `HYPER_ACP_WS_URL`. Builder-level requests stay
/// free of the mint, so the value always reflects the actual dial target.
fn mint_buzz_bridge_env(
    request: &CreateDeploymentRequest,
    body: &mut Value,
    api_base: &Url,
) -> Result<(), HyperCliError> {
    if !request.tags.iter().any(|tag| tag == BUZZ_DEPLOYMENT_TAG) {
        return Ok(());
    }
    let ws_url = crate::config::default_hyper_acp_ws_url(api_base.as_str())
        .map_err(|_| HyperCliError::InvalidResponse("invalid agents API base".to_owned()))?;
    let object = body.as_object_mut().ok_or_else(|| {
        HyperCliError::InvalidResponse("deployment request must serialize as an object".to_owned())
    })?;
    let env = object
        .entry("env".to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    let env = env.as_object_mut().ok_or_else(|| {
        HyperCliError::InvalidResponse("deployment env must serialize as an object".to_owned())
    })?;
    env.insert("HYPER_ACP_WS_URL".to_owned(), Value::String(ws_url));
    Ok(())
}

fn canonical_reset_runtime(runtime: ManagedRuntime) -> ManagedRuntime {
    match runtime {
        ManagedRuntime::Openclaw => ManagedRuntime::OpenclawAcp,
        ManagedRuntime::HermesAgent => ManagedRuntime::HermesAcp,
        other => other,
    }
}

fn confirmed_deployment(
    value: Value,
    requested: Option<crate::SessionImportPolicy>,
) -> Result<Deployment, HyperCliError> {
    let missing_policy = value.get("session_import").is_none();
    let row: Deployment = decode_response(value).map_err(HyperCliError::InvalidResponse)?;
    if requested.is_some_and(|mode| missing_policy || row.session_import != mode) {
        return Err(HyperCliError::InvalidResponse(
            "unconfirmed session_import policy".into(),
        ));
    }
    Ok(row)
}

fn deployment_request_body<T: Serialize>(request: &T) -> Result<Value, HyperCliError> {
    let mut body = serde_json::to_value(request)
        .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
    let object = body.as_object_mut().ok_or_else(|| {
        HyperCliError::InvalidResponse("deployment request must serialize as an object".to_owned())
    })?;
    let launch = if object.contains_key("launch_config") {
        object
            .get_mut("launch_config")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| {
                HyperCliError::InvalidResponse("launch_config must be an object".into())
            })?
    } else {
        object
    };
    let has_sync_include = launch.contains_key("sync_include");
    let has_sync_exclude = launch.contains_key("sync_exclude");
    if has_sync_include && has_sync_exclude {
        return Err(HyperCliError::InvalidResponse(
            "launch config cannot carry both sync_include and sync_exclude".into(),
        ));
    }
    if !has_sync_include && !has_sync_exclude {
        launch.insert("sync_exclude".to_owned(), Value::Array(Vec::new()));
    }
    if launch
        .get("sync_include")
        .and_then(Value::as_array)
        .is_some_and(Vec::is_empty)
    {
        return Err(HyperCliError::InvalidResponse(
            "sync_include must contain at least one path; omit it to sync all".into(),
        ));
    }
    if launch
        .get("sync_exclude")
        .and_then(Value::as_array)
        .is_some_and(|values| values.iter().any(|value| value == "*" || value == "**"))
    {
        return Err(HyperCliError::InvalidResponse(
            "sync_exclude cannot exclude the entire sync root; omit it to sync all".into(),
        ));
    }
    for field in ["sync_uid", "sync_gid"] {
        if launch
            .get(field)
            .and_then(Value::as_u64)
            .is_some_and(|value| value > 4_294_967_294)
        {
            return Err(HyperCliError::InvalidResponse(format!(
                "{field} must be at most 4294967294"
            )));
        }
    }
    Ok(body)
}

fn redacted_launch_trace(mut body: Value) -> Value {
    fn r(o: &mut serde_json::Map<String, Value>) {
        for k in [
            "secrets",
            "registry_auth",
            "env",
            "command",
            "config",
            "registry_url",
            "image",
        ] {
            if o.contains_key(k) {
                o.insert(k.into(), json!("<omitted>"));
            }
        }
    }
    if let Some(o) = body.as_object_mut() {
        r(o);
        if let Some(l) = o.get_mut("launch_config").and_then(Value::as_object_mut) {
            r(l)
        }
    }
    body
}

fn permanent_deployment_event_error(error: &HyperCliError) -> bool {
    error
        .status()
        .is_some_and(|status| matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN))
}

fn deployment_event_ws_url(raw_url: &str, token: &str) -> Result<Url, HyperCliError> {
    let credential = token.trim();
    if credential.is_empty() {
        return Err(HyperCliError::InvalidResponse(
            "deployment event token response omitted token".to_owned(),
        ));
    }
    let mut url = Url::parse(raw_url).map_err(|_| {
        HyperCliError::InvalidResponse("invalid deployment event ws_url".to_owned())
    })?;
    if !matches!(url.scheme(), "ws" | "wss")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/ws/deployments"
    {
        return Err(HyperCliError::InvalidResponse(
            "invalid deployment event ws_url".to_owned(),
        ));
    }
    url.query_pairs_mut().append_pair("token", credential);
    Ok(url)
}

/// Signed one-call browser URL for a VNC desktop (ts
/// `buildBrowserDesktopUrl`): the desktop base plus `/_jwt_auth`, with the
/// minted JWT and a relative redirect path. The token is a credential
/// embedded in the URL; callers must treat the result as one.
pub fn build_browser_desktop_url(
    desktop_base_url: &str,
    token: &str,
    redirect: Option<&str>,
) -> Result<String, HyperCliError> {
    let jwt = token.trim();
    if jwt.is_empty() {
        return Err(HyperCliError::InvalidResponse(
            "Desktop token is required".into(),
        ));
    }
    let invalid_redirect = |detail: &str| Err(HyperCliError::InvalidResponse(detail.to_owned()));
    let default = "vnc_lite.html";
    let redirect = redirect.unwrap_or(default).trim();
    let redirect = if redirect.is_empty() {
        default
    } else {
        redirect
    };
    if redirect.contains('\\') || redirect.starts_with('/') || redirect.contains("://") {
        return invalid_redirect("Desktop redirect must be a relative path");
    }
    if redirect
        .split('/')
        .any(|segment| segment.is_empty() && redirect.contains("//"))
        || redirect
            .split('/')
            .any(|segment| segment == "." || segment == "..")
    {
        return invalid_redirect("Desktop redirect must be a relative path");
    }
    if redirect.contains('?') || redirect.contains('#') {
        return invalid_redirect("Desktop redirect must be a relative path");
    }
    let mut url = Url::parse(desktop_base_url)
        .and_then(|base| base.join("_jwt_auth"))
        .map_err(|_| HyperCliError::InvalidResponse("invalid desktop base url".into()))?;
    url.query_pairs_mut().append_pair("jwt", jwt);
    url.query_pairs_mut().append_pair("redirect", redirect);
    Ok(url.to_string())
}

/// The minted logs locator is valid only for `/{ws}/logs/{agent_id}` with
/// no credentials, query, or fragment: the returned URL is used verbatim
/// with the short-lived token attached, so a locator that points anywhere
/// else would leak that token.
fn deployment_logs_ws_url(
    raw_url: &str,
    token: &str,
    deployment_id: &str,
    options: &DeploymentLogsSubscribeOptions,
) -> Result<Url, HyperCliError> {
    let credential = token.trim();
    if credential.is_empty() {
        return Err(HyperCliError::InvalidResponse(
            "deployment logs token response omitted token".to_owned(),
        ));
    }
    let mut url = Url::parse(raw_url)
        .map_err(|_| HyperCliError::InvalidResponse("invalid deployment logs ws_url".to_owned()))?;
    if !matches!(url.scheme(), "ws" | "wss")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != format!("/ws/logs/{deployment_id}")
    {
        return Err(HyperCliError::InvalidResponse(
            "invalid deployment logs ws_url".to_owned(),
        ));
    }
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("token", credential);
        if !options.container.trim().is_empty() {
            pairs.append_pair("container", options.container.trim());
        }
        pairs.append_pair("tail_lines", &options.tail_lines.to_string());
    }
    Ok(url)
}

fn validate_deployment_logs_token(
    token: &DeploymentLogsToken,
    deployment_id: &str,
) -> Result<(), HyperCliError> {
    if !token.agent_id.is_empty() && token.agent_id != deployment_id {
        return Err(HyperCliError::InvalidResponse(
            "logs token was minted for a different agent".into(),
        ));
    }
    Ok(())
}

/// Percent-encode a single path segment (env/secret keys can contain
/// characters outside the unreserved set). Spaces encode as %20, not `+`.
pub(crate) fn encode_path_key(key: &str) -> String {
    url::form_urlencoded::byte_serialize(key.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

/// Decoded byte limits checked across SDKs against agent-file-contract.json.
pub const AGENT_FILE_WRITE_MAX_BYTES: usize = 100 * 1024 * 1024;
pub const AGENT_FILE_READ_MAX_BYTES: usize = 250 * 1024 * 1024;
pub const RUNNER_FILE_MAX_BYTES: usize = 50 * 1024 * 1024;
pub const SESSION_FILE_MAX_BYTES: usize = 100_000_000;
pub const ATTACHMENT_INLINE_IMAGE_MAX_BYTES: usize = 4 * 1024 * 1024;

pub(crate) fn check_upload_size(
    size: u64,
    limit: usize,
    destination: &str,
) -> Result<(), HyperCliError> {
    if size == 0 || size > limit as u64 {
        return Err(HyperCliError::InvalidResponse(format!(
            "{destination} uploads must contain 1 to {limit} bytes"
        )));
    }
    Ok(())
}

/// Validate a minted Reef locator down to its exact `/_reef` root.
///
/// A token that does not resolve to `https://<host>/_reef` with no
/// credentials, query, or fragment is refused outright: the returned URL is
/// used verbatim with the bearer token attached, so a locator that points
/// anywhere else would leak that token.
fn reef_base_url(token: &FileToken) -> Result<Url, HyperCliError> {
    let url = Url::parse(&token.url)
        .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/_reef"
        || token.token.is_empty()
        || token.expires_at.is_empty()
    {
        return Err(HyperCliError::InvalidResponse("invalid Reef token".into()));
    }
    Ok(url)
}

/// Normalize a caller path to a sync-root-relative one.
///
/// `allow_root` is set only by the directory listing, which addresses the sync
/// root itself with an empty path. File operations always name a file.
fn reef_relative_path(path: &str, allow_root: bool) -> Result<String, HyperCliError> {
    let path = path.replace('\\', "/");
    let drive = path.as_bytes().get(1) == Some(&b':')
        && path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic);
    if path.starts_with('/') || drive || path.contains('\0') || path.split('/').any(|s| s == "..") {
        return Err(HyperCliError::InvalidResponse(
            "file path must be sync-root relative".into(),
        ));
    }
    let path = path
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/");
    if path.is_empty() && !allow_root {
        return Err(HyperCliError::InvalidResponse(
            "agent file path is required".into(),
        ));
    }
    Ok(path)
}

fn native_file_path(path: &str) -> Result<(), HyperCliError> {
    if path.is_empty()
        || path.len() > 4096
        || path.contains(['\\', ':', '\0'])
        || path
            .split('/')
            .any(|s| s.is_empty() || s == "." || s == ".." || s.ends_with([' ', '.']))
    {
        return Err(HyperCliError::InvalidResponse(
            "Runner file paths must be portable paths relative to the assignment root".into(),
        ));
    }
    Ok(())
}

pub(crate) fn bounded_file_body(
    response: reqwest::blocking::Response,
    limit: usize,
) -> Result<Vec<u8>, HyperCliError> {
    if !response.status().is_success() {
        let status = response.status();
        let mut body = Vec::new();
        // Only fixed native codes are exposed, never token/content-bearing error bodies.
        if response.take(4097).read_to_end(&mut body).is_ok() && body.len() <= 4096 {
            let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let code = match payload["detail"].as_str() {
                Some("Runner file not_found") => Some("not_found"),
                Some("Runner file invalid_path") => Some("invalid_path"),
                Some("Runner file not_supported") => Some("not_supported"),
                Some("Runner file unavailable") => Some("unavailable"),
                Some("Runner file too_large") => Some("too_large"),
                Some("Runner file io_error") => Some("io_error"),
                _ => None,
            };
            if let Some(code) = code {
                return Err(HyperCliError::FileStatus { status, code });
            }
        }
        return Err(HyperCliError::Status(status));
    }
    if response
        .content_length()
        .is_some_and(|size| size > limit as u64)
    {
        return Err(HyperCliError::InvalidResponse(
            "File response exceeds byte limit".into(),
        ));
    }
    let mut bytes = Vec::new();
    response
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| {
            HyperCliError::Transport(
                "File response interrupted; write outcome may be unknown".into(),
            )
        })?;
    if bytes.len() > limit {
        return Err(HyperCliError::InvalidResponse(
            "File response exceeds byte limit".into(),
        ));
    }
    Ok(bytes)
}

/// File operations never replay requests or include content/credentials in traces/errors.
pub(crate) fn file_json<T: DeserializeOwned>(
    builder: RequestBuilder,
    limit: usize,
) -> Result<T, HyperCliError> {
    let response = builder.send().map_err(|_| {
        HyperCliError::Transport("File request failed; write outcome may be unknown".into())
    })?;
    serde_json::from_slice(&bounded_file_body(response, limit)?)
        .map_err(|_| HyperCliError::InvalidResponse("Invalid file response".into()))
}

fn encode_reef_path(path: &str) -> String {
    path.split('/')
        .map(encode_path_key)
        .collect::<Vec<_>>()
        .join("/")
}

fn reef_file_url(token: &FileToken, path: &str) -> Result<(Url, String), HyperCliError> {
    let path = reef_relative_path(path, false)?;
    let mut url = reef_base_url(token)?;
    url.set_path(&format!("/_reef/files/{}", encode_reef_path(&path)));
    Ok((url, path))
}

fn reef_directory_url(token: &FileToken, path: &str) -> Result<(Url, String), HyperCliError> {
    let path = reef_relative_path(path, true)?;
    let mut url = reef_base_url(token)?;
    if path.is_empty() {
        url.set_path("/_reef/directories");
    } else {
        url.set_path(&format!("/_reef/directories/{}", encode_reef_path(&path)));
    }
    Ok((url, path))
}

impl HyperCliClient {
    pub fn new(config: ClientConfig) -> Result<Self, HyperCliError> {
        let timeout = config.timeout.unwrap_or(DEFAULT_REQUEST_TIMEOUT);
        Self::new_with_timeout(config, timeout)
    }

    pub fn new_with_timeout(
        config: ClientConfig,
        timeout: std::time::Duration,
    ) -> Result<Self, HyperCliError> {
        let product_base = crate::config::discover_config_value("HYPER_API_BASE")
            .unwrap_or_else(|| crate::config::DEFAULT_API_BASE.to_owned());
        let product_base = Url::parse(&product_base)
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        Self::build(config, timeout, product_base)
    }

    /// Explicit product endpoint, independent of the Agents endpoint in config.
    /// Both constructor endpoints take precedence over environment/config URLs.
    pub fn new_with_product_api_base(
        config: ClientConfig,
        product_base: Url,
    ) -> Result<Self, HyperCliError> {
        let timeout = config.timeout.unwrap_or(DEFAULT_REQUEST_TIMEOUT);
        Self::build(config, timeout, product_base)
    }

    fn build(
        mut config: ClientConfig,
        timeout: std::time::Duration,
        product_base: Url,
    ) -> Result<Self, HyperCliError> {
        config.timeout = Some(timeout);
        Self::with_http_builders(
            config,
            product_base,
            HttpClient::builder().timeout(timeout),
            AsyncHttpClient::builder().timeout(timeout),
        )
    }

    /// Construct with caller-configured HTTP builders and an explicit product base.
    /// Builder timeouts, TLS and proxy settings are preserved. Job exec overrides
    /// the request timeout with the greater of `ClientConfig.timeout` and the
    /// requested runtime plus ten seconds. The SDK disables
    /// redirects and reqwest retries on both transports. Operations with explicit
    /// SDK retry policies still follow those policies.
    /// This does not configure native WebSocket connections.
    pub fn with_http_builders(
        config: ClientConfig,
        product_base: Url,
        http: reqwest::blocking::ClientBuilder,
        async_http: reqwest::ClientBuilder,
    ) -> Result<Self, HyperCliError> {
        // reqwest's blocking builder cannot run inside a Tokio runtime.
        let build = move || {
            http.redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()
        };
        let http = if runtime::Handle::try_current().is_ok() {
            std::thread::spawn(build)
                .join()
                .expect("blocking client build thread panicked")
        } else {
            build()
        }
        .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        let async_http = async_http
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        Ok(Self {
            product_base,
            api_base: crate::config::normalize_explicit_agents_api_base(config.api_base.as_str())
                .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?,
            room_commands: std::sync::Arc::new(crate::room_commands::RoomCommands::new(
                config.api_base.clone(),
                config.api_key.clone(),
                config.timeout.unwrap_or(DEFAULT_REQUEST_TIMEOUT),
            )),
            api_key: config.api_key,
            request_timeout: config.timeout.unwrap_or(DEFAULT_REQUEST_TIMEOUT),
            http,
            async_http,
            model_selections: Default::default(),
            trace_file: config.trace_file,
        })
    }

    pub(crate) fn endpoint(&self, path: &str) -> String {
        format!(
            "{}/{}",
            self.api_base.as_str().trim_end_matches('/'),
            path.trim_start_matches('/')
        )
    }

    async fn one_shot(
        &self,
        id: &str,
        purpose: &str,
        request: Option<Value>,
        timeout: Duration,
    ) -> Result<Value, HyperCliError> {
        let r = self
            .async_http
            .post(self.endpoint(&format!("deployments/{id}/{purpose}/token")))
            .bearer_auth(self.api_key.expose_secret())
            .send()
            .await
            .map_err(|e| HyperCliError::Transport(e.to_string()))?;
        if !r.status().is_success() {
            return Err(HyperCliError::Status(r.status()));
        }
        let t: OperationToken = r
            .json()
            .await
            .map_err(|e| HyperCliError::InvalidResponse(e.to_string()))?;
        let mut u =
            Url::parse(&t.ws_url).map_err(|e| HyperCliError::InvalidResponse(e.to_string()))?;
        let suffix = format!("/ws/{purpose}/{id}");
        if t.agent_id != id
            || t.token.is_empty()
            || t.expires_at.is_empty()
            || !matches!(u.scheme(), "ws" | "wss")
            || u.host_str().is_none()
            || !u.username().is_empty()
            || u.password().is_some()
            || u.query().is_some()
            || u.fragment().is_some()
            || u.path() != suffix
        {
            return Err(HyperCliError::InvalidResponse(
                "invalid operation token".into(),
            ));
        }
        u.query_pairs_mut().append_pair("token", &t.token);
        tokio::time::timeout(timeout, async {
            // The URL now contains the short-lived token. Never let a
            // connector error render that URL into an SDK error or trace.
            let (mut s, _) = connect_async(u.as_str()).await.map_err(|_| {
                HyperCliError::Transport("operation websocket connection failed".into())
            })?;
            if let Some(v) = request {
                s.send(Message::Text(v.to_string().into()))
                    .await
                    .map_err(|_| {
                        HyperCliError::Transport("operation websocket connection failed".into())
                    })?
            }
            let mut out = None;
            while let Some(m) = s.next().await {
                match m.map_err(|_| {
                    HyperCliError::Transport("operation websocket connection failed".into())
                })? {
                    Message::Text(v) if out.is_none() => {
                        out = Some(
                            serde_json::from_str(v.as_ref())
                                .map_err(|e| HyperCliError::InvalidResponse(e.to_string()))?,
                        )
                    }
                    Message::Text(_) | Message::Binary(_) => {
                        return Err(HyperCliError::InvalidResponse(
                            "multiple operation frames".into(),
                        ))
                    }
                    Message::Close(f) => {
                        if f.as_ref().is_some_and(|f| f.code != 1000.into()) {
                            return Err(HyperCliError::InvalidResponse(
                                "abnormal operation close".into(),
                            ));
                        }
                        return out.ok_or_else(|| {
                            HyperCliError::InvalidResponse("missing operation frame".into())
                        });
                    }
                    Message::Ping(v) => s.send(Message::Pong(v)).await.map_err(|_| {
                        HyperCliError::Transport("operation websocket connection failed".into())
                    })?,
                    _ => {}
                }
            }
            Err(HyperCliError::InvalidResponse(
                "missing operation frame".into(),
            ))
        })
        .await
        .map_err(|_| HyperCliError::Transport("operation timed out".into()))?
    }

    pub(crate) fn get_json<T: DeserializeOwned>(&self, path: &str) -> Result<T, HyperCliError> {
        self.get_json_checked(path, Ok)
    }

    fn get_json_checked<T: DeserializeOwned, U>(
        &self,
        path: &str,
        check: impl FnOnce(T) -> Result<U, HyperCliError>,
    ) -> Result<U, HyperCliError> {
        let url = self.endpoint(path);
        let builder = self
            .http
            .get(&url)
            .bearer_auth(self.api_key.expose_secret());
        self.send_json_checked(path, "GET", &url, None, builder, check)
    }

    pub fn list_deployments(&self) -> Result<Vec<Deployment>, HyperCliError> {
        Ok(self.list_deployments_with_capacity()?.items)
    }

    pub fn deployment_env(
        &self,
        deployment_id: &str,
    ) -> Result<DeploymentEnvironment, HyperCliError> {
        self.get_json(&format!("deployments/{deployment_id}/env"))
    }

    pub fn deployment_secret_names(
        &self,
        deployment_id: &str,
    ) -> Result<DeploymentSecretNames, HyperCliError> {
        self.get_json(&format!("deployments/{deployment_id}/secrets"))
    }

    pub fn deployment_secret(
        &self,
        deployment_id: &str,
        key: &str,
    ) -> Result<DeploymentSecret, HyperCliError> {
        self.get_json(&format!(
            "deployments/{deployment_id}/secrets/{}",
            encode_path_key(key)
        ))
    }

    /// Set one stored launch-environment key. Matches the TypeScript SDK's
    /// `setEnv` and the Python SDK's `set_env`.
    pub fn set_deployment_env(
        &self,
        deployment_id: &str,
        key: &str,
        value: &str,
    ) -> Result<AgentLaunchValueMutation, HyperCliError> {
        self.mutate_launch_value("env", deployment_id, key, Some(value))
    }

    /// Remove one stored launch-environment key.
    pub fn delete_deployment_env(
        &self,
        deployment_id: &str,
        key: &str,
    ) -> Result<AgentLaunchValueMutation, HyperCliError> {
        self.mutate_launch_value("env", deployment_id, key, None)
    }

    /// Set one stored launch secret. The value travels in the request body
    /// and is redacted from the optional HTTP trace.
    pub fn set_deployment_secret(
        &self,
        deployment_id: &str,
        key: &str,
        value: &str,
    ) -> Result<AgentLaunchValueMutation, HyperCliError> {
        self.mutate_launch_value("secrets", deployment_id, key, Some(value))
    }

    /// Remove one stored launch secret.
    pub fn delete_deployment_secret(
        &self,
        deployment_id: &str,
        key: &str,
    ) -> Result<AgentLaunchValueMutation, HyperCliError> {
        self.mutate_launch_value("secrets", deployment_id, key, None)
    }

    /// List the deployment's per-agent inference targets (metadata and key
    /// presence only). Matches the TypeScript SDK's `inferenceTargets` and
    /// the Python SDK's `inference_targets`.
    pub fn deployment_inference_targets(
        &self,
        deployment_id: &str,
    ) -> Result<AgentInferenceTargetList, HyperCliError> {
        self.get_json(&format!("deployments/{deployment_id}/inference-targets"))
    }

    /// Set one per-agent inference target while stopped. The slot is one of
    /// the three hardcoded loopback lanes (coding, default, decision); key
    /// material travels in the request body and is redacted from the trace.
    pub fn set_deployment_inference_target<'a>(
        &self,
        deployment_id: &str,
        slot: &str,
        input: AgentInferenceTargetInput<'a>,
    ) -> Result<AgentInferenceTargetMutation, HyperCliError> {
        if slot.trim().is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "inference target slot is required".to_owned(),
            ));
        }
        if input.base_url.trim().is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "inference target base_url is required".to_owned(),
            ));
        }
        let url = self.endpoint(&format!(
            "deployments/{deployment_id}/inference-targets/{}",
            encode_path_key(slot)
        ));
        // The trace must never carry the key; record presence only.
        let payload = json!({
            "base_url": input.base_url,
            "model": input.model,
            "key": input.key,
        });
        let trace = Some(json!({
            "slot": slot,
            "base_url": input.base_url,
            "model": input.model,
            "key": input.key.map(|_| "<omitted>"),
        }));
        self.send_json(
            "set_deployment_inference_target",
            "PUT",
            &url,
            trace,
            self.http
                .put(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(&payload),
        )
    }

    /// Remove one per-agent inference target while stopped.
    pub fn remove_deployment_inference_target(
        &self,
        deployment_id: &str,
        slot: &str,
    ) -> Result<AgentInferenceTargetMutation, HyperCliError> {
        if slot.trim().is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "inference target slot is required".to_owned(),
            ));
        }
        let url = self.endpoint(&format!(
            "deployments/{deployment_id}/inference-targets/{}",
            encode_path_key(slot)
        ));
        self.send_json(
            "remove_deployment_inference_target",
            "DELETE",
            &url,
            Some(json!({ "slot": slot })),
            self.http
                .delete(&url)
                .bearer_auth(self.api_key.expose_secret()),
        )
    }

    fn mutate_launch_value(
        &self,
        family: &str,
        deployment_id: &str,
        key: &str,
        value: Option<&str>,
    ) -> Result<AgentLaunchValueMutation, HyperCliError> {
        if key.trim().is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "launch env/secret key is required".to_owned(),
            ));
        }
        let url = self.endpoint(&format!(
            "deployments/{deployment_id}/{family}/{}",
            encode_path_key(key)
        ));
        let name = match (family, value.is_some()) {
            ("env", true) => "set_deployment_env",
            ("env", false) => "delete_deployment_env",
            ("secrets", true) => "set_deployment_secret",
            _ => "delete_deployment_secret",
        };
        // The trace must never carry a secret value; record the key only.
        let trace = Some(json!({ "key": key, "value": value.map(|_| "<omitted>") }));
        match value {
            Some(value) => self.send_json(
                name,
                "PATCH",
                &url,
                trace,
                self.http
                    .patch(&url)
                    .bearer_auth(self.api_key.expose_secret())
                    .json(&json!({ "value": value })),
            ),
            None => self.send_json(
                name,
                "DELETE",
                &url,
                trace,
                self.http
                    .delete(&url)
                    .bearer_auth(self.api_key.expose_secret()),
            ),
        }
    }

    /// The account's current agent resource budget and usage (cores/GB).
    /// The shape is backend-owned; newer SDKs expose it untyped as well.
    pub fn deployments_budget(&self) -> Result<Value, HyperCliError> {
        self.get_json("deployments/budget")
    }

    /// Live CPU/memory metrics for a running deployment from the cluster
    /// metrics server. The shape is backend-owned; newer SDKs expose it
    /// untyped as well.
    pub async fn deployment_metrics(&self, deployment_id: &str) -> Result<Value, HyperCliError> {
        let v = self
            .one_shot(deployment_id, "metrics", None, Duration::from_secs(45))
            .await?;
        let o = v
            .as_object()
            .ok_or_else(|| HyperCliError::InvalidResponse("invalid metrics frame".into()))?;
        if o.len() == 3
            && o.get("event") == Some(&json!("agent_metrics_result"))
            && o.get("ok") == Some(&json!(false))
        {
            if let Some(error) = o
                .get("error")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
            {
                return Err(HyperCliError::InvalidResponse(error.into()));
            }
        }
        if o.len() != 5
            || o.get("event") != Some(&json!("agent_metrics_result"))
            || o.get("ok") != Some(&json!(true))
            || o.get("cpu").and_then(Value::as_str).is_none()
            || o.get("memory").and_then(Value::as_str).is_none()
            || o.get("timestamp").and_then(Value::as_i64).is_none()
        {
            return Err(HyperCliError::InvalidResponse(
                "invalid metrics frame".into(),
            ));
        }
        Ok(v)
    }

    pub fn list_deployments_with_capacity(&self) -> Result<AgentCapacity, HyperCliError> {
        self.list_deployments_filtered_with_capacity(&DeploymentListFilters::default())
    }

    pub fn list_deployments_filtered(
        &self,
        filters: &DeploymentListFilters,
    ) -> Result<Vec<Deployment>, HyperCliError> {
        Ok(self.list_deployments_filtered_with_capacity(filters)?.items)
    }

    pub fn list_deployments_by_handle(
        &self,
        handle: &str,
    ) -> Result<Vec<Deployment>, HyperCliError> {
        Ok(self.list_deployments_by_handle_with_capacity(handle)?.items)
    }

    pub fn list_deployments_by_handle_with_capacity(
        &self,
        handle: &str,
    ) -> Result<AgentCapacity, HyperCliError> {
        self.list_deployments_filtered_with_capacity(&DeploymentListFilters {
            handle: Some(handle.to_owned()),
            ..DeploymentListFilters::default()
        })
    }

    pub fn list_deployments_filtered_with_capacity(
        &self,
        filters: &DeploymentListFilters,
    ) -> Result<AgentCapacity, HyperCliError> {
        let url = self.endpoint("deployments");
        let request = serde_json::to_value(filters).ok();
        let started = Instant::now();
        let request_builder = self
            .http
            .get(&url)
            .bearer_auth(self.api_key.expose_secret())
            .query(filters);
        let response = match self.send_with_retry(request_builder) {
            Ok(response) => response,
            Err(error) => {
                let error = HyperCliError::Transport(error.to_string());
                self.trace_http(
                    "list_deployments",
                    "GET",
                    &url,
                    request.as_ref(),
                    started,
                    None,
                    BTreeMap::new(),
                    Err(&error),
                );
                return Err(error);
            }
        };
        let status = response.status();
        let headers = trace_headers(&response);
        let result: Result<AgentCapacity, HyperCliError> = decode_json(response);
        self.trace_http(
            "list_deployments",
            "GET",
            &url,
            request.as_ref(),
            started,
            Some(status),
            headers,
            result.as_ref().map(|_| ()),
        );
        result
    }

    pub fn plans(&self) -> Result<Vec<HyperAgentPlan>, HyperCliError> {
        #[derive(Deserialize)]
        struct PlanPage {
            #[serde(default)]
            plans: Vec<HyperAgentPlan>,
        }
        Ok(self.get_json::<PlanPage>("plans")?.plans)
    }

    pub fn current_plan(&self) -> Result<HyperAgentCurrentPlan, HyperCliError> {
        self.get_json("plans/current")
    }

    /// Effective entitlement plus recurring-subscription summary
    /// (`GET {agents}/subscriptions/summary`).
    pub fn subscription_summary(&self) -> Result<HyperAgentSubscriptionSummary, HyperCliError> {
        self.get_json("subscriptions/summary")
    }

    /// Effective HyperClaw entitlement summary (`GET {agents}/entitlements`).
    /// A scoped key without the `user` scope family returns 403; callers
    /// should treat that as unknown, not as an explicit inactive-plan result.
    pub fn entitlements_summary(&self) -> Result<HyperAgentEntitlementsSummary, HyperCliError> {
        self.get_json("entitlements")
    }

    /// Recurring billing subscriptions (`GET {agents}/subscriptions`).
    pub fn subscriptions(&self) -> Result<HyperAgentSubscriptionList, HyperCliError> {
        self.get_json("subscriptions")
    }

    /// Cancel a recurring subscription (`POST {agents}/subscriptions/{id}/cancel`).
    /// The response shape is backend-owned (the Stripe subscription ends at
    /// the period end).
    pub fn cancel_subscription(&self, subscription_id: &str) -> Result<Value, HyperCliError> {
        let url = self.endpoint(&format!("subscriptions/{subscription_id}/cancel"));
        self.send_json(
            "cancel_subscription",
            "POST",
            &url,
            None,
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret()),
        )
    }

    /// Change a recurring subscription's plan and quantity
    /// (`POST {agents}/subscriptions/{id}/update` `{plan_id, quantity}`).
    pub fn update_subscription(
        &self,
        subscription_id: &str,
        plan_id: &str,
        quantity: u32,
    ) -> Result<HyperAgentSubscriptionMutationResult, HyperCliError> {
        let subscription_id = subscription_id.trim();
        let plan_id = plan_id.trim();
        if subscription_id.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "subscription_id is required".to_owned(),
            ));
        }
        if plan_id.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "plan_id is required".to_owned(),
            ));
        }
        if quantity < 1 {
            return Err(HyperCliError::InvalidResponse(
                "quantity must be a positive integer".to_owned(),
            ));
        }
        let url = self.endpoint(&format!("subscriptions/{subscription_id}/update"));
        let request = json!({ "plan_id": plan_id, "quantity": quantity });
        self.send_json(
            "update_subscription",
            "POST",
            &url,
            Some(request.clone()),
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(&request),
        )
    }

    /// Concrete entitlement grants (`GET {agents}/entitlements/instances`).
    pub fn entitlement_instances(&self) -> Result<Vec<HyperAgentEntitlement>, HyperCliError> {
        self.get_json_checked("entitlements/instances", |items: Value| {
            let items = items.get("items").cloned().unwrap_or(items);
            decode_response(items).map_err(HyperCliError::InvalidResponse)
        })
    }

    /// The agent product's account view (`GET {agents}/me`).
    pub fn agents_me(&self) -> Result<AgentsMe, HyperCliError> {
        self.get_json("me")
    }

    /// `GET {agents}/usage`: team usage summary for dashboard cards.
    pub fn usage_summary(&self) -> Result<HyperAgentUsageSummary, HyperCliError> {
        self.get_json("usage")
    }

    /// `GET {agents}/usage/history?days=` (1-30).
    pub fn usage_history(&self, days: u32) -> Result<HyperAgentUsageHistory, HyperCliError> {
        let url = self.endpoint("usage/history");
        let query = [("days", days.to_string())];
        self.send_json(
            "usage_history",
            "GET",
            &url,
            None,
            self.http
                .get(&url)
                .bearer_auth(self.api_key.expose_secret())
                .query(&query),
        )
    }

    /// `GET {agents}/usage/keys?days=` (1-30).
    pub fn usage_keys(&self, days: u32) -> Result<HyperAgentKeyUsage, HyperCliError> {
        let url = self.endpoint("usage/keys");
        let query = [("days", days.to_string())];
        self.send_json(
            "usage_keys",
            "GET",
            &url,
            None,
            self.http
                .get(&url)
                .bearer_auth(self.api_key.expose_secret())
                .query(&query),
        )
    }

    /// `GET {agents}/usage/agents?days=` (1-30).
    pub fn usage_agents(&self, days: u32) -> Result<HyperAgentAgentUsage, HyperCliError> {
        let url = self.endpoint("usage/agents");
        let query = [("days", days.to_string())];
        self.send_json(
            "usage_agents",
            "GET",
            &url,
            None,
            self.http
                .get(&url)
                .bearer_auth(self.api_key.expose_secret())
                .query(&query),
        )
    }

    /// `GET {agents}/billing/info`: the company's invoice billing identity.
    pub fn billing_info(&self) -> Result<HyperAgentBillingInfo, HyperCliError> {
        self.get_json("billing/info")
    }

    /// `GET {agents}/billing/profile`.
    pub fn billing_profile(&self) -> Result<HyperAgentBillingProfileResponse, HyperCliError> {
        self.get_json("billing/profile")
    }

    /// `PUT {agents}/billing/profile`.
    pub fn update_billing_profile(
        &self,
        profile: &HyperAgentBillingProfileFields,
    ) -> Result<HyperAgentBillingProfileResponse, HyperCliError> {
        let url = self.endpoint("billing/profile");
        self.send_json(
            "update_billing_profile",
            "PUT",
            &url,
            serde_json::to_value(profile).ok(),
            self.http
                .put(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(profile),
        )
    }

    /// `GET {agents}/billing/payments` with optional `limit`, `provider`,
    /// and `status` filters.
    pub fn payments(
        &self,
        limit: Option<u32>,
        provider: Option<&str>,
        status: Option<&str>,
    ) -> Result<HyperAgentPaymentsResponse, HyperCliError> {
        let url = self.endpoint("billing/payments");
        let mut query: Vec<(String, String)> = Vec::new();
        if let Some(limit) = limit {
            query.push(("limit".to_owned(), limit.to_string()));
        }
        if let Some(provider) = provider.filter(|value| !value.is_empty()) {
            query.push(("provider".to_owned(), provider.to_owned()));
        }
        if let Some(status) = status.filter(|value| !value.is_empty()) {
            query.push(("status".to_owned(), status.to_owned()));
        }
        self.send_json(
            "payments",
            "GET",
            &url,
            None,
            self.http
                .get(&url)
                .bearer_auth(self.api_key.expose_secret())
                .query(&query),
        )
    }

    /// `GET {agents}/billing/payments/{id}`.
    pub fn payment(&self, payment_id: &str) -> Result<HyperAgentPayment, HyperCliError> {
        self.get_json(&format!("billing/payments/{payment_id}"))
    }

    /// Advertised agent size presets and the plan catalog
    /// (`GET {agents}/types`).
    pub fn agent_types(&self) -> Result<HyperAgentTypeCatalog, HyperCliError> {
        self.get_json("types")
    }

    /// Purchase an entitlement from the account balance
    /// (`POST {agents}/billing/balance/{plan_id}`). `duration` is in
    /// seconds. A matching entitlement is extended in place only when
    /// `extend_existing` is explicitly `Some(true)`; by default a new
    /// entitlement is created.
    pub fn purchase_entitlement_from_balance(
        &self,
        plan_id: &str,
        duration: u64,
        tags: Option<&[String]>,
        extend_existing: Option<bool>,
    ) -> Result<HyperAgentGrantRedemption, HyperCliError> {
        let plan_id = plan_id.trim();
        if plan_id.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "plan_id is required".to_owned(),
            ));
        }
        let url = self.endpoint(&format!("billing/balance/{}", encode_path_key(plan_id)));
        let mut request = json!({ "duration": duration });
        if let Some(tags) = tags {
            request["tags"] = json!(tags);
        }
        if let Some(extend_existing) = extend_existing {
            request["extend_existing"] = json!(extend_existing);
        }
        self.send_json(
            "purchase_entitlement_from_balance",
            "POST",
            &url,
            Some(request.clone()),
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(&request),
        )
    }

    /// Redeem a grant code (`POST {agents}/billing/grants/redeem`). Grants
    /// create a new entitlement by default; a matching entitlement is
    /// extended in place only when `extend_existing` is explicitly
    /// `Some(true)`.
    pub fn redeem_grant_code(
        &self,
        code: &str,
        extend_existing: Option<bool>,
    ) -> Result<HyperAgentGrantRedemption, HyperCliError> {
        let code = code.trim();
        if code.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "grant code is required".to_owned(),
            ));
        }
        let url = self.endpoint("billing/grants/redeem");
        let mut request = json!({ "code": code });
        if let Some(extend_existing) = extend_existing {
            request["extend_existing"] = json!(extend_existing);
        }
        self.send_json(
            "redeem_grant_code",
            "POST",
            &url,
            Some(json!({"extend_existing": extend_existing})),
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(&request),
        )
    }

    /// Purchase a canonical plan via x402 (`POST {agents}/x402/{plan_id}`),
    /// returning the minted key and the paid access window.
    pub fn purchase_via_x402(
        &self,
        plan_id: &str,
        quantity: Option<u32>,
    ) -> Result<HyperAgentX402CheckoutResponse, HyperCliError> {
        let plan_id = plan_id.trim();
        if plan_id.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "A canonical plan ID is required".to_owned(),
            ));
        }
        let url = self.endpoint(&format!("x402/{}", encode_path_key(plan_id)));
        let mut request = Map::new();
        if let Some(quantity) = quantity {
            request.insert("quantity".to_owned(), json!(quantity));
        }
        let request = Value::Object(request);
        self.send_json(
            "purchase_via_x402",
            "POST",
            &url,
            Some(request.clone()),
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(&request),
        )
    }

    /// Create a Stripe Checkout session for a plan subscription
    /// (`POST {agents}/stripe/{plan_id}`).
    pub fn create_stripe_checkout(
        &self,
        plan_id: &str,
        success_url: Option<&str>,
        cancel_url: Option<&str>,
        quantity: Option<u32>,
    ) -> Result<HyperAgentStripeCheckoutResponse, HyperCliError> {
        if plan_id.trim().is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "A canonical plan ID is required".to_owned(),
            ));
        }
        let url = self.endpoint(&format!("stripe/{plan_id}"));
        let mut request = Map::new();
        if let Some(success_url) = success_url {
            request.insert("success_url".to_owned(), json!(success_url));
        }
        if let Some(cancel_url) = cancel_url {
            request.insert("cancel_url".to_owned(), json!(cancel_url));
        }
        if let Some(quantity) = quantity {
            request.insert("quantity".to_owned(), json!(quantity));
        }
        let request = Value::Object(request);
        self.send_json(
            "create_stripe_checkout",
            "POST",
            &url,
            Some(request.clone()),
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(&request),
        )
    }

    /// Create or resume the account's one-time Team trial checkout. Omitted
    /// return URLs use the server defaults. The server decides eligibility.
    pub fn create_stripe_trial_checkout(
        &self,
        success_url: Option<&str>,
        cancel_url: Option<&str>,
    ) -> Result<HyperAgentStripeCheckoutResponse, HyperCliError> {
        let mut request = Map::new();
        if let Some(url) = success_url {
            request.insert("success_url".into(), json!(url));
        }
        if let Some(url) = cancel_url {
            request.insert("cancel_url".into(), json!(url));
        }
        let result: HyperAgentStripeCheckoutResponse =
            self.account_write(self.http.post(self.endpoint("stripe/trial")).json(&request))?;
        if result.checkout_url.trim().is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "missing trial checkout URL".into(),
            ));
        }
        Ok(result)
    }

    /// Create a Stripe Billing Portal session
    /// (`POST {agents}/stripe/billing-portal`). `flow_type` maps to the
    /// backend's `flow_data.type`.
    pub fn create_stripe_billing_portal_session(
        &self,
        return_url: &str,
        flow_type: Option<&str>,
    ) -> Result<HyperAgentStripeBillingPortalResponse, HyperCliError> {
        let url = self.endpoint("stripe/billing-portal");
        let mut request = json!({ "return_url": return_url });
        if let Some(flow_type) = flow_type {
            request["flow_data"] = json!({ "type": flow_type });
        }
        self.send_json(
            "create_stripe_billing_portal_session",
            "POST",
            &url,
            Some(request.clone()),
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(&request),
        )
    }

    /// Mint a fresh agent/route-scoped access token for a running deployment
    /// (`GET {agents}/deployments/{id}/token`).
    pub fn refresh_deployment_token(
        &self,
        deployment_id: &str,
    ) -> Result<DeploymentAccessToken, HyperCliError> {
        self.get_json(&format!("deployments/{deployment_id}/token"))
    }

    /// Mint a new Orchestra API key scoped to one exact agent
    /// (`POST {agents}/deployments/{id}/keys` `{name}`).
    pub fn create_scoped_deployment_key(
        &self,
        deployment_id: &str,
        name: Option<&str>,
    ) -> Result<ApiKey, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/keys"));
        let request = match name {
            Some(name) => json!({ "name": name }),
            None => json!({}),
        };
        self.send_json(
            "create_scoped_deployment_key",
            "POST",
            &url,
            None,
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(&request),
        )
    }

    /// Mint a short-lived log-streaming credential
    /// (`POST {agents}/deployments/{id}/logs/token`). Only available while
    /// the agent is in a running state.
    pub fn deployment_logs_token(
        &self,
        deployment_id: &str,
    ) -> Result<DeploymentLogsToken, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/logs/token"));
        let token: DeploymentLogsToken = self.send_json(
            "deployment_logs_token",
            "POST",
            &url,
            None,
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret()),
        )?;
        validate_deployment_logs_token(&token, deployment_id)?;
        Ok(token)
    }

    /// Persisted log tail (`GET {agents}/deployments/{id}/logs`). Works in
    /// any agent state, including stopped.
    pub fn deployment_logs(
        &self,
        deployment_id: &str,
        tail_lines: Option<usize>,
    ) -> Result<String, HyperCliError> {
        #[derive(Deserialize)]
        struct LogsResponse {
            #[serde(default)]
            logs: String,
        }
        let response: LogsResponse = self.get_json(&format!("deployments/{deployment_id}/logs"))?;
        let logs = match tail_lines {
            Some(tail_lines) => {
                let lines: Vec<&str> = response.logs.lines().collect();
                if lines.len() > tail_lines {
                    lines[lines.len() - tail_lines..].join("\n")
                } else {
                    response.logs
                }
            }
            None => response.logs,
        };
        Ok(logs)
    }

    /// Run a Brave web search through the agents API proxy
    /// (`GET {agents}/brave/res/v1/web/search`). The API key travels as
    /// `X-Subscription-Token`; the backend substitutes its Brave key
    /// upstream.
    pub fn web_search(
        &self,
        query: &str,
        count: u32,
        extra_params: &BTreeMap<String, String>,
    ) -> Result<Value, HyperCliError> {
        let url = self.endpoint("brave/res/v1/web/search");
        let mut params: Vec<(String, String)> = vec![
            ("q".to_owned(), query.to_owned()),
            ("count".to_owned(), count.to_string()),
        ];
        params.extend(extra_params.iter().map(|(k, v)| (k.clone(), v.clone())));
        self.send_json(
            "web_search",
            "GET",
            &url,
            None,
            self.http
                .get(&url)
                .header("X-Subscription-Token", self.api_key.expose_secret())
                .header(reqwest::header::ACCEPT, "application/json")
                .query(&params),
        )
    }

    /// Compact public platform status from the hyperclaw status endpoint
    /// (`GET {agents}/status`). The shape is backend-owned.
    pub fn status(&self) -> Result<Value, HyperCliError> {
        self.get_json("status")
    }

    /// Jobs product API (`{product}/api/jobs`).
    pub fn jobs(&self) -> crate::jobs::JobsClient<'_> {
        crate::jobs::JobsClient { client: self }
    }

    /// Renders/flow API with current render entitlement routing.
    pub fn renders(&self) -> crate::renders::RendersClient<'_> {
        crate::renders::RendersClient { client: self }
    }

    /// Product billing API (`{product}/api/balance`, `{product}/api/tx`).
    pub fn billing(&self) -> crate::billing::BillingClient<'_> {
        crate::billing::BillingClient { client: self }
    }

    /// File uploads for renders (`{product}/api/files`).
    pub fn files(&self) -> crate::files::FilesClient<'_> {
        crate::files::FilesClient { client: self }
    }

    /// GPU instance catalog (`{product}/instances/*`).
    pub fn instances(&self) -> crate::instances::InstancesClient<'_> {
        crate::instances::InstancesClient { client: self }
    }

    /// OpenAI-compatible model catalog (`GET {product}/v1/models`).
    pub fn models(&self) -> crate::models::ModelsClient<'_> {
        crate::models::ModelsClient { client: self }
    }

    /// User profile API (`GET {product}/api/user`).
    pub fn user(&self) -> crate::user::UserClient<'_> {
        crate::user::UserClient { client: self }
    }

    /// Product API-key management (`{product}/api/keys`).
    pub fn keys(&self) -> crate::keys::KeysClient<'_> {
        crate::keys::KeysClient { client: self }
    }

    pub fn get_deployment(&self, deployment_id: &str) -> Result<Deployment, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}"));
        let started = Instant::now();
        let response = match self.send_with_retry(
            self.http
                .get(&url)
                .bearer_auth(self.api_key.expose_secret()),
        ) {
            Ok(response) => response,
            Err(error) => {
                let error = HyperCliError::Transport(error.to_string());
                self.trace_http(
                    "get_deployment",
                    "GET",
                    &url,
                    None,
                    started,
                    None,
                    BTreeMap::new(),
                    Err(&error),
                );
                return Err(error);
            }
        };
        let status = response.status();
        let headers = trace_headers(&response);
        let result = decode_json(response);
        self.trace_http(
            "get_deployment",
            "GET",
            &url,
            None,
            started,
            Some(status),
            headers,
            result.as_ref().map(|_| ()),
        );
        result
    }

    async fn async_get_json<T: DeserializeOwned>(&self, path: &str) -> Result<T, HyperCliError> {
        let response = self
            .async_http
            .get(self.endpoint(path))
            .bearer_auth(self.api_key.expose_secret())
            .send()
            .await
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        decode_async_json(response).await
    }

    async fn async_post_json<T: DeserializeOwned>(&self, path: &str) -> Result<T, HyperCliError> {
        let response = self
            .async_http
            .post(self.endpoint(path))
            .bearer_auth(self.api_key.expose_secret())
            .send()
            .await
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        decode_async_json(response).await
    }

    async fn create_deployment_event_token(
        &self,
    ) -> Result<DeploymentEventTokenResponse, HyperCliError> {
        let url = self.endpoint("deployments/events/token");
        let response = self
            .async_http
            .post(&url)
            .bearer_auth(self.api_key.expose_secret())
            .send()
            .await
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        if !response.status().is_success() {
            return Err(HyperCliError::Status(response.status()));
        }
        response
            .json()
            .await
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))
    }

    async fn connect_deployment_events(
        &self,
        changes: bool,
    ) -> Result<(DeploymentEventSocket, bool), HyperCliError> {
        let token = self.create_deployment_event_token().await?;
        let mut ws_url = deployment_event_ws_url(&token.ws_url, &token.token)?;
        if changes {
            ws_url.query_pairs_mut().append_pair("roomChanges", "1");
        }
        let (socket, _) = connect_async(ws_url.as_str()).await.map_err(|_| {
            HyperCliError::Transport("deployment event websocket connection failed".to_owned())
        })?;
        let mut socket = socket;
        let ready = tokio::time::timeout(Duration::from_secs(10), socket.next())
            .await
            .map_err(|_| HyperCliError::Transport("deployment event ready timed out".to_owned()))?
            .ok_or_else(|| HyperCliError::Transport("deployment event socket closed".to_owned()))?
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        let Message::Text(ready) = ready else {
            return Err(HyperCliError::InvalidResponse(
                "deployment event socket did not send ready".to_owned(),
            ));
        };
        let ready: Value = serde_json::from_str(ready.as_ref())
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        let exact = changes && ready == json!({"type":"ready", "roomChanges":1});
        if !exact && ready != json!({"type": "ready"}) {
            return Err(HyperCliError::InvalidResponse(
                "deployment event socket did not send ready".to_owned(),
            ));
        }
        Ok((socket, exact))
    }

    /// Hydrate from REST, then invoke `handler` for flat deployment
    /// invalidations. Cancel by aborting or dropping the returned future.
    pub async fn subscribe_deployments<F>(&self, mut handler: F) -> Result<(), HyperCliError>
    where
        F: FnMut(DeploymentEvent),
    {
        self.subscribe_deployments_ready(|event| {
            if let Some(event) = event {
                handler(event);
            }
            std::future::ready(Ok(()))
        })
        .await
    }

    /// A `None` callback after every successful handshake allows the consumer
    /// to hydrate the current snapshot before processing queued events.
    pub async fn subscribe_deployments_ready<F, Fut>(&self, handler: F) -> Result<(), HyperCliError>
    where
        F: FnMut(Option<DeploymentEvent>) -> Fut,
        Fut: std::future::Future<Output = Result<(), HyperCliError>>,
    {
        self.deployment_stream(false, handler).await
    }

    /// Opt in to account Room notices. None marks each authenticated connection.
    pub async fn subscribe_room_changes<F, Fut>(&self, handler: F) -> Result<(), HyperCliError>
    where
        F: FnMut(Option<DeploymentEvent>) -> Fut,
        Fut: std::future::Future<Output = Result<(), HyperCliError>>,
    {
        self.deployment_stream(true, handler).await
    }

    async fn deployment_stream<F, Fut>(
        &self,
        changes: bool,
        mut handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(Option<DeploymentEvent>) -> Fut,
        Fut: std::future::Future<Output = Result<(), HyperCliError>>,
    {
        let mut retry_delay = Duration::from_millis(250);
        loop {
            let (mut socket, exact) = match self.connect_deployment_events(changes).await {
                Ok(socket) => socket,
                Err(error @ HyperCliError::InvalidResponse(_)) if changes => return Err(error),
                Err(error) if permanent_deployment_event_error(&error) => return Err(error),
                Err(_) => {
                    tokio::time::sleep(retry_delay).await;
                    retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
                    continue;
                }
            };
            if changes && !exact {
                return Err(HyperCliError::InvalidResponse(
                    "Server did not negotiate roomChanges:1".into(),
                ));
            }
            retry_delay = Duration::from_millis(250);
            handler(None).await?;
            while let Some(message) = socket.next().await {
                match message {
                    Ok(Message::Text(value)) => {
                        let frame: Value = match serde_json::from_str(value.as_ref()) {
                            Ok(frame) => frame,
                            Err(_) => {
                                return Err(HyperCliError::InvalidResponse(
                                    "deployment event frame is not valid JSON".to_owned(),
                                ));
                            }
                        };
                        match crate::deployment_event_from_wire(&frame) {
                            Ok(Some(
                                DeploymentEvent::RoomTitleChanged(_)
                                | DeploymentEvent::RoomMessageCommitted(_),
                            )) if !exact => {}
                            Ok(Some(event)) => handler(Some(event)).await?,
                            // Unknown or non-qualifying frames are never fatal;
                            // they do not terminate the subscription.
                            Ok(None) => {}
                            Err(error) => {
                                return Err(HyperCliError::InvalidResponse(error.to_string()));
                            }
                        }
                    }
                    Ok(Message::Ping(value)) => match socket.send(Message::Pong(value)).await {
                        Ok(()) => {}
                        Err(_) => break,
                    },
                    Ok(Message::Close(_)) | Err(_) => break,
                    _ => {}
                }
            }
            tokio::time::sleep(retry_delay).await;
            retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
        }
    }

    async fn create_deployment_logs_token(
        &self,
        deployment_id: &str,
    ) -> Result<DeploymentLogsToken, HyperCliError> {
        let response = self
            .async_http
            .post(self.endpoint(&format!("deployments/{deployment_id}/logs/token")))
            .bearer_auth(self.api_key.expose_secret())
            .send()
            .await
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        if !response.status().is_success() {
            return Err(HyperCliError::Status(response.status()));
        }
        let token: DeploymentLogsToken = response
            .json()
            .await
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        validate_deployment_logs_token(&token, deployment_id)?;
        Ok(token)
    }

    /// Snapshot-then-updates over one socket: the connection opens with the
    /// replayed history, reports `history_end`, then streams live lines.
    /// Each `log` frame is delivered to `handler`.
    ///
    /// One mechanism rather than a REST read plus a separate subscribe. The
    /// two-step form leaves a seam between the two calls that no server
    /// change can close, because the fetch and the subscribe share no lock;
    /// the backend takes the history snapshot and registers the subscriber
    /// under a single lock, so a line arriving mid-replay is delivered
    /// exactly once.
    ///
    /// Deliberately does not reconnect. A reconnect replays history again,
    /// which would duplicate lines into a consumer that has already rendered
    /// them; reconnect policy belongs to the caller, which knows whether it
    /// is resuming or restarting the view. Mirrors the TypeScript SDK's
    /// `subscribeLogs`.
    pub async fn subscribe_deployment_logs<F>(
        &self,
        deployment_id: &str,
        options: &DeploymentLogsSubscribeOptions,
        mut handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(&str),
    {
        self.subscribe_deployment_log_frames(deployment_id, options, &Default::default(), |frame| {
            match frame {
                DeploymentLogsRead::HostedLogs { logs, .. } => handler(&logs),
                DeploymentLogsRead::Captured(_) => {
                    return Err(HyperCliError::InvalidResponse(
                        "runner logs require a snapshot handler".into(),
                    ))
                }
            }
            Ok(())
        })
        .await
    }

    /// Hosted frames contain one line; runner frames replace the entire snapshot.
    pub async fn subscribe_deployment_log_frames<F>(
        &self,
        deployment_id: &str,
        options: &DeploymentLogsSubscribeOptions,
        capture: &DeploymentLogsReadOptions,
        mut handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(DeploymentLogsRead) -> Result<(), HyperCliError>,
    {
        if capture.max_bytes.is_some_and(|v| !(1..=65536).contains(&v))
            || capture.max_lines.is_some_and(|v| !(1..=1000).contains(&v))
            || capture
                .source
                .as_deref()
                .is_some_and(|v| !matches!(v, "stdout" | "stderr" | "both"))
            || capture
                .generation
                .as_deref()
                .is_some_and(|v| !matches!(v, "current" | "previous"))
        {
            return Err(HyperCliError::InvalidResponse(
                "invalid log capture options".into(),
            ));
        }
        let token = self.create_deployment_logs_token(deployment_id).await?;
        let mut ws_url =
            deployment_logs_ws_url(&token.ws_url, &token.token, deployment_id, options)?;
        for (key, value) in json!(capture).as_object().into_iter().flatten() {
            ws_url.query_pairs_mut().append_pair(
                key,
                &value
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| value.to_string()),
            );
        }
        // The URL now contains the short-lived token. Never let a connector
        // error render that URL into an SDK error or trace.
        let (mut socket, _) = connect_async(ws_url.as_str()).await.map_err(|_| {
            HyperCliError::Transport("deployment logs websocket connection failed".to_owned())
        })?;
        while let Some(message) = socket.next().await {
            match message {
                Ok(Message::Text(value)) => {
                    if let Ok(frame) = serde_json::from_str::<Value>(&value) {
                        if frame["event"] == "captured_logs" {
                            let snapshot =
                                deployment_actions::log_snapshot(frame, deployment_id, capture)?;
                            handler(DeploymentLogsRead::Captured(snapshot))?;
                            if !options.follow {
                                return Ok(());
                            }
                            continue;
                        }
                    }
                    match parse_agent_log_frame(value.as_ref()) {
                        AgentLogFrame::Log(line) => handler(DeploymentLogsRead::HostedLogs {
                            agent_id: deployment_id.to_string(),
                            logs: line,
                        })?,
                        AgentLogFrame::HistoryEnd if !options.follow => return Ok(()),
                        AgentLogFrame::Error(detail) => {
                            return Err(HyperCliError::InvalidResponse(detail));
                        }
                        AgentLogFrame::HistoryEnd | AgentLogFrame::Ignore => {}
                    }
                }
                Ok(Message::Ping(value)) => match socket.send(Message::Pong(value)).await {
                    Ok(()) => {}
                    Err(_) => break,
                },
                Ok(Message::Close(_)) => break,
                Err(_) => {
                    return Err(HyperCliError::Transport(
                        "deployment logs websocket connection failed".to_owned(),
                    ));
                }
                _ => {}
            }
        }
        if !options.follow {
            return Err(HyperCliError::Transport(
                "deployment logs closed before history completed".into(),
            ));
        }
        Ok(())
    }

    /// Subscribe to job-scoped GPU/job lifecycle ticks using the public job ID.
    pub async fn subscribe_job_lifecycle_by_id<F>(
        &self,
        job_id: &str,
        mut handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(JobLifecycleEvent),
    {
        let target = self.job_socket(&["lifecycle"], job_id, None)?;
        let mut retry_delay = Duration::from_millis(250);
        loop {
            let mut socket = match target.connect().await {
                Ok(socket) => socket,
                Err(_) => {
                    tokio::time::sleep(retry_delay).await;
                    retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
                    continue;
                }
            };
            retry_delay = Duration::from_millis(250);
            while let Some(message) = socket.next().await {
                match message {
                    Ok(Message::Text(value)) => {
                        if let Ok(event) = serde_json::from_str::<JobLifecycleEvent>(value.as_ref())
                        {
                            handler(event);
                        }
                    }
                    Ok(Message::Ping(value)) => match socket.send(Message::Pong(value)).await {
                        Ok(()) => {}
                        Err(_) => break,
                    },
                    Ok(Message::Close(_)) | Err(_) => break,
                    _ => {}
                }
            }
            tokio::time::sleep(retry_delay).await;
            retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
        }
    }

    /// Fetch one metrics snapshot for a public job ID.
    pub async fn job_metrics_by_id(&self, job_id: &str) -> Result<Value, HyperCliError> {
        let mut seen = None;
        self.job_metrics_stream(job_id, Duration::from_secs(60), true, |metrics| {
            seen = Some(metrics);
        })
        .await?;
        seen.ok_or_else(|| {
            HyperCliError::InvalidResponse("metrics stream closed before first snapshot".into())
        })
    }

    /// Subscribe to metrics snapshots for a public job ID.
    pub async fn subscribe_job_metrics_by_id<F>(
        &self,
        job_id: &str,
        interval: Duration,
        handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(Value),
    {
        self.job_metrics_stream(job_id, interval, false, handler)
            .await
    }

    async fn job_metrics_stream<F>(
        &self,
        job_id: &str,
        interval: Duration,
        once: bool,
        mut handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(Value),
    {
        let interval = interval.as_secs_f64().clamp(1.0, 60.0).to_string();
        let mut socket = self
            .job_socket(&["metrics", "jobs"], job_id, Some(("interval", &interval)))?
            .connect()
            .await?;
        while let Some(message) = socket.next().await {
            match message {
                Ok(Message::Text(value)) => {
                    let parsed: Value = serde_json::from_str(value.as_ref()).map_err(|error| {
                        HyperCliError::InvalidResponse(format!("invalid metrics frame: {error}"))
                    })?;
                    if parsed.get("event") == Some(&json!("metrics_error")) {
                        let detail = parsed
                            .get("detail")
                            .and_then(Value::as_str)
                            .filter(|text| {
                                !text.contains("token=")
                                    && !text.contains(self.api_key.expose_secret())
                            })
                            .unwrap_or("metrics stream failed");
                        return Err(HyperCliError::InvalidResponse(detail.to_owned()));
                    }
                    if parsed.get("event") == Some(&json!("metrics_snapshot")) {
                        handler(parsed.get("data").cloned().unwrap_or(Value::Null));
                        if once {
                            break;
                        }
                    }
                }
                Ok(Message::Ping(value)) => {
                    socket
                        .send(Message::Pong(value))
                        .await
                        .map_err(|_| HyperCliError::Transport("metrics websocket closed".into()))?;
                }
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }
        Ok(())
    }

    /// Wait for a deployment state using WebSocket wakeups and REST confirmation.
    pub async fn wait_deployment_state(
        &self,
        deployment_id: &str,
        states: &[&str],
        failure_states: &[&str],
        timeout: Duration,
    ) -> Result<Deployment, HyperCliError> {
        self.wait_deployment_state_with_poll_interval(
            deployment_id,
            states,
            failure_states,
            timeout,
            DEFAULT_DEPLOYMENT_STATE_POLL_INTERVAL,
        )
        .await
    }

    async fn wait_deployment_state_with_poll_interval(
        &self,
        deployment_id: &str,
        states: &[&str],
        failure_states: &[&str],
        timeout: Duration,
        poll_interval: Duration,
    ) -> Result<Deployment, HyperCliError> {
        if states.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "deployment wait states must not be empty".to_owned(),
            ));
        }
        let check = |deployment: Deployment| -> Result<Option<Deployment>, HyperCliError> {
            if states
                .iter()
                .any(|state| deployment.state.eq_ignore_ascii_case(state))
            {
                return Ok(Some(deployment));
            }
            if failure_states
                .iter()
                .any(|state| deployment.state.eq_ignore_ascii_case(state))
            {
                return Err(HyperCliError::InvalidResponse(format!(
                    "deployment entered {} while waiting for {}",
                    deployment.state,
                    states.join(", ")
                )));
            }
            Ok(None)
        };
        if let Some(row) = self
            .poll_deployment_state(deployment_id, timeout, poll_interval, check)
            .await?
        {
            return Ok(row);
        }
        // Existing callers retain the ordinary HTTP timeout for their final GET.
        check(
            self.async_get_json(&format!("deployments/{deployment_id}"))
                .await?,
        )?
        .ok_or_else(|| HyperCliError::Transport("deployment wait timed out".to_owned()))
    }

    /// Observe one target state, confirming a failure on two consecutive
    /// identical reads or on the final read. Events only prompt a REST read.
    /// The final read has at most five seconds beyond the polling deadline.
    /// Service errors and invalid observations are returned immediately.
    pub async fn wait_deployment_state_confirmed(
        &self,
        deployment_id: &str,
        target: &str,
        failure_states: &[&str],
        timeout: Duration,
        poll_interval: Duration,
    ) -> Result<DeploymentWaitOutcome, HyperCliError> {
        if deployment_id.is_empty()
            || !deployment_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || target.trim().is_empty()
        {
            return Err(HyperCliError::InvalidResponse(
                "invalid deployment identity or target state".into(),
            ));
        }
        let mut last_state: Option<String> = None;
        let mut check = |row: Deployment, final_read: bool| {
            if !row.id.eq_ignore_ascii_case(deployment_id) || row.state.trim().is_empty() {
                return Err(HyperCliError::InvalidResponse(
                    "invalid deployment identity or state".into(),
                ));
            }
            if row.state.eq_ignore_ascii_case(target) {
                return Ok(Some(DeploymentWaitOutcome::Matched(Box::new(row))));
            }
            if failure_states
                .iter()
                .any(|s| row.state.eq_ignore_ascii_case(s))
                && (final_read
                    || last_state
                        .as_ref()
                        .is_some_and(|s| row.state.eq_ignore_ascii_case(s)))
            {
                return Ok(Some(DeploymentWaitOutcome::Failed(row.state)));
            }
            last_state = Some(row.state);
            Ok(None)
        };
        let final_deadline = tokio::time::Instant::now()
            .checked_add(timeout)
            .and_then(|t| t.checked_add(Duration::from_secs(5)))
            .ok_or_else(|| HyperCliError::InvalidResponse("deployment timeout too large".into()))?;
        // A positive fractional timeout can round to zero milliseconds.
        // In that case the final observation is the only request.
        if !timeout.is_zero() {
            if let Some(outcome) = self
                .poll_deployment_state(deployment_id, timeout, poll_interval, |row| {
                    check(row, false)
                })
                .await?
            {
                return Ok(outcome);
            }
        }
        let path = format!("deployments/{deployment_id}");
        if let Ok(result) =
            tokio::time::timeout_at(final_deadline, self.async_get_json(&path)).await
        {
            if let Some(outcome) = check(result?, true)? {
                return Ok(outcome);
            }
        }
        Ok(DeploymentWaitOutcome::Deadline { last_state })
    }

    async fn poll_deployment_state<T>(
        &self,
        deployment_id: &str,
        timeout: Duration,
        poll_interval: Duration,
        mut check: impl FnMut(Deployment) -> Result<Option<T>, HyperCliError>,
    ) -> Result<Option<T>, HyperCliError> {
        let effective_poll_interval = if poll_interval.is_zero() {
            Duration::from_millis(1)
        } else {
            poll_interval
        };
        let waited = tokio::time::timeout(timeout, async {
            let mut retry_delay = Duration::from_millis(250);
            let mut reconcile = tokio::time::interval(effective_poll_interval);
            reconcile.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            reconcile.tick().await;
            loop {
                if let Some(deployment) = check(
                    self.async_get_json(&format!("deployments/{deployment_id}"))
                        .await?,
                )? {
                    return Ok(deployment);
                }
                let connection = self.connect_deployment_events(false);
                tokio::pin!(connection);
                let mut socket = match tokio::select! {
                    connection = &mut connection => Some(connection),
                    _ = reconcile.tick() => None,
                } {
                    None => continue,
                    Some(result) => match result {
                        Ok((socket, _)) => {
                            retry_delay = Duration::from_millis(250);
                            socket
                        }
                        Err(_) => {
                            tokio::select! {
                                _ = tokio::time::sleep(retry_delay) => {},
                                _ = reconcile.tick() => {},
                            }
                            retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
                            continue;
                        }
                    },
                };
                'socket: loop {
                    tokio::select! {
                        _ = reconcile.tick() => {
                            if let Some(deployment) = check(
                                self.async_get_json(&format!("deployments/{deployment_id}"))
                                    .await?,
                            )? {
                                return Ok(deployment);
                            }
                        }
                        message = socket.next() => {
                            let Some(message) = message else { break 'socket; };
                            let value = match message {
                                Ok(Message::Text(value)) => value,
                                Ok(Message::Ping(value)) => {
                                    if socket.send(Message::Pong(value)).await.is_err() {
                                        break 'socket;
                                    }
                                    continue;
                                }
                                Ok(Message::Close(_)) | Err(_) => break 'socket,
                                _ => continue,
                            };
                            // Unknown or non-qualifying frames are never
                            // fatal; only this deployment's transitions
                            // request a REST recheck. Malformed qualifying
                            // reaction frames fail the wake source and hand
                            // authority back to the REST poll, mirroring the
                            // sibling SDKs' catch that keeps polling
                            // authoritative.
                            let frame: Value = match serde_json::from_str(value.as_ref()) {
                                Ok(frame) => frame,
                                Err(_) => break 'socket,
                            };
                            match crate::deployment_event_from_wire(&frame) {
                                Ok(Some(DeploymentEvent::Transition(transition)))
                                    if transition.agent_id == deployment_id =>
                                {
                                    if let Some(deployment) = check(
                                        self.async_get_json(&format!(
                                            "deployments/{deployment_id}"
                                        ))
                                        .await?,
                                    )? {
                                        return Ok(deployment);
                                    }
                                }
                                Ok(_) => continue,
                                Err(_) => break 'socket,
                            }
                        }
                    }
                }
                tokio::select! {
                    _ = tokio::time::sleep(retry_delay) => {},
                    _ = reconcile.tick() => {},
                }
                retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
            }
        })
        .await;
        waited.ok().transpose()
    }

    /// Whether this owner's Atlas slot is designated
    /// (`GET /deployments/atlas/slot`), independent of runtime state;
    /// anything but an exact boolean-with-identity reply is an error.
    pub async fn is_atlas_slot_used(&self) -> Result<bool, HyperCliError> {
        let status: Value = self.async_get_json("deployments/atlas/slot").await?;
        let Some(object) = status.as_object() else {
            return Err(HyperCliError::InvalidResponse(
                "Invalid Atlas slot response: expected a boolean used flag and matching deployment_id"
                    .into(),
            ));
        };
        let used = object.get("used").and_then(Value::as_bool);
        let deployment_id_is_null = matches!(object.get("deployment_id"), None | Some(Value::Null));
        let Some(deployment_id) = object.get("deployment_id").and_then(Value::as_str) else {
            if used == Some(false) && deployment_id_is_null {
                return Ok(false);
            }
            return Err(HyperCliError::InvalidResponse(
                "Invalid Atlas slot response: expected a boolean used flag and matching deployment_id"
                    .into(),
            ));
        };
        let shape = deployment_id.len() == 36
            && [8, 13, 18, 23]
                .iter()
                .all(|dash| deployment_id.as_bytes()[*dash] == b'-')
            && deployment_id
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() || byte == b'-');
        if used == Some(true) && shape {
            Ok(true)
        } else {
            Err(HyperCliError::InvalidResponse(
                "Invalid Atlas slot response: expected a boolean used flag and matching deployment_id"
                    .into(),
            ))
        }
    }

    /// Create-or-retrieve the owner's reserved Atlas deployment
    /// (`POST /deployments/atlas`). Requires Backend support; does not start
    /// the deployment. The reply must identify the created-or-existing
    /// deployment; anything else is an error.
    pub async fn create_atlas(&self) -> Result<AtlasCreateResult, HyperCliError> {
        let result: Value = self.async_post_json("deployments/atlas").await?;
        let invalid = || {
            HyperCliError::InvalidResponse(
                "Invalid Atlas create response: expected created and a deployment with id and state"
                    .to_owned(),
            )
        };
        let Some(created) = result.get("created").and_then(Value::as_bool) else {
            return Err(invalid());
        };
        let Some(deployment) = result.get("deployment").and_then(Value::as_object) else {
            return Err(invalid());
        };
        for key in ["id", "state"] {
            let value = deployment.get(key).and_then(Value::as_str).unwrap_or("");
            if value.trim().is_empty() {
                return Err(invalid());
            }
        }
        let deployment: Deployment =
            serde_json::from_value(Value::Object(deployment.clone())).map_err(|_| invalid())?;
        Ok(AtlasCreateResult {
            created,
            deployment,
        })
    }

    /// Wait for RUNNING using WebSocket wakeups and REST confirmation.
    pub async fn wait_deployment_running(
        &self,
        deployment_id: &str,
        timeout: Duration,
    ) -> Result<Deployment, HyperCliError> {
        self.wait_deployment_state(
            deployment_id,
            &["running"],
            &["stopped", "archived", "deleted", "failed", "no_namespace"],
            timeout,
        )
        .await
    }

    /// Wait for RUNNING, then allow a newly issued hostname to settle locally.
    ///
    /// This deliberately performs no DNS lookup.  Consumers should use the
    /// returned deployment to make their first health request after the
    /// bounded settle window.  Passing `Some(Duration::ZERO)` is useful for
    /// already-propagated/reused hostnames and for deterministic tests.
    ///
    /// The settle window is a fixed delay, so it can only ever be a guess about
    /// edge convergence. When the next step is a file operation, prefer
    /// [`Self::wait_deployment_file_api_ready`], which polls the file API until
    /// it demonstrably serves and fails fast on a terminal agent state.
    pub async fn wait_deployment_running_settled(
        &self,
        deployment_id: &str,
        timeout: Duration,
        settle_delay: Option<Duration>,
    ) -> Result<Deployment, HyperCliError> {
        let settle_delay = settle_delay.unwrap_or(DEFAULT_HOSTNAME_SETTLE_DELAY);
        let state_timeout = timeout.saturating_sub(settle_delay);
        let deployment = self
            .wait_deployment_running(deployment_id, state_timeout)
            .await?;
        tokio::time::sleep(settle_delay).await;
        Ok(deployment)
    }

    pub fn create_deployment(
        &self,
        request: &CreateDeploymentRequest,
    ) -> Result<Deployment, HyperCliError> {
        if (request.kind == crate::PlacementKind::Agent && !request.private)
            || (request.private
                && !matches!(
                    (
                        request.runner.is_some(),
                        request.kind,
                        request.executor.as_deref()
                    ),
                    (false, _, None)
                        | (true, _, Some("process"))
                        | (true, crate::PlacementKind::Agent, Some("docker"))
                ))
        {
            return Err(HyperCliError::InvalidResponse(
                "invalid deployment placement".into(),
            ));
        }
        let url = self.endpoint("deployments");
        let mut request_body = deployment_request_body(request)?;
        mint_buzz_bridge_env(request, &mut request_body, &self.api_base)?;
        let request_trace = Some(redacted_launch_trace(request_body.clone()));
        let started = Instant::now();
        let response = match self.send_with_retry(
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(&request_body),
        ) {
            Ok(response) => response,
            Err(error) => {
                let error = HyperCliError::Transport(error.to_string());
                self.trace_http(
                    "create_deployment",
                    "POST",
                    &url,
                    request_trace.as_ref(),
                    started,
                    None,
                    BTreeMap::new(),
                    Err(&error),
                );
                return Err(error);
            }
        };
        let status = response.status();
        let headers = trace_headers(&response);
        let result = decode_json::<Value>(response).and_then(|value| {
            let missing_kind = value.get("kind").is_none();
            let row = confirmed_deployment(value, request.session_import)?;
            let executor = row
                .launch_config
                .as_map()
                .get("executor")
                .and_then(Value::as_str);
            if row.kind != request.kind
                || row.private != request.private
                || (request.private
                    && (missing_kind
                        || request.runner.is_some() != row.runner.is_some()
                        || request.executor.as_deref() != executor
                        || request
                            .runner
                            .as_ref()
                            .and_then(|target| target.runner_id.as_ref())
                            .is_some_and(|wanted| {
                                row.runner.as_ref().and_then(|r| r.runner_id.as_ref())
                                    != Some(wanted)
                            })))
            {
                return Err(HyperCliError::InvalidResponse(
                    "deployment placement mismatch".into(),
                ));
            }
            Ok(row)
        });
        self.trace_http(
            "create_deployment",
            "POST",
            &url,
            request_trace.as_ref(),
            started,
            Some(status),
            headers,
            result.as_ref().map(|_| ()),
        );
        result
    }

    /// Update mutable deployment metadata and/or replace the persisted launch
    /// configuration. The backend requires launch-affecting edits while the
    /// deployment is stopped.
    pub fn update_deployment(
        &self,
        deployment_id: &str,
        request: &UpdateDeploymentRequest,
    ) -> Result<Deployment, HyperCliError> {
        self.patch_deployment(deployment_id, request, false)
    }

    fn patch_deployment(
        &self,
        deployment_id: &str,
        request: &UpdateDeploymentRequest,
        reset_env: bool,
    ) -> Result<Deployment, HyperCliError> {
        // Keep the public request source-compatible. Include explicit false on
        // every reset so older backends reject it before clearing saved values.
        #[derive(Serialize)]
        struct Patch<'a> {
            #[serde(flatten)]
            request: &'a UpdateDeploymentRequest,
            #[serde(skip_serializing_if = "Option::is_none")]
            reset_env: Option<bool>,
        }
        let reset = request
            .launch_config
            .as_ref()
            .is_some_and(|config| config.as_map().is_empty());
        let url = self.endpoint(&format!("deployments/{deployment_id}"));
        let builder = self
            .http
            .patch(&url)
            .bearer_auth(self.api_key.expose_secret())
            .json(&Patch {
                request,
                reset_env: reset.then_some(reset_env),
            });
        let value: Value = self.send_json("update_deployment", "PATCH", &url, None, builder)?;
        let runtime_is_string = value.get("runtime").is_some_and(Value::is_string);
        let row = confirmed_deployment(value, request.session_import)?;
        if reset {
            let runtime = row.runtime.map(canonical_reset_runtime);
            let requested = request.runtime.map(canonical_reset_runtime);
            if !runtime_is_string
                || row.dry_run
                || row.id.trim().is_empty()
                || !row.id.eq_ignore_ascii_case(deployment_id)
                || runtime.is_none()
                || (requested.is_some() && runtime != requested)
            {
                return Err(HyperCliError::InvalidResponse(
                    "Deployment did not confirm the runtime reset".into(),
                ));
            }
        }
        Ok(row)
    }

    /// Resize a deployment to one exact size; a thin convenience over
    /// [`Self::update_deployment`], mirroring the sibling SDKs' `resize`.
    pub fn resize_deployment(
        &self,
        deployment_id: &str,
        size: &AgentSize,
    ) -> Result<Deployment, HyperCliError> {
        self.update_deployment(
            deployment_id,
            &UpdateDeploymentRequest {
                size: Some(*size),
                ..Default::default()
            },
        )
    }

    /// Reset runtime defaults while preserving saved environment and secrets.
    pub fn reset_runtime_defaults(
        &self,
        deployment_id: &str,
        runtime: &ManagedRuntime,
    ) -> Result<Deployment, HyperCliError> {
        self.reset_runtime_defaults_with_env(deployment_id, runtime, false)
    }

    /// Set `reset_env` to clear saved environment variables and secrets.
    /// Atlas rotates its managed key in both modes.
    pub fn reset_runtime_defaults_with_env(
        &self,
        deployment_id: &str,
        runtime: &ManagedRuntime,
        reset_env: bool,
    ) -> Result<Deployment, HyperCliError> {
        let request = UpdateDeploymentRequest {
            runtime: Some(*runtime),
            launch_config: Some(DeploymentLaunchConfig::default()),
            ..Default::default()
        };
        self.patch_deployment(deployment_id, &request, reset_env)
    }

    /// One bounded display/capture read of a deployment's logs over REST
    /// (`GET /deployments/{id}/logs`). The hosted transport returns merged
    /// container text; runner placements return the captured-logs snapshot
    /// with per-source provenance. Streaming lives at
    /// [`Self::subscribe_deployment_logs`]; this is the bounded snapshot read.
    pub fn get_deployment_logs(
        &self,
        deployment_id: &str,
        options: &DeploymentLogsReadOptions,
    ) -> Result<DeploymentLogsRead, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/logs"));
        let builder = self
            .http
            .get(&url)
            .bearer_auth(self.api_key.expose_secret())
            .query(options);
        self.send_json_checked(
            "get_deployment_logs",
            "GET",
            &url,
            None,
            builder,
            DeploymentLogsRead::from_value,
        )
    }

    /// Signed one-call URL for a deployment's VNC desktop (ts `desktopUrl`).
    /// Requires a RUNNING deployment with the `desktop` route enabled.
    /// The returned URL embeds a freshly minted agent-scoped token; treat it
    /// as a credential (it is redacted from traces, not printed).
    pub fn desktop_deployment_url(
        &self,
        deployment_id: &str,
        redirect: Option<&str>,
    ) -> Result<DesktopUrl, HyperCliError> {
        let deployment = self.get_deployment(deployment_id)?;
        let token = self.refresh_deployment_token(deployment_id)?;
        let jwt = token.token.trim();
        if jwt.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "Desktop token is missing".into(),
            ));
        }
        if !deployment.state.eq_ignore_ascii_case("RUNNING") {
            return Err(HyperCliError::InvalidResponse(
                "Start the agent to open its desktop".into(),
            ));
        }
        let hostname = deployment.hostname.clone().ok_or_else(|| {
            HyperCliError::InvalidResponse("Desktop route is not enabled for this agent".into())
        })?;
        let routes = self.get_deployment_routes(deployment_id)?;
        let prefix = match routes.routes.get("desktop") {
            Some(route) => match route.prefix.as_deref() {
                Some("") | None => "desktop",
                Some(prefix) => prefix,
            },
            None => "desktop",
        };
        let base = if prefix.is_empty() {
            format!("https://{hostname}")
        } else {
            format!("https://{prefix}-{hostname}")
        };
        let url = build_browser_desktop_url(&base, jwt, redirect)?;
        Ok(DesktopUrl {
            url,
            expires_at: Some(token.expires_at).filter(|stamp| !stamp.is_empty()),
            viewport: token.desktop_viewport,
        })
    }

    /// Normalize a Slack relay base URL: optional scheme, http/https only,
    /// and the public agents alias hosts fold to the relay hosts
    /// (api.agents.hypercli.com -> api.hypercli.com and the dev equivalent).
    /// Normalize a Slack relay base URL through the typed channels module
    /// ([`normalize_slack_relay_base_url`]): http/https only, public alias
    /// hosts fold to the relay hosts, and query, fragment and path are
    /// dropped. A missing scheme defaults to https (py family behavior);
    /// invalid input remains the empty string so existing callers' error
    /// paths keep their shape.
    pub fn normalize_slack_relay_base_url(url: &str) -> String {
        let raw = url.trim();
        let with_scheme = if raw.contains("://") {
            raw.to_owned()
        } else {
            format!("https://{raw}")
        };
        crate::channels::normalize_slack_relay_base_url(&with_scheme).unwrap_or_default()
    }

    /// Attach an agent to the hosted HyperCLI Slack relay
    /// (`POST {relay}/slack/agents/{id}/relay`). The relay verifies the
    /// caller's Slack install and persists the optional channel/user
    /// allowlist in the agent's stored launch config; the enable toggle
    /// lives in `meta.integrations.slack.enabled`. Nothing pod-side reads
    /// them: the relay enforces the scope and submits turns through the
    /// Backend ACP proxy, so a running agent needs no restart.
    pub fn attach_slack_relay_agent(
        &self,
        deployment_id: &str,
        relay_base_url: &str,
        token: Option<&str>,
        allowed_channel_id: Option<&str>,
        allowed_user_id: Option<&str>,
    ) -> Result<serde_json::Value, HyperCliError> {
        let relay = Self::normalize_slack_relay_base_url(relay_base_url);
        if relay.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "Slack relay base URL is required".into(),
            ));
        }
        let credential = token.unwrap_or_else(|| self.api_key.expose_secret());
        let mut body = serde_json::Map::new();
        if let Some(channel) = allowed_channel_id.filter(|channel| !channel.is_empty()) {
            body.insert("allowed_channel_id".into(), json!(channel));
        }
        if let Some(user) = allowed_user_id.filter(|user| !user.is_empty()) {
            body.insert("allowed_user_id".into(), json!(user));
        }
        let url = format!("{relay}/slack/agents/{deployment_id}/relay");
        let builder = self
            .http
            .post(&url)
            .bearer_auth(credential)
            .json(&serde_json::Value::Object(body));
        let mut result: serde_json::Value =
            self.send_json("attach_slack_relay_agent", "POST", &url, None, builder)?;
        // The stored launch config is deployment surface, not payload detail.
        if let Some(record) = result.as_object_mut() {
            record.remove("config");
        }
        Ok(result)
    }

    /// List sanitized Slack conversations visible to the hosted relay install
    /// (`GET {relay}/slack/directory/conversations`).
    pub fn list_slack_directory_conversations(
        &self,
        relay_base_url: &str,
        token: Option<&str>,
        cursor: Option<&str>,
        limit: Option<u32>,
        types: Option<&str>,
    ) -> Result<serde_json::Value, HyperCliError> {
        self.slack_directory_read("conversations", relay_base_url, token, cursor, limit, types)
    }

    /// List sanitized Slack users visible to the hosted relay install
    /// (`GET {relay}/slack/directory/users`).
    pub fn list_slack_directory_users(
        &self,
        relay_base_url: &str,
        token: Option<&str>,
        cursor: Option<&str>,
        limit: Option<u32>,
    ) -> Result<serde_json::Value, HyperCliError> {
        self.slack_directory_read("users", relay_base_url, token, cursor, limit, None)
    }

    fn slack_directory_read(
        &self,
        family: &str,
        relay_base_url: &str,
        token: Option<&str>,
        cursor: Option<&str>,
        limit: Option<u32>,
        types: Option<&str>,
    ) -> Result<serde_json::Value, HyperCliError> {
        let relay = Self::normalize_slack_relay_base_url(relay_base_url);
        if relay.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "Slack relay base URL is required".into(),
            ));
        }
        let credential = token.unwrap_or_else(|| self.api_key.expose_secret());
        let url = format!("{relay}/slack/directory/{family}");
        let mut builder = self.http.get(&url).bearer_auth(credential);
        if let Some(cursor) = cursor.filter(|cursor| !cursor.is_empty()) {
            builder = builder.query(&[("cursor", cursor)]);
        }
        if let Some(limit) = limit {
            builder = builder.query(&[("limit", limit)]);
        }
        if let Some(types) = types.filter(|types| !types.is_empty()) {
            builder = builder.query(&[("types", types)]);
        }
        self.send_json("list_slack_directory", "GET", &url, None, builder)
    }

    /// Start a Slack OAuth install flow (`GET {relay}/slack/oauth/start`).
    /// Requires an app token; the reply must carry an authorization URL.
    pub fn start_slack_oauth(
        &self,
        relay_base_url: &str,
        token: Option<&str>,
    ) -> Result<SlackOAuthStartResult, HyperCliError> {
        let relay = Self::normalize_slack_relay_base_url(relay_base_url);
        if relay.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "Slack relay base URL is required".into(),
            ));
        }
        let Some(credential) = token
            .or(Some(self.api_key.expose_secret()))
            .filter(|token| !token.trim().is_empty())
        else {
            return Err(HyperCliError::InvalidResponse(
                "Slack OAuth requires an app token".into(),
            ));
        };
        let url = format!("{relay}/slack/oauth/start");
        let builder = self.http.get(&url).bearer_auth(credential);
        let payload: serde_json::Value =
            self.send_json("start_slack_oauth", "GET", &url, None, builder)?;
        let authorize_url = payload
            .get("authorize_url")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if authorize_url.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "Slack OAuth start did not return an authorization URL".into(),
            ));
        }
        Ok(SlackOAuthStartResult {
            authorize_url: authorize_url.to_owned(),
            expires_at: payload
                .get("expires_at")
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
    }

    /// Slack install status for the caller's app token
    /// (`GET {relay}/slack/install`).
    pub fn get_slack_install_status(
        &self,
        relay_base_url: &str,
        token: Option<&str>,
    ) -> Result<SlackInstallStatus, HyperCliError> {
        let relay = Self::normalize_slack_relay_base_url(relay_base_url);
        if relay.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "Slack relay base URL is required".into(),
            ));
        }
        let Some(credential) = token
            .or(Some(self.api_key.expose_secret()))
            .filter(|token| !token.trim().is_empty())
        else {
            return Err(HyperCliError::InvalidResponse(
                "Slack install status requires an app token".into(),
            ));
        };
        let url = format!("{relay}/slack/install");
        let builder = self.http.get(&url).bearer_auth(credential);
        let payload: serde_json::Value =
            self.send_json("get_slack_install_status", "GET", &url, None, builder)?;
        let string_field = |key: &str| payload.get(key).and_then(Value::as_str).map(str::to_owned);
        Ok(SlackInstallStatus {
            connected: payload.get("connected") == Some(&json!(true)),
            team_id: string_field("team_id"),
            team_name: string_field("team_name"),
            bot_user_id: string_field("bot_user_id"),
            installer_user_id: string_field("installer_user_id"),
            updated_at: string_field("updated_at"),
        })
    }

    /// Resolve the authoritative file transport. Credentials stay internal.
    fn deployment_file_token(&self, deployment_id: &str) -> Result<FileAccess, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/files/token"));
        let mut access: FileAccess = file_json(
            self.http
                .post(&url)
                .bearer_auth(self.api_key.expose_secret()),
            16_384,
        )?;
        match &mut access {
            FileAccess::Reef(token) => {
                reef_base_url(token)?;
            }
            FileAccess::Runner(token)
                if token.transport == "runner"
                    && matches!(token.executor.as_deref(), None | Some("process" | "docker"))
                    && token.max_bytes > 0
                    && token.chunk_bytes > 0
                    && token.chunk_bytes <= token.max_bytes =>
            {
                token.max_bytes = token.max_bytes.min(RUNNER_FILE_MAX_BYTES);
            }
            FileAccess::Runner(_) => {
                return Err(HyperCliError::InvalidResponse(
                    "Invalid runner file transport".into(),
                ))
            }
        }
        Ok(access)
    }

    #[cfg(feature = "private-sessions")]
    pub(crate) fn hosted_key_target(
        &self,
        agent: &str,
    ) -> Result<(Url, secrecy::SecretString), HyperCliError> {
        let token = self.deployment_file_token(agent)?.reef()?;
        let (url, _) = reef_file_url(&token, crate::private::hosted::KEY_PATH)?;
        Ok((url, token.token.into()))
    }

    /// List one sync-root-relative directory through the agent's retained Reef
    /// server. An empty `path` lists the sync root itself.
    ///
    /// Directories are returned before files, matching the Python SDK's
    /// `files_list` and the TypeScript SDK's `filesList`.
    pub fn list_deployment_files(
        &self,
        deployment_id: &str,
        path: &str,
    ) -> Result<Vec<AgentFileEntry>, HyperCliError> {
        let path = reef_relative_path(path, true)?;
        let access = self.deployment_file_token(deployment_id)?;
        if matches!(access, FileAccess::Runner(_)) {
            if !path.is_empty() {
                native_file_path(&path)?;
            }
            let listing: AgentDirectoryListing = file_json(
                self.http
                    .post(self.endpoint(&format!("deployments/{deployment_id}/files/list")))
                    .bearer_auth(self.api_key.expose_secret())
                    .json(&json!({"path": path})),
                1024 * 1024,
            )?;
            if listing.listing_type != "directory" {
                return Err(HyperCliError::InvalidResponse(
                    "Invalid runner directory listing".into(),
                ));
            }
            return Ok(listing.into_entries());
        }
        let token = access.reef()?;
        let (url, path) = reef_directory_url(&token, &path)?;
        let listing: AgentDirectoryListing = self.send_json(
            "list_deployment_files",
            "GET",
            url.as_str(),
            Some(json!({ "path": path })),
            self.http.get(url.as_str()).bearer_auth(token.token),
        )?;
        if listing.listing_type != "directory" {
            return Err(HyperCliError::InvalidResponse(
                "Reef returned an invalid directory listing".into(),
            ));
        }
        Ok(listing.into_entries())
    }

    pub fn read_deployment_file_bytes(
        &self,
        deployment_id: &str,
        path: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, HyperCliError> {
        let path = reef_relative_path(path, false)?;
        self.read_agent_file(deployment_id, path, max_bytes, false)
    }

    /// Absolute addressing is supported exclusively by the process runner.
    /// Keep the ordinary workspace-relative API strict.
    pub fn read_process_deployment_file(
        &self,
        deployment_id: &str,
        path: &str,
    ) -> Result<Vec<u8>, HyperCliError> {
        if !path.starts_with('/') || path.contains('\0') {
            return Err(HyperCliError::InvalidResponse(
                "expected an absolute runtime path".into(),
            ));
        }
        self.read_agent_file(deployment_id, path.to_owned(), RUNNER_FILE_MAX_BYTES, true)
    }

    fn read_agent_file(
        &self,
        deployment_id: &str,
        path: String,
        max_bytes: usize,
        absolute: bool,
    ) -> Result<Vec<u8>, HyperCliError> {
        let access = self.deployment_file_token(deployment_id)?;
        if absolute
            && !matches!(&access, FileAccess::Runner(token) if token.executor.as_deref()==Some("process"))
        {
            return Err(HyperCliError::InvalidResponse(
                "absolute read requires a process runner".into(),
            ));
        }
        if let FileAccess::Runner(token) = &access {
            if !absolute {
                native_file_path(&path)?;
            }
            let limit = max_bytes.min(token.max_bytes);
            let response = self
                .http
                .get(self.endpoint(&format!("deployments/{deployment_id}/files/stream")))
                .bearer_auth(self.api_key.expose_secret())
                .query(&[("path", path.as_str()), ("max_bytes", &limit.to_string())])
                .send()
                .map_err(|_| HyperCliError::Transport("File read request failed".into()))?;
            let length = response.content_length();
            let bytes = bounded_file_body(response, limit)?;
            if length != Some(bytes.len() as u64) {
                return Err(HyperCliError::InvalidResponse(
                    "Incomplete runner file stream".into(),
                ));
            }
            return Ok(bytes);
        }
        let token = access.reef()?;
        let (url, _path) = reef_file_url(&token, &path)?;
        let response = self
            .http
            .get(url.as_str())
            .bearer_auth(token.token)
            .send()
            .map_err(|_| HyperCliError::Transport("File read request failed".into()))?;
        bounded_file_body(response, max_bytes.min(AGENT_FILE_READ_MAX_BYTES))
    }

    /// Read UTF-8 text through the same discovery/byte path, replacing invalid UTF-8.
    pub fn read_deployment_file(
        &self,
        deployment_id: &str,
        path: &str,
        max_bytes: usize,
    ) -> Result<String, HyperCliError> {
        Ok(String::from_utf8_lossy(&self.read_deployment_file_bytes(
            deployment_id,
            path,
            max_bytes,
        )?)
        .into_owned())
    }

    /// Wait until an agent's Reef file API is actually serving.
    ///
    /// Probing the agent hostname alone cannot answer this. The agent domain is
    /// a wildcard, so a host with no route still resolves and the edge answers a
    /// plain-text `404 page not found` -- byte for byte what a route that has
    /// not converged yet returns. A caller polling the hostname therefore cannot
    /// tell "not ready" from "never will be", and will keep retrying until its
    /// deadline against a host that was never going to work.
    ///
    /// So ask the API for the authoritative agent state first: a deleted or
    /// failed agent fails immediately with that state instead of timing out.
    /// Then require consecutive successful reads, because one success only
    /// proves the route answered once -- the next request can still 404 while
    /// the edge settles.
    ///
    /// This is the answer to the question [`Self::wait_deployment_running_settled`]
    /// can only guess at with a fixed delay. It is blocking, like every other
    /// file call on this client; drive it from `tokio::task::spawn_blocking`
    /// when the caller is async.
    pub fn wait_deployment_file_api_ready(
        &self,
        deployment_id: &str,
        options: FileApiReadyOptions,
    ) -> Result<(), HyperCliError> {
        self.wait_file_api_ready_with(deployment_id, options, || {
            match self.list_deployment_files(deployment_id, "") {
                Err(HyperCliError::Status(StatusCode::NOT_IMPLEMENTED)) => {
                    // Native transport has no list operation. Do not infer placement.
                    match self.read_deployment_file_bytes(
                        deployment_id,
                        ".hypercli/USER.md",
                        RUNNER_FILE_MAX_BYTES,
                    ) {
                        Ok(_)
                        | Err(HyperCliError::FileStatus {
                            status: StatusCode::NOT_FOUND,
                            code: "not_found",
                        }) => Ok(()),
                        Err(error) => Err(error),
                    }
                }
                result => result.map(|_| ()),
            }
        })
    }

    /// The readiness loop itself, with the file read left injectable so the
    /// consecutive-streak contract is testable without a live Reef host.
    fn wait_file_api_ready_with<P>(
        &self,
        deployment_id: &str,
        options: FileApiReadyOptions,
        mut probe: P,
    ) -> Result<(), HyperCliError>
    where
        P: FnMut() -> Result<(), HyperCliError>,
    {
        let consecutive = options.consecutive.max(1);
        let deadline = Instant::now() + options.timeout;
        let mut streak = 0u32;
        let mut last_error: Option<HyperCliError> = None;
        loop {
            let deployment = self.get_deployment(deployment_id)?;
            let state = deployment.state.to_ascii_uppercase();
            if state == "DELETED" || state == "FAILED" {
                return Err(HyperCliError::InvalidResponse(format!(
                    "agent {deployment_id} is {state}; its Reef file API will not serve, so waiting longer cannot help"
                )));
            }
            match probe() {
                Ok(()) => {
                    streak += 1;
                    if streak >= consecutive {
                        return Ok(());
                    }
                }
                Err(error) => {
                    if error.status() == Some(StatusCode::NOT_IMPLEMENTED) {
                        return Err(error);
                    }
                    last_error = Some(error);
                    streak = 0;
                }
            }
            if Instant::now() >= deadline {
                let last_error = last_error
                    .as_ref()
                    .map_or_else(|| "none".to_owned(), ToString::to_string);
                return Err(HyperCliError::Transport(format!(
                    "agent {deployment_id} Reef file API did not serve {consecutive} consecutive reads within {}s (agent state={}, last error={last_error})",
                    options.timeout.as_secs(),
                    if state.is_empty() { "unknown" } else { &state },
                )));
            }
            std::thread::sleep(options.poll_interval);
        }
    }

    /// Write bytes through the backend-selected Reef or native runner transport.
    /// Content is never placed in argv, query strings, or HTTP traces.
    ///
    /// Hosted writes use [`AGENT_FILE_WRITE_MAX_BYTES`]. Runner writes use
    /// the smaller of [`RUNNER_FILE_MAX_BYTES`] and the advertised limit.
    /// Requests are never automatically replayed after an uncertain outcome.
    pub fn put_deployment_file(
        &self,
        deployment_id: &str,
        path: &str,
        content: &[u8],
    ) -> Result<DeploymentFileWriteResponse, HyperCliError> {
        if content.len() > AGENT_FILE_WRITE_MAX_BYTES {
            return Err(HyperCliError::InvalidResponse(format!(
                "agent file writes are limited to {} MiB hosted or up to {} MiB on a Runner",
                AGENT_FILE_WRITE_MAX_BYTES / 1024 / 1024,
                RUNNER_FILE_MAX_BYTES / 1024 / 1024,
            )));
        }
        let path = reef_relative_path(path, false)?;
        let access = self.deployment_file_token(deployment_id)?;
        if let FileAccess::Runner(token) = &access {
            native_file_path(&path)?;
            if content.len() > token.max_bytes {
                return Err(HyperCliError::InvalidResponse(format!(
                    "Runner files are limited to {} bytes by this backend",
                    token.max_bytes
                )));
            }
            #[derive(Deserialize)]
            struct Receipt {
                ok: bool,
            }
            // reqwest bodies own their reader. A single-slot channel lets
            // the public borrowed-slice API stream without a file-sized copy.
            let (send, receive) = std::sync::mpsc::sync_channel::<Vec<u8>>(1);
            let body = reqwest::blocking::Body::sized(
                FileChunkReader {
                    receive,
                    current: std::io::Cursor::new(Vec::new()),
                },
                content.len() as u64,
            );
            let request = self
                .http
                .put(self.endpoint(&format!("deployments/{deployment_id}/files/stream")))
                .bearer_auth(self.api_key.expose_secret())
                .query(&[("path", path.as_str())])
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .body(body);
            let receipt: Receipt = std::thread::scope(|scope| {
                let request = scope.spawn(move || file_json(request, 4096));
                for chunk in content.chunks(token.chunk_bytes) {
                    if send.send(chunk.to_vec()).is_err() {
                        break;
                    }
                }
                drop(send);
                request
                    .join()
                    .map_err(|_| HyperCliError::Transport("File write worker failed".into()))?
            })?;
            if !receipt.ok {
                return Err(HyperCliError::InvalidResponse(
                    "Invalid runner file receipt".into(),
                ));
            }
            return Ok(DeploymentFileWriteResponse {
                status: "ok".into(),
                path,
                size: content.len() as u64,
                target: String::new(),
            });
        }
        let token = access.reef()?;
        let (url, _path) = reef_file_url(&token, &path)?;
        file_json(
            self.http
                .put(url.as_str())
                .bearer_auth(token.token)
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .body(content.to_vec()),
            16_384,
        )
    }

    /// Write UTF-8 text using the same transport as `put_deployment_file`.
    pub fn put_deployment_file_text(
        &self,
        deployment_id: &str,
        path: &str,
        content: &str,
    ) -> Result<DeploymentFileWriteResponse, HyperCliError> {
        self.put_deployment_file(deployment_id, path, content.as_bytes())
    }

    /// Fetch metadata only, without downloading the reference clip.
    pub fn get_deployment_avatar_audio(
        &self,
        deployment_id: &str,
    ) -> Result<DeploymentAvatarAudioResponse, HyperCliError> {
        self.deployment_avatar_audio(deployment_id, reqwest::Method::GET, None)
    }

    /// Upload raw bytes once with their explicit media type.
    pub fn upload_deployment_avatar_audio(
        &self,
        deployment_id: &str,
        content: &[u8],
        content_type: &str,
    ) -> Result<DeploymentAvatarAudioResponse, HyperCliError> {
        self.deployment_avatar_audio(
            deployment_id,
            reqwest::Method::POST,
            Some((content, content_type)),
        )
    }

    pub fn delete_deployment_avatar_audio(
        &self,
        deployment_id: &str,
    ) -> Result<DeploymentAvatarAudioResponse, HyperCliError> {
        self.deployment_avatar_audio(deployment_id, reqwest::Method::DELETE, None)
    }

    fn deployment_avatar_audio(
        &self,
        id: &str,
        method: reqwest::Method,
        upload: Option<(&[u8], &str)>,
    ) -> Result<DeploymentAvatarAudioResponse, HyperCliError> {
        if id.is_empty()
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(HyperCliError::InvalidResponse(
                "expected a deployment ID".into(),
            ));
        }
        let url = self.endpoint(&format!("deployments/{id}/avatar-audio"));
        let mut builder = self
            .http
            .request(method.clone(), &url)
            .bearer_auth(self.api_key.expose_secret());
        let trace = if let Some((bytes, content_type)) = upload {
            builder = builder
                .header(reqwest::header::CONTENT_TYPE, content_type)
                .body(bytes.to_vec());
            Some(json!({"size": bytes.len(), "content": "<omitted>"}))
        } else {
            None
        };
        self.send_json_checked(
            "deployment.avatar_audio",
            method.as_str(),
            &url,
            trace,
            builder,
            |result: DeploymentAvatarAudioResponse| {
                if result.id != id {
                    return Err(HyperCliError::InvalidResponse(
                        "unexpected deployment ID".into(),
                    ));
                }
                Ok(result)
            },
        )
    }

    /// Upload raw image bytes to a deployment's durable public profile-image
    /// slot. The backend validates the supported image type and size.
    ///
    /// Image bytes remain in the HTTP body and are represented only by their
    /// size in the optional redacted HTTP trace.
    pub fn upload_deployment_profile_image(
        &self,
        deployment_id: &str,
        content: &[u8],
        content_type: &str,
    ) -> Result<DeploymentProfileImageResponse, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/profile-image"));
        let request_trace = json!({
            "content_type": content_type,
            "size": content.len(),
            "content": "<omitted>",
        });
        let builder = self
            .http
            .post(&url)
            .bearer_auth(self.api_key.expose_secret())
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(content.to_vec());
        self.send_json(
            "upload_deployment_profile_image",
            "POST",
            &url,
            Some(request_trace),
            builder,
        )
    }

    /// Remove a deployment's durable public profile image and clear its stored
    /// `avatar_url`.
    pub fn delete_deployment_profile_image(
        &self,
        deployment_id: &str,
    ) -> Result<DeploymentProfileImageResponse, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/profile-image"));
        self.send_json(
            "delete_deployment_profile_image",
            "DELETE",
            &url,
            None,
            self.http
                .delete(&url)
                .bearer_auth(self.api_key.expose_secret()),
        )
    }

    /// Read back every launch secret value the owner-facing projection refuses
    /// to return.
    ///
    /// Agent projections list secret *names* and expose values only through the
    /// per-secret retrieval endpoint, so a complete `secrets` map has to be
    /// reassembled one key at a time. Every response is checked against
    /// `launch_epoch` so a rebuild never silently mixes values from an older
    /// launch generation into a new one; pass the `launch_epoch` of the
    /// [`Deployment`] the rebuilt configuration is meant to match.
    pub fn recover_deployment_secrets(
        &self,
        deployment_id: &str,
        launch_epoch: u64,
    ) -> Result<BTreeMap<String, String>, HyperCliError> {
        let names = self.deployment_secret_names(deployment_id)?;
        if names.launch_epoch < launch_epoch {
            return Err(HyperCliError::InvalidResponse(
                "agent secret names belong to an older launch epoch".into(),
            ));
        }
        let mut secrets = BTreeMap::new();
        for name in names.names {
            let secret = self.deployment_secret(deployment_id, &name)?;
            if secret.launch_epoch < launch_epoch {
                return Err(HyperCliError::InvalidResponse(
                    "agent secret belongs to an older launch epoch".into(),
                ));
            }
            secrets.insert(name, secret.value);
        }
        Ok(secrets)
    }

    /// Rehydrate the stored owner-facing launch projection into the typed
    /// complete launch shape, suitable for callers that want to modify and
    /// submit a full [`crate::UpdateDeploymentRequest::launch_config`]
    /// replacement.
    ///
    /// `secrets` are recoverable because values can be read back one name at a
    /// time. `registry_auth` is NOT: it is caller-held, write-only, and never
    /// stored server-side. It therefore comes from `registry_auth` when
    /// supplied, and otherwise defaults to empty only when the configuration
    /// pulls from no `registry_url`; when a registry IS configured an empty
    /// credential would silently break the image pull, so the caller is told to
    /// supply it instead.
    ///
    /// Legacy projections are canonicalized on the way through: a nullable
    /// `restart` becomes an explicit `false`, and a projection carrying both or
    /// neither sync policy is reduced to the typed exactly-one form.
    pub fn stored_launch_config(
        &self,
        deployment_id: &str,
        registry_auth: Option<&BTreeMap<String, String>>,
    ) -> Result<CompleteDeploymentLaunchConfig, HyperCliError> {
        let deployment = self.get_deployment(deployment_id)?;
        let mut launch: serde_json::Map<String, Value> = deployment
            .launch_config
            .as_map()
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        if launch.is_empty() {
            return Err(HyperCliError::InvalidResponse(format!(
                "agent {} has no stored launch_config projection",
                deployment.id
            )));
        }

        // Legacy projections may still carry the old nullable restart
        // representation; the typed complete shape uses one explicit boolean.
        if launch.get("restart").is_some_and(Value::is_null) {
            launch.insert("restart".to_owned(), Value::Bool(false));
        }

        let secrets = self.recover_deployment_secrets(&deployment.id, deployment.launch_epoch)?;
        launch.insert(
            "secrets".to_owned(),
            serde_json::to_value(secrets)
                .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?,
        );

        let registry_url = launch
            .get("registry_url")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_owned();
        let registry_auth = match registry_auth {
            Some(registry_auth) => registry_auth.clone(),
            None if !registry_url.is_empty() => {
                return Err(HyperCliError::InvalidResponse(format!(
                    "agent {} pulls from registry_url {registry_url:?}; registry_auth is caller-held and never stored server-side, so the owner-facing projection can never return it and the SDK will not substitute an empty credential that would break the private-registry pull -- pass registry_auth explicitly",
                    deployment.id
                )));
            }
            None => BTreeMap::new(),
        };
        launch.insert(
            "registry_auth".to_owned(),
            serde_json::to_value(registry_auth)
                .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?,
        );

        // The typed complete shape uses exactly one sync policy. Includes win
        // when a legacy projection carries both; carrying neither canonicalizes
        // to the explicit sync-everything exclusion list.
        let has_include = launch
            .get("sync_include")
            .is_some_and(|value| !value.is_null());
        let has_exclude = launch
            .get("sync_exclude")
            .is_some_and(|value| !value.is_null());
        if has_include {
            launch.remove("sync_exclude");
        } else if has_exclude {
            launch.remove("sync_include");
        } else {
            launch.remove("sync_include");
            launch.insert("sync_exclude".to_owned(), Value::Array(Vec::new()));
        }

        let missing = ["env", "routes", "entrypoint", "restart"]
            .into_iter()
            .find(|key| !launch.contains_key(*key));
        serde_json::from_value(Value::Object(launch)).map_err(|_| {
            let reason = missing.map_or_else(
                || "invalid field type".to_owned(),
                |key| format!("missing field `{key}`"),
            );
            HyperCliError::InvalidResponse(format!(
                "agent {deployment_id} stored launch_config is not a complete configuration: {reason}"
            ))
        })
    }

    pub fn start_deployment(
        &self,
        deployment_id: &str,
        request: &StartDeploymentRequest,
    ) -> Result<Deployment, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/start"));
        let request_trace = request
            .dry_run
            .then(|| serde_json::json!({"dry_run": true}));
        let mut builder = self
            .http
            .post(&url)
            .bearer_auth(self.api_key.expose_secret());
        if let Some(body) = request_trace.as_ref() {
            builder = builder.json(body);
        }
        let started = Instant::now();
        let response = match self.send_with_retry(builder) {
            Ok(response) => response,
            Err(error) => {
                let error = HyperCliError::Transport(error.to_string());
                self.trace_http(
                    "start_deployment",
                    "POST",
                    &url,
                    request_trace.as_ref(),
                    started,
                    None,
                    BTreeMap::new(),
                    Err(&error),
                );
                return Err(error);
            }
        };
        let status = response.status();
        let headers = trace_headers(&response);
        let result = decode_json(response);
        self.trace_http(
            "start_deployment",
            "POST",
            &url,
            request_trace.as_ref(),
            started,
            Some(status),
            headers,
            result.as_ref().map(|_| ()),
        );
        result
    }

    /// Stop a running deployment. When `options.dry_run` is set the API
    /// returns the current agent dict without mutating any state.
    pub fn stop_deployment(
        &self,
        deployment_id: &str,
        options: &LifecycleActionRequest,
    ) -> Result<Deployment, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/stop"));
        let request_trace = options
            .dry_run
            .then(|| serde_json::json!({"dry_run": true}));
        let mut builder = self
            .http
            .post(&url)
            .bearer_auth(self.api_key.expose_secret());
        if let Some(body) = request_trace.as_ref() {
            builder = builder.json(body);
        }
        let started = Instant::now();
        let response = match self.send_with_retry(builder) {
            Ok(response) => response,
            Err(error) => {
                let error = HyperCliError::Transport(error.to_string());
                self.trace_http(
                    "stop_deployment",
                    "POST",
                    &url,
                    request_trace.as_ref(),
                    started,
                    None,
                    BTreeMap::new(),
                    Err(&error),
                );
                return Err(error);
            }
        };
        let status = response.status();
        let headers = trace_headers(&response);
        let result = decode_json(response);
        self.trace_http(
            "stop_deployment",
            "POST",
            &url,
            request_trace.as_ref(),
            started,
            Some(status),
            headers,
            result.as_ref().map(|_| ()),
        );
        result
    }

    /// Archive durable storage without launching the deployment. When
    /// `options.dry_run` is set the API returns the current agent dict
    /// without mutating any state.
    pub fn archive_deployment(
        &self,
        deployment_id: &str,
        options: &LifecycleActionRequest,
    ) -> Result<Deployment, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/archive"));
        let request = options
            .dry_run
            .then(|| serde_json::json!({"dry_run": true}));
        let mut builder = self
            .http
            .post(&url)
            .bearer_auth(self.api_key.expose_secret());
        if let Some(body) = request.as_ref() {
            builder = builder.json(body);
        }
        self.send_json("archive_deployment", "POST", &url, request, builder)
    }

    /// Restore durable storage for a stopped or archived deployment. When
    /// `options.dry_run` is set the API returns the current agent dict
    /// without mutating any state.
    pub fn restore_deployment(
        &self,
        deployment_id: &str,
        options: &LifecycleActionRequest,
    ) -> Result<Deployment, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/restore"));
        let request = options
            .dry_run
            .then(|| serde_json::json!({"dry_run": true}));
        let mut builder = self
            .http
            .post(&url)
            .bearer_auth(self.api_key.expose_secret());
        if let Some(body) = request.as_ref() {
            builder = builder.json(body);
        }
        self.send_json("restore_deployment", "POST", &url, request, builder)
    }

    /// Request durable deletion. A disconnected Runner may keep executing.
    /// Cleanup waits for reconnection and is abandoned if that Runner is
    /// removed. Only a matching, non-preview receipt confirms acceptance
    /// (`ok`). A dry run returns the current deployment without mutation.
    pub fn delete_deployment(
        &self,
        deployment_id: &str,
        options: &LifecycleActionRequest,
    ) -> Result<DeleteDeploymentResponse, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}"));
        let request = options
            .dry_run
            .then(|| serde_json::json!({"dry_run": true}));
        let mut builder = self
            .http
            .delete(&url)
            .bearer_auth(self.api_key.expose_secret());
        if let Some(body) = request.as_ref() {
            builder = builder.json(body);
        }
        let mut receipt: DeleteDeploymentResponse =
            self.send_json("delete_deployment", "DELETE", &url, request, builder)?;
        receipt.ok &= !options.dry_run && receipt.id.eq_ignore_ascii_case(deployment_id);
        Ok(receipt)
    }

    pub fn get_deployment_routes(
        &self,
        deployment_id: &str,
    ) -> Result<DeploymentRoutes, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/routes"));
        self.send_json(
            "get_deployment_routes",
            "GET",
            &url,
            None,
            self.http
                .get(&url)
                .bearer_auth(self.api_key.expose_secret()),
        )
    }

    pub fn set_deployment_routes(
        &self,
        deployment_id: &str,
        request: &SetDeploymentRoutesRequest,
    ) -> Result<DeploymentRoutes, HyperCliError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/routes"));
        self.send_json(
            "set_deployment_routes",
            "PUT",
            &url,
            serde_json::to_value(request).ok(),
            self.http
                .put(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(request),
        )
    }

    pub fn set_deployment_route(
        &self,
        deployment_id: &str,
        route_name: &str,
        request: &RouteConfig,
    ) -> Result<DeploymentRoutes, HyperCliError> {
        let encoded_name: String = url::form_urlencoded::byte_serialize(route_name.as_bytes())
            .collect::<String>()
            .replace('+', "%20");
        let url = self.endpoint(&format!(
            "deployments/{deployment_id}/routes/{encoded_name}"
        ));
        self.send_json(
            "set_deployment_route",
            "PUT",
            &url,
            serde_json::to_value(request).ok(),
            self.http
                .put(&url)
                .bearer_auth(self.api_key.expose_secret())
                .json(request),
        )
    }

    pub fn remove_deployment_route(
        &self,
        deployment_id: &str,
        route_name: &str,
    ) -> Result<DeploymentRoutes, HyperCliError> {
        let encoded_name: String = url::form_urlencoded::byte_serialize(route_name.as_bytes())
            .collect::<String>()
            .replace('+', "%20");
        let url = self.endpoint(&format!(
            "deployments/{deployment_id}/routes/{encoded_name}"
        ));
        let builder = self
            .http
            .delete(&url)
            .bearer_auth(self.api_key.expose_secret());
        self.send_json("remove_deployment_route", "DELETE", &url, None, builder)
    }

    /// Maximum raw stdin length for a buffered deployment exec.
    pub const AGENT_EXEC_STDIN_MAX_BYTES: usize = 262_144;

    /// Execute once without supplying stdin.
    pub async fn exec_deployment(
        &self,
        deployment_id: &str,
        request: &ExecDeploymentRequest,
    ) -> Result<ExecDeploymentResponse, HyperCliError> {
        self.exec_deployment_with_stdin(deployment_id, request, None)
            .await
    }

    /// Execute literal argv once, optionally supplying up to 262,144 bytes of stdin.
    /// `None` omits stdin; `Some(&[])` explicitly supplies empty input.
    pub async fn exec_deployment_with_stdin(
        &self,
        deployment_id: &str,
        request: &ExecDeploymentRequest,
        stdin: Option<&[u8]>,
    ) -> Result<ExecDeploymentResponse, HyperCliError> {
        use base64::{engine::general_purpose::STANDARD, Engine};

        let command = &request.command;
        if command.is_empty()
            || command[0].is_empty()
            || command.iter().any(|argument| argument.contains('\0'))
            || command.iter().map(|argument| argument.len()).sum::<usize>() > 65_536
            || !(1..=300).contains(&request.timeout)
        {
            return Err(HyperCliError::InvalidResponse(
                "invalid exec request".into(),
            ));
        }
        let mut payload = json!(request);
        if let Some(bytes) = stdin {
            if bytes.len() > Self::AGENT_EXEC_STDIN_MAX_BYTES {
                return Err(HyperCliError::InvalidResponse(format!(
                    "exec stdin exceeds {} bytes",
                    Self::AGENT_EXEC_STDIN_MAX_BYTES
                )));
            }
            payload["stdin"] = Value::String(STANDARD.encode(bytes));
        }
        let v = self
            .one_shot(
                deployment_id,
                "exec",
                Some(payload),
                Duration::from_secs(u64::from(request.timeout) + 10),
            )
            .await?;
        let o = v
            .as_object()
            .ok_or_else(|| HyperCliError::InvalidResponse("invalid exec frame".into()))?;
        if o.len() == 3
            && o.get("event") == Some(&json!("agent_exec_result"))
            && o.get("ok") == Some(&json!(false))
        {
            if let Some(error) = o
                .get("error")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
            {
                return Err(HyperCliError::InvalidResponse(error.into()));
            }
        }
        if o.len() != 5
            || o.get("event") != Some(&json!("agent_exec_result"))
            || o.get("ok") != Some(&json!(true))
        {
            return Err(HyperCliError::InvalidResponse("invalid exec frame".into()));
        }
        Ok(ExecDeploymentResponse {
            exit_code: i32::try_from(
                o.get("exit_code")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| HyperCliError::InvalidResponse("invalid exec frame".into()))?,
            )
            .map_err(|e| HyperCliError::InvalidResponse(e.to_string()))?,
            stdout: o
                .get("stdout")
                .and_then(Value::as_str)
                .ok_or_else(|| HyperCliError::InvalidResponse("invalid exec frame".into()))?
                .into(),
            stderr: o
                .get("stderr")
                .and_then(Value::as_str)
                .ok_or_else(|| HyperCliError::InvalidResponse("invalid exec frame".into()))?
                .into(),
            dry_run: request.dry_run,
        })
    }

    /// Read the normalized native-login state from the image-owned wrapper.
    ///
    /// The command is fixed by the SDK rather than accepted from the caller.
    /// This keeps Desktop's login UI separate from the arbitrary exec surface.
    pub async fn runtime_auth_status(
        &self,
        deployment_id: &str,
    ) -> Result<RuntimeAuthStatus, RuntimeAuthError> {
        let mut request = ExecDeploymentRequest::new(auth_status_command());
        request.timeout = 15;
        let response = self.exec_deployment(deployment_id, &request).await?;
        if response.exit_code != 0 {
            return Err(RuntimeAuthError::StatusCommandFailed(response.exit_code));
        }
        RuntimeAuthStatus::parse(&response.stdout)
    }

    /// Mint a short-lived token for the backend's protected agent PTY.
    ///
    /// The returned token is opaque and intentionally unavailable to callers;
    /// pass the token directly to [`RuntimeLoginSession::connect`] through
    /// [`Self::start_runtime_login`].
    pub fn create_runtime_shell_token(
        &self,
        deployment_id: &str,
        shell: Option<&str>,
    ) -> Result<RuntimeShellToken, RuntimeAuthError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/shell/token"));
        let request = json!({"shell": shell.unwrap_or("/bin/bash")});
        let builder = self
            .http
            .post(&url)
            .bearer_auth(self.api_key.expose_secret())
            .json(&request);
        let response: RuntimeShellTokenResponse = self.send_json(
            "create_runtime_shell_token",
            "POST",
            &url,
            Some(request),
            builder,
        )?;
        response.into_token(deployment_id)
    }

    /// Start the fixed native-login wrapper in an authenticated remote PTY.
    pub async fn start_runtime_login(
        &self,
        deployment_id: &str,
        runtime: NativeRuntime,
        challenge_timeout: std::time::Duration,
    ) -> Result<RuntimeLoginSession, RuntimeAuthError> {
        let url = self.endpoint(&format!("deployments/{deployment_id}/shell/token"));
        let response: RuntimeShellTokenResponse = self
            .async_json_with_retry(
                "create_runtime_shell_token",
                reqwest::Method::POST,
                &url,
                Some(json!({"shell": "/bin/bash"})),
            )
            .await?;
        let token = response.into_token(deployment_id)?;
        RuntimeLoginSession::connect(token, runtime, challenge_timeout).await
    }

    /// Resolve the auth context for the configured credential
    /// (`GET {product}/api/auth/me`). Includes the key's `capabilities`.
    pub fn auth_me(&self) -> Result<AuthMe, HyperCliError> {
        let url = self.product_endpoint("api/auth/me");
        let builder = self
            .http
            .get(&url)
            .bearer_auth(self.api_key.expose_secret());
        self.send_json("auth_me", "GET", &url, None, builder)
    }

    /// Resolve the agent product's own view of the presented credential
    /// (`GET {agents}/deployments/auth/me`).
    ///
    /// Distinct from [`Self::auth_me`], which asks the product API. This is the
    /// only introspection that reports `agent_id`: the one Agent a runtime key
    /// speaks for. It returns only what the credential already carries, so it
    /// is unscoped and safe for any caller.
    pub fn agent_access_identity(&self) -> Result<AgentAccessIdentity, HyperCliError> {
        let url = self.endpoint("deployments/auth/me");
        let builder = self
            .http
            .get(&url)
            .bearer_auth(self.api_key.expose_secret());
        self.send_json("agent_access_identity", "GET", &url, None, builder)
    }

    /// Create an API key (`POST {product}/api/keys` — the same endpoint the
    /// dashboard's ApiKeysManager uses). The bearer credential may be a
    /// web-login session token rather than an existing API key. `tags` are
    /// scope grants (e.g. "agents"): keys are deny-by-default without them.
    /// The full key material is returned only by this call.
    pub fn create_api_key(&self, request: &CreateApiKeyRequest) -> Result<ApiKey, HyperCliError> {
        let url = self.product_endpoint("api/keys");
        let trace_request = serde_json::to_value(request).ok();
        let builder = self
            .http
            .post(&url)
            .bearer_auth(self.api_key.expose_secret())
            .json(request);
        self.send_json("create_api_key", "POST", &url, trace_request, builder)
    }

    /// Authoritative Agents control endpoint, independent of the product endpoint.
    pub fn agents_api_base(&self) -> &Url {
        &self.api_base
    }

    /// Resolve a sibling service from the selected Agents endpoint without discovery.
    pub(crate) fn sibling_api_base(&self, service: &str) -> Url {
        let mut base = self.api_base.clone();
        let path = self.api_base.path().trim_end_matches('/');
        let prefix = path.strip_suffix("/agents").unwrap_or(path);
        base.set_path(&format!("{prefix}/{service}"));
        base.set_query(None);
        base.set_fragment(None);
        base
    }

    /// Product endpoint: explicit override, canonical env/config, then default.
    /// The Agents constructor endpoint never determines the product endpoint.
    pub fn product_api_base(&self) -> String {
        self.product_base.as_str().trim_end_matches('/').to_owned()
    }

    pub(crate) fn product_endpoint(&self, path: &str) -> String {
        format!(
            "{}/{}",
            self.product_api_base(),
            path.trim_start_matches('/')
        )
    }

    /// Retry cloneable reads only. A timeout can follow an accepted mutation.
    pub(crate) fn send_with_retry(
        &self,
        builder: RequestBuilder,
    ) -> Result<reqwest::blocking::Response, reqwest::Error> {
        let (client, request) = builder.build_split();
        let mut current = request?;
        if !is_retryable_read(current.method()) {
            return client.execute(current);
        }
        let mut attempts_used = 0u32;
        loop {
            let retry_request = if attempts_used + 1 < TRANSPORT_RETRY_ATTEMPTS {
                current.try_clone()
            } else {
                None
            };
            match client.execute(current) {
                Ok(response) => return Ok(response),
                Err(error) => {
                    attempts_used += 1;
                    match retry_request.filter(|_| transport_error_is_retryable(&error)) {
                        Some(next) => {
                            current = next;
                            std::thread::sleep(TRANSPORT_RETRY_BACKOFF * attempts_used);
                        }
                        None => return Err(error),
                    }
                }
            }
        }
    }

    /// Traced async REST calls for job log streaming and runtime login.
    /// Only reads may retry, and only before a response arrives.
    pub(crate) async fn async_json_with_retry<T: DeserializeOwned>(
        &self,
        operation: &str,
        method: reqwest::Method,
        url: &str,
        body: Option<Value>,
    ) -> Result<T, HyperCliError> {
        let started = Instant::now();
        let mut attempt = 1;
        let mut status = None;
        let mut headers = BTreeMap::new();
        let result = loop {
            let mut request = self
                .async_http
                .request(method.clone(), url)
                .bearer_auth(self.api_key.expose_secret());
            if let Some(body) = &body {
                request = request.json(body);
            }
            match request.send().await {
                Err(error)
                    if is_retryable_read(&method)
                        && attempt < TRANSPORT_RETRY_ATTEMPTS
                        && transport_error_is_retryable(&error) =>
                {
                    tokio::time::sleep(TRANSPORT_RETRY_BACKOFF * attempt).await;
                    attempt += 1;
                }
                Err(error) => break Err(HyperCliError::Transport(error.to_string())),
                Ok(response) => {
                    status = Some(response.status());
                    headers = safe_trace_headers(response.headers());
                    break decode_async_json(response).await;
                }
            }
        };
        self.trace_http(
            operation,
            method.as_str(),
            url,
            body.as_ref(),
            started,
            status,
            headers,
            result.as_ref().map(|_| ()),
        );
        result
    }

    /// Account writes carry profile data, image bytes or return URLs. Send
    /// once on the no-redirect/no-retry client, outside the HTTP trace sink.
    pub(crate) fn account_write<T: DeserializeOwned>(
        &self,
        builder: RequestBuilder,
    ) -> Result<T, HyperCliError> {
        let response = builder
            .bearer_auth(self.api_key.expose_secret())
            .send()
            .map_err(|_| HyperCliError::Transport("account write outcome unknown".into()))?;
        if !response.status().is_success() {
            return Err(HyperCliError::Status(response.status()));
        }
        response
            .json()
            .map_err(|_| HyperCliError::InvalidResponse("invalid account write response".into()))
    }

    pub(crate) fn send_json<T: DeserializeOwned>(
        &self,
        operation: &str,
        method: &str,
        url: &str,
        request: Option<Value>,
        builder: RequestBuilder,
    ) -> Result<T, HyperCliError> {
        self.send_json_checked(operation, method, url, request, builder, Ok)
    }

    pub(crate) fn send_json_checked<T: DeserializeOwned, U>(
        &self,
        operation: &str,
        method: &str,
        url: &str,
        request: Option<Value>,
        builder: RequestBuilder,
        check: impl FnOnce(T) -> Result<U, HyperCliError>,
    ) -> Result<U, HyperCliError> {
        let started = Instant::now();
        let response = match self.send_with_retry(builder) {
            Ok(response) => response,
            Err(error) => {
                let error = HyperCliError::Transport(if operation == "jobs.token" {
                    "published-port token request failed".into()
                } else {
                    error.to_string()
                });
                self.trace_http(
                    operation,
                    method,
                    url,
                    request.as_ref(),
                    started,
                    None,
                    BTreeMap::new(),
                    Err(&error),
                );
                return Err(error);
            }
        };
        let status = response.status();
        let headers = trace_headers(&response);
        // A malformed mint response may still contain the bearer. Never
        // expose decoder snippets in the error or its HTTP trace.
        let result = decode_json(response)
            .and_then(check)
            .map_err(|error| match error {
                HyperCliError::InvalidResponse(_) if operation == "deployment.avatar_audio" => {
                    HyperCliError::InvalidResponse(
                        "invalid deployment avatar audio response".into(),
                    )
                }
                HyperCliError::InvalidResponse(_) if operation == "jobs.token" => {
                    HyperCliError::InvalidResponse("invalid published-port token response".into())
                }
                other => other,
            });
        self.trace_http(
            operation,
            method,
            url,
            request.as_ref(),
            started,
            Some(status),
            headers,
            result.as_ref().map(|_| ()),
        );
        result
    }

    #[allow(clippy::too_many_arguments)]
    fn trace_http(
        &self,
        operation: &str,
        method: &str,
        url: &str,
        request: Option<&Value>,
        started: Instant,
        status: Option<StatusCode>,
        response_headers: BTreeMap<String, String>,
        result: Result<(), &HyperCliError>,
    ) {
        let Some(path) = self.trace_file.as_deref() else {
            return;
        };
        let (outcome, error) = match result {
            Ok(_) => ("success", None),
            Err(error) if operation.starts_with("files.") || operation.starts_with("renders.") => {
                (error.outcome(), None)
            }
            Err(error) => (error.outcome(), Some(error.to_string())),
        };
        let event = json!({
            "timestamp_unix_ms": unix_timestamp_ms(),
            "pid": std::process::id(),
            "operation": operation,
            "method": method,
            "url": url,
            "request": request.map(redact_value),
            "response": {
                "status": status.map(|value| value.as_u16()),
                "headers": response_headers,
                "body": "<omitted: may contain secrets>"
            },
            "duration_ms": started.elapsed().as_millis(),
            "outcome": outcome,
            "error": error
        });
        append_trace(path, &event);
    }
}

impl HyperCliError {
    fn outcome(&self) -> &'static str {
        match self {
            Self::Transport(_) | Self::RenderWaitTimeout { .. } => "transport_error",
            Self::Status(_) | Self::TopUpOutcomeUnknown(_) | Self::FileStatus { .. } => {
                "http_error"
            }
            Self::RoomStatus { .. } => "room_error",
            Self::InvalidResponse(_) => "decode_error",
        }
    }
}

async fn decode_async_json<T: DeserializeOwned>(
    response: reqwest::Response,
) -> Result<T, HyperCliError> {
    if !response.status().is_success() {
        return Err(HyperCliError::Status(response.status()));
    }
    response
        .json()
        .await
        .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))
}

fn decode_json<T: serde::de::DeserializeOwned>(
    response: reqwest::blocking::Response,
) -> Result<T, HyperCliError> {
    let status = response.status();
    if !status.is_success() {
        // Do not include the response body: upstream failures can echo launch
        // environment values, including the Buzz agent nsec.
        return Err(HyperCliError::Status(status));
    }
    let body = response
        .text()
        .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
    match serde_json::from_str::<serde_json::Value>(&body) {
        Ok(value) => decode_response(value).map_err(HyperCliError::InvalidResponse),
        // Truncated responses can contain secrets. Only report parser metadata.
        Err(error) => Err(HyperCliError::InvalidResponse(format!(
            "invalid JSON ({:?} at line {} column {})",
            error.classify(),
            error.line(),
            error.column()
        ))),
    }
}

/// Serde diagnostics can quote arbitrary values and keys. Only return SDK-owned
/// text and structural metadata, including when a trace records the error.
pub(crate) fn decode_response<T: DeserializeOwned>(value: Value) -> Result<T, String> {
    enum Shape {
        Scalar(&'static str),
        Array(usize),
        Object(usize),
    }
    let shape = match &value {
        Value::Null => Shape::Scalar("null"),
        Value::Bool(_) => Shape::Scalar("boolean"),
        Value::Number(_) => Shape::Scalar("number"),
        Value::String(_) => Shape::Scalar("string"),
        Value::Array(items) => Shape::Array(items.len()),
        Value::Object(map) => Shape::Object(map.len()),
    };
    serde_json::from_value(value).map_err(|error| {
        let reason = if error.to_string() == crate::types::INVALID_DEPLOYMENT_ROUTES {
            crate::types::INVALID_DEPLOYMENT_ROUTES
        } else {
            "unexpected JSON shape"
        };
        match shape {
            Shape::Array(n) => format!("{reason}; response was array of {n} items"),
            Shape::Object(n) => format!("{reason}; response was object with fields: {n}"),
            Shape::Scalar(kind) => format!("{reason}; response was JSON {kind}"),
        }
    })
}

fn trace_headers(response: &reqwest::blocking::Response) -> BTreeMap<String, String> {
    safe_trace_headers(response.headers())
}

fn safe_trace_headers(headers: &reqwest::header::HeaderMap) -> BTreeMap<String, String> {
    const SAFE_HEADERS: [&str; 4] = [
        "content-type",
        "content-length",
        "x-request-id",
        "traceparent",
    ];
    SAFE_HEADERS
        .into_iter()
        .filter_map(|name| {
            headers
                .get(name)
                .and_then(|value| value.to_str().ok())
                .map(|value| (name.to_owned(), value.to_owned()))
        })
        .collect()
}

fn redact_value(value: &Value) -> Value {
    match value {
        Value::Object(values) => Value::Object(
            values
                .iter()
                .map(|(key, value)| {
                    let value = if is_secret_key(key) {
                        Value::String("<redacted>".to_owned())
                    } else {
                        redact_value(value)
                    };
                    (key.clone(), value)
                })
                .collect(),
        ),
        Value::Array(values) => Value::Array(values.iter().map(redact_value).collect()),
        _ => value.clone(),
    }
}

fn is_secret_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    [
        "key",
        "token",
        "secret",
        "password",
        "authorization",
        "credential",
        "auth",
        "nsec",
    ]
    .iter()
    .any(|needle| normalized.contains(needle))
}

fn unix_timestamp_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn append_trace(path: &Path, event: &impl Serialize) {
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    #[cfg(unix)]
    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));

    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    options.mode(0o600);
    let Ok(mut file) = options.open(path) else {
        return;
    };
    #[cfg(unix)]
    let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    if serde_json::to_writer(&mut file, event).is_ok() {
        let _ = file.write_all(b"\n");
    }
}

#[cfg(test)]
#[path = "file_transport_tests.rs"]
mod file_transport_tests;

#[cfg(test)]
mod tests {
    fn client_with_empty_key() -> HyperCliClient {
        HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse("https://control.invalid/agents").unwrap(),
                api_key: String::new().into(),
                timeout: None,
                trace_file: None,
            },
            Url::parse("https://product.invalid").unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn resolved_memory_rejects_empty_api_key() {
        assert!(matches!(
            client_with_empty_key().memory(),
            Err(crate::memory::MemoryApiError::MissingApiKey)
        ));
    }

    #[test]
    fn resolved_routines_rejects_empty_api_key() {
        assert!(matches!(
            client_with_empty_key().routines(),
            Err(crate::routines::RoutinesApiError::MissingApiKey)
        ));
    }

    #[tokio::test]
    async fn resolved_clients_share_agents_routing_auth_and_transport() {
        let mut server = mockito::Server::new_async().await;
        let summary = server
            .mock("GET", "/tenant/agents/v1/agents/sessions/test/summary")
            .match_header("authorization", "Bearer synthetic")
            .match_header("x-test-transport", "parent")
            .with_body(r#"{"session_id":"test"}"#)
            .create_async()
            .await;
        let mock = server
            .mock("GET", "/tenant/agents/v1/routines")
            .match_header("authorization", "Bearer synthetic")
            .match_header("x-test-transport", "parent")
            .with_body("[]")
            .create_async()
            .await;
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert("x-test-transport", "parent".parse().unwrap());
        let client = HyperCliClient::with_http_builders(
            ClientConfig {
                api_base: Url::parse(&format!(
                    "{}/tenant/agents/v1/agents/?ignored=1#fragment",
                    server.url()
                ))
                .unwrap(),
                api_key: "synthetic".to_owned().into(),
                timeout: None,
                trace_file: None,
            },
            Url::parse("https://product.invalid").unwrap(),
            reqwest::blocking::Client::builder(),
            reqwest::Client::builder()
                .no_proxy()
                .default_headers(headers),
        )
        .unwrap();
        let routines = client.routines().unwrap();
        let memory = client.memory().unwrap();
        assert_eq!(memory.get_summary("test").await.unwrap().session_id, "test");
        summary.assert_async().await;
        assert!(routines.list(None).await.unwrap().is_empty());
        mock.assert_async().await;
    }

    #[test]
    fn runtime_reset_confirms_patch_receipts() {
        #[derive(serde::Deserialize)]
        struct Case {
            requested: Option<ManagedRuntime>,
            reply: Value,
            valid: bool,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../tests/fixtures/runtime-reset-receipts.json"
        ))
        .unwrap();
        let mut server = Server::new();
        let client = client(&server);
        for case in cases {
            let patch = server
                .mock("PATCH", "/agents/deployments/agent-1")
                .with_header("content-type", "application/json")
                .with_body(case.reply.to_string())
                .expect(if case.requested.is_some() { 2 } else { 1 })
                .create();
            let check = |result: Result<Deployment, HyperCliError>| {
                if case.valid {
                    assert_eq!(result.unwrap().id, "agent-1");
                } else {
                    assert!(
                        matches!(result, Err(HyperCliError::InvalidResponse(_))),
                        "{}",
                        case.reply
                    );
                }
            };
            if let Some(runtime) = case.requested {
                check(client.reset_runtime_defaults_with_env("agent-1", &runtime, true));
            }
            check(client.update_deployment(
                "agent-1",
                &UpdateDeploymentRequest {
                    runtime: case.requested,
                    launch_config: Some(DeploymentLaunchConfig::default()),
                    ..Default::default()
                },
            ));
            patch.assert();
        }
    }

    #[test]
    fn deployment_extras_update_resize_reset_logs_and_desktop_url() {
        let mut server = mockito::Server::new();
        let deployment_body = json!({
            "id": "123e4567-e89b-12d3-a456-426614174000",
            "state": "RUNNING",
            "name": "worker",
            "hostname": "worker.agent.example",
            "runtime": "openclaw",
            "runner": null,
            "routes": {"desktop": {"port": 5901, "auth": true, "prefix": "vnc"}},
        });
        let resize = server
            .mock(
                "PATCH",
                "/agents/deployments/123e4567-e89b-12d3-a456-426614174000",
            )
            .match_body(mockito::Matcher::PartialJson(json!({"size": "medium"})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(deployment_body.to_string())
            .expect(1)
            .create();
        let tri_state_update = server
            .mock(
                "PATCH",
                "/agents/deployments/123e4567-e89b-12d3-a456-426614174000",
            )
            .match_body(mockito::Matcher::PartialJson(json!({
                "soul": "curious", "persona": null, "role": "helper",
                "ui": {"theme": "dark"}, "reset_image": true, "runtime": "openclaw_acp",
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(deployment_body.to_string())
            .expect(1)
            .create();
        let reset = server
            .mock(
                "PATCH",
                "/agents/deployments/123e4567-e89b-12d3-a456-426614174000",
            )
            .match_body(mockito::Matcher::Json(json!({
                "runtime": "openclaw_acp", "reset_env": false, "launch_config": {},
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(deployment_body.to_string())
            .expect(1)
            .create();
        let reset_env = server
            .mock(
                "PATCH",
                "/agents/deployments/123e4567-e89b-12d3-a456-426614174000",
            )
            .match_body(mockito::Matcher::Json(json!({
                "runtime": "openclaw_acp", "reset_env": true, "launch_config": {},
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(deployment_body.to_string())
            .expect(1)
            .create();
        let hosted_logs = server
            .mock(
                "GET",
                mockito::Matcher::Regex(r"^/agents/deployments/[^/]+/logs".to_owned()),
            )
            .match_query(mockito::Matcher::AllOf(vec![
                mockito::Matcher::UrlEncoded("source".into(), "stdout".into()),
                mockito::Matcher::UrlEncoded("generation".into(), "previous".into()),
                mockito::Matcher::UrlEncoded("max_bytes".into(), "512".into()),
                mockito::Matcher::UrlEncoded("max_lines".into(), "20".into()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"agent_id": "123e4567-e89b-12d3-a456-426614174000", "logs": "boot\nready"})
                    .to_string(),
            )
            .expect(1)
            .create();
        let captured_logs = server
            .mock(
                "GET",
                mockito::Matcher::Regex(r"^/agents/deployments/[^/]+/logs".to_owned()),
            )
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": "123e4567-e89b-12d3-a456-426614174000",
                    "transport": "runner",
                    "logs": "captured text",
                    "unavailable": null,
                    "captures": [{
                        "assignment_id": "assignment-1",
                        "source": "stdout",
                        "generation": "current",
                        "file_generation": null,
                        "launch_epoch": 7,
                        "content_base64": "Ym9vdA==",
                        "truncated": false,
                        "unavailable": null,
                        "capture": {"state": "complete", "dropped_bytes": 0},
                        "diagnostics_dropped": 0,
                        "runner_version": "9.9.9",
                        "runner_revision": null,
                        "executable_sha256": null,
                    }],
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let detail = server
            .mock(
                "GET",
                "/agents/deployments/123e4567-e89b-12d3-a456-426614174000",
            )
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(deployment_body.to_string())
            .expect(1)
            .create();
        let routes = server
            .mock(
                "GET",
                "/agents/deployments/123e4567-e89b-12d3-a456-426614174000/routes",
            )
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": "123e4567-e89b-12d3-a456-426614174000",
                    "routes": {"desktop": {"port": 5901, "auth": true, "prefix": "vnc"}},
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let token = server
            .mock(
                "GET",
                "/agents/deployments/123e4567-e89b-12d3-a456-426614174000/token",
            )
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": "123e4567-e89b-12d3-a456-426614174000",
                    "token": "jwt-secret",
                    "expires_at": "2026-12-31T23:59:59Z",
                    "desktop_viewport": {"width": 1280, "height": 720},
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-credential"),
            trace_file: None,
            timeout: None,
        })
        .unwrap();
        let deployment_id = "123e4567-e89b-12d3-a456-426614174000";
        let soul: crate::Nullable<String> = crate::Nullable::Value("curious".into());
        let persona: crate::Nullable<String> = crate::Nullable::Null;
        let role: crate::Nullable<String> = crate::Nullable::Value("helper".into());
        let ui: crate::Nullable<serde_json::Map<String, serde_json::Value>> =
            crate::Nullable::Value(json!({"theme": "dark"}).as_object().unwrap().clone());
        assert_eq!(
            client
                .resize_deployment(deployment_id, &AgentSize::Medium)
                .unwrap()
                .state,
            "RUNNING"
        );
        client
            .update_deployment(
                deployment_id,
                &UpdateDeploymentRequest {
                    soul: Some(soul),
                    persona: Some(persona),
                    role: Some(role),
                    ui: Some(ui),
                    reset_image: Some(true),
                    runtime: Some(ManagedRuntime::OpenclawAcp),
                    ..Default::default()
                },
            )
            .unwrap();
        client
            .reset_runtime_defaults(deployment_id, &ManagedRuntime::OpenclawAcp)
            .unwrap();
        client
            .reset_runtime_defaults_with_env(deployment_id, &ManagedRuntime::OpenclawAcp, true)
            .unwrap();
        match client
            .get_deployment_logs(
                deployment_id,
                &DeploymentLogsReadOptions {
                    source: Some("stdout".into()),
                    generation: Some("previous".into()),
                    max_bytes: Some(512),
                    max_lines: Some(20),
                },
            )
            .unwrap()
        {
            DeploymentLogsRead::HostedLogs { agent_id, logs } => {
                assert_eq!(agent_id, deployment_id);
                assert_eq!(logs, "boot\nready");
            }
            other => panic!("expected hosted logs, got {other:?}"),
        }
        match client
            .get_deployment_logs(deployment_id, &DeploymentLogsReadOptions::default())
            .unwrap()
        {
            DeploymentLogsRead::Captured(snapshot) => {
                assert_eq!(snapshot.logs.as_deref(), Some("captured text"));
                assert_eq!(snapshot.captures.len(), 1);
                assert_eq!(snapshot.captures[0].launch_epoch, Some(7));
                assert_eq!(
                    snapshot.captures[0]
                        .capture
                        .as_ref()
                        .map(|capture| capture.state.as_str()),
                    Some("complete")
                );
            }
            other => panic!("expected captured snapshot, got {other:?}"),
        }
        let desktop = client.desktop_deployment_url(deployment_id, None).unwrap();
        assert_eq!(
            desktop.url,
            format!(
                "https://vnc-worker.agent.example/_jwt_auth?jwt=jwt-secret&redirect=vnc_lite.html"
            ),
            "route prefix and default redirect are the ts buildBrowserDesktopUrl contract"
        );
        assert_eq!(desktop.expires_at.as_deref(), Some("2026-12-31T23:59:59Z"));
        assert_eq!(desktop.viewport.as_ref().map(|view| view.width), Some(1280));
        assert!(build_browser_desktop_url("https://vnc.example", "", None).is_err());
        assert!(
            build_browser_desktop_url("https://vnc.example", "jwt", Some("https://evil.test"))
                .is_err()
        );
        // An encoded traversal stays a single literal segment on the
        // redirect path, exactly like the ts URL-parse check.
        assert!(build_browser_desktop_url("https://vnc.example", "jwt", Some("..%2Fx")).is_ok());
        assert!(build_browser_desktop_url("https://vnc.example", "jwt", Some("../x")).is_err());
        assert!(build_browser_desktop_url("https://vnc.example", "jwt", Some("a?b")).is_err());
        assert!(build_browser_desktop_url("https://vnc.example", "jwt", Some("a/b.html")).is_ok());
        for mock in [
            resize,
            tri_state_update,
            reset,
            reset_env,
            hosted_logs,
            captured_logs,
            detail,
            routes,
            token,
        ] {
            mock.assert();
        }
    }
    use super::*;
    use crate::{AgentSize, ManagedRuntime};
    use mockito::{Matcher, Server};
    use secrecy::SecretString;
    use std::sync::{Arc, Mutex};
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_hdr_async;

    fn client(server: &Server) -> HyperCliClient {
        HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap()
    }
    fn complete_start() -> StartDeploymentRequest {
        StartDeploymentRequest::new()
    }

    #[test]
    fn ordinary_constructors_keep_product_default_independent_of_control() {
        if std::env::var_os("HYPERCLI_DEFAULT_BASE_TEST_CHILD").is_none() {
            let home = tempfile::tempdir().unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .env_clear()
                .env("HOME", home.path())
                .env("HYPER_HOME", home.path())
                .env("HYPERCLI_DEFAULT_BASE_TEST_CHILD", "1")
                .args(["--exact", "client::tests::ordinary_constructors_keep_product_default_independent_of_control"])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        for override_timeout in [false, true] {
            let mut server = Server::new();
            let (arrived, request_seen) = std::sync::mpsc::channel();
            let (release, hold_body) = std::sync::mpsc::channel();
            let hold_body = Mutex::new(hold_body);
            let _slow = server
                .mock("GET", "/prefix/agents/status")
                .with_chunked_body(move |writer| {
                    let _ = arrived.send(());
                    let _ = hold_body
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(3));
                    let _ = writer.write_all(b"{}");
                    Ok(())
                })
                .expect(1)
                .create();
            let control = format!("{}/prefix/agents", server.url());
            let config = ClientConfig {
                api_base: Url::parse(&control).unwrap(),
                api_key: SecretString::from("synthetic-key"),
                trace_file: None,
                timeout: Some(if override_timeout {
                    Duration::from_secs(5)
                } else {
                    Duration::from_secs(1)
                }),
            };
            let client = if override_timeout {
                HyperCliClient::new_with_timeout(config, Duration::from_secs(1)).unwrap()
            } else {
                HyperCliClient::new(config).unwrap()
            };
            assert_eq!(client.product_api_base(), crate::config::DEFAULT_API_BASE);
            assert_eq!(client.endpoint("status"), format!("{control}/status"));
            // Inspect built product/model requests only; never send to the default host.
            for path in ["v1/models", "api/jobs", "api/auth/me"] {
                let request = client
                    .http
                    .get(client.product_endpoint(path))
                    .build()
                    .unwrap();
                assert_eq!(
                    request.url().as_str(),
                    format!("https://api.hypercli.com/{path}")
                );
            }
            // Only the loopback control endpoint is sent, checking both timeout paths.
            let response = client.http.get(client.endpoint("status")).send();
            let result = response.and_then(|response| response.text());
            let seen = request_seen.try_recv();
            let _ = release.send(());
            seen.expect("loopback server must receive the control request before it times out");
            assert!(result.unwrap_err().is_timeout());
        }
    }

    #[test]
    fn explicit_control_constructor_keeps_origin_and_sibling_tunnel() {
        for (control, rest, ws) in [
            (
                "https://api.agents.dev.hypercli.com",
                "https://api.agents.dev.hypercli.com/agents",
                "wss://api.agents.dev.hypercli.com/ws",
            ),
            (
                "http://control.example:8787/prefix/agents///",
                "http://control.example:8787/prefix/agents",
                "ws://control.example:8787/prefix/ws",
            ),
        ] {
            let client = HyperCliClient::new_with_product_api_base(
                ClientConfig {
                    api_base: Url::parse(control).unwrap(),
                    api_key: SecretString::from("synthetic-key"),
                    trace_file: None,
                    timeout: None,
                },
                Url::parse("https://inference.example/prefix").unwrap(),
            )
            .unwrap();
            assert_eq!(client.endpoint("plans"), format!("{rest}/plans"));
            assert_eq!(
                client.product_endpoint("v1/models"),
                "https://inference.example/prefix/v1/models"
            );
            assert_eq!(
                crate::config::default_hyper_acp_ws_url(client.api_base.as_str()).unwrap(),
                ws
            );
        }
    }

    async fn accept_deployment_event_socket(listener: &TcpListener) -> WebSocketStream<TcpStream> {
        accept_event_socket(listener, "token=event-token").await
    }

    async fn accept_event_socket(
        listener: &TcpListener,
        query: &str,
    ) -> WebSocketStream<TcpStream> {
        let (stream, _) = listener.accept().await.unwrap();
        #[allow(clippy::result_large_err)]
        accept_hdr_async(
            stream,
            |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                assert_eq!(request.uri().query(), Some(query));
                Ok(response)
            },
        )
        .await
        .unwrap()
    }

    #[test]
    fn deployment_event_errors_only_stop_retries_for_auth_failures() {
        assert!(!permanent_deployment_event_error(&HyperCliError::Status(
            StatusCode::NOT_FOUND
        )));
        assert!(permanent_deployment_event_error(&HyperCliError::Status(
            StatusCode::UNAUTHORIZED
        )));
        assert!(permanent_deployment_event_error(&HyperCliError::Status(
            StatusCode::FORBIDDEN
        )));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn deployment_subscription_retries_not_found_token_route() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/deployments", listener.local_addr().unwrap());
        let websocket = tokio::spawn(async move {
            let mut socket = accept_deployment_event_socket(&listener).await;
            socket
                .send(Message::Text(json!({"type": "ready"}).to_string().into()))
                .await
                .unwrap();
            socket
                .send(Message::Text(
                    json!({
                        "type": "deployment.transition",
                        "agent_id": "deployment-1",
                        "state": "RUNNING"
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_secs(2)).await;
        });

        let mut server = Server::new_async().await;
        let missing_token_route = server
            .mock("POST", "/agents/deployments/events/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(404)
            .expect(1)
            .create_async()
            .await;
        let token = server
            .mock("POST", "/agents/deployments/events/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"token": "event-token", "ws_url": ws_url}).to_string())
            .expect(1)
            .create_async()
            .await;
        let received_at = Arc::new(Mutex::new(None));
        let captured = Arc::clone(&received_at);
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        let event_client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap();
        let started_at = Instant::now();
        {
            let subscription = event_client.subscribe_deployments(move |_| {
                *captured.lock().unwrap() = Some(Instant::now());
            });
            tokio::pin!(subscription);
            tokio::time::timeout(Duration::from_secs(1), async {
                loop {
                    tokio::select! {
                        result = &mut subscription => panic!("subscription ended unexpectedly: {result:?}"),
                        _ = tokio::time::sleep(Duration::from_millis(10)) => {}
                    }
                    if received_at.lock().unwrap().is_some() {
                        break;
                    }
                }
            })
            .await
            .expect("subscription did not retry the missing token route");
        }

        let observed_at = received_at.lock().unwrap().unwrap();
        assert!(
            observed_at.duration_since(started_at) >= Duration::from_millis(200),
            "404 token route retried without backoff"
        );
        websocket.abort();
        let _ = websocket.await;
        missing_token_route.assert_async().await;
        token.assert_async().await;
        drop(missing_token_route);
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(event_client);
            drop(server);
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn atlas_slot_and_create_validate_their_receipts() {
        let mut server = mockito::Server::new_async().await;
        let slot_free = server
            .mock("GET", "/agents/deployments/atlas/slot")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"used": false, "deployment_id": null}).to_string())
            .create_async()
            .await;
        let slot_used = server
            .mock("GET", "/agents/deployments/atlas/slot")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"used": true, "deployment_id": "123e4567-e89b-12d3-a456-426614174000"})
                    .to_string(),
            )
            .create_async()
            .await;
        let slot_invalid = server
            .mock("GET", "/agents/deployments/atlas/slot")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"used": true, "deployment_id": "not-a-deployment"}).to_string())
            .create_async()
            .await;
        let create = server
            .mock("POST", "/agents/deployments/atlas")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "created": true,
                    "deployment": {"id": "123e4567-e89b-12d3-a456-426614174000", "state": "RUNNING"},
                })
                .to_string(),
            )
            .create_async()
            .await;
        let create_invalid = server
            .mock("POST", "/agents/deployments/atlas")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"created": true, "deployment": {"id": "  ", "state": "RUNNING"}})
                    .to_string(),
            )
            .create_async()
            .await;
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        let client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap();
        assert!(!client.is_atlas_slot_used().await.unwrap());
        assert!(client.is_atlas_slot_used().await.unwrap());
        let error = client
            .is_atlas_slot_used()
            .await
            .expect_err("a used flag without a canonical deployment id is invalid");
        assert!(
            format!("{error:?}").contains("Invalid Atlas slot response"),
            "{error:?}"
        );
        let result = client.create_atlas().await.unwrap();
        assert!(result.created);
        assert_eq!(result.deployment.id, "123e4567-e89b-12d3-a456-426614174000");
        assert_eq!(result.deployment.state, "RUNNING");
        let error = client
            .create_atlas()
            .await
            .expect_err("receipts without an identifying deployment are invalid");
        assert!(
            format!("{error:?}").contains("Invalid Atlas create response"),
            "{error:?}"
        );
        for mock in [slot_free, slot_used, slot_invalid, create, create_invalid] {
            mock.assert_async().await;
        }
        tokio::task::spawn_blocking(move || drop(server))
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn deployment_subscription_sends_auth_and_delivers_flat_transition() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/deployments", listener.local_addr().unwrap());
        let websocket = tokio::spawn(async move {
            let mut socket = accept_deployment_event_socket(&listener).await;
            socket
                .send(Message::Text(json!({"type": "ready"}).to_string().into()))
                .await
                .unwrap();
            socket
                .send(Message::Text(
                    json!({
                        "type": "deployment.transition",
                        "agent_id": "deployment-1",
                        "state": "RUNNING",
                        "reason": "start",
                        "error": null,
                        "message": "Agent is running",
                        "launch_epoch": 3
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_secs(1)).await;
            let _ = socket.close(None).await;
        });

        let mut server = Server::new_async().await;
        let token = server
            .mock("POST", "/agents/deployments/events/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"token": "event-token", "ws_url": ws_url}).to_string())
            .create_async()
            .await;
        let received = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&received);
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        let event_client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap();
        let result = tokio::time::timeout(
            Duration::from_millis(500),
            event_client.subscribe_deployments(move |event| {
                captured.lock().unwrap().push(event);
            }),
        )
        .await;

        assert!(result.is_err());
        websocket.await.unwrap();
        {
            let received = received.lock().unwrap();
            assert_eq!(received.len(), 1);
            let event = match &received[0] {
                DeploymentEvent::Transition(transition) => transition,
                other => panic!("expected transition, got {other:?}"),
            };
            assert_eq!(event.agent_id, "deployment-1");
            assert_eq!(event.reason.as_deref(), Some("start"));
            assert_eq!(event.error, None);
            assert_eq!(event.message.as_deref(), Some("Agent is running"));
            assert_eq!(event.launch_epoch, Some(3));
        }
        token.assert_async().await;
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(event_client);
            drop(server);
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn deployment_subscription_delivers_the_full_product_frame_family() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/deployments", listener.local_addr().unwrap());
        let websocket = tokio::spawn(async move {
            let mut socket =
                accept_event_socket(&listener, "token=event-token&roomChanges=1").await;
            socket
                .send(Message::Text(
                    json!({"type": "ready","roomChanges":1}).to_string().into(),
                ))
                .await
                .unwrap();
            let valid_meta = || {
                json!({
                    "reactions": {"unicode:👍": {
                        "count": 1,
                        "actorsComplete": true,
                        "actors": {"teams:user-1": {"isBot": false, "receipt": null}},
                    }},
                    "reactionSupport": "supported",
                    "reactionsComplete": false,
                    "reactionUpdatedAt": "2026-10-17T12:00:00.000002Z",
                })
            };
            let reaction_frame = |kind: &str, receipt: Value| {
                json!({
                    "type": kind,
                    "agent_id": "agent-1",
                    "session_id": "session-1",
                    "message_id": "message-1",
                    "seq": 1,
                    "target": {
                        "source": "telegram:chat", "account": "telegram:bot",
                        "workspace": null, "channel": "telegram:chat", "thread": null,
                        "message": "telegram:chat:message-1",
                    },
                    "actor": {"id": "telegram:bot:chat:user-2", "isBot": false},
                    "reaction": {"kind": "unicode", "value": "👍"},
                    "receipt": receipt,
                    "meta": valid_meta(),
                })
            };
            let frames = vec![
                // no-agent-id shapes must not hit the deployment-event bail path
                json!({"type": "runner.presence", "runner_id": "runner-7", "presence": "ready", "at": "2026-10-17T12:00:00.000001Z"}),
                json!({"type": "roomCreated", "room_id": "room-7", "session_id": "session-7", "title": "Ops"}),
                json!({"type": "roomReaction", "session_id": "session-1", "message_id": "message-1", "meta": valid_meta()}),
                reaction_frame("addReaction", Value::Null),
                reaction_frame("removeReaction", json!("opaque-receipt")),
                json!({"type":"roomTitleChanged","room_id":"11111111-2222-3333-4444-555555555555","title":"excluded"}),
                json!({"type":"roomTitleChanged","room_id":"11111111-2222-3333-4444-555555555555"}),
                json!({"type":"roomMessageCommitted","room_id":"11111111-2222-3333-4444-555555555555","session_id":"22222222-2222-3333-4444-555555555555","message_id":"native","seq":4}),
                json!({"type": "deployment.import_status", "agent_id": "agent-1", "status": "ok", "namespace": "prod-agent-example", "observed_at": "2026-10-17T12:00:00.000003Z"}),
                // unknown product frames and disqualified shapes never teardown
                json!({"type": "futureProductFrame", "hypothetical": true}),
                json!({"type": "deployment.transition", "agent_id": ""}),
                json!(42),
                json!({"type": "driver-activity", "data": {"any": "shape"}}),
            ];
            for frame in frames {
                socket
                    .send(Message::Text(frame.to_string().into()))
                    .await
                    .unwrap();
            }
            // all of the above must not have killed the subscription
            socket
                .send(Message::Text(
                    json!({"type": "deployment.transition", "agent_id": "deployment-1", "state": "RUNNING"})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(300)).await;
        });

        let mut server = Server::new_async().await;
        let token = server
            .mock("POST", "/agents/deployments/events/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"token": "event-token", "ws_url": ws_url}).to_string())
            .create_async()
            .await;
        let received = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&received);
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        let event_client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap();
        let until = tokio::time::Instant::now() + Duration::from_secs(5);
        let received = {
            let subscription = event_client.subscribe_room_changes(move |event| {
                if let Some(event) = event {
                    captured.lock().unwrap().push(event);
                }
                std::future::ready(Ok(()))
            });
            tokio::pin!(subscription);
            loop {
                if received.lock().unwrap().len() >= 9 {
                    break;
                }
                assert!(
                    tokio::time::Instant::now() < until,
                    "expected 9 delivered events, got {:?}: {:?}",
                    received.lock().unwrap().len(),
                    received
                        .lock()
                        .unwrap()
                        .iter()
                        .map(DeploymentEvent::event_type)
                        .collect::<Vec<_>>()
                );
                tokio::select! {
                    result = &mut subscription => panic!("subscription ended before all frames arrived: {result:?}"),
                    _ = tokio::time::sleep(Duration::from_millis(10)) => {}
                }
            }
            websocket.abort();
            received
        };
        let received = Arc::try_unwrap(received).unwrap().into_inner().unwrap();
        let presence = match &received[0] {
            DeploymentEvent::RunnerPresence(presence) => presence,
            other => panic!("expected runner presence, got {other:?}"),
        };
        assert_eq!(presence.runner_id, "runner-7");
        assert_eq!(presence.presence, "ready");
        let room = match &received[1] {
            DeploymentEvent::RoomCreated(room) => room,
            other => panic!("expected room created, got {other:?}"),
        };
        assert_eq!(room.room_id, "room-7");
        assert_eq!(room.session_id.as_deref(), Some("session-7"));
        let reaction = match &received[3] {
            DeploymentEvent::AddReaction(operation) => operation,
            other => panic!("expected add reaction, got {other:?}"),
        };
        assert_eq!(reaction.agent_id, "agent-1");
        assert_eq!(reaction.seq, 1);
        assert_eq!(reaction.receipt, None);
        assert_eq!(reaction.target.message, "telegram:chat:message-1");
        assert_eq!(reaction.actor.id, "telegram:bot:chat:user-2");
        assert_eq!(reaction.reaction.value, "👍");
        assert_eq!(reaction.meta.reactions["unicode:👍"].count, Some(1));
        let removed = match &received[4] {
            DeploymentEvent::RemoveReaction(operation) => operation,
            other => panic!("expected remove reaction, got {other:?}"),
        };
        assert_eq!(removed.receipt.as_deref(), Some("opaque-receipt"));
        assert_eq!(received[5].event_type(), "roomTitleChanged");
        assert_eq!(received[6].event_type(), "roomMessageCommitted");
        token.assert_async().await;
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(event_client);
            drop(server);
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn deployment_subscription_fails_explicitly_on_malformed_reaction_frames() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/deployments", listener.local_addr().unwrap());
        let websocket = tokio::spawn(async move {
            let mut socket = accept_deployment_event_socket(&listener).await;
            socket
                .send(Message::Text(json!({"type": "ready"}).to_string().into()))
                .await
                .unwrap();
            socket
                .send(Message::Text(
                    json!({
                        "type": "roomReaction",
                        "session_id": "session-1",
                        "message_id": "message-1",
                        "meta": {"reactions": {}, "unexpected": true},
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_secs(1)).await;
            let _ = socket.close(None).await;
        });

        let mut server = Server::new_async().await;
        let token = server
            .mock("POST", "/agents/deployments/events/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"token": "event-token", "ws_url": ws_url}).to_string())
            .create_async()
            .await;
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        let event_client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap();
        let outcome = {
            let subscription = event_client.subscribe_deployments(|_| {});
            tokio::pin!(subscription);
            tokio::time::timeout(Duration::from_secs(3), &mut subscription).await
        };
        match outcome {
            Ok(Err(HyperCliError::InvalidResponse(message))) => assert_eq!(
                message, "Invalid session reaction metadata",
                "stream errors carry the sibling-SDK boundary message"
            ),
            other => panic!("expected an explicit stream failure, got {other:?}"),
        }
        websocket.await.unwrap();
        token.assert_async().await;
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(event_client);
            drop(server);
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn deployment_subscription_clean_close_backs_off_before_reconnect() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/deployments", listener.local_addr().unwrap());
        let websocket = tokio::spawn(async move {
            for attempt in 0..2 {
                let mut socket = accept_deployment_event_socket(&listener).await;
                socket
                    .send(Message::Text(json!({"type": "ready"}).to_string().into()))
                    .await
                    .unwrap();
                if attempt == 0 {
                    socket.close(None).await.unwrap();
                    continue;
                }
                socket
                    .send(Message::Text(
                        json!({
                            "type": "deployment.transition",
                            "agent_id": "deployment-1",
                            "state": "RUNNING",
                            "launch_epoch": 3
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .unwrap();
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });

        let mut server = Server::new_async().await;
        let token = server
            .mock("POST", "/agents/deployments/events/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"token": "event-token", "ws_url": ws_url}).to_string())
            .expect(2)
            .create_async()
            .await;
        let received = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&received);
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        let event_client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap();
        {
            let started_at = Instant::now();
            let subscription = event_client.subscribe_deployments(move |event| {
                captured.lock().unwrap().push((event, Instant::now()));
            });
            tokio::pin!(subscription);

            tokio::time::timeout(Duration::from_secs(1), async {
                loop {
                    tokio::select! {
                        result = &mut subscription => panic!("subscription ended unexpectedly: {result:?}"),
                        _ = tokio::time::sleep(Duration::from_millis(10)) => {}
                    }
                    if !received.lock().unwrap().is_empty() {
                        break;
                    }
                }
            })
            .await
            .expect("subscription did not reconnect after clean close");

            let received = received.lock().unwrap();
            assert_eq!(received[0].0.event_type(), "deployment.transition");
            assert!(
                received[0].1.duration_since(started_at) >= Duration::from_millis(200),
                "clean close reconnected without backoff"
            );
        }
        websocket.abort();
        let _ = websocket.await;
        token.assert_async().await;
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(event_client);
            drop(server);
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn wait_deployment_state_answers_ping_without_disconnecting() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/deployments", listener.local_addr().unwrap());
        let websocket = tokio::spawn(async move {
            let mut socket = accept_deployment_event_socket(&listener).await;
            socket
                .send(Message::Text(json!({"type": "ready"}).to_string().into()))
                .await
                .unwrap();
            socket
                .send(Message::Ping(b"keepalive".to_vec().into()))
                .await
                .unwrap();
            let pong = tokio::time::timeout(Duration::from_secs(1), socket.next())
                .await
                .expect("client did not answer ping")
                .expect("client disconnected before pong")
                .unwrap();
            assert_eq!(pong, Message::Pong(b"keepalive".to_vec().into()));
            socket
                .send(Message::Text(
                    json!({
                        "type": "deployment.transition",
                        "agent_id": "deployment-1",
                        "state": "RUNNING",
                        "launch_epoch": 3
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
        });

        let mut server = Server::new_async().await;
        let initial_state = server
            .mock("GET", "/agents/deployments/deployment-1")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "deployment-1", "state": "STARTING"}).to_string())
            .expect(1)
            .create_async()
            .await;
        let running_state = server
            .mock("GET", "/agents/deployments/deployment-1")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "deployment-1", "state": "RUNNING"}).to_string())
            .create_async()
            .await;
        let token = server
            .mock("POST", "/agents/deployments/events/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"token": "event-token", "ws_url": ws_url}).to_string())
            .create_async()
            .await;
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        let event_client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap();

        assert_eq!(DEFAULT_HOSTNAME_SETTLE_DELAY, Duration::from_secs(15));
        let deployment = event_client
            .wait_deployment_running_settled(
                "deployment-1",
                Duration::from_secs(2),
                Some(Duration::ZERO),
            )
            .await
            .unwrap();

        assert_eq!(deployment.state, "RUNNING");
        websocket.await.unwrap();
        initial_state.assert_async().await;
        running_state.assert_async().await;
        token.assert_async().await;
        drop(initial_state);
        drop(running_state);
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(event_client);
            drop(server);
        })
        .await
        .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn wait_deployment_state_reconciles_when_transition_event_is_missed() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/deployments", listener.local_addr().unwrap());
        let (ready_tx, mut ready_rx) = tokio::sync::oneshot::channel();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let websocket = tokio::spawn(async move {
            let mut socket = accept_deployment_event_socket(&listener).await;
            socket
                .send(Message::Text(json!({"type": "ready"}).to_string().into()))
                .await
                .unwrap();
            socket.send(Message::Ping(Vec::new().into())).await.unwrap();
            assert_eq!(
                socket.next().await.unwrap().unwrap(),
                Message::Pong(Vec::new().into())
            );
            ready_tx.send(()).unwrap();
            done_rx.await.unwrap();
        });

        let mut server = Server::new_async().await;
        let initial_state = server
            .mock("GET", "/agents/deployments/deployment-1")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "deployment-1", "state": "STARTING"}).to_string())
            .expect(1)
            .create_async()
            .await;
        let token = server
            .mock("POST", "/agents/deployments/events/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"token": "event-token", "ws_url": ws_url}).to_string())
            .expect(1)
            .create_async()
            .await;
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        let event_client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap();

        let mut running_state = None;
        let clock_started = tokio::time::Instant::now();
        let deployment = {
            let deployment = event_client.wait_deployment_state_with_poll_interval(
                "deployment-1",
                &["RUNNING"],
                &["STOPPED", "FAILED"],
                Duration::from_secs(1),
                Duration::from_millis(20),
            );
            tokio::pin!(deployment);
            let started = Instant::now();
            loop {
                tokio::select! {
                    result = &mut deployment => break result.unwrap(),
                    ready = &mut ready_rx, if running_state.is_none() => {
                        ready.unwrap();
                        running_state = Some(server
                            .mock("GET", "/agents/deployments/deployment-1")
                            .match_header("authorization", "Bearer test-credential")
                            .with_status(200)
                            .with_header("content-type", "application/json")
                            .with_body(json!({"id": "deployment-1", "state": "RUNNING"}).to_string())
                            .expect(1)
                            .create_async()
                            .await);
                        // Reconcile only after the client is reading the socket. No
                        // deployment.transition is sent: REST must discover RUNNING.
                        tokio::time::advance(Duration::from_millis(20)).await;
                    }
                    // Keep Tokio from auto-advancing the paused clock during I/O.
                    _ = tokio::task::yield_now() => {
                        assert!(started.elapsed() < Duration::from_secs(1), "reconciliation stalled");
                    }
                }
            }
        };
        // Success must come from reconciliation, not the timeout's final REST read.
        assert_eq!(clock_started.elapsed(), Duration::from_millis(20));
        tokio::time::resume();

        assert_eq!(deployment.state, "RUNNING");
        done_tx.send(()).unwrap();
        websocket.await.unwrap();
        initial_state.assert_async().await;
        let running_state = running_state.unwrap();
        running_state.assert_async().await;
        token.assert_async().await;
        drop(initial_state);
        drop(running_state);
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(event_client);
            drop(server);
        })
        .await
        .unwrap();
    }

    async fn assert_wait_deployment_running_fails_promptly_from_state(
        state: &'static str,
        message: &'static str,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/deployments", listener.local_addr().unwrap());
        let websocket = tokio::spawn(async move {
            let mut socket = accept_deployment_event_socket(&listener).await;
            socket
                .send(Message::Text(json!({"type": "ready"}).to_string().into()))
                .await
                .unwrap();
        });
        let mut server = Server::new_async().await;
        let stopped = server
            .mock("GET", "/agents/deployments/deployment-1")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "deployment-1",
                    "state": state,
                    "message": message
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;
        let token = server
            .mock("POST", "/agents/deployments/events/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"token": "event-token", "ws_url": ws_url}).to_string())
            .expect(1)
            .create_async()
            .await;
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        let event_client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap();

        let error = event_client
            .wait_deployment_running("deployment-1", Duration::from_secs(1))
            .await
            .unwrap_err();

        assert!(error.to_string().contains(&format!("entered {state}")));
        websocket.abort();
        stopped.assert_async().await;
        assert!(!token.matched_async().await);
        drop(stopped);
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(event_client);
            drop(server);
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn wait_deployment_running_fails_promptly_when_already_stopped() {
        assert_wait_deployment_running_fails_promptly_from_state(
            "STOPPED",
            "Runtime stopped before becoming ready",
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn wait_deployment_running_fails_promptly_when_no_namespace() {
        assert_wait_deployment_running_fails_promptly_from_state(
            "NO_NAMESPACE",
            "Workspace namespace never became ready",
        )
        .await;
    }

    #[test]
    fn confirmed_wait_rechecks_failure_and_validates_each_observation() {
        let rt = runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        for (states, expected) in [
            (
                &["STOPPED", "STARTING", "STOPPED", "FAILED", "running"][..],
                "running",
            ),
            (&["STOPPED", "stopped"], "stopped"),
            (&["STARTING", "wrong"], "invalid"),
            (&["FAILED", " "], "invalid"),
        ] {
            let mut server = Server::new();
            // Reconciliation can win before the event token request reaches the server.
            let _token = server
                .mock("POST", "/agents/deployments/events/token")
                .with_status(503)
                .create();
            let reads: Vec<_> = states
                .iter()
                .map(|&state| {
                    let row = if state == "wrong" {
                        json!({"id":"other","state":"RUNNING"})
                    } else {
                        json!({"id":"a","state":state})
                    };
                    server
                        .mock("GET", "/agents/deployments/a")
                        .with_body(row.to_string())
                        .expect(1)
                        .create()
                })
                .collect();
            let result = rt.block_on(client(&server).wait_deployment_state_confirmed(
                "a",
                "RUNNING",
                &["STOPPED", "FAILED"],
                Duration::from_secs(3),
                Duration::from_millis(50),
            ));
            match result {
                Ok(DeploymentWaitOutcome::Matched(row)) => assert_eq!(row.state, expected),
                Ok(DeploymentWaitOutcome::Failed(state)) => assert_eq!(state, expected),
                Err(HyperCliError::InvalidResponse(_)) => assert_eq!(expected, "invalid"),
                other => panic!("unexpected outcome {other:?}"),
            }
            for read in reads {
                read.assert();
            }
        }
    }

    #[test]
    fn confirmed_wait_final_observation_is_authoritative() {
        let rt = runtime::Builder::new_current_thread()
            .enable_all()
            .start_paused(true)
            .build()
            .unwrap();
        for state in ["RUNNING", "FAILED", "STARTING", "wrong", " ", "stalled"] {
            let mut server = Server::new();
            let token = server
                .mock("POST", "/agents/deployments/events/token")
                .with_status(503)
                .expect(1)
                .create();
            let first = server
                .mock("GET", "/agents/deployments/a")
                .with_body(if state == "stalled" {
                    r#"{"id":"a","state":"STARTING"}"#
                } else {
                    r#"{"id":"a","state":"CREATING"}"#
                })
                .expect(1)
                .create();
            let (entered, observed) = std::sync::mpsc::channel();
            let (release, stalled) = std::sync::mpsc::channel();
            let last = server.mock("GET", "/agents/deployments/a");
            let last = if state == "stalled" {
                stalled_deployment_read(last, entered, stalled)
            } else {
                last.with_body(
                    json!({"id":if state=="wrong" {"b"} else {"a"}, "state":state}).to_string(),
                )
            }
            .expect(1)
            .create();
            let client = client(&server);
            let wait = client.wait_deployment_state_confirmed(
                "a",
                "RUNNING",
                &["FAILED"],
                Duration::from_millis(100),
                Duration::from_secs(1),
            );
            let result = rt.block_on(async {
                tokio::pin!(wait);
                let start = Instant::now();
                let mut polled = false;
                loop {
                    // Keep real loopback I/O from auto-advancing the paused clock.
                    tokio::select! {
                        result = &mut wait => {
                            assert!(polled, "wait completed before the polling deadline");
                            assert_ne!(state, "stalled", "final read did not stall");
                            break result;
                        }
                        _ = tokio::task::yield_now() => {
                            assert!(start.elapsed() < Duration::from_secs(10), "wait stalled");
                            // The token request proves the first state was processed.
                            if !polled && token.matched_async().await {
                                polled = true;
                                tokio::time::advance(Duration::from_millis(180)).await;
                            }
                            if observed.try_recv().is_ok() {
                                assert!(polled);
                                // Only now may Tokio advance to the final deadline.
                                break wait.await;
                            }
                        }
                    }
                }
            });
            let _ = release.send(());
            match result {
                Ok(DeploymentWaitOutcome::Matched(_)) => assert_eq!(state, "RUNNING"),
                Ok(DeploymentWaitOutcome::Failed(s)) => assert_eq!(s, "FAILED"),
                Ok(DeploymentWaitOutcome::Deadline { last_state }) => {
                    assert!(matches!(state, "STARTING" | "stalled"));
                    assert_eq!(last_state.as_deref(), Some("STARTING"))
                }
                Err(HyperCliError::InvalidResponse(_)) => assert!(matches!(state, "wrong" | " ")),
                other => panic!("unexpected outcome {other:?}"),
            }
            first.assert();
            token.assert();
            last.assert();
        }
    }

    fn stalled_deployment_read(
        mock: mockito::Mock,
        entered: std::sync::mpsc::Sender<()>,
        stalled: std::sync::mpsc::Receiver<()>,
    ) -> mockito::Mock {
        let stalled = Mutex::new(stalled);
        mock.with_chunked_body(move |writer| {
            entered.send(()).unwrap();
            let _ = stalled
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(10));
            writer.write_all(br#"{"id":"a","state":"RUNNING"}"#)
        })
    }

    #[test]
    fn confirmed_wait_caps_stalled_final_read() {
        let mut server = Server::new();
        let (entered, observed) = std::sync::mpsc::channel();
        let (release, stalled) = std::sync::mpsc::channel();
        let last = stalled_deployment_read(
            server.mock("GET", "/agents/deployments/a"),
            entered,
            stalled,
        )
        .expect(1)
        .create();
        let rt = runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let client = client(&server);
        let start = Instant::now();
        let result = rt.block_on(client.wait_deployment_state_confirmed(
            "a",
            "RUNNING",
            &[],
            Duration::ZERO,
            Duration::from_secs(1),
        ));
        let elapsed = start.elapsed();
        observed.try_recv().expect("final read never stalled");
        release.send(()).unwrap();
        assert!((Duration::from_secs(5)..Duration::from_secs(7)).contains(&elapsed));
        assert!(matches!(
            result,
            Ok(DeploymentWaitOutcome::Deadline { last_state: None })
        ));
        last.assert();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn wait_deployment_state_reconciles_when_event_subscription_is_unavailable() {
        let mut server = Server::new_async().await;
        let unavailable = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let observed_unavailable = Arc::clone(&unavailable);
        let states = server
            .mock("GET", "/agents/deployments/deployment-1")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_chunked_body(move |writer| {
                // Success must follow the actual event-endpoint failure, not
                // race it on the second REST poll under a busy CI executor.
                let state = if observed_unavailable.load(std::sync::atomic::Ordering::Acquire) {
                    "RUNNING"
                } else {
                    "STARTING"
                };
                writer.write_all(
                    json!({"id": "deployment-1", "state": state})
                        .to_string()
                        .as_bytes(),
                )
            })
            .expect_at_least(2)
            .create_async()
            .await;
        let token = server
            .mock("POST", "/agents/deployments/events/token")
            .with_status_code_from_request(move |_| {
                // The client rejects 503 from headers without consuming its body.
                // Record receipt before returning those headers, independently
                // of whether the client ever consumes the error body.
                unavailable.store(true, std::sync::atomic::Ordering::Release);
                503
            })
            .with_header("content-type", "application/json")
            .with_body(json!({"detail": "events unavailable"}).to_string())
            .expect(1)
            .create_async()
            .await;
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        let event_client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap();

        let deployment = event_client
            .wait_deployment_state_with_poll_interval(
                "deployment-1",
                &["RUNNING"],
                &["STOPPED", "FAILED"],
                Duration::from_secs(10),
                // This case exercises a completed 503 response, not cancellation
                // of an in-flight subscription by the reconciliation timer.
                // Keep reconciliation beyond the test deadline; the 503 retry
                // path itself must perform the REST read that observes RUNNING.
                Duration::from_secs(60),
            )
            .await
            .unwrap();

        assert_eq!(deployment.state, "RUNNING");
        states.assert_async().await;
        token.assert_async().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn wait_deployment_state_accepts_every_canonical_transitional_state() {
        for state in ["CREATING", "STARTING", "RESTORING", "STOPPING", "ARCHIVING"] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let ws_url = format!("ws://{}/ws/deployments", listener.local_addr().unwrap());
            let websocket = tokio::spawn(async move {
                let mut socket = accept_deployment_event_socket(&listener).await;
                socket
                    .send(Message::Text(json!({"type": "ready"}).to_string().into()))
                    .await
                    .unwrap();
            });
            let mut server = Server::new_async().await;
            let observed = server
                .mock("GET", "/agents/deployments/deployment-1")
                .match_header("authorization", "Bearer test-credential")
                .with_status(200)
                .with_header("content-type", "application/json")
                .with_body(json!({"id": "deployment-1", "state": state}).to_string())
                .expect(1)
                .create_async()
                .await;
            let token = server
                .mock("POST", "/agents/deployments/events/token")
                .match_header("authorization", "Bearer test-credential")
                .with_status(200)
                .with_header("content-type", "application/json")
                .with_body(json!({"token": "event-token", "ws_url": ws_url}).to_string())
                .expect(1)
                .create_async()
                .await;
            let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
            let event_client = tokio::task::spawn_blocking(move || {
                HyperCliClient::new(ClientConfig {
                    api_base,
                    api_key: SecretString::from("test-credential"),
                    trace_file: None,
                    timeout: None,
                })
                .unwrap()
            })
            .await
            .unwrap();

            let deployment = event_client
                .wait_deployment_state(
                    "deployment-1",
                    &[state],
                    &["STOPPED", "FAILED"],
                    Duration::from_secs(1),
                )
                .await
                .unwrap();

            assert_eq!(deployment.state, state);
            websocket.abort();
            observed.assert_async().await;
            assert!(!token.matched_async().await);
            drop(observed);
            drop(token);
            tokio::task::spawn_blocking(move || {
                drop(event_client);
                drop(server);
            })
            .await
            .unwrap();
        }
    }

    #[test]
    fn deployment_wire_requires_exactly_one_sync_selector() {
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Codex);
        let defaulted = deployment_request_body(&request).unwrap();
        assert_eq!(defaulted["sync_exclude"], serde_json::json!([]));

        request.sync_exclude = Some(Vec::new());
        let without_root = deployment_request_body(&request).unwrap();
        assert!(without_root.get("sync_enabled").is_none());
        assert_eq!(without_root["sync_exclude"], serde_json::json!([]));

        request.sync_root = Some("/home/node".to_owned());
        request.sync_include = Some(vec![".codex".to_owned()]);
        assert!(matches!(
            deployment_request_body(&request),
            Err(HyperCliError::InvalidResponse(message))
                if message.contains("cannot carry both")
        ));

        request.sync_include = None;
        request.sync_exclude = Some(vec!["tmp/**".to_owned()]);
        let excluded = deployment_request_body(&request).unwrap();
        assert!(excluded.get("sync_include").is_none());
        assert_eq!(excluded["sync_exclude"], serde_json::json!(["tmp/**"]));

        request.sync_exclude = None;
        request.sync_include = Some(Vec::new());
        assert!(matches!(
            deployment_request_body(&request),
            Err(HyperCliError::InvalidResponse(message))
                if message.contains("sync_include must contain")
        ));

        request.sync_include = None;
        request.sync_exclude = Some(vec!["**".to_owned()]);
        assert!(matches!(
            deployment_request_body(&request),
            Err(HyperCliError::InvalidResponse(message))
                if message.contains("exclude the entire sync root")
        ));
        request.sync_exclude = Some(vec!["*".to_owned()]);
        assert!(matches!(
            deployment_request_body(&request),
            Err(HyperCliError::InvalidResponse(message))
                if message.contains("exclude the entire sync root")
        ));

        assert_eq!(
            serde_json::to_value(StartDeploymentRequest::new()).unwrap(),
            json!({})
        );
    }

    #[test]
    fn buzz_create_mints_bridge_url_from_configured_base() {
        let mut server = Server::new();
        // The client's custom agents base derives the tunnel URL: /agents
        // stripped, scheme swapped to ws(s), /ws appended.
        let expected_ws = format!("{}/ws", server.url().replace("http", "ws"));
        let create = server
            .mock("POST", "/agents/deployments")
            .match_body(Matcher::PartialJson(json!({
                "env": {"HYPER_ACP_WS_URL": expected_ws}
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"id":"deployment-1","runtime":"opencode","state":"creating"}"#)
            .create();

        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        crate::BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test")
            .apply_to(&mut request)
            .unwrap();
        client(&server).create_deployment(&request).unwrap();

        create.assert();
    }

    #[test]
    fn additional_mcp_selections_use_existing_launch_env() {
        let stdio = json!({"name":"stdio", "command":"/bin/tool", "args":["a:b"], "env":[]});
        let http = json!({"name":"http", "type":"http", "url":"https://example.test/mcp", "headers":[{"name":"Authorization", "value":"Bearer explicit"}]});
        let env = crate::build_additional_mcp_env(&[
            std::slice::from_ref(&stdio),
            std::slice::from_ref(&http),
        ]);
        assert_eq!(
            serde_json::from_str::<Value>(&env["HYPER_ADDITIONAL_MCP_SERVERS"]).unwrap(),
            json!([stdio, http])
        );
        let mut server = Server::new();
        let create = server
            .mock("POST", "/agents/deployments")
            .match_body(Matcher::PartialJson(json!({"env":env})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"id":"deployment-1","runtime":"opencode","state":"creating"}"#)
            .create();
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        request.env.extend(env);
        client(&server).create_deployment(&request).unwrap();
        create.assert();
        assert_eq!(
            crate::build_additional_mcp_env(&[])["HYPER_ADDITIONAL_MCP_SERVERS"],
            "[]"
        );
    }

    #[test]
    fn bridge_env_mints_only_for_buzz_tagged_requests() {
        let api_base = Url::parse("https://api.dev.hypercli.com/agents").unwrap();

        let mut buzz = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        crate::BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test")
            .apply_to(&mut buzz)
            .unwrap();
        let mut buzz_body = deployment_request_body(&buzz).unwrap();
        mint_buzz_bridge_env(&buzz, &mut buzz_body, &api_base).unwrap();
        assert_eq!(
            buzz_body["env"]["HYPER_ACP_WS_URL"],
            json!(crate::DEV_HYPER_ACP_WS_URL)
        );

        let generic = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        let mut generic_body = deployment_request_body(&generic).unwrap();
        mint_buzz_bridge_env(&generic, &mut generic_body, &api_base).unwrap();
        assert!(generic_body["env"].get("HYPER_ACP_WS_URL").is_none());
    }

    #[test]
    fn deployment_wire_rejects_the_uid_t_sentinel() {
        let mut create = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        create.sync_exclude = Some(Vec::new());
        create.sync_uid = Some(4_294_967_294);
        assert_eq!(
            deployment_request_body(&create).unwrap()["sync_uid"],
            4_294_967_294u64
        );

        create.sync_uid = Some(u32::MAX);
        assert!(matches!(
            deployment_request_body(&create),
            Err(HyperCliError::InvalidResponse(message))
                if message.contains("sync_uid")
        ));
    }

    #[test]
    fn create_uses_flat_typed_launch_contract_and_bearer_auth() {
        let mut server = Server::new();
        let mock = server
            .mock("POST", "/agents/deployments")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::PartialJsonString(
                serde_json::json!({
                    "runtime": "opencode",
                    "size": "small",
                    "secrets": {"BUZZ_PRIVATE_KEY": "nsec-secret"},
                    "sync_root": "/home/node"
                })
                .to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "name": "buzz-agent",
                    "runtime": "opencode",
                    "state": "CREATING"
                })
                .to_string(),
            )
            .create();
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        request.size = Some(AgentSize::Small);
        request
            .secrets
            .insert("BUZZ_PRIVATE_KEY".to_owned(), "nsec-secret".to_owned());
        request.sync_root = Some("/home/node".to_owned());
        request.sync_exclude = Some(Vec::new());
        let created = client(&server).create_deployment(&request).unwrap();

        assert_eq!(created.id, "deployment-1");
        assert_eq!(created.runtime, Some(ManagedRuntime::Opencode));
        assert_eq!(created.state, "CREATING");
        mock.assert();
    }

    #[test]
    fn list_filters_by_deterministic_handle() {
        let mut server = Server::new();
        let mock = server
            .mock("GET", "/agents/deployments")
            .match_header("authorization", "Bearer test-credential")
            .match_query(Matcher::UrlEncoded("handle".into(), "buzz-abc123".into()))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "items": [{
                        "id": "deployment-1",
                        "handle": "buzz-abc123",
                        "runtime": "opencode",
                        "state": "running",
                        "tags": ["app=buzz", "buzz_agent=public-key"]
                    }],
                    "total_agents": 1,
                    "max_agents_per_account": 10,
                    "running_agents": 1,
                    "slots": {"large": {"granted": 3, "used": 1, "available": 2}},
                    "agent_slots": [{
                        "id": "slot-1",
                        "entitlement_id": "ent-1",
                        "plan_id": "pro",
                        "size": "large",
                        "agent_id": "deployment-1",
                        "occupied": true,
                        "expires_at": "2026-09-01T00:00:00Z"
                    }],
                    "pooled_tpd": 100000000
                })
                .to_string(),
            )
            .create();

        let capacity = client(&server)
            .list_deployments_by_handle_with_capacity("buzz-abc123")
            .unwrap();
        assert_eq!(capacity.items.len(), 1);
        assert_eq!(capacity.items[0].id, "deployment-1");
        assert!(capacity.items[0].is_buzz_managed());
        assert_eq!(capacity.max_agents_per_account, 10);
        assert_eq!(capacity.slots["large"].available, 2);
        assert_eq!(capacity.agent_slots[0].plan_id, "pro");
        assert_eq!(capacity.pooled_tpd, 100_000_000);
        mock.assert();
    }

    #[test]
    fn list_forwards_every_supported_deployment_filter() {
        let mut server = Server::new();
        let mock = server
            .mock("GET", "/agents/deployments")
            .match_header("authorization", "Bearer test-credential")
            .match_query(Matcher::AllOf(vec![
                Matcher::UrlEncoded("state".into(), "STOPPED".into()),
                Matcher::UrlEncoded("handle".into(), "relay-smoke".into()),
                Matcher::UrlEncoded("name".into(), "relay-agent".into()),
                Matcher::UrlEncoded("q".into(), "agent-id-prefix".into()),
                Matcher::UrlEncoded("include_deleted".into(), "true".into()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"items": []}"#)
            .create();

        let deployments = client(&server)
            .list_deployments_filtered(&DeploymentListFilters {
                state: Some("STOPPED".into()),
                handle: Some("relay-smoke".into()),
                name: Some("relay-agent".into()),
                query: Some("agent-id-prefix".into()),
                include_deleted: Some(true),
            })
            .unwrap();

        assert!(deployments.is_empty());
        mock.assert();
    }

    #[test]
    fn plan_and_entitlement_models_keep_plan_ids_open_and_slots_typed() {
        let mut server = Server::new();
        let plans = server
            .mock("GET", "/agents/plans")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"plans":[{"id":"solo","name":"Solo","price":39,"agents":1}]}"#)
            .create();
        let entitlements = server
            .mock("GET", "/agents/entitlements")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "effective_plan_id": "historical-plan",
                    "active_entitlement_count": 1,
                    "slot_inventory": {"medium": {"granted": 3, "used": 1, "available": 2}},
                    "agent_slots": [{
                        "id": "slot-1",
                        "entitlement_id": "ent-1",
                        "plan_id": "team",
                        "size": "medium",
                        "agent_id": null,
                        "occupied": false
                    }]
                })
                .to_string(),
            )
            .create();

        let client = client(&server);
        let catalog = client.plans().unwrap();
        assert_eq!(
            catalog[0].canonical_id(),
            Some(crate::HyperAgentCanonicalPlanId::Solo)
        );
        let summary = client.entitlements_summary().unwrap();
        assert_eq!(summary.effective_plan_id, "historical-plan");
        assert_eq!(summary.agent_slots[0].size, AgentSize::Medium);
        assert!(summary.has_active_plan());
        plans.assert();
        entitlements.assert();
    }

    #[test]
    fn subscription_summary_treats_direct_entitlement_as_an_active_plan() {
        let mut server = Server::new();
        let summary = server
            .mock("GET", "/agents/subscriptions/summary")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "effective_plan_id": "team",
                    "active_subscription_count": 0,
                    "active_entitlement_count": 1,
                    "slot_inventory": {"medium": {"granted": 3, "used": 0, "available": 3}},
                    "agent_slots": [{
                        "id": "slot-activation-code",
                        "entitlement_id": "ent-activation-code",
                        "plan_id": "team",
                        "size": "medium",
                        "agent_id": null,
                        "occupied": false
                    }]
                })
                .to_string(),
            )
            .create();

        let entitlements = client(&server).subscription_summary().unwrap();
        assert_eq!(entitlements.active_subscription_count, 0);
        assert_eq!(entitlements.active_entitlement_count, 1);
        assert_eq!(entitlements.agent_slots[0].size, AgentSize::Medium);
        assert!(entitlements.has_active_plan());
        summary.assert();
    }

    #[test]
    fn get_fetches_one_deployment_by_id() {
        let mut server = Server::new();
        let mock = server
            .mock("GET", "/agents/deployments/deployment-1")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "handle": "buzz-abc123",
                    "runtime": "opencode",
                    "state": "restoring"
                })
                .to_string(),
            )
            .create();

        let deployment = client(&server).get_deployment("deployment-1").unwrap();
        assert_eq!(deployment.id, "deployment-1");
        assert_eq!(deployment.state, "restoring");
        mock.assert();
    }

    #[test]
    fn environment_and_secret_reads_use_narrow_authenticated_routes() {
        let mut server = Server::new();
        let env = server
            .mock("GET", "/agents/deployments/deployment-1/env")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": "deployment-1",
                    "env": {"EDITOR": "nvim"},
                    "launch_epoch": 4
                })
                .to_string(),
            )
            .create();
        let names = server
            .mock("GET", "/agents/deployments/deployment-1/secrets")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": "deployment-1",
                    "names": ["EXAMPLE_SECRET"],
                    "launch_epoch": 4
                })
                .to_string(),
            )
            .create();
        let secret = server
            .mock(
                "GET",
                "/agents/deployments/deployment-1/secrets/EXAMPLE_SECRET",
            )
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": "deployment-1",
                    "key": "EXAMPLE_SECRET",
                    "value": "stable-token",
                    "launch_epoch": 4
                })
                .to_string(),
            )
            .create();

        let client = client(&server);
        assert_eq!(
            client.deployment_env("deployment-1").unwrap().env["EDITOR"],
            "nvim"
        );
        assert_eq!(
            client
                .deployment_secret_names("deployment-1")
                .unwrap()
                .names,
            vec!["EXAMPLE_SECRET"]
        );
        let revealed = client
            .deployment_secret("deployment-1", "EXAMPLE_SECRET")
            .unwrap();
        assert_eq!(revealed.value, "stable-token");
        assert_eq!(revealed.launch_epoch, 4);
        env.assert();
        names.assert();
        secret.assert();
    }

    #[test]
    fn get_trace_records_only_sanitized_request_metadata() {
        let mut server = Server::new();
        let temp = tempfile::tempdir().unwrap();
        let trace_file = temp.path().join("logs/http.jsonl");
        let mock = server
            .mock("GET", "/agents/deployments/deployment-1")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_header("x-request-id", "request-123")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "opencode",
                    "state": "running"
                })
                .to_string(),
            )
            .create();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-credential"),
            trace_file: Some(trace_file.clone()),
            timeout: None,
        })
        .unwrap();

        client.get_deployment("deployment-1").unwrap();

        let trace = fs::read_to_string(trace_file).unwrap();
        assert!(trace.contains(r#""operation":"get_deployment""#));
        assert!(trace.contains(r#""method":"GET""#));
        assert!(trace.contains(r#""status":200"#));
        assert!(trace.contains(r#""x-request-id":"request-123""#));
        assert!(!trace.contains("test-credential"));
        mock.assert();
    }

    #[test]
    fn stop_posts_to_deployment_stop_endpoint() {
        let mut server = Server::new();
        let mock = server
            .mock("POST", "/agents/deployments/deployment-1/stop")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "opencode",
                    "state": "stopping"
                })
                .to_string(),
            )
            .create();

        let stopped = client(&server)
            .stop_deployment("deployment-1", &LifecycleActionRequest::new())
            .unwrap();
        assert_eq!(stopped.id, "deployment-1");
        assert_eq!(stopped.state, "stopping");
        mock.assert();
    }

    #[test]
    fn archive_posts_bodyless_and_decodes_archiving() {
        let mut server = Server::new();
        let mock = server
            .mock("POST", "/agents/deployments/deployment-1/archive")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::Missing)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "ARCHIVING"
                })
                .to_string(),
            )
            .create();

        let archived = client(&server)
            .archive_deployment("deployment-1", &LifecycleActionRequest::new())
            .unwrap();
        assert_eq!(archived.id, "deployment-1");
        assert_eq!(archived.state, "ARCHIVING");
        mock.assert();
    }

    #[test]
    fn restore_posts_bodyless_and_decodes_restoring() {
        let mut server = Server::new();
        let mock = server
            .mock("POST", "/agents/deployments/deployment-1/restore")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::Missing)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "RESTORING"
                })
                .to_string(),
            )
            .create();

        let restored = client(&server)
            .restore_deployment("deployment-1", &LifecycleActionRequest::new())
            .unwrap();
        assert_eq!(restored.id, "deployment-1");
        assert_eq!(restored.state, "RESTORING");
        mock.assert();
    }

    #[test]
    fn delete_confirms_only_matching_non_preview_receipts() {
        use serde_json::json;
        let timestamp = "2026-12-23T15:57:54.492742+00:00";
        for (body, dry_run, confirmed) in [
            (
                json!({"id":"a","state":"DELETED","deleted_at":timestamp}),
                false,
                true,
            ),
            (
                json!({"id":"a","state":"STOPPED","dry_run":false,"deleted_at":timestamp}),
                false,
                true,
            ),
            (json!({"id":"a","ok":true}), false, true),
            (
                json!({"id":"a","ok":false,"deleted_at":timestamp}),
                false,
                false,
            ),
            (
                json!({"id":"a","dry_run":true,"ok":true,"deleted_at":timestamp}),
                false,
                false,
            ),
            (json!({"id":"a","deleted_at":timestamp}), true, false),
            (json!({"id":"b","ok":true}), false, false),
            (json!({"id":"b","deleted_at":timestamp}), false, false),
            (
                json!({"id":"a","deleted_at":"2026-02-30T12:00:00Z"}),
                false,
                false,
            ),
            (json!({"id":"a","deleted_at":null}), false, false),
            (json!({"id":"a"}), false, false),
        ] {
            let mut server = Server::new();
            let mock = server
                .mock("DELETE", "/agents/deployments/a")
                .with_body(body.to_string())
                .expect(1)
                .create();
            let mut options = LifecycleActionRequest::new();
            options.dry_run = dry_run;
            let receipt = client(&server).delete_deployment("a", &options).unwrap();
            assert_eq!(receipt.ok, confirmed, "{body}, dry_run={dry_run}");
            assert_eq!(receipt.id, body["id"]);
            assert_eq!(receipt.deleted_at.as_deref(), body["deleted_at"].as_str());
            mock.assert();
        }
    }

    #[test]
    fn delete_uses_deployment_endpoint_and_decodes_tombstone() {
        let mut server = Server::new();
        let mock = server
            .mock("DELETE", "/agents/deployments/deployment-1")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::Missing)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "ok": true,
                    "id": "deployment-1",
                    "deleted_at": "2026-08-05T06:00:00Z"
                })
                .to_string(),
            )
            .create();

        let deleted = client(&server)
            .delete_deployment("deployment-1", &LifecycleActionRequest::new())
            .unwrap();
        assert!(deleted.ok);
        assert_eq!(deleted.id, "deployment-1");
        assert_eq!(deleted.deleted_at.as_deref(), Some("2026-08-05T06:00:00Z"));
        mock.assert();
    }

    #[test]
    fn stop_posts_dry_run_body_when_requested() {
        let mut server = Server::new();
        let mock = server
            .mock("POST", "/agents/deployments/deployment-1/stop")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::JsonString(
                serde_json::json!({"dry_run": true}).to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "RUNNING"
                })
                .to_string(),
            )
            .create();

        let mut options = LifecycleActionRequest::new();
        options.dry_run = true;
        let current = client(&server)
            .stop_deployment("deployment-1", &options)
            .unwrap();
        assert_eq!(current.id, "deployment-1");
        assert_eq!(current.state, "RUNNING");
        mock.assert();
    }

    #[test]
    fn archive_posts_dry_run_body_when_requested() {
        let mut server = Server::new();
        let mock = server
            .mock("POST", "/agents/deployments/deployment-1/archive")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::JsonString(
                serde_json::json!({"dry_run": true}).to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "STOPPED"
                })
                .to_string(),
            )
            .create();

        let mut options = LifecycleActionRequest::new();
        options.dry_run = true;
        let current = client(&server)
            .archive_deployment("deployment-1", &options)
            .unwrap();
        assert_eq!(current.id, "deployment-1");
        assert_eq!(current.state, "STOPPED");
        mock.assert();
    }

    #[test]
    fn restore_posts_dry_run_body_when_requested() {
        let mut server = Server::new();
        let mock = server
            .mock("POST", "/agents/deployments/deployment-1/restore")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::JsonString(
                serde_json::json!({"dry_run": true}).to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "ARCHIVED"
                })
                .to_string(),
            )
            .create();

        let mut options = LifecycleActionRequest::new();
        options.dry_run = true;
        let current = client(&server)
            .restore_deployment("deployment-1", &options)
            .unwrap();
        assert_eq!(current.id, "deployment-1");
        assert_eq!(current.state, "ARCHIVED");
        mock.assert();
    }

    #[test]
    fn delete_sends_dry_run_body_when_requested() {
        let mut server = Server::new();
        let mock = server
            .mock("DELETE", "/agents/deployments/deployment-1")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::JsonString(
                serde_json::json!({"dry_run": true}).to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "STOPPED"
                })
                .to_string(),
            )
            .create();

        let mut options = LifecycleActionRequest::new();
        options.dry_run = true;
        let preview = client(&server)
            .delete_deployment("deployment-1", &options)
            .unwrap();
        assert!(!preview.ok);
        assert_eq!(preview.id, "deployment-1");
        assert_eq!(preview.deleted_at, None);
        mock.assert();
    }

    #[test]
    fn start_posts_start_options_without_launch_config() {
        let mut server = Server::new();
        let mut request = complete_start();
        request.dry_run = true;
        let mock = server
            .mock("POST", "/agents/deployments/deployment-1/start")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::JsonString(
                serde_json::json!({"dry_run": true}).to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "STARTING"
                })
                .to_string(),
            )
            .create();

        let deployment = client(&server)
            .start_deployment("deployment-1", &request)
            .unwrap();

        assert_eq!(deployment.state, "STARTING");
        mock.assert();
    }

    #[test]
    fn lifecycle_transition_api_matrix_has_no_implicit_calls() {
        let mut server = Server::new();
        let create = server
            .mock("POST", "/agents/deployments")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::PartialJsonString(
                serde_json::json!({"runtime": "openclaw", "dry_run": false}).to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "CREATING"
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let start = server
            .mock("POST", "/agents/deployments/deployment-1/start")
            .match_body(Matcher::Missing)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "STARTING"
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let stop = server
            .mock("POST", "/agents/deployments/deployment-1/stop")
            .match_body(Matcher::Missing)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "STOPPING"
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let archive = server
            .mock("POST", "/agents/deployments/deployment-1/archive")
            .match_body(Matcher::Missing)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "ARCHIVING"
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let restore = server
            .mock("POST", "/agents/deployments/deployment-1/restore")
            .match_body(Matcher::Missing)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "runtime": "openclaw",
                    "state": "RESTORING"
                })
                .to_string(),
            )
            .expect(1)
            .create();

        let client = client(&server);
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Openclaw);
        request.sync_exclude = Some(Vec::new());
        assert_eq!(
            client.create_deployment(&request).unwrap().state,
            "CREATING"
        );
        assert_eq!(
            client
                .start_deployment("deployment-1", &complete_start())
                .unwrap()
                .state,
            "STARTING"
        );
        assert_eq!(
            client
                .stop_deployment("deployment-1", &LifecycleActionRequest::new())
                .unwrap()
                .state,
            "STOPPING"
        );
        assert_eq!(
            client
                .archive_deployment("deployment-1", &LifecycleActionRequest::new())
                .unwrap()
                .state,
            "ARCHIVING"
        );
        assert_eq!(
            client
                .restore_deployment("deployment-1", &LifecycleActionRequest::new())
                .unwrap()
                .state,
            "RESTORING"
        );

        for mock in [create, start, stop, archive, restore] {
            mock.assert();
        }
    }

    #[test]
    fn routes_support_declarative_replacement_for_an_owned_agent() {
        let mut server = Server::new();
        let response = serde_json::json!({
            "agent_id": "deployment-1",
            "routes": {"web": {"port": 3000, "auth": true, "prefix": "app"}},
            "cors": {
                "allowed_origins": ["https://agents.hypercli.com"],
                "allow_credentials": true
            },
            "route_statuses": {"web": {"url": "https://app-agent.hypercli.app"}}
        });
        let get_mock = server
            .mock("GET", "/agents/deployments/deployment-1/routes")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(response.to_string())
            .create();
        let put_mock = server
            .mock("PUT", "/agents/deployments/deployment-1/routes")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::JsonString(
                serde_json::json!({
                    "routes": {"web": {"port": 3000, "auth": true, "prefix": "app"}},
                    "cors": {
                        "allowed_origins": ["https://agents.hypercli.com"],
                        "max_age": 600
                    }
                })
                .to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(response.to_string())
            .create();

        let client = client(&server);
        let current = client.get_deployment_routes("deployment-1").unwrap();
        assert_eq!(current.routes["web"].port, 3000);
        assert_eq!(
            current.cors.as_ref().unwrap().allowed_origins,
            vec!["https://agents.hypercli.com".to_owned()]
        );

        let mut routes = BTreeMap::new();
        routes.insert(
            "web".to_owned(),
            crate::RouteConfig {
                port: 3000,
                auth: true,
                prefix: Some("app".to_owned()),
                remove_headers: Some(Vec::new()),
            },
        );
        let updated = client
            .set_deployment_routes(
                "deployment-1",
                &crate::SetDeploymentRoutesRequest {
                    routes,
                    cors: Some(crate::Nullable::Value(crate::AgentCorsConfig {
                        allowed_origins: vec!["https://agents.hypercli.com".to_owned()],
                        allow_credentials: None,
                        allowed_headers: None,
                        allowed_methods: None,
                        max_age: Some(600),
                    })),
                },
            )
            .unwrap();
        assert_eq!(updated.agent_id, "deployment-1");
        get_mock.assert();
        put_mock.assert();
    }

    #[test]
    fn agent_access_identity_reports_the_agent_a_runtime_key_speaks_for() {
        let mut server = Server::new();
        let runtime = server
            .mock("GET", "/agents/deployments/auth/me")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "user_id": "user-456",
                    "auth_type": "orchestra_key",
                    "agent_id": "deployment-1",
                    "tags": ["agents:none", "runtime_agent=deployment-1"],
                    "capabilities": ["agents:self"],
                    "key_id": "key-1",
                    "key_name": "runtime",
                    "team_id": "team-1",
                    "plan_id": "plan-1"
                })
                .to_string(),
            )
            .create();

        let identity = client(&server).agent_access_identity().unwrap();

        assert_eq!(identity.agent_id.as_deref(), Some("deployment-1"));
        assert!(identity.is_agent_runtime_key());
        assert_eq!(identity.user_id, "user-456");
        assert_eq!(identity.auth_type, "orchestra_key");
        assert_eq!(identity.key_name.as_deref(), Some("runtime"));
        assert_eq!(identity.capabilities, vec!["agents:self".to_owned()]);
        runtime.assert();
    }

    #[test]
    fn agent_access_identity_reports_no_agent_for_a_user_credential() {
        let mut server = Server::new();
        let owner = server
            .mock("GET", "/agents/deployments/auth/me")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "user_id": "user-456",
                    "auth_type": "user",
                    "team_id": "team-1"
                })
                .to_string(),
            )
            .create();

        let identity = client(&server).agent_access_identity().unwrap();

        assert!(identity.agent_id.is_none());
        assert!(!identity.is_agent_runtime_key());
        assert!(identity.tags.is_empty());
        assert!(identity.capabilities.is_empty());
        owner.assert();
    }

    #[test]
    fn named_route_mutations_encode_name() {
        let mut server = Server::new();
        let response = serde_json::json!({
            "agent_id": "deployment-1",
            "routes": {},
            "route_statuses": {}
        });
        let put_mock = server
            .mock("PUT", "/agents/deployments/deployment-1/routes/web%20app")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::JsonString(
                serde_json::json!({
                    "port": 3000,
                    "auth": false,
                    "prefix": "",
                    "remove_headers": ["X-Test"]
                })
                .to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(response.to_string())
            .create();
        let delete_mock = server
            .mock(
                "DELETE",
                "/agents/deployments/deployment-1/routes/web%20app",
            )
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(response.to_string())
            .create();

        let client = client(&server);
        let request = RouteConfig {
            port: 3000,
            auth: false,
            prefix: Some(String::new()),
            remove_headers: Some(vec!["X-Test".to_owned()]),
        };
        client
            .set_deployment_route("deployment-1", "web app", &request)
            .unwrap();
        client
            .remove_deployment_route("deployment-1", "web app")
            .unwrap();
        put_mock.assert();
        delete_mock.assert();
    }

    async fn exec_fixture(
        result_stdout: &str,
        expected_command: &[&str],
        timeout: u32,
    ) -> (
        mockito::ServerGuard,
        mockito::Mock,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!(
            "ws://{}/ws/exec/deployment-1",
            listener.local_addr().unwrap()
        );
        let command = expected_command
            .iter()
            .map(|argument| (*argument).to_owned())
            .collect::<Vec<_>>();
        let stdout = result_stdout.to_owned();
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            #[allow(clippy::result_large_err)]
            let mut socket = accept_hdr_async(
                stream,
                |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                    assert_eq!(
                        request.uri().path_and_query().unwrap().as_str(),
                        "/ws/exec/deployment-1?token=exec-token"
                    );
                    Ok(response)
                },
            )
            .await
            .unwrap();
            let Message::Text(frame) = socket.next().await.unwrap().unwrap() else {
                panic!("text")
            };
            assert_eq!(
                serde_json::from_str::<Value>(frame.as_ref()).unwrap(),
                json!({"command":command,"timeout":timeout,"dry_run":false})
            );
            socket.send(Message::Text(json!({"event":"agent_exec_result","ok":true,"exit_code":0,"stdout":stdout,"stderr":""}).to_string().into())).await.unwrap();
            socket.close(None).await.unwrap();
        });
        let mut server = Server::new_async().await;
        let token=server.mock("POST","/agents/deployments/deployment-1/exec/token").match_header("authorization","Bearer test-credential").with_status(200).with_header("content-type","application/json").with_body(json!({"agent_id":"deployment-1","token":"exec-token","expires_at":"2026-08-16T00:00:00Z","ws_url":ws_url}).to_string()).create_async().await;
        (server, token, task)
    }

    #[tokio::test]
    async fn injected_async_transport_preserves_headers_and_refuses_redirects() {
        let mut server = Server::new_async().await;
        let original = server
            .mock("GET", "/agents/probe")
            .match_header("user-agent", "caller-policy")
            .with_status(302)
            .with_header("location", "/elsewhere")
            .create_async()
            .await;
        let target = server
            .mock("GET", "/elsewhere")
            .with_body("{}")
            .expect(0)
            .create_async()
            .await;
        let client = HyperCliClient::with_http_builders(
            ClientConfig {
                api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
                api_key: SecretString::from("test-key"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
            HttpClient::builder().no_proxy(),
            AsyncHttpClient::builder()
                .no_proxy()
                .user_agent("caller-policy")
                .redirect(reqwest::redirect::Policy::limited(5)),
        )
        .unwrap();
        let error = client
            .async_get_json::<serde_json::Value>("probe")
            .await
            .unwrap_err();
        assert_eq!(error.status(), Some(StatusCode::FOUND));
        original.assert_async().await;
        target.assert_async().await;
    }

    async fn client_for_async_test(server: &mockito::ServerGuard) -> HyperCliClient {
        let api_base = Url::parse(&format!("{}/agents", server.url())).unwrap();
        tokio::task::spawn_blocking(move || {
            HyperCliClient::new(ClientConfig {
                api_base,
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            })
            .unwrap()
        })
        .await
        .unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn exec_uses_token_scoped_one_shot_websocket() {
        let argv = ["printf", "-f", " value with spaces ", ""];
        let (server, token, task) = exec_fixture("ready\n", &argv, 5).await;
        let mut request = ExecDeploymentRequest::new(argv);
        request.timeout = 5;
        let client = client_for_async_test(&server).await;
        let response = client
            .exec_deployment("deployment-1", &request)
            .await
            .unwrap();
        assert_eq!(response.stdout, "ready\n");
        task.await.unwrap();
        token.assert_async().await;
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(client);
            drop(server);
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn runtime_auth_status_uses_token_scoped_exec() {
        let (server, token, task) = exec_fixture(
            "{\"runtime\":\"codex\",\"authenticated\":false}\n",
            &["/usr/local/bin/hypercli-runtime-auth", "status"],
            15,
        )
        .await;
        let client = client_for_async_test(&server).await;
        let status = client.runtime_auth_status("deployment-1").await.unwrap();
        assert_eq!(status.runtime, NativeRuntime::Codex);
        assert!(!status.authenticated);
        task.await.unwrap();
        token.assert_async().await;
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(client);
            drop(server);
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn metrics_uses_token_scoped_one_shot_websocket() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!(
            "ws://{}/ws/metrics/deployment-1",
            listener.local_addr().unwrap()
        );
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            #[allow(clippy::result_large_err)]
            let mut socket = accept_hdr_async(
                stream,
                |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                    assert_eq!(
                        request.uri().path_and_query().unwrap().as_str(),
                        "/ws/metrics/deployment-1?token=metrics-token"
                    );
                    Ok(response)
                },
            )
            .await
            .unwrap();
            socket.send(Message::Text(json!({"event":"agent_metrics_result","ok":true,"cpu":"10m","memory":"20Mi","timestamp":42}).to_string().into())).await.unwrap();
            socket.close(None).await.unwrap();
        });
        let mut server = Server::new_async().await;
        let token=server.mock("POST","/agents/deployments/deployment-1/metrics/token").match_header("authorization","Bearer test-credential").with_status(200).with_header("content-type","application/json").with_body(json!({"agent_id":"deployment-1","token":"metrics-token","expires_at":"2026-08-16T00:00:00Z","ws_url":ws_url}).to_string()).create_async().await;
        let client = client_for_async_test(&server).await;
        let value = client.deployment_metrics("deployment-1").await.unwrap();
        assert_eq!(value["cpu"], "10m");
        task.await.unwrap();
        token.assert_async().await;
        drop(token);
        tokio::task::spawn_blocking(move || {
            drop(client);
            drop(server);
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn operation_token_requires_the_exact_public_websocket_path() {
        let mut server = Server::new_async().await;
        let token = server
            .mock("POST", "/agents/deployments/deployment-1/metrics/token")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": "deployment-1",
                    "token": "short-lived-secret",
                    "expires_at": "2026-08-16T00:00:00Z",
                    "ws_url": "ws://127.0.0.1:9/prefix/ws/metrics/deployment-1",
                })
                .to_string(),
            )
            .create_async()
            .await;
        let client = client_for_async_test(&server).await;

        let error = client.deployment_metrics("deployment-1").await.unwrap_err();

        assert!(matches!(error, HyperCliError::InvalidResponse(_)));
        token.assert_async().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn operation_connection_errors_never_expose_the_short_lived_token() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!(
            "ws://{}/ws/metrics/deployment-1",
            listener.local_addr().unwrap()
        );
        drop(listener);
        let mut server = Server::new_async().await;
        let token = server
            .mock("POST", "/agents/deployments/deployment-1/metrics/token")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "agent_id": "deployment-1",
                    "token": "short-lived-secret",
                    "expires_at": "2026-08-16T00:00:00Z",
                    "ws_url": ws_url,
                })
                .to_string(),
            )
            .create_async()
            .await;
        let client = client_for_async_test(&server).await;

        let error = client.deployment_metrics("deployment-1").await.unwrap_err();

        assert_eq!(
            error.to_string(),
            "HyperCLI request could not be sent: operation websocket connection failed"
        );
        assert!(!error.to_string().contains("short-lived-secret"));
        token.assert_async().await;
    }

    #[test]
    fn update_deployment_sends_complete_launch_config_replacement() {
        let mut server = Server::new();
        let mock = server
            .mock("PATCH", "/agents/deployments/deployment-1")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::JsonString(
                serde_json::json!({
                    "name": "Maverick",
                    "size": "large",
                    "launch_config": {
                        "command": ["/example/bin/run"],
                        "env": {
                            "BUZZ_PRIVATE_KEY": "nsec-preserved",
                            "EDITOR": "nvim"
                        }
                    }
                })
                .to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "name": "Maverick",
                    "runtime": "opencode",
                    "state": "stopped",
                    "requested_size": "large",
                    "launch_config": {
                        "command": ["/example/bin/run"],
                        "env": {
                            "BUZZ_PRIVATE_KEY": "nsec-preserved",
                            "EDITOR": "nvim"
                        }
                    }
                })
                .to_string(),
            )
            .create();

        let request = UpdateDeploymentRequest {
            name: Some("Maverick".to_owned()),
            size: Some(crate::AgentSize::Large),
            launch_config: Some(crate::DeploymentLaunchConfig::from_map(BTreeMap::from([
                (
                    "command".to_owned(),
                    serde_json::json!(["/example/bin/run"]),
                ),
                (
                    "env".to_owned(),
                    serde_json::json!({
                        "BUZZ_PRIVATE_KEY": "nsec-preserved",
                        "EDITOR": "nvim"
                    }),
                ),
            ]))),
            ..Default::default()
        };
        let deployment = client(&server)
            .update_deployment("deployment-1", &request)
            .unwrap();

        assert_eq!(
            deployment.requested_size,
            Some(crate::DeploymentSize::Large)
        );
        assert_eq!(deployment.launch_config.as_map()["env"]["EDITOR"], "nvim");
        mock.assert();
    }

    #[test]
    fn deployment_file_write_builds_direct_root_relative_reef_url() {
        let token = FileToken {
            url: "https://agent.example.test/_reef".into(),
            token: "reef-token".into(),
            expires_at: "2026-08-16T00:00:00Z".into(),
        };
        let (url, path) = reef_file_url(&token, ".ssh\\id key").unwrap();
        assert_eq!(path, ".ssh/id key");
        assert_eq!(
            url.as_str(),
            "https://agent.example.test/_reef/files/.ssh/id%20key"
        );
        assert!(reef_file_url(&token, "/etc/passwd").is_err());
        assert!(reef_file_url(&token, "../escape").is_err());
        for invalid_url in [
            "https://agent.example.test/_reef/".into(),
            "https://agent.example.test/_reef//".into(),
            "https://agent.example.test/_reef/files".into(),
            "https://agent.example.test/_reef?x=1".into(),
            "https://agent.example.test/_reef#fragment".into(),
            format!("https://agent.example.test/{}{}", "_reef", "-sync"),
            format!("https://agent.example.test/{}{}", "_reef", "_sync"),
        ] {
            let invalid_token = FileToken {
                url: invalid_url,
                token: "reef-token".into(),
                expires_at: "2026-08-16T00:00:00Z".into(),
            };
            assert!(reef_file_url(&invalid_token, "workspace/a.txt").is_err());
        }
    }

    #[test]
    fn runner_file_discovery_honors_smaller_ceiling() {
        let mut server = mockito::Server::new();
        let token = server
            .mock("POST", "/agents/deployments/deployment-1/files/token")
            .with_status(200)
            .with_body(
                r#"{"transport":"runner","executor":"process","max_bytes":2,"chunk_bytes":2}"#,
            )
            .expect(2)
            .create();
        let read = server
            .mock(
                "GET",
                "/agents/deployments/deployment-1/files/stream?path=x&max_bytes=2",
            )
            .with_status(200)
            .with_body("ok")
            .create();
        let client = client(&server);
        assert_eq!(
            client
                .read_deployment_file_bytes("deployment-1", "x", RUNNER_FILE_MAX_BYTES)
                .unwrap(),
            b"ok"
        );
        assert!(client
            .put_deployment_file("deployment-1", "x", b"big")
            .unwrap_err()
            .to_string()
            .contains("limited to 2 bytes"));
        token.assert();
        read.assert();
    }

    #[test]
    fn deployment_file_write_rejects_oversized_content_before_any_http() {
        // Cloudflare's edge caps request bodies on the agent hostname at
        // 100 MB, so oversized writes must fail fast without minting a token
        // or sending any HTTP request.
        let mut server = Server::new();
        let token = server
            .mock("POST", "/agents/deployments/deployment-1/files/token")
            .expect(0)
            .create();

        let content = vec![0u8; AGENT_FILE_WRITE_MAX_BYTES + 1];
        let error = client(&server)
            .put_deployment_file("deployment-1", "workspace/too-large.bin", &content)
            .unwrap_err();

        assert!(error
            .to_string()
            .contains("agent file writes are limited to 100 MiB"));
        token.assert();
    }

    #[test]
    fn deployment_file_token_redirect_is_not_followed() {
        let mut server = Server::new();
        let redirect = server
            .mock("POST", "/agents/deployments/deployment-1/files/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(307)
            .with_header("location", "/must-not-follow")
            .expect(1)
            .create();
        let target = server.mock("POST", "/must-not-follow").expect(0).create();

        let error = client(&server)
            .put_deployment_file(
                "deployment-1",
                ".ssh/id_ed25519_imported",
                b"private-key-material",
            )
            .unwrap_err();
        assert_eq!(error.status(), Some(StatusCode::TEMPORARY_REDIRECT));
        redirect.assert();
        target.assert();
    }

    #[test]
    fn deployment_avatar_audio_writes_are_not_replayed_after_timeout() {
        let mut server = Server::new();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("synthetic"),
            trace_file: None,
            timeout: Some(Duration::from_secs(1)),
        })
        .unwrap();
        for method in ["POST", "DELETE"] {
            let accepted = server
                .mock(method, "/agents/deployments/a/avatar-audio")
                .with_body_from_request(|_| {
                    std::thread::sleep(Duration::from_millis(1_500));
                    b"{}".to_vec()
                })
                .expect(1)
                .create();
            let result = if method == "POST" {
                client.upload_deployment_avatar_audio("a", b"raw", "audio/wav")
            } else {
                client.delete_deployment_avatar_audio("a")
            };
            assert!(matches!(result, Err(HyperCliError::Transport(_))));
            accepted.assert();
        }
    }

    #[test]
    fn deployment_avatar_audio_wire_and_traces() {
        let mut server = Server::new();
        let temp = tempfile::tempdir().unwrap();
        let trace_file = temp.path().join("http.jsonl");
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/prefix/agents", server.url())).unwrap(),
            api_key: SecretString::from("owner-secret"),
            trace_file: Some(trace_file.clone()),
            timeout: None,
        })
        .unwrap();
        let path = "/prefix/agents/deployments/a/avatar-audio";
        let audio = b"\x00\xffprivate-audio";
        let get = server
            .mock("GET", path)
            .match_header("authorization", "Bearer owner-secret")
            .match_body("")
            .with_body(
                r#"{"id":"a","avatar_audio_url":"https://cdn.invalid/private","s3_key":null}"#,
            )
            .create();
        let post = server.mock("POST", path)
            .match_header("authorization", "Bearer owner-secret")
            .match_header("content-type", "audio/webm")
            .match_body(audio.to_vec())
            .with_body(r#"{"id":"a","avatar_audio_url":"https://cdn.invalid/private","s3_key":"private-key"}"#)
            .create();
        let delete = server
            .mock("DELETE", path)
            .match_header("authorization", "Bearer owner-secret")
            .match_body("")
            .with_body(r#"{"id":"a","avatar_audio_url":null,"s3_key":null}"#)
            .create();
        let read = client.get_deployment_avatar_audio("a").unwrap();
        assert_eq!(
            read.avatar_audio_url.as_deref(),
            Some("https://cdn.invalid/private")
        );
        assert_eq!(read.s3_key, None);
        let uploaded = client
            .upload_deployment_avatar_audio("a", audio, "audio/webm")
            .unwrap();
        assert_eq!(uploaded.s3_key.as_deref(), Some("private-key"));
        let cleared = client.delete_deployment_avatar_audio("a").unwrap();
        assert_eq!(cleared.avatar_audio_url, None);
        assert_eq!(cleared.s3_key, None);
        get.assert();
        post.assert();
        delete.assert();
        for body in [
            "private-echo",
            r#"{"id":"a"}"#,
            r#"{"id":"private-other","avatar_audio_url":null,"s3_key":null}"#,
        ] {
            let malformed = server.mock("GET", path).with_body(body).create();
            let error = client.get_deployment_avatar_audio("a").unwrap_err();
            assert!(!error.to_string().contains("private"));
            malformed.assert();
        }
        let redirect = server
            .mock("DELETE", path)
            .with_status(307)
            .with_header("location", "/redirect")
            .create();
        assert!(matches!(
            client.delete_deployment_avatar_audio("a"),
            Err(HyperCliError::Status(StatusCode::TEMPORARY_REDIRECT))
        ));
        redirect.assert();
        let trace = fs::read_to_string(trace_file).unwrap();
        let outcomes: Vec<_> = trace
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap()["outcome"].clone())
            .collect();
        assert_eq!(
            outcomes,
            [
                "success",
                "success",
                "success",
                "decode_error",
                "decode_error",
                "decode_error",
                "http_error",
            ]
        );
        assert!(!trace.contains("private"));
        assert!(!trace.contains("owner-secret"));
    }

    #[test]
    fn deployment_profile_image_upload_and_delete_use_raw_authenticated_contract() {
        let mut server = Server::new();
        let image = b"\x89PNG\r\n\x1a\nprofile-image";
        let upload = server
            .mock("POST", "/agents/deployments/deployment-1/profile-image")
            .match_header("authorization", "Bearer test-credential")
            .match_header("content-type", "image/png")
            .match_body(image.to_vec())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "avatar_url": "https://cdn.example.test/user/deployment-1.png",
                    "s3_key": "user/deployment-1.png"
                })
                .to_string(),
            )
            .create();
        let delete = server
            .mock("DELETE", "/agents/deployments/deployment-1/profile-image")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "avatar_url": null,
                    "s3_key": null
                })
                .to_string(),
            )
            .create();

        let client = client(&server);
        let uploaded = client
            .upload_deployment_profile_image("deployment-1", image, "image/png")
            .unwrap();
        assert_eq!(uploaded.id, "deployment-1");
        assert_eq!(
            uploaded.avatar_url.as_deref(),
            Some("https://cdn.example.test/user/deployment-1.png")
        );
        assert_eq!(uploaded.s3_key.as_deref(), Some("user/deployment-1.png"));

        let deleted = client
            .delete_deployment_profile_image("deployment-1")
            .unwrap();
        assert_eq!(
            deleted,
            DeploymentProfileImageResponse {
                id: "deployment-1".to_owned(),
                avatar_url: None,
                s3_key: None,
            }
        );
        upload.assert();
        delete.assert();
    }

    #[test]
    fn deployment_profile_image_trace_omits_image_bytes() {
        let mut server = Server::new();
        let temp = tempfile::tempdir().unwrap();
        let trace_file = temp.path().join("logs/http.jsonl");
        let image = b"avatar-binary-must-not-appear-in-trace";
        let mock = server
            .mock("POST", "/agents/deployments/deployment-1/profile-image")
            .match_body(image.to_vec())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "id": "deployment-1",
                    "avatar_url": "https://cdn.example.test/user/deployment-1.png",
                    "s3_key": "user/deployment-1.png"
                })
                .to_string(),
            )
            .create();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-credential"),
            trace_file: Some(trace_file.clone()),
            timeout: None,
        })
        .unwrap();

        client
            .upload_deployment_profile_image("deployment-1", image, "image/png")
            .unwrap();

        let trace = fs::read_to_string(trace_file).unwrap();
        assert!(trace.contains(r#""operation":"upload_deployment_profile_image""#));
        assert!(trace.contains(r#""content":"<omitted>""#));
        assert!(trace.contains(&format!(r#""size":{}"#, image.len())));
        assert!(!trace.contains("avatar-binary-must-not-appear-in-trace"));
        assert!(!trace.contains("test-credential"));
        mock.assert();
    }

    fn stored_projection(extra: serde_json::Value) -> serde_json::Value {
        // Exactly what hydrate_managed_agent returns to an owner: the full
        // persisted contract minus the two redacted keys.
        let mut launch = serde_json::json!({
            "image": "ghcr.io/example/agent:1",
            "env": {"EDITOR": "nvim"},
            "routes": {},
            "command": [],
            "entrypoint": [],
            "restart": true,
            "sync_root": "/home/node",
            "sync_exclude": [".git"],
            "sync_uid": 1000,
            "sync_gid": 1000,
            "registry_url": null,
            "runtime_scopes": ["agents:self"]
        });
        let target = launch.as_object_mut().unwrap();
        for (key, value) in extra.as_object().unwrap() {
            if value.is_null() && key.starts_with('-') {
                target.remove(key.trim_start_matches('-'));
            } else {
                target.insert(key.clone(), value.clone());
            }
        }
        serde_json::json!({
            "id": "deployment-1",
            "state": "STOPPED",
            "launch_epoch": 4,
            "launch_config": launch
        })
    }

    fn mock_projection(server: &mut Server, agent: serde_json::Value) -> mockito::Mock {
        server
            .mock("GET", "/agents/deployments/deployment-1")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(agent.to_string())
            .create()
    }

    fn mock_secrets(server: &mut Server, epoch: u64) -> Vec<mockito::Mock> {
        vec![
            server
                .mock("GET", "/agents/deployments/deployment-1/secrets")
                .with_status(200)
                .with_header("content-type", "application/json")
                .with_body(
                    serde_json::json!({
                        "agent_id": "deployment-1",
                        "names": ["API_TOKEN"],
                        "launch_epoch": epoch
                    })
                    .to_string(),
                )
                .create(),
            server
                .mock("GET", "/agents/deployments/deployment-1/secrets/API_TOKEN")
                .with_status(200)
                .with_header("content-type", "application/json")
                .with_body(
                    serde_json::json!({
                        "agent_id": "deployment-1",
                        "key": "API_TOKEN",
                        "value": "recovered-token",
                        "launch_epoch": epoch
                    })
                    .to_string(),
                )
                .create(),
        ]
    }

    #[test]
    fn stored_launch_config_completes_the_projection_for_launch_config_update() {
        // The owner projection redacts secrets and registry_auth, and
        // DeploymentLaunchConfig strips them again, so callers that want a full
        // update replacement need this rebuild.
        let mut server = Server::new();
        let projection = mock_projection(&mut server, stored_projection(serde_json::json!({})));
        let secrets = mock_secrets(&mut server, 4);

        let client = client(&server);
        let launch_config = client.stored_launch_config("deployment-1", None).unwrap();
        assert_eq!(launch_config.secrets["API_TOKEN"], "recovered-token");
        assert!(launch_config.registry_auth.is_empty());
        assert_eq!(
            launch_config.sync_exclude.as_deref(),
            Some([".git".to_owned()].as_slice())
        );
        projection.assert();
        for secret in secrets {
            secret.assert();
        }
    }

    #[test]
    fn stored_launch_config_refuses_to_invent_an_empty_registry_credential() {
        let mut server = Server::new();
        let _projection = mock_projection(
            &mut server,
            stored_projection(serde_json::json!({"registry_url": "registry.example.test"})),
        );
        let _secrets = mock_secrets(&mut server, 4);

        let error = client(&server)
            .stored_launch_config("deployment-1", None)
            .err()
            .expect("stored_launch_config must fail")
            .to_string();
        assert!(error.contains("deployment-1"), "{error}");
        assert!(error.contains("registry.example.test"), "{error}");
        assert!(error.contains("caller-held"), "{error}");
    }

    #[test]
    fn stored_launch_config_accepts_caller_held_registry_credentials() {
        let mut server = Server::new();
        let _projection = mock_projection(
            &mut server,
            stored_projection(serde_json::json!({"registry_url": "registry.example.test"})),
        );
        let _secrets = mock_secrets(&mut server, 4);

        let registry_auth = BTreeMap::from([
            ("username".to_owned(), "robot".to_owned()),
            ("password".to_owned(), "pull-token".to_owned()),
        ]);
        let launch_config = client(&server)
            .stored_launch_config("deployment-1", Some(&registry_auth))
            .unwrap();
        assert_eq!(launch_config.registry_auth, registry_auth);
        assert_eq!(
            launch_config.registry_url.as_deref(),
            Some("registry.example.test")
        );
    }

    #[test]
    fn stored_launch_config_rejects_secrets_from_an_older_launch_epoch() {
        let mut server = Server::new();
        let _projection = mock_projection(&mut server, stored_projection(serde_json::json!({})));
        let _secrets = mock_secrets(&mut server, 3);

        let error = client(&server)
            .stored_launch_config("deployment-1", None)
            .err()
            .expect("stored_launch_config must fail")
            .to_string();
        assert!(error.contains("older launch epoch"), "{error}");
    }

    #[test]
    fn stored_launch_config_canonicalizes_legacy_projection_shapes() {
        // Legacy rows can carry a nullable restart, both sync policies, or
        // neither; START accepts one boolean and exactly one policy.
        let mut server = Server::new();
        let _both = mock_projection(
            &mut server,
            stored_projection(serde_json::json!({
                "restart": null,
                "sync_include": ["workspace"],
            })),
        );
        let _secrets = mock_secrets(&mut server, 4);
        let launch_config = client(&server)
            .stored_launch_config("deployment-1", None)
            .unwrap();
        assert!(!launch_config.restart);
        assert_eq!(
            launch_config.sync_include.as_deref(),
            Some(["workspace".to_owned()].as_slice())
        );
        assert!(launch_config.sync_exclude.is_none());
        assert!(serde_json::to_value(launch_config).is_ok());

        let mut server = Server::new();
        let _neither = mock_projection(
            &mut server,
            stored_projection(serde_json::json!({"-sync_exclude": null})),
        );
        let _secrets = mock_secrets(&mut server, 4);
        let launch_config = client(&server)
            .stored_launch_config("deployment-1", None)
            .unwrap();
        assert_eq!(launch_config.sync_exclude.as_deref(), Some([].as_slice()));
        assert!(launch_config.sync_include.is_none());
    }

    #[test]
    fn stored_launch_config_mismatch_omits_response_data() {
        let mut server = Server::new();
        let _projection = mock_projection(
            &mut server,
            stored_projection(json!({"env": "launch-canary"})),
        );
        let _secrets = mock_secrets(&mut server, 4);
        let error = client(&server)
            .stored_launch_config("deployment-1", None)
            .err()
            .expect("invalid env must fail");
        assert!(error.to_string().contains("stored launch_config"));
        assert!(!format!("{error} {error:?}").contains("canary"));
    }

    #[test]
    fn stored_launch_config_reports_an_incomplete_projection_instead_of_guessing() {
        let mut server = Server::new();
        let _projection = mock_projection(
            &mut server,
            stored_projection(serde_json::json!({"-env": null})),
        );
        let _secrets = mock_secrets(&mut server, 4);

        let error = client(&server)
            .stored_launch_config("deployment-1", None)
            .err()
            .expect("stored_launch_config must fail")
            .to_string();
        assert!(error.contains("deployment-1"), "{error}");
        assert!(error.contains("env"), "{error}");
    }

    #[test]
    fn directory_listing_urls_address_the_sync_root_and_stay_inside_it() {
        let token = FileToken {
            url: "https://agent.example.test/_reef".into(),
            token: "reef-token".into(),
            expires_at: "2026-08-16T00:00:00Z".into(),
        };
        let (root, path) = reef_directory_url(&token, "").unwrap();
        assert_eq!(path, "");
        assert_eq!(
            root.as_str(),
            "https://agent.example.test/_reef/directories"
        );
        let (nested, path) = reef_directory_url(&token, "work space\\logs").unwrap();
        assert_eq!(path, "work space/logs");
        assert_eq!(
            nested.as_str(),
            "https://agent.example.test/_reef/directories/work%20space/logs"
        );
        assert!(reef_directory_url(&token, "/etc").is_err());
        assert!(reef_directory_url(&token, "../escape").is_err());
        // The root shorthand is a listing-only affordance; writes must name a file.
        assert!(reef_file_url(&token, "").is_err());
        let invalid = FileToken {
            url: "https://agent.example.test/_reef/files".into(),
            token: "reef-token".into(),
            expires_at: "2026-08-16T00:00:00Z".into(),
        };
        assert!(reef_directory_url(&invalid, "").is_err());
    }

    #[test]
    fn directory_listings_return_directories_before_files() {
        let listing: AgentDirectoryListing = serde_json::from_value(serde_json::json!({
            "type": "directory",
            "prefix": "",
            "requested_path": "",
            "truncated": false,
            "directories": [{"name": "logs", "path": "logs/", "type": "directory"}],
            "files": [{
                "name": "a.txt",
                "path": "a.txt",
                "type": "file",
                "size": 12,
                "size_formatted": "12 B",
                "last_modified": null
            }]
        }))
        .unwrap();
        let entries = listing.into_entries();
        assert_eq!(entries.len(), 2);
        assert!(entries[0].is_directory());
        assert_eq!(entries[0].name, "logs");
        assert!(entries[1].is_file());
        assert_eq!(entries[1].size, Some(12));
    }

    #[test]
    fn file_api_readiness_fails_fast_on_a_terminal_agent_state() {
        // The agent domain is a wildcard: a host with no route answers the same
        // plain-text 404 as a route that has not converged. Only the API's
        // authoritative state can tell "not ready" from "never will be", so a
        // terminal state must not be retried until the deadline.
        let mut server = Server::new();
        let state = server
            .mock("GET", "/agents/deployments/deployment-1")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(serde_json::json!({"id": "deployment-1", "state": "FAILED"}).to_string())
            .expect(1)
            .create();
        let token = server
            .mock("POST", "/agents/deployments/deployment-1/files/token")
            .expect(0)
            .create();

        let error = client(&server)
            .wait_deployment_file_api_ready(
                "deployment-1",
                FileApiReadyOptions {
                    timeout: Duration::from_secs(30),
                    ..Default::default()
                },
            )
            .unwrap_err()
            .to_string();
        assert!(error.contains("FAILED"), "{error}");
        assert!(error.contains("waiting longer cannot help"), "{error}");
        state.assert();
        token.assert();
    }

    #[test]
    fn file_api_readiness_timeout_names_the_state_and_the_last_error() {
        let mut server = Server::new();
        let _state = server
            .mock("GET", "/agents/deployments/deployment-1")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(serde_json::json!({"id": "deployment-1", "state": "STARTING"}).to_string())
            .create();
        let _token = server
            .mock("POST", "/agents/deployments/deployment-1/files/token")
            .with_status(503)
            .create();

        let error = client(&server)
            .wait_deployment_file_api_ready(
                "deployment-1",
                FileApiReadyOptions {
                    timeout: Duration::ZERO,
                    consecutive: 2,
                    poll_interval: Duration::ZERO,
                },
            )
            .unwrap_err()
            .to_string();
        assert!(error.contains("2 consecutive reads"), "{error}");
        assert!(error.contains("agent state=STARTING"), "{error}");
        assert!(error.contains("503"), "{error}");
    }

    #[test]
    fn file_api_readiness_requires_consecutive_reads_and_resets_on_failure() {
        // One success only proves the route answered once; the next request can
        // still 404 while the edge settles, so a failure restarts the streak.
        let mut server = Server::new();
        let _state = server
            .mock("GET", "/agents/deployments/deployment-1")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(serde_json::json!({"id": "deployment-1", "state": "RUNNING"}).to_string())
            .create();

        let outcomes = Arc::new(Mutex::new(vec![
            Ok(()),
            Err(HyperCliError::Status(StatusCode::NOT_FOUND)),
            Ok(()),
            Ok(()),
        ]));
        let attempts = Arc::new(Mutex::new(0usize));
        let probe_outcomes = Arc::clone(&outcomes);
        let probe_attempts = Arc::clone(&attempts);
        client(&server)
            .wait_file_api_ready_with(
                "deployment-1",
                FileApiReadyOptions {
                    timeout: Duration::from_secs(30),
                    consecutive: 2,
                    poll_interval: Duration::ZERO,
                },
                move || {
                    *probe_attempts.lock().unwrap() += 1;
                    probe_outcomes.lock().unwrap().remove(0)
                },
            )
            .unwrap();
        // Success, failure, success, success: the lone early success cannot
        // satisfy a two-read streak.
        assert_eq!(*attempts.lock().unwrap(), 4);
        assert!(outcomes.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn response_timeout_retries_job_reads_but_never_replays_runtime_login() {
        let mut server = Server::new_async().await;
        let base = server.url();
        let client = tokio::task::spawn_blocking(move || {
            HyperCliClient::new_with_product_api_base(
                ClientConfig {
                    api_base: Url::parse(&format!("{base}/agents")).unwrap(),
                    api_key: SecretString::from("synthetic"),
                    trace_file: None,
                    timeout: Some(Duration::from_millis(250)),
                },
                Url::parse(&base).unwrap(),
            )
            .unwrap()
        })
        .await
        .unwrap();
        // Accept each request but withhold response headers beyond the deadline.
        let delayed = |_: &mockito::Request| {
            std::thread::sleep(Duration::from_millis(500));
            b"{}".to_vec()
        };
        let token = server
            .mock("POST", "/agents/deployments/agent/shell/token")
            .match_body(Matcher::Json(json!({"shell": "/bin/bash"})))
            .with_body_from_request(delayed)
            .expect(1)
            .create_async()
            .await;
        let state = server
            .mock("GET", "/api/jobs/job")
            .with_body_from_request(delayed)
            .expect(3)
            .create_async()
            .await;
        let login = client
            .start_runtime_login("agent", NativeRuntime::Codex, Duration::from_secs(1))
            .await;
        assert!(matches!(
            login,
            Err(RuntimeAuthError::Api(HyperCliError::Transport(_)))
        ));
        token.assert_async().await;
        let logs = client.jobs().stream_logs("job", |_| {}).await;
        assert!(matches!(logs, Err(HyperCliError::Transport(_))));
        state.assert_async().await;
    }

    #[tokio::test]
    async fn runtime_login_checks_token_identity_and_dry_run_before_connecting() {
        let mut server = Server::new_async().await;
        let client = client_for_async_test(&server).await;
        for (agent_id, dry_run) in [("other", false), ("agent", true)] {
            let token = server
                .mock("POST", "/agents/deployments/agent/shell/token")
                .match_header("authorization", "Bearer test-credential")
                .match_body(Matcher::Json(json!({"shell": "/bin/bash"})))
                .with_body(json!({
                    "agent_id": agent_id, "dry_run": dry_run, "token": "fixture",
                    "expires_at": "2026-08-05T12:00:00Z", "ws_url": "ws://127.0.0.1:0/ws/shell/agent"
                }).to_string())
                .create_async().await;
            let result = client
                .start_runtime_login("agent", NativeRuntime::Codex, Duration::from_secs(1))
                .await;
            assert!(matches!(result, Err(RuntimeAuthError::InvalidShellToken)));
            token.assert_async().await;
        }
    }

    #[test]
    fn runtime_shell_token_rejects_a_token_minted_for_another_agent() {
        // The backend binds agent_id to a UUID path parameter, so there is no
        // "self" alias to exempt: every response must name the agent asked for.
        let mut server = Server::new();
        let _mock = server
            .mock("POST", "/agents/deployments/self/shell/token")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "agent_id": "deployment-1",
                    "token": "short-lived-shell-token",
                    "expires_at": "2026-08-05T12:00:00Z",
                    "ws_url": "wss://api.agents.hypercli.com/ws/shell/deployment-1",
                    "shell": "/bin/bash"
                })
                .to_string(),
            )
            .create();

        assert!(client(&server)
            .create_runtime_shell_token("self", None)
            .is_err());
    }

    #[test]
    fn runtime_shell_token_is_opaque_and_uses_backend_contract() {
        let mut server = Server::new();
        let mock = server
            .mock("POST", "/agents/deployments/deployment-1/shell/token")
            .match_header("authorization", "Bearer test-credential")
            .match_body(Matcher::JsonString(
                serde_json::json!({"shell": "/bin/bash"}).to_string(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "agent_id": "deployment-1",
                    "token": "short-lived-shell-token",
                    "expires_at": "2026-08-05T12:00:00Z",
                    "ws_url": "wss://api.agents.hypercli.com/ws/shell/deployment-1",
                    "shell": "/bin/bash"
                })
                .to_string(),
            )
            .create();

        let token = client(&server)
            .create_runtime_shell_token("deployment-1", None)
            .unwrap();
        assert_eq!(token.agent_id, "deployment-1");
        assert_eq!(token.shell.as_deref(), Some("/bin/bash"));
        assert_eq!(token.ws_url.scheme(), "wss");
        assert_eq!(token.token.expose_secret(), "short-lived-shell-token");
        mock.assert();
    }

    #[test]
    fn response_bodies_are_not_exposed_in_errors() {
        let mut server = Server::new();
        let secret = "nsec1must-not-leak";
        let _mock = server
            .mock("POST", "/agents/deployments")
            .with_status(400)
            .with_body(format!("invalid launch: {secret}"))
            .create();

        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        request.sync_exclude = Some(Vec::new());
        let error = client(&server).create_deployment(&request).unwrap_err();
        assert!(!error.to_string().contains(secret));
        assert_eq!(error.status(), Some(StatusCode::BAD_REQUEST));
    }

    #[test]
    fn trace_records_status_and_redacts_request_secrets() {
        let mut server = Server::new();
        let temp = tempfile::tempdir().unwrap();
        let trace_file = temp.path().join("logs/http.jsonl");
        let secret = "nsec1must-not-appear-in-trace";
        let _mock = server
            .mock("POST", "/agents/deployments")
            .with_status(422)
            .with_header("x-request-id", "request-123")
            .with_body(format!("invalid launch: {secret}"))
            .create();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-credential"),
            trace_file: Some(trace_file.clone()),
            timeout: None,
        })
        .unwrap();
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        request.sync_exclude = Some(Vec::new());
        request
            .secrets
            .insert("BUZZ_PRIVATE_KEY".to_owned(), secret.to_owned());
        request
            .registry_auth
            .insert("password".to_owned(), secret.to_owned());

        let error = client.create_deployment(&request).unwrap_err();
        assert_eq!(error.status(), Some(StatusCode::UNPROCESSABLE_ENTITY));

        let trace = fs::read_to_string(&trace_file).unwrap();
        assert!(trace.contains(r#""status":422"#));
        assert!(trace.contains(r#""x-request-id":"request-123""#));
        assert!(trace.contains(r#""secrets":"<redacted>""#));
        assert!(trace.contains(r#""registry_auth":"<redacted>""#));
        assert!(!trace.contains(secret));
        assert!(!trace.contains("test-credential"));
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(trace_file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn balance_purchase_is_not_replayed_after_response_timeout() {
        use std::io::{BufRead, BufReader, ErrorKind, Read};

        let timeout = Duration::from_secs(2);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let client = HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: base.join("agents").unwrap(),
                api_key: SecretString::from("synthetic"),
                trace_file: None,
                timeout: Some(timeout),
            },
            base,
        )
        .unwrap();
        let purchase = std::thread::spawn(move || {
            let started = Instant::now();
            let result = client.purchase_entitlement_from_balance("team", 3600, None, None);
            (result, started, started.elapsed())
        });

        // Keep every response pending without blocking acceptance of a replay.
        // Check for queued connections once more after the client finishes.
        let deadline = Instant::now() + timeout * 4;
        let mut requests = Vec::new();
        loop {
            assert!(Instant::now() < deadline, "purchase did not time out");
            let finished = purchase.is_finished();
            let stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    if finished {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                }
                Err(e) => panic!("accept purchase: {e}"),
            };
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(timeout)).unwrap();
            let mut reader = BufReader::new(stream);
            let mut lines = reader.by_ref().lines().map(Result::unwrap);
            assert_eq!(
                lines.next().unwrap(),
                "POST /agents/billing/balance/team HTTP/1.1"
            );
            let mut length = None;
            for header in lines.take_while(|line| !line.is_empty()) {
                if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length: ") {
                    length = Some(value.parse::<usize>().unwrap());
                }
            }
            let mut body = vec![0; length.expect("purchase content length")];
            reader.read_exact(&mut body).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({"duration": 3600})
            );
            requests.push((Instant::now(), reader));
        }
        let (result, started, elapsed) = purchase.join().unwrap();
        assert_eq!(requests.len(), 1, "expected exactly one balance purchase");
        assert!(
            requests[0].0.duration_since(started) < timeout,
            "purchase arrived after the deadline"
        );
        // Transport stores only reqwest's display text, so check the deadline
        // while the server is withholding headers instead of matching error text.
        assert!(matches!(result, Err(HyperCliError::Transport(_))));
        assert!(
            elapsed >= timeout,
            "purchase failed before the response timeout"
        );
    }

    #[test]
    fn transport_errors_retry_three_attempts_with_backoff() {
        // A closed listener yields connection-refused (retryable) for every
        // attempt; the linear backoff (1s + 2s) bounds the total runtime.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let mut server = Server::new();
        let unused = server.mock("GET", "/agents/status").expect(0).create();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("http://{address}/agents")).unwrap(),
            api_key: SecretString::from("test-credential"),
            trace_file: None,
            timeout: Some(Duration::from_secs(5)),
        })
        .unwrap();

        let started = Instant::now();
        let error = client.status().unwrap_err();

        assert!(matches!(error, HyperCliError::Transport(_)));
        assert!(
            started.elapsed() >= Duration::from_secs(3),
            "transport retries did not back off twice"
        );
        unused.assert();
    }

    #[test]
    fn status_responses_are_not_retried() {
        let mut server = Server::new();
        let not_found = server
            .mock("GET", "/agents/status")
            .with_status(404)
            .with_header("content-type", "application/json")
            .with_body("{}")
            .expect(1)
            .create();
        let client = client(&server);

        let error = client.status().unwrap_err();

        assert_eq!(error.status(), Some(StatusCode::NOT_FOUND));
        not_found.assert();
    }

    #[test]
    fn auth_me_parses_nested_and_flat_runtime_identities() {
        let mut server = Server::new();
        let nested = server
            .mock("GET", "/api/auth/me")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "user_id": "user-1",
                    "auth_type": "api_key",
                    "runtime": {"runtime": "agent", "agent_id": "agent-1"}
                })
                .to_string(),
            )
            .create();
        let flat = server
            .mock("GET", "/api/auth/me")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"user_id": "user-1", "auth_type": "api_key", "runtime": "agent", "agent_id": "agent-2"}).to_string())
            .create();
        let absent = server
            .mock("GET", "/api/auth/me")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"user_id": "user-1", "auth_type": "user"}).to_string())
            .create();

        let client = client(&server);
        let nested_identity = client.auth_me().unwrap();
        assert!(nested_identity.is_runtime_agent());
        assert_eq!(nested_identity.runtime_agent_id(), Some("agent-1"));

        let flat_identity = client.auth_me().unwrap();
        assert_eq!(flat_identity.runtime_agent_id(), Some("agent-2"));

        let none_identity = client.auth_me().unwrap();
        assert!(!none_identity.is_runtime_agent());
        assert!(none_identity.runtime.is_none());
        nested.assert();
        flat.assert();
        absent.assert();
    }

    #[test]
    fn subscription_endpoints_parse_the_real_shapes() {
        let mut server = Server::new();
        let summary = server
            .mock("GET", "/agents/subscriptions/summary")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "effective_plan_id": "team",
                    "current_subscription_id": "sub-1",
                    "current_entitlement_id": "ent-1",
                    "pooled_tpm_limit": 40000,
                    "pooled_rpm_limit": 100,
                    "pooled_tpd": 5000000,
                    "active_subscription_count": 1,
                    "active_entitlement_count": 1,
                    "billing_reset_at": "2026-10-01T00:00:00Z",
                    "entitlements": {"effective_plan_id": "team", "pooled_tpm_limit": 40000},
                    "entitlement_items": [{"id": "ent-1", "plan_id": "team", "provider": "stripe", "status": "active"}],
                    "active_subscriptions": [{"id": "sub-1", "plan_id": "team", "provider": "stripe", "status": "active", "quantity": 1, "current_period_end": "2026-10-01T00:00:00Z", "trial": {"active": true, "days": "7", "seconds_remaining": 600}}],
                    "subscriptions": [{"id": "sub-1", "plan_id": "team", "provider": "stripe", "status": "active"}],
                    "user": {"user_id": "user-1", "email": "user@example.com"}
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let subscriptions = server
            .mock("GET", "/agents/subscriptions")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"items": [{"id": "sub-1", "plan_id": "team", "provider": "stripe", "status": "active", "can_cancel": true, "is_current": true}], "current_subscription_id": "sub-1", "effective_plan_id": "team"}).to_string())
            .expect(1)
            .create();
        let cancel = server
            .mock("POST", "/agents/subscriptions/sub-1/cancel")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"ok": true, "message": "canceled"}).to_string())
            .expect(1)
            .create();
        let update = server
            .mock("POST", "/agents/subscriptions/sub-1/update")
            .match_body(Matcher::Json(json!({"plan_id": "pro", "quantity": 2})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"ok": true, "message": "updated", "subscription": {"id": "sub-1", "plan_id": "pro", "provider": "stripe", "status": "active"}}).to_string())
            .expect(1)
            .create();
        let instances = server
            .mock("GET", "/agents/entitlements/instances")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"items": [{"id": "ent-1", "plan_id": "team", "provider": "stripe", "status": "active", "active_agent_count": 2}]}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        let parsed_summary = client.subscription_summary().unwrap();
        assert_eq!(parsed_summary.effective_plan_id, "team");
        assert_eq!(
            parsed_summary.current_subscription_id.as_deref(),
            Some("sub-1")
        );
        assert_eq!(parsed_summary.entitlements.pooled_tpm_limit, 40000);
        assert_eq!(parsed_summary.subscriptions.len(), 1);
        assert_eq!(
            parsed_summary.active_subscriptions[0]
                .trial
                .as_ref()
                .unwrap()
                .seconds_remaining,
            Some(600)
        );
        assert_eq!(
            parsed_summary.active_subscriptions[0].period_end(),
            Some("2026-10-01T00:00:00Z")
        );
        assert_eq!(
            parsed_summary.user.email.as_deref(),
            Some("user@example.com")
        );

        let list = client.subscriptions().unwrap();
        assert_eq!(list.items.len(), 1);
        assert!(list.items[0].can_cancel);

        assert_eq!(client.cancel_subscription("sub-1").unwrap()["ok"], true);

        let updated = client.update_subscription("sub-1", "pro", 2).unwrap();
        assert!(updated.ok);
        assert_eq!(updated.subscription.unwrap().plan_id, "pro");

        let parsed_instances = client.entitlement_instances().unwrap();
        assert_eq!(parsed_instances.len(), 1);
        assert_eq!(parsed_instances[0].active_agent_count, 2);

        summary.assert();
        subscriptions.assert();
        cancel.assert();
        update.assert();
        instances.assert();
    }

    #[test]
    fn usage_endpoints_parse_summaries_history_keys_and_agents() {
        let mut server = Server::new();
        let summary = server
            .mock("GET", "/agents/usage")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"total_tokens": 100, "prompt_tokens": 60, "completion_tokens": 40, "request_count": 3, "active_keys": 2, "current_tpm": 1000, "current_rpm": 10, "period": "30d"}).to_string())
            .expect(1)
            .create();
        let history = server
            .mock("GET", "/agents/usage/history")
            .match_query(Matcher::UrlEncoded("days".into(), "7".into()))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"history": [{"date": "2026-09-08", "total_tokens": 100, "prompt_tokens": 60, "completion_tokens": 40, "requests": 3}], "days": 7}).to_string())
            .expect(1)
            .create();
        let keys = server
            .mock("GET", "/agents/usage/keys")
            .match_query(Matcher::UrlEncoded("days".into(), "7".into()))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"keys": [{"key_hash": "sk-hash", "name": "default", "total_tokens": 100, "prompt_tokens": 60, "completion_tokens": 40, "requests": 3}], "days": 7}).to_string())
            .expect(1)
            .create();
        let agents = server
            .mock("GET", "/agents/usage/agents")
            .match_query(Matcher::UrlEncoded("days".into(), "1".into()))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"agents": [{"agent_id": "agent-1", "name": "demo", "managed": true, "avatar_url": null, "total_tokens": 100, "prompt_tokens": 60, "completion_tokens": 40, "requests": 3}], "unattributed": {"total_tokens": 0, "prompt_tokens": 0, "completion_tokens": 0, "requests": 0}, "days": 1}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        assert_eq!(client.usage_summary().unwrap().current_tpm, 1000);
        assert_eq!(
            client.usage_history(7).unwrap().history[0].date,
            "2026-09-08"
        );
        assert_eq!(client.usage_keys(7).unwrap().keys[0].name, "default");
        let parsed_agents = client.usage_agents(1).unwrap();
        assert_eq!(parsed_agents.agents[0].agent_id.as_deref(), Some("agent-1"));
        assert_eq!(parsed_agents.agents[0].metrics.total_tokens, 100);

        summary.assert();
        history.assert();
        keys.assert();
        agents.assert();
    }

    #[test]
    fn billing_profile_info_and_payments_round_trip() {
        let mut server = Server::new();
        let info = server
            .mock("GET", "/agents/billing/info")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"address": ["One Way", "SF"], "email": "billing@example.com"}).to_string(),
            )
            .expect(1)
            .create();
        let profile_get = server
            .mock("GET", "/agents/billing/profile")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"company_billing": {"address": [], "email": "billing@example.com"}, "profile": {"billing_name": "Jane", "billing_country": "US"}}).to_string())
            .expect(1)
            .create();
        let profile_put = server
            .mock("PUT", "/agents/billing/profile")
            .match_body(Matcher::PartialJson(json!({"billing_name": "Jane"})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"company_billing": {"address": [], "email": "billing@example.com"}, "profile": {"billing_name": "Jane"}, "synced_stripe_customer_ids": ["cus_1"]}).to_string())
            .expect(1)
            .create();
        let payments = server
            .mock("GET", "/agents/billing/payments")
            .match_query(Matcher::AllOf(vec![
                Matcher::UrlEncoded("limit".into(), "25".into()),
                Matcher::UrlEncoded("provider".into(), "stripe".into()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"items": [{"id": "pay-1", "user_id": "user-1", "provider": "stripe", "status": "paid", "amount": "25.00", "currency": "usd"}]}).to_string())
            .expect(1)
            .create();
        let payment = server
            .mock("GET", "/agents/billing/payments/pay-1")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "pay-1", "user_id": "user-1", "provider": "stripe", "status": "paid", "amount": "25.00", "currency": "usd", "subscription": {"id": "sub-1", "plan_id": "team", "provider": "stripe", "status": "active", "current_period_end": "2026-10-01T00:00:00Z"}}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        assert_eq!(client.billing_info().unwrap().email, "billing@example.com");
        assert_eq!(
            client
                .billing_profile()
                .unwrap()
                .profile
                .unwrap()
                .billing_name
                .as_deref(),
            Some("Jane")
        );
        assert_eq!(
            client
                .update_billing_profile(&HyperAgentBillingProfileFields {
                    billing_name: Some("Jane".to_owned()),
                    ..Default::default()
                })
                .unwrap()
                .synced_stripe_customer_ids,
            Some(vec!["cus_1".to_owned()])
        );
        assert_eq!(
            client
                .payments(Some(25), Some("stripe"), None)
                .unwrap()
                .items[0]
                .id,
            "pay-1"
        );
        assert_eq!(
            client
                .payment("pay-1")
                .unwrap()
                .subscription
                .unwrap()
                .plan_id,
            "team"
        );

        info.assert();
        profile_get.assert();
        profile_put.assert();
        payments.assert();
        payment.assert();
    }

    #[test]
    fn stripe_checkout_and_billing_portal_parse_their_responses() {
        let mut server = Server::new();
        let checkout = server
            .mock("POST", "/agents/stripe/team")
            .match_body(Matcher::Json(
                json!({"success_url": "https://example.com/ok", "quantity": 2}),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"checkout_url": "https://checkout.stripe.com/session"}).to_string())
            .expect(1)
            .create();
        let portal = server
            .mock("POST", "/agents/stripe/billing-portal")
            .match_body(Matcher::Json(json!({"return_url": "https://example.com/back", "flow_data": {"type": "payment_method_update"}})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "bps_1", "url": "https://billing.stripe.com/portal"}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        let checkout_result = client
            .create_stripe_checkout("team", Some("https://example.com/ok"), None, Some(2))
            .unwrap();
        assert_eq!(
            checkout_result.checkout_url,
            "https://checkout.stripe.com/session"
        );

        let portal_result = client
            .create_stripe_billing_portal_session(
                "https://example.com/back",
                Some("payment_method_update"),
            )
            .unwrap();
        assert_eq!(portal_result.url, "https://billing.stripe.com/portal");

        checkout.assert();
        portal.assert();
    }

    #[test]
    fn agents_me_parses_the_agent_product_account_view() {
        let mut server = Server::new();
        let me = server
            .mock("GET", "/agents/me")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"user_id": "user-1", "orchestra_user_id": "user-1", "team_id": "team-1", "plan_id": "team", "auth_type": "user", "capabilities": ["flows:*"], "auth_capabilities": ["agents"], "has_active_subscription": true, "key_name": "default"}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        let parsed_me = client.agents_me().unwrap();
        assert_eq!(parsed_me.team_id, "team-1");
        assert_eq!(parsed_me.capabilities, ["flows:*"]);
        assert!(parsed_me.has_active_subscription);
        me.assert();
    }

    #[test]
    fn deployment_token_key_and_logs_routes_parse_their_payloads() {
        let mut server = Server::new();
        let token = server
            .mock("GET", "/agents/deployments/agent-1/token")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"agent_id": "agent-1", "token": "fresh-token", "expires_at": "2026-09-09T00:00:00Z"}).to_string())
            .expect(1)
            .create();
        let scoped = server
            .mock("POST", "/agents/deployments/agent-1/keys")
            .match_body(Matcher::Json(json!({"name": "child"})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"key_id": "key-9", "name": "child", "api_key": "scoped-secret"}).to_string(),
            )
            .expect(1)
            .create();
        let logs_token = server
            .mock("POST", "/agents/deployments/agent-1/logs/token")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"agent_id": "agent-1", "token": "logs-token", "expires_at": "2026-09-09T00:00:00Z", "ws_url": "wss://example/ws/logs/agent-1"}).to_string())
            .expect(1)
            .create();
        let logs = server
            .mock("GET", "/agents/deployments/agent-1/logs")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"logs": "a\nb\nc"}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        let refreshed = client.refresh_deployment_token("agent-1").unwrap();
        assert_eq!(refreshed.agent_id, "agent-1");
        assert_eq!(refreshed.token, "fresh-token");

        let scoped_key = client
            .create_scoped_deployment_key("agent-1", Some("child"))
            .unwrap();
        assert_eq!(scoped_key.api_key.as_deref(), Some("scoped-secret"));

        let parsed_logs_token = client.deployment_logs_token("agent-1").unwrap();
        assert_eq!(parsed_logs_token.token, "logs-token");

        assert_eq!(client.deployment_logs("agent-1", Some(2)).unwrap(), "b\nc");

        token.assert();
        scoped.assert();
        logs_token.assert();
        logs.assert();
    }

    #[test]
    fn web_search_uses_the_subscription_token_header() {
        let mut server = Server::new();
        let search = server
            .mock("GET", "/agents/brave/res/v1/web/search")
            .match_header("x-subscription-token", "test-credential")
            .match_query(Matcher::AllOf(vec![
                Matcher::UrlEncoded("q".into(), "hypercli".into()),
                Matcher::UrlEncoded("count".into(), "5".into()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"web": {"results": []}}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        let result = client.web_search("hypercli", 5, &BTreeMap::new()).unwrap();

        assert!(result["web"]["results"].is_array());
        search.assert();
    }

    #[test]
    fn status_gets_the_compact_platform_status() {
        let mut server = Server::new();
        let status = server
            .mock("GET", "/agents/status")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"ok": true}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        assert_eq!(client.status().unwrap()["ok"], true);
        status.assert();
    }

    #[test]
    fn agent_types_parse_the_advertised_catalog() {
        let mut server = Server::new();
        let types = server
            .mock("GET", "/agents/types")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "types": [
                        {"id": "small", "name": "Small", "cpu": 2, "memory": 4},
                        {"id": "large", "name": "Large", "cpu": 8, "memory": 16}
                    ],
                    "plans": [
                        {"id": "team", "name": "Team", "price": 99, "agents": 5, "agent_type": "small", "highlighted": true}
                    ]
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let client = client(&server);

        let catalog = client.agent_types().unwrap();
        assert_eq!(catalog.types.len(), 2);
        assert_eq!(catalog.types[0].id, "small");
        assert_eq!(catalog.types[1].cpu, 8.0);
        assert_eq!(catalog.types[1].memory, 16);
        assert_eq!(catalog.plans.len(), 1);
        assert_eq!(catalog.plans[0].agent_type, "small");
        assert!(catalog.plans[0].highlighted);
        types.assert();
    }

    #[test]
    fn balance_purchase_and_grant_redemption_match_the_billing_contract() {
        let mut server = Server::new();
        let purchase = server
            .mock("POST", "/agents/billing/balance/team")
            .match_body(Matcher::Json(
                json!({"duration": 2_592_000, "tags": ["promo"], "extend_existing": true}),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "grant": {
                        "id": "grant-1", "user_id": "user-1", "entitlement_id": "ent-1",
                        "type": "balance_purchase", "plan_id": "team", "duration": 2_592_000,
                        "tags": ["promo"], "applied_at": "2026-09-01T00:00:00Z"
                    },
                    "entitlement": {"id": "ent-1", "plan_id": "team", "status": "active", "tpm_limit": 1000},
                    "payment": {"id": "pay-1", "provider": "balance", "status": "paid", "amount": "0.00", "currency": "usd"}
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let redeem = server
            .mock("POST", "/agents/billing/grants/redeem")
            .match_body(Matcher::Json(json!({"code": "GRANT-CODE"})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "grant": {"id": "grant-2", "type": "code", "plan_id": "team", "duration": 2_592_000, "code": "GRANT-CODE"},
                    "entitlement": {"id": "ent-2", "plan_id": "team", "status": "active"}
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let client = client(&server);

        let purchased = client
            .purchase_entitlement_from_balance(
                "team",
                2_592_000,
                Some(&["promo".to_owned()]),
                Some(true),
            )
            .unwrap();
        assert_eq!(purchased.grant.grant_type, "balance_purchase");
        assert_eq!(purchased.grant.duration, 2_592_000);
        assert_eq!(purchased.entitlement.id, "ent-1");
        assert_eq!(purchased.entitlement.tpm_limit, 1000);
        assert_eq!(purchased.payment.unwrap().provider, "balance");

        let redeemed = client.redeem_grant_code("GRANT-CODE", None).unwrap();
        assert_eq!(redeemed.grant.code.as_deref(), Some("GRANT-CODE"));
        assert_eq!(redeemed.entitlement.id, "ent-2");
        assert!(redeemed.payment.is_none());

        assert!(client
            .purchase_entitlement_from_balance("  ", 60, None, None)
            .is_err());
        assert!(client.redeem_grant_code("", None).is_err());
        purchase.assert();
        redeem.assert();
    }

    #[test]
    fn purchase_via_x402_posts_to_the_canonical_plan_route() {
        let mut server = Server::new();
        let checkout = server
            .mock("POST", "/agents/x402/team")
            .match_body(Matcher::Json(json!({"quantity": 2})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "ok": true, "key": "sk-x402", "plan_id": "team", "quantity": 2,
                    "bundle": {"small": 10}, "amount_paid": "198", "duration_days": 30,
                    "expires_at": "2026-10-01T00:00:00Z", "tpm_limit": 2000, "rpm_limit": 60
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let client = client(&server);

        let purchased = client.purchase_via_x402("team", Some(2)).unwrap();
        assert!(purchased.ok);
        assert_eq!(purchased.key, "sk-x402");
        assert_eq!(purchased.bundle["small"], 10);
        assert_eq!(purchased.tpm_limit, 2000);

        assert!(client.purchase_via_x402(" ", None).is_err());
        checkout.assert();
    }

    async fn accept_deployment_logs_socket(
        listener: &TcpListener,
        captured_query: Arc<Mutex<Option<String>>>,
    ) -> WebSocketStream<TcpStream> {
        let (stream, _) = listener.accept().await.unwrap();
        #[allow(clippy::result_large_err)]
        accept_hdr_async(
            stream,
            |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                *captured_query.lock().unwrap() =
                    Some(request.uri().query().unwrap_or_default().to_owned());
                Ok(response)
            },
        )
        .await
        .unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn deployment_logs_subscription_replays_history_then_stops_without_follow() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/logs/agent-1", listener.local_addr().unwrap());
        let captured_query = Arc::new(Mutex::new(None));
        let query_sink = Arc::clone(&captured_query);
        let websocket = tokio::spawn(async move {
            let mut socket = accept_deployment_logs_socket(&listener, query_sink).await;
            let _ = socket
                .send(Message::Text(
                    json!({"event": "log", "log": "history-1"})
                        .to_string()
                        .into(),
                ))
                .await;
            let _ = socket
                .send(Message::Text("a plain line".to_owned().into()))
                .await;
            let _ = socket
                .send(Message::Text(
                    json!({"event": "history_end"}).to_string().into(),
                ))
                .await;
            tokio::time::sleep(Duration::from_secs(2)).await;
        });
        let mut server = Server::new_async().await;
        let token = server
            .mock("POST", "/agents/deployments/agent-1/logs/token")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"agent_id": "agent-1", "token": "logs-token", "expires_at": "2026-09-09T00:00:00Z", "ws_url": ws_url}).to_string())
            .expect(1)
            .create_async()
            .await;
        let logs_client = client_for_async_test(&server).await;

        let captured = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&captured);
        let handler = move |line: &str| sink.lock().unwrap().push(line.to_owned());
        let options = DeploymentLogsSubscribeOptions {
            tail_lines: 50,
            follow: false,
            ..Default::default()
        };
        logs_client
            .subscribe_deployment_logs("agent-1", &options, handler)
            .await
            .unwrap();

        assert_eq!(
            captured.lock().unwrap().as_slice(),
            ["history-1".to_owned(), "a plain line".to_owned()]
        );
        let query = captured_query.lock().unwrap().clone().unwrap();
        let pairs: BTreeMap<String, String> = url::form_urlencoded::parse(query.as_bytes())
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        assert_eq!(pairs["token"], "logs-token");
        assert_eq!(pairs["container"], "reef");
        assert_eq!(pairs["tail_lines"], "50");
        websocket.abort();
        let _ = websocket.await;
        token.assert_async().await;
        drop(token);
        tokio::task::spawn_blocking(move || drop(server))
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn deployment_logs_subscription_streams_live_lines_until_close() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/logs/agent-1", listener.local_addr().unwrap());
        let websocket = tokio::spawn(async move {
            let mut socket =
                accept_deployment_logs_socket(&listener, Arc::new(Mutex::new(None))).await;
            let _ = socket
                .send(Message::Text(
                    json!({"event": "log", "log": "history-1"})
                        .to_string()
                        .into(),
                ))
                .await;
            let _ = socket
                .send(Message::Text(
                    json!({"event": "history_end"}).to_string().into(),
                ))
                .await;
            let _ = socket
                .send(Message::Text(
                    json!({"event": "log", "log": "live-1"}).to_string().into(),
                ))
                .await;
            let _ = socket.close(None).await;
        });
        let mut server = Server::new_async().await;
        let token = server
            .mock("POST", "/agents/deployments/agent-1/logs/token")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"agent_id": "agent-1", "token": "logs-token", "expires_at": "2026-09-09T00:00:00Z", "ws_url": ws_url}).to_string())
            .expect(1)
            .create_async()
            .await;
        let logs_client = client_for_async_test(&server).await;

        let captured = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&captured);
        let handler = move |line: &str| sink.lock().unwrap().push(line.to_owned());
        logs_client
            .subscribe_deployment_logs(
                "agent-1",
                &DeploymentLogsSubscribeOptions::default(),
                handler,
            )
            .await
            .unwrap();

        assert_eq!(
            captured.lock().unwrap().as_slice(),
            ["history-1".to_owned(), "live-1".to_owned()]
        );
        websocket.abort();
        let _ = websocket.await;
        token.assert_async().await;
        drop(token);
        tokio::task::spawn_blocking(move || drop(server))
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn deployment_logs_subscription_surfaces_error_frames() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_url = format!("ws://{}/ws/logs/agent-1", listener.local_addr().unwrap());
        let websocket = tokio::spawn(async move {
            let mut socket =
                accept_deployment_logs_socket(&listener, Arc::new(Mutex::new(None))).await;
            let _ = socket
                .send(Message::Text(
                    json!({"event": "error", "detail": "logs backend lost"})
                        .to_string()
                        .into(),
                ))
                .await;
            tokio::time::sleep(Duration::from_secs(2)).await;
        });
        let mut server = Server::new_async().await;
        let token = server
            .mock("POST", "/agents/deployments/agent-1/logs/token")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"agent_id": "agent-1", "token": "logs-token", "expires_at": "2026-09-09T00:00:00Z", "ws_url": ws_url}).to_string())
            .expect(1)
            .create_async()
            .await;
        let logs_client = client_for_async_test(&server).await;

        let error = logs_client
            .subscribe_deployment_logs(
                "agent-1",
                &DeploymentLogsSubscribeOptions::default(),
                |_| {},
            )
            .await
            .unwrap_err();
        assert!(
            matches!(error, HyperCliError::InvalidResponse(detail) if detail == "logs backend lost")
        );
        websocket.abort();
        let _ = websocket.await;
        token.assert_async().await;
        drop(token);
        tokio::task::spawn_blocking(move || drop(server))
            .await
            .unwrap();
    }

    #[test]
    fn slack_helpers_normalize_the_relay_and_round_trip_the_install_flow() {
        let mut server = mockito::Server::new();
        let attach = server
            .mock("POST", "/slack/agents/deployment-1/relay")
            .match_header("authorization", "Bearer test-credential")
            .match_body(mockito::Matcher::Json(json!({
                "allowed_channel_id": "C123", "allowed_user_id": "U9",
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"ok": true, "config": {"relay": "should-not-leak"}}).to_string())
            .expect(1)
            .create();
        let conversations = server
            .mock("GET", "/slack/directory/conversations")
            .match_query(mockito::Matcher::AllOf(vec![
                mockito::Matcher::UrlEncoded("cursor".into(), "next".into()),
                mockito::Matcher::UrlEncoded("limit".into(), "25".into()),
                mockito::Matcher::UrlEncoded("types".into(), "public_channel".into()),
            ]))
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"channels": [], "response_metadata": {"next_cursor": ""}}).to_string(),
            )
            .expect(1)
            .create();
        let users = server
            .mock("GET", "/slack/directory/users")
            .match_header("authorization", "Bearer relay-token")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"members": [{"id": "U1", "name": "uma"}]}).to_string())
            .expect(1)
            .create();
        let oauth = server
            .mock("GET", "/slack/oauth/start")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"authorize_url": "https://slack.com/oauth/authorize", "expires_at": "expire"})
                    .to_string(),
            )
            .expect(1)
            .create();
        let install = server
            .mock("GET", "/slack/install")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "connected": true, "team_id": "T1", "team_name": "Crew",
                    "bot_user_id": "B1", "installer_user_id": "U9", "updated_at": "soon",
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let client = HyperCliClient::new(ClientConfig {
            api_base: Url::parse("https://unused.example/agents").unwrap(),
            api_key: SecretString::from("test-credential"),
            trace_file: None,
            timeout: None,
        })
        .unwrap();
        // Relay alias folding and scheme defaulting.
        assert_eq!(
            HyperCliClient::normalize_slack_relay_base_url("api.agents.hypercli.com"),
            "https://api.hypercli.com"
        );
        assert_eq!(
            HyperCliClient::normalize_slack_relay_base_url("api.agents.dev.hypercli.com"),
            "https://api.dev.hypercli.com"
        );
        assert_eq!(
            HyperCliClient::normalize_slack_relay_base_url("ftp://x"),
            ""
        );
        let base = server.url();
        let result = client
            .attach_slack_relay_agent("deployment-1", &base, None, Some("C123"), Some("U9"))
            .unwrap();
        assert!(
            !serde_json::to_string(&result)
                .unwrap()
                .contains("should-not-leak"),
            "the stored launch config detail never rides the receipt: {result}"
        );
        let conversations_payload = client
            .list_slack_directory_conversations(
                &base,
                None,
                Some("next"),
                Some(25),
                Some("public_channel"),
            )
            .unwrap();
        assert!(conversations_payload.get("channels").is_some());
        let users_payload = client
            .list_slack_directory_users(&base, Some("relay-token"), None, None)
            .unwrap();
        assert_eq!(users_payload["members"][0]["id"], "U1");
        let started = client.start_slack_oauth(&base, None).unwrap();
        assert_eq!(started.authorize_url, "https://slack.com/oauth/authorize");
        assert_eq!(started.expires_at.as_deref(), Some("expire"));
        let status = client.get_slack_install_status(&base, None).unwrap();
        assert!(status.connected);
        assert_eq!(status.team_id.as_deref(), Some("T1"));
        assert_eq!(status.bot_user_id.as_deref(), Some("B1"));
        for mock in [attach, conversations, users, oauth, install] {
            mock.assert();
        }
    }
}
