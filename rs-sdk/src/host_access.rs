//! Owner control messages and runtime-local MCP payloads. Identity comes from
//! the caller's authenticated connection, never from a selector in a payload.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use std::num::{NonZeroU16, NonZeroU32};
use std::{future::Future, net::SocketAddr};
use uuid::Uuid;

mod relay;
pub use relay::{
    prepare_operation, run_computer_worker, run_share_worker, ComputerObserve, Forward,
    HostPresence, HostPublisher, HostRuntime, OwnerControl, PendingApproval, Publication,
};

/// Owner operations cannot fall back to a hosted runtime or legacy agent key.
pub fn discover_owner_key() -> Option<secrecy::SecretString> {
    crate::config::discover_config_value("HYPER_API_KEY").map(Into::into)
}

/// Resource authorized by the owner. No consumer port or stdin bytes belong here.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Resource {
    Connect {
        port: NonZeroU16,
    },
    Exec {
        argv: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(rename = "timeout", default = "default_timeout")]
        timeout_seconds: NonZeroU16,
        #[serde(default)]
        piped_stdin: bool,
    },
    Computer {
        /// Closed observe-only verb set; the worker clamps to exactly these.
        verbs: Vec<ComputerVerb>,
        scope: ComputerScope,
        /// Observation window; a longer window requires a fresh grant.
        duration_seconds: NonZeroU16,
        /// Action budget counted worker-side; the driver has none.
        max_actions: NonZeroU32,
        #[serde(default)]
        screenshots: bool,
    },
}

/// One observe-only computer verb. The closed set this slice grants; any other
/// name fails deserialization before it can reach a host.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputerVerb {
    GetWindowState,
    ListWindows,
    ListApps,
    VerifyState,
}

/// The granted observation scope. `desktop` admits display-class observation
/// in the generated driver manifest; `window` and `app` name the target class
/// without concrete identities, so exact-target observation is refused by the
/// driver's bounded manifest and surfaced verbatim.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputerScope {
    Window,
    App,
    Desktop,
}

impl ComputerVerb {
    pub const ALL: [ComputerVerb; 4] = [
        ComputerVerb::GetWindowState,
        ComputerVerb::ListWindows,
        ComputerVerb::ListApps,
        ComputerVerb::VerifyState,
    ];

    pub fn as_str(&self) -> &'static str {
        match self {
            ComputerVerb::GetWindowState => "get_window_state",
            ComputerVerb::ListWindows => "list_windows",
            ComputerVerb::ListApps => "list_apps",
            ComputerVerb::VerifyState => "verify_state",
        }
    }
}

impl std::str::FromStr for ComputerVerb {
    type Err = ();
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        ComputerVerb::ALL
            .into_iter()
            .find(|verb| verb.as_str() == value)
            .ok_or(())
    }
}

impl ComputerScope {
    pub const ALL: [ComputerScope; 3] = [
        ComputerScope::Window,
        ComputerScope::App,
        ComputerScope::Desktop,
    ];

    pub fn as_str(&self) -> &'static str {
        match self {
            ComputerScope::Window => "window",
            ComputerScope::App => "app",
            ComputerScope::Desktop => "desktop",
        }
    }
}

impl std::str::FromStr for ComputerScope {
    type Err = ();
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        ComputerScope::ALL
            .into_iter()
            .find(|scope| scope.as_str() == value)
            .ok_or(())
    }
}

fn default_timeout() -> NonZeroU16 {
    NonZeroU16::new(30).unwrap()
}

/// Validate a computer grant's range limits. Serde enforces the closed verb
/// and scope sets; the ≤300 s window and the uniqueness of verbs are checked
/// here so every producer (owner review, publication, claim) sees one rule.
pub fn validate_computer(
    verbs: &[ComputerVerb],
    duration_seconds: NonZeroU16,
) -> Result<(), &'static str> {
    if verbs.is_empty() {
        return Err("invalid computer verbs");
    }
    for (index, verb) in verbs.iter().enumerate() {
        if verbs[..index].contains(verb) {
            return Err("invalid computer verbs");
        }
    }
    if duration_seconds.get() > 300 {
        return Err("computer duration exceeds 300 seconds");
    }
    Ok(())
}

/// An agent-originated request for one owner decision. This grants no access by
/// itself; an approved exposure must still be consumed by `connect` or `exec`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HostAccessRequest {
    pub host: String,
    #[serde(rename = "targetSessionId")]
    pub session_id: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub operation: Resource,
}

/// The terminal owner choice returned to the requesting runtime.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "choice", rename_all = "snake_case", deny_unknown_fields)]
pub enum HostChoice {
    Approved { request_id: String, exposure: Uuid },
    Declined { request_id: String },
    Expired { request_id: String },
    Unavailable { request_id: String },
}

/// A request delivered to an interactive publisher. Relays supply authenticated
/// IDs; consumers cannot select an owner or agent through this payload.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HostRequestNotice {
    pub handle: Uuid,
    pub request_id: Uuid,
    pub agent: Uuid,
    pub session_id: Uuid,
    pub operation: Resource,
}

/// Owner-side confirmation, distinct from the runtime's correlated `HostChoice`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostOwnerChoice {
    Approved,
    Declined,
    Unavailable,
}

/// Relay-reported operation state. Unknown future states remain observable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostOperationState {
    Pending,
    Approved,
    Claimed,
    Stopping,
    Closed,
    Unknown,
    Expired,
    Unavailable,
    Declined,
    Exited,
    LaunchFailed,
    Timeout,
    Stopped,
    Other(String),
}

impl From<String> for HostOperationState {
    fn from(state: String) -> Self {
        match state.as_str() {
            "pending" => Self::Pending,
            "approved" => Self::Approved,
            "claimed" => Self::Claimed,
            "stopping" => Self::Stopping,
            "closed" => Self::Closed,
            "unknown" => Self::Unknown,
            "expired" => Self::Expired,
            "unavailable" => Self::Unavailable,
            "declined" => Self::Declined,
            "exited" => Self::Exited,
            "launch_failed" => Self::LaunchFailed,
            "timeout" => Self::Timeout,
            "stopped" => Self::Stopped,
            _ => Self::Other(state),
        }
    }
}

/// Owner control events. Sending a decision is not a receipt: `OwnerChoice`
/// arrives separately from the relay.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostPublisherEvent {
    Request(HostRequestNotice),
    OwnerChoice {
        handle: Uuid,
        choice: HostOwnerChoice,
    },
    Claimed {
        handle: Uuid,
        exposure: Uuid,
        expires_at_ms: u64,
    },
    Ready {
        handle: Uuid,
        port: NonZeroU16,
    },
    Closed {
        handle: Uuid,
        state: HostOperationState,
    },
    Expired {
        handle: Uuid,
    },
}

/// Consumer arguments. The port on the host is independent of the runtime bind.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectRequest {
    pub host: String,
    pub port: NonZeroU16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_port: Option<NonZeroU16>,
}

/// Run the one-shot publication identified by `exposure`, with optional input bytes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecRequest {
    pub exposure: Uuid,
    #[serde(
        rename = "stdin_base64",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub stdin: Option<Binary>,
}

/// Claim an approved computer exposure and speak its observe carriage.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ComputerRequest {
    pub exposure: Uuid,
}

/// Control frames for the host relay protocol.
pub mod wire {
    use super::*;

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
    pub enum OwnerCommand {
        Publish {
            publisher: Uuid,
            agent: Uuid,
            operation: Resource,
        },
        Withdraw {
            exposure: Uuid,
        },
    }

    /// Registration is not a bound endpoint or a completed invocation.
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
    pub enum PublicationReply {
        Published { publisher: Uuid, exposure: Uuid },
        Unavailable {},
    }

    /// A claim carries the original publication deadline, not a fresh duration.
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
    pub enum ClaimNotice {
        Claimed {
            exposure: Uuid,
            handle: Uuid,
            expires_at_ms: u64,
        },
    }

    /// Authenticated consume lookup, before bind or I/O. Consumer-local parameters
    /// (local port and stdin bytes) aren't part of the lookup or host authority.
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(untagged, deny_unknown_fields)]
    pub enum Lookup {
        Named {
            request_id: Uuid,
            name: String,
            operation: Resource,
        },
        ExactExec {
            request_id: Uuid,
            exposure: Uuid,
            kind: ExecKind,
        },
        ExactComputer {
            request_id: Uuid,
            exposure: Uuid,
            kind: ComputerKind,
        },
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum ExecKind {
        Exec,
        ExecWithStdin,
    }

    /// Claim kind tag for the computer lookup: the relay compares it with the
    /// published operation kind before creating any grant.
    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum ComputerKind {
        Computer,
    }

    impl ConnectRequest {
        pub fn lookup(&self, request_id: Uuid) -> Lookup {
            Lookup::Named {
                request_id,
                name: self.host.clone(),
                operation: Resource::Connect { port: self.port },
            }
        }
    }

    impl ExecRequest {
        pub fn lookup(&self, request_id: Uuid) -> Lookup {
            Lookup::ExactExec {
                request_id,
                exposure: self.exposure,
                kind: if self.stdin.is_some() {
                    ExecKind::ExecWithStdin
                } else {
                    ExecKind::Exec
                },
            }
        }
    }

    impl ComputerRequest {
        pub fn lookup(&self, request_id: Uuid) -> Lookup {
            Lookup::ExactComputer {
                request_id,
                exposure: self.exposure,
                kind: ComputerKind::Computer,
            }
        }
    }

    /// A terminal miss has no owner choice or pending state.
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
    pub enum LookupReply {
        Approved { operation: Resource },
        Unavailable {},
    }
}

/// The `params` object of an ordinary MCP `tools/call`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "name",
    content = "arguments",
    rename_all = "snake_case",
    deny_unknown_fields
)]
enum HostCall {
    HostConnect(ConnectRequest),
    HostExec(ExecRequest),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
pub enum ConnectResult {
    Ready { id: Uuid, address: SocketAddr },
    Unavailable {},
    BindFailed {},
    TransportFailed {},
}

/// JSON base64 representation; decoded bytes need not be UTF-8.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Binary(pub Vec<u8>);

impl TryFrom<String> for Binary {
    type Error = base64::DecodeError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        STANDARD.decode(value).map(Self)
    }
}

impl From<Binary> for String {
    fn from(value: Binary) -> Self {
        STANDARD.encode(value.0)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum ExecResult {
    Exited {
        #[serde(rename = "stdoutBase64")]
        stdout: Binary,
        #[serde(rename = "stderrBase64")]
        stderr: Binary,
        /// A nonzero remote exit is a delivered result, not a transport failure.
        exit: i32,
    },
    Failed(ExecFailure),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
pub enum ExecFailure {
    Unavailable {},
    LaunchFailed {},
    TimedOut {},
    Stopped {},
    TransportFailed {},
    Unknown {},
}

/// Submit exactly one `tools/call` through the caller's existing MCP transport.
/// The transport unwraps the MCP envelope and returns its JSON payload, or an
/// error for failed delivery. No CLI, host discovery, fallback or retry.
pub trait HostTransport {
    fn call(&self, params: Value) -> impl Future<Output = Result<Value, HostError>>;
}

#[derive(Debug, thiserror::Error)]
pub enum HostError {
    #[error("host exposure unavailable")]
    Unavailable,
    #[error("invalid host payload: {0}")]
    Payload(#[from] serde_json::Error),
    #[error("host call transport failed: {0}")]
    Transport(String),
    #[error("host returned an unexpected bound endpoint: {0}")]
    Endpoint(SocketAddr),
}

/// Typed caller; publication and interactive choice cannot be returned as readiness.
pub struct HostClient<T>(pub T);

impl<T: HostTransport> HostClient<T> {
    async fn call<R: DeserializeOwned>(&self, call: HostCall) -> Result<R, HostError> {
        let payload = self.0.call(serde_json::to_value(call)?).await?;
        Ok(serde_json::from_value(payload)?)
    }

    pub async fn connect(&self, request: ConnectRequest) -> Result<ConnectResult, HostError> {
        let port = request.local_port;
        let reply = self.call(HostCall::HostConnect(request)).await?;
        if matches!(reply, ConnectResult::Unavailable {}) {
            return Err(HostError::Unavailable);
        }
        if let ConnectResult::Ready { address, .. } = reply {
            if !address.ip().is_loopback()
                || address.port() == 0
                || port.is_some_and(|p| p.get() != address.port())
            {
                return Err(HostError::Endpoint(address));
            }
        }
        Ok(reply)
    }

    pub async fn exec(&self, request: ExecRequest) -> Result<ExecResult, HostError> {
        self.call(HostCall::HostExec(request)).await
    }
}
