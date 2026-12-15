//! Typed channel and connector contracts (ts channels.ts, connectors.ts):
//! the portable health/status vocabulary shared by channel providers
//! (Slack, Telegram, ...) and the runtime-connector setup flows. Pure type
//! and normalization surface: no transport, no provider registry, no
//! channel lifecycle.

use serde_json::Value;

/// Portable channel health vocabulary.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentChannelHealthState {
    Healthy,
    Degraded,
    Unhealthy,
    Unknown,
}

impl AgentChannelHealthState {
    /// Parse the wire's lowercase health tag; unknown spellings stay
    /// [`AgentChannelHealthState::Unknown`], never an error.
    pub fn parse(wire: &str) -> Self {
        match wire {
            "healthy" => Self::Healthy,
            "degraded" => Self::Degraded,
            "unhealthy" => Self::Unhealthy,
            _ => Self::Unknown,
        }
    }

    /// The wire tag.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Healthy => "healthy",
            Self::Degraded => "degraded",
            Self::Unhealthy => "unhealthy",
            Self::Unknown => "unknown",
        }
    }
}

/// One channel's portable summary row.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentChannelSummary {
    pub channel_id: String,
    pub account_id: Option<String>,
    pub account_display_name: Option<String>,
    pub enabled: Option<bool>,
    /// Configured presence is required, never defaulted.
    pub configured: bool,
    pub running: Option<bool>,
    pub authenticated: Option<bool>,
    pub health_state: AgentChannelHealthState,
    pub last_error: Option<String>,
    /// Probe stamps stay wire-typed (string instant or numeric epoch).
    pub last_probe_at: Option<Value>,
}

/// One account slot's status inside a channel (raw runtime status travels
/// alongside the portable projection).
#[derive(Clone, Debug, PartialEq)]
pub struct AgentChannelAccountStatus {
    pub account_id: Option<String>,
    pub account_display_name: Option<String>,
    pub enabled: Option<bool>,
    pub configured: bool,
    pub running: Option<bool>,
    pub authenticated: Option<bool>,
    pub health_state: AgentChannelHealthState,
    /// Runtime-specific reason beside the portable health category.
    pub health_reason: Option<String>,
    pub last_error: Option<String>,
    pub last_probe_at: Option<Value>,
    /// Runtime payload retained verbatim, never interpreted here.
    pub raw_runtime_status: Value,
}

/// One channel and its account slots (raw channel status and metadata
/// retained verbatim).
#[derive(Clone, Debug, PartialEq)]
pub struct AgentChannel {
    pub channel_id: String,
    pub label: Option<String>,
    pub detail_label: Option<String>,
    pub system_image: Option<String>,
    pub default_account_id: Option<String>,
    pub metadata: Value,
    pub raw_channel_status: Value,
    pub accounts: Vec<AgentChannelAccountStatus>,
}

/// A full channels snapshot plus its observation stamp.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentChannelsSnapshot {
    pub observed_at: Value,
    pub channels: Vec<AgentChannel>,
    /// Partial observation: the provider could not enumerate everything.
    pub partial: bool,
    pub warnings: Vec<String>,
    pub diagnostics: Value,
    pub source: Value,
}

/// Channel-provider capability set.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AgentChannelsProviderCapabilities {
    pub configure: bool,
    pub logout: bool,
    pub remove_config: bool,
    pub probe: bool,
    pub multiple_accounts: bool,
}

/// List-mode options shared by channel listing and reads.
#[derive(Clone, Debug, Default)]
pub struct AgentChannelListOptions {
    /// Refresh health with a live probe.
    pub probe: bool,
    /// Probe deadline in milliseconds.
    pub timeout_ms: Option<u64>,
}

/// Read options narrow the observable channels.
#[derive(Clone, Debug, Default)]
pub struct AgentChannelReadOptions {
    pub probe: bool,
    pub timeout_ms: Option<u64>,
    pub channel_id: Option<String>,
}

/// ConfigRead requests address one channel account slot.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentChannelConfigurationReadRequest {
    pub channel_id: String,
    pub account_id: Option<String>,
}

/// ConfigRead reply: the decoded configuration value when stored.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentChannelConfigurationReadResult {
    pub channel_id: String,
    pub account_id: Option<String>,
    pub config: Option<Value>,
}

/// Channel update requests patch one account slot.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentChannelUpdateRequest {
    pub channel_id: String,
    pub account_id: Option<String>,
    pub patch: serde_json::Map<String, Value>,
}

/// Slack-install-status vocabulary shared by channel providers; the
/// rs-family transport for the check is
/// [`crate::HyperCliClient::get_slack_install_status`].
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SlackInstallStatusLike {
    pub connected: bool,
    pub team_id: Option<String>,
    pub team_name: Option<String>,
    pub bot_user_id: Option<String>,
    pub installer_user_id: Option<String>,
    pub updated_at: Option<String>,
}

/// Normalize a Slack relay base URL (ts channels.ts
/// `normalizeSlackRelayBaseUrl`): http or https only, public alias hosts
/// fold to the relay hosts, and query/fragment/path are dropped. Empty or
/// invalid input errors; it never silently defaults.
pub fn normalize_slack_relay_base_url(relay_base_url: &str) -> Result<String, String> {
    let normalized = relay_base_url.trim();
    if normalized.is_empty() {
        return Err("Slack relay base URL is required".to_owned());
    }
    let parsed = match url::Url::parse(normalized) {
        Ok(parsed) => parsed,
        Err(_) => return Err("Slack relay base URL is invalid".to_owned()),
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Slack relay base URL must use http or https".to_owned());
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let mut output = parsed.clone();
    let folded = match host.as_str() {
        "api.agents.hypercli.com" => Some("api.hypercli.com"),
        "api.agents.dev.hypercli.com" => Some("api.dev.hypercli.com"),
        _ => None,
    };
    if let Some(folded) = folded {
        let _ = output.set_host(Some(folded));
    }
    output.set_path("");
    output.set_query(None);
    output.set_fragment(None);
    Ok(output.as_str().trim_end_matches('/').to_owned())
}

/// Connector setup modes: runtime-managed OAuth or caller-direct config.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentConnectorSetupMode {
    ManagedAuth,
    Config,
}

impl AgentConnectorSetupMode {
    pub fn parse(wire: &str) -> Option<Self> {
        match wire {
            "managed-auth" => Some(Self::ManagedAuth),
            "config" => Some(Self::Config),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ManagedAuth => "managed-auth",
            Self::Config => "config",
        }
    }
}

/// Authorization approve protocols; short-code is the only defined wire tag.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentConnectorAuthorizationProtocol {
    ShortCode,
}

impl AgentConnectorAuthorizationProtocol {
    pub fn parse(wire: &str) -> Option<Self> {
        match wire {
            "short-code" => Some(Self::ShortCode),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        "short-code"
    }
}

/// Setup lifecycle state; unknown states stay unknown, never errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentConnectorSetupState {
    Pending,
    Complete,
    Failed,
    Unknown,
}

impl AgentConnectorSetupState {
    pub fn parse(wire: &str) -> Self {
        match wire {
            "pending" => Self::Pending,
            "complete" => Self::Complete,
            "failed" => Self::Failed,
            _ => Self::Unknown,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Complete => "complete",
            Self::Failed => "failed",
            Self::Unknown => "unknown",
        }
    }
}

/// Runtime provenance stamped onto connector results.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AgentRuntimeDescriptor {
    pub provider: String,
    pub version: Option<String>,
    pub protocol: Option<String>,
    pub image: Option<String>,
    pub schema_version: Option<String>,
    pub capabilities: Vec<String>,
}

/// One connector's portable descriptor.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentConnectorDescriptor {
    pub connector_id: String,
    pub configured: bool,
    pub authenticated: bool,
    pub usable: bool,
    pub setup_modes: Vec<AgentConnectorSetupMode>,
}

/// Connector list options.
#[derive(Clone, Debug, Default)]
pub struct AgentConnectorListOptions {
    pub connector_id: Option<String>,
    pub probe: bool,
    pub timeout_ms: Option<u64>,
}

/// A connector setup request.
#[derive(Clone, Debug, Default)]
pub struct AgentConnectorSetupRequest {
    pub connector_id: String,
    pub mode: Option<AgentConnectorSetupMode>,
    pub account_id: Option<String>,
    pub scopes: Vec<String>,
    pub force: bool,
}

/// The result of starting a runtime-managed setup flow.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentConnectorRuntimeSetupResult {
    pub connector_id: String,
    pub mode: AgentConnectorSetupMode,
    pub setup_id: Option<String>,
    pub instructions: Option<String>,
    pub device_url: Option<String>,
    pub device_code: Option<String>,
    pub expires_at: Option<Value>,
    pub poll_interval_ms: Option<u64>,
    pub scopes: Vec<String>,
    pub provenance: AgentRuntimeDescriptor,
}

/// The status of one setup attempt.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentConnectorSetupStatus {
    pub connector_id: String,
    pub setup_id: String,
    pub state: AgentConnectorSetupState,
    pub connection_id: Option<String>,
    pub account_id: Option<String>,
    pub account_display_name: Option<String>,
    pub scopes: Vec<String>,
    pub error: Option<String>,
    pub provenance: AgentRuntimeDescriptor,
}

/// A setup-status poll request.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentConnectorSetupStatusRequest {
    pub connector_id: String,
    pub setup_id: String,
    pub account_id: Option<String>,
}

/// A short-code authorization approve request.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentConnectorAuthorizationRequest {
    pub connector_id: String,
    pub protocol: AgentConnectorAuthorizationProtocol,
    pub code: String,
    pub account_id: Option<String>,
    pub notify: bool,
}

/// The approve result: only `complete` is a successful wire reply.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentConnectorAuthorizationResult {
    pub connector_id: String,
    pub protocol: AgentConnectorAuthorizationProtocol,
    pub state: &'static str,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slack_relay_normalization_folds_aliases_and_drops_extras() {
        assert_eq!(
            normalize_slack_relay_base_url("https://api.agents.hypercli.com").unwrap(),
            "https://api.hypercli.com"
        );
        assert_eq!(
            normalize_slack_relay_base_url("https://api.agents.dev.hypercli.com").unwrap(),
            "https://api.dev.hypercli.com"
        );
        assert_eq!(
            normalize_slack_relay_base_url(" https://relay.example:8443/base?token=1#x ").unwrap(),
            "https://relay.example:8443"
        );
        // The ts export requires an explicit scheme; empty input and
        // non-http schemes both error, never silently default.
        assert!(normalize_slack_relay_base_url("").is_err());
        assert!(normalize_slack_relay_base_url("ftp://x").is_err());
        assert!(normalize_slack_relay_base_url("irc.example").is_err());
        // The HyperCliClient family adds https for a missing scheme.
        assert_eq!(
            crate::HyperCliClient::normalize_slack_relay_base_url("api.agents.hypercli.com"),
            "https://api.hypercli.com"
        );
    }

    #[test]
    fn health_setup_and_protocol_vocabularies_parse_wire_tags() {
        for (wire, expected) in [
            ("healthy", AgentChannelHealthState::Healthy),
            ("degraded", AgentChannelHealthState::Degraded),
            ("unhealthy", AgentChannelHealthState::Unhealthy),
            ("whatever", AgentChannelHealthState::Unknown),
        ] {
            assert_eq!(AgentChannelHealthState::parse(wire), expected);
        }
        assert_eq!(AgentChannelHealthState::Healthy.as_str(), "healthy");

        assert_eq!(
            AgentConnectorSetupMode::parse("managed-auth"),
            Some(AgentConnectorSetupMode::ManagedAuth)
        );
        assert_eq!(
            AgentConnectorSetupMode::parse("config"),
            Some(AgentConnectorSetupMode::Config)
        );
        assert_eq!(AgentConnectorSetupMode::parse("oauth"), None);

        assert_eq!(
            AgentConnectorAuthorizationProtocol::parse("short-code"),
            Some(AgentConnectorAuthorizationProtocol::ShortCode)
        );
        assert_eq!(AgentConnectorAuthorizationProtocol::parse("pkce"), None);

        for (wire, expected) in [
            ("pending", AgentConnectorSetupState::Pending),
            ("complete", AgentConnectorSetupState::Complete),
            ("failed", AgentConnectorSetupState::Failed),
            ("ghost", AgentConnectorSetupState::Unknown),
        ] {
            assert_eq!(AgentConnectorSetupState::parse(wire), expected, "{wire}");
        }
        assert_eq!(AgentConnectorSetupState::Failed.as_str(), "failed");
    }
}
