//! Async ACP (Agent Client Protocol) client for coding agents.
//!
//! Vanilla ACP v1 throughout. Both prompt helpers wait for the correlated native
//! terminal result. Platform history and receipt readers are separate APIs;
//! attachment uses supported session/resume without replay or turn resubmission.
//!
//! Parity across sibling SDKs:
//!
//! - TypeScript SDK (`ts-sdk/src/acp.ts`): full client with reconnect
//!   backoff, session replay via `session/resume`, pooled update listeners, and
//!   terminal-close classification.
//! - Python SDK (`py-sdk/hypercli/acp.py`): minimal one-shot client with the same
//!   framing and capability gate and no auto-reconnect.
//! - Rust SDK (this module): mirrors the Python client. One session per
//!   connection; reconnect policy is the caller's business.
//!
//! Retry policy (mirrors the TypeScript/Python clients):
//!
//! - Failures before a `session/prompt` frame is ever sent — dial, WS
//!   handshake, `initialize`, session setup — surface as
//!   [`AcpError::Retryable`]. Restarting the whole operation is safe because
//!   no agent work can have started.
//! - Once a `session/prompt` frame has been sent, an in-flight turn is NEVER
//!   retried: the prompt may still reach the agent, so resending risks
//!   duplicate execution. Post-send failures surface as
//!   [`AcpError::AmbiguousDelivery`]; callers must reconcile by inspecting the
//!   Backend's REST message history before deciding
//!   whether to re-issue the prompt.
//! - JSON-RPC error responses from the agent surface as
//!   [`AcpError::Request`] and are terminal protocol failures (not transport
//!   noise).
//!
//! The default permission policy matches the sibling SDKs: a raw client never
//! auto-approves — inbound `session/request_permission` requests are answered
//! with the `cancelled` outcome, and unknown inbound requests get a JSON-RPC
//! `method not found` error.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{handshake::client::generate_key, protocol::WebSocketConfig, Message},
    WebSocketStream,
};
use url::Url;

use crate::first_message::FirstMessageMetadata;
use crate::{HyperCliClient, HyperCliError};

mod session_model;
pub use session_model::{SessionModel, SessionModelCatalog, SessionModelChoice, SessionModelError};

// Host/backend envelope: 25,000,000 decoded image bytes need 33,333,336
// base64 bytes, potentially duplicated in native tool rawOutput. This raises
// transport capacity only; it does not inspect or filter live content.
const ACP_MESSAGE_BYTES: usize = 100_000_000;

/// Errors from platform default acquisition or the subsequent ACP operation.
#[derive(Debug, Error)]
pub enum AcpSetupError {
    #[error(transparent)]
    Platform(#[from] HyperCliError),
    #[error(transparent)]
    Acp(#[from] AcpError),
}

impl HyperCliClient {
    /// Dial a platform ACP bridge with authenticated, lazy session-setup recovery.
    /// The bridge URL/token are supplied by the caller; initialization is explicit.
    pub async fn connect_acp(
        &self,
        url: &str,
        token: &str,
        agent_id: &str,
    ) -> Result<AcpClient, AcpError> {
        self.connect_proxy(url, token, agent_id, None).await
    }

    /// Opt in to best-effort product history hints on the platform proxy.
    /// A full or dropped receiver never blocks native ACP traffic.
    pub async fn connect_acp_with_artifact_notices(
        &self,
        url: &str,
        token: &str,
        agent_id: &str,
        notices: mpsc::Sender<String>,
    ) -> Result<AcpClient, AcpError> {
        self.connect_proxy(url, token, agent_id, Some(notices))
            .await
    }

    async fn connect_proxy(
        &self,
        url: &str,
        token: &str,
        agent_id: &str,
        notices: Option<mpsc::Sender<String>>,
    ) -> Result<AcpClient, AcpError> {
        let mut client = AcpClient::connect_inner(url, token, notices).await?;
        client.setup_context = Some(crate::sessions::SessionSetupContext::new(self, agent_id));
        Ok(client)
    }

    /// Read the runtime-owned launch cwd through the existing platform API.
    /// The value is opaque to the SDK; no local path resolution is performed.
    pub async fn deployment_runtime_cwd(
        &self,
        deployment_id: &str,
    ) -> Result<String, HyperCliError> {
        #[derive(Deserialize)]
        struct RuntimePaths {
            cwd: String,
        }
        let mut url = self.api_base.clone();
        url.set_query(None);
        url.set_fragment(None);
        url.path_segments_mut()
            .map_err(|_| HyperCliError::InvalidResponse("invalid agents API base".into()))?
            .pop_if_empty()
            .extend(["deployments", deployment_id, "runtime-paths"]);
        let response = self
            .async_http
            .get(url)
            .bearer_auth(self.api_key.expose_secret())
            .send()
            .await
            .map_err(|error| HyperCliError::Transport(error.without_url().to_string()))?;
        if !response.status().is_success() {
            return Err(HyperCliError::Status(response.status()));
        }
        let paths: RuntimePaths = response
            .json()
            .await
            .map_err(|error| HyperCliError::InvalidResponse(error.without_url().to_string()))?;
        Ok(paths.cwd)
    }
}

/// ACP protocol version sent in `initialize`.
pub const ACP_PROTOCOL_VERSION: u64 = 1;
/// Default WebSocket dial timeout, mirroring the Python client.
pub const DEFAULT_OPEN_TIMEOUT: Duration = Duration::from_secs(30);

const PROMPT_METHOD: &str = "session/prompt";

/// Stream of `session/update` notification params; see [`AcpClient::take_updates`].
pub type AcpUpdateReceiver = mpsc::UnboundedReceiver<Value>;

/// Optional capabilities for the first ACP v1 handshake on this connection.
#[derive(Clone, Copy, Debug, Default)]
pub struct AcpInitializeOptions {
    /// Receive announced child sessions on the parent's existing update stream.
    pub subagents: bool,
}

/// Borrowed view of a standard child announcement or patch. A tool reference
/// or directed message does not establish a parent/child relationship.
#[derive(Debug)]
pub struct SubagentUpdate<'a> {
    pub parent_session_id: &'a str,
    pub child_session_id: &'a str,
    /// Unmodified update, preserving absent fields, explicit nulls and extensions.
    pub patch: &'a Value,
}

impl<'a> SubagentUpdate<'a> {
    /// Inspect notification params from `take_updates`, or a full notification
    /// from `take_update_frames`. This does not grant authority over the child.
    pub fn from_update(value: &'a Value) -> Option<Self> {
        let params = match value.get("method") {
            None => value,
            Some(method) if method == "session/update" && value.get("id").is_none() => {
                value.get("params")?
            }
            _ => return None,
        };
        let patch = params.get("update")?;
        if patch.get("sessionUpdate")? != "subagent_update" {
            return None;
        }
        Some(Self {
            parent_session_id: params.get("sessionId")?.as_str()?,
            child_session_id: patch.get("sessionId")?.as_str()?,
            patch,
        })
    }
}

/// A live ACP permission request. Dropping it declines the request. The
/// response preserves the original JSON-RPC ID and only accepts offered IDs.
pub struct PermissionRequest {
    frame: Value,
    outbound: Option<mpsc::UnboundedSender<Outbound>>,
}

impl PermissionRequest {
    pub fn params(&self) -> &Value {
        &self.frame["params"]
    }

    #[expect(
        clippy::result_large_err,
        reason = "Preserve the public AcpError return type for permission selection"
    )]
    pub fn select(mut self, option: &str) -> Result<(), AcpError> {
        if option.is_empty()
            || self.params()["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|o| o["optionId"] == option)
                .count()
                != 1
        {
            return Err(AcpError::Protocol("Invalid permission option".into()));
        }
        self.send(json!({"outcome":"selected","optionId":option}))
    }

    #[expect(
        clippy::result_large_err,
        reason = "Return AcpError::Closed directly to select without boxing"
    )]
    fn send(&mut self, outcome: Value) -> Result<(), AcpError> {
        let reply = json!({"jsonrpc":"2.0","id":self.frame["id"],"result":{"outcome":outcome}});
        self.outbound
            .take()
            .ok_or(AcpError::Closed)?
            .send((Message::Text(reply.to_string().into()), None))
            .map_err(|_| AcpError::Closed)
    }
}

impl Drop for PermissionRequest {
    fn drop(&mut self) {
        if self.outbound.is_some() {
            let _ = self.send(json!({"outcome":"cancelled"}));
        }
    }
}

enum WriteCompletion {
    Guard(Box<dyn Send>),
    Flushed(oneshot::Sender<()>),
}
type Outbound = (Message, Option<WriteCompletion>);

/// ACP client failure with retry-safety classification.
///
/// Use [`AcpError::is_retryable`] and [`AcpError::is_ambiguous`] to decide
/// whether an operation may be restarted from scratch. Both are false for
/// terminal protocol failures (`Startup`, `Request`, `Unavailable`, `Closed`,
/// `Protocol`).
#[derive(Debug, Error)]
pub enum AcpError {
    /// Platform setup recovery failed before the ACP request was sent.
    #[error(transparent)]
    Setup(#[from] HyperCliError),
    /// Pre-prompt failure: connect, handshake, `initialize`, or session setup.
    /// No `session/prompt` frame was ever sent, so restarting the whole
    /// operation from scratch cannot duplicate agent work.
    #[error("ACP pre-prompt failure (safe to retry from scratch): {0}")]
    Retryable(String),
    /// Post-prompt-send failure: the turn may still reach the agent.
    ///
    /// NEVER auto-retry on this error: the prompt may have been delivered and
    /// the agent may already be executing it, so resending risks duplicate
    /// execution. Reconcile by inspecting the agent's session state before
    /// re-issuing the prompt.
    #[error(
        "ACP delivery is uncertain after session/prompt ({detail}); \
         not retrying to avoid duplicate execution — the prompt may still reach the \
         agent; inspect the platform REST session history \
         before re-issuing the prompt"
    )]
    AmbiguousDelivery {
        /// Underlying transport failure text for diagnostics.
        detail: String,
    },
    /// JSON-RPC error response from the agent (terminal protocol failure).
    #[error("ACP {method} failed: code={code:?} message={message}")]
    Request {
        /// Requested JSON-RPC method that was rejected.
        method: String,
        /// JSON-RPC error code, when present.
        code: Option<i64>,
        /// JSON-RPC error message.
        message: String,
        /// Opaque peer error data, including an explicitly supplied null.
        data: Option<Value>,
    },
    /// Product session-startup refusal (`sessionStartupError` product frame,
    /// not a JSON-RPC response): the host refused to start the session behind
    /// the request, the operation was not forwarded, and the connection
    /// remains open.
    #[error("ACP session startup was refused (unavailable): {message}")]
    Startup {
        /// Host-reported refusal message.
        message: String,
    },
    /// A capability-gated helper hit an agent that does not advertise it.
    #[error("{capability} is not available: {detail}")]
    Unavailable {
        /// Gated capability, e.g. `session/load`.
        capability: String,
        /// Why the capability is missing.
        detail: String,
    },
    /// The client was closed or a protocol violation destroyed the frame flow.
    #[error("ACP client is closed")]
    Closed,
    /// The bridge sent a frame that violates the JSON-RPC/ACP framing rules.
    #[error("ACP protocol violation: {0}")]
    Protocol(String),
}

impl AcpError {
    /// True when no `session/prompt` frame was ever sent and restarting the
    /// whole operation from scratch cannot duplicate agent work.
    pub fn is_retryable(&self) -> bool {
        matches!(self, AcpError::Retryable(_))
    }

    /// True when a `session/prompt` frame may have reached the agent. Never
    /// auto-retry on this; reconcile session state first.
    pub fn is_ambiguous(&self) -> bool {
        matches!(self, AcpError::AmbiguousDelivery { .. })
    }
}

/// End-of-turn result of one `session/prompt` exchange.
#[derive(Debug, Clone)]
pub struct AcpPromptResult {
    /// Session that ran the turn.
    pub session_id: String,
    /// Agent-reported stop reason, when present.
    pub stop_reason: Option<String>,
    /// Raw `session/prompt` result payload.
    pub raw: Value,
}

/// One session configuration option and its current state, shaped by the
/// pinned ACP v1 schema: a single-value selector or a boolean toggle,
/// discriminated by the wire `type` tag.
///
/// The model helpers read `id`, `category` and the current value, so those
/// fields are typed. A select option's `options` list stays verbatim
/// [`Value`]. The high-level model helper projects flat and grouped choices;
/// `_meta` is carried uninterpreted. The raw resume/set payloads remain
/// available through the untyped
/// helpers ([`AcpClient::resume_room_session`] returns them verbatim).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SessionConfigOption {
    /// Single-value selector (dropdown) — the model selector's shape.
    #[serde(rename_all = "camelCase")]
    Select {
        /// Unique identifier for the configuration option.
        id: String,
        /// Human-readable label for the option.
        name: String,
        /// Optional description for display.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Optional UX-only semantic category, verbatim and forward-open.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        category: Option<String>,
        /// Reserved ACP extension metadata, preserved uninterpreted.
        #[serde(rename = "_meta", default, skip_serializing_if = "Option::is_none")]
        meta: Option<serde_json::Map<String, Value>>,
        /// The currently selected value id.
        current_value: String,
        /// The selectable values, verbatim (flat or grouped per the schema).
        options: Value,
    },
    /// Boolean on/off toggle.
    #[serde(rename_all = "camelCase")]
    Boolean {
        /// Unique identifier for the configuration option.
        id: String,
        /// Human-readable label for the option.
        name: String,
        /// Optional description for display.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Optional UX-only semantic category, verbatim and forward-open.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        category: Option<String>,
        /// Reserved ACP extension metadata, preserved uninterpreted.
        #[serde(rename = "_meta", default, skip_serializing_if = "Option::is_none")]
        meta: Option<serde_json::Map<String, Value>>,
        /// The current value of the toggle.
        current_value: bool,
    },
}

impl SessionConfigOption {
    /// The option's configuration id, sent verbatim on
    /// `session/set_config_option`.
    pub fn id(&self) -> &str {
        match self {
            Self::Select { id, .. } | Self::Boolean { id, .. } => id,
        }
    }

    /// The UX-only category, verbatim; `None` when the peer omitted it.
    pub fn category(&self) -> Option<&str> {
        match self {
            Self::Select { category, .. } | Self::Boolean { category, .. } => category.as_deref(),
        }
    }

    /// The currently selected value id; `None` on a boolean toggle, whose
    /// current state is not an id.
    pub fn current_value_id(&self) -> Option<&str> {
        match self {
            Self::Select { current_value, .. } => Some(current_value),
            Self::Boolean { .. } => None,
        }
    }
}

/// Parse one config-options container with the pinned v1 semantics: a
/// malformed container reads as no options and malformed entries are
/// skipped (schema `x-deserialize-default-on-error` /
/// `x-deserialize-skip-invalid-items`), exactly like the sibling
/// schema-typed clients. Nothing is fabricated or inferred.
fn parse_config_options(container: &Value) -> Vec<SessionConfigOption> {
    container
        .as_array()
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| serde_json::from_value(entry.clone()).ok())
                .collect()
        })
        .unwrap_or_default()
}

/// A session's last notification supersedes only replies that were already
/// outstanding for that session. The response itself remains peer-authored.
#[derive(Default)]
struct ConfigCatalog {
    revision: u64,
    sessions: HashMap<String, (u64, Vec<SessionConfigOption>)>,
}

impl ConfigCatalog {
    fn observed(&mut self, session_id: &str, options: Vec<SessionConfigOption>) {
        self.revision += 1;
        self.sessions
            .insert(session_id.to_owned(), (self.revision, options));
    }

    fn reply(&mut self, session_id: &str, started: u64, options: Vec<SessionConfigOption>) {
        let entry = self.sessions.entry(session_id.to_owned()).or_default();
        if entry.0 <= started {
            entry.1 = options;
        }
    }

    fn get(&self, session_id: &str) -> Option<&Vec<SessionConfigOption>> {
        self.sessions.get(session_id).map(|(_, options)| options)
    }
}

struct Pending {
    method: String,
    tx: oneshot::Sender<Result<(Value, Vec<Value>), AcpError>>,
    // Only opt-in prompt calls collect content. Removal of this request from
    // the pending table also ends observation, before the next frame dispatch.
    observe_session: Option<String>,
    chunks: Vec<Value>,
}

/// Scope guard that pops the pending-table entry if the awaiting request
/// future is dropped (caller-side cancellation). Without it, a caller-dropped
/// in-flight request would leave its entry in the table until the connection
/// dies or a response happens to arrive. On the resolve path the dispatcher
/// has already removed the entry, so the drop is a no-op.
struct PendingGuard {
    state: Arc<ConnState>,
    id: u64,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.state.pending.lock().unwrap().remove(&self.id);
    }
}

struct ConnState {
    attachments: tokio::sync::broadcast::Sender<Value>,
    permissions: Mutex<Option<mpsc::Sender<PermissionRequest>>>,
    chat_frames: AtomicBool,
    update_frames: AtomicBool,
    pending: Mutex<HashMap<u64, Pending>>,
    artifact_notices: Option<mpsc::Sender<String>>,
    /// Set once the connection can no longer deliver frames. Taking a new
    /// request after this point is pre-prompt-send by definition, so such
    /// requests fail as [`AcpError::Retryable`].
    dead: AtomicBool,
}

/// Classification of a connection-wide failure for pending requests.
enum Failure {
    /// Socket dropped/errored. Prompts in flight become ambiguous deliveries.
    Transport(String),
    /// Explicit client close.
    Closed,
}

fn fail_pending(state: &ConnState, failure: &Failure) {
    let mut pending = state.pending.lock().unwrap();
    // Mark dead inside the same critical section as the drain so a racing
    // request either observes `dead` or lands in the drain. Never both.
    state.dead.store(true, Ordering::SeqCst);
    for (_, pending_request) in pending.drain() {
        let is_prompt = pending_request.method == PROMPT_METHOD;
        let error = match failure {
            Failure::Transport(detail) => {
                if is_prompt {
                    AcpError::AmbiguousDelivery {
                        detail: detail.clone(),
                    }
                } else {
                    AcpError::Retryable(format!("ACP WebSocket connection failed: {detail}"))
                }
            }
            Failure::Closed => {
                if is_prompt {
                    AcpError::AmbiguousDelivery {
                        detail: "client closed".to_owned(),
                    }
                } else {
                    AcpError::Closed
                }
            }
        };
        let _ = pending_request.tx.send(Err(error));
    }
}

/// One-shot async ACP client; create with [`AcpClient::connect`], then run
/// [`AcpClient::initialize`].
///
/// The client fails loudly instead of reconnecting: once any transport
/// failure surfaces, in-flight requests are rejected with
/// [`AcpError::Retryable`] (pre-prompt) or [`AcpError::AmbiguousDelivery`]
/// (in-flight prompt) and the caller decides the next step. In-flight prompt
/// turns are never retried mid-turn and the client never re-dials: reconnect
/// is the caller's business.
pub struct AcpClient {
    state: Arc<ConnState>,
    outbound: Mutex<Option<mpsc::UnboundedSender<Outbound>>>,
    next_id: AtomicU64,
    closed: AtomicBool,
    initialize_response: Mutex<Value>,
    initialize_started: AtomicBool,
    session_setups: Mutex<HashMap<String, (String, Vec<Value>)>>,
    /// Latest known config options per session, retained from the
    /// `configOptions` of `session/new`, `session/resume` and
    /// `session/set_config_option` responses plus folded
    /// `config_option_update` notifications (mirrors the sibling SDKs).
    /// Shared with the reader so notification folds land here too;
    /// `set_room_model`'s resolution reads it.
    session_config_options: Arc<Mutex<ConfigCatalog>>,
    setup_context: Option<crate::sessions::SessionSetupContext>,
    updates: Mutex<Option<AcpUpdateReceiver>>,
    reader: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl fmt::Debug for AcpClient {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AcpClient")
            .field("closed", &self.closed.load(Ordering::SeqCst))
            .field("down", &self.state.dead.load(Ordering::SeqCst))
            .finish_non_exhaustive()
    }
}

impl AcpClient {
    /// Dial the ACP bridge at `url`, presenting `token` in the
    /// `Authorization: Bearer` header (matching the sibling SDKs; the
    /// backend's `/ws` lanes accept the header and the `?token=` query form
    /// as equivalent credentials). The `initialize` handshake is
    /// a separate explicit step; dial failures are [`AcpError::Retryable`].
    pub async fn connect(url: &str, token: &str) -> Result<Self, AcpError> {
        Self::connect_inner(url, token, None).await
    }

    async fn connect_inner(
        url: &str,
        token: &str,
        artifact_notices: Option<mpsc::Sender<String>>,
    ) -> Result<Self, AcpError> {
        let mut target = Url::parse(url)
            .map_err(|error| AcpError::Retryable(format!("ACP bridge URL is invalid: {error}")))?;
        if artifact_notices.is_some() {
            let query = target
                .query_pairs()
                .into_owned()
                .filter(|(k, _)| k != "artifact_notices")
                .collect::<Vec<_>>();
            target
                .query_pairs_mut()
                .clear()
                .extend_pairs(query)
                .append_pair("artifact_notices", "1");
        }
        let mut request =
            tokio_tungstenite::tungstenite::http::Request::builder().uri(target.as_str());
        if !token.is_empty() {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        // A hand-built request does not receive IntoClientRequest's defaults.
        request = request
            .header("host", target.authority())
            .header("sec-websocket-key", generate_key())
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13");
        let request = request.body(()).map_err(|error| {
            AcpError::Retryable(format!("ACP bridge request is invalid: {error}"))
        })?;
        let config = WebSocketConfig::default()
            .max_message_size(Some(ACP_MESSAGE_BYTES))
            .max_frame_size(Some(ACP_MESSAGE_BYTES));
        let (socket, _) = tokio::time::timeout(
            DEFAULT_OPEN_TIMEOUT,
            connect_async_with_config(request, Some(config), false),
        )
        .await
        .map_err(|_| {
            AcpError::Retryable(format!(
                "ACP WebSocket connect exceeded {}s",
                DEFAULT_OPEN_TIMEOUT.as_secs()
            ))
        })?
        .map_err(|error| {
            AcpError::Retryable(format!("ACP WebSocket connection failed: {error}"))
        })?;

        Ok(Self::from_socket(socket, artifact_notices))
    }

    fn from_socket<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
        socket: WebSocketStream<S>,
        artifact_notices: Option<mpsc::Sender<String>>,
    ) -> Self {
        let state = Arc::new(ConnState {
            attachments: tokio::sync::broadcast::channel(32).0,
            permissions: Mutex::new(None),
            chat_frames: AtomicBool::new(false),
            update_frames: AtomicBool::new(false),
            pending: Mutex::new(HashMap::new()),
            artifact_notices,
            dead: AtomicBool::new(false),
        });
        let (outbound_tx, outbound_rx) = mpsc::unbounded_channel();
        let (updates_tx, updates_rx) = mpsc::unbounded_channel();
        let (sink, stream) = socket.split();
        let session_config_options = Arc::new(Mutex::new(ConfigCatalog::default()));
        tokio::spawn(write_loop(outbound_rx, sink, Arc::clone(&state)));
        let reader = tokio::spawn(read_loop(
            stream,
            Arc::clone(&state),
            outbound_tx.clone(),
            updates_tx,
            Arc::clone(&session_config_options),
        ));
        Self {
            state,
            outbound: Mutex::new(Some(outbound_tx)),
            next_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
            initialize_response: Mutex::new(Value::Null),
            initialize_started: AtomicBool::new(false),
            session_setups: Mutex::new(HashMap::new()),
            session_config_options,
            setup_context: None,
            updates: Mutex::new(Some(updates_rx)),
            reader: Mutex::new(Some(reader)),
        }
    }

    /// Run the ACP `initialize` handshake. On failure the client is closed
    /// and the error is classified: transport/handshake failures are
    /// [`AcpError::Retryable`], agent-side JSON-RPC rejections are
    /// [`AcpError::Request`].
    /// Successful repeats reuse the response; concurrent or cancelled attempts
    /// return a local error rather than sending another handshake.
    pub async fn initialize(&self) -> Result<Value, AcpError> {
        self.initialize_with_client_info("hypercli-rs-sdk", env!("CARGO_PKG_VERSION"))
            .await
    }

    /// Initialize with the calling application's standard ACP client identity.
    /// The first handshake owns the identity for the connection.
    pub async fn initialize_with_client_info(
        &self,
        name: &str,
        version: &str,
    ) -> Result<Value, AcpError> {
        self.initialize_with_options(name, version, AcpInitializeOptions::default())
            .await
    }

    /// Initialize with application identity and explicit optional capabilities.
    /// Repeated calls reuse the first handshake and never renegotiate it.
    pub async fn initialize_with_options(
        &self,
        name: &str,
        version: &str,
        options: AcpInitializeOptions,
    ) -> Result<Value, AcpError> {
        if self.initialize_started.swap(true, Ordering::SeqCst) {
            let response = self.initialize_response();
            return if response.is_null() {
                Err(AcpError::Protocol(
                    "ACP initialization already started on this connection".to_owned(),
                ))
            } else {
                Ok(response)
            };
        }
        let mut capabilities = json!({"session": {"configOptions": {"boolean": {}}}});
        if options.subagents {
            capabilities["subagents"] = json!({});
        }
        let response = self
            .request(
                "initialize",
                json!({
                    "protocolVersion": ACP_PROTOCOL_VERSION,
                    "clientCapabilities": capabilities,
                    "clientInfo": {"name": name, "version": version},
                }),
            )
            .await;
        match response {
            Ok(value) => {
                if value["protocolVersion"].as_u64() != Some(1) {
                    self.close();
                    return Err(AcpError::Protocol(
                        "expected a standard ACP v1 initialize response".to_owned(),
                    ));
                }
                *self.initialize_response.lock().unwrap() = value.clone();
                Ok(value)
            }
            Err(error) => {
                self.close();
                Err(error)
            }
        }
    }

    /// Latest successful `initialize` response, `Value::Null` before then.
    pub fn initialize_response(&self) -> Value {
        self.initialize_response.lock().unwrap().clone()
    }

    /// Opt in to per-request decisions for this transport only. Full or closed
    /// receivers decline immediately. The default policy remains cancellation.
    pub fn take_permissions(&self) -> Option<mpsc::Receiver<PermissionRequest>> {
        let mut slot = self.state.permissions.lock().unwrap();
        if slot.is_some() {
            return None;
        }
        let (tx, rx) = mpsc::channel(8);
        *slot = Some(tx);
        Some(rx)
    }

    /// True once [`AcpClient::close`] ran or `initialize` failed.
    pub fn closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// True once the connection can no longer deliver frames. New requests
    /// made while down fail pre-send with [`AcpError::Retryable`].
    pub fn is_down(&self) -> bool {
        self.state.dead.load(Ordering::SeqCst)
    }

    /// Product frames only. Authenticate private attachments before use.
    /// Read history for missed deliveries, including a lagged receiver.
    pub fn subscribe_attachments(&self) -> tokio::sync::broadcast::Receiver<Value> {
        self.state.attachments.subscribe()
    }

    /// Take the `session/update` notification sink. Each item is the raw
    /// notification `params` object. Callable once; subsequent calls return
    /// `None`. The channel closes when the connection dies.
    pub fn take_updates(&self) -> Option<AcpUpdateReceiver> {
        self.updates.lock().unwrap().take()
    }

    /// Select full session/update envelopes before initializing a deployment
    /// connection. This also reports permission requests answered locally
    /// as cancelled. The ordinary params-only receiver remains unchanged.
    pub fn take_update_frames(&self) -> Option<AcpUpdateReceiver> {
        let receiver = self.take_updates()?;
        self.state.update_frames.store(true, Ordering::Release);
        Some(receiver)
    }

    /// Opt in before initialization to one ordered stream of update envelopes,
    /// permission requests and product attachments. Verify private records
    /// before presentation. No product frame is sent to the native peer.
    pub fn take_chat_frames(&self) -> Option<AcpUpdateReceiver> {
        let receiver = self.take_update_frames()?;
        self.state.chat_frames.store(true, Ordering::Release);
        Some(receiver)
    }

    /// Create a session with `session/new` and return its session id.
    /// Supply a concrete absolute cwd resolved by the runner/hosted runtime, or
    /// an explicit valid absolute override. Relative configuration (including
    /// runtime `~/.hypercli` paths) must be resolved on the runtime host first.
    /// Overrides are sent verbatim; the peer determines path validity.
    pub async fn new_session(&self, cwd: &str) -> Result<String, AcpError> {
        self.new_session_with_mcp_servers(cwd, &[]).await
    }

    /// Explicit standard MCP entries, sent verbatim for the peer to accept/refuse.
    pub async fn new_session_with_mcp_servers(
        &self,
        cwd: &str,
        mcp_servers: &[Value],
    ) -> Result<String, AcpError> {
        self.new_session_inner(cwd, mcp_servers, None).await
    }

    /// Create a session attached to the approved product correlation
    /// record ([`FIRST_MESSAGE_META_KEY`]).
    ///
    /// Restricted to a deliberate fresh-DM first message: the same record must be
    /// reused for this session's single first message [`Self::prompt_with_first_message_metadata`]
    /// call, and the peer treats it as opaque metadata. Reuse of the record
    /// across sessions or prompts is caller misuse.
    pub async fn new_session_with_first_message_metadata(
        &self,
        cwd: &str,
        mcp_servers: &[Value],
        metadata: &FirstMessageMetadata,
    ) -> Result<String, AcpError> {
        self.new_session_inner(cwd, mcp_servers, Some(metadata))
            .await
    }

    #[deprecated(note = "Use new_session_with_first_message_metadata")]
    pub async fn new_session_with_opening(
        &self,
        cwd: &str,
        mcp_servers: &[Value],
        metadata: &FirstMessageMetadata,
    ) -> Result<String, AcpError> {
        self.new_session_with_first_message_metadata(cwd, mcp_servers, metadata)
            .await
    }

    async fn new_session_inner(
        &self,
        cwd: &str,
        mcp_servers: &[Value],
        metadata: Option<&FirstMessageMetadata>,
    ) -> Result<String, AcpError> {
        self.new_session_with_options(cwd, mcp_servers, metadata, None)
            .await
    }

    /// Create a session with an optional verbatim creation-bound `firstMessage`.
    /// When `Some`, sends the product `firstMessage` frame immediately before
    /// `session/new` on the same socket without adding ACP params.
    pub async fn new_session_with_first_message(
        &self,
        cwd: &str,
        mcp_servers: &[Value],
        first_message: Option<&str>,
    ) -> Result<String, AcpError> {
        self.new_session_with_options(cwd, mcp_servers, None, first_message)
            .await
    }

    async fn new_session_with_options(
        &self,
        cwd: &str,
        mcp_servers: &[Value],
        metadata: Option<&FirstMessageMetadata>,
        first_message: Option<&str>,
    ) -> Result<String, AcpError> {
        self.require_connection()?;
        let mut params = json!({"cwd": cwd, "mcpServers": mcp_servers});
        if let Some(metadata) = metadata {
            let Value::Object(map) = &mut params else {
                unreachable!("new_session params are always an object");
            };
            crate::first_message::merge_first_message_meta(map, metadata);
        }
        let preamble = first_message.map(|text| json!({"type": "firstMessage", "text": text}));
        let started = self.session_config_options.lock().unwrap().revision;
        let result = self
            .request_with_preamble("session/new", params, preamble)
            .await?;
        let session_id = result
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|session_id| !session_id.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| {
                AcpError::Protocol("ACP session/new did not return sessionId".to_owned())
            })?;
        self.session_setups
            .lock()
            .unwrap()
            .insert(session_id.clone(), (cwd.to_owned(), mcp_servers.to_vec()));
        if let Some(options) = result.get("configOptions") {
            self.session_config_options.lock().unwrap().reply(
                &session_id,
                started,
                parse_config_options(options),
            );
        }
        Ok(session_id)
    }

    /// Create using this deployment's authoritative launch cwd, acquired only
    /// when called. Explicit overrides continue to use [`Self::new_session`].
    pub async fn new_session_default(
        &self,
        platform: &HyperCliClient,
        deployment_id: &str,
    ) -> Result<String, AcpSetupError> {
        self.new_session_default_with_first_message(platform, deployment_id, None)
            .await
    }

    /// Create using this deployment's authoritative launch cwd and an optional
    /// verbatim creation-bound `firstMessage`.
    pub async fn new_session_default_with_first_message(
        &self,
        platform: &HyperCliClient,
        deployment_id: &str,
        first_message: Option<&str>,
    ) -> Result<String, AcpSetupError> {
        self.require_connection()?;
        let cwd = platform.deployment_runtime_cwd(deployment_id).await?;
        Ok(self
            .new_session_with_first_message(&cwd, &[], first_message)
            .await?)
    }

    /// Supported v1 resume; never substitutes a new session on failure.
    /// `cwd` must be the original session setup obtained from discovery or
    /// stored native setup, not a guessed cwd or a new launch default.
    pub async fn resume_session(&self, cwd: &str, session_id: &str) -> Result<Value, AcpError> {
        self.resume_session_with_mcp_servers(cwd, session_id, None)
            .await
    }

    /// None reuses accepted setup or recovers it on platform connections.
    /// Some(&[]) sends an empty requested list and bypasses recovery; native
    /// removal of previously registered servers is harness-dependent.
    pub async fn resume_session_with_mcp_servers(
        &self,
        cwd: &str,
        session_id: &str,
        mcp_servers: Option<&[Value]>,
    ) -> Result<Value, AcpError> {
        self.require_connection()?;
        let servers = self
            .session_mcp_servers(session_id, mcp_servers, false)
            .await?;
        let params = json!({"sessionId":session_id, "cwd":cwd, "mcpServers":servers});
        let started = self.session_config_options.lock().unwrap().revision;
        let response = self.request("session/resume", params).await?;
        if let Some(options) = response.get("configOptions") {
            self.session_config_options.lock().unwrap().reply(
                session_id,
                started,
                parse_config_options(options),
            );
        } else {
            // `configOptions` is schema-optional on session/resume: retain an
            // empty-catalog marker so a session read once never re-dials the
            // resume on every later model lookup (the marker reads as "this
            // connection has read the session; no catalog evidence").
            self.session_config_options
                .lock()
                .unwrap()
                .sessions
                .entry(session_id.to_owned())
                .or_default();
        }
        self.session_setups
            .lock()
            .unwrap()
            .insert(session_id.to_owned(), (cwd.to_owned(), servers));
        Ok(response)
    }

    async fn session_mcp_servers(
        &self,
        session_id: &str,
        explicit: Option<&[Value]>,
        room: bool,
    ) -> Result<Vec<Value>, AcpError> {
        if let Some(servers) = explicit {
            return Ok(servers.to_vec());
        }
        let stored = self.session_setups.lock().unwrap().get(session_id).cloned();
        if let Some((_, servers)) = stored {
            return Ok(servers);
        }
        if let Some(context) = &self.setup_context {
            if let Some(setup) = context.get(session_id, room).await?.setup {
                return Ok(setup.mcp_servers);
            }
        }
        Ok(Vec::new())
    }

    /// Resume the exact session using setup retained by successful typed helpers,
    /// or its original cwd from the standard ACP catalog. Never reads the launch
    /// default or substitutes a new session when catalog lookup/resume fails.
    /// Sessions created through raw requests are resolved through the catalog.
    pub async fn resume_session_stored(&self, session_id: &str) -> Result<Value, AcpError> {
        let cwd = self.session_cwd(session_id).await?;
        self.resume_session(&cwd, session_id).await
    }

    /// Resolve just the original cwd from this connection or the exact
    /// catalog entry. Does not read platform setup or recover MCP servers.
    pub async fn session_cwd(&self, session_id: &str) -> Result<String, AcpError> {
        let stored = self
            .session_setups
            .lock()
            .unwrap()
            .get(session_id)
            .map(|(cwd, _)| cwd.clone());
        Ok(match stored {
            Some(cwd) => cwd,
            None => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Session {
                    session_id: String,
                    cwd: String,
                }
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Page {
                    sessions: Vec<Session>,
                    next_cursor: Option<String>,
                }
                let mut cursor: Option<String> = None;
                let mut seen = HashSet::new();
                loop {
                    let page: Page =
                        serde_json::from_value(self.list_sessions(None, cursor.as_deref()).await?)
                            .map_err(|error| AcpError::Protocol(error.to_string()))?;
                    if let Some(session) = page
                        .sessions
                        .into_iter()
                        .find(|s| s.session_id == session_id)
                    {
                        break session.cwd;
                    }
                    cursor = page.next_cursor;
                    let Some(next) = &cursor else {
                        return Err(AcpError::Unavailable {
                            capability: "session/resume".into(),
                            detail: "original session cwd is unavailable from the standard catalog; supply it explicitly".into(),
                        });
                    };
                    if !seen.insert(next.clone()) {
                        return Err(AcpError::Protocol(
                            "session/list repeated a pagination cursor".into(),
                        ));
                    }
                }
            }
        })
    }

    /// List the peer's standard ACP catalog. Platform discovery status and
    /// retained metadata are available separately through `client.sessions()`.
    pub async fn list_sessions(
        &self,
        cwd: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Value, AcpError> {
        self.require_connection()?;
        self.request("session/list", json!({"cwd": cwd, "cursor": cursor}))
            .await
    }

    /// Close the remote session using the supported native operation. This is
    /// distinct from closing this client's transport or deleting stored history.
    pub async fn close_session(&self, session_id: &str) -> Result<Value, AcpError> {
        self.require_connection()?;
        let response = self
            .request("session/close", json!({"sessionId": session_id}))
            .await?;
        self.session_setups.lock().unwrap().remove(session_id);
        self.session_config_options
            .lock()
            .unwrap()
            .sessions
            .remove(session_id);
        Ok(response)
    }

    /// Set one session configuration option to a value id through the pinned
    /// v1 `session/set_config_option` (the string-id fallback variant: the
    /// `type` discriminator stays absent, exactly as the sibling SDKs send
    /// string values). The peer's reply carries the session's full current
    /// option set; it is returned typed and retained as the session's
    /// detail. Peer refusals surface verbatim as [`AcpError::Request`];
    /// nothing is retried or synthesized.
    pub async fn set_config_option(
        &self,
        session_id: &str,
        config_id: &str,
        value_id: &str,
    ) -> Result<Vec<SessionConfigOption>, AcpError> {
        self.require_connection()?;
        let started = self.session_config_options.lock().unwrap().revision;
        self.set_config_option_since(session_id, config_id, value_id, started)
            .await
    }

    async fn set_config_option_since(
        &self,
        session_id: &str,
        config_id: &str,
        value_id: &str,
        started: u64,
    ) -> Result<Vec<SessionConfigOption>, AcpError> {
        let params = json!({
            "sessionId": session_id,
            "configId": config_id,
            "value": value_id,
        });
        let result = self.request("session/set_config_option", params).await?;
        // The pinned response carries a required `configOptions`; a malformed
        // or absent container reads as no options (schema default-on-error).
        let options = parse_config_options(result.get("configOptions").unwrap_or(&Value::Null));
        self.session_config_options
            .lock()
            .unwrap()
            .reply(session_id, started, options.clone());
        Ok(options)
    }

    /// Resume one room child session over the managed `/ws/acp` lane — the
    /// model selector's attach step. Composes the supported v1
    /// `session/resume` with the original cwd, resolved from the retained
    /// setup or the standard catalog exactly like
    /// [`Self::resume_session_stored`]: the exact session only, never a
    /// substitute. Room children take their turns through the room path
    /// alone, so this helper never prompts or closes, and a refused resume
    /// stays a refusal.
    ///
    /// The raw resume payload carries the session's live catalog (`modes`,
    /// `configOptions`); its config options are retained typed as the
    /// connection's catalog for [`Self::set_room_model`]. It is not the
    /// platform session detail — the persisted REST record that
    /// [`Self::get_room_model`] reads.
    pub async fn resume_room_session(&self, room_session_id: &str) -> Result<Value, AcpError> {
        let cwd = self.session_cwd(room_session_id).await?;
        let servers = self
            .session_mcp_servers(room_session_id, None, true)
            .await?;
        self.resume_session_with_mcp_servers(&cwd, room_session_id, Some(&servers))
            .await
    }

    /// Set one room child session's model through the pinned v1
    /// `session/set_config_option`. The model-category option is located in
    /// the connection's retained catalog — resuming first when this
    /// connection has not read it yet, the model selector's connect+resume —
    /// and `model_id` is sent as that option's value id. Returns the peer's
    /// full current option set, typed. A session that advertises no
    /// model-category option is refused locally as [`AcpError::Unavailable`];
    /// peer refusals — including the managed lane's `-32602` room guards —
    /// surface verbatim, with no retry and no synthetic state.
    pub async fn set_room_model(
        &self,
        room_session_id: &str,
        model_id: &str,
    ) -> Result<Vec<SessionConfigOption>, AcpError> {
        let config_id = match self.room_model_option(room_session_id).await? {
            Some(option) => option.id().to_owned(),
            None => {
                return Err(AcpError::Unavailable {
                    capability: "session/set_config_option".to_owned(),
                    detail: "no model configuration advertised".to_owned(),
                });
            }
        };
        self.set_config_option(room_session_id, &config_id, model_id)
            .await
    }

    /// Read one room child session's current model — the platform record's
    /// native-confirmed value, like the sibling SDKs. On a platform-managed
    /// connection ([`HyperCliClient::connect_acp`]) this reads the session
    /// detail over REST and returns this connection's agent leg's
    /// `native_config` model option's current value, so it stays current
    /// across connections (another connection's `set_room_model` is visible
    /// here) and answers for legs that are not attached. `None` is the
    /// honest answer — the leg has no native evidence yet: no agent
    /// participant for this connection's agent, no `native_config`, no
    /// catalog, or no model entry — never a guess and never a placeholder.
    /// A malformed platform envelope surfaces loudly instead of masquerading
    /// as "no native confirmation". On a raw connection without the platform
    /// handle there is no REST record to read: the connection's retained
    /// catalog answers instead, with the documented retained-catalog
    /// semantics (resume/set responses plus folded `config_option_update`
    /// notifications, resuming first when unread).
    pub async fn get_room_model(&self, room_session_id: &str) -> Result<Option<String>, AcpError> {
        if let Some(context) = &self.setup_context {
            let detail = context.session_detail(room_session_id).await?;
            let agent_id = context.agent_id();
            let leg = detail.participants.iter().find(|participant| {
                participant.kind == "agent" && participant.participant_id == agent_id
            });
            return Ok(leg
                .and_then(|participant| participant.native_config.as_ref())
                .and_then(|config| config.config_options.as_ref())
                .and_then(|options| {
                    options
                        .iter()
                        .find(|option| option.category() == Some("model"))
                })
                .and_then(|option| option.current_value_id())
                .map(str::to_owned));
        }
        Ok(self
            .room_model_option(room_session_id)
            .await?
            .and_then(|option| option.current_value_id().map(str::to_owned)))
    }

    /// The session's model-category option from the connection's retained
    /// catalog — resume/set responses plus folded `config_option_update`
    /// notifications. A session this connection has not read yet is resumed
    /// first (the model selector's connect+resume) and the retained catalog
    /// is reused afterwards. The first option tagged category "model" wins.
    async fn room_model_option(
        &self,
        room_session_id: &str,
    ) -> Result<Option<SessionConfigOption>, AcpError> {
        let retained = self
            .session_config_options
            .lock()
            .unwrap()
            .get(room_session_id)
            .cloned();
        let options = match retained {
            Some(options) => options,
            None => {
                self.resume_room_session(room_session_id).await?;
                self.session_config_options
                    .lock()
                    .unwrap()
                    .get(room_session_id)
                    .cloned()
                    .unwrap_or_default()
            }
        };
        Ok(options
            .into_iter()
            .find(|option| option.category() == Some("model")))
    }

    fn require_connection(&self) -> Result<(), AcpError> {
        if self.closed() {
            return Err(AcpError::Closed);
        }
        if self.is_down() {
            return Err(AcpError::Retryable("ACP connection is down".to_owned()));
        }
        Ok(())
    }

    /// Submit text once and await its native terminal prompt response.
    pub async fn prompt(&self, session_id: &str, text: &str) -> Result<AcpPromptResult, AcpError> {
        self.submit_prompt(session_id, vec![json!({"type":"text", "text":text})])
            .await
    }

    /// Submit once, returning agent message content observed for this session
    /// while the request was pending. The ordinary update stream is unchanged.
    /// ACP updates carry a session ID, so overlapping prompts in the same
    /// session observe the same chunks during their overlapping intervals.
    pub async fn prompt_with_message_chunks(
        &self,
        session_id: &str,
        text: &str,
    ) -> Result<(AcpPromptResult, Vec<Value>), AcpError> {
        self.submit_prompt_inner(
            session_id,
            vec![json!({"type":"text", "text":text})],
            None,
            true,
        )
        .await
    }

    /// Submit the session's single first message text with the correlation record
    /// attached (the same [`FirstMessageMetadata`] used on
    /// [`Self::new_session_with_first_message_metadata`]); no other prompt of the session may
    /// carry it. Awaits the native terminal response.
    pub async fn prompt_with_first_message_metadata(
        &self,
        session_id: &str,
        text: &str,
        metadata: &FirstMessageMetadata,
    ) -> Result<AcpPromptResult, AcpError> {
        self.submit_prompt_with_first_message_metadata(
            session_id,
            vec![json!({"type":"text", "text":text})],
            metadata,
        )
        .await
    }

    #[deprecated(note = "Use prompt_with_first_message_metadata")]
    pub async fn prompt_with_opening(
        &self,
        session_id: &str,
        text: &str,
        metadata: &FirstMessageMetadata,
    ) -> Result<AcpPromptResult, AcpError> {
        self.prompt_with_first_message_metadata(session_id, text, metadata)
            .await
    }

    /// Submit original blocks once and await the native terminal response.
    pub async fn submit_prompt(
        &self,
        session_id: &str,
        blocks: Vec<Value>,
    ) -> Result<AcpPromptResult, AcpError> {
        self.submit_prompt_inner(session_id, blocks, None, false)
            .await
            .map(|(result, _)| result)
    }

    /// The first message form of [`Self::submit_prompt`]: original blocks with
    /// the first-message correlation record attached, mirroring the
    /// `session/new` attachment.
    pub async fn submit_prompt_with_first_message_metadata(
        &self,
        session_id: &str,
        blocks: Vec<Value>,
        metadata: &FirstMessageMetadata,
    ) -> Result<AcpPromptResult, AcpError> {
        self.submit_prompt_inner(session_id, blocks, Some(metadata), false)
            .await
            .map(|(result, _)| result)
    }

    #[deprecated(note = "Use submit_prompt_with_first_message_metadata")]
    pub async fn submit_prompt_with_opening(
        &self,
        session_id: &str,
        blocks: Vec<Value>,
        metadata: &FirstMessageMetadata,
    ) -> Result<AcpPromptResult, AcpError> {
        self.submit_prompt_with_first_message_metadata(session_id, blocks, metadata)
            .await
    }

    async fn submit_prompt_inner(
        &self,
        session_id: &str,
        blocks: Vec<Value>,
        metadata: Option<&FirstMessageMetadata>,
        collect: bool,
    ) -> Result<(AcpPromptResult, Vec<Value>), AcpError> {
        self.require_connection()?;
        let mut params = json!({
            "sessionId": session_id,
            "prompt": blocks,
        });
        if let Some(metadata) = metadata {
            let Value::Object(map) = &mut params else {
                unreachable!("prompt params are always an object");
            };
            crate::first_message::merge_first_message_meta(map, metadata);
        }
        let (result, chunks) = self
            .request_inner(
                PROMPT_METHOD,
                params,
                None,
                collect.then_some(session_id),
                None,
            )
            .await?;
        let stop_reason = result["stopReason"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| AcpError::AmbiguousDelivery {
                detail:
                    "prompt response did not contain a terminal stopReason; input is not retried"
                        .to_owned(),
            })?
            .to_owned();
        Ok((
            AcpPromptResult {
                session_id: session_id.to_owned(),
                stop_reason: Some(stop_reason),
                raw: result,
            },
            chunks,
        ))
    }

    /// Queue standard cancellation after previously queued prompt writes. Success
    /// is only local enqueueing, not acknowledgment that execution has stopped.
    pub fn cancel(&self, session_id: &str) -> Result<(), AcpError> {
        self.enqueue_cancel(session_id, None)
    }

    /// Wait for the notification write before a short-lived client exits.
    /// ACP has no acknowledgment of cancellation or its outcome.
    pub async fn write_cancel(&self, session_id: &str) -> Result<(), AcpError> {
        let (tx, rx) = oneshot::channel();
        self.enqueue_cancel(session_id, Some(WriteCompletion::Flushed(tx)))?;
        rx.await.map_err(|_| AcpError::Closed)
    }

    #[expect(
        clippy::result_large_err,
        reason = "Propagate AcpError unchanged to cancel and write_cancel"
    )]
    fn enqueue_cancel(
        &self,
        session_id: &str,
        completion: Option<WriteCompletion>,
    ) -> Result<(), AcpError> {
        self.require_connection()?;
        let outbound = self
            .outbound
            .lock()
            .unwrap()
            .as_ref()
            .cloned()
            .ok_or(AcpError::Closed)?;
        outbound.send((Message::Text(json!({"jsonrpc":"2.0", "method":"session/cancel", "params":{"sessionId":session_id}}).to_string().into()), completion))
            .map_err(|_| AcpError::Closed)
    }

    /// Close the client, reject in-flight requests, and stop the read loop.
    pub fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        fail_pending(&self.state, &Failure::Closed);
        // Dropping the last sender makes the write loop close the socket;
        // the read loop holds one clone and is aborted below.
        self.outbound.lock().unwrap().take();
        if let Some(reader) = self.reader.lock().unwrap().take() {
            reader.abort();
        }
    }

    /// Raw JSON-RPC access. Callers must follow the negotiated upstream v1
    /// schema; platform metadata and private vendor methods do not belong here.
    pub async fn request_raw(&self, method: &str, params: Value) -> Result<Value, AcpError> {
        self.request(method, params).await
    }

    /// Like [`Self::request_raw`], but the outbound frame owns `guard` until
    /// its local WebSocket write finishes or the frame is discarded. Dropping
    /// the response waiter cannot release a queued frame's guard. This gives
    /// no guarantee of remote receipt or ordering across connections.
    pub async fn request_raw_with_write_guard(
        &self,
        method: &str,
        params: Value,
        guard: impl Send + 'static,
    ) -> Result<Value, AcpError> {
        self.request_inner(method, params, None, None, Some(Box::new(guard)))
            .await
            .map(|(result, _)| result)
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, AcpError> {
        self.request_with_preamble(method, params, None).await
    }

    async fn request_with_preamble(
        &self,
        method: &str,
        params: Value,
        preamble: Option<Value>,
    ) -> Result<Value, AcpError> {
        self.request_inner(method, params, preamble, None, None)
            .await
            .map(|(result, _)| result)
    }

    async fn request_inner(
        &self,
        method: &str,
        params: Value,
        preamble: Option<Value>,
        observe_session: Option<&str>,
        write_guard: Option<Box<dyn Send>>,
    ) -> Result<(Value, Vec<Value>), AcpError> {
        if self.closed() {
            return Err(AcpError::Closed);
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.state.pending.lock().unwrap();
            if self.state.dead.load(Ordering::SeqCst) {
                // The frame cannot be delivered, so nothing was (or will be)
                // sent: safe to retry from scratch even for prompts.
                return Err(AcpError::Retryable("ACP connection is down".to_owned()));
            }
            pending.insert(
                id,
                Pending {
                    method: method.to_owned(),
                    tx,
                    observe_session: observe_session.map(str::to_owned),
                    chunks: Vec::new(),
                },
            );
        }
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let send_failed = {
            let outbound_guard = self.outbound.lock().unwrap();
            let Some(outbound) = outbound_guard.as_ref() else {
                self.state.pending.lock().unwrap().remove(&id);
                return Err(AcpError::Closed);
            };
            let preamble_err = preamble.is_some_and(|pre| {
                outbound
                    .send((Message::Text(pre.to_string().into()), None))
                    .is_err()
            });
            preamble_err
                || outbound
                    .send((
                        Message::Text(frame.to_string().into()),
                        write_guard.map(WriteCompletion::Guard),
                    ))
                    .is_err()
        };
        if send_failed {
            let removed = self.state.pending.lock().unwrap().remove(&id);
            if removed.is_some() {
                return Err(if method == PROMPT_METHOD {
                    AcpError::AmbiguousDelivery {
                        detail: "outbound channel closed".to_owned(),
                    }
                } else {
                    AcpError::Retryable(
                        "ACP WebSocket connection failed: outbound channel closed".to_owned(),
                    )
                });
            }
            // The entry was already drained and failed by the connection
            // failure path; fall through and await its classified error.
        }
        let guard = PendingGuard {
            state: Arc::clone(&self.state),
            id,
        };
        let outcome = rx
            .await
            .map_err(|_| AcpError::Retryable("ACP request was dropped".to_owned()));
        drop(guard);
        outcome?
    }
}

impl Drop for AcpClient {
    fn drop(&mut self) {
        self.close();
    }
}

async fn write_loop<S: AsyncRead + AsyncWrite + Unpin>(
    mut outbound: mpsc::UnboundedReceiver<Outbound>,
    mut sink: SplitSink<WebSocketStream<S>, Message>,
    state: Arc<ConnState>,
) {
    while let Some((message, completion)) = outbound.recv().await {
        let result = sink.send(message).await;
        match completion {
            Some(WriteCompletion::Guard(guard)) => drop(guard),
            Some(WriteCompletion::Flushed(tx)) if result.is_ok() => {
                let _ = tx.send(());
            }
            _ => {}
        }
        if let Err(error) = result {
            fail_pending(
                &state,
                &Failure::Transport(format!("websocket send failed: {error}")),
            );
            return;
        }
    }
    // Graceful shutdown: every sender is gone (client closed or dropped).
    let _ = sink.close().await;
}

async fn read_loop<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: SplitStream<WebSocketStream<S>>,
    state: Arc<ConnState>,
    outbound: mpsc::UnboundedSender<Outbound>,
    updates: mpsc::UnboundedSender<Value>,
    config_options: Arc<Mutex<ConfigCatalog>>,
) {
    let failure = loop {
        match stream.next().await {
            Some(Ok(Message::Text(text))) => match serde_json::from_str::<Value>(&text) {
                Ok(frame) => dispatch_message(&frame, &state, &outbound, &updates, &config_options),
                // One undecodable frame is outlier noise, not connection death:
                // skip it and keep reading (mirrors the Python/TS clients).
                // Pending calls stay pending until their real response or a
                // genuine connection failure settles them.
                Err(error) => {
                    eprintln!(
                        "hypercli-sdk: warning: skipping undecodable ACP text frame: {error}"
                    );
                }
            },
            Some(Ok(Message::Binary(bytes))) => {
                match serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)) {
                    Ok(frame) => {
                        dispatch_message(&frame, &state, &outbound, &updates, &config_options)
                    }
                    Err(error) => {
                        eprintln!(
                            "hypercli-sdk: warning: skipping undecodable ACP binary frame: {error}"
                        );
                    }
                }
            }
            Some(Ok(Message::Ping(payload))) => {
                let _ = outbound.send((Message::Pong(payload), None));
            }
            Some(Ok(Message::Close(frame))) => {
                let detail = frame
                    .map(|frame| format!("code={} reason={}", frame.code, frame.reason))
                    .unwrap_or_else(|| "no close frame".to_owned());
                break Failure::Transport(format!("ACP bridge closed the connection ({detail})"));
            }
            Some(Ok(_)) => {}
            Some(Err(error)) => break Failure::Transport(error.to_string()),
            None => break Failure::Transport("ACP WebSocket closed".to_owned()),
        }
    };
    fail_pending(&state, &failure);
}

fn dispatch_message(
    message: &Value,
    state: &ConnState,
    outbound: &mpsc::UnboundedSender<Outbound>,
    updates: &mpsc::UnboundedSender<Value>,
    config_options: &Arc<Mutex<ConfigCatalog>>,
) {
    let frames = match message {
        Value::Array(frames) => frames.as_slice(),
        frame => std::slice::from_ref(frame),
    };
    if message.is_array() {
        let (batch_outbound, mut replies) = mpsc::unbounded_channel();
        for frame in frames {
            dispatch_frame(frame, state, &batch_outbound, updates, config_options);
        }
        let mut responses = Vec::new();
        while let Ok((Message::Text(text), _)) = replies.try_recv() {
            responses
                .push(serde_json::from_str::<Value>(&text).expect("serialized JSON-RPC reply"));
        }
        if !responses.is_empty() {
            let _ = outbound.send((
                Message::Text(Value::Array(responses).to_string().into()),
                None,
            ));
        }
    } else {
        dispatch_frame(message, state, outbound, updates, config_options);
    }
}

fn dispatch_frame(
    frame: &Value,
    state: &ConnState,
    outbound: &mpsc::UnboundedSender<Outbound>,
    updates: &mpsc::UnboundedSender<Value>,
    config_options: &Arc<Mutex<ConfigCatalog>>,
) {
    if frame["type"] == "attachment" && frame.get("jsonrpc").is_none() {
        if state.chat_frames.load(Ordering::Acquire) {
            let _ = updates.send(frame.clone());
        }
        let _ = state.attachments.send(frame.clone());
        return;
    }
    if frame.get("type").and_then(Value::as_str) == Some("artifactPublished")
        && frame.get("jsonrpc").is_none()
    {
        if let (Some(notices), Some(id)) = (
            &state.artifact_notices,
            frame.get("sessionId").and_then(Value::as_str),
        ) {
            if !id.is_empty() && frame.as_object().is_some_and(|o| o.len() == 2) {
                let _ = notices.try_send(id.to_owned());
            }
        }
        return;
    }
    // Product session-startup refusal: the host reports capacity refusals as a
    // product frame echoing the request id, not a JSON-RPC response, and keeps
    // the connection open. Consume it here so the pending request settles
    // instead of waiting forever; invalid shapes are ignored (no fabricated
    // errors). Precedence mirrors the in-tree hyper-acp buzz client.
    if frame.get("type").and_then(Value::as_str) == Some("sessionStartupError") {
        settle_startup_refusal(frame, state);
        return;
    }
    let id = frame_id(frame);
    if let Some(id) = id.filter(|_| {
        frame.get("method").is_none()
            && (frame.get("result").is_some() || frame.get("error").is_some())
    }) {
        let pending = state.pending.lock().unwrap().remove(&id);
        let Some(pending) = pending else { return };
        let outcome = if let Some(error) = frame.get("error") {
            Err(AcpError::Request {
                method: pending.method,
                code: error.get("code").and_then(Value::as_i64),
                data: error.get("data").cloned(),
                message: error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            })
        } else {
            Ok((
                frame.get("result").cloned().unwrap_or(Value::Null),
                pending.chunks,
            ))
        };
        let _ = pending.tx.send(outcome);
        return;
    }
    let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
    if method.is_empty() {
        return;
    }
    let Some(id) = frame.get("id") else {
        if method == "session/update" {
            // Parity with ts/py: a config_option_update refreshes the
            // session's retained catalog — set_room_model's resolution
            // input. Only the schema shape folds (a container that is not
            // an array is ignored, nothing fabricated).
            if let Some(params) = frame.get("params") {
                let update = params.get("update");
                if let (Some(session), Some(content)) = (
                    params.get("sessionId").and_then(Value::as_str),
                    update
                        .filter(|u| u["sessionUpdate"] == "agent_message_chunk")
                        .and_then(|u| u.get("content")),
                ) {
                    for request in state.pending.lock().unwrap().values_mut() {
                        if request.observe_session.as_deref() == Some(session) {
                            request.chunks.push(content.clone());
                        }
                    }
                }
                if update
                    .and_then(|update| update.get("sessionUpdate"))
                    .and_then(Value::as_str)
                    == Some("config_option_update")
                {
                    if let (Some(session_id), Some(options)) = (
                        params.get("sessionId").and_then(Value::as_str),
                        update
                            .and_then(|update| update.get("configOptions"))
                            .filter(|options| options.is_array()),
                    ) {
                        config_options
                            .lock()
                            .unwrap()
                            .observed(session_id, parse_config_options(options));
                    }
                }
            }
            let _ = updates.send(if state.update_frames.load(Ordering::Acquire) {
                frame.clone()
            } else {
                frame.get("params").cloned().unwrap_or(Value::Null)
            });
        }
        return;
    };
    if !(id.is_null() || id.is_string() || id.as_i64().is_some()) {
        return;
    }
    let reply = if method == "session/request_permission" {
        if let Some(tx) = state.permissions.lock().unwrap().as_ref() {
            let _ = tx.try_send(PermissionRequest {
                frame: frame.clone(),
                outbound: Some(outbound.clone()),
            });
            return;
        }
        if state.update_frames.load(Ordering::Acquire) {
            let _ = updates.send(frame.clone());
        }
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {"outcome": {"outcome": "cancelled"}},
        })
    } else {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {"code": -32601, "message": format!("Method not found: {method}")},
        })
    };
    let _ = outbound.send((Message::Text(reply.to_string().into()), None));
}

fn frame_id(frame: &Value) -> Option<u64> {
    frame.get("id").and_then(|id| {
        id.as_u64()
            .or_else(|| id.as_i64().and_then(|value| u64::try_from(value).ok()))
    })
}

/// Settle the pending request a `sessionStartupError` product frame refuses.
/// `requestId` may be the pending integer id or its string spelling; unknown
/// or invalid shapes settle nothing.
fn settle_startup_refusal(frame: &Value, state: &ConnState) {
    let Some(id) = frame
        .get("requestId")
        .and_then(|request_id| match request_id {
            Value::Number(_) => request_id.as_u64(),
            Value::String(text) => text.parse::<u64>().ok(),
            _ => None,
        })
    else {
        return;
    };
    let refusal =
        frame
            .get("error")
            .and_then(|error| match error.get("code").and_then(Value::as_str) {
                Some("unavailable") => error.get("message").and_then(Value::as_str),
                _ => None,
            });
    let Some(message) = refusal else {
        return;
    };
    if let Some(pending) = state.pending.lock().unwrap().remove(&id) {
        let _ = pending.tx.send(Err(AcpError::Startup {
            message: message.to_owned(),
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::accept_async;

    type TestSocket = WebSocketStream<TcpStream>;

    use tokio::io::{AsyncBufReadExt, BufReader, DuplexStream};
    use tokio_tungstenite::tungstenite::protocol::Role;

    async fn stalled_pair() -> (AcpClient, BufReader<DuplexStream>) {
        // Even a minimal prompt cannot fit until the peer drains the pipe.
        let (client, peer) = tokio::io::duplex(32);
        let socket = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        (AcpClient::from_socket(socket, None), BufReader::new(peer))
    }

    fn guarded_prompt<'a>(
        client: &'a AcpClient,
        guard: &Arc<()>,
    ) -> impl std::future::Future<Output = Result<Value, AcpError>> + 'a {
        client.request_raw_with_write_guard(
            PROMPT_METHOD,
            json!({"sessionId":"s","prompt":[]}),
            guard.clone(),
        )
    }

    #[tokio::test]
    async fn write_guard_survives_stall_and_releases_before_reply() {
        let (client, mut peer) = stalled_pair().await;
        let guard = Arc::new(());
        let mut request = Box::pin(guarded_prompt(&client, &guard));
        assert!(futures_util::poll!(&mut request).is_pending());
        assert!(!peer.fill_buf().await.unwrap().is_empty());
        assert_eq!(Arc::strong_count(&guard), 2);

        let (other, other_peer) = stalled_pair().await;
        let mut independent =
            Box::pin(other.request_raw(PROMPT_METHOD, json!({"sessionId":"t","prompt":[]})));
        assert!(futures_util::poll!(&mut independent).is_pending());
        let mut other_socket =
            WebSocketStream::from_raw_socket(other_peer, Role::Server, None).await;
        let message = other_socket.next().await.unwrap().unwrap();
        let sent: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        assert_eq!(sent["params"]["sessionId"], "t");
        assert_eq!(Arc::strong_count(&guard), 2);

        let mut socket = WebSocketStream::from_raw_socket(peer, Role::Server, None).await;
        let frame = socket.next().await.unwrap().unwrap();
        let frame: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        assert_eq!(frame["method"], PROMPT_METHOD);
        assert_eq!(Arc::strong_count(&guard), 1);
        assert!(futures_util::poll!(&mut request).is_pending());
        let id = frame["id"].as_u64().unwrap();
        let reply = respond(id, json!({"stopReason":"end_turn"}));
        socket
            .send(Message::Text(reply.to_string().into()))
            .await
            .unwrap();
        assert_eq!(request.await.unwrap()["stopReason"], "end_turn");
    }

    #[tokio::test]
    async fn write_guard_outlives_dropped_waiter() {
        let (client, mut peer) = stalled_pair().await;
        let guard = Arc::new(());
        let mut request = Box::pin(guarded_prompt(&client, &guard));
        assert!(futures_util::poll!(&mut request).is_pending());
        drop(request);
        assert!(client.state.pending.lock().unwrap().is_empty());
        assert_eq!(Arc::strong_count(&guard), 2);
        assert!(!peer.fill_buf().await.unwrap().is_empty());
        assert_eq!(Arc::strong_count(&guard), 2);
        let mut socket = WebSocketStream::from_raw_socket(peer, Role::Server, None).await;
        socket.next().await.unwrap().unwrap();
        assert_eq!(Arc::strong_count(&guard), 1);
    }

    #[tokio::test]
    async fn write_guard_released_on_failed_write_and_queued_discard() {
        let (client, mut peer) = stalled_pair().await;
        let guard = Arc::new(());
        let mut first = Box::pin(guarded_prompt(&client, &guard));
        let mut queued = Box::pin(guarded_prompt(&client, &guard));
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut queued).is_pending());
        assert!(!peer.fill_buf().await.unwrap().is_empty());
        assert_eq!(Arc::strong_count(&guard), 3);
        drop(peer);
        assert!(matches!(
            first.await,
            Err(AcpError::AmbiguousDelivery { .. })
        ));
        assert!(matches!(
            queued.await,
            Err(AcpError::AmbiguousDelivery { .. })
        ));
        let outbound = client.outbound.lock().unwrap().as_ref().unwrap().clone();
        outbound.closed().await;
        assert_eq!(Arc::strong_count(&guard), 1);
        assert!(client.state.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn platform_factory_recovers_mcp_before_resume_and_fails_closed() {
        let entries = json!([
            {"name":"stdio", "command":"tool", "args":[], "env":[]},
            {"name":"http", "type":"http", "url":"https://example.test/mcp", "headers":[]},
            {"name":"sse", "type":"sse", "url":"https://example.test/events", "headers":[]}
        ]);
        let known = json!({"session_id":"s", "agent_id":"agent", "setup":{"cwd":"/original", "mcpServers":entries}});
        for (body, status, explicit, direct, fails) in [
            (known.clone(), 200, None, false, false),
            (known.clone(), 200, Some(vec![]), false, false),
            (
                known.clone(),
                200,
                Some(vec![json!({"name":"override"})]),
                false,
                false,
            ),
            (known.clone(), 503, None, false, true),
            (
                json!({"session_id":"s", "agent_id":"agent", "setup":null}),
                200,
                None,
                false,
                false,
            ),
            (
                json!({"session_id":"s", "agent_id":"agent"}),
                200,
                None,
                false,
                true,
            ),
            (
                json!({"session_id":"s", "agent_id":"agent", "setup":{}}),
                200,
                None,
                false,
                true,
            ),
            (
                json!({"session_id":"wrong", "agent_id":"agent", "setup":null}),
                200,
                None,
                false,
                true,
            ),
            (known.clone(), 200, None, true, false),
        ] {
            let reject_first = !fails && !direct && explicit.is_none() && body["setup"].is_object();
            let mut http = mockito::Server::new();
            let setup = http
                .mock("GET", "/agents/sessions/s/setup")
                .match_query(mockito::Matcher::UrlEncoded(
                    "agent_id".into(),
                    "agent".into(),
                ))
                .match_header("authorization", "Bearer test-key")
                .match_header("x-caller-transport", "injected")
                .with_status(status)
                .with_body(body.to_string())
                .expect(if direct || explicit.is_some() {
                    0
                } else if reject_first {
                    2
                } else {
                    1
                })
                .create();
            let mut headers = reqwest::header::HeaderMap::new();
            headers.insert(
                "x-caller-transport",
                reqwest::header::HeaderValue::from_static("injected"),
            );
            let platform = HyperCliClient::with_http_builders(
                crate::ClientConfig {
                    api_base: Url::parse(&format!("{}/agents", http.url())).unwrap(),
                    api_key: secrecy::SecretString::from("test-key"),
                    trace_file: None,
                    timeout: None,
                },
                Url::parse(&http.url()).unwrap(),
                reqwest::blocking::Client::builder().no_proxy(),
                reqwest::Client::builder()
                    .no_proxy()
                    .default_headers(headers),
            )
            .unwrap();
            let expected = explicit.clone().map(Value::Array).unwrap_or_else(|| {
                if direct || body["setup"].is_null() {
                    json!([])
                } else {
                    entries.clone()
                }
            });
            tokio::runtime::Runtime::new().unwrap().block_on(async {
                let (url, server) = start_server(move |mut socket| async move {
                    if reject_first {
                        let frame = read_frame(&mut socket).await;
                        assert_eq!(frame["method"], "session/resume");
                        assert_eq!(frame["params"]["mcpServers"], expected);
                        send_frame(&mut socket, json!({"jsonrpc":"2.0", "id":frame["id"], "error":{"code":-32602,"message":"refused"}})).await;
                    }
                    // A raw probe follows each attempt. On recovery failure it must
                    // be the very first frame: no native resume may escape.
                    if !fails {
                        for _ in 0..2 {
                            let frame = read_frame(&mut socket).await;
                            assert_eq!(frame["method"], "session/resume");
                            assert_eq!(frame["params"], json!({"sessionId":"s", "cwd":"/explicit", "mcpServers":expected}));
                            send_frame(&mut socket, respond(frame["id"].as_u64().unwrap(), json!({}))).await;
                        }
                    }
                    let frame = read_frame(&mut socket).await;
                    assert_eq!(frame["method"], "session/list");
                    send_frame(&mut socket, respond(frame["id"].as_u64().unwrap(), json!({"sessions":[]}))).await;
                }).await;
                let client = if direct { AcpClient::connect(&url, "").await.unwrap() }
                    else { platform.connect_acp(&url, "", "agent").await.unwrap() };
                if reject_first {
                    assert!(matches!(client.resume_session("/explicit", "s").await, Err(AcpError::Request { .. })));
                    assert!(client.session_setups.lock().unwrap().is_empty());
                }
                let result = client.resume_session_with_mcp_servers("/explicit", "s", explicit.as_deref()).await;
                if fails { assert!(matches!(result, Err(AcpError::Setup(_)))); }
                else {
                    result.unwrap();
                    // Successful setup is reused without a second HTTP read.
                    client.resume_session("/explicit", "s").await.unwrap();
                }
                client.request("session/list", json!({})).await.unwrap();
                server.await.unwrap();
                client.close();
            });
            setup.assert();
        }
    }

    #[tokio::test]
    async fn mcp_setup_preserves_standard_entries_empty_overrides_and_refusals() {
        let entries = vec![
            json!({"name":"stdio", "command":"/bin/tool", "args":["a:b"], "env":[{"name":"KEY", "value":"value"}]}),
            json!({"name":"http", "type":"http", "url":"https://example.test/mcp", "headers":[{"name":"Authorization", "value":"Bearer explicit"}]}),
            json!({"name":"sse", "type":"sse", "url":"https://example.test/events", "headers":[]}),
        ];
        let expected = entries.clone();
        let (url, server) = start_server(move |mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(&mut socket, respond(init["id"].as_u64().unwrap(), initialize_result(false))).await;
            for (index, (method, servers)) in [
                ("session/new", expected.clone()),
                ("session/resume", expected.clone()),
                ("session/resume", vec![]),
                ("session/resume", vec![]),
                ("session/resume", expected.clone()),
                ("session/resume", vec![]),
                ("session/resume", expected),
            ].into_iter().enumerate() {
                let frame = read_frame(&mut socket).await;
                assert_eq!(frame["method"], method);
                let mut params = json!({"cwd":"/workspace", "mcpServers":servers});
                if index != 0 { params["sessionId"] = json!("opaque"); }
                assert_eq!(frame["params"], params);
                let id = frame["id"].as_u64().unwrap();
                let response = if index == 5 {
                    json!({"jsonrpc":"2.0", "id":id, "error":{"code":-32602, "message":"unsupported setup"}})
                } else { respond(id, if index == 0 {json!({"sessionId":"opaque"})} else {json!({})}) };
                send_frame(&mut socket, response).await;
            }
        }).await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        let sid = client
            .new_session_with_mcp_servers("/workspace", &entries)
            .await
            .unwrap();
        client.resume_session_stored(&sid).await.unwrap();
        client
            .resume_session_with_mcp_servers("/workspace", &sid, Some(&[]))
            .await
            .unwrap();
        client.resume_session_stored(&sid).await.unwrap();
        client
            .resume_session_with_mcp_servers("/workspace", &sid, Some(&entries))
            .await
            .unwrap();
        assert!(matches!(
            client
                .resume_session_with_mcp_servers("/workspace", &sid, Some(&[]))
                .await,
            Err(AcpError::Request {
                code: Some(-32602),
                ..
            })
        ));
        client.resume_session_stored(&sid).await.unwrap();
        server.await.unwrap();
        client.close();
    }

    #[test]
    fn platform_cwd_is_lazy_and_explicit_and_retained_setup_skip_http() {
        let mut http = mockito::Server::new();
        let paths = http
            .mock("GET", "/agents/deployments/agent%2Fid/runtime-paths")
            .match_header("authorization", "Bearer test-key")
            .match_header("x-caller-transport", "injected")
            .with_status(200)
            .with_body(r#"{"cwd":"/launch/default"}"#)
            .expect(1)
            .create();
        let unavailable = http
            .mock("GET", "/agents/deployments/unavailable/runtime-paths")
            .with_status(503)
            .create();
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            "x-caller-transport",
            reqwest::header::HeaderValue::from_static("injected"),
        );
        let platform = HyperCliClient::with_http_builders(
            crate::ClientConfig {
                api_base: Url::parse(&format!("{}/agents", http.url())).unwrap(),
                api_key: secrecy::SecretString::from("test-key"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&http.url()).unwrap(),
            reqwest::blocking::Client::builder().no_proxy(),
            reqwest::Client::builder()
                .no_proxy()
                .default_headers(headers),
        )
        .unwrap();
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let (url, server) = start_server(|mut socket| async move {
                let init = read_frame(&mut socket).await;
                send_frame(
                    &mut socket,
                    respond(init["id"].as_u64().unwrap(), initialize_result(false)),
                )
                .await;
                for (id, cwd) in [
                    ("explicit", "opaque/override"),
                    ("default", "/launch/default"),
                ] {
                    let new = read_frame(&mut socket).await;
                    assert_eq!(new["method"], "session/new");
                    assert_eq!(new["params"], json!({"cwd":cwd,"mcpServers":[]}));
                    send_frame(
                        &mut socket,
                        respond(new["id"].as_u64().unwrap(), json!({"sessionId":id})),
                    )
                    .await;
                    let resume = read_frame(&mut socket).await;
                    assert_eq!(resume["method"], "session/resume");
                    assert_eq!(
                        resume["params"],
                        json!({"sessionId":id,"cwd":cwd,"mcpServers":[]})
                    );
                    send_frame(
                        &mut socket,
                        respond(resume["id"].as_u64().unwrap(), json!({})),
                    )
                    .await;
                }
                // A different existing session retains its own cwd, not the launch default.
                let list = read_frame(&mut socket).await;
                assert_eq!(list["method"], "session/list");
                send_frame(
                    &mut socket,
                    respond(
                        list["id"].as_u64().unwrap(),
                        json!({"sessions":[{"sessionId":"old","cwd":"/original/project"}]}),
                    ),
                )
                .await;
                let resume = read_frame(&mut socket).await;
                assert_eq!(resume["method"], "session/resume");
                assert_eq!(
                    resume["params"],
                    json!({"sessionId":"old","cwd":"/original/project","mcpServers":[]})
                );
                send_frame(
                    &mut socket,
                    respond(resume["id"].as_u64().unwrap(), json!({})),
                )
                .await;
            })
            .await;
            let client = AcpClient::connect(&url, "").await.unwrap();
            client.initialize().await.unwrap();
            assert!(!paths.matched());
            let explicit = client.new_session("opaque/override").await.unwrap();
            client.resume_session_stored(&explicit).await.unwrap();
            assert!(!paths.matched());
            assert!(matches!(
                client.new_session_default(&platform, "unavailable").await,
                Err(AcpSetupError::Platform(HyperCliError::Status(status)))
                    if status == reqwest::StatusCode::SERVICE_UNAVAILABLE
            ));
            let created = client
                .new_session_default(&platform, "agent/id")
                .await
                .unwrap();
            client.resume_session_stored(&created).await.unwrap();
            client.resume_session_stored("old").await.unwrap();
            server.await.unwrap();
            client.close();
        });
        paths.assert();
        unavailable.assert();
    }

    #[tokio::test]
    async fn stored_resume_paginates_exact_identity_and_missing_session_never_remints() {
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            for found in [true, false] {
                for cursor in [Value::Null, json!("next-page")] {
                    let list = read_frame(&mut socket).await;
                    assert_eq!(list["method"], "session/list");
                    assert_eq!(list["params"], json!({"cwd":null,"cursor":cursor}));
                    let page = if cursor.is_null() {
                        json!({"sessions":[{"sessionId":"other","cwd":"/other"}],"nextCursor":"next-page"})
                    } else if found {
                        json!({"sessions":[{"sessionId":"exact","cwd":"/original"}]})
                    } else {
                        json!({"sessions":[]})
                    };
                    send_frame(&mut socket, respond(list["id"].as_u64().unwrap(), page)).await;
                }
                if found {
                    let resume = read_frame(&mut socket).await;
                    assert_eq!(resume["method"], "session/resume");
                    assert_eq!(
                        resume["params"],
                        json!({"sessionId":"exact","cwd":"/original","mcpServers":[]})
                    );
                    send_frame(
                        &mut socket,
                        respond(resume["id"].as_u64().unwrap(), json!({})),
                    )
                    .await;
                }
            }
            // A correlated barrier proves absence did not emit new/resume frames.
            let barrier = read_frame(&mut socket).await;
            assert_eq!(barrier["method"], "session/list");
            assert_eq!(barrier["params"]["cursor"], "barrier");
            send_frame(
                &mut socket,
                respond(barrier["id"].as_u64().unwrap(), json!({"sessions":[]})),
            )
            .await;
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        client.resume_session_stored("exact").await.unwrap();
        assert!(matches!(
            client.resume_session_stored("missing").await,
            Err(AcpError::Unavailable { .. })
        ));
        client.list_sessions(None, Some("barrier")).await.unwrap();
        server.await.unwrap();
        client.close();
    }

    #[tokio::test]
    async fn permission_replies_preserve_upstream_request_id_types() {
        let state = ConnState {
            attachments: tokio::sync::broadcast::channel(32).0,
            permissions: Mutex::new(None),
            chat_frames: AtomicBool::new(false),
            update_frames: AtomicBool::new(false),
            artifact_notices: None,
            pending: Mutex::new(HashMap::new()),
            dead: AtomicBool::new(false),
        };
        let (outbound, mut received) = mpsc::unbounded_channel();
        let (updates, _) = mpsc::unbounded_channel();
        let config_options = Arc::new(Mutex::new(ConfigCatalog::default()));
        for id in [json!("permission-1"), json!(-17), Value::Null, json!(4)] {
            dispatch_frame(
                &json!({"jsonrpc":"2.0", "id":id,
                "method":"session/request_permission", "params":{"sessionId":"s", "options":[]}}),
                &state,
                &outbound,
                &updates,
                &config_options,
            );
            let (Message::Text(text), _) = received.try_recv().unwrap() else {
                panic!("expected response")
            };
            let response: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(response["id"], id);
            assert_eq!(response["result"]["outcome"]["outcome"], "cancelled");
        }
        let (tx, mut rx) = mpsc::channel(1);
        *state.permissions.lock().unwrap() = Some(tx);
        for choice in ["deny", "allow", "unoffered", ""] {
            dispatch_frame(
                &json!({"jsonrpc":"2.0","id":-23,"method":"session/request_permission",
                "params":{"sessionId":"s","options":[{"optionId":"deny"},{"optionId":"allow"}]}}),
                &state,
                &outbound,
                &updates,
                &config_options,
            );
            let request = rx.try_recv().unwrap();
            assert_eq!(request.params()["sessionId"], "s");
            assert!(received.try_recv().is_err());
            let expected = match choice {
                "" => {
                    drop(request);
                    json!({"outcome":"cancelled"})
                }
                "unoffered" => {
                    assert!(request.select(choice).is_err());
                    json!({"outcome":"cancelled"})
                }
                _ => {
                    request.select(choice).unwrap();
                    json!({"outcome":"selected","optionId":choice})
                }
            };
            let (message, _) = received.try_recv().unwrap();
            let reply: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
            assert_eq!(reply["id"], -23);
            assert_eq!(reply["result"]["outcome"], expected);
        }
    }

    #[test]
    fn decoder_routes_batch_members_independently_and_never_answers_notifications() {
        let state = ConnState {
            attachments: tokio::sync::broadcast::channel(32).0,
            permissions: Mutex::new(None),
            chat_frames: AtomicBool::new(false),
            update_frames: AtomicBool::new(false),
            artifact_notices: None,
            pending: Mutex::new(HashMap::new()),
            dead: AtomicBool::new(false),
        };
        let (outbound, mut received) = mpsc::unbounded_channel();
        let (updates, _) = mpsc::unbounded_channel();
        let config_options = Arc::new(Mutex::new(ConfigCatalog::default()));
        dispatch_message(
            &json!([{"jsonrpc":"2.0","method":"unknown"}]),
            &state,
            &outbound,
            &updates,
            &config_options,
        );
        assert!(received.try_recv().is_err());
        dispatch_message(
            &json!([
            null,
            {"jsonrpc":"2.0","id":true,"method":"session/update"},
            {"jsonrpc":"2.0","id":"p","method":"session/request_permission","params":{}},
            {"jsonrpc":"2.0","id":-1,"method":"unknown"}]),
            &state,
            &outbound,
            &updates,
            &config_options,
        );
        let (Message::Text(text), _) = received.try_recv().unwrap() else {
            panic!("expected batch")
        };
        let replies: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(replies[0]["id"], "p");
        assert_eq!(replies[1]["id"], -1);
        assert_eq!(replies.as_array().unwrap().len(), 2);
    }

    async fn read_frame(socket: &mut TestSocket) -> Value {
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => {
                    return serde_json::from_str(&text).unwrap();
                }
                Some(Ok(Message::Ping(payload))) => {
                    socket.send(Message::Pong(payload)).await.unwrap();
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }
    }

    async fn send_frame(socket: &mut TestSocket, frame: Value) {
        socket
            .send(Message::Text(frame.to_string().into()))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn chat_frames_preserve_attachment_order_before_prompt_result() {
        let (url, server) = start_server(move |mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(&mut socket, respond(init["id"].as_u64().unwrap(), initialize_result(true))).await;
            let prompt = read_frame(&mut socket).await;
            for idx in 0..40 {
                let frame = if idx == 0 || idx == 39 {
                    json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk"}},"idx":idx})
                } else {
                    json!({"type":"attachment","sessionId":"s","idx":idx})
                };
                send_frame(&mut socket, frame).await;
            }
            send_frame(&mut socket, respond(prompt["id"].as_u64().unwrap(), json!({"stopReason":"end_turn"}))).await;
        }).await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        let mut frames = client.take_chat_frames().unwrap();
        client.initialize().await.unwrap();
        client.prompt("s", "hello").await.unwrap();
        for idx in 0..40 {
            assert_eq!(frames.try_recv().unwrap()["idx"], idx);
        }
        server.await.unwrap();
        client.close();
    }

    #[tokio::test]
    async fn silent_peer_and_ignored_cancel_survive_virtual_year_until_real_evidence() {
        let (seen_tx, mut seen_rx) = mpsc::unbounded_channel();
        let (release_tx, release_rx) = oneshot::channel();
        let (finish_tx, finish_rx) = oneshot::channel();
        let (url, server) = start_server(move |mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(true)),
            )
            .await;
            let prompt = read_frame(&mut socket).await;
            assert_eq!(prompt["method"], "session/prompt");
            seen_tx.send(()).unwrap();
            let cancel = read_frame(&mut socket).await;
            assert_eq!(cancel["method"], "session/cancel");
            assert!(cancel.get("id").is_none());
            seen_tx.send(()).unwrap();
            release_rx.await.unwrap();
            send_frame(
                &mut socket,
                json!({"jsonrpc":"2.0", "id":prompt["id"],
                "result":{"stopReason":"end_turn"}}),
            )
            .await;
            finish_rx.await.unwrap();
            send_frame(
                &mut socket,
                json!({"jsonrpc":"2.0", "method":"session/update",
                "params":{"sessionId":"s", "update":{"sessionUpdate":"state_update",
                    "state":"idle"}}}),
            )
            .await;
        })
        .await;
        let client = Arc::new(AcpClient::connect(&url, "").await.unwrap());
        client.initialize().await.unwrap();
        let mut updates = client.take_updates().unwrap();
        let pending_client = Arc::clone(&client);
        let pending = tokio::spawn(async move {
            pending_client
                .submit_prompt("s", vec![json!({"type":"text", "text":"once"})])
                .await
        });
        seen_rx.recv().await.unwrap();
        client.cancel("s").unwrap();
        seen_rx.recv().await.unwrap();
        // Only the test clock advances. No execution deadline is introduced.
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(366 * 24 * 60 * 60)).await;
        assert!(!pending.is_finished());
        assert!(updates.try_recv().is_err());
        assert!(!client.is_down());
        release_tx.send(()).unwrap();
        assert_eq!(
            pending.await.unwrap().unwrap().stop_reason.as_deref(),
            Some("end_turn")
        );
        assert!(
            updates.try_recv().is_err(),
            "admission is not terminal evidence"
        );
        finish_tx.send(()).unwrap();
        assert_eq!(updates.recv().await.unwrap()["update"]["state"], "idle");
        server.await.unwrap();
        client.close();
    }

    #[tokio::test]
    async fn uncorrelated_frames_do_not_complete_pending_input() {
        for malformed in [
            "[]",
            r#"{"jsonrpc":"1.0","id":1,"result":{}}"#,
            r#"{"jsonrpc":"2.0","id":{},"result":{}}"#,
            r#"{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-1,"message":"both"}}"#,
        ] {
            let (url, server) = start_server(move |mut socket| async move {
                let init = read_frame(&mut socket).await;
                send_frame(
                    &mut socket,
                    respond(init["id"].as_u64().unwrap(), initialize_result(true)),
                )
                .await;
                let request = read_frame(&mut socket).await;
                assert_eq!(request["method"], "session/prompt");
                socket.send(Message::Text(malformed.into())).await.unwrap();
            })
            .await;
            let client = AcpClient::connect(&url, "").await.unwrap();
            client.initialize().await.unwrap();
            let mut updates = client.take_updates().unwrap();
            let result = client
                .submit_prompt("s", vec![json!({"type":"text", "text":"once"})])
                .await;
            // The input was already written: fail loudly while retaining
            // uncertainty about execution, rather than calling it unsent.
            // (The server dropped the socket after the uncorrelated frame;
            // that disconnect, not the frame itself, settles the pending.)
            assert!(
                matches!(result, Err(AcpError::AmbiguousDelivery { .. })),
                "{malformed}: {result:?}"
            );
            assert!(
                updates.try_recv().is_err(),
                "malformed input is not a terminal update"
            );
            assert!(client.is_down());
            client.close();
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn undecodable_frames_never_fabricate_a_settlement() {
        let garbage = [
            Message::Text("{".into()),
            Message::Binary(vec![0xff, 0xfe, 0x00].into()),
        ];
        for garbage in garbage {
            let (seen_tx, mut seen_rx) = mpsc::unbounded_channel();
            let (release_tx, release_rx) = oneshot::channel();
            let (finish_tx, finish_rx) = oneshot::channel();
            let (url, server) = start_server(move |mut socket| async move {
                let init = read_frame(&mut socket).await;
                send_frame(
                    &mut socket,
                    respond(init["id"].as_u64().unwrap(), initialize_result(true)),
                )
                .await;
                let prompt = read_frame(&mut socket).await;
                assert_eq!(prompt["method"], "session/prompt");
                seen_tx.send(()).unwrap();
                socket.send(garbage).await.unwrap();
                release_rx.await.unwrap();
                send_frame(
                    &mut socket,
                    json!({"jsonrpc": "2.0", "id":prompt["id"],
                    "result":{"stopReason":"end_turn"}}),
                )
                .await;
                finish_rx.await.unwrap();
            })
            .await;
            let client = Arc::new(AcpClient::connect(&url, "").await.unwrap());
            client.initialize().await.unwrap();
            let mut updates = client.take_updates().unwrap();
            let pending_client = Arc::clone(&client);
            let pending = tokio::spawn(async move {
                pending_client
                    .submit_prompt("s", vec![json!({"type":"text", "text":"once"})])
                    .await
            });
            seen_rx.recv().await.unwrap();
            // Only the test clock advances: a skipped frame must not settle,
            // kill, or classify anything while the connection is merely noisy.
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(366 * 24 * 60 * 60)).await;
            assert!(!pending.is_finished());
            assert!(updates.try_recv().is_err());
            assert!(!client.is_down());
            tokio::time::resume();
            release_tx.send(()).unwrap();
            assert_eq!(
                pending.await.unwrap().unwrap().stop_reason.as_deref(),
                Some("end_turn")
            );
            assert!(!client.is_down());
            finish_tx.send(()).unwrap();
            server.await.unwrap();
            client.close();
        }
    }

    #[tokio::test]
    async fn undecodable_frame_is_skipped_and_the_connection_stays_usable() {
        let (finish_tx, finish_rx) = oneshot::channel();
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(true)),
            )
            .await;
            let prompt = read_frame(&mut socket).await;
            assert_eq!(prompt["method"], "session/prompt");
            socket
                .send(Message::Text("{ this is not JSON".into()))
                .await
                .unwrap();
            send_frame(
                &mut socket,
                json!({"jsonrpc": "2.0", "method":"session/update",
                "params":{"sessionId":"s", "update":{"sessionUpdate":"agent_message_chunk",
                    "content":{"type":"text", "text":"past the noise"}}}}),
            )
            .await;
            send_frame(
                &mut socket,
                json!({"jsonrpc": "2.0", "id":prompt["id"],
                "result":{"stopReason":"end_turn"}}),
            )
            .await;
            let follow_up = read_frame(&mut socket).await;
            assert_eq!(follow_up["method"], "session/list");
            send_frame(
                &mut socket,
                respond(follow_up["id"].as_u64().unwrap(), json!({"sessions":[]})),
            )
            .await;
            finish_rx.await.unwrap();
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        let mut updates = client.take_updates().unwrap();
        assert_eq!(
            client
                .submit_prompt("s", vec![json!({"type":"text", "text":"once"})])
                .await
                .unwrap()
                .stop_reason
                .as_deref(),
            Some("end_turn")
        );
        assert_eq!(
            updates.recv().await.unwrap()["update"]["content"]["text"],
            "past the noise"
        );
        assert!(!client.is_down());
        assert_eq!(
            client.list_sessions(None, None).await.unwrap()["sessions"]
                .as_array()
                .map(Vec::len),
            Some(0)
        );
        assert!(!client.is_down());
        finish_tx.send(()).unwrap();
        server.await.unwrap();
        client.close();
    }

    #[tokio::test]
    async fn session_startup_refusal_settles_only_its_pending_request() {
        let (finish_tx, finish_rx) = oneshot::channel();
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(true)),
            )
            .await;
            // Numeric product requestId: refused before native forwarding.
            let first = read_frame(&mut socket).await;
            assert_eq!(first["method"], "session/new");
            send_frame(
                &mut socket,
                json!({"type":"sessionStartupError", "requestId":first["id"],
                    "error":{"code":"unavailable", "message":"All worker slots are occupied"}}),
            )
            .await;
            // String requestId spelling of the pending id still matches.
            let second = read_frame(&mut socket).await;
            assert_eq!(second["method"], "session/new");
            send_frame(
                &mut socket,
                json!({"type":"sessionStartupError",
                    "requestId":second["id"].as_u64().unwrap().to_string(),
                    "error":{"code":"unavailable", "message":"still occupied"}}),
            )
            .await;
            // Invalid shapes are consumed without fabricating an error...
            let third = read_frame(&mut socket).await;
            assert_eq!(third["method"], "session/new");
            send_frame(
                &mut socket,
                json!({"type":"sessionStartupError", "requestId":third["id"],
                    "error":{"code":"busy", "message":"wrong code"}}),
            )
            .await;
            send_frame(
                &mut socket,
                json!({"type":"sessionStartupError", "requestId":"not-a-number",
                    "error":{"code":"unavailable", "message":"unparseable id"}}),
            )
            .await;
            // ...so the request settles on its real JSON-RPC response.
            send_frame(
                &mut socket,
                respond(
                    third["id"].as_u64().unwrap(),
                    json!({"sessionId":"opaque/runtime:id"}),
                ),
            )
            .await;
            finish_rx.await.unwrap();
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        match client.new_session("/workspace").await {
            Err(AcpError::Startup { message }) => {
                assert_eq!(message, "All worker slots are occupied")
            }
            other => panic!("numeric refusal: {other:?}"),
        }
        assert!(
            !client.is_down(),
            "refusal must not kill the open connection"
        );
        match client.new_session("/workspace").await {
            Err(AcpError::Startup { message }) => assert_eq!(message, "still occupied"),
            other => panic!("string refusal: {other:?}"),
        }
        assert!(!client.is_down());
        // The connection stays usable after refusals and past invalid shapes.
        assert_eq!(
            client.new_session("/workspace").await.unwrap(),
            "opaque/runtime:id"
        );
        assert!(!client.is_down());
        finish_tx.send(()).unwrap();
        server.await.unwrap();
        client.close();
    }

    fn respond(id: u64, result: Value) -> Value {
        json!({"jsonrpc": "2.0", "id": id, "result": result})
    }

    async fn start_server<F, Fut>(handler: F) -> (String, tokio::task::JoinHandle<()>)
    where
        F: FnOnce(TestSocket) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let socket = accept_async(stream).await.unwrap();
            handler(socket).await;
        });
        (url, task)
    }

    fn initialize_result(load_session: bool) -> Value {
        json!({
            "protocolVersion": ACP_PROTOCOL_VERSION,
            "agentInfo": {"name":"fixture", "version":"1"},
            "agentCapabilities": {"loadSession": load_session, "sessionCapabilities": {"resume":{}}},
        })
    }

    #[tokio::test]
    async fn prompt_observation_ends_at_its_response_without_consuming_other_updates() {
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            assert_eq!(init["params"]["clientInfo"], json!({"name":"example","version":"2"}));
            send_frame(&mut socket, respond(init["id"].as_u64().unwrap(), initialize_result(false))).await;
            let mut ids = HashMap::new();
            for _ in 0..3 {
                let request = read_frame(&mut socket).await;
                assert_eq!(request["method"], "session/prompt");
                let params = &request["params"];
                assert_eq!(params.as_object().unwrap().len(), 2);
                let key = params["prompt"][0]["text"].as_str().unwrap();
                ids.insert(key.to_owned(), request["id"].as_u64().unwrap());
            }
            let chunk = |session: &str, text: &str| json!({
                "jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,
                "update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}}
            });
            let done = |key: &str| respond(ids[key], json!({"stopReason":"end_turn"}));
            send_frame(&mut socket, json!([
                chunk("a","first"), chunk("b","other"), done("early"),
                chunk("a","second"), done("late"), done("other"), chunk("a","after")
            ])).await;
        }).await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        let mut updates = client.take_updates().unwrap();
        client
            .initialize_with_client_info("example", "2")
            .await
            .unwrap();
        let (early, late, other) = tokio::join!(
            client.prompt_with_message_chunks("a", "early"),
            client.prompt_with_message_chunks("a", "late"),
            client.prompt_with_message_chunks("b", "other"),
        );
        let text = |s: &str| json!({"type":"text","text":s});
        assert_eq!(early.unwrap().1, vec![text("first")]);
        assert_eq!(late.unwrap().1, vec![text("first"), text("second")]);
        assert_eq!(other.unwrap().1, vec![text("other")]);
        for expected in ["first", "other", "second", "after"] {
            assert_eq!(
                updates.recv().await.unwrap()["update"]["content"],
                text(expected)
            );
        }
        server.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn happy_path_connect_initialize_sessions_prompt() {
        let prompt_count = Arc::new(AtomicUsize::new(0));
        let server_prompt_count = Arc::clone(&prompt_count);
        let (url, server) = start_server(move |mut socket| {
            let server_prompt_count = Arc::clone(&server_prompt_count);
            async move {
                let init = read_frame(&mut socket).await;
                assert_eq!(init["method"], "initialize");
                assert_eq!(init["params"]["protocolVersion"], 1);
                assert_eq!(
                    init["params"]["clientCapabilities"]["session"]["configOptions"]["boolean"],
                    json!({})
                );
                assert_eq!(init["params"]["clientInfo"], json!({"name":"hypercli-rs-sdk","version":env!("CARGO_PKG_VERSION")}));
                let init_id = init["id"].as_u64().unwrap();
                send_frame(&mut socket, respond(init_id, initialize_result(true))).await;

                let new = read_frame(&mut socket).await;
                assert_eq!(new["method"], "session/new");
                assert_eq!(new["params"]["cwd"], "/workspace");
                send_frame(
                    &mut socket,
                    respond(new["id"].as_u64().unwrap(), json!({"sessionId": "sess-1"})),
                )
                .await;

                let resumed = read_frame(&mut socket).await;
                assert_eq!(resumed["method"], "session/resume");
                assert!(resumed["params"].get("replayFrom").is_none());
                assert_eq!(resumed["params"]["sessionId"], "sess-1");
                send_frame(
                    &mut socket,
                    respond(resumed["id"].as_u64().unwrap(), json!({})),
                )
                .await;

                let prompt = read_frame(&mut socket).await;
                assert_eq!(prompt["method"], "session/prompt");
                assert_eq!(
                    prompt["params"]["prompt"],
                    json!([{"type": "text", "text": "hello agent"}])
                );
                let prompt_id = prompt["id"].as_u64().unwrap();
                server_prompt_count.fetch_add(1, Ordering::SeqCst);

                send_frame(
                    &mut socket,
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "sess-1",
                            "update": {"sessionUpdate": "agent_message_chunk", "content":{"type":"text", "text":"reply"}},
                        },
                    }),
                )
                .await;
                send_frame(
                    &mut socket,
                    json!({
                        "jsonrpc": "2.0",
                        "id": 900,
                        "method": "session/request_permission",
                        "params": {"sessionId":"sess-1", "toolCall":{"toolCallId":"tool","title":"Read file"}, "options":[{"optionId":"deny", "kind":"reject_once", "name":"Deny"}]},
                    }),
                )
                .await;
                let permission_reply = read_frame(&mut socket).await;
                assert_eq!(permission_reply["id"], 900);
                assert_eq!(
                    permission_reply["result"]["outcome"]["outcome"],
                    "cancelled"
                );
                send_frame(
                    &mut socket,
                    respond(prompt_id, json!({"stopReason": "end_turn"})),
                )
                .await;
                let cancel = read_frame(&mut socket).await;
                assert_eq!(cancel["method"], "session/cancel");
                assert!(cancel.get("id").is_none());
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await;

        let client = AcpClient::connect(&url, "secret-token").await.unwrap();
        let mut updates = client.take_updates().unwrap();
        client.initialize().await.unwrap();
        let session_id = client.new_session("/workspace").await.unwrap();
        assert_eq!(session_id, "sess-1");
        client
            .resume_session("/workspace", &session_id)
            .await
            .unwrap();

        let result = client
            .submit_prompt(
                &session_id,
                vec![json!({"type":"text", "text":"hello agent"})],
            )
            .await
            .unwrap();
        assert_eq!(result.stop_reason.as_deref(), Some("end_turn"));
        client.cancel(&session_id).unwrap();

        let update = updates.recv().await.unwrap();
        assert_eq!(update["sessionId"], "sess-1");
        assert_eq!(update["update"]["sessionUpdate"], "agent_message_chunk");

        client.close();
        assert!(client.closed());
        server.await.unwrap();
        assert_eq!(prompt_count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn connect_sends_token_as_bearer_header_and_preserves_the_query() {
        let captured = Arc::new(Mutex::new(None::<(Option<String>, Option<String>)>));
        let server_headers = Arc::clone(&captured);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws?agent_id=abc", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            #[allow(clippy::result_large_err)]
            let mut socket = tokio_tungstenite::accept_hdr_async(
                stream,
                move |request: &tokio_tungstenite::tungstenite::handshake::server::Request,
                      response| {
                    *server_headers.lock().unwrap() = Some((
                        request.uri().query().map(str::to_owned),
                        request
                            .headers()
                            .get("authorization")
                            .and_then(|value| value.to_str().ok())
                            .map(str::to_owned),
                    ));
                    Ok(response)
                },
            )
            .await
            .unwrap();
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        });

        let client = AcpClient::connect(&url, "secret-token").await.unwrap();
        client.initialize().await.unwrap();
        let (query, authorization) = captured.lock().unwrap().clone().unwrap();
        let query = query.unwrap();
        assert_eq!(query, "agent_id=abc");
        // The credential rides the Authorization header, not the URL; the
        // backend's user-facing WS lanes accept both forms (ws_auth.py).
        assert_eq!(authorization.as_deref(), Some("Bearer secret-token"));
        assert!(!query.contains("token="));
        client.close();
        server.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn connect_without_a_token_dials_without_the_bearer_header() {
        let authorization = Arc::new(Mutex::new(None::<Option<String>>));
        let server_headers = Arc::clone(&authorization);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            #[allow(clippy::result_large_err)]
            let mut socket =
                tokio_tungstenite::accept_hdr_async(
                    stream,
                    move |request: &tokio_tungstenite::tungstenite::handshake::server::Request,
                          response| {
                        *server_headers.lock().unwrap() =
                            Some(request.headers().get("authorization").map(|value| {
                                String::from_utf8_lossy(value.as_bytes()).into_owned()
                            }));
                        Ok(response)
                    },
                )
                .await
                .unwrap();
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        });

        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        // The dial leaves the authorization header unset without a token.
        assert!(authorization
            .lock()
            .unwrap()
            .as_ref()
            .is_none_or(std::option::Option::is_none));
        client.close();
        server.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn connect_failure_is_retryable() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        drop(listener);
        let error = AcpClient::connect(&url, "token").await.unwrap_err();
        assert!(error.is_retryable());
        assert!(!error.is_ambiguous());
    }

    #[tokio::test]
    async fn subagents_preserve_nested_updates_and_late_permissions_on_the_parent_connection() {
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            assert_eq!(
                init["params"]["clientCapabilities"],
                json!({
                    "session":{"configOptions":{"boolean":{}}}, "subagents":{}
                })
            );
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            let prompt = read_frame(&mut socket).await;
            assert_eq!(prompt["method"], "session/prompt");
            for (parent, child) in [("root", "worker"), ("worker", "nested")] {
                send_frame(
                    &mut socket,
                    json!({"jsonrpc":"2.0","method":"session/update",
                    "params":{"sessionId":parent,"update":{"sessionUpdate":"subagent_update",
                    "sessionId":child,"title":null,"state":{"state":"running"}}}}),
                )
                .await;
            }
            send_frame(
                &mut socket,
                respond(
                    prompt["id"].as_u64().unwrap(),
                    json!({"stopReason":"end_turn"}),
                ),
            )
            .await;
            send_frame(
                &mut socket,
                json!({"jsonrpc":"2.0","method":"session/update",
                "params":{"sessionId":"nested","update":{"sessionUpdate":"session_message",
                "messageId":"m","senderSessionId":"worker"}}}),
            )
            .await;
            send_frame(
                &mut socket,
                json!({"jsonrpc":"2.0","method":"session/request_permission","id":"late",
                "params":{"sessionId":"nested","toolCall":{"toolCallId":"t"},"options":[]}}),
            )
            .await;
            let reply = read_frame(&mut socket).await;
            assert_eq!(reply["id"], "late");
            assert_eq!(reply["result"]["outcome"]["outcome"], "cancelled");
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        let mut frames = client.take_update_frames().unwrap();
        client
            .initialize_with_options("fixture", "1", AcpInitializeOptions { subagents: true })
            .await
            .unwrap();
        client.initialize().await.unwrap();
        client.prompt("root", "test").await.unwrap();
        for (parent, child) in [("root", "worker"), ("worker", "nested")] {
            let frame = frames.recv().await.unwrap();
            let view = SubagentUpdate::from_update(&frame).unwrap();
            assert_eq!(view.parent_session_id, parent);
            assert_eq!(view.child_session_id, child);
            assert_eq!(view.patch.get("title"), Some(&Value::Null));
            assert_eq!(
                SubagentUpdate::from_update(&frame["params"]).unwrap().patch,
                view.patch
            );
        }
        let message = frames.recv().await.unwrap();
        assert_eq!(message["params"]["sessionId"], "nested");
        assert!(SubagentUpdate::from_update(&message).is_none());
        let request = frames.recv().await.unwrap();
        assert_eq!(request["id"], "late");
        assert!(SubagentUpdate::from_update(&request).is_none());
        server.await.unwrap();
        client.close();
    }

    #[tokio::test]
    async fn initialize_has_one_owner_and_reuses_success() {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let (url, server) = start_server(move |mut socket| async move {
            let init = read_frame(&mut socket).await;
            assert_eq!(init["method"], "initialize");
            assert!(init["params"]["clientCapabilities"]
                .get("subagents")
                .is_none());
            entered_tx.send(()).unwrap();
            release_rx.await.unwrap();
            // Implementation info is opaque to this raw client.
            send_frame(
                &mut socket,
                respond(
                    init["id"].as_u64().unwrap(),
                    json!({"protocolVersion":1,"agentCapabilities":{}}),
                ),
            )
            .await;
            let next = read_frame(&mut socket).await;
            assert_eq!(next["method"], "session/list");
            send_frame(
                &mut socket,
                respond(next["id"].as_u64().unwrap(), json!({"sessions":[]})),
            )
            .await;
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        let (first, ()) = tokio::join!(client.initialize(), async {
            entered_rx.await.unwrap();
            assert!(matches!(
                client.initialize().await,
                Err(AcpError::Protocol(_))
            ));
            release_tx.send(()).unwrap();
        });
        assert_eq!(client.initialize().await.unwrap(), first.unwrap());
        client.list_sessions(None, None).await.unwrap();
        server.await.unwrap();
        client.close();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn session_new_and_its_single_first_message_prompt_carry_the_correlation_record() {
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            // The approved record on session/new, exactly five fields.
            let new = read_frame(&mut socket).await;
            assert_eq!(new["method"], "session/new");
            let record = &new["params"]["_meta"]["com.hypercli/session-opening"];
            assert_eq!(
                record,
                &json!({
                    "app": "hypercli", "version": "9.9.9-test",
                    "requestId": "123e4567-e89b-42d3-a456-426614174000",
                    "agentId": "agent-7", "runner": true,
                }),
            );
            send_frame(
                &mut socket,
                respond(
                    new["id"].as_u64().unwrap(),
                    json!({"sessionId": "first-message-session"}),
                ),
            )
            .await;
            let prompt = read_frame(&mut socket).await;
            assert_eq!(prompt["method"], "session/prompt");
            assert_eq!(
                prompt["params"]["prompt"],
                json!([{"type":"text","text":"Session opened."}])
            );
            assert_eq!(
                prompt["params"]["_meta"]["com.hypercli/session-opening"], *record,
                "the first message prompt reuses the session/new record verbatim"
            );
            send_frame(
                &mut socket,
                respond(
                    prompt["id"].as_u64().unwrap(),
                    json!({"stopReason": "end_turn"}),
                ),
            )
            .await;
            // Ordinary turns stay vanilla: no _meta key at all.
            let ordinary = read_frame(&mut socket).await;
            assert_eq!(ordinary["method"], "session/prompt");
            assert!(ordinary["params"].get("_meta").is_none());
            send_frame(
                &mut socket,
                respond(
                    ordinary["id"].as_u64().unwrap(),
                    json!({"stopReason": "end_turn"}),
                ),
            )
            .await;
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        let metadata = crate::FirstMessageMetadata::new(
            "agent-7",
            true,
            Some("9.9.9-test"),
            Some("123e4567-e89b-42d3-a456-426614174000"),
        )
        .unwrap();
        let session_id = client
            .new_session_with_first_message_metadata("/runtime/project", &[], &metadata)
            .await
            .unwrap();
        assert_eq!(session_id, "first-message-session");
        client
            .prompt_with_first_message_metadata(&session_id, "Session opened.", &metadata)
            .await
            .unwrap();
        // Reader fn reconstructs the record from the retained params.
        assert!(crate::first_message::first_message_of(&json!({
            "_meta": {"com.hypercli/session-opening": {
                "app": "hypercli", "version": "9.9.9-test",
                "requestId": "123e4567-e89b-42d3-a456-426614174000",
                "agentId": "agent-7", "runner": true }}
        }))
        .is_some());
        let later = client.prompt(&session_id, "Follow-up turn").await.unwrap();
        assert_eq!(later.stop_reason.as_deref(), Some("end_turn"));
        client.close();
        server.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn initialize_rpc_error_is_terminal_not_retryable() {
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                json!({
                    "jsonrpc": "2.0",
                    "id": init["id"],
                    "error": {"code": 0, "message": "bad auth", "data": {"peer": [null, 7]}},
                }),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        })
        .await;

        let client = AcpClient::connect(&url, "token").await.unwrap();
        let error = client.initialize().await.unwrap_err();
        match &error {
            AcpError::Request {
                method,
                code,
                message,
                data,
            } => {
                assert_eq!(method, "initialize");
                assert_eq!(*code, Some(0));
                assert_eq!(message, "bad auth");
                assert_eq!(data, &Some(json!({"peer": [null, 7]})));
            }
            other => panic!("expected AcpError::Request, got {other:?}"),
        }
        assert!(!error.is_retryable());
        assert!(!error.is_ambiguous());
        // A failed initialize closes the client.
        assert!(client.closed());
        let error = client.new_session("/workspace").await.unwrap_err();
        assert!(matches!(error, AcpError::Closed));
        server.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn pre_prompt_transport_drop_is_retryable() {
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            // Drop the socket before any session/prompt frame: restarting is safe.
        })
        .await;

        let client = AcpClient::connect(&url, "token").await.unwrap();
        client.initialize().await.unwrap();
        server.await.unwrap();
        // Give the read loop a moment to observe the close.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(client.is_down());
        let error = client.new_session("/workspace").await.unwrap_err();
        assert!(error.is_retryable(), "expected retryable, got {error:?}");
        assert!(!error.is_ambiguous());
        client.close();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn post_prompt_send_drop_is_ambiguous_and_prompt_never_resent() {
        let prompt_count = Arc::new(AtomicUsize::new(0));
        let server_prompt_count = Arc::clone(&prompt_count);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("ws://{addr}/ws");
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(true)),
            )
            .await;
            let new = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(new["id"].as_u64().unwrap(), json!({"sessionId": "sess-1"})),
            )
            .await;
            let prompt = read_frame(&mut socket).await;
            assert_eq!(prompt["method"], "session/prompt");
            server_prompt_count.fetch_add(1, Ordering::SeqCst);
            // Drop the socket mid-turn without answering.
        });

        let client = AcpClient::connect(&url, "token").await.unwrap();
        client.initialize().await.unwrap();
        let session_id = client.new_session("/workspace").await.unwrap();
        let error = client
            .submit_prompt(
                &session_id,
                vec![json!({"type":"text", "text":"run the task"})],
            )
            .await
            .unwrap_err();
        assert!(error.is_ambiguous(), "expected ambiguous, got {error:?}");
        assert!(!error.is_retryable());
        server.await.unwrap();

        // The client never reconnects or re-sends: a second prompt attempt is
        // classified pre-send (retryable) and no second frame ever leaves.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let error = client
            .submit_prompt(
                &session_id,
                vec![json!({"type":"text", "text":"run the task"})],
            )
            .await
            .unwrap_err();
        assert!(error.is_retryable(), "expected retryable, got {error:?}");
        assert_eq!(prompt_count.load(Ordering::SeqCst), 1);

        // And the client never re-dialed: no second connection arrives.
        drop(client);
        let listener = TcpListener::bind(addr).await.unwrap();
        let redial = tokio::time::timeout(Duration::from_millis(100), listener.accept()).await;
        assert!(redial.is_err(), "client must never re-dial");
        assert_eq!(prompt_count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn dropped_in_flight_request_future_pops_the_pending_entry() {
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(true)),
            )
            .await;
            let new = read_frame(&mut socket).await;
            assert_eq!(new["method"], "session/new");
            // Never answer: the caller is expected to drop the request future.
            tokio::time::sleep(Duration::from_millis(200)).await;
        })
        .await;

        let client = AcpClient::connect(&url, "token").await.unwrap();
        client.initialize().await.unwrap();
        // Timeout drops the in-flight request future mid-await.
        let timed_out =
            tokio::time::timeout(Duration::from_millis(50), client.new_session("/workspace")).await;
        assert!(timed_out.is_err());
        // The cancelled request must not linger in the pending table: the
        // awaiting future's drop pops its entry immediately.
        assert!(client.state.pending.lock().unwrap().is_empty());
        // And the connection is still usable afterwards.
        client.close();
        server.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn peer_refusal_is_preserved_without_fallback() {
        let (url, server) = start_server(move |mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            for method in [
                "session/resume",
                "session/new",
                "session/list",
                "session/close",
                "session/prompt",
            ] {
                let frame = read_frame(&mut socket).await;
                assert_eq!(frame["method"], method);
                send_frame(
                    &mut socket,
                    json!({"jsonrpc":"2.0", "id":frame["id"],
                    "error":{"code":-32601,"message":"peer refusal"}}),
                )
                .await;
            }
            let cancel = read_frame(&mut socket).await;
            assert_eq!(cancel["method"], "session/cancel");
            assert!(cancel.get("id").is_none());
        })
        .await;

        let client = AcpClient::connect(&url, "token").await.unwrap();
        client.initialize().await.unwrap();
        let error = client
            .resume_session("/workspace", "sess-stale")
            .await
            .unwrap_err();
        match &error {
            AcpError::Request {
                method,
                code,
                message,
                data,
            } => {
                assert_eq!(method, "session/resume");
                assert_eq!(data, &None);
                assert_eq!(*code, Some(-32601));
                assert_eq!(message, "peer refusal");
            }
            other => panic!("expected peer refusal, got {other:?}"),
        }
        assert!(!error.is_retryable());
        assert!(!error.is_ambiguous());

        assert!(matches!(
            client.new_session("/workspace").await,
            Err(AcpError::Request { .. })
        ));
        assert!(matches!(
            client.list_sessions(None, None).await,
            Err(AcpError::Request { .. })
        ));
        assert!(matches!(
            client.close_session("sess-stale").await,
            Err(AcpError::Request { .. })
        ));
        assert!(matches!(
            client.submit_prompt("sess-stale", vec![]).await,
            Err(AcpError::Request { .. })
        ));
        client.cancel("sess-stale").unwrap();
        server.await.unwrap();
        client.close();
    }

    #[tokio::test]
    async fn standard_list_resume_close_frames() {
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(true)),
            )
            .await;
            let list = read_frame(&mut socket).await;
            assert_eq!(list["method"], "session/list");
            assert_eq!(list["params"], json!({"cwd":null,"cursor":"opaque"}));
            send_frame(
                &mut socket,
                respond(list["id"].as_u64().unwrap(), json!({"sessions":[]})),
            )
            .await;
            let resume = read_frame(&mut socket).await;
            assert_eq!(resume["method"], "session/resume");
            assert_eq!(
                resume["params"],
                json!({"cwd":"/original", "sessionId":"same-id", "mcpServers":[]})
            );
            send_frame(
                &mut socket,
                respond(resume["id"].as_u64().unwrap(), json!({})),
            )
            .await;
            let close = read_frame(&mut socket).await;
            assert_eq!(close["method"], "session/close");
            assert_eq!(close["params"], json!({"sessionId":"same-id"}));
            send_frame(
                &mut socket,
                respond(close["id"].as_u64().unwrap(), json!({})),
            )
            .await;
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        client.list_sessions(None, Some("opaque")).await.unwrap();
        client.resume_session("/original", "same-id").await.unwrap();
        client.close_session("same-id").await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn explicit_runtime_cwd_overrides_are_sent_verbatim() {
        const PATHS: [&str; 5] = [
            "/runtime/custom root/../project",
            r"C:\Users\runner\.hypercli\project",
            r"\\runtime\share\project",
            "relative",
            "~/.hypercli/project",
        ];
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(true)),
            )
            .await;
            for cwd in PATHS {
                let new = read_frame(&mut socket).await;
                assert_eq!(new["method"], "session/new");
                assert_eq!(new["params"], json!({"cwd": cwd, "mcpServers": []}));
                send_frame(
                    &mut socket,
                    respond(
                        new["id"].as_u64().unwrap(),
                        json!({"sessionId": "original"}),
                    ),
                )
                .await;
                let resume = read_frame(&mut socket).await;
                assert_eq!(resume["method"], "session/resume");
                assert_eq!(
                    resume["params"],
                    json!({"cwd": cwd, "sessionId": "original", "mcpServers": []}),
                );
                send_frame(
                    &mut socket,
                    respond(resume["id"].as_u64().unwrap(), json!({})),
                )
                .await;
            }
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        for cwd in PATHS {
            let session_id = client.new_session(cwd).await.unwrap();
            client.resume_session(cwd, &session_id).await.unwrap();
        }
        server.await.unwrap();
    }

    #[tokio::test]
    async fn initialize_rejects_non_v1_and_closes_without_fallback() {
        for result in [
            json!({"protocolVersion":2,"capabilities":{}}),
            json!({"info":{"name":"fixture"}}),
        ] {
            let (url, server) = start_server(move |mut socket| async move {
                let init = read_frame(&mut socket).await;
                send_frame(&mut socket, respond(init["id"].as_u64().unwrap(), result)).await;
            })
            .await;
            let client = AcpClient::connect(&url, "").await.unwrap();
            assert!(matches!(
                client.initialize().await,
                Err(AcpError::Protocol(_))
            ));
            assert!(client.closed());
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn admission_is_not_a_v1_terminal_result() {
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(true)),
            )
            .await;
            let prompt = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(
                    prompt["id"].as_u64().unwrap(),
                    json!({"messageId":"not-completion"}),
                ),
            )
            .await;
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        let error = client
            .submit_prompt("s", vec![json!({"type":"text","text":"once"})])
            .await
            .unwrap_err();
        assert!(error.is_ambiguous());
        assert!(!error.is_retryable());
        server.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn new_session_with_first_message_sends_preamble_immediately_before_new() {
        let verbatim = "  \tVerbatim first message\r\n  ";
        let (url, server) = start_server(move |mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            let mut frames = Vec::new();
            let mut counter = 0u64;
            while frames.len() < 5 {
                let frame = read_frame(&mut socket).await;
                if frame.get("method").and_then(Value::as_str) == Some("session/new") {
                    counter += 1;
                    send_frame(
                        &mut socket,
                        respond(
                            frame["id"].as_u64().unwrap(),
                            json!({"sessionId": format!("sess-{counter}")}),
                        ),
                    )
                    .await;
                }
                frames.push(frame);
            }
            let mut paired = std::collections::HashMap::new();
            let mut idx = 0;
            while idx < frames.len() {
                if frames[idx].get("type").and_then(Value::as_str) == Some("firstMessage") {
                    let next = &frames[idx + 1];
                    assert_eq!(next["method"], "session/new");
                    let cwd = next["params"]["cwd"].as_str().unwrap().to_owned();
                    assert_eq!(next["params"], json!({"cwd": cwd, "mcpServers": []}));
                    paired.insert(cwd, Some(frames[idx]["text"].as_str().unwrap().to_owned()));
                    idx += 2;
                } else {
                    assert_eq!(frames[idx]["method"], "session/new");
                    let cwd = frames[idx]["params"]["cwd"].as_str().unwrap().to_owned();
                    assert_eq!(frames[idx]["params"], json!({"cwd": cwd, "mcpServers": []}));
                    paired.insert(cwd, None);
                    idx += 1;
                }
            }
            assert_eq!(paired.get("/a"), Some(&Some(verbatim.to_owned())));
            assert_eq!(paired.get("/b"), Some(&None));
            assert_eq!(paired.get("/c"), Some(&Some(String::new())));
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        let (r1, r2, r3) = tokio::join!(
            client.new_session_with_first_message("/a", &[], Some(verbatim)),
            client.new_session_with_first_message("/b", &[], None),
            client.new_session_with_first_message("/c", &[], Some("")),
        );
        assert!(r1.is_ok() && r2.is_ok() && r3.is_ok());
        client.close();
        server.await.unwrap();
    }

    #[test]
    fn new_session_default_with_first_message_resolves_cwd_and_sends_first_message() {
        let mut http = mockito::Server::new();
        let paths = http
            .mock("GET", "/agents/deployments/agent-1/runtime-paths")
            .with_status(200)
            .with_body(r#"{"cwd":"/launch/default"}"#)
            .expect(1)
            .create();
        let platform = HyperCliClient::with_http_builders(
            crate::ClientConfig {
                api_base: Url::parse(&format!("{}/agents", http.url())).unwrap(),
                api_key: secrecy::SecretString::from("test-key"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&http.url()).unwrap(),
            reqwest::blocking::Client::builder().no_proxy(),
            reqwest::Client::builder().no_proxy(),
        )
        .unwrap();
        let verbatim = "  default cwd first message\r\n";
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let (url, server) = start_server(move |mut socket| async move {
                let init = read_frame(&mut socket).await;
                send_frame(
                    &mut socket,
                    respond(init["id"].as_u64().unwrap(), initialize_result(false)),
                )
                .await;
                let preamble = read_frame(&mut socket).await;
                assert_eq!(preamble, json!({"type": "firstMessage", "text": verbatim}));
                let new = read_frame(&mut socket).await;
                assert_eq!(new["method"], "session/new");
                assert_eq!(
                    new["params"],
                    json!({"cwd": "/launch/default", "mcpServers": []})
                );
                send_frame(
                    &mut socket,
                    respond(new["id"].as_u64().unwrap(), json!({"sessionId": "s-def"})),
                )
                .await;
            })
            .await;
            let client = AcpClient::connect(&url, "").await.unwrap();
            client.initialize().await.unwrap();
            let sid = client
                .new_session_default_with_first_message(&platform, "agent-1", Some(verbatim))
                .await
                .unwrap();
            assert_eq!(sid, "s-def");
            client.close();
            server.await.unwrap();
        });
        paths.assert();
    }

    /// Room-model fixture: one model-category select, one mode select, one
    /// boolean — the shapes the pinned v1 config-option surface uses.
    fn room_resume_detail(current_model: &str) -> Value {
        json!({"configOptions": [
            {"type":"select","id":"model-picker","name":"Model","category":"model",
             "currentValue":current_model,
             "options":[{"value":"old-model","name":"Old"},{"value":"new-model","name":"New"}]},
            {"type":"select","id":"mode","name":"Mode","category":"mode",
             "currentValue":"ask","options":[]},
            {"type":"boolean","id":"thinking","name":"Thinking",
             "category":"thought_level","currentValue":false},
        ]})
    }

    /// Assert the scripted exchange is complete: no further data frame may
    /// arrive. Connected silence (timeout) and the client's own Close both
    /// pass; any data frame — a hidden retry, an extra resume — fails.
    async fn expect_silence(socket: &mut TestSocket) {
        match tokio::time::timeout(Duration::from_millis(150), socket.next()).await {
            Err(_elapsed) => {}
            Ok(Some(Ok(Message::Close(_)))) => {}
            other => panic!("expected silence after the scripted exchange, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn room_model_helpers_compose_resume_set_and_retained_reads() {
        let resume_detail = room_resume_detail("old-model");
        let updated_detail = room_resume_detail("new-model");
        let wire_resume = resume_detail.clone();
        let wire_updated = updated_detail.clone();
        let (url, server) = start_server(move |mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            // The room child is unread on this connection: the stored-resume
            // composition pages the standard catalog for the original cwd.
            let list = read_frame(&mut socket).await;
            assert_eq!(list["method"], "session/list");
            assert_eq!(list["params"], json!({"cwd": null, "cursor": null}));
            send_frame(
                &mut socket,
                respond(
                    list["id"].as_u64().unwrap(),
                    json!({"sessions":[{"sessionId":"room-child","cwd":"/room/work"}]}),
                ),
            )
            .await;
            let resume = read_frame(&mut socket).await;
            assert_eq!(resume["method"], "session/resume");
            assert_eq!(
                resume["params"],
                json!({"sessionId":"room-child","cwd":"/room/work","mcpServers":[]})
            );
            send_frame(
                &mut socket,
                respond(resume["id"].as_u64().unwrap(), wire_resume),
            )
            .await;
            // The retained catalog serves the reads: the next frame on
            // the wire is the set itself, with the advertised option's id.
            let set = read_frame(&mut socket).await;
            assert_eq!(set["method"], "session/set_config_option");
            assert_eq!(
                set["params"],
                json!({"sessionId":"room-child","configId":"model-picker","value":"new-model"})
            );
            send_frame(
                &mut socket,
                respond(set["id"].as_u64().unwrap(), wire_updated),
            )
            .await;
            expect_silence(&mut socket).await;
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        // The model selector's attach step: the raw resume payload,
        // verbatim.
        let detail = client.resume_room_session("room-child").await.unwrap();
        assert_eq!(detail, resume_detail);
        let model = client.get_room_model("room-child").await.unwrap();
        assert_eq!(model.as_deref(), Some("old-model"));
        let options = client
            .set_room_model("room-child", "new-model")
            .await
            .unwrap();
        assert_eq!(options.len(), 3);
        let model = options
            .iter()
            .find(|option| option.category() == Some("model"))
            .unwrap();
        assert_eq!(model.id(), "model-picker");
        assert_eq!(model.current_value_id(), Some("new-model"));
        let thinking = options
            .iter()
            .find(|option| option.id() == "thinking")
            .unwrap();
        assert!(matches!(
            thinking,
            SessionConfigOption::Boolean {
                current_value: false,
                ..
            }
        ));
        assert_eq!(thinking.current_value_id(), None);
        // The set response is the retained detail now.
        let model = client.get_room_model("room-child").await.unwrap();
        assert_eq!(model.as_deref(), Some("new-model"));
        client.close();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn set_room_model_surfaces_peer_refusals_verbatim_without_synthetic_state() {
        let resume_detail = room_resume_detail("old-model");
        let wire_resume = resume_detail.clone();
        let (url, server) = start_server(move |mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            let list = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(
                    list["id"].as_u64().unwrap(),
                    json!({"sessions":[{"sessionId":"room-child","cwd":"/room/work"}]}),
                ),
            )
            .await;
            let resume = read_frame(&mut socket).await;
            assert_eq!(resume["method"], "session/resume");
            send_frame(
                &mut socket,
                respond(resume["id"].as_u64().unwrap(), wire_resume),
            )
            .await;
            let set = read_frame(&mut socket).await;
            assert_eq!(set["method"], "session/set_config_option");
            send_frame(
                &mut socket,
                json!({
                    "jsonrpc": "2.0",
                    "id": set["id"],
                    "error": {"code": -32602, "message": "Room sessions take input through the room",
                              "data": {"lane": "managed"}},
                }),
            )
            .await;
            // The refusal settles the one request: no retry leaves the wire,
            // the retained detail serves the next read silently, and the very
            // next frame proves the lane is still usable — an ACP error is not
            // a disconnect, and no state was synthesized from the refusal.
            let after = read_frame(&mut socket).await;
            assert_eq!(after["method"], "session/list");
            send_frame(
                &mut socket,
                respond(after["id"].as_u64().unwrap(), json!({"sessions":[]})),
            )
            .await;
            expect_silence(&mut socket).await;
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        client.resume_room_session("room-child").await.unwrap();
        match client.set_room_model("room-child", "new-model").await {
            Err(AcpError::Request {
                method,
                code,
                message,
                data,
            }) => {
                assert_eq!(method, "session/set_config_option");
                assert_eq!(code, Some(-32602));
                assert_eq!(message, "Room sessions take input through the room");
                assert_eq!(data, Some(json!({"lane": "managed"})));
            }
            other => panic!("the peer refusal must surface verbatim, got {other:?}"),
        }
        // No synthetic post-refusal state: the retained detail still carries
        // the model the resume reported, read off the wire (the server's next
        // frame assert above proves the read made no wire call).
        let model = client.get_room_model("room-child").await.unwrap();
        assert_eq!(model.as_deref(), Some("old-model"));
        // The managed lane stayed open: the refusal did not recycle anything.
        client.list_sessions(None, None).await.unwrap();
        client.close();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn room_model_helpers_refuse_honestly_without_a_model_option() {
        let resume_detail = json!({"configOptions": [
            {"type":"select","id":"mode","name":"Mode","category":"mode",
             "currentValue":"ask","options":[]},
            {"type":"boolean","id":"thinking","name":"Thinking",
             "category":"thought_level","currentValue":true},
            // Malformed entries are skipped per the pinned schema
            // (x-deserialize-skip-invalid-items); they are never a model
            // option and never fail the resume.
            {"type":"select","id":"broken","name":"Broken"},
            "not-an-object",
        ]});
        let wire_resume = resume_detail.clone();
        let (url, server) = start_server(move |mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            let list = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(
                    list["id"].as_u64().unwrap(),
                    json!({"sessions":[{"sessionId":"room-child","cwd":"/room/work"}]}),
                ),
            )
            .await;
            let resume = read_frame(&mut socket).await;
            assert_eq!(resume["method"], "session/resume");
            send_frame(
                &mut socket,
                respond(resume["id"].as_u64().unwrap(), wire_resume),
            )
            .await;
            // Nothing may follow: with no model option advertised, both
            // helpers answer locally and honestly — no wire call at all.
            expect_silence(&mut socket).await;
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        // The helpers compose the resume themselves: the unread
        // session is resumed before the model question is answered.
        match client.set_room_model("room-child", "whatever").await {
            Err(AcpError::Unavailable { capability, detail }) => {
                assert_eq!(capability, "session/set_config_option");
                assert_eq!(detail, "no model configuration advertised");
            }
            other => panic!("a session without a model option must refuse, got {other:?}"),
        }
        assert_eq!(client.get_room_model("room-child").await.unwrap(), None);
        client.close();
        server.await.unwrap();
    }

    /// The platform session detail row for a room child: the agent leg's
    /// persisted native_config (camelCase envelope, snake_case rows).
    fn room_platform_detail(current_model: &str) -> String {
        json!({
            "id": "room-child",
            "participants": [
                {"kind": "user", "participant_id": "user-1", "internal_session_id": null,
                 "cursor_pos": 0, "native_config": null},
                {"kind": "agent", "participant_id": "agent-1", "internal_session_id": "native-room",
                 "cursor_pos": 0, "native_config": {"configOptions": [
                     {"type": "select", "id": "model-picker", "name": "Model", "category": "model",
                      "currentValue": current_model,
                      "options": [{"value": "old-model", "name": "Old"},
                                  {"value": "new-model", "name": "New"}]}
                 ], "modes": null}},
            ],
        })
        .to_string()
    }

    #[test]
    fn dispatch_frame_folds_config_option_update_into_the_retained_catalog() {
        let state = ConnState {
            attachments: tokio::sync::broadcast::channel(32).0,
            permissions: Mutex::new(None),
            chat_frames: AtomicBool::new(false),
            update_frames: AtomicBool::new(false),
            artifact_notices: None,
            pending: Mutex::new(HashMap::new()),
            dead: AtomicBool::new(false),
        };
        let (outbound, _) = mpsc::unbounded_channel();
        let (updates, _) = mpsc::unbounded_channel();
        let config_options = Arc::new(Mutex::new(ConfigCatalog::default()));
        dispatch_frame(
            &json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s",
                "update":{"sessionUpdate":"config_option_update","configOptions":[
                    {"type":"select","id":"model-picker","name":"Model","category":"model",
                     "currentValue":"new-model","options":[]}]}}}),
            &state,
            &outbound,
            &updates,
            &config_options,
        );
        let folded = config_options.lock().unwrap().get("s").cloned().unwrap();
        assert_eq!(folded.len(), 1);
        assert_eq!(folded[0].id(), "model-picker");
        assert_eq!(folded[0].current_value_id(), Some("new-model"));
        // A malformed container folds nothing and fabricates no catalog.
        dispatch_frame(
            &json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s",
                "update":{"sessionUpdate":"config_option_update","configOptions":"nope"}}}),
            &state,
            &outbound,
            &updates,
            &config_options,
        );
        assert_eq!(config_options.lock().unwrap().get("s").unwrap().len(), 1);
    }

    #[tokio::test]
    async fn config_notification_wins_over_delayed_resume_and_set_replies() {
        let (url, server) = start_server(move |mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            for method in ["session/resume", "session/set_config_option"] {
                let frame = read_frame(&mut socket).await;
                assert_eq!(frame["method"], method);
                send_frame(
                    &mut socket,
                    json!({
                        "jsonrpc": "2.0", "method": "session/update",
                        "params": {"sessionId": "room-child", "update": {
                            "sessionUpdate": "config_option_update",
                            "configOptions": room_resume_detail("new-model")["configOptions"]}}
                    }),
                )
                .await;
                send_frame(
                    &mut socket,
                    respond(
                        frame["id"].as_u64().unwrap(),
                        room_resume_detail("old-model"),
                    ),
                )
                .await;
            }
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        let raw = client.resume_session("/room", "room-child").await.unwrap();
        assert_eq!(raw, room_resume_detail("old-model"));
        assert_eq!(
            client
                .get_room_model("room-child")
                .await
                .unwrap()
                .as_deref(),
            Some("new-model")
        );
        let options = client
            .set_config_option("room-child", "model-picker", "old-model")
            .await
            .unwrap();
        assert_eq!(options[0].current_value_id(), Some("old-model"));
        assert_eq!(
            client
                .get_room_model("room-child")
                .await
                .unwrap()
                .as_deref(),
            Some("new-model")
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn config_option_update_after_resume_refreshes_the_room_model_read() {
        let catalog = room_resume_detail("old-model");
        let updated = room_resume_detail("new-model");
        let (url, server) = start_server(move |mut socket| {
            let catalog = catalog.clone();
            let updated = updated.clone();
            async move {
                let init = read_frame(&mut socket).await;
                send_frame(
                    &mut socket,
                    respond(init["id"].as_u64().unwrap(), initialize_result(false)),
                )
                .await;
                let list = read_frame(&mut socket).await;
                assert_eq!(list["method"], "session/list");
                send_frame(
                    &mut socket,
                    respond(
                        list["id"].as_u64().unwrap(),
                        json!({"sessions":[{"sessionId":"room-child","cwd":"/room/work"}]}),
                    ),
                )
                .await;
                let resume = read_frame(&mut socket).await;
                assert_eq!(resume["method"], "session/resume");
                send_frame(
                    &mut socket,
                    respond(resume["id"].as_u64().unwrap(), catalog),
                )
                .await;
                // One client-initiated frame after the resume: it proves the
                // resume's own catalog retain has completed, so the pushed
                // notification cannot race it.
                let follow = read_frame(&mut socket).await;
                assert_eq!(follow["method"], "session/list");
                send_frame(
                    &mut socket,
                    respond(follow["id"].as_u64().unwrap(), json!({"sessions":[]})),
                )
                .await;
                // The runtime pushes a config_option_update after the
                // resume: the retained catalog — set_room_model's resolution
                // input and the raw-lane room-model read — must fold it,
                // exactly like the ts/py clients.
                send_frame(
                    &mut socket,
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {"sessionId": "room-child",
                                   "update": {"sessionUpdate": "config_option_update",
                                              "configOptions": updated["configOptions"]}},
                    }),
                )
                .await;
                expect_silence(&mut socket).await;
            }
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        client.resume_room_session("room-child").await.unwrap();
        // The retain above has completed before this frame is issued.
        client.list_sessions(None, None).await.unwrap();
        // The notification's dispatch folds the catalog before the update
        // reaches the listener sink, so receiving it here orders the fold.
        let mut updates = client.take_updates().expect("update sink");
        let update = tokio::time::timeout(Duration::from_secs(5), updates.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(update["update"]["sessionUpdate"], "config_option_update");
        // The read reports the folded catalog without another wire call
        // (the server's silence assert above proves none was made).
        let model = client.get_room_model("room-child").await.unwrap();
        assert_eq!(model.as_deref(), Some("new-model"));
        client.close();
        server.await.unwrap();
    }

    #[test]
    fn get_room_model_reads_the_platform_record_across_connections() {
        let detail_old = room_platform_detail("old-model");
        let detail_new = room_platform_detail("new-model");
        let http = mockito::Server::new();
        let peer = crate::room_peer::Server::new("test-key");
        let setup = peer
            .mock(json!({"op":"getRoomSetup","sessionId":"room-child","query":{"agent_id":"agent-1"}}))
            .with_status(200)
            .with_body(
                r#"{"session_id":"room-child","agent_id":"agent-1","setup":{"cwd":"/room/work","mcpServers":[]}}"#,
            )
            .expect(2)
            .create();
        let request = json!({"op":"getSession","sessionId":"room-child"});
        let detail = peer.mock(request.clone()).with_body(detail_old).create();
        let mut platform = HyperCliClient::with_http_builders(
            crate::ClientConfig {
                api_base: Url::parse(&format!("{}/agents", http.url())).unwrap(),
                api_key: secrecy::SecretString::from("test-key"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&http.url()).unwrap(),
            reqwest::blocking::Client::builder().no_proxy(),
            reqwest::Client::builder().no_proxy(),
        )
        .unwrap();

        platform.room_commands = Arc::new(crate::room_commands::RoomCommands::new(
            Url::parse(&peer.url()).unwrap(),
            platform.api_key.clone(),
            platform.request_timeout,
        ));
        let wire_a = room_resume_detail("old-model");
        let wire_old = room_resume_detail("old-model");
        let wire_new = room_resume_detail("new-model");

        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let (url_a, server_a) = start_server(move |mut socket| {
                let wire_a = wire_a.clone();
                async move {
                    let init = read_frame(&mut socket).await;
                    send_frame(
                        &mut socket,
                        respond(init["id"].as_u64().unwrap(), initialize_result(false)),
                    )
                    .await;
                    // The stored-resume composition pages the standard
                    // catalog for the original cwd; the setup REST read
                    // supplies the server list.
                    let list = read_frame(&mut socket).await;
                    assert_eq!(list["method"], "session/list");
                    send_frame(
                        &mut socket,
                        respond(
                            list["id"].as_u64().unwrap(),
                            json!({"sessions":[{"sessionId":"room-child","cwd":"/room/work"}]}),
                        ),
                    )
                    .await;
                    let resume = read_frame(&mut socket).await;
                    assert_eq!(resume["method"], "session/resume");
                    assert_eq!(
                        resume["params"],
                        json!({"sessionId":"room-child","cwd":"/room/work","mcpServers":[]})
                    );
                    send_frame(&mut socket, respond(resume["id"].as_u64().unwrap(), wire_a)).await;
                    expect_silence(&mut socket).await;
                }
            })
            .await;
            let (url_b, server_b) = start_server(move |mut socket| {
                let wire_old = wire_old.clone();
                let wire_new = wire_new.clone();
                async move {
                    let init = read_frame(&mut socket).await;
                    send_frame(
                        &mut socket,
                        respond(init["id"].as_u64().unwrap(), initialize_result(false)),
                    )
                    .await;
                    let list = read_frame(&mut socket).await;
                    assert_eq!(list["method"], "session/list");
                    send_frame(
                        &mut socket,
                        respond(
                            list["id"].as_u64().unwrap(),
                            json!({"sessions":[{"sessionId":"room-child","cwd":"/room/work"}]}),
                        ),
                    )
                    .await;
                    let resume = read_frame(&mut socket).await;
                    assert_eq!(resume["method"], "session/resume");
                    send_frame(&mut socket, respond(resume["id"].as_u64().unwrap(), wire_old)).await;
                    let set = read_frame(&mut socket).await;
                    assert_eq!(set["method"], "session/set_config_option");
                    assert_eq!(
                        set["params"],
                        json!({"sessionId":"room-child","configId":"model-picker","value":"new-model"})
                    );
                    send_frame(&mut socket, respond(set["id"].as_u64().unwrap(), wire_new)).await;
                    expect_silence(&mut socket).await;
                }
            })
            .await;

            let a = platform.connect_acp(&url_a, "", "agent-1").await.unwrap();
            a.initialize().await.unwrap();
            let b = platform.connect_acp(&url_b, "", "agent-1").await.unwrap();
            b.initialize().await.unwrap();

            a.resume_room_session("room-child").await.unwrap();
            assert_eq!(
                a.get_room_model("room-child").await.unwrap().as_deref(),
                Some("old-model")
            );
            b.set_room_model("room-child", "new-model").await.unwrap();
            // The platform record advanced: the backend persists the
            // native set. A's own retained catalog is stale (old-model);
            // the platform record read must see the set B's connection
            // made.
            let changed = peer.mock(request).with_body(detail_new).create();
            assert_eq!(
                a.get_room_model("room-child").await.unwrap().as_deref(),
                Some("new-model")
            );
            changed.assert();
            a.close();
            b.close();
            server_a.await.unwrap();
            server_b.await.unwrap();
        });
        setup.assert();
        detail.assert();
    }

    #[tokio::test]
    async fn resume_without_config_options_does_not_re_dial_on_later_lookups() {
        let (url, server) = start_server(|mut socket| async move {
            let init = read_frame(&mut socket).await;
            send_frame(
                &mut socket,
                respond(init["id"].as_u64().unwrap(), initialize_result(false)),
            )
            .await;
            let list = read_frame(&mut socket).await;
            assert_eq!(list["method"], "session/list");
            send_frame(
                &mut socket,
                respond(
                    list["id"].as_u64().unwrap(),
                    json!({"sessions":[{"sessionId":"room-child","cwd":"/room/work"}]}),
                ),
            )
            .await;
            let resume = read_frame(&mut socket).await;
            assert_eq!(resume["method"], "session/resume");
            // configOptions is schema-optional on session/resume: this peer
            // omits it entirely.
            send_frame(
                &mut socket,
                respond(resume["id"].as_u64().unwrap(), json!({})),
            )
            .await;
            // Nothing may follow: the session has been read once, so later
            // model lookups must not re-dial the resume.
            expect_silence(&mut socket).await;
        })
        .await;
        let client = AcpClient::connect(&url, "").await.unwrap();
        client.initialize().await.unwrap();
        client.resume_room_session("room-child").await.unwrap();
        // The honest answer for a session with no catalog evidence is None,
        // on every lookup, without another wire call.
        assert_eq!(client.get_room_model("room-child").await.unwrap(), None);
        assert_eq!(client.get_room_model("room-child").await.unwrap(), None);
        client.close();
        server.await.unwrap();
    }
}
