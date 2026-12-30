//! Explicit multiparty rooms (docs/MULTIPARTY.md): catalog records, session
//! budgets, messages, members and grant periods. Standalone sessions use HTTP;
//! Room parents and explicitly selected children use product WS. No lifecycle
//! authority: room turns stay backend-owned.

use std::collections::BTreeMap;

use reqwest::Method;
use serde_json::{json, Map, Value};

use crate::{HyperCliClient, HyperCliError};

mod access;
pub use access::{RoomAccessRoster, RoomParticipantAccess};
pub(crate) mod invitations;
#[cfg(test)]
mod receipts;

/// One verified human roster entry on a room read.
#[derive(Clone, Debug, PartialEq)]
pub struct RoomUser {
    pub user_id: String,
    pub name: String,
    pub role: String,
}

/// One agent-roster entry on a room read.
#[derive(Clone, Debug, PartialEq)]
pub struct RoomAgent {
    pub agent_id: String,
    pub internal_session_id: Option<String>,
    pub name: String,
}

/// Explicit multiparty room as the product API reads it: the child session's
/// durable record; the shared parent is [`Self::room_id`].
#[derive(Clone, Debug, PartialEq)]
pub struct RoomRecord {
    /// Child session UUID.
    pub id: String,
    /// Parent room UUID.
    pub room_id: String,
    /// Always `id`: room records stay addressable by their child session.
    pub session_id: String,
    /// Always `room`; - future shapes never decode as this type.
    pub kind: String,
    pub title: Option<String>,
    pub purpose: String,
    pub style: String,
    pub rules: Vec<String>,
    pub owner_id: String,
    pub agents: Vec<RoomAgent>,
    /// Humans on the roster, owner first (absent on rooms without the
    /// roster feature).
    pub users: Vec<RoomUser>,
    /// Aggregate per-epoch token budget; None means unlimited.
    pub token_limit: Option<u64>,
    /// Effective turn allowance the backend enforces (product default 25).
    pub agent_turn_limit: u64,
    /// The explicitly configured knob; None when this session inherits.
    pub configured_token_limit: Option<u64>,
    /// The explicitly configured knob; None when this session inherits.
    pub configured_agent_turn_limit: Option<u64>,
    pub status: String,
    pub setup_revision: u64,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

/// Session-level budget knobs and their effective values.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionBudgets {
    pub agent_turn_limit: Option<u64>,
    pub token_limit: Option<u64>,
    /// Effective allowance after session override, then parent, then the
    /// platform default; never null on the wire.
    pub effective_agent_turn_limit: u64,
    pub effective_token_limit: Option<u64>,
}

/// Parent-room catalog record (the room itself, without child listings),
/// normalized from the wire by [`room_parent_from_wire`].
#[derive(Clone, Debug, PartialEq)]
pub struct RoomParent {
    pub id: String,
    /// The caller's owner, admin or member role. Older servers omit this.
    pub viewer_role: Option<String>,
    /// Null when the room is untitled.
    pub title: Option<String>,
    pub purpose: String,
    pub style: String,
    pub rules: Vec<String>,
    /// `live`, `archived` or the retained `deleted` tombstone.
    pub status: String,
    pub created_at: Option<String>,
    /// Aggregate per-epoch token budget; None means unlimited.
    pub token_limit: Option<u64>,
    pub agent_turn_limit: Option<u64>,
}

/// Room-creation receipt: the parent record plus its created child session.
#[derive(Clone, Debug, PartialEq)]
pub struct RoomCreated {
    pub parent: RoomParent,
    /// Created child session; None when no agent roster was requested.
    pub session_id: Option<String>,
}

/// One child-session catalog entry.
#[derive(Clone, Debug, PartialEq)]
pub struct RoomChild {
    pub id: String,
    pub room_id: String,
    pub title: Option<String>,
    /// False for catalog-only summaries, which carry no budgets. None on older servers.
    pub has_access: Option<bool>,
    pub token_limit: Option<u64>,
    pub agent_turn_limit: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct RoomAgentReceipt {
    pub session_id: String,
    pub agent_id: String,
    pub member_grant_id: String,
    pub grant_id: String,
}

/// A manager without child access receives only a catalog summary.
#[derive(Clone, Debug)]
pub enum RoomParticipantReceipt {
    Joined(Box<RoomRecord>),
    Unjoined(RoomChild),
}

/// One canonical room message committed by the authenticated owner.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct RoomMessage {
    pub session_id: String,
    pub message_id: String,
    pub seq: u64,
    pub epoch_id: String,
    pub sender_id: String,
    /// The Room command commits authenticated owner messages only: `user`.
    pub sender_kind: String,
    pub sender_name: String,
    pub body: String,
    pub reply_to: Option<String>,
    /// Agent ids the message explicitly names.
    pub mentions: Vec<String>,
    pub created_at: Option<String>,
    /// Backend-owned per-agent delivery evidence, keyed by agent UUID.
    pub fanout: BTreeMap<String, bool>,
}

/// One uploaded room attachment with the backend's per-agent delivery report.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct RoomAttachment {
    pub attachment_id: String,
    pub name: String,
    pub mime_type: String,
    pub size: u64,
    pub deliveries: Vec<RoomAttachmentDelivery>,
}

/// One agent's attachment-delivery evidence.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct RoomAttachmentDelivery {
    pub agent_id: String,
    pub delivered: bool,
    pub reason: Option<String>,
}

/// One grant issuance period, including its revocation evidence when closed.
#[derive(Clone, Debug, PartialEq)]
pub struct GrantPeriod {
    pub id: String,
    pub room_id: Option<String>,
    pub session_id: Option<String>,
    pub subject_type: String,
    pub subject_id: String,
    pub role: String,
    pub created_at: String,
    pub created_by_type: String,
    pub created_by_id: String,
    pub revoked_at: Option<String>,
    pub revoked_by_type: Option<String>,
    pub revoked_by_id: Option<String>,
    pub member_grant_id: Option<String>,
    pub issued_under_room_grant_id: Option<String>,
    pub revoked_under_room_grant_id: Option<String>,
    pub removed_with_member_grant_id: Option<String>,
}

/// Current caller-visible agent slots for one projected Room child.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeRoomSession {
    pub room_id: uuid::Uuid,
    pub session_id: uuid::Uuid,
    pub agents: Vec<NativeRoomAgent>,
}

/// A runtime session ID is opaque and scoped to this agent.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeRoomAgent {
    pub agent_id: uuid::Uuid,
    #[serde(deserialize_with = "serde::Deserialize::deserialize")]
    pub native_session_id: Option<String>,
    pub state: NativeBindingState,
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NativeBindingState {
    Bound,
    Unbound,
}

/// One page of a cursor-paginated room catalog.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct RoomPage<T> {
    pub items: Vec<T>,
    /// Opaque server cursor for the next page; None when exhausted.
    #[serde(deserialize_with = "serde::Deserialize::deserialize")]
    pub next_cursor: Option<String>,
}

/// Room creation brief: the complete initial roster plus the two policy knobs.
#[derive(Clone, Debug, Default)]
pub struct RoomCreateOptions {
    /// None leaves the room untitled.
    pub title: Option<String>,
    pub purpose: Option<String>,
    pub style: Option<String>,
    pub rules: Vec<String>,
    /// None leaves the token knob unconfigured; `Some(0)` removes the
    /// automatic-turn token allowance.
    pub token_limit: Option<u64>,
    /// None leaves the knob unconfigured; `Some(0)` disables automatic turns.
    pub agent_turn_limit: Option<u64>,
    /// Optional verbatim first message for this session; omitted/empty selects the configured default.
    pub first_message: Option<String>,
}

/// Owner edits for one room. Omitted fields preserve stored values; explicit
/// `Some(None)` clears brief text and restores a policy knob's product
/// default.
#[derive(Clone, Debug, Default)]
pub struct RoomUpdateOptions {
    pub title: Option<Option<String>>,
    pub purpose: Option<Option<String>>,
    pub style: Option<Option<String>>,
    pub rules: Option<Vec<String>>,
    pub status: Option<String>,
    pub token_limit: Option<u64>,
    pub agent_turn_limit: Option<u64>,
}

fn optional_string(value: Option<Option<&str>>) -> Option<Value> {
    match value {
        Some(None) => Some(Value::Null),
        Some(Some(text)) => Some(json!(text)),
        None => None,
    }
}

fn optional_some(value: &Option<Option<String>>) -> Option<Option<&str>> {
    match value {
        None => None,
        Some(None) => Some(None),
        Some(Some(text)) => Some(Some(text.as_str())),
    }
}

/// Parent-only options. Raw Markdown and guided fields cannot be combined.
#[derive(Clone, Debug, Default)]
pub struct RoomPromptCreateOptions {
    pub title: Option<String>,
    pub token_limit: Option<u64>,
    pub agent_turn_limit: Option<u64>,
    pub first_message: Option<String>,
}

/// Opt-in projection preserving source compatibility for existing struct literals.
#[derive(Clone, Debug, PartialEq)]
pub struct RoomWithPrompt<T> {
    pub room: T,
    /// None means omitted by the server; Some("") is explicit empty Markdown.
    pub prompt: Option<String>,
    /// Omitted by older servers. A conflict preserves both versions for reconciliation.
    pub prompt_conflict: Option<bool>,
}

impl RoomCreateOptions {
    fn creation_body(&self, agents: &[String], child: bool) -> Value {
        let mut body = json!({
            "title": self.title,
            "agents": agents,
            "token_limit": self.token_limit,
            "agent_turn_limit": self.agent_turn_limit,
        });
        for (key, value) in [("purpose", &self.purpose), ("style", &self.style)] {
            if !child || value.is_some() {
                body[key] = json!(value.as_deref().unwrap_or_default());
            }
        }
        if !child || !self.rules.is_empty() {
            body["rules"] = json!(self.rules);
        }
        if let Some(ref first_message) = self.first_message {
            body["firstMessage"] = json!(first_message);
        }
        body
    }
}

pub(crate) fn identity_or_self(value: &str) -> String {
    canonical_uuid(value).unwrap_or_else(|| value.to_owned())
}

/// Compare UUID identity without changing the caller's spelling on the wire:
/// compact (32 hex) or canonical dashed lowercase-hex forms normalize to the
/// canonical dashed form; anything else is not a UUID identity.
pub fn canonical_uuid(value: &str) -> Option<String> {
    let dashed_positions = [8usize, 13, 18, 23];
    let dash_count = value.bytes().filter(|byte| *byte == b'-').count();
    let compact = dash_count == 0 && value.len() == 32;
    let dashed = dash_count == 4
        && value.len() == 36
        && dashed_positions
            .iter()
            .all(|position| value.as_bytes()[*position] == b'-');
    if !(compact || dashed)
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return None;
    }
    let hex: String = value
        .bytes()
        .filter(|byte| *byte != b'-')
        .map(|byte| (byte as char).to_ascii_lowercase())
        .collect();
    Some(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32],
    ))
}

// Explicit null means inherit; an absent field is not evidence of inheritance.
fn nullable_limit(record: &Map<String, Value>, key: &str) -> Result<Option<u64>, HyperCliError> {
    match record.get(key) {
        Some(Value::Null) => Ok(None),
        value => value.and_then(Value::as_u64).map(Some).ok_or_else(|| {
            HyperCliError::InvalidResponse(format!("Missing or invalid budget field: {key}"))
        }),
    }
}

fn validated_rule_list(rules: &Value) -> Option<Vec<String>> {
    rules
        .as_array()?
        .iter()
        .map(|rule| rule.as_str().map(str::to_owned))
        .collect()
}

fn valid_room_settings(row: &Map<String, Value>, patch: bool) -> bool {
    let text = |value: &Value| value.as_str().is_some_and(|s| !s.contains('\0'));
    for key in [
        "title",
        "prompt",
        "purpose",
        "style",
        "rules",
        "firstMessage",
    ] {
        let Some(value) = row.get(key) else { continue };
        if value.is_null()
            && (key == "title" || key == "firstMessage" || (patch && key != "prompt"))
        {
            continue;
        }
        if key == "rules" {
            if !value.as_array().is_some_and(|items| items.iter().all(text)) {
                return false;
            }
        } else if !text(value) {
            return false;
        }
    }
    true
}

fn check_room_write(row: &Map<String, Value>, patch: bool) -> Result<(), HyperCliError> {
    if row.contains_key("prompt")
        && ["purpose", "style", "rules"]
            .iter()
            .any(|k| row.contains_key(*k))
    {
        return Err(HyperCliError::Transport(
            "Expected a string prompt without legacy fields".into(),
        ));
    }
    if !valid_room_settings(row, patch) {
        return Err(HyperCliError::Transport(
            "Invalid Room prompt or settings".into(),
        ));
    }
    Ok(())
}

fn room_rules(row: &Map<String, Value>) -> Result<Vec<String>, HyperCliError> {
    if !valid_room_settings(row, false)
        || row.get("prompt_conflict").is_some_and(|v| !v.is_boolean())
    {
        return Err(HyperCliError::InvalidResponse(
            "Invalid Room prompt or settings".into(),
        ));
    }
    if row.contains_key("prompt") && !row.contains_key("rules") {
        return Ok(Vec::new());
    }
    row.get("rules")
        .and_then(validated_rule_list)
        .ok_or_else(|| HyperCliError::InvalidResponse("Invalid room record response".into()))
}

pub(crate) fn with_prompt<T>(
    row: &Map<String, Value>,
    room: T,
) -> Result<RoomWithPrompt<T>, HyperCliError> {
    Ok(RoomWithPrompt {
        room,
        prompt: row.get("prompt").and_then(Value::as_str).map(str::to_owned),
        prompt_conflict: row.get("prompt_conflict").and_then(Value::as_bool),
    })
}

pub fn room_parent_from_wire(record: &Map<String, Value>) -> Result<RoomParent, HyperCliError> {
    let invalid = |detail: &str| Err(HyperCliError::InvalidResponse(detail.to_owned()));
    fn field<'row>(row: &'row Map<String, Value>, key: &str) -> Option<&'row Value> {
        row.get(key)
    }
    let Some(id) = field(record, "id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return invalid("Invalid room record response");
    };
    let rules = room_rules(record)?;
    let Some(status @ ("live" | "archived" | "deleted")) =
        field(record, "status").and_then(Value::as_str)
    else {
        return invalid("Invalid room record response");
    };
    Ok(RoomParent {
        id: id.to_owned(),
        viewer_role: match record.get("viewer_role") {
            None => None,
            Some(Value::String(role)) if matches!(role.as_str(), "owner" | "admin" | "member") => {
                Some(role.clone())
            }
            _ => return invalid("Invalid room viewer role"),
        },
        title: field(record, "title")
            .and_then(Value::as_str)
            .map(str::to_owned),
        purpose: field(record, "purpose")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        style: field(record, "style")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        rules,
        status: status.to_owned(),
        created_at: field(record, "created_at")
            .and_then(Value::as_str)
            .map(str::to_owned),
        token_limit: nullable_limit(record, "token_limit")?,
        agent_turn_limit: nullable_limit(record, "agent_turn_limit")?,
    })
}

fn room_users_from_wire(users: &Value) -> Vec<RoomUser> {
    let Some(users) = users.as_array() else {
        return Vec::new();
    };
    users
        .iter()
        .filter_map(|user| user.as_object())
        .map(|user| RoomUser {
            user_id: user
                .get("user_id")
                .or_else(|| user.get("userId"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            name: user
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            role: match user.get("role").and_then(Value::as_str) {
                Some("owner") => "owner".to_owned(),
                _ => "user".to_owned(),
            },
        })
        .collect()
}

fn room_agents_from_wire(agents: &Value) -> Result<Vec<RoomAgent>, HyperCliError> {
    let Some(agents) = agents.as_array() else {
        return Err(HyperCliError::InvalidResponse(
            "Invalid room record response".into(),
        ));
    };
    let parsed = agents
        .iter()
        .filter_map(|agent| agent.as_object())
        .map(|agent| RoomAgent {
            agent_id: agent
                .get("agent_id")
                .or_else(|| agent.get("agentId"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            internal_session_id: agent
                .get("internal_session_id")
                .or_else(|| agent.get("internalSessionId"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            name: agent
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        })
        .collect();
    Ok(parsed)
}

/// Normalize one backend room record; refuses non-room payloads the way the
/// sibling SDKs do (`roomFromWire`).
pub fn room_record_from_wire(record: &Map<String, Value>) -> Result<RoomRecord, HyperCliError> {
    let invalid = |detail: &str| Err(HyperCliError::InvalidResponse(detail.to_owned()));
    let field = |key: &str| record.get(key);
    let id = field("id").and_then(Value::as_str).unwrap_or("");
    let room_id = field("room_id").and_then(Value::as_str).unwrap_or("");
    let session_id = field("session_id").and_then(Value::as_str).unwrap_or("");
    if field("kind").and_then(Value::as_str) != Some("room")
        || room_id.is_empty()
        || session_id.is_empty()
        || session_id != id
        || room_id == session_id
    {
        return invalid("Invalid room record response");
    }
    let rules = room_rules(record)?;
    let Some(status) = field("status").and_then(Value::as_str) else {
        return invalid("Invalid room record response");
    };
    // Required policy facts: defaulting them would fabricate policy (0
    // disables turns), so missing or negative values are rejections.
    let agent_turn_limit = field("agent_turn_limit")
        .and_then(Value::as_u64)
        .ok_or_else(|| HyperCliError::InvalidResponse("Invalid room record response".to_owned()))?;
    let setup_revision = field("setup_revision")
        .or_else(|| field("setupRevision"))
        .and_then(Value::as_u64)
        .ok_or_else(|| HyperCliError::InvalidResponse("Invalid room record response".to_owned()))?;
    let agents = room_agents_from_wire(field("agents").unwrap_or(&Value::Null))?;
    Ok(RoomRecord {
        id: id.to_owned(),
        room_id: room_id.to_owned(),
        session_id: session_id.to_owned(),
        kind: "room".to_owned(),
        title: field("title")
            .and_then(Value::as_str)
            .filter(|title| !title.is_empty())
            .map(str::to_owned),
        purpose: field("purpose")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        style: field("style")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        rules,
        owner_id: field("owner_id")
            .or_else(|| field("ownerId"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        agents,
        users: room_users_from_wire(field("users").unwrap_or(&Value::Null)),
        token_limit: nullable_limit(record, "token_limit")?,
        agent_turn_limit,
        configured_token_limit: nullable_limit(record, "configured_token_limit")?,
        configured_agent_turn_limit: nullable_limit(record, "configured_agent_turn_limit")?,
        status: status.to_owned(),
        setup_revision,
        created_at: field("created_at")
            .or_else(|| field("createdAt"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        updated_at: field("updated_at")
            .or_else(|| field("updatedAt"))
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}

/// One room-reaction participant-identity kind.
fn room_response_object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

fn checked_budgets(record: &Map<String, Value>) -> Result<SessionBudgets, HyperCliError> {
    Ok(SessionBudgets {
        agent_turn_limit: nullable_limit(record, "agent_turn_limit")?,
        token_limit: nullable_limit(record, "token_limit")?,
        effective_agent_turn_limit: nullable_limit(record, "effective_agent_turn_limit")?
            .ok_or_else(|| HyperCliError::InvalidResponse("Invalid effective turn limit".into()))?,
        effective_token_limit: nullable_limit(record, "effective_token_limit")?,
    })
}

/// Validate a committed room message receipt (`roomMessageFromWire`).
pub fn room_message_from_wire(
    record: &Map<String, Value>,
    session_id: &str,
    message_id: &str,
) -> RoomMessage {
    let field = |key: &str| record.get(key).and_then(Value::as_str);
    let fanout = record
        .get("fanout")
        .and_then(Value::as_object)
        .map(|entries| {
            entries
                .iter()
                .map(|(agent, delivered)| (agent.clone(), delivered == &Value::Bool(true)))
                .collect::<BTreeMap<_, _>>()
        })
        .unwrap_or_default();
    RoomMessage {
        session_id: session_id.to_owned(),
        message_id: message_id.to_owned(),
        seq: record.get("seq").and_then(Value::as_u64).unwrap_or(0),
        epoch_id: field("epoch_id").unwrap_or_default().to_owned(),
        sender_id: field("sender_id").unwrap_or_default().to_owned(),
        // The Room command commits authenticated owner messages only.
        sender_kind: "user".to_owned(),
        sender_name: field("sender_name").unwrap_or_default().to_owned(),
        body: field("body").unwrap_or_default().to_owned(),
        reply_to: field("reply_to").map(str::to_owned),
        mentions: record
            .get("mentions")
            .and_then(Value::as_array)
            .map(|mentions| {
                mentions
                    .iter()
                    .filter_map(|m| m.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default(),
        created_at: field("created_at").map(str::to_owned),
        fanout,
    }
}

/// Validate an uploaded-attachment receipt (`roomAttachmentFromWire`).
pub fn room_attachment_from_wire(
    record: &Map<String, Value>,
) -> Result<RoomAttachment, HyperCliError> {
    let invalid = |detail: &str| Err(HyperCliError::InvalidResponse(detail.to_owned()));
    let Some(size) = record.get("size").and_then(Value::as_u64) else {
        return invalid("Invalid room attachment response");
    };
    let Some(deliveries) = record.get("deliveries").and_then(Value::as_array) else {
        return invalid("Invalid room attachment response");
    };
    let mut parsed = Vec::new();
    for delivery in deliveries {
        let Some(delivery) = room_response_object(delivery) else {
            return invalid("Invalid room attachment response");
        };
        let Some(agent_id) = delivery
            .get("agent_id")
            .or_else(|| delivery.get("agentId"))
            .and_then(Value::as_str)
        else {
            return invalid("Invalid room attachment response");
        };
        let Some(delivered) = delivery.get("delivered").and_then(Value::as_bool) else {
            return invalid("Invalid room attachment response");
        };
        let reason: Option<String> = match delivery.get("reason") {
            None | Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_str()
                    .ok_or_else(|| {
                        HyperCliError::InvalidResponse("Invalid room attachment response".into())
                    })?
                    .to_owned(),
            ),
        };
        parsed.push(RoomAttachmentDelivery {
            agent_id: agent_id.to_owned(),
            delivered,
            reason,
        });
    }
    Ok(RoomAttachment {
        attachment_id: record
            .get("attachment_id")
            .or_else(|| record.get("attachmentId"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        name: record
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        mime_type: record
            .get("mime_type")
            .or_else(|| record.get("mimeType"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        size,
        deliveries: parsed,
    })
}

/// The grant-bearing resource a grant period belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantResource {
    /// Explicit multiparty rooms.
    Rooms,
    /// Standalone sessions (HTTP).
    Sessions,
    /// Explicit Room children (product WS).
    RoomSessions,
}

impl GrantResource {
    fn fields(self, id: &str) -> Value {
        match self {
            Self::Rooms => json!({"roomId":id}),
            Self::Sessions | Self::RoomSessions => json!({"sessionId":id}),
        }
    }
}

#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct RoomMemberReceipt {
    pub room_id: String,
    pub subject_id: String,
    pub member_grant_id: String,
}

/// Invitation target for [`RoomsClient::invite_room_member`]: an existing
/// account by id, or its typed address.
#[derive(Clone, Debug, PartialEq)]
pub enum RoomMemberTarget {
    /// Existing account UUID.
    UserId(String),
    /// Typed account email address.
    Email(String),
}

/// Typed budget patch: `None` preserves the stored knob; `Some(None)`
/// explicitly clears it back to the product default.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct SessionBudgetPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_turn_limit: Option<Option<u64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_limit: Option<Option<u64>>,
}

/// Room commands over authenticated product WS.
#[derive(Clone, Copy)]
pub struct RoomsClient<'client> {
    pub(crate) client: &'client HyperCliClient,
}

impl HyperCliClient {
    /// The multiparty-room surface rooted at this client's agents base.
    pub fn rooms(&self) -> RoomsClient<'_> {
        RoomsClient { client: self }
    }
}

impl RoomsClient<'_> {
    /// Look up a current parent membership period. This cannot invite or grant access.
    pub async fn enroll_room_member(
        &self,
        room_id: &str,
        target: &RoomMemberTarget,
    ) -> Result<RoomMemberReceipt, HyperCliError> {
        let invalid = || HyperCliError::InvalidResponse("Invalid Room membership".into());
        let room = canonical_uuid(room_id).ok_or_else(invalid)?;
        let body = match target {
            RoomMemberTarget::UserId(user) => {
                json!({"user_id":canonical_uuid(user).ok_or_else(invalid)?})
            }
            RoomMemberTarget::Email(email) if !email.trim().is_empty() => {
                json!({"email":email.trim()})
            }
            _ => return Err(invalid()),
        };
        let row: RoomMemberReceipt = self
            .command("enrollRoomMember", json!({"roomId":room,"body":body}))
            .await?;
        if row.room_id != room
            || canonical_uuid(&row.member_grant_id).is_none()
            || canonical_uuid(&row.subject_id).is_none()
            || body.get("user_id").is_some_and(|id| id != &row.subject_id)
        {
            return Err(invalid());
        }
        Ok(row)
    }

    /// Create an explicit multiparty room; with a non-empty
    /// agent roster the backend also creates the room session. The receipt
    /// contains configured parent limits (not effective child budgets).
    pub async fn create_room(
        &self,
        agents: &[String],
        options: &RoomCreateOptions,
    ) -> Result<RoomCreated, HyperCliError> {
        self.create_guided_room_with_prompt(agents, options)
            .await
            .map(|r| r.room)
    }

    /// Create a room from guided fields and retain the server's prompt and conflict flag.
    pub async fn create_guided_room_with_prompt(
        &self,
        agents: &[String],
        options: &RoomCreateOptions,
    ) -> Result<RoomWithPrompt<RoomCreated>, HyperCliError> {
        self.create_parent(agents, options.creation_body(agents, false))
            .await
    }

    /// Create a parent with exact Markdown, including an explicit empty string.
    pub async fn create_room_with_prompt(
        &self,
        agents: &[String],
        prompt: &str,
        options: &RoomPromptCreateOptions,
    ) -> Result<RoomWithPrompt<RoomCreated>, HyperCliError> {
        let mut body = json!({
            "agents": agents, "prompt": prompt, "title": options.title,
            "token_limit": options.token_limit, "agent_turn_limit": options.agent_turn_limit,
        });
        if let Some(ref first_message) = options.first_message {
            body["firstMessage"] = json!(first_message);
        }
        self.create_parent(agents, body).await
    }

    async fn create_parent(
        &self,
        agents: &[String],
        body: Value,
    ) -> Result<RoomWithPrompt<RoomCreated>, HyperCliError> {
        check_room_write(body.as_object().expect("parent creation object"), false)?;
        let record: Map<String, Value> = self.command("createRoom", json!({"body":body})).await?;
        with_prompt(&record, Self::creation_receipt(agents, &record)?)
    }

    fn creation_receipt(
        agents: &[String],
        record: &Map<String, Value>,
    ) -> Result<RoomCreated, HyperCliError> {
        let parent = room_parent_from_wire(record)?;
        let session_id = match record.get("session_id") {
            None | Some(Value::Null) if agents.is_empty() => None,
            Some(Value::String(id))
                if !agents.is_empty()
                    && !id.trim().is_empty()
                    && identity_or_self(id) != identity_or_self(&parent.id) =>
            {
                Some(id.clone())
            }
            _ => {
                return Err(HyperCliError::InvalidResponse(
                    "Invalid room creation receipt".into(),
                ))
            }
        };
        Ok(RoomCreated { parent, session_id })
    }

    /// Parent-room catalog record.
    pub async fn get_room(&self, room_id: &str) -> Result<RoomParent, HyperCliError> {
        self.get_room_with_prompt(room_id).await.map(|r| r.room)
    }

    /// Read the parent's Markdown independently of any legacy fields.
    pub async fn get_room_with_prompt(
        &self,
        room_id: &str,
    ) -> Result<RoomWithPrompt<RoomParent>, HyperCliError> {
        let record: Map<String, Value> = self.command("getRoom", json!({"roomId":room_id})).await?;
        with_prompt(&record, room_parent_from_wire(&record)?)
    }

    /// List parent rooms, cursor-paginated.
    pub async fn list_rooms(
        &self,
        cursor: Option<&str>,
    ) -> Result<RoomPage<RoomParent>, HyperCliError> {
        self.list_parents(cursor, room_parent_from_wire).await
    }

    /// List parent records with their optional, exact Markdown.
    pub async fn list_rooms_with_prompt(
        &self,
        cursor: Option<&str>,
    ) -> Result<RoomPage<RoomWithPrompt<RoomParent>>, HyperCliError> {
        self.list_parents(cursor, |row| with_prompt(row, room_parent_from_wire(row)?))
            .await
    }

    async fn list_parents<T>(
        &self,
        cursor: Option<&str>,
        room_parent_from_wire: fn(&Map<String, Value>) -> Result<T, HyperCliError>,
    ) -> Result<RoomPage<T>, HyperCliError> {
        let mut args = json!({});
        if let Some(cursor) = cursor {
            args["query"] = json!({"cursor":cursor});
        }
        let payload: Value = self.command("listRooms", args).await?;
        let invalid = || HyperCliError::InvalidResponse("Invalid Room catalog page".into());
        let rows = payload["items"].as_array().ok_or_else(invalid)?;
        let items = rows
            .iter()
            .map(|row| room_parent_from_wire(row.as_object().ok_or_else(invalid)?))
            .collect::<Result<_, _>>()?;
        let next_cursor = match payload.get("next_cursor") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
            _ => return Err(invalid()),
        };
        Ok(RoomPage { items, next_cursor })
    }

    /// List a room's child sessions.
    pub async fn list_room_sessions(
        &self,
        room_id: &str,
        cursor: Option<&str>,
    ) -> Result<RoomPage<RoomChild>, HyperCliError> {
        let (_, page) = self.room_session_page(room_id, cursor, None).await?;
        Ok(page)
    }

    /// Fetch current native bindings, paged by projected child. No runtime attachment.
    pub async fn list_native_room_sessions(
        &self,
        room_id: &str,
        agent_id: Option<&str>,
        cursor: Option<&str>,
        limit: Option<u32>,
    ) -> Result<RoomPage<NativeRoomSession>, HyperCliError> {
        let invalid = || HyperCliError::InvalidResponse("Invalid native Room session page".into());
        let mut query = json!({"native":true});
        if let Some(agent) = agent_id {
            query["agent_id"] = json!(agent);
        }
        if let Some(cursor) = cursor {
            query["cursor"] = json!(cursor);
        }
        if let Some(limit) = limit {
            query["limit"] = json!(limit);
        }
        let page: RoomPage<NativeRoomSession> = self
            .command("listRoomSessions", json!({"roomId":room_id,"query":query}))
            .await?;
        let parse = |id: &str| uuid::Uuid::parse_str(id).map_err(|_| invalid());
        let room = parse(room_id)?;
        let agent = agent_id.map(parse).transpose()?;
        let mut previous = cursor.map(parse).transpose()?;
        for child in &page.items {
            if child.room_id != room
                || previous.is_some_and(|last| last >= child.session_id)
                || child.agents.is_empty()
            {
                return Err(invalid());
            }
            previous = Some(child.session_id);
            let mut last_agent = None;
            for leg in &child.agents {
                if last_agent.is_some_and(|last| last >= leg.agent_id)
                    || agent.is_some_and(|a| a != leg.agent_id)
                    || (leg.state == NativeBindingState::Bound) != leg.native_session_id.is_some()
                    || leg.native_session_id.as_deref() == Some("")
                {
                    return Err(invalid());
                }
                last_agent = Some(leg.agent_id);
            }
        }
        if page.items.len() > limit.unwrap_or(50) as usize {
            return Err(invalid());
        }
        if let Some(next) = &page.next_cursor {
            if page.items.is_empty() || Some(parse(next)?) != previous {
                return Err(invalid());
            }
        }
        Ok(page)
    }

    /// Read one child catalog page, preserving wire fields such as `updated_at`.
    pub async fn room_session_catalog(
        &self,
        room_id: &str,
        cursor: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Value, HyperCliError> {
        let (payload, page) = self.room_session_page(room_id, cursor, limit).await?;
        // The typed projection discards budgets for unjoined children. A raw
        // catalog must never expose fields outside their public summary either.
        for (index, child) in page.items.iter().enumerate() {
            if child.has_access == Some(false)
                && payload["items"][index].as_object().is_some_and(|row| {
                    row.keys().any(|key| {
                        !matches!(key.as_str(), "id" | "room_id" | "title" | "has_access")
                    })
                })
            {
                return Err(HyperCliError::InvalidResponse(
                    "Invalid unjoined child summary".into(),
                ));
            }
        }
        Ok(payload)
    }

    async fn room_session_page(
        &self,
        room_id: &str,
        cursor: Option<&str>,
        limit: Option<u32>,
    ) -> Result<(Value, RoomPage<RoomChild>), HyperCliError> {
        let mut args = json!({"roomId":room_id});
        if let Some(cursor) = cursor {
            args["query"] = json!({"cursor":cursor});
        }
        if let Some(limit) = limit {
            args["query"]["limit"] = json!(limit);
        }
        let payload: Value = self.command("listRoomSessions", args).await?;
        let invalid = || HyperCliError::InvalidResponse("Invalid room session page".into());
        let records = payload
            .get("items")
            .and_then(Value::as_array)
            .ok_or_else(invalid)?;
        let next_cursor = match payload.get("next_cursor") {
            None | Some(Value::Null) => None,
            Some(Value::String(cursor)) if !cursor.trim().is_empty() => Some(cursor.clone()),
            _ => return Err(invalid()),
        };
        let items = records
            .iter()
            .map(|record| Self::child(record.as_object().ok_or_else(invalid)?, room_id))
            .collect::<Result<_, _>>()?;
        Ok((payload, RoomPage { items, next_cursor }))
    }

    /// Create one more child session in an existing room.
    pub async fn create_room_session(
        &self,
        room_id: &str,
        agents: &[String],
        options: &RoomCreateOptions,
    ) -> Result<RoomChild, HyperCliError> {
        let body = options.creation_body(agents, true);
        check_room_write(body.as_object().expect("child creation object"), false)?;
        let record: Map<String, Value> = self
            .command("createRoomSession", json!({"roomId":room_id,"body":body}))
            .await?;
        let child = Self::child(&record, room_id)?;
        if child.has_access == Some(false) {
            return Err(HyperCliError::InvalidResponse(
                "Invalid room creation access".into(),
            ));
        }
        Ok(child)
    }

    fn child(record: &Map<String, Value>, room_id: &str) -> Result<RoomChild, HyperCliError> {
        let invalid = || HyperCliError::InvalidResponse("Invalid room session record".into());
        let parent = record
            .get("room_id")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let id = record
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        if id.trim().is_empty()
            || parent.trim().is_empty()
            || identity_or_self(parent) != identity_or_self(room_id)
            || identity_or_self(id) == identity_or_self(parent)
        {
            return Err(invalid());
        }
        let has_access = child_access(record)?;
        let budget = |key: &str| {
            if has_access == Some(false) {
                Ok(None)
            } else {
                nullable_limit(record, key)
            }
        };
        Ok(RoomChild {
            id: id.to_owned(),
            has_access,
            room_id: parent.to_owned(),
            title: match record.get("title") {
                None | Some(Value::Null) => None,
                Some(Value::String(title)) => Some(title.clone()),
                _ => return Err(invalid()),
            },
            token_limit: budget("token_limit")?,
            agent_turn_limit: budget("agent_turn_limit")?,
        })
    }

    /// Child-session room record.
    pub async fn get_room_session(&self, session_id: &str) -> Result<RoomRecord, HyperCliError> {
        let record = self.get_room_session_with_prompt(session_id).await?;
        Ok(record.room)
    }

    /// Read shared Markdown through a child, without introducing a child override.
    pub async fn get_room_session_with_prompt(
        &self,
        session_id: &str,
    ) -> Result<RoomWithPrompt<RoomRecord>, HyperCliError> {
        let row: Map<String, Value> = self
            .command("getRoomSession", json!({"sessionId":session_id}))
            .await?;
        with_prompt(&row, room_record_from_wire(&row)?)
    }

    /// Read standalone session limits over HTTP.
    pub async fn get_session_budgets(
        &self,
        session_id: &str,
    ) -> Result<SessionBudgets, HyperCliError> {
        let request = self
            .client
            .sessions()
            .request(Method::GET, &[session_id, "budgets"])?;
        checked_budgets(&crate::SessionsClient::read(request).await?)
    }

    /// Patch standalone limits over HTTP. An omitted field stays unchanged.
    pub async fn update_session_budgets(
        &self,
        session_id: &str,
        patch: &SessionBudgetPatch,
    ) -> Result<SessionBudgets, HyperCliError> {
        let request = self
            .client
            .sessions()
            .request(Method::PATCH, &[session_id, "budgets"])?
            .json(patch);
        checked_budgets(&crate::SessionsClient::read(request).await?)
    }

    /// Read a Room child's limits over the product socket.
    pub async fn get_room_session_budgets(
        &self,
        session_id: &str,
    ) -> Result<SessionBudgets, HyperCliError> {
        let record: Map<String, Value> = self
            .command("getSessionBudgets", json!({"sessionId":session_id}))
            .await?;
        checked_budgets(&record)
    }

    /// Patch a Room child's limits over the product socket.
    pub async fn update_room_session_budgets(
        &self,
        session_id: &str,
        patch: &SessionBudgetPatch,
    ) -> Result<SessionBudgets, HyperCliError> {
        let record: Map<String, Value> = self
            .command(
                "updateSessionBudgets",
                json!({"sessionId":session_id,"body":patch}),
            )
            .await?;
        checked_budgets(&record)
    }
}

impl RoomsClient<'_> {
    /// Rename the parent room. `None` clears its label.
    pub async fn rename_room(
        &self,
        room_id: &str,
        title: Option<&str>,
    ) -> Result<RoomParent, HyperCliError> {
        self.update_room(
            room_id,
            &RoomUpdateOptions {
                title: Some(title.map(str::to_owned)),
                ..Default::default()
            },
        )
        .await
    }

    /// Owner-edit a room's brief, policy knobs, or status.
    /// Omitted fields are preserved; `Some(None)` clears brief text; policy
    /// changes take effect at the next human-message epoch.
    pub async fn update_room(
        &self,
        room_id: &str,
        patch: &RoomUpdateOptions,
    ) -> Result<RoomParent, HyperCliError> {
        self.update_room_parent(room_id, &Self::parent_patch(patch))
            .await
    }

    /// Replace the parent Markdown ("" clears). Non-brief edits may accompany it.
    pub async fn update_room_with_prompt(
        &self,
        room_id: &str,
        prompt: &str,
        patch: &RoomUpdateOptions,
    ) -> Result<RoomWithPrompt<RoomParent>, HyperCliError> {
        let mut body = Self::parent_patch(patch);
        body.insert("prompt".into(), json!(prompt));
        self.update_room_parent_with_prompt(room_id, &body).await
    }

    fn parent_patch(patch: &RoomUpdateOptions) -> Map<String, Value> {
        let mut body = Map::new();
        if let Some(title) = optional_string(optional_some(&patch.title)) {
            body.insert("title".into(), title);
        }
        if let Some(purpose) = optional_string(optional_some(&patch.purpose)) {
            body.insert("purpose".into(), purpose);
        }
        if let Some(style) = optional_string(optional_some(&patch.style)) {
            body.insert("style".into(), style);
        }
        if let Some(rules) = &patch.rules {
            body.insert("rules".into(), json!(rules));
        }
        if let Some(status) = &patch.status {
            body.insert("status".into(), json!(status));
        }
        if let Some(token_limit) = patch.token_limit {
            body.insert("token_limit".into(), json!(token_limit));
        }
        if let Some(agent_turn_limit) = patch.agent_turn_limit {
            body.insert("agent_turn_limit".into(), json!(agent_turn_limit));
        }
        body
    }

    /// Granular room-parent patch passthrough for
    /// callers composing patch bodies their own way, mirroring the sibling
    /// SDKs' `updateRoomParent`.
    pub async fn update_room_parent(
        &self,
        room_id: &str,
        body: &Map<String, Value>,
    ) -> Result<RoomParent, HyperCliError> {
        self.update_room_parent_with_prompt(room_id, body)
            .await
            .map(|r| r.room)
    }

    /// Patch only supplied fields, including explicit nulls, and retain prompt metadata.
    pub async fn update_room_parent_with_prompt(
        &self,
        room_id: &str,
        body: &Map<String, Value>,
    ) -> Result<RoomWithPrompt<RoomParent>, HyperCliError> {
        check_room_write(body, true)?;
        let record: Map<String, Value> = self
            .command("updateRoom", json!({"roomId":room_id,"body":body}))
            .await?;
        let parent = room_parent_from_wire(&record)?;
        if identity_or_self(&parent.id) != identity_or_self(room_id) {
            return Err(HyperCliError::InvalidResponse(
                "Mismatched room update receipt".into(),
            ));
        }
        with_prompt(&record, parent)
    }

    /// Commit one authenticated human room message. Fanout stays
    /// backend-owned: the reply carries the canonical message identity, its
    /// epoch, and the per-agent delivery map; automatic agent turns are
    /// neither awaited nor relayed.
    pub async fn create_room_message(
        &self,
        session_id: &str,
        body: &str,
        options: &RoomMessageOptions<'_>,
    ) -> Result<RoomMessage, HyperCliError> {
        let mut body_json = Map::new();
        body_json.insert("body".into(), json!(body));
        let expected = options
            .message_id
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if canonical_uuid(&expected).is_none() {
            return Err(HyperCliError::InvalidResponse(
                "Invalid Room message UUID".into(),
            ));
        }
        body_json.insert("message_id".into(), json!(expected));
        if let Some(reply_to) = options.reply_to {
            body_json.insert("reply_to".into(), json!(reply_to));
        }
        if !options.mentions.is_empty() {
            body_json.insert("mentions".into(), json!(options.mentions));
        }
        if !options.attachment_ids.is_empty() {
            body_json.insert("attachment_ids".into(), json!(options.attachment_ids));
        }
        let record: Map<String, Value> = self
            .command(
                "createRoomMessage",
                json!({"sessionId":session_id,"body":body_json}),
            )
            .await?;
        let receipt_session = record
            .get("session_id")
            .or_else(|| record.get("sessionId"))
            .and_then(Value::as_str)
            .ok_or_else(|| {
                HyperCliError::InvalidResponse(
                    "Outcome unknown: room message receipt does not identify the submitted message."
                        .into(),
                )
            })?;
        if identity_or_self(receipt_session) != identity_or_self(session_id) {
            return Err(HyperCliError::InvalidResponse(
                "Outcome unknown: room message receipt does not identify the submitted message."
                    .into(),
            ));
        }
        let Some(message_id) = record
            .get("message_id")
            .or_else(|| record.get("messageId"))
            .and_then(Value::as_str)
            .filter(|message_id| !message_id.trim().is_empty())
        else {
            return Err(HyperCliError::InvalidResponse(
                "Outcome unknown: room message receipt does not identify the submitted message."
                    .into(),
            ));
        };
        if identity_or_self(message_id) != identity_or_self(&expected) {
            return Err(HyperCliError::InvalidResponse(
                "Outcome unknown: receipt does not identify the submitted message.".into(),
            ));
        }
        // A 2xx alone cannot establish what was committed or delivered. Older
        // servers omit sender_kind and mentions, but never the delivery map.
        if record.get("body").and_then(Value::as_str) != Some(body)
            || record.get("reply_to").filter(|v| !v.is_null()) != body_json.get("reply_to")
            || !record.get("seq").is_some_and(Value::is_u64)
            || ["sender_id", "epoch_id"].iter().any(|key| {
                !record
                    .get(*key)
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty())
            })
            || !record.get("sender_name").is_some_and(Value::is_string)
            || record
                .get("sender_kind")
                .is_some_and(|kind| kind.as_str() != Some("user"))
            || record.get("mentions").is_some_and(|value| {
                !value
                    .as_array()
                    .is_some_and(|items| items.iter().all(Value::is_string))
            })
            || !record
                .get("fanout")
                .and_then(Value::as_object)
                .is_some_and(|entries| {
                    entries
                        .iter()
                        .all(|(id, value)| !id.trim().is_empty() && value.is_boolean())
                })
        {
            return Err(HyperCliError::InvalidResponse(
                "Outcome unknown: invalid room message receipt".into(),
            ));
        }
        Ok(room_message_from_wire(&record, receipt_session, message_id))
    }

    /// Grant access to this child only, by account id.
    /// The user must already be a current parent member; pass the current
    /// member grant id to require that exact period.
    pub async fn add_participant(
        &self,
        session_id: &str,
        user_id: &str,
        member_grant_id: Option<&str>,
    ) -> Result<RoomParticipantReceipt, HyperCliError> {
        self.add_participant_with_prompt(session_id, user_id, member_grant_id)
            .await
            .map(|r| r.room)
    }

    /// Same grant, retaining current parent Markdown and conflict status.
    pub async fn add_participant_with_prompt(
        &self,
        session_id: &str,
        user_id: &str,
        member_grant_id: Option<&str>,
    ) -> Result<RoomWithPrompt<RoomParticipantReceipt>, HyperCliError> {
        self.add_room_participant_with_prompt(
            session_id,
            &RoomMemberTarget::UserId(user_id.into()),
            member_grant_id,
        )
        .await
    }

    /// Grant access to this child by parent-member account email; the
    /// address must resolve to exactly one existing HyperCLI account.
    pub async fn add_participant_by_email(
        &self,
        session_id: &str,
        email: &str,
    ) -> Result<RoomParticipantReceipt, HyperCliError> {
        self.add_participant_by_email_with_prompt(session_id, email)
            .await
            .map(|r| r.room)
    }

    /// Same email grant, retaining current parent Markdown and conflict status.
    pub async fn add_participant_by_email_with_prompt(
        &self,
        session_id: &str,
        email: &str,
    ) -> Result<RoomWithPrompt<RoomParticipantReceipt>, HyperCliError> {
        self.add_room_participant_with_prompt(
            session_id,
            &RoomMemberTarget::Email(email.into()),
            None,
        )
        .await
    }

    /// Upload one room attachment: raw `application/octet-stream` bytes in,
    /// attachment identity and the backend-owned per-agent delivery report
    /// out. Delivery is not awaited.
    pub async fn upload_room_attachment(
        &self,
        session_id: &str,
        data: Vec<u8>,
        name: &str,
        mime_type: &str,
    ) -> Result<RoomAttachment, HyperCliError> {
        crate::client::check_upload_size(data.len() as u64, crate::RUNNER_FILE_MAX_BYTES, "Room")?;
        let request = self
            .client
            .sessions()
            .request(Method::POST, &[session_id, "room", "attachments"])?
            .query(&[("name", name), ("mime_type", mime_type)])
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .body(data);
        let record = crate::SessionsClient::read(request).await?;
        room_attachment_from_wire(&record)
    }

    /// Add an existing human by ID or email, including when managing an unjoined child.
    /// Use the current grant ID to pin the membership period.
    pub async fn add_room_participant(
        &self,
        session_id: &str,
        target: &RoomMemberTarget,
        member_grant_id: Option<&str>,
    ) -> Result<RoomParticipantReceipt, HyperCliError> {
        self.add_room_participant_with_prompt(session_id, target, member_grant_id)
            .await
            .map(|r| r.room)
    }

    /// Add a participant with an optional membership period and retain prompt metadata
    /// when the caller can access the child session.
    pub async fn add_room_participant_with_prompt(
        &self,
        session_id: &str,
        target: &RoomMemberTarget,
        member_grant_id: Option<&str>,
    ) -> Result<RoomWithPrompt<RoomParticipantReceipt>, HyperCliError> {
        let mut body = match target {
            RoomMemberTarget::UserId(id) => json!({"user_id": id}),
            RoomMemberTarget::Email(email) => json!({"email": email.trim()}),
        };
        if let Some(id) = member_grant_id {
            body["member_grant_id"] = json!(id);
        }
        let row: Map<String, Value> = self
            .command(
                "addRoomParticipant",
                json!({"sessionId":session_id,"body":body}),
            )
            .await?;
        let invalid = || HyperCliError::InvalidResponse("Invalid participant receipt".into());
        let child = identity_or_self(session_id);
        let received = row.get("id").and_then(Value::as_str).ok_or_else(invalid)?;
        if identity_or_self(received) != child {
            return Err(invalid());
        }
        if child_access(&row)? == Some(false) {
            let room_id = row
                .get("room_id")
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty() && identity_or_self(id) != child)
                .ok_or_else(invalid)?;
            let title = match row.get("title") {
                Some(Value::String(title)) => Some(title.clone()),
                Some(Value::Null) => None,
                _ => return Err(invalid()),
            };
            return Ok(RoomWithPrompt {
                room: RoomParticipantReceipt::Unjoined(RoomChild {
                    id: child,
                    room_id: room_id.into(),
                    title,
                    has_access: Some(false),
                    token_limit: None,
                    agent_turn_limit: None,
                }),
                prompt: None,
                prompt_conflict: None,
            });
        }
        let room = room_record_from_wire(&row)?;
        with_prompt(&row, RoomParticipantReceipt::Joined(Box::new(room)))
    }

    /// Add your agent as a chat participant in this child.
    pub async fn add_room_agent(
        &self,
        session_id: &str,
        agent_id: &str,
    ) -> Result<RoomAgentReceipt, HyperCliError> {
        let invalid = || HyperCliError::InvalidResponse("Invalid room agent receipt".into());
        let session = canonical_uuid(session_id)
            .ok_or_else(|| HyperCliError::InvalidResponse("Invalid session UUID".into()))?;
        let agent = canonical_uuid(agent_id)
            .ok_or_else(|| HyperCliError::InvalidResponse("Invalid agent UUID".into()))?;
        let receipt: RoomAgentReceipt = self
            .command(
                "addRoomAgent",
                json!({"sessionId":session,"body":{"agent_id":agent}}),
            )
            .await?;
        if receipt.session_id != session
            || receipt.agent_id != agent
            || canonical_uuid(&receipt.member_grant_id).is_none()
            || canonical_uuid(&receipt.grant_id).is_none()
        {
            return Err(invalid());
        }
        Ok(receipt)
    }

    /// List grant periods for a room or session resource.
    pub async fn list_grants(
        &self,
        resource: GrantResource,
        resource_id: &str,
        cursor: Option<&str>,
    ) -> Result<Vec<GrantPeriod>, HyperCliError> {
        let payload: Value = match resource {
            GrantResource::Sessions => {
                let mut request = self
                    .client
                    .sessions()
                    .request(Method::GET, &[resource_id, "grants"])?;
                if let Some(cursor) = cursor {
                    request = request.query(&[("cursor", cursor)]);
                }
                crate::SessionsClient::read(request).await?
            }
            GrantResource::Rooms | GrantResource::RoomSessions => {
                let mut args = resource.fields(resource_id);
                if let Some(cursor) = cursor {
                    args["query"] = json!({"cursor":cursor});
                }
                let op = if resource == GrantResource::Rooms {
                    "listRoomGrants"
                } else {
                    "listSessionGrants"
                };
                self.command(op, args).await?
            }
        };
        let grants = payload
            .as_array()
            .ok_or_else(|| HyperCliError::InvalidResponse("Expected an array of grants".into()))?;
        grants.iter().map(grant_period_from_wire).collect()
    }

    /// Appoint an existing human member. Reuse `grant_id` when retrying the appointment.
    pub async fn issue_room_admin(
        &self,
        room_id: &str,
        grant_id: &str,
        user_id: &str,
        member_grant_id: &str,
    ) -> Result<GrantPeriod, HyperCliError> {
        self.change_room_role(room_id, grant_id, user_id, member_grant_id, "admin")
            .await
    }

    /// As owner, replace the current admin grant with a member grant.
    pub async fn demote_room_admin(
        &self,
        room_id: &str,
        grant_id: &str,
        user_id: &str,
        member_grant_id: &str,
    ) -> Result<GrantPeriod, HyperCliError> {
        self.change_room_role(room_id, grant_id, user_id, member_grant_id, "member")
            .await
    }

    async fn change_room_role(
        &self,
        room_id: &str,
        grant_id: &str,
        user_id: &str,
        member_grant_id: &str,
        role: &str,
    ) -> Result<GrantPeriod, HyperCliError> {
        if member_grant_id.trim().is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "A room role change requires the current member grant".into(),
            ));
        }
        let body = json!({
            "subject_type":"user", "subject_id":user_id,
            "member_grant_id":member_grant_id, "role":role,
        });
        let record: Value = self
            .command(
                "issueRoomMember",
                json!({"roomId":room_id,"grantId":grant_id,"body":body}),
            )
            .await?;
        let period = grant_period_from_wire(&record)?;
        checked_grant(
            period,
            GrantResource::Rooms,
            room_id,
            grant_id,
            Some(("user", user_id, role, Some(member_grant_id))),
        )
    }

    /// For a child, supply the current Room grant ID. The receipt can bind to the
    /// original admission. Agent grants alone do not add a chat participant.
    pub async fn issue_member(
        &self,
        resource: GrantResource,
        resource_id: &str,
        grant_id: &str,
        subject: &RoomGrantSubject<'_>,
    ) -> Result<GrantPeriod, HyperCliError> {
        if resource == GrantResource::Rooms && subject.subject_type == "user" {
            return Err(HyperCliError::InvalidResponse(
                "Use invite_room_member for people".into(),
            ));
        }
        let body = json!({"subject_type":subject.subject_type,"subject_id":subject.subject_id,"member_grant_id":subject.member_grant_id});
        let record = self
            .change_member(resource, resource_id, grant_id, Some(body))
            .await?;
        let period = grant_period_from_wire(&record)?;
        checked_grant(
            period,
            resource,
            resource_id,
            grant_id,
            Some((
                subject.subject_type,
                subject.subject_id,
                "member",
                subject.member_grant_id,
            )),
        )
    }

    /// Revoke one issued grant period by id.
    pub async fn revoke_member(
        &self,
        resource: GrantResource,
        resource_id: &str,
        grant_id: &str,
    ) -> Result<GrantPeriod, HyperCliError> {
        let record = self
            .change_member(resource, resource_id, grant_id, None)
            .await?;
        let period = grant_period_from_wire(&record)?;
        checked_grant(period, resource, resource_id, grant_id, None)
    }

    async fn change_member(
        &self,
        resource: GrantResource,
        id: &str,
        grant: &str,
        body: Option<Value>,
    ) -> Result<Value, HyperCliError> {
        let op = match (resource, body.is_some()) {
            (GrantResource::Sessions, issue) => {
                let mut path = vec![id, "grants", grant];
                if !issue {
                    path.push("revoke");
                }
                let mut request = self.client.sessions().request(Method::POST, &path)?;
                if let Some(body) = body {
                    request = request.json(&body);
                }
                return crate::SessionsClient::read(request).await;
            }
            (GrantResource::Rooms, true) => "issueRoomMember",
            (GrantResource::Rooms, false) => "revokeRoomMember",
            (GrantResource::RoomSessions, true) => "issueSessionMember",
            (GrantResource::RoomSessions, false) => "revokeSessionMember",
        };
        let mut args = resource.fields(id);
        args["grantId"] = json!(grant);
        if let Some(body) = body {
            args["body"] = body;
        }
        self.command(op, args).await
    }
}

/// Message composition options for [`RoomsClient::create_room_message`].
#[derive(Default)]
pub struct RoomMessageOptions<'ids> {
    /// Supply a UUID for an explicit retry. None generates a fresh UUID per call.
    pub message_id: Option<&'ids str>,
    /// Canonical identity of the message this one replies to.
    pub reply_to: Option<&'ids str>,
    /// Agent ids the message explicitly names.
    pub mentions: &'ids [String],
    /// Room attachments referenced by id.
    pub attachment_ids: &'ids [String],
}

/// Subject of a grant issuance.
pub struct RoomGrantSubject<'subject> {
    pub subject_type: &'subject str,
    pub subject_id: &'subject str,
    pub member_grant_id: Option<&'subject str>,
}

fn child_access(record: &Map<String, Value>) -> Result<Option<bool>, HyperCliError> {
    match record.get("has_access") {
        None => Ok(None),
        Some(Value::Bool(access)) => Ok(Some(*access)),
        _ => Err(HyperCliError::InvalidResponse(
            "Invalid child access".into(),
        )),
    }
}

fn checked_grant(
    period: GrantPeriod,
    resource: GrantResource,
    resource_id: &str,
    grant_id: &str,
    issue: Option<(&str, &str, &str, Option<&str>)>,
) -> Result<GrantPeriod, HyperCliError> {
    let target = match resource {
        GrantResource::Rooms => period.room_id.as_deref(),
        GrantResource::Sessions | GrantResource::RoomSessions => period.session_id.as_deref(),
    };
    let matches_action = match issue {
        // Human role changes preserve the original admission. Agents have
        // no role transitions, so the exact requested parent must be echoed.
        Some((kind, id, role, parent)) => {
            period.subject_type == kind
                && identity_or_self(&period.subject_id) == identity_or_self(id)
                && period.role == role
                && match (parent, period.member_grant_id.as_deref()) {
                    (Some(expected), Some(actual)) => {
                        kind == "user" || identity_or_self(expected) == identity_or_self(actual)
                    }
                    (None, None) => true,
                    _ => false,
                }
        }
        None => period
            .revoked_at
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty()),
    };
    if !matches_action
        || identity_or_self(&period.id) != identity_or_self(grant_id)
        || !target.is_some_and(|id| identity_or_self(id) == identity_or_self(resource_id))
    {
        return Err(HyperCliError::InvalidResponse(
            "Mismatched grant receipt".into(),
        ));
    }
    Ok(period)
}

/// Decode one grant period from the wire; uncertain shapes are errors, never
/// defaulted grants.
fn grant_period_from_wire(grant: &Value) -> Result<GrantPeriod, HyperCliError> {
    let decode = || {
        Some(GrantPeriod {
            id: str_field(grant, "id")?,
            room_id: opt_str_field(grant, "room_id")?,
            session_id: opt_str_field(grant, "session_id")?,
            subject_type: str_field(grant, "subject_type")?,
            subject_id: str_field(grant, "subject_id")?,
            role: str_field(grant, "role")?,
            created_at: str_field(grant, "created_at")?,
            created_by_type: str_field(grant, "created_by_type")?,
            created_by_id: str_field(grant, "created_by_id")?,
            revoked_at: opt_str_field(grant, "revoked_at")?,
            revoked_by_type: match opt_str_field(grant, "revoked_by_type")? {
                Some(kind) if !matches!(kind.as_str(), "user" | "agent" | "system") => return None,
                value => value,
            },
            revoked_by_id: opt_str_field(grant, "revoked_by_id")?,
            member_grant_id: opt_str_field(grant, "member_grant_id")?,
            issued_under_room_grant_id: opt_str_field(grant, "issued_under_room_grant_id")?,
            revoked_under_room_grant_id: opt_str_field(grant, "revoked_under_room_grant_id")?,
            removed_with_member_grant_id: opt_str_field(grant, "removed_with_member_grant_id")?,
        })
    };
    decode().ok_or_else(|| HyperCliError::InvalidResponse("Invalid grant period".into()))
}

fn str_field(record: &Value, key: &str) -> Option<String> {
    record
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned)
}

fn opt_str_field(record: &Value, key: &str) -> Option<Option<String>> {
    match record.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(_) => str_field(record, key).map(Some),
    }
}
