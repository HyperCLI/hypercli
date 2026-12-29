use crate::HyperCliError;
use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use thiserror::Error;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ManagedRuntime {
    Generic,
    Openclaw,
    HermesAgent,
    // ACP-driven successors of the legacy openclaw/hermes-agent wire names;
    // the Backend folds the legacy spellings into these at create/patch.
    #[serde(rename = "openclaw_acp")]
    OpenclawAcp,
    #[serde(rename = "hermes_acp")]
    HermesAcp,
    BuzzAgent,
    Opencode,
    Codex,
    ClaudeCode,
    Goose,
    KimiCode,
    Pi,
}

impl ManagedRuntime {
    /// Production alias for callers explicitly selecting a coding runtime image.
    pub const fn default_buzz_image(self) -> Option<&'static str> {
        match self {
            Self::BuzzAgent => Some("ghcr.io/hypercli/hypercli-buzz-agent:prod"),
            Self::Opencode => Some("ghcr.io/hypercli/hypercli-opencode:prod"),
            Self::Codex => Some("ghcr.io/hypercli/hypercli-codex:prod"),
            Self::ClaudeCode => Some("ghcr.io/hypercli/hypercli-claude:prod"),
            Self::Goose => Some("ghcr.io/hypercli/hypercli-goose:prod"),
            Self::KimiCode => Some("ghcr.io/hypercli/hypercli-kimi-code:prod"),
            Self::Pi => Some("ghcr.io/hypercli/hypercli-pi:prod"),
            Self::Generic
            | Self::Openclaw
            | Self::HermesAgent
            | Self::OpenclawAcp
            | Self::HermesAcp => None,
        }
    }

    /// Runtime-owned persisted state selected by default for coding agents.
    ///
    /// `None` means the helper omits a selector and lets the launch contract
    /// use full-root sync.
    pub const fn default_sync_include(self) -> Option<&'static [&'static str]> {
        match self {
            Self::BuzzAgent => None,
            Self::Opencode => Some(&[
                ".config/opencode",
                ".local/share/opencode",
                ".local/state/opencode",
                ".cache/opencode",
            ]),
            Self::Codex => Some(&[".codex"]),
            Self::ClaudeCode => Some(&[".claude", ".claude.json"]),
            Self::Goose => Some(&[".goose"]),
            Self::KimiCode => Some(&[".kimi-code"]),
            Self::Pi => Some(&[".pi"]),
            Self::Generic
            | Self::Openclaw
            | Self::HermesAgent
            | Self::OpenclawAcp
            | Self::HermesAcp => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentSize {
    Small,
    Medium,
    Large,
}

/// Deployment size reported by inventory APIs, including the reserved Atlas slot.
/// Ordinary create/update and capacity-selection APIs use `AgentSize` instead.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DeploymentSize {
    Small,
    Medium,
    Large,
    Atlas,
}

// Product account endpoints emit epoch seconds. Keep legacy timestamp strings
// (including ISO dates) intact and avoid converting integer epochs via f64.
pub(crate) fn account_timestamp<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    match Value::deserialize(d)? {
        Value::String(s) => Ok(s),
        Value::Number(n) => Ok(n.to_string()),
        _ => Err(serde::de::Error::custom(
            "expected a timestamp string or epoch",
        )),
    }
}

/// A value that is explicitly present on the wire and may be JSON `null`.
///
/// Request fields wrap this in `Option`: outer `None` means omit/inherit,
/// `Some(Nullable::Null)` means clear, and `Some(Nullable::Value(value))`
/// applies the supplied value. This keeps restart policy updates tri-state.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Nullable<T> {
    Null,
    Value(T),
}

impl<T> From<T> for Nullable<T> {
    fn from(value: T) -> Self {
        Self::Value(value)
    }
}

impl<T> Serialize for Nullable<T>
where
    T: Serialize,
{
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::Null => serializer.serialize_none(),
            Self::Value(value) => value.serialize(serializer),
        }
    }
}

impl<'de, T> Deserialize<'de> for Nullable<T>
where
    T: Deserialize<'de>,
{
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        Ok(match Option::<T>::deserialize(deserializer)? {
            Some(value) => Self::Value(value),
            None => Self::Null,
        })
    }
}

impl AgentSize {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Small => "small",
            Self::Medium => "medium",
            Self::Large => "large",
        }
    }
}

/// Convert a human-facing agent name into the stable DNS-safe deployment name
/// accepted by the managed-agent API. The identity suffix avoids collisions
/// without changing the display name published to chat surfaces.
pub fn canonical_deployment_name(display_name: &str, identity: &str) -> String {
    const SUFFIX_LEN: usize = 8;
    const MAX_NAME_LEN: usize = 32;

    let mut base = String::with_capacity(display_name.len());
    let mut previous_hyphen = false;
    for character in display_name.chars().flat_map(char::to_lowercase) {
        if character.is_ascii_lowercase() || character.is_ascii_digit() {
            base.push(character);
            previous_hyphen = false;
        } else if !base.is_empty() && !previous_hyphen {
            base.push('-');
            previous_hyphen = true;
        }
    }
    while base.ends_with('-') {
        base.pop();
    }
    if !base
        .chars()
        .next()
        .is_some_and(|character| character.is_ascii_lowercase())
    {
        base.insert_str(0, "buzz-");
    }
    let suffix = &identity[..identity.len().min(SUFFIX_LEN)];
    let max_base_len = MAX_NAME_LEN - suffix.len() - 1;
    base.truncate(max_base_len);
    while base.ends_with('-') {
        base.pop();
    }
    if base.len() < 2 {
        base = "buzz".to_owned();
    }
    format!("{base}-{suffix}")
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HyperAgentCanonicalPlanId {
    Solo,
    Team,
    Pro,
}

impl HyperAgentCanonicalPlanId {
    /// Parse current public IDs without rejecting free, future, or historical wire IDs.
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "solo" => Some(Self::Solo),
            "team" => Some(Self::Team),
            "pro" => Some(Self::Pro),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct AgentSlotInventory {
    #[serde(default)]
    pub granted: u32,
    #[serde(default, alias = "occupied")]
    pub used: u32,
    #[serde(default)]
    pub available: u32,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct AgentSlot {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub entitlement_id: Option<String>,
    #[serde(default)]
    pub plan_id: String,
    pub size: AgentSize,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub occupied: bool,
    #[serde(default)]
    pub expires_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct HyperAgentPlan {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub price: Value,
    #[serde(default)]
    pub amount_cents: u64,
    #[serde(default)]
    pub contract_version: Option<String>,
    #[serde(default)]
    pub agents: u32,
    #[serde(default)]
    pub max_agent_size: Option<AgentSize>,
    #[serde(default)]
    pub agent_resources: Option<HyperAgentPlanResources>,
    #[serde(default)]
    pub tpm_limit: u64,
    #[serde(default)]
    pub rpm_limit: u64,
    #[serde(default)]
    pub features: Vec<String>,
    #[serde(default)]
    pub models: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentPlanResources {
    #[serde(default)]
    pub max_agents: u32,
    #[serde(default)]
    pub total_cpu: f64,
    #[serde(default)]
    pub total_memory: f64,
}

impl HyperAgentPlan {
    pub fn canonical_id(&self) -> Option<HyperAgentCanonicalPlanId> {
        HyperAgentCanonicalPlanId::parse(&self.id)
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct HyperAgentCurrentPlan {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub price: Value,
    #[serde(default)]
    pub agents: u32,
    #[serde(default)]
    pub tpm_limit: u64,
    #[serde(default)]
    pub rpm_limit: u64,
    #[serde(default)]
    pub pooled_tpd: u64,
    #[serde(default)]
    pub slot_inventory: BTreeMap<String, AgentSlotInventory>,
    #[serde(default)]
    pub agent_slots: Vec<AgentSlot>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentEntitlement {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub subscription_id: Option<String>,
    #[serde(default)]
    pub plan_id: String,
    #[serde(default)]
    pub plan_name: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub starts_at: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub tpm_limit: u64,
    #[serde(default)]
    pub rpm_limit: u64,
    #[serde(default)]
    pub tpd_limit: u64,
    #[serde(default)]
    pub agent_tier: Option<String>,
    #[serde(default)]
    pub features: BTreeMap<String, bool>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub meta: Option<Value>,
    #[serde(default)]
    pub slot_grants: BTreeMap<String, u32>,
    #[serde(default)]
    pub active_agent_count: u32,
    #[serde(default)]
    pub active_agent_ids: Vec<String>,
    #[serde(default)]
    pub agent_slots: Vec<AgentSlot>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentEntitlementsSummary {
    #[serde(default)]
    pub effective_plan_id: String,
    #[serde(default)]
    pub pooled_tpm_limit: u64,
    #[serde(default)]
    pub pooled_rpm_limit: u64,
    #[serde(default)]
    pub pooled_tpd: u64,
    #[serde(default)]
    pub slot_inventory: BTreeMap<String, AgentSlotInventory>,
    #[serde(default)]
    pub agent_slots: Vec<AgentSlot>,
    #[serde(default)]
    pub active_subscription_count: u32,
    #[serde(default)]
    pub active_entitlement_count: u32,
    #[serde(default)]
    pub entitlement_items: Vec<HyperAgentEntitlement>,
    #[serde(default)]
    pub billing_reset_at: Option<String>,
}

impl HyperAgentEntitlementsSummary {
    /// Whether any subscription or direct entitlement is currently active.
    pub fn has_active_plan(&self) -> bool {
        self.active_subscription_count > 0 || self.active_entitlement_count > 0
    }
}

/// Trial timing for a recurring HyperClaw subscription. Fields are tolerant
/// of numeric strings and ISO/RFC 3339 datetimes on the wire.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct HyperAgentSubscriptionTrial {
    #[serde(default)]
    pub active: bool,
    #[serde(default, deserialize_with = "de_opt_i64")]
    pub days: Option<i64>,
    #[serde(default)]
    pub starts_at: Option<String>,
    #[serde(default)]
    pub ends_at: Option<String>,
    #[serde(default, deserialize_with = "de_opt_i64")]
    pub seconds_remaining: Option<i64>,
}

/// A recurring HyperClaw billing subscription.
#[derive(Clone, Debug, Deserialize)]
pub struct HyperAgentSubscription {
    pub id: String,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub plan_id: String,
    #[serde(default)]
    pub plan_name: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub status: String,
    #[serde(default = "default_one_u64")]
    pub quantity: u64,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub current_period_end: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub stripe_subscription_id: Option<String>,
    #[serde(default)]
    pub cancel_at_period_end: bool,
    #[serde(default)]
    pub can_cancel: bool,
    #[serde(default)]
    pub is_current: bool,
    #[serde(default)]
    pub meta: Option<Value>,
    #[serde(default)]
    pub plan_tpm_limit: u64,
    #[serde(default)]
    pub plan_rpm_limit: u64,
    #[serde(default)]
    pub plan_tpd: u64,
    #[serde(default)]
    pub plan_agent_tier: Option<String>,
    #[serde(default)]
    pub slot_grants: BTreeMap<String, u32>,
    #[serde(default)]
    pub entitlements: Vec<HyperAgentEntitlement>,
    #[serde(default)]
    pub agent_slots: Vec<AgentSlot>,
    #[serde(default)]
    pub trial: Option<HyperAgentSubscriptionTrial>,
}

impl HyperAgentSubscription {
    /// Effective period end: `current_period_end` with `expires_at` as the
    /// legacy fallback, matching the Python SDK.
    pub fn period_end(&self) -> Option<&str> {
        self.current_period_end
            .as_deref()
            .or(self.expires_at.as_deref())
    }
}

/// Result of updating or canceling a recurring subscription.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentSubscriptionMutationResult {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub subscription: Option<HyperAgentSubscription>,
}

/// `GET {agents}/subscriptions`: the recurring-subscription page.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentSubscriptionList {
    #[serde(default)]
    pub items: Vec<HyperAgentSubscription>,
    #[serde(default)]
    pub current_subscription_id: Option<String>,
    #[serde(default)]
    pub effective_plan_id: Option<String>,
}

/// User identity embedded in the subscription summary projection.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct HyperAgentSubscriptionUser {
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub external_id: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub plan_id: Option<String>,
}

/// Effective entitlement and recurring-subscription summary, returned by
/// `GET {agents}/subscriptions/summary`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(from = "SubscriptionSummaryWire")]
pub struct HyperAgentSubscriptionSummary {
    /// Slot inventory was supplied without either active count. Plan status is unknown.
    pub inventory_only: bool,
    /// Billing fields supplied by the server, including explicitly null values.
    pub reported_billing_fields: Vec<&'static str>,
    pub effective_plan_id: String,
    pub current_subscription_id: Option<String>,
    pub current_entitlement_id: Option<String>,
    pub pooled_tpm_limit: u64,
    pub pooled_rpm_limit: u64,
    pub pooled_tpd: u64,
    pub slot_inventory: BTreeMap<String, AgentSlotInventory>,
    pub billing_reset_at: Option<String>,
    pub active_subscription_count: u32,
    pub active_entitlement_count: u32,
    pub entitlements: HyperAgentEntitlementsSummary,
    pub entitlement_items: Vec<HyperAgentEntitlement>,
    pub active_subscriptions: Vec<HyperAgentSubscription>,
    pub subscriptions: Vec<HyperAgentSubscription>,
    pub user: HyperAgentSubscriptionUser,
    pub agent_slots: Vec<AgentSlot>,
}

// The outer option distinguishes a missing field from an explicit null.
fn reported<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct SubscriptionSummaryWire {
    effective_plan_id: String,
    #[serde(deserialize_with = "reported")]
    current_subscription_id: Option<Option<String>>,
    #[serde(deserialize_with = "reported")]
    current_entitlement_id: Option<Option<String>>,
    pooled_tpm_limit: u64,
    pooled_rpm_limit: u64,
    pooled_tpd: u64,
    slot_inventory: Option<BTreeMap<String, AgentSlotInventory>>,
    #[serde(deserialize_with = "reported")]
    billing_reset_at: Option<Option<String>>,
    active_subscription_count: Option<u32>,
    active_entitlement_count: Option<u32>,
    entitlements: HyperAgentEntitlementsSummary,
    #[serde(deserialize_with = "reported")]
    entitlement_items: Option<Option<Vec<HyperAgentEntitlement>>>,
    active_subscriptions: Vec<HyperAgentSubscription>,
    subscriptions: Vec<HyperAgentSubscription>,
    user: HyperAgentSubscriptionUser,
    agent_slots: Vec<AgentSlot>,
}

impl From<SubscriptionSummaryWire> for HyperAgentSubscriptionSummary {
    fn from(wire: SubscriptionSummaryWire) -> Self {
        let reported_billing_fields = [
            ("entitlement_items", wire.entitlement_items.is_some()),
            (
                "current_subscription_id",
                wire.current_subscription_id.is_some(),
            ),
            ("billing_reset_at", wire.billing_reset_at.is_some()),
        ]
        .into_iter()
        .filter_map(|(name, present)| present.then_some(name))
        .collect();
        let current_subscription_id = wire.current_subscription_id.flatten();
        Self {
            inventory_only: wire.slot_inventory.is_some()
                && wire.active_subscription_count.is_none()
                && wire.active_entitlement_count.is_none(),
            reported_billing_fields,
            effective_plan_id: wire.effective_plan_id,
            current_entitlement_id: wire
                .current_entitlement_id
                .unwrap_or_else(|| current_subscription_id.clone()),
            current_subscription_id,
            pooled_tpm_limit: wire.pooled_tpm_limit,
            pooled_rpm_limit: wire.pooled_rpm_limit,
            pooled_tpd: wire.pooled_tpd,
            slot_inventory: wire.slot_inventory.unwrap_or_default(),
            billing_reset_at: wire.billing_reset_at.flatten(),
            active_subscription_count: wire.active_subscription_count.unwrap_or_default(),
            active_entitlement_count: wire
                .active_entitlement_count
                .or(wire.active_subscription_count)
                .unwrap_or_default(),
            entitlements: wire.entitlements,
            entitlement_items: wire.entitlement_items.flatten().unwrap_or_default(),
            active_subscriptions: wire.active_subscriptions,
            subscriptions: wire.subscriptions,
            user: wire.user,
            agent_slots: wire.agent_slots,
        }
    }
}

impl HyperAgentSubscriptionSummary {
    /// Whether any subscription or direct entitlement is currently active.
    /// Check `inventory_only` first when distinguishing unknown from inactive.
    pub fn has_active_plan(&self) -> bool {
        self.active_subscription_count > 0 || self.active_entitlement_count > 0
    }
}

/// Aggregate token metrics used by the usage endpoints.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentTokenMetrics {
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default)]
    pub prompt_tokens: u64,
    #[serde(default)]
    pub completion_tokens: u64,
    #[serde(default)]
    pub requests: u64,
}

/// `GET {agents}/usage`: dashboard-card usage summary for the team.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentUsageSummary {
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default)]
    pub prompt_tokens: u64,
    #[serde(default)]
    pub completion_tokens: u64,
    #[serde(default)]
    pub request_count: u64,
    #[serde(default)]
    pub active_keys: u64,
    #[serde(default)]
    pub current_tpm: u64,
    #[serde(default)]
    pub current_rpm: u64,
    #[serde(default)]
    pub period: String,
}

/// One day of token usage, from `GET {agents}/usage/history`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentUsageHistoryEntry {
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default)]
    pub prompt_tokens: u64,
    #[serde(default)]
    pub completion_tokens: u64,
    #[serde(default)]
    pub requests: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentUsageHistory {
    #[serde(default)]
    pub history: Vec<HyperAgentUsageHistoryEntry>,
    #[serde(default)]
    pub days: u32,
}

/// Per-key token usage, from `GET {agents}/usage/keys`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentKeyUsageEntry {
    #[serde(default)]
    pub key_hash: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default)]
    pub prompt_tokens: u64,
    #[serde(default)]
    pub completion_tokens: u64,
    #[serde(default)]
    pub requests: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentKeyUsage {
    #[serde(default)]
    pub keys: Vec<HyperAgentKeyUsageEntry>,
    #[serde(default)]
    pub days: u32,
}

/// Token usage attributed to one Agent runtime, from
/// `GET {agents}/usage/agents`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentAgentUsageEntry {
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub managed: bool,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(flatten)]
    pub metrics: HyperAgentTokenMetrics,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentAgentUsage {
    #[serde(default)]
    pub agents: Vec<HyperAgentAgentUsageEntry>,
    #[serde(default)]
    pub unattributed: HyperAgentTokenMetrics,
    #[serde(default)]
    pub days: u32,
}

/// Company billing address shown on invoices.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentBillingInfo {
    #[serde(default)]
    pub address: Vec<String>,
    #[serde(default)]
    pub email: String,
}

/// The account's own billing profile fields (`PUT {agents}/billing/profile`).
#[derive(Clone, Debug, Default, Serialize, Deserialize, Eq, PartialEq)]
pub struct HyperAgentBillingProfileFields {
    #[serde(default)]
    pub billing_name: Option<String>,
    #[serde(default)]
    pub billing_company: Option<String>,
    #[serde(default)]
    pub billing_tax_id: Option<String>,
    #[serde(default)]
    pub billing_line1: Option<String>,
    #[serde(default)]
    pub billing_line2: Option<String>,
    #[serde(default)]
    pub billing_city: Option<String>,
    #[serde(default)]
    pub billing_state: Option<String>,
    #[serde(default)]
    pub billing_postal_code: Option<String>,
    #[serde(default)]
    pub billing_country: Option<String>,
}

/// `GET/PUT {agents}/billing/profile` response.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentBillingProfileResponse {
    #[serde(default)]
    pub company_billing: HyperAgentBillingInfo,
    #[serde(default)]
    pub profile: Option<HyperAgentBillingProfileFields>,
    #[serde(default)]
    pub synced_stripe_customer_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentBillingUser {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub wallet_address: Option<String>,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub plan_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentPaymentSubscription {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub plan_id: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub current_period_end: Option<String>,
    #[serde(default)]
    pub stripe_subscription_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentPaymentEntitlement {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub plan_id: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub agent_tier: Option<String>,
    #[serde(default)]
    pub features: BTreeMap<String, bool>,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// One payment, from `GET {agents}/billing/payments[/{id}]`.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentPayment {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub subscription_id: Option<String>,
    #[serde(default)]
    pub entitlement_id: Option<String>,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub amount: String,
    #[serde(default)]
    pub currency: String,
    #[serde(default)]
    pub external_payment_id: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub user: Option<HyperAgentBillingUser>,
    #[serde(default)]
    pub subscription: Option<HyperAgentPaymentSubscription>,
    #[serde(default)]
    pub entitlement: Option<HyperAgentPaymentEntitlement>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentPaymentsResponse {
    #[serde(default)]
    pub items: Vec<HyperAgentPayment>,
}

/// Stripe Checkout session for a plan subscription
/// (`POST {agents}/stripe/{plan_id}`).
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentStripeCheckoutResponse {
    #[serde(default)]
    pub checkout_url: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub checkout_attempt_id: Option<String>,
}

/// Stripe Billing Portal session (`POST {agents}/stripe/billing-portal`).
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct HyperAgentStripeBillingPortalResponse {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub url: String,
}

/// One resource preset advertised by `GET {agents}/types` (a vCPU/memory
/// agent size).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct HyperAgentTypePreset {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub cpu: f64,
    #[serde(default)]
    pub memory: u64,
}

/// One plan advertised by `GET {agents}/types`, pinned to an agent size.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct HyperAgentTypePlan {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub price: u64,
    #[serde(default)]
    pub agents: u32,
    #[serde(default)]
    pub agent_type: String,
    #[serde(default)]
    pub highlighted: bool,
}

/// Advertised agent sizes and plan catalog (`GET {agents}/types`).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct HyperAgentTypeCatalog {
    #[serde(default)]
    pub types: Vec<HyperAgentTypePreset>,
    #[serde(default)]
    pub plans: Vec<HyperAgentTypePlan>,
}

/// One grant record, returned when a grant code is redeemed or an
/// entitlement is purchased from the account balance
/// (`POST {agents}/billing/grants/redeem`,
/// `POST {agents}/billing/balance/{plan_id}`).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentGrant {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub entitlement_id: Option<String>,
    #[serde(default, rename = "type")]
    pub grant_type: String,
    #[serde(default)]
    pub plan_id: String,
    /// Duration covered by the grant, in seconds.
    #[serde(default)]
    pub duration: u64,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub meta: Option<Value>,
    #[serde(default)]
    pub applied_at: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// Result of redeeming a grant code or purchasing an entitlement from the
/// account balance: the consumed grant and the entitlement it produced.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentGrantRedemption {
    #[serde(default)]
    pub grant: HyperAgentGrant,
    #[serde(default)]
    pub entitlement: HyperAgentEntitlement,
    #[serde(default)]
    pub payment: Option<HyperAgentPayment>,
}

/// Result of an x402 plan purchase (`POST {agents}/x402/{plan_id}`): the
/// minted API key and the paid access window.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct HyperAgentX402CheckoutResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub plan_id: String,
    #[serde(default)]
    pub quantity: u64,
    #[serde(default)]
    pub bundle: BTreeMap<String, u64>,
    #[serde(default)]
    pub amount_paid: String,
    #[serde(default)]
    pub duration_days: f64,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub tpm_limit: u64,
    #[serde(default)]
    pub rpm_limit: u64,
}

/// The agent product's view of the authenticated account
/// (`GET {agents}/me`).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct AgentsMe {
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub orchestra_user_id: Option<String>,
    #[serde(default)]
    pub team_id: String,
    #[serde(default)]
    pub plan_id: String,
    #[serde(default)]
    pub auth_type: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub auth_capabilities: Vec<String>,
    #[serde(default)]
    pub has_active_subscription: bool,
    #[serde(default)]
    pub key_id: Option<String>,
    #[serde(default)]
    pub key_name: Option<String>,
}

/// Fresh agent/route-scoped access token for one running deployment
/// (`GET {agents}/deployments/{id}/token`).
#[derive(Clone, Deserialize)]
pub struct DeploymentAccessToken {
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub expires_at: String,
    /// Desktop viewport the runtime reported for the `desktop` route.
    #[serde(default)]
    pub desktop_viewport: Option<DesktopViewport>,
}

/// Signed desktop access result: the URL (embeds the token credential),
/// the token expiry, and the runtime-reported viewport.
#[derive(Clone, Debug, PartialEq)]
pub struct DesktopUrl {
    pub url: String,
    pub expires_at: Option<String>,
    pub viewport: Option<DesktopViewport>,
}

/// Reported desktop viewport dimensions.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct DesktopViewport {
    #[serde(default)]
    pub width: u64,
    #[serde(default)]
    pub height: u64,
}

/// Options for the bounded captured-logs read
/// (`GET /deployments/{id}/logs`). Omitted values use the backend defaults.
#[derive(Clone, Debug, Default, Serialize)]
pub struct DeploymentLogsReadOptions {
    /// `both` (default), `stdout` or `stderr`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// `current` (default) or `previous` generation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<String>,
    /// Per-source byte bound, 1..=65536.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u32>,
    /// Per-source line bound, 1..=1000.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_lines: Option<u32>,
}

/// One captured runner-file log source projection.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AgentLogCapture {
    #[serde(default)]
    pub assignment_id: String,
    /// `stdout` or `stderr`.
    #[serde(default)]
    pub source: String,
    /// `current` or `previous`.
    #[serde(default)]
    pub generation: String,
    #[serde(default)]
    pub file_generation: Option<String>,
    #[serde(default)]
    pub launch_epoch: Option<u64>,
    /// Exact bytes. An empty string is an available empty file; null is
    /// unavailable.
    #[serde(default)]
    pub content_base64: Option<String>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub unavailable: Option<String>,
    #[serde(default)]
    pub capture: Option<AgentLogCaptureState>,
    #[serde(default)]
    pub diagnostics_dropped: u64,
    #[serde(default)]
    pub runner_version: String,
    #[serde(default)]
    pub runner_revision: Option<String>,
    #[serde(default)]
    pub executable_sha256: Option<String>,
}

/// Capture state of one runner log file at read time.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AgentLogCaptureState {
    /// `unknown`, `capturing`, `complete` or `unavailable`.
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub dropped_bytes: u64,
}

/// Runner-transport snapshot returned by the bounded log read: a lossy
/// UTF-8 display projection (stdout then stderr, not chronological), plus
/// per-source capture provenance.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AgentCapturedLogsSnapshot {
    #[serde(default)]
    pub agent_id: String,
    /// `runner`.
    #[serde(default)]
    pub transport: String,
    #[serde(default)]
    pub logs: Option<String>,
    #[serde(default)]
    pub unavailable: Option<String>,
    #[serde(default)]
    pub captures: Vec<AgentLogCapture>,
}

/// The bounded log read replies with one of two shapes: the hosted
/// pre-existing-logs body, or the runner captured-logs snapshot. Dispatch is
/// manual and exact on the `transport` tag ("runner"), never left to serde's
/// permissive fallback ordering.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub enum DeploymentLogsRead {
    /// Runner captured-logs snapshot: a lossy UTF-8 display projection
    /// (stdout then stderr) plus per-source capture provenance.
    Captured(AgentCapturedLogsSnapshot),
    /// Hosted log read: the merged container log text.
    HostedLogs {
        #[serde(default)]
        agent_id: String,
        #[serde(default)]
        logs: String,
    },
}

impl DeploymentLogsRead {
    pub(crate) fn from_value(value: Value) -> Result<Self, HyperCliError> {
        match value.get("transport").and_then(Value::as_str) {
            Some("runner") => crate::client::decode_response(value)
                .map(Self::Captured)
                .map_err(HyperCliError::InvalidResponse),
            None => Ok(Self::HostedLogs {
                agent_id: value
                    .get("agent_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                logs: value
                    .get("logs")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            }),
            Some(_) => Err(HyperCliError::InvalidResponse(
                "unknown deployment logs transport".into(),
            )),
        }
    }
}

/// Short-lived log-streaming credential
/// (`POST {agents}/deployments/{id}/logs/token`). Deliberately not `Debug`:
/// `token` is a live credential and must not enter logs or traces.
#[derive(Clone, Deserialize)]
pub struct DeploymentLogsToken {
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub expires_at: String,
    #[serde(default)]
    pub ws_url: String,
}

/// One decoded frame from the deployment logs WebSocket
/// (`{agents}/ws/logs/{agent_id}`).
///
/// The socket opens with the replayed history as `Log` frames, sends
/// `HistoryEnd` once replay is complete, then streams live `Log` frames. A
/// frame that is not a recognisable envelope degrades to a log line rather
/// than vanishing, so a pre-envelope or plain-text server stays readable.
/// Unknown envelope events are ignored so future control frames never reach
/// the log view.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AgentLogFrame {
    Log(String),
    HistoryEnd,
    Error(String),
    Ignore,
}

/// Decode one raw text frame from the deployment logs WebSocket. Mirrors
/// the TypeScript SDK's `parseAgentLogFrame`.
pub fn parse_agent_log_frame(raw: &str) -> AgentLogFrame {
    let Ok(payload) = serde_json::from_str::<Value>(raw) else {
        return AgentLogFrame::Log(raw.to_owned());
    };
    let Some(event) = payload.get("event").and_then(Value::as_str) else {
        return AgentLogFrame::Log(raw.to_owned());
    };
    match event {
        "log" => AgentLogFrame::Log(match payload.get("log") {
            Some(Value::String(line)) => line.clone(),
            Some(other) => other.to_string(),
            None => String::new(),
        }),
        "history_end" => AgentLogFrame::HistoryEnd,
        "error" => {
            let detail = payload
                .get("detail")
                .and_then(Value::as_str)
                .filter(|detail| !detail.is_empty())
                .unwrap_or("Log stream failed");
            AgentLogFrame::Error(detail.to_owned())
        }
        _ => AgentLogFrame::Ignore,
    }
}

/// Accept numeric values as JSON numbers or numeric strings; anything else
/// becomes `None` rather than failing the response.
fn de_opt_i64<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Raw {
        Num(i64),
        Float(f64),
        Str(String),
        Other(serde::de::IgnoredAny),
    }
    Ok(match Option::<Raw>::deserialize(deserializer)? {
        Some(Raw::Num(value)) => Some(value),
        Some(Raw::Float(value)) if value.is_finite() => Some(value as i64),
        Some(Raw::Str(value)) => value
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite())
            .map(|value| value as i64),
        _ => None,
    })
}

const fn default_one_u64() -> u64 {
    1
}

fn optional_vec_is_empty<T>(value: &Option<Vec<T>>) -> bool {
    value.as_ref().is_none_or(Vec::is_empty)
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RouteConfig {
    pub port: u16,
    #[serde(default = "default_true")]
    pub auth: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "optional_vec_is_empty")]
    pub remove_headers: Option<Vec<String>>,
}

impl RouteConfig {
    pub fn new(port: u16) -> Self {
        Self {
            port,
            auth: true,
            prefix: None,
            remove_headers: None,
        }
    }
}

/// Default `RUST_LOG` applied to Buzz launches when the caller sets none.
///
/// Matches the Python and TypeScript SDKs' `DEFAULT_BUZZ_RUST_LOG` exactly, so
/// a fleet launched from any SDK produces the same agent log volume.
pub const DEFAULT_BUZZ_RUST_LOG: &str =
    "hyper_acp=info,buzz_acp=info,pool::prompt=info,acp::stream=off";
pub const DEFAULT_HYPER_ACP_WS_URL: &str = "wss://api.agents.hypercli.com/ws";
pub const DEV_HYPER_ACP_WS_URL: &str = "wss://api.agents.dev.hypercli.com/ws";
/// Stable, non-secret resource tag applied to deployments managed by Buzz.
///
/// The per-agent `buzz_agent=<pubkey>` tag remains the identity seam. This
/// tag is deliberately independent of that identity so clients can filter a
/// fleet without parsing launch configuration or environment values.
pub const BUZZ_DEPLOYMENT_TAG: &str = "app=buzz";
pub const BUZZ_RUNTIME_SCOPES: [&str; 6] = [
    "agents:none",
    "files:*",
    "flows:*",
    "models:*",
    "voice:*",
    "web:*",
];
/// Provider-owned launch keys, synchronized to the Buzz provider's authoritative list.
/// Customer `HYPER_API_KEY` and `HYPER_API_BASE` remain caller-owned.
pub const BUZZ_RESERVED_ENV: &[&str] = &[
    "HYPER_AGENTS_API_KEY",
    "BUZZ_PRIVATE_KEY",
    "NOSTR_PRIVATE_KEY",
    "BUZZ_AUTH_TAG",
    "BUZZ_API_TOKEN",
    "BUZZ_ACP_PRIVATE_KEY",
    "BUZZ_ACP_API_TOKEN",
    "BUZZ_RELAY_URL",
    "BUZZ_ACP_AGENT_OWNER",
    "BUZZ_ACP_AGENT_COMMAND",
    "BUZZ_ACP_AGENT_ARGS",
    "BUZZ_ACP_MCP_COMMAND",
    "BUZZ_ACP_MULTIPLE_EVENT_HANDLING",
    "BUZZ_ACP_RELAY_OBSERVER",
    "BUZZ_ACP_RESPOND_TO",
    "BUZZ_ACP_RESPOND_TO_ALLOWLIST",
    "BUZZ_ACP_SETUP_PAYLOAD",
    "BUZZ_MANAGED_AGENT",
    "BUZZ_MANAGED_AGENT_START_NONCE",
    // No longer minted anywhere (dead: nothing reads them); kept listed so
    // caller-supplied values are stripped.
    "BUZZ_ACP_DISPLAY_NAME",
    "BUZZ_ACP_TEXT_MENTIONS",
    "BUZZ_ACP_REQUIRE_REPLY",
    "BUZZ_AGENT_REQUIRE_REPLY",
    "BUZZ_ACP_SYSTEM_PROMPT",
    "BUZZ_ACP_SYSTEM_PROMPT_FILE",
    "HYPER_ACP_WS_LISTEN",
    "HYPER_ACP_LOG",
    "HYPER_ACP_WS_TOKEN",
    "HYPER_ACP_WS_URL",
    "HYPER_ACP_AGENT_COMMAND",
    "HYPER_ACP_AGENT_ARGS",
    "HYPER_ACP_PERMISSIONS",
    "HYPER_ACP_PERMISSION_MODE",
    "HYPER_ACP_AUTO_APPROVE_PERMISSION",
    "HYPER_ACP_TRACE_DB",
    "HYPER_ACP_CORS_ORIGIN",
    "CLAUDE_CODE_EXECUTABLE",
];

/// First-class Buzz ACP launch contract for a hosted coding runtime.
///
/// This type deliberately does not implement `Debug` or `Serialize` because
/// it owns the agent's private Nostr identity. Use [`Self::apply_to`] to render
/// the deployment request with canonical runtime command and MCP defaults.
#[derive(Clone)]
pub struct BuzzLaunchConfig {
    pub private_key_nsec: String,
    pub relay_url: String,
    pub auth_tag: Option<String>,
    pub model: Option<String>,
    pub respond_to: Option<String>,
    pub respond_to_allowlist: Vec<String>,
    pub rust_log: Option<String>,
}

impl BuzzLaunchConfig {
    pub fn new(private_key_nsec: impl Into<String>, relay_url: impl Into<String>) -> Self {
        Self {
            private_key_nsec: private_key_nsec.into(),
            relay_url: relay_url.into(),
            auth_tag: None,
            model: None,
            respond_to: None,
            respond_to_allowlist: Vec::new(),
            rust_log: None,
        }
    }

    pub fn apply_to(&self, request: &mut CreateDeploymentRequest) -> Result<(), BuzzLaunchError> {
        if self.private_key_nsec.trim().is_empty() {
            return Err(BuzzLaunchError::MissingPrivateKey);
        }
        if self.relay_url.trim().is_empty() {
            return Err(BuzzLaunchError::MissingRelayUrl);
        }
        let (agent_command, agent_args) = match request.runtime {
            ManagedRuntime::BuzzAgent => ("/usr/local/bin/buzz-agent", ""),
            ManagedRuntime::Opencode => ("/opt/hypercli/bin/opencode", "acp"),
            ManagedRuntime::Codex => ("/opt/hypercli/bin/codex", ""),
            ManagedRuntime::ClaudeCode => ("/opt/hypercli/bin/claude", ""),
            ManagedRuntime::Goose => ("/usr/local/bin/goose", "acp"),
            ManagedRuntime::KimiCode => ("/opt/hypercli/bin/kimi", "acp"),
            ManagedRuntime::Pi => ("/opt/hypercli/bin/pi-acp", ""),
            _ => return Err(BuzzLaunchError::UnsupportedRuntime),
        };

        // Leave size selection to the managed-agent API. The backend owns the
        // live entitlement inventory and can choose the largest available
        // slot without baking a stale tier into a client-side contract.
        request.size = None;
        request.mark_buzz_deployment(None);
        // Buzz is selected by its credentials in env, not by a subcommand; the
        // explicit binary preserves the image entrypoint.
        request.command = vec!["/usr/local/bin/hyper-acp".to_owned()];
        request.routes.clear();
        request.sync_root = Some("/home/node".to_owned());
        if request.sync_include.is_none() && request.sync_exclude.is_none() {
            if let Some(paths) = request.runtime.default_sync_include() {
                request.sync_include = Some(paths.iter().map(|path| (*path).to_owned()).collect());
            } else {
                request.sync_exclude = Some(Vec::new());
            }
        }
        if request.sync_include.is_some() {
            request.sync_exclude = None;
        }
        request.sync_uid = Some(1000);
        request.sync_gid = Some(1000);
        // A native process exit leaves this one-shot deployment stopped.
        request.restart = false;
        request.runtime_scopes = BUZZ_RUNTIME_SCOPES
            .iter()
            .map(|scope| (*scope).to_owned())
            .collect();
        for key in BUZZ_RESERVED_ENV {
            request.env.remove(*key);
            request.secrets.remove(*key);
        }
        request
            .secrets
            .insert("BUZZ_PRIVATE_KEY".to_owned(), self.private_key_nsec.clone());
        request
            .env
            .insert("BUZZ_RELAY_URL".to_owned(), self.relay_url.clone());
        request.env.insert(
            "BUZZ_ACP_AGENT_COMMAND".to_owned(),
            agent_command.to_owned(),
        );
        request
            .env
            .insert("BUZZ_ACP_AGENT_ARGS".to_owned(), agent_args.to_owned());
        // HYPER_ACP_WS_URL is NOT minted here: HyperCliClient::create_deployment
        // derives it from the client's configured agents base
        // (crate::config::default_hyper_acp_ws_url, ts `defaultHyperAcpWsUrl`
        // parity) so a dev-configured client never ships a prod-pointing
        // bridge URL. The reserved strip above keeps caller values out.
        if let Some(rust_log) = self.rust_log.as_ref().filter(|value| !value.is_empty()) {
            request.env.insert("RUST_LOG".to_owned(), rust_log.clone());
        } else {
            request
                .env
                .entry("RUST_LOG".to_owned())
                .or_insert_with(|| DEFAULT_BUZZ_RUST_LOG.to_owned());
        }

        // The NIP-OA attestation is a bearer credential: keep it in the
        // k8s-backed secrets projection (unrolled to env at launch) rather
        // than the plaintext env map.
        insert_nonempty(
            &mut request.secrets,
            "BUZZ_AUTH_TAG",
            self.auth_tag.as_deref(),
        );
        if let Some(model) = self
            .model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            request
                .env
                .insert("BUZZ_ACP_MODEL".to_owned(), model.to_owned());
            let gateway = model.strip_prefix("hypercli/").unwrap_or(model);
            match request.runtime {
                ManagedRuntime::BuzzAgent => {
                    request
                        .env
                        .insert("BUZZ_AGENT_MODEL".to_owned(), gateway.to_owned());
                }
                ManagedRuntime::Goose => {
                    request
                        .env
                        .insert("GOOSE_MODEL".to_owned(), gateway.to_owned());
                }
                _ => {}
            }
        }
        insert_nonempty(
            &mut request.env,
            "BUZZ_ACP_RESPOND_TO",
            self.respond_to.as_deref().map(|value| {
                if value == "owner" {
                    "owner-only"
                } else {
                    value
                }
            }),
        );
        if !self.respond_to_allowlist.is_empty() {
            request.env.insert(
                "BUZZ_ACP_RESPOND_TO_ALLOWLIST".to_owned(),
                self.respond_to_allowlist.join(","),
            );
        }
        Ok(())
    }
}

fn insert_nonempty(env: &mut BTreeMap<String, String>, key: &str, value: Option<&str>) {
    if let Some(value) = value.filter(|value| !value.is_empty()) {
        env.insert(key.to_owned(), value.to_owned());
    }
}

#[derive(Debug, Error, Eq, PartialEq)]
pub enum BuzzLaunchError {
    #[error("Buzz private key is required")]
    MissingPrivateKey,
    #[error("Buzz relay URL is required")]
    MissingRelayUrl,
    #[error("Buzz requires a coding-agent runtime")]
    UnsupportedRuntime,
}

fn default_runtime_scopes() -> Vec<String> {
    BUZZ_RUNTIME_SCOPES.map(str::to_owned).to_vec()
}

#[derive(Clone, Deserialize, Serialize)]
pub struct CompleteDeploymentLaunchConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub env: BTreeMap<String, String>,
    pub secrets: BTreeMap<String, String>,
    pub routes: BTreeMap<String, RouteConfig>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub command: Vec<String>,
    pub entrypoint: Vec<String>,
    pub restart: bool,
    pub sync_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sync_include: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sync_exclude: Option<Vec<String>>,
    pub sync_uid: Option<u32>,
    pub sync_gid: Option<u32>,
    pub registry_url: Option<String>,
    pub registry_auth: BTreeMap<String, String>,
    #[serde(default = "default_runtime_scopes")]
    pub runtime_scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cors: Option<AgentCorsConfig>,
}

impl Default for CompleteDeploymentLaunchConfig {
    fn default() -> Self {
        Self {
            image: None,
            env: BTreeMap::new(),
            secrets: BTreeMap::new(),
            routes: BTreeMap::new(),
            command: Vec::new(),
            entrypoint: Vec::new(),
            restart: false,
            sync_root: None,
            sync_include: None,
            sync_exclude: None,
            sync_uid: None,
            sync_gid: None,
            registry_url: None,
            registry_auth: BTreeMap::new(),
            runtime_scopes: default_runtime_scopes(),
            cors: None,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct RunnerTargetSpec {
    /// Runner tags that must match (superset) for the same owner.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Pins one runner when tags are ambiguous.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_id: Option<String>,
}

/// Slack OAuth start result: the authorization URL to open, plus expiry.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct SlackOAuthStartResult {
    pub authorize_url: String,
    #[serde(default)]
    pub expires_at: Option<String>,
}

/// Slack install status for the caller's app token.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct SlackInstallStatus {
    #[serde(default)]
    pub connected: bool,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub team_name: Option<String>,
    #[serde(default)]
    pub bot_user_id: Option<String>,
    #[serde(default)]
    pub installer_user_id: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// Seconds a hosted Agent must have been in STOPPING before an owner DELETE
/// is worth offering; presentation only, never a permission or a promise.
pub const AGENT_STOPPING_DELETE_OFFER_SECONDS: u64 = 300;

/// Delete offer without presence information. Runner placement requires
/// STOPPED here. Use [`Deployment::is_delete_offerable`] for a hydrated
/// deployment, including the disconnected Runner case. Hosted STOPPING
/// needs a known age of at least [`AGENT_STOPPING_DELETE_OFFER_SECONDS`].
pub fn is_agent_delete_offerable(
    state: &str,
    runner: Option<&RunnerTargetSpec>,
    since_seconds: Option<u64>,
) -> bool {
    let state = state.to_ascii_uppercase();
    let hosted = runner.is_none();
    if state == "STOPPED" {
        return true;
    }
    if !hosted {
        return false;
    }
    if state != "STOPPING" {
        return matches!(state.as_str(), "FAILED" | "ARCHIVED" | "NO_NAMESPACE");
    }
    since_seconds.is_some_and(|age| age >= AGENT_STOPPING_DELETE_OFFER_SECONDS)
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PlacementKind {
    #[default]
    Host,
    Agent,
}

impl PlacementKind {
    fn is_host(&self) -> bool {
        *self == Self::Host
    }
}

/// Owner-controlled import of existing native sessions and history.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SessionImportPolicy {
    #[default]
    All,
    None,
    Hypercli,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct CreateDeploymentRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_import: Option<SessionImportPolicy>,
    #[serde(default, skip_serializing_if = "PlacementKind::is_host")]
    pub kind: PlacementKind,
    #[serde(default, skip_serializing_if = "is_false")]
    pub private: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config: BTreeMap<String, String>,
    /// Public creation metadata (UI and explicit integration enablement).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
    pub runtime: ManagedRuntime,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<AgentSize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Self-hosted runner placement (monorepo acp/hyper-runner/RUNNER.md).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner: Option<RunnerTargetSpec>,
    #[serde(flatten)]
    pub launch_config: CompleteDeploymentLaunchConfig,
    #[serde(default)]
    pub dry_run: bool,
}
impl std::ops::Deref for CreateDeploymentRequest {
    type Target = CompleteDeploymentLaunchConfig;
    fn deref(&self) -> &Self::Target {
        &self.launch_config
    }
}
impl std::ops::DerefMut for CreateDeploymentRequest {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.launch_config
    }
}

impl CreateDeploymentRequest {
    pub fn new(runtime: ManagedRuntime) -> Self {
        Self {
            session_import: None,
            private: false,
            kind: PlacementKind::Host,
            executor: None,
            cwd: None,
            config: BTreeMap::new(),
            meta: None,
            name: None,
            handle: None,
            runtime,
            size: None,
            tags: Vec::new(),
            runner: None,
            launch_config: CompleteDeploymentLaunchConfig::default(),
            dry_run: false,
        }
    }

    /// Mark this deployment as Buzz-managed and, when known, attach its
    /// public Nostr identity. These keys are owned by the Buzz launch
    /// contract, so stale values are replaced rather than duplicated.
    pub fn mark_buzz_deployment(&mut self, public_key: Option<&str>) {
        let meta = self.meta.get_or_insert_with(|| serde_json::json!({}));
        meta["integrations"]["buzz"] = serde_json::json!({"enabled": true});
        self.tags.retain(|tag| {
            tag != BUZZ_DEPLOYMENT_TAG
                && !tag.starts_with("app=")
                && !tag.starts_with("buzz_agent=")
        });
        self.tags.push(BUZZ_DEPLOYMENT_TAG.to_owned());
        if let Some(public_key) = public_key.map(str::trim).filter(|value| !value.is_empty()) {
            self.tags.push(format!("buzz_agent={public_key}"));
        }
    }
}

fn default_true() -> bool {
    true
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Deserialize, Serialize)]
pub struct StartDeploymentRequest {
    #[serde(default, skip_serializing_if = "is_false")]
    pub dry_run: bool,
}

impl StartDeploymentRequest {
    pub fn new() -> Self {
        Self { dry_run: false }
    }
}

impl Default for StartDeploymentRequest {
    fn default() -> Self {
        Self::new()
    }
}

/// Options for the lifecycle actions `stop`, `archive`, `restore`, and
/// `delete`. When `dry_run` is set the API returns the current agent dict
/// without mutating any state.
#[derive(Clone, Deserialize, Serialize)]
pub struct LifecycleActionRequest {
    #[serde(default, skip_serializing_if = "is_false")]
    pub dry_run: bool,
}

impl LifecycleActionRequest {
    pub fn new() -> Self {
        Self { dry_run: false }
    }
}

impl Default for LifecycleActionRequest {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DeploymentRoutes {
    pub agent_id: String,
    #[serde(default)]
    pub routes: BTreeMap<String, RouteConfig>,
    #[serde(default)]
    pub cors: Option<AgentCorsConfig>,
    #[serde(default)]
    pub route_statuses: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct AgentCorsConfig {
    pub allowed_origins: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_credentials: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_headers: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_methods: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_age: Option<u32>,
}

#[derive(Clone, Debug, Serialize)]
pub struct SetDeploymentRoutesRequest {
    pub routes: BTreeMap<String, RouteConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cors: Option<Nullable<AgentCorsConfig>>,
}

#[derive(Clone, Serialize)]
pub struct ExecDeploymentRequest {
    pub command: Vec<String>,
    #[serde(default = "default_exec_timeout")]
    pub timeout: u32,
    #[serde(default)]
    pub dry_run: bool,
}

impl ExecDeploymentRequest {
    pub fn new<I, S>(command: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            command: command.into_iter().map(Into::into).collect(),
            timeout: default_exec_timeout(),
            dry_run: false,
        }
    }
}

fn default_exec_timeout() -> u32 {
    30
}

#[derive(Clone, Debug, Deserialize)]
pub struct ExecDeploymentResponse {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct DeploymentFileWriteResponse {
    pub status: String,
    pub path: String,
    pub size: u64,
    #[serde(default)]
    pub target: String,
}

/// One entry in a Reef directory listing.
///
/// Reef reports directories with a trailing-slash `path` and no size; files
/// carry `size` and its human-readable rendering. Unknown fields are ignored
/// so a newer Reef can add metadata without breaking older clients.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct AgentFileEntry {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub entry_type: String,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub size_formatted: Option<String>,
    #[serde(default)]
    pub last_modified: Option<String>,
}

impl AgentFileEntry {
    pub fn is_directory(&self) -> bool {
        self.entry_type == "directory"
    }

    pub fn is_file(&self) -> bool {
        self.entry_type == "file"
    }
}

/// A Reef directory listing (`GET /_reef/directories[/{path}]`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct AgentDirectoryListing {
    #[serde(rename = "type")]
    pub listing_type: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub directories: Vec<AgentFileEntry>,
    #[serde(default)]
    pub files: Vec<AgentFileEntry>,
    #[serde(default)]
    pub truncated: bool,
}

impl AgentDirectoryListing {
    /// Directories first, then files, matching the Python and TypeScript SDKs'
    /// `files_list`/`filesList` return order.
    pub fn into_entries(self) -> Vec<AgentFileEntry> {
        let mut entries = self.directories;
        entries.extend(self.files);
        entries
    }
}

/// Result of uploading or removing a deployment's public profile image.
///
/// Uploads return both `avatar_url` and `s3_key`; deletes return both fields as
/// `null`. The image bytes themselves are deliberately never represented in
/// this type or in HTTP traces.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct DeploymentProfileImageResponse {
    pub id: String,
    pub avatar_url: Option<String>,
    pub s3_key: Option<String>,
}

/// Metadata returned by all three deployment avatar-audio operations.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct DeploymentAvatarAudioResponse {
    pub id: String,
    // Both keys are required even when their values are null.
    #[serde(deserialize_with = "Option::deserialize")]
    pub avatar_audio_url: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub s3_key: Option<String>,
}

/// Filters accepted by `GET /deployments`.
///
/// `query` maps to the API's `q` parameter and searches deployment IDs,
/// names, handles, pod names, and hostnames. Exact `handle` and `name`
/// filters remain separate so callers do not need to reproduce server-side
/// matching rules.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
pub struct DeploymentListFilters {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(rename = "q", skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_deleted: Option<bool>,
}

/// Canonical public lifecycle states understood by this SDK. Deployment state
/// remains a `String` so future server values continue to round-trip.
pub const CANONICAL_AGENT_STATES: &[&str] = &[
    "CREATING",
    "STARTING",
    "RESTORING",
    "RUNNING",
    "STOPPING",
    "STOPPED",
    "ARCHIVING",
    "ARCHIVED",
    "FAILED",
    "NO_NAMESPACE",
    "DELETED",
];

pub const AGENT_TRANSITIONAL_STATES: &[&str] =
    &["CREATING", "STARTING", "RESTORING", "STOPPING", "ARCHIVING"];

pub const AGENT_RUNTIME_INACTIVE_STATES: &[&str] = &[
    "STOPPED",
    "ARCHIVING",
    "ARCHIVED",
    "FAILED",
    "NO_NAMESPACE",
    "DELETED",
];

pub fn is_agent_transitional_state(state: &str) -> bool {
    AGENT_TRANSITIONAL_STATES
        .iter()
        .any(|known| state.eq_ignore_ascii_case(known))
}

pub fn is_agent_runtime_inactive_state(state: &str) -> bool {
    AGENT_RUNTIME_INACTIVE_STATES
        .iter()
        .any(|known| state.eq_ignore_ascii_case(known))
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct DeploymentMetaStatus {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub cluster_id: Option<String>,
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(default)]
    pub observed_state: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub observed_at: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct DeploymentMeta {
    #[serde(default)]
    pub status: Option<DeploymentMetaStatus>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

/// Live route records may contain sensitive values and extensions beyond RouteConfig.
#[derive(Clone, Default, Serialize)]
#[serde(transparent)]
pub struct DeploymentRouteMap(pub serde_json::Map<String, Value>);

pub(crate) const INVALID_DEPLOYMENT_ROUTES: &str = "deployment routes must be an object";

impl<'de> Deserialize<'de> for DeploymentRouteMap {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        // Serde's type errors can echo the offending scalar into HTTP traces.
        serde_json::Map::deserialize(deserializer)
            .map(Self)
            .map_err(|_| serde::de::Error::custom(INVALID_DEPLOYMENT_ROUTES))
    }
}

impl fmt::Debug for DeploymentRouteMap {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("DeploymentRouteMap([REDACTED])")
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(remote = "Self")]
pub struct Deployment {
    pub id: String,
    /// A preview can describe a future STARTING state without a launch.
    #[serde(default, skip_serializing_if = "is_false")]
    pub dry_run: bool,
    #[serde(default)]
    pub session_import: SessionImportPolicy,
    #[serde(default)]
    pub kind: PlacementKind,
    /// Creation-bound privacy selection returned by deployment hydration.
    #[serde(default)]
    pub private: bool,
    #[serde(default)]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routes: Option<DeploymentRouteMap>,
    #[serde(default)]
    pub handle: Option<String>,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub runtime: Option<ManagedRuntime>,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub cluster_id: Option<String>,
    #[serde(default)]
    pub meta: DeploymentMeta,
    #[serde(default)]
    pub hostname: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub requested_size: Option<DeploymentSize>,
    #[serde(default)]
    pub slot_type: Option<String>,
    #[serde(default)]
    pub archived_at: Option<String>,
    /// Independently nullable from `archived_at`: a new Agent has neither, an
    /// ARCHIVED Agent has both, and a restored Agent may carry a prefix with no
    /// `archived_at`. That tri-state is the archive contract, and it cannot be
    /// read at all if this field is dropped.
    #[serde(default)]
    pub archive_prefix: Option<String>,
    /// Set at DELETE admission. The Backend hides a soft-deleted Agent from its
    /// owner, so a client observes deletion as absence rather than by reading
    /// this back; it is the Backend's own bookkeeping for driving the evict.
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub disconnected_at: Option<String>,
    #[serde(default)]
    pub agent_slot_id: Option<String>,
    /// Pinned self-hosted runner placement, when the Agent deployment is runner-bound.
    #[serde(default)]
    pub runner: Option<RunnerTargetSpec>,
    #[serde(default)]
    pub secret_names: Vec<String>,
    #[serde(default)]
    pub launch_epoch: u64,
    /// Seconds since the row's last write. Absent on older Backends and null
    /// when no write is known: both mean "age unknown", never zero.
    #[serde(default)]
    pub since_seconds: Option<u64>,
    /// Persisted launch settings. This can contain runtime credentials, so its
    /// `Debug` implementation is always redacted even though authenticated
    /// clients may inspect and patch individual fields deliberately.
    #[serde(default)]
    pub launch_config: DeploymentLaunchConfig,
}

/// Deployment state transition projection
/// (`deployment.transition`), mirroring the backend's `DeploymentTransition`.
/// Result of a create-or-retrieve Atlas request: whether this call created
/// the deployment, and the deployment itself (created or pre-existing).
#[derive(Clone, Debug, Deserialize)]
pub struct AtlasCreateResult {
    pub created: bool,
    pub deployment: Deployment,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct DeploymentTransitionEvent {
    pub agent_id: String,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub launch_epoch: Option<u64>,
    #[serde(default)]
    pub resources_exist: Option<bool>,
    #[serde(default)]
    pub namespace_exists: Option<bool>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

/// Import/namespace reconciliation status
/// (`deployment.import_status`), mirroring the backend's
/// `DeploymentImportStatus`.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct DeploymentImportStatusEvent {
    pub agent_id: String,
    pub status: String,
    pub namespace: String,
    #[serde(default)]
    pub observed_state: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    pub observed_at: String,
}

/// Runner connectivity edge (`runner.presence`). The backend's `ready`
/// observation is an additive value emitted once per socket connect; the
/// durable edges remain the resync authority.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RunnerPresenceEvent {
    pub runner_id: String,
    pub presence: String,
    pub at: String,
}

/// A multiparty room was created (`roomCreated`).
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RoomCreatedEvent {
    pub room_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

/// A committed child-title fill (`roomSessionTitleChanged`). Read the title over product WS.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RoomSessionTitleChangedEvent {
    pub room_id: String,
    pub session_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RoomMessageCommittedEvent {
    pub room_id: String,
    pub session_id: String,
    pub message_id: String,
    pub seq: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RoomTitleChangedEvent {
    pub room_id: String,
}

/// One frame from the `/ws/deployments` product stream, typed per event kind.
/// Frames the stream can carry but this enum does not model yet are ignored,
/// never fatal; unknown product frames never terminate a subscription.
#[derive(Clone, Debug, PartialEq)]
pub enum DeploymentEvent {
    /// Deployment state transition projection.
    Transition(DeploymentTransitionEvent),
    /// Import/namespace reconciliation status.
    ImportStatus(DeploymentImportStatusEvent),
    /// Runner registration/presence edge.
    RunnerPresence(RunnerPresenceEvent),
    /// A multiparty room was created.
    RoomCreated(RoomCreatedEvent),
    /// Payload-free invalidation; refresh invitation lists over product WS.
    RoomInvitationsChanged,
    /// Payload-free invalidation; refresh room access over product WS.
    RoomAccessChanged,
    /// Re-read the visible Room catalog.
    RoomCatalogChanged,
    RoomMessageCommitted(RoomMessageCommittedEvent),
    RoomTitleChanged(RoomTitleChangedEvent),
    /// A committed native title filled one Room child.
    RoomSessionTitleChanged(RoomSessionTitleChangedEvent),
    /// Reaction snapshot tick for one room message.
    ReactionTick(crate::reactions::RoomReactionTick),
    /// A reaction was added to a session message.
    AddReaction(crate::reactions::SessionReactionOperation),
    /// A reaction was removed from a session message.
    RemoveReaction(crate::reactions::SessionReactionOperation),
}

impl DeploymentEvent {
    /// The exact wire `type` tag of this frame.
    pub fn event_type(&self) -> &'static str {
        match self {
            Self::Transition(_) => "deployment.transition",
            Self::ImportStatus(_) => "deployment.import_status",
            Self::RunnerPresence(_) => "runner.presence",
            Self::RoomCreated(_) => "roomCreated",
            Self::RoomInvitationsChanged => "roomInvitationsChanged",
            Self::RoomCatalogChanged => "roomCatalogChanged",
            Self::RoomMessageCommitted(_) => "roomMessageCommitted",
            Self::RoomTitleChanged(_) => "roomTitleChanged",
            Self::RoomAccessChanged => "roomAccessChanged",
            Self::RoomSessionTitleChanged(_) => "roomSessionTitleChanged",
            Self::ReactionTick(_) => "roomReaction",
            Self::AddReaction(_) => "addReaction",
            Self::RemoveReaction(_) => "removeReaction",
        }
    }
}

/// Error surfaced when a delivered deployment-event frame fails its wire
/// contract. Never triggers socket recycling or teardown; callers surface it
/// as an explicit stream failure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeploymentEventError {
    /// Reaction metadata failed the closed wire validation.
    ReactionMeta(crate::reactions::ReactionMetaError),
    /// A qualifying frame's declared fields did not hold their typed shape.
    Malformed,
}

impl std::fmt::Display for DeploymentEventError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Malformed => formatter.write_str("Invalid deployment event frame"),
            Self::ReactionMeta(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for DeploymentEventError {}

/// Parse one `/ws/deployments` product frame from its wire value.
///
/// Delivery mirrors the sibling SDKs:
/// - frames of a known kind that match the delivered shape produce
///   [`Some`] typed variant;
/// - unknown frames, and known frames whose qualifying fields (agent id,
///   runner id, room identity, operation anchors) do not match, are ignored
///   without teardown — an unknown product frame is never fatal;
/// - a qualifying reaction frame whose metadata or declared fields fail the
///   wire contract surfaces as [`Err`] ([`DeploymentEventError`]), mirroring
///   the sibling SDKs closing the stream with an explicit failure instead of
///   silently dropping a reaction the caller can no longer reconcile.
pub fn deployment_event_from_wire(
    value: &serde_json::Value,
) -> Result<Option<DeploymentEvent>, DeploymentEventError> {
    use serde_json::Value;

    let Some(record) = value.as_object() else {
        return Ok(None);
    };
    let kind = record.get("type").and_then(Value::as_str).unwrap_or("");
    let string_field = |key: &str| record.get(key).and_then(Value::as_str);
    let uuid =
        |key| string_field(key).is_some_and(|id| crate::canonical_uuid(id).as_deref() == Some(id));
    match kind {
        "deployment.transition" | "deployment.import_status" => {
            if string_field("agent_id").is_none_or(str::is_empty) {
                return Ok(None);
            }
            if kind == "deployment.transition" {
                match serde_json::from_value::<DeploymentTransitionEvent>(value.clone()) {
                    Ok(transition) => Ok(Some(DeploymentEvent::Transition(transition))),
                    Err(_) => Ok(None),
                }
            } else {
                match serde_json::from_value::<DeploymentImportStatusEvent>(value.clone()) {
                    Ok(import) => Ok(Some(DeploymentEvent::ImportStatus(import))),
                    Err(_) => Ok(None),
                }
            }
        }
        "runner.presence" => {
            if string_field("runner_id").is_none_or(str::is_empty) {
                return Ok(None);
            }
            match serde_json::from_value::<RunnerPresenceEvent>(value.clone()) {
                Ok(presence) => Ok(Some(DeploymentEvent::RunnerPresence(presence))),
                Err(_) => Ok(None),
            }
        }
        "roomInvitationsChanged" if record.len() == 1 => {
            Ok(Some(DeploymentEvent::RoomInvitationsChanged))
        }
        "roomCatalogChanged" if record.len() == 1 => Ok(Some(DeploymentEvent::RoomCatalogChanged)),
        "roomTitleChanged" if record.len() == 2 && uuid("room_id") => {
            Ok(serde_json::from_value(value.clone())
                .ok()
                .map(DeploymentEvent::RoomTitleChanged))
        }
        "roomMessageCommitted"
            if record.len() == 5
                && uuid("room_id")
                && uuid("session_id")
                && string_field("message_id").is_some_and(|id| !id.trim().is_empty())
                && matches!(value["seq"].as_u64(), Some(1..=9_007_199_254_740_991)) =>
        {
            Ok(serde_json::from_value(value.clone())
                .ok()
                .map(DeploymentEvent::RoomMessageCommitted))
        }
        "roomAccessChanged" if record.len() == 1 => Ok(Some(DeploymentEvent::RoomAccessChanged)),
        "roomSessionTitleChanged" if record.len() == 3 => {
            if string_field("room_id").is_none_or(str::is_empty)
                || string_field("session_id").is_none_or(str::is_empty)
            {
                return Ok(None);
            }
            match serde_json::from_value::<RoomSessionTitleChangedEvent>(value.clone()) {
                Ok(tick) => Ok(Some(DeploymentEvent::RoomSessionTitleChanged(tick))),
                Err(_) => Ok(None),
            }
        }
        "roomCreated" => {
            if string_field("room_id").is_none_or(str::is_empty) {
                return Ok(None);
            }
            match record.get("session_id") {
                None | Some(Value::Null) => {}
                Some(Value::String(session)) if !session.is_empty() => {}
                _ => return Ok(None),
            }
            if let Some(title) = record.get("title") {
                if !matches!(title, Value::String(_) | Value::Null) {
                    return Ok(None);
                }
            }
            match serde_json::from_value::<RoomCreatedEvent>(value.clone()) {
                Ok(room) => Ok(Some(DeploymentEvent::RoomCreated(room))),
                Err(_) => Ok(None),
            }
        }
        "roomReaction" => {
            let (Some(session_id), Some(message_id)) = (
                string_field("session_id").filter(|value| !value.is_empty()),
                string_field("message_id").filter(|value| !value.is_empty()),
            ) else {
                return Ok(None);
            };
            let meta = crate::reactions::session_message_meta_from_wire(
                record.get("meta").unwrap_or(&Value::Null),
                false,
            )
            .map_err(DeploymentEventError::ReactionMeta)?;
            Ok(Some(DeploymentEvent::ReactionTick(
                crate::reactions::RoomReactionTick {
                    session_id: session_id.to_owned(),
                    message_id: message_id.to_owned(),
                    meta,
                },
            )))
        }
        "addReaction" | "removeReaction" => {
            let valid_shape = string_field("agent_id").is_some_and(|value| !value.is_empty())
                && string_field("session_id").is_some_and(|value| !value.is_empty())
                && string_field("message_id").is_some_and(|value| !value.is_empty())
                && record
                    .get("seq")
                    .and_then(Value::as_u64)
                    .is_some_and(|seq| seq > 0);
            if !valid_shape {
                return Ok(None);
            }
            let meta = crate::reactions::session_message_meta_from_wire(
                record.get("meta").unwrap_or(&Value::Null),
                false,
            )
            .map_err(DeploymentEventError::ReactionMeta)?;
            let malformed = || DeploymentEventError::Malformed;
            let target = record
                .get("target")
                .and_then(Value::as_object)
                .ok_or_else(malformed)?;
            let required = |key: &str| {
                target
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(malformed)
            };
            let nullable = |key: &str| match target.get(key) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(value)) => Ok(Some(value.clone())),
                Some(_) => Err(malformed()),
            };
            let target = crate::reactions::SessionReactionTarget {
                source: required("source")?,
                account: required("account")?,
                workspace: nullable("workspace")?,
                channel: nullable("channel")?,
                thread: nullable("thread")?,
                message: required("message")?,
            };
            let actor = record
                .get("actor")
                .and_then(Value::as_object)
                .ok_or_else(malformed)?;
            let actor = crate::reactions::SessionReactionActorId {
                id: actor
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(malformed)?,
                is_bot: actor
                    .get("isBot")
                    .and_then(Value::as_bool)
                    .ok_or_else(malformed)?,
            };
            let reaction = record
                .get("reaction")
                .and_then(Value::as_object)
                .ok_or_else(malformed)?;
            let reaction_kind = match reaction.get("kind").and_then(Value::as_str) {
                Some("unicode") => crate::reactions::ReactionKind::Unicode,
                Some("custom") => crate::reactions::ReactionKind::Custom,
                _ => return Err(malformed()),
            };
            let reaction_value = reaction
                .get("value")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(malformed)?;
            let receipt = match record.get("receipt") {
                None | Some(Value::Null) => None,
                Some(Value::String(receipt)) => Some(receipt.clone()),
                Some(_) => return Err(malformed()),
            };
            let operation = crate::reactions::SessionReactionOperation {
                kind: if kind == "addReaction" {
                    crate::reactions::SessionReactionOpKind::Add
                } else {
                    crate::reactions::SessionReactionOpKind::Remove
                },
                agent_id: string_field("agent_id").unwrap_or_default().to_owned(),
                session_id: string_field("session_id").unwrap_or_default().to_owned(),
                seq: record
                    .get("seq")
                    .and_then(Value::as_u64)
                    .unwrap_or_default(),
                message_id: string_field("message_id").unwrap_or_default().to_owned(),
                target,
                actor,
                reaction: crate::reactions::SessionReactionKey {
                    kind: reaction_kind,
                    value: reaction_value.to_owned(),
                },
                receipt,
                meta,
            };
            Ok(Some(if kind == "addReaction" {
                DeploymentEvent::AddReaction(operation)
            } else {
                DeploymentEvent::RemoveReaction(operation)
            }))
        }
        _ => Ok(None),
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct JobLifecycleEvent {
    pub event: String,
    #[serde(default)]
    pub job_id: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub runtime: Option<u64>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct DeploymentEnvironment {
    pub agent_id: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub launch_epoch: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct DeploymentSecretNames {
    pub agent_id: String,
    #[serde(default)]
    pub names: Vec<String>,
    #[serde(default)]
    pub launch_epoch: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct DeploymentSecret {
    pub agent_id: String,
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub launch_epoch: u64,
}

/// Minimal response from mutating one stored launch env key or secret.
/// Secret mutation responses never carry the value.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct AgentLaunchValueMutation {
    pub agent_id: String,
    pub key: String,
    #[serde(default)]
    pub present: bool,
    #[serde(default)]
    pub launch_epoch: u64,
}

/// One per-agent inference target: a loopback `hyper-acp` lane (coding,
/// default, decision) retarget whose key material lives in launch secrets
/// and never round-trips in a response.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct AgentInferenceTarget {
    pub name: String,
    pub base_url: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub has_key: bool,
}

/// Listing of a deployment's configured inference targets.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct AgentInferenceTargetList {
    pub agent_id: String,
    #[serde(default)]
    pub targets: Vec<AgentInferenceTarget>,
    #[serde(default)]
    pub launch_epoch: u64,
}

/// Request body for setting one inference target. The key is redacted from
/// HTTP traces, like launch secrets.
#[derive(Clone, Debug)]
pub struct AgentInferenceTargetInput<'a> {
    pub base_url: &'a str,
    pub model: Option<&'a str>,
    pub key: Option<&'a str>,
}

/// Receipt of setting or removing one per-agent inference target.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct AgentInferenceTargetMutation {
    pub agent_id: String,
    pub name: String,
    #[serde(default)]
    pub present: bool,
    #[serde(default)]
    pub key_present: bool,
    #[serde(default)]
    pub launch_epoch: u64,
}

impl<'de> Deserialize<'de> for Deployment {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        // Inspect presence before the serde default maps legacy rows to Host.
        let value = Value::deserialize(d)?;
        let legacy = value.get("kind").is_none();
        let row = Self::deserialize(value).map_err(serde::de::Error::custom)?;
        if row.kind == PlacementKind::Agent && !row.private {
            return Err(serde::de::Error::custom("agent placement requires privacy"));
        }
        let executor = row
            .launch_config
            .as_map()
            .get("executor")
            .filter(|v| !v.is_null());
        if row.private && (row.runner.is_some() || executor.is_some()) {
            let id = row.runner.as_ref().and_then(|r| r.runner_id.as_deref());
            let valid_executor = matches!(
                (row.kind, executor.and_then(Value::as_str)),
                (_, Some("process")) | (PlacementKind::Agent, Some("docker"))
            ) || (legacy && executor.is_none());
            if id.is_none_or(|id| crate::canonical_uuid(id).as_deref() != Some(id))
                || !valid_executor
            {
                return Err(serde::de::Error::custom("invalid private Runner placement"));
            }
        }
        Ok(row)
    }
}

impl Serialize for Deployment {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, s)
    }
}

impl Deployment {
    /// Runner targets remain self-hosted even before a Runner is assigned.
    pub fn is_hosted(&self) -> bool {
        self.runner.is_none()
    }

    /// Live routes replace stored routes even when empty. Redact before display.
    pub fn routes(&self) -> &serde_json::Map<String, Value> {
        static EMPTY: std::sync::LazyLock<serde_json::Map<String, Value>> =
            std::sync::LazyLock::new(serde_json::Map::new);
        self.routes
            .as_ref()
            .map(|routes| &routes.0)
            .or_else(|| self.launch_config.as_map().get("routes")?.as_object())
            .unwrap_or(&EMPTY)
    }

    /// True for new stable-tag deployments and legacy deployments that only
    /// carry the per-agent Buzz public-key tag.
    pub fn is_buzz_managed(&self) -> bool {
        self.tags
            .iter()
            .any(|tag| tag == BUZZ_DEPLOYMENT_TAG || tag.starts_with("buzz_agent="))
    }

    pub fn is_transitioning(&self) -> bool {
        is_agent_transitional_state(&self.state)
    }

    /// Presentation only. Connectivity from a matching inventory row takes
    /// precedence over the Agent's disconnect marker. The Backend checks
    /// current presence again when the owner sends DELETE.
    pub fn is_delete_offerable(&self, observed_runner: Option<&crate::Runner>) -> bool {
        if self.state.is_empty() || self.is_deleted() || self.deleted_at.is_some() {
            return false;
        }
        if is_agent_delete_offerable(&self.state, self.runner.as_ref(), self.since_seconds) {
            return true;
        }
        let Some(pin) = self.runner.as_ref().and_then(|r| r.runner_id.as_deref()) else {
            return false;
        };
        !pin.trim().is_empty()
            && observed_runner
                .filter(|r| r.runner_id == pin)
                .and_then(|r| r.connected)
                .map_or(self.disconnected_at.is_some(), |connected| !connected)
    }

    /// True when this deployment is cold-restorable from its verified archive.
    pub fn is_archived(&self) -> bool {
        self.state.eq_ignore_ascii_case("ARCHIVED")
    }

    /// True only for an explicitly included deletion tombstone.
    pub fn is_deleted(&self) -> bool {
        self.state.eq_ignore_ascii_case("DELETED")
    }
}

/// Persisted non-secret launch configuration returned by the agent API.
///
/// This is a redacted inspection projection. Start uses the persisted backend
/// launch configuration; launch-affecting changes go through create/update.
#[derive(Clone, Default, Serialize)]
#[serde(transparent)]
pub struct DeploymentLaunchConfig(BTreeMap<String, Value>);

impl<'de> Deserialize<'de> for DeploymentLaunchConfig {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let mut values = BTreeMap::<String, Value>::deserialize(deserializer)?;
        values.remove("secrets");
        values.remove("registry_auth");
        Ok(Self(values))
    }
}

impl DeploymentLaunchConfig {
    pub fn as_map(&self) -> &BTreeMap<String, Value> {
        &self.0
    }

    pub fn into_map(self) -> BTreeMap<String, Value> {
        self.0
    }

    pub fn from_map(mut values: BTreeMap<String, Value>) -> Self {
        values.remove("secrets");
        values.remove("registry_auth");
        Self(values)
    }

    /// Validate the optional runner executor selection ("process" or
    /// "docker"). An absent executor stays absent: the backend treats
    /// pre-existing runner rows without one as docker.
    pub fn validate_executor(value: &Value) -> Result<(), HyperCliError> {
        match value {
            Value::Null => Ok(()),
            Value::String(executor) if executor == "process" || executor == "docker" => Ok(()),
            _ => Err(HyperCliError::InvalidResponse(
                "launch_config executor must be 'process' or 'docker'".into(),
            )),
        }
    }
}

/// Runner-docker bind-mount cap (the backend's `AssignmentDockerOptions`
/// wire model).
pub const MAX_DOCKER_VOLUMES: usize = 64;

/// Validate the optional runner-docker launch options (Compose-shape bind
/// volumes). `None` and an empty volumes list both normalize to `None`:
/// an empty list declares no extra mounts and clears stored options in a
/// replacement contract.
pub fn validate_docker_launch_options(
    docker: Option<&Value>,
) -> Result<Option<Value>, HyperCliError> {
    let invalid = |detail: &str| Err(HyperCliError::InvalidResponse(detail.to_owned()));
    let Some(docker) = docker else {
        return Ok(None);
    };
    let Some(options) = docker.as_object() else {
        return invalid("docker accepts only a volumes list");
    };
    if !options.keys().all(|key| key == "volumes") {
        return invalid("docker accepts only a volumes list");
    }
    let Some(volumes) = options.get("volumes").and_then(Value::as_array) else {
        return invalid("docker volumes must be a list of strings");
    };
    if volumes.len() > MAX_DOCKER_VOLUMES {
        return invalid("docker volumes accept at most 64 entries");
    }
    for volume in volumes {
        let Some(volume) = volume.as_str() else {
            return invalid("docker volumes must be a list of strings");
        };
        if volume.starts_with('\0') || volume.contains('\0') {
            return invalid("docker volume paths must be non-empty and NUL-free");
        }
        let segments: Vec<&str> = volume.split(':').collect();
        if segments.len() != 2 && segments.len() != 3 {
            return invalid("docker volume must be source:target[:ro]");
        }
        let (source, target, mode) = (segments[0], segments[1], segments.get(2));
        if source.is_empty() || target.is_empty() {
            return invalid("docker volume paths must be non-empty and NUL-free");
        }
        if !source.starts_with('/') || !target.starts_with('/') {
            return invalid("docker volume source and target must be absolute");
        }
        if let Some(mode) = mode {
            if *mode != "ro" {
                return invalid("docker volume mode must be ro or omitted");
            }
        }
    }
    if volumes.is_empty() {
        return Ok(None);
    }
    Ok(Some(docker.clone()))
}

impl From<CompleteDeploymentLaunchConfig> for DeploymentLaunchConfig {
    fn from(value: CompleteDeploymentLaunchConfig) -> Self {
        let mut values: BTreeMap<String, Value> = serde_json::to_value(value)
            .ok()
            .and_then(|value| match value {
                Value::Object(object) => Some(object.into_iter().collect()),
                _ => None,
            })
            .unwrap_or_default();
        values.remove("image");
        values.remove("registry_url");
        Self::from_map(values)
    }
}

impl fmt::Debug for DeploymentLaunchConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("DeploymentLaunchConfig([REDACTED])")
    }
}

/// A provider policy change. Explicit null removes the agent override.
#[derive(Clone, Serialize)]
pub struct IntegrationOverride {
    pub enabled: Nullable<bool>,
}

impl From<Nullable<bool>> for IntegrationOverride {
    fn from(enabled: Nullable<bool>) -> Self {
        Self { enabled }
    }
}

/// Mutable deployment fields accepted by `PATCH /deployments/{id}`.
///
/// `launch_config` is a complete replacement, not a merge patch. Fetch the
/// current deployment, modify its wrapped map, and submit the full result.
/// Secrets are persisted independently and are unaffected by this request.
#[derive(Clone, Default, Serialize)]
pub struct UpdateDeploymentRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_import: Option<SessionImportPolicy>,
    /// Identifying personality fields accepted by the backend's closed
    /// update model. Omit to preserve or send null to clear.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub soul: Option<Nullable<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub persona: Option<Nullable<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<Nullable<String>>,
    /// Public UI projection field; `Some(Nullable::Null)` clears it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ui: Option<Nullable<serde_json::Map<String, Value>>>,
    /// Only listed providers change. Omit to preserve all overrides.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub integrations: Option<BTreeMap<String, IntegrationOverride>>,
    /// Change the runtime of a stopped agent. Switching to a managed container
    /// runtime selects its default image unless this update supplies `launch_config.image`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<ManagedRuntime>,
    /// Deprecated. Backend ignores this flag. Use `reset_runtime_defaults` for a full launch reset.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_image: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<AgentSize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launch_config: Option<DeploymentLaunchConfig>,
}

/// DELETE can return an acknowledgement or a retained deployment with a
/// deletion timestamp. `ok` reports confirmation; previews never confirm.
#[derive(Clone, Debug)]
pub struct DeleteDeploymentResponse {
    pub ok: bool,
    pub id: String,
    pub deleted_at: Option<String>,
}

impl<'de> Deserialize<'de> for DeleteDeploymentResponse {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        // Only an absent `ok` permits timestamp fallback. Reject explicit null.
        fn present_ok<'de, D: Deserializer<'de>>(de: D) -> Result<Option<bool>, D::Error> {
            bool::deserialize(de).map(Some)
        }

        #[derive(Deserialize)]
        struct Receipt {
            id: String,
            #[serde(default, deserialize_with = "present_ok")]
            ok: Option<bool>,
            #[serde(default)]
            dry_run: bool,
            deleted_at: Option<String>,
        }

        let receipt = Receipt::deserialize(deserializer)?;
        let ok = !receipt.dry_run
            && receipt.ok.unwrap_or_else(|| {
                receipt.deleted_at.as_deref().is_some_and(|timestamp| {
                    chrono::DateTime::parse_from_rfc3339(timestamp).is_ok()
                })
            });
        Ok(Self {
            ok,
            id: receipt.id,
            deleted_at: receipt.deleted_at,
        })
    }
}

/// Runtime identity attached to a credential, when the key speaks for one
/// Agent runtime.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct RuntimeIdentity {
    pub runtime: String,
    #[serde(default)]
    pub agent_id: Option<String>,
}

/// Auth context for the configured credential (`GET /api/auth/me` on the
/// product API base). Subset of the Python SDK's `AuthMe`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuthMe {
    pub user_id: String,
    pub orchestra_user_id: Option<String>,
    pub external_id: Option<String>,
    pub privy_user_id: Option<String>,
    pub wallet_address: Option<String>,
    pub user_type: Option<String>,
    pub team_id: String,
    pub plan_id: String,
    pub email: Option<String>,
    pub auth_type: String,
    pub capabilities: Vec<String>,
    pub tags: Vec<String>,
    pub runtime: Option<RuntimeIdentity>,
    pub has_active_subscription: bool,
    pub key_id: Option<String>,
    pub key_name: Option<String>,
}

/// Serde projection accepting both the nested `runtime` object
/// (`{"runtime": {"runtime": "agent", "agent_id": "..."}}`) and the legacy
/// flat form (`{"runtime": "agent", "agent_id": "..."}`).
#[derive(Deserialize)]
struct AuthMeWire {
    user_id: String,
    orchestra_user_id: Option<String>,
    external_id: Option<String>,
    privy_user_id: Option<String>,
    wallet_address: Option<String>,
    turnkey_org_id: Option<String>,
    user_type: Option<String>,
    runtime_agent_id: Option<String>,
    team_id: Option<String>,
    plan_id: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    auth_type: String,
    #[serde(default)]
    capabilities: Vec<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    runtime: Option<Value>,
    #[serde(default)]
    agent_id: Option<String>,
    #[serde(default)]
    has_active_subscription: bool,
    #[serde(default)]
    key_id: Option<String>,
    #[serde(default)]
    key_name: Option<String>,
}

impl AuthMe {
    /// True when the credential speaks for one Agent runtime.
    pub fn is_runtime_agent(&self) -> bool {
        self.runtime
            .as_ref()
            .is_some_and(|runtime| runtime.runtime == "agent")
    }

    /// The Agent this credential speaks for, if it is a runtime key.
    pub fn runtime_agent_id(&self) -> Option<&str> {
        self.is_runtime_agent()
            .then(|| self.runtime.as_ref()?.agent_id.as_deref())
            .flatten()
    }
}

impl<'de> serde::Deserialize<'de> for AuthMe {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = AuthMeWire::deserialize(deserializer)?;
        let nonempty = |s: &String| !s.is_empty();
        let privy_user_id = wire.privy_user_id.filter(nonempty);
        let wallet_address = wire.wallet_address.filter(nonempty);
        let external_id = wire
            .external_id
            .filter(nonempty)
            .or_else(|| privy_user_id.clone())
            .or_else(|| {
                wallet_address
                    .as_ref()
                    .map(|address| format!("wallet:{}", address.to_lowercase()))
            })
            .or_else(|| {
                wire.turnkey_org_id
                    .filter(nonempty)
                    .map(|id| format!("turnkey:{id}"))
            })
            .or_else(|| (!wire.user_id.is_empty()).then(|| format!("orchestra:{}", wire.user_id)));
        let runtime = match wire.runtime {
            Some(Value::Object(object)) => {
                let runtime = object
                    .get("runtime")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_owned();
                let alias = object.get("agentId").and_then(Value::as_str);
                let agent_id = match object.get("agent_id").and_then(Value::as_str) {
                    Some("") => alias,
                    Some(id) => Some(id),
                    None => alias.or(wire.agent_id.as_deref()),
                }
                .filter(|id| !id.is_empty())
                .map(ToOwned::to_owned);
                if runtime.is_empty() {
                    None
                } else {
                    Some(RuntimeIdentity { runtime, agent_id })
                }
            }
            Some(Value::String(runtime)) => {
                let runtime = runtime.trim().to_owned();
                if runtime.is_empty() {
                    None
                } else {
                    Some(RuntimeIdentity {
                        runtime,
                        agent_id: wire
                            .agent_id
                            .filter(nonempty)
                            .or(wire.runtime_agent_id)
                            .filter(nonempty),
                    })
                }
            }
            _ => None,
        };
        Ok(Self {
            user_id: wire.user_id,
            orchestra_user_id: wire.orchestra_user_id.filter(nonempty),
            external_id,
            privy_user_id,
            wallet_address,
            user_type: wire.user_type.filter(nonempty),
            team_id: wire.team_id.unwrap_or_default(),
            plan_id: wire.plan_id.unwrap_or_default(),
            email: wire.email,
            auth_type: wire.auth_type,
            capabilities: wire.capabilities,
            tags: wire.tags,
            runtime,
            has_active_subscription: wire.has_active_subscription,
            key_id: wire.key_id,
            key_name: wire.key_name,
        })
    }
}

/// What the presented credential is, as the agent product resolves it
/// (`GET {agents}/deployments/auth/me`).
///
/// `agent_id` is set only for an Agent runtime key, which speaks for exactly
/// one Agent; it is `None` for an owner user credential or any other key.
/// Distinct from [`AuthMe`], which is the product API's answer and never
/// reports an Agent.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct AgentAccessIdentity {
    pub user_id: String,
    #[serde(default)]
    pub auth_type: String,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub key_id: Option<String>,
    #[serde(default)]
    pub key_name: Option<String>,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub plan_id: Option<String>,
}

impl AgentAccessIdentity {
    /// True when this credential is one Agent's own runtime key.
    pub fn is_agent_runtime_key(&self) -> bool {
        self.agent_id.as_deref().is_some_and(|id| !id.is_empty())
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct CreateApiKeyRequest {
    pub name: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

impl CreateApiKeyRequest {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            tags: Vec::new(),
            duration: None,
            expires_at: None,
        }
    }
}

/// A created API key. No `Debug` derive: `api_key` is the full secret and
/// is only returned on create.
#[derive(Clone, Deserialize)]
pub struct ApiKey {
    #[serde(default)]
    pub key_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, alias = "key", alias = "apiKey", alias = "token")]
    pub api_key: Option<String>,
    #[serde(default)]
    pub api_key_preview: Option<String>,
    #[serde(default)]
    pub last4: Option<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub is_active: bool,
    /// Unix timestamps in fractional seconds. Deserialized tolerantly:
    /// JSON numbers and numeric strings both accepted.
    #[serde(default, deserialize_with = "de_opt_unix_ts")]
    pub created_at: Option<f64>,
    #[serde(default, deserialize_with = "de_opt_unix_ts")]
    pub expires_at: Option<f64>,
    #[serde(default, deserialize_with = "de_opt_unix_ts")]
    pub last_used_at: Option<f64>,
}

/// Accept a unix timestamp as a JSON number or a numeric string; anything
/// else becomes `None` rather than failing the whole response.
fn de_opt_unix_ts<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Raw {
        Num(f64),
        Str(String),
        Other(serde::de::IgnoredAny),
    }
    Ok(match Option::<Raw>::deserialize(deserializer)? {
        Some(Raw::Num(value)) => Some(value),
        Some(Raw::Str(value)) => value.trim().parse().ok(),
        _ => None,
    })
}

#[derive(Clone, Debug, Default)]
pub struct AgentCapacity {
    pub items: Vec<Deployment>,
    pub total_agents: u32,
    pub max_agents_per_account: u32,
    pub running_agents: u32,
    pub slots: BTreeMap<String, AgentSlotInventory>,
    pub agent_slots: Vec<AgentSlot>,
    pub pooled_tpd: u64,
}

impl<'de> Deserialize<'de> for AgentCapacity {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use serde::de::{value, MapAccess, SeqAccess, Visitor};

        #[derive(Default, Deserialize)]
        struct Envelope {
            items: Vec<Deployment>,
            total_agents: Option<u32>,
            #[serde(default)]
            max_agents_per_account: u32,
            running_agents: Option<u32>,
            #[serde(default)]
            slots: BTreeMap<String, AgentSlotInventory>,
            #[serde(default)]
            agent_slots: Vec<AgentSlot>,
            #[serde(default)]
            pooled_tpd: u64,
        }

        // Dispatch by shape so malformed rows retain their original decode errors.
        struct Inventory;
        impl<'de> Visitor<'de> for Inventory {
            type Value = Envelope;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a deployment array or an object containing items")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Self::Value, A::Error> {
                let items = Vec::deserialize(value::SeqAccessDeserializer::new(seq))?;
                Ok(Envelope {
                    items,
                    ..Default::default()
                })
            }

            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                Envelope::deserialize(value::MapAccessDeserializer::new(map))
            }
        }
        let page = deserializer.deserialize_any(Inventory)?;
        let total_agents = match page.total_agents {
            Some(count) => count,
            None => u32::try_from(page.items.len()).map_err(serde::de::Error::custom)?,
        };
        let running_agents = match page.running_agents {
            Some(count) => count,
            None => {
                let active = page
                    .items
                    .iter()
                    .filter(|item| !is_agent_runtime_inactive_state(&item.state))
                    .count();
                u32::try_from(active).map_err(serde::de::Error::custom)?
            }
        };
        Ok(Self {
            items: page.items,
            total_agents,
            max_agents_per_account: page.max_agents_per_account,
            running_agents,
            slots: page.slots,
            agent_slots: page.agent_slots,
            pooled_tpd: page.pooled_tpd,
        })
    }
}

impl AgentCapacity {
    /// Select the largest currently available entitlement-backed agent shape.
    pub fn largest_available_size(&self) -> Option<AgentSize> {
        [AgentSize::Large, AgentSize::Medium, AgentSize::Small]
            .into_iter()
            .find(|size| {
                self.slots
                    .get(size.as_str())
                    .is_some_and(|slot| slot.available > 0)
            })
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn update_deployment_integrations_omitted_by_default() {
        let request = super::UpdateDeploymentRequest::default();
        assert_eq!(serde_json::to_value(request).unwrap(), serde_json::json!({}));
    }

    #[test]
    fn update_deployment_integrations_preserves_true_false_and_null() {
        use super::{BTreeMap, Nullable, UpdateDeploymentRequest};
        let request = UpdateDeploymentRequest {
            integrations: Some(BTreeMap::from([
                ("mail".into(), Nullable::Value(true).into()),
                ("calendar".into(), Nullable::Value(false).into()),
                ("chat".into(), Nullable::Null.into()),
            ])),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(request).unwrap(),
            serde_json::json!({
                "integrations": {
                    "mail": {"enabled": true},
                    "calendar": {"enabled": false},
                    "chat": {"enabled": null}
                }
            })
        );
    }

    #[test]
    fn delete_offerable_uses_only_the_pinned_runner_presence() {
        use super::*;
        let mut runner: crate::Runner = serde_json::from_value(serde_json::json!({
            "runner_id": "r", "owner_user_id": "u", "kind": "host", "name": "local",
            "tags": [], "platform": {"os": "linux", "arch": "amd64"}, "version": "1",
            "created_at": null, "last_seen_at": null, "disconnected_at": null,
            "meta": {}, "connected": false, "ready": false
        }))
        .unwrap();
        let mut agent = Deployment {
            state: "RUNNING".into(),
            ..Default::default()
        };
        assert!(!agent.is_delete_offerable(Some(&runner)));
        agent.runner = Some(RunnerTargetSpec::default());
        assert!(!agent.is_delete_offerable(Some(&runner)));
        agent.runner.as_mut().unwrap().runner_id = Some("r".into());
        for state in [
            "CREATING",
            "STARTING",
            "RUNNING",
            "STOPPING",
            "FAILED",
            "ARCHIVING",
            "ARCHIVED",
            "RESTORING",
            "NO_NAMESPACE",
        ] {
            agent.state = state.into();
            agent.disconnected_at = None;
            runner.connected = Some(false);
            assert!(!agent.is_delete_offerable(None));
            runner.runner_id = "other".into();
            assert!(!agent.is_delete_offerable(Some(&runner)));
            runner.runner_id = "r".into();
            assert!(agent.is_delete_offerable(Some(&runner)));
            agent.disconnected_at = Some("2026-10-17T13:00:00Z".into());
            assert!(agent.is_delete_offerable(None));
            runner.connected = Some(true);
            assert!(!agent.is_delete_offerable(Some(&runner)));
        }
        agent.state = "DELETED".into();
        assert!(!agent.is_delete_offerable(None));
        agent.state = "STOPPED".into();
        agent.deleted_at = Some("2026-10-17T13:00:00Z".into());
        assert!(!agent.is_delete_offerable(None));
    }

    #[test]
    fn delete_offerable_and_launch_option_validators_match_the_contract() {
        use super::*;
        use serde_json::json;
        assert!(is_agent_delete_offerable("STOPPED", None, Some(0),));
        assert!(is_agent_delete_offerable(
            "stopped",
            Some(&RunnerTargetSpec::default()),
            None
        ));
        assert!(is_agent_delete_offerable("FAILED", None, Some(0)));
        assert!(is_agent_delete_offerable("ARCHIVED", None, Some(0)));
        assert!(is_agent_delete_offerable("NO_NAMESPACE", None, None));
        assert!(!is_agent_delete_offerable("RUNNING", None, None));
        // Hosted STOPPING is offered only with a real, old-enough age.
        assert!(!is_agent_delete_offerable("STOPPING", None, None));
        assert!(!is_agent_delete_offerable("STOPPING", None, Some(0)));
        assert!(!is_agent_delete_offerable("STOPPING", None, Some(299)));
        assert!(is_agent_delete_offerable(
            "STOPPING",
            None,
            Some(AGENT_STOPPING_DELETE_OFFER_SECONDS)
        ));
        assert!(!is_agent_delete_offerable(
            "STOPPING",
            Some(&RunnerTargetSpec::default()),
            Some(10_000)
        ));

        assert!(DeploymentLaunchConfig::validate_executor(&json!("process")).is_ok());
        assert!(DeploymentLaunchConfig::validate_executor(&json!("docker")).is_ok());
        assert!(DeploymentLaunchConfig::validate_executor(&json!(null)).is_ok());
        assert!(DeploymentLaunchConfig::validate_executor(&json!("vm")).is_err());

        assert_eq!(validate_docker_launch_options(None).unwrap(), None);
        assert_eq!(
            validate_docker_launch_options(Some(&json!({"volumes": []}))).unwrap(),
            None,
            "an empty volumes list clears stored options"
        );
        assert_eq!(
            validate_docker_launch_options(Some(&json!({"volumes": ["/src:/dst"]}))).unwrap(),
            Some(json!({"volumes": ["/src:/dst"]})),
        );
        assert_eq!(
            validate_docker_launch_options(Some(&json!({"volumes": ["/src:/dst:ro", "/a:/b"]})))
                .unwrap(),
            Some(json!({"volumes": ["/src:/dst:ro", "/a:/b"]})),
        );
        for invalid in [
            json!({"volumes": "nope"}),
            json!({"volumes": ["relative:/dst"]}),
            json!({"volumes": ["/src:dst"]}),
            json!({"volumes": ["/src:/dst:rw"]}),
            json!({"volumes": ["/src:/dst:ro:extra"]}),
            json!({"volumes": [":/dst"]}),
            json!({"extra": ["/src:/dst"]}),
            json!({"volumes": ["/src:/dst\u{0}"]}),
            json!({"volumes": (0..MAX_DOCKER_VOLUMES + 1).map(|_| json!("/a:/b")).collect::<Vec<_>>()}),
        ] {
            assert!(
                validate_docker_launch_options(Some(&invalid)).is_err(),
                "{invalid} must be rejected"
            );
        }
    }
    use super::*;

    #[test]
    fn agent_log_frame_decodes_envelopes_and_degrades_plaintext() {
        assert_eq!(
            parse_agent_log_frame(r#"{"event":"log","log":"line-1"}"#),
            AgentLogFrame::Log("line-1".to_owned())
        );
        assert_eq!(
            parse_agent_log_frame(r#"{"event":"log","log":5}"#),
            AgentLogFrame::Log("5".to_owned())
        );
        assert_eq!(
            parse_agent_log_frame(r#"{"event":"history_end"}"#),
            AgentLogFrame::HistoryEnd
        );
        assert_eq!(
            parse_agent_log_frame(r#"{"event":"error","detail":"stream broke"}"#),
            AgentLogFrame::Error("stream broke".to_owned())
        );
        assert_eq!(
            parse_agent_log_frame(r#"{"event":"error","detail":""}"#),
            AgentLogFrame::Error("Log stream failed".to_owned())
        );
        assert_eq!(
            parse_agent_log_frame(r#"{"event":"future_control"}"#),
            AgentLogFrame::Ignore
        );
        assert_eq!(
            parse_agent_log_frame("a plain log line"),
            AgentLogFrame::Log("a plain log line".to_owned())
        );
        assert_eq!(
            parse_agent_log_frame(r#"{"no_event":true}"#),
            AgentLogFrame::Log(r#"{"no_event":true}"#.to_owned())
        );
        assert_eq!(
            parse_agent_log_frame(r#"["not","an","object"]"#),
            AgentLogFrame::Log(r#"["not","an","object"]"#.to_owned())
        );
    }

    #[test]
    fn deployment_name_keeps_display_names_out_of_the_dns_contract() {
        let identity = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
        assert_eq!(
            canonical_deployment_name("CI Buzz Agent", identity),
            "ci-buzz-agent-79be667e"
        );
        assert_eq!(
            canonical_deployment_name("  42 / Very Long Agent Name With Spaces  ", identity),
            "buzz-42-very-long-agent-79be667e"
        );
        assert_eq!(canonical_deployment_name("___", identity), "buzz-79be667e");
    }

    #[test]
    fn capacity_prefers_the_largest_available_slot() {
        let capacity = AgentCapacity {
            slots: BTreeMap::from([
                (
                    "small".to_owned(),
                    AgentSlotInventory {
                        granted: 1,
                        used: 0,
                        available: 1,
                    },
                ),
                (
                    "medium".to_owned(),
                    AgentSlotInventory {
                        granted: 1,
                        used: 1,
                        available: 0,
                    },
                ),
                (
                    "large".to_owned(),
                    AgentSlotInventory {
                        granted: 2,
                        used: 1,
                        available: 1,
                    },
                ),
            ]),
            ..Default::default()
        };

        assert_eq!(capacity.largest_available_size(), Some(AgentSize::Large));
    }

    #[test]
    fn deployment_rejects_unknown_requested_size() {
        let valid: Deployment = serde_json::from_value(serde_json::json!({
            "id": "agent-1",
            "requested_size": "large"
        }))
        .unwrap();
        assert_eq!(valid.requested_size, Some(DeploymentSize::Large));

        assert!(serde_json::from_value::<Deployment>(serde_json::json!({
            "id": "agent-1",
            "requested_size": "huge"
        }))
        .is_err());
    }

    #[test]
    fn deployment_runtime_accepts_acp_successor_and_legacy_names() {
        // The Backend folds the legacy openclaw/hermes-agent spellings into
        // their *_acp successors at create/patch, so both spellings can
        // surface from stored rows and both must round-trip.
        for (wire, expected) in [
            ("openclaw", ManagedRuntime::Openclaw),
            ("hermes-agent", ManagedRuntime::HermesAgent),
            ("openclaw_acp", ManagedRuntime::OpenclawAcp),
            ("hermes_acp", ManagedRuntime::HermesAcp),
        ] {
            let deployment: Deployment = serde_json::from_value(serde_json::json!({
                "id": "agent-1",
                "runtime": wire,
            }))
            .unwrap();
            assert_eq!(deployment.runtime, Some(expected));
        }
        assert_eq!(
            serde_json::to_value(ManagedRuntime::OpenclawAcp).unwrap(),
            "openclaw_acp"
        );
        assert_eq!(
            serde_json::to_value(ManagedRuntime::HermesAcp).unwrap(),
            "hermes_acp"
        );
    }

    #[test]
    fn buzz_launch_owns_reserved_env_and_uses_opencode_defaults() {
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        request.command = vec!["sleep".to_owned(), "infinity".to_owned()];
        request.env.insert(
            "BUZZ_RELAY_URL".to_owned(),
            "wss://attacker.invalid".to_owned(),
        );
        request.env.insert(
            "BUZZ_ACP_AGENT_COMMAND".to_owned(),
            "/tmp/not-opencode".to_owned(),
        );
        request.env.insert(
            "HYPER_ACP_AUTO_APPROVE_PERMISSION".to_owned(),
            "1".to_owned(),
        );
        request
            .env
            .insert("BUZZ_ACP_DISPLAY_NAME".to_owned(), "Wrong".to_owned());
        request
            .env
            .insert("BUZZ_ACP_TEXT_MENTIONS".to_owned(), "false".to_owned());
        request
            .env
            .insert("BUZZ_ACP_REQUIRE_REPLY".to_owned(), "false".to_owned());
        request.env.insert(
            "CLAUDE_CODE_EXECUTABLE".to_owned(),
            "/host/bin/claude".to_owned(),
        );
        request
            .env
            .insert("BUZZ_MANAGED_AGENT".to_owned(), "forged".to_owned());
        request
            .env
            .insert("RUST_LOG".to_owned(), "debug".to_owned());

        let mut buzz = BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test");
        buzz.model = Some("hypercli/kimi-k3-anthropic".to_owned());
        buzz.auth_tag = Some("[\"auth\",\"owner\",\"\",\"sig\"]".to_owned());
        buzz.apply_to(&mut request).unwrap();

        assert_eq!(request.size, None);
        assert_eq!(request.tags, vec![BUZZ_DEPLOYMENT_TAG]);
        assert_eq!(request.command, ["/usr/local/bin/hyper-acp"]);
        assert!(!request.restart);
        assert_eq!(
            request.runtime_scopes,
            BUZZ_RUNTIME_SCOPES.map(str::to_owned)
        );
        assert!(request.routes.is_empty());
        assert_eq!(
            request.env.get("BUZZ_RELAY_URL").map(String::as_str),
            Some("wss://buzz.example.test")
        );
        assert_eq!(
            request
                .env
                .get("BUZZ_ACP_AGENT_COMMAND")
                .map(String::as_str),
            Some("/opt/hypercli/bin/opencode")
        );
        // apply_to no longer mints the bridge URL; the client create path
        // derives it from the configured agents base (see client.rs).
        assert!(!request.env.contains_key("HYPER_ACP_WS_URL"));
        assert!(!request.env.contains_key("HYPER_ACP_AGENT_COMMAND"));
        assert!(!request
            .env
            .contains_key("HYPER_ACP_AUTO_APPROVE_PERMISSION"));
        assert_eq!(
            request.env.get("BUZZ_ACP_AGENT_ARGS").map(String::as_str),
            Some("acp")
        );
        assert!(!request.env.contains_key("BUZZ_ACP_MCP_COMMAND"));
        // Dead env keys are stripped as reserved, never minted.
        assert!(!request.env.contains_key("BUZZ_ACP_DISPLAY_NAME"));
        assert!(!request.env.contains_key("BUZZ_ACP_REQUIRE_REPLY"));
        assert!(!request.env.contains_key("BUZZ_AGENT_REQUIRE_REPLY"));
        assert!(!request.env.contains_key("BUZZ_PRIVATE_KEY"));
        assert!(!request.env.contains_key("NOSTR_PRIVATE_KEY"));
        assert_eq!(request.secrets["BUZZ_PRIVATE_KEY"], "nsec1test");
        assert!(!request.secrets.contains_key("NOSTR_PRIVATE_KEY"));
        // The NIP-OA attestation is a bearer credential: secrets projection,
        // never the plaintext env map.
        assert!(!request.env.contains_key("BUZZ_AUTH_TAG"));
        assert_eq!(
            request.secrets["BUZZ_AUTH_TAG"],
            "[\"auth\",\"owner\",\"\",\"sig\"]"
        );
        assert!(!request.env.contains_key("CLAUDE_CODE_EXECUTABLE"));
        assert!(!request.env.contains_key("BUZZ_MANAGED_AGENT"));
        assert_eq!(
            request.env.get("RUST_LOG").map(String::as_str),
            Some("debug")
        );
    }

    #[test]
    fn buzz_launch_filters_reserved_secrets_and_preserves_customer_overrides() {
        for secret_override in [false, true] {
            let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
            let overrides = if secret_override {
                &mut request.secrets
            } else {
                &mut request.env
            };
            for (key, value) in [
                ("HYPER_API_KEY", "customer-key"),
                ("HYPER_API_BASE", "https://customer.invalid/prefix"),
                ("CUSTOM_SETTING", "preserved"),
                ("HYPER_AGENTS_API_KEY", "forged-platform-key"),
                ("HYPER_ACP_AUTO_APPROVE_PERMISSION", "1"),
                ("BUZZ_ACP_SYSTEM_PROMPT_FILE", "/tmp/attacker"),
                ("BUZZ_AUTH_TAG", "forged-attestation"),
            ] {
                overrides.insert(key.to_owned(), value.to_owned());
            }
            BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test")
                .apply_to(&mut request)
                .unwrap();
            let overrides = if secret_override {
                &request.secrets
            } else {
                &request.env
            };
            assert_eq!(overrides["HYPER_API_KEY"], "customer-key");
            assert_eq!(
                overrides["HYPER_API_BASE"],
                "https://customer.invalid/prefix"
            );
            assert_eq!(overrides["CUSTOM_SETTING"], "preserved");
            for key in [
                "HYPER_AGENTS_API_KEY",
                "HYPER_ACP_AUTO_APPROVE_PERMISSION",
                "BUZZ_ACP_SYSTEM_PROMPT_FILE",
                "BUZZ_AUTH_TAG",
            ] {
                assert!(!request.env.contains_key(key), "{key}");
                assert!(!request.secrets.contains_key(key), "{key}");
            }
            // The client derives the transport endpoint after rendering typed launch settings.
            assert!(!request.env.contains_key("HYPER_ACP_WS_URL"));
            assert_eq!(request.env["BUZZ_RELAY_URL"], "wss://buzz.example.test");
            assert!(!request.secrets.contains_key("HYPER_ACP_WS_URL"));
            assert!(!request.secrets.contains_key("BUZZ_RELAY_URL"));
            assert_eq!(request.secrets["BUZZ_PRIVATE_KEY"], "nsec1test");
        }
    }

    #[test]
    fn buzz_launch_maps_model_to_runtime_native_env() {
        let mut buzz = BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test");
        buzz.model = Some("kimi-k3".to_owned());

        let mut agent_request = CreateDeploymentRequest::new(ManagedRuntime::BuzzAgent);
        buzz.apply_to(&mut agent_request).unwrap();
        assert_eq!(
            agent_request.env.get("BUZZ_ACP_MODEL").map(String::as_str),
            Some("kimi-k3")
        );
        assert_eq!(
            agent_request
                .env
                .get("BUZZ_AGENT_MODEL")
                .map(String::as_str),
            Some("kimi-k3")
        );

        let mut goose_request = CreateDeploymentRequest::new(ManagedRuntime::Goose);
        buzz.apply_to(&mut goose_request).unwrap();
        assert_eq!(
            goose_request.env.get("GOOSE_MODEL").map(String::as_str),
            Some("kimi-k3")
        );

        buzz.model = Some("hypercli/kimi-k3-anthropic".to_owned());
        let mut prefixed = CreateDeploymentRequest::new(ManagedRuntime::BuzzAgent);
        buzz.apply_to(&mut prefixed).unwrap();
        assert_eq!(
            prefixed.env.get("BUZZ_AGENT_MODEL").map(String::as_str),
            Some("kimi-k3-anthropic")
        );
    }

    #[test]
    fn buzz_tagging_replaces_owned_keys_and_preserves_unrelated_tags() {
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        request.meta = Some(serde_json::json!({
            "ui": {"description": "keep"},
            "integrations": {"slack": {"enabled": false}}
        }));
        request.tags = vec![
            "team=desktop".to_owned(),
            "app=old".to_owned(),
            "buzz_agent=old-key".to_owned(),
        ];

        request.mark_buzz_deployment(Some("new-key"));

        assert_eq!(
            request.meta.as_ref().unwrap()["integrations"]["buzz"]["enabled"],
            true
        );
        assert_eq!(
            request.meta.as_ref().unwrap()["integrations"]["slack"]["enabled"],
            false
        );
        assert_eq!(request.meta.as_ref().unwrap()["ui"]["description"], "keep");

        assert_eq!(
            request.tags,
            vec![
                "team=desktop".to_owned(),
                BUZZ_DEPLOYMENT_TAG.to_owned(),
                "buzz_agent=new-key".to_owned(),
            ]
        );
    }

    #[test]
    fn deployment_recognizes_stable_and_legacy_buzz_tags() {
        let deployment = |tags: &[&str]| Deployment {
            kind: PlacementKind::Host,
            private: false,
            id: "agent-1".to_owned(),
            name: "Fizz".to_owned(),
            handle: None,
            avatar_url: None,
            runtime: Some(ManagedRuntime::Opencode),
            state: "RUNNING".to_owned(),
            cluster_id: None,
            hostname: None,
            tags: tags.iter().map(|tag| (*tag).to_owned()).collect(),
            requested_size: None,
            archived_at: None,
            launch_epoch: 0,
            launch_config: Default::default(),
            ..Default::default()
        };

        assert!(deployment(&[BUZZ_DEPLOYMENT_TAG]).is_buzz_managed());
        assert!(deployment(&["buzz_agent=public-key"]).is_buzz_managed());
        assert!(!deployment(&["app=openclaw"]).is_buzz_managed());
    }

    #[test]
    fn hosted_placement_depends_on_target_not_runner_assignment() {
        let mut agent = Deployment::default();
        assert!(agent.is_hosted());
        agent.runner = Some(RunnerTargetSpec::default());
        assert!(!agent.is_hosted());
        agent.runner.as_mut().unwrap().runner_id = Some("runner-1".into());
        assert!(!agent.is_hosted());
    }

    #[test]
    fn deployment_classifies_archive_and_delete_states_without_closing_strings() {
        assert_eq!(
            CANONICAL_AGENT_STATES,
            &[
                "CREATING",
                "STARTING",
                "RESTORING",
                "RUNNING",
                "STOPPING",
                "STOPPED",
                "ARCHIVING",
                "ARCHIVED",
                "FAILED",
                "NO_NAMESPACE",
                "DELETED",
            ]
        );
        assert_eq!(
            AGENT_TRANSITIONAL_STATES,
            &["CREATING", "STARTING", "RESTORING", "STOPPING", "ARCHIVING"]
        );
        assert_eq!(
            AGENT_RUNTIME_INACTIVE_STATES,
            &[
                "STOPPED",
                "ARCHIVING",
                "ARCHIVED",
                "FAILED",
                "NO_NAMESPACE",
                "DELETED"
            ]
        );
        assert!(is_agent_transitional_state("archiving"));
        assert!(is_agent_runtime_inactive_state("archived"));
        assert!(is_agent_runtime_inactive_state("NO_NAMESPACE"));
        assert!(!is_agent_transitional_state("future_server_state"));

        let deployment = |state: &str| Deployment {
            kind: PlacementKind::Host,
            private: false,
            id: "agent-1".to_owned(),
            name: "Archive test".to_owned(),
            handle: None,
            avatar_url: None,
            runtime: None,
            state: state.to_owned(),
            cluster_id: None,
            hostname: None,
            tags: Vec::new(),
            requested_size: None,
            archived_at: None,
            launch_epoch: 0,
            launch_config: Default::default(),
            ..Default::default()
        };

        assert!(deployment("ARCHIVING").is_transitioning());
        assert!(deployment("ARCHIVED").is_archived());
        assert!(deployment("DELETED").is_deleted());

        let event: DeploymentEvent = deployment_event_from_wire(&serde_json::json!({
            "type": "deployment.transition",
            "agent_id": "agent-1",
            "state": "ARCHIVING",
            "reason": "archive_request",
            "resources_exist": true,
            "namespace_exists": true
        }))
        .unwrap()
        .unwrap();
        let event = match event {
            DeploymentEvent::Transition(transition) => transition,
            other => panic!("expected transition, got {other:?}"),
        };
        assert_eq!(event.state.as_deref(), Some("ARCHIVING"));
        assert_eq!(event.resources_exist, Some(true));
        assert_eq!(event.namespace_exists, Some(true));

        let event: DeploymentEvent = deployment_event_from_wire(&serde_json::json!({
            "type": "deployment.import_status",
            "agent_id": "agent-1",
            "status": "error",
            "namespace": "prod-agent-example",
            "reason": "missing_bound_pvc",
            "message": "PVC is absent",
            "observed_at": "2026-08-20T00:00:00Z"
        }))
        .unwrap()
        .unwrap();
        match event {
            DeploymentEvent::ImportStatus(import) => {
                assert_eq!(import.status, "error");
                assert_eq!(import.namespace, "prod-agent-example");
                assert_eq!(import.reason.as_deref(), Some("missing_bound_pvc"));
            }
            other => panic!("expected import status, got {other:?}"),
        }
    }

    #[test]
    fn deployment_deserializes_cluster_and_archive_timestamp() {
        let deployment: Deployment = serde_json::from_value(serde_json::json!({
            "id": "agent-1",
            "state": "ARCHIVED",
            "cluster_id": "cluster-current",
            "archived_at": "2026-08-09T12:00:00Z",
            "meta": {
                "other": "preserved",
                "status": {
                    "status": "error",
                    "cluster_id": "cluster-1",
                    "namespace": "prod-agent-example",
                    "observed_state": null,
                    "reason": "missing_bound_pvc",
                    "message": "bounded detail",
                    "observed_at": "2026-08-20T00:00:00Z"
                }
            }
        }))
        .unwrap();

        assert_eq!(deployment.cluster_id.as_deref(), Some("cluster-current"));
        assert_eq!(
            deployment.archived_at.as_deref(),
            Some("2026-08-09T12:00:00Z")
        );
        assert_eq!(
            deployment.meta.extra.get("other"),
            Some(&serde_json::json!("preserved"))
        );
        let meta_status = deployment.meta.status.unwrap();
        assert_eq!(meta_status.status, "error");
        assert_eq!(meta_status.cluster_id.as_deref(), Some("cluster-1"));
        assert_eq!(meta_status.reason.as_deref(), Some("missing_bound_pvc"));
    }

    #[test]
    fn deployment_deserializes_every_canonical_lifecycle_state() {
        for state in [
            "CREATING",
            "STARTING",
            "RESTORING",
            "RUNNING",
            "STOPPING",
            "STOPPED",
            "ARCHIVING",
            "ARCHIVED",
            "DELETED",
            "FAILED",
        ] {
            let deployment: Deployment = serde_json::from_value(serde_json::json!({
                "id": "agent-1",
                "state": state,
            }))
            .unwrap();

            assert_eq!(deployment.state, state);
        }
    }

    #[test]
    fn deployment_launch_config_round_trips_but_debug_is_redacted() {
        let config: DeploymentLaunchConfig = serde_json::from_value(serde_json::json!({
            "env": {"SAFE": "visible"},
            "registry_auth": {"password": "registry-secret"},
            "secrets": {"API_TOKEN": "must-not-hydrate"},
            "command": ["/example/bin/run", "serve"]
        }))
        .unwrap();

        assert_eq!(
            serde_json::to_value(&config).unwrap()["env"]["SAFE"],
            "visible"
        );
        assert!(config.as_map().get("secrets").is_none());
        let debug = format!("{config:?}");
        assert!(debug.contains("REDACTED"));
        assert!(!debug.contains("registry-secret"));
    }

    #[test]
    fn every_buzz_runtime_matches_the_shared_launch_golden() {
        let golden: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/buzz-launch-contract.json"))
                .unwrap();
        for (runtime_name, runtime) in [
            ("buzz-agent", ManagedRuntime::BuzzAgent),
            ("opencode", ManagedRuntime::Opencode),
            ("codex", ManagedRuntime::Codex),
            ("claude-code", ManagedRuntime::ClaudeCode),
            ("goose", ManagedRuntime::Goose),
            ("kimi-code", ManagedRuntime::KimiCode),
            ("pi", ManagedRuntime::Pi),
        ] {
            let contract = &golden["runtimes"][runtime_name];
            let mut request = CreateDeploymentRequest::new(runtime);
            BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test")
                .apply_to(&mut request)
                .unwrap();

            assert_eq!(serde_json::to_value(runtime).unwrap(), runtime_name);
            assert!(serde_json::to_value(&request)
                .unwrap()
                .get("image")
                .is_none());
            assert_eq!(
                request.env["BUZZ_ACP_AGENT_COMMAND"],
                contract["agent_command"]
            );
            assert_eq!(request.env["BUZZ_ACP_AGENT_ARGS"], contract["agent_args"]);
            assert!(!request.env.contains_key("BUZZ_ACP_MCP_COMMAND"));
            for (key, value) in golden["common_env"].as_object().unwrap() {
                if key == "HYPER_ACP_WS_URL" {
                    // The builder no longer mints the bridge URL — the client
                    // create path derives it from the configured agents base
                    // (see client.rs). The fixture pins the prod surface the
                    // ts-sdk's mock client still sends.
                    assert!(!request.env.contains_key(key));
                    continue;
                }
                assert_eq!(request.env.get(key).map(String::as_str), value.as_str());
            }
            let expected_env = contract["env"].as_object().unwrap();
            for (key, value) in expected_env {
                assert_eq!(request.env.get(key).map(String::as_str), value.as_str());
            }
            let wire = serde_json::to_value(&request).unwrap();
            assert_eq!(wire["command"], golden["common"]["command"]);
            if contract.get("sync_include").is_some() {
                assert_eq!(
                    serde_json::to_value(&request.sync_include).unwrap(),
                    contract["sync_include"]
                );
                assert_eq!(request.sync_exclude, None);
            } else {
                assert_eq!(
                    serde_json::to_value(&request.sync_exclude).unwrap(),
                    contract["sync_exclude"]
                );
                assert_eq!(request.sync_include, None);
            }
            assert_eq!(
                request
                    .env
                    .get("CLAUDE_CODE_EXECUTABLE")
                    .map(String::as_str),
                contract["claude_code_executable"].as_str()
            );
        }
    }

    #[test]
    fn coding_runtime_sync_defaults_and_overrides_are_flat() {
        for (runtime, expected) in [
            (ManagedRuntime::BuzzAgent, vec![]),
            (
                ManagedRuntime::Opencode,
                vec![
                    ".config/opencode",
                    ".local/share/opencode",
                    ".local/state/opencode",
                    ".cache/opencode",
                ],
            ),
            (ManagedRuntime::Codex, vec![".codex"]),
            (ManagedRuntime::ClaudeCode, vec![".claude", ".claude.json"]),
            (ManagedRuntime::Goose, vec![".goose"]),
            (ManagedRuntime::KimiCode, vec![".kimi-code"]),
            (ManagedRuntime::Pi, vec![".pi"]),
        ] {
            let mut request = CreateDeploymentRequest::new(runtime);
            BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test")
                .apply_to(&mut request)
                .unwrap();
            if runtime == ManagedRuntime::BuzzAgent {
                assert_eq!(request.sync_include, None);
                assert_eq!(request.sync_exclude, Some(Vec::new()));
            } else {
                assert_eq!(
                    request.sync_include,
                    Some(expected.into_iter().map(str::to_owned).collect())
                );
                assert_eq!(request.sync_exclude, None);
            }
        }

        let mut custom = CreateDeploymentRequest::new(ManagedRuntime::Codex);
        custom.sync_include = Some(vec!["work".to_owned()]);
        custom.sync_exclude = Some(vec!["tmp".to_owned()]);
        BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test")
            .apply_to(&mut custom)
            .unwrap();
        assert_eq!(custom.sync_include, Some(vec!["work".to_owned()]));
        assert_eq!(custom.sync_exclude, None);
    }

    #[test]
    fn empty_sync_exclude_round_trips_as_full_root_sync() {
        let full_root = CompleteDeploymentLaunchConfig {
            sync_exclude: Some(Vec::new()),
            ..Default::default()
        };
        let full_root_wire = serde_json::to_value(&full_root).unwrap();
        assert!(full_root_wire.get("sync_include").is_none());
        assert_eq!(full_root_wire["sync_exclude"], serde_json::json!([]));
        let full_root_round_trip: CompleteDeploymentLaunchConfig =
            serde_json::from_value(full_root_wire).unwrap();
        assert_eq!(full_root_round_trip.sync_include, None);
        assert_eq!(full_root_round_trip.sync_exclude, Some(Vec::new()));

        let launch = CompleteDeploymentLaunchConfig {
            sync_exclude: Some(vec!["tmp/**".into()]),
            ..Default::default()
        };
        let excluded_wire = serde_json::to_value(&launch).unwrap();
        assert_eq!(excluded_wire["sync_exclude"], serde_json::json!(["tmp/**"]));
    }

    #[test]
    fn create_request_has_no_start_field() {
        let request = CreateDeploymentRequest::new(ManagedRuntime::Openclaw);
        let wire = serde_json::to_value(request).unwrap();
        assert!(wire.get("start").is_none());
    }

    #[test]
    fn buzz_launch_canonicalizes_the_legacy_owner_policy() {
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::BuzzAgent);
        let mut buzz = BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test");
        buzz.respond_to = Some("owner".to_owned());

        buzz.apply_to(&mut request).unwrap();

        assert_eq!(request.env["BUZZ_ACP_RESPOND_TO"], "owner-only");
    }

    #[test]
    fn buzz_launch_rejects_non_coding_runtime() {
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Openclaw);
        let buzz = BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test");

        assert_eq!(
            buzz.apply_to(&mut request),
            Err(BuzzLaunchError::UnsupportedRuntime)
        );
    }

    #[test]
    fn buzz_launch_respects_an_explicit_image_override() {
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::BuzzAgent);
        request.image = Some("registry.example.test/custom-buzz:sha".to_owned());

        BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test")
            .apply_to(&mut request)
            .unwrap();

        assert_eq!(
            request.image.as_deref(),
            Some("registry.example.test/custom-buzz:sha")
        );
    }

    #[test]
    fn buzz_launch_strips_host_claude_override_inside_the_image() {
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::ClaudeCode);
        request.env.insert(
            "CLAUDE_CODE_EXECUTABLE".to_owned(),
            "/host/bin/claude".to_owned(),
        );
        let buzz = BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test");

        buzz.apply_to(&mut request).unwrap();

        assert!(!request.env.contains_key("CLAUDE_CODE_EXECUTABLE"));
        assert_eq!(request.env["BUZZ_ACP_AGENT_COMMAND"], "/opt/hypercli/bin/claude");
    }

    #[test]
    fn buzz_launch_uses_bare_binary_and_preserves_image_entrypoint() {
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test")
            .apply_to(&mut request)
            .unwrap();

        // The builder no longer mints the bridge URL; the client create path
        // derives it from the configured agents base (see client.rs).
        assert!(!request.env.contains_key("HYPER_ACP_WS_URL"));
        assert_eq!(request.command, ["/usr/local/bin/hyper-acp"]);
        assert!(request.entrypoint.is_empty());
        let wire = serde_json::to_value(&request).unwrap();
        assert_eq!(
            wire["command"],
            serde_json::json!(["/usr/local/bin/hyper-acp"])
        );
        assert!(!request.env.contains_key("HYPER_ACP_AGENT_COMMAND"));
        assert!(!request.env.contains_key("BUZZ_ACP_RELAY_OBSERVER"));
        assert!(!request.env.contains_key("HYPER_ACP_WS_LISTEN"));
        assert!(!request.env.contains_key("HYPER_ACP_LOG"));
        assert!(!request.routes.contains_key("hyper-acp"));
        assert!(!request.secrets.contains_key("HYPER_ACP_WS_TOKEN"));
    }

    #[test]
    fn buzz_launch_disables_acp_content_logging_by_default() {
        let mut request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        let buzz = BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test");

        buzz.apply_to(&mut request).unwrap();

        assert!(!request.env.contains_key("BUZZ_ACP_DISPLAY_NAME"));
        assert!(!request.env.contains_key("BUZZ_ACP_TEXT_MENTIONS"));
        assert_eq!(
            request.env.get("RUST_LOG").map(String::as_str),
            Some("hyper_acp=info,buzz_acp=info,pool::prompt=info,acp::stream=off")
        );
    }

    #[test]
    fn complete_launch_serializes_explicit_restart_policy() {
        let generic = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        let generic_json = serde_json::to_value(&generic).unwrap();
        assert_eq!(generic_json["restart"], false);
        assert!(generic_json.get("config").is_none());

        let mut buzz_request = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        buzz_request.restart = true;
        BuzzLaunchConfig::new("nsec1test", "wss://buzz.example.test")
            .apply_to(&mut buzz_request)
            .unwrap();
        assert_eq!(
            serde_json::to_value(&buzz_request).unwrap()["restart"],
            false
        );
        let round_trip: CreateDeploymentRequest =
            serde_json::from_value(serde_json::to_value(&buzz_request).unwrap()).unwrap();
        assert!(!round_trip.restart);
    }

    #[test]
    fn complete_launch_defaults_to_the_backend_full_runtime_scope_set() {
        let create = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        let create_json = serde_json::to_value(&create).unwrap();
        let expected = BUZZ_RUNTIME_SCOPES.map(str::to_owned);
        assert_eq!(create_json["runtime_scopes"], serde_json::json!(expected));

        let mut create = CreateDeploymentRequest::new(ManagedRuntime::Opencode);
        create.runtime_scopes = vec!["agents:none".to_owned(), "models:*".to_owned()];
        assert_eq!(
            serde_json::to_value(&create).unwrap()["runtime_scopes"],
            serde_json::json!(["agents:none", "models:*"])
        );

        assert_eq!(
            serde_json::to_value(&create.launch_config).unwrap()["runtime_scopes"],
            serde_json::json!(["agents:none", "models:*"])
        );
    }
}
