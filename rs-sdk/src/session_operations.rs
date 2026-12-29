//! Explicit product actions and request-local session evidence.
use crate::rooms::{canonical_uuid, room_parent_from_wire, with_prompt};
use crate::{HyperCliError, RoomParent, RoomWithPrompt, RoomsClient, SessionsClient};
use reqwest::{Method, RequestBuilder, StatusCode};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[derive(Debug, thiserror::Error)]
pub enum SessionOperationError {
    #[error("Session operation returned HTTP {status}")]
    Http { status: StatusCode, detail: Value },
    #[error(transparent)]
    Client(#[from] HyperCliError),
}

impl SessionOperationError {
    pub fn status(&self) -> Option<StatusCode> {
        match self {
            Self::Http { status, .. } => Some(*status),
            Self::Client(e) => e.status(),
        }
    }
}

fn invalid() -> SessionOperationError {
    HyperCliError::InvalidResponse("Invalid session operation receipt".into()).into()
}

fn id(value: &str) -> Result<String, SessionOperationError> {
    if value.trim().is_empty() || matches!(value, "." | "..") {
        return Err(invalid());
    }
    Ok(canonical_uuid(value).unwrap_or_else(|| value.into()))
}

async fn response(
    request: RequestBuilder,
    expected: StatusCode,
) -> Result<reqwest::Response, SessionOperationError> {
    let response = request
        .send()
        .await
        .map_err(|e| HyperCliError::Transport(e.without_url().to_string()))?;
    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        let detail = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|mut body| body.get_mut("detail").map(Value::take))
            .unwrap_or(Value::String(text));
        return Err(SessionOperationError::Http { status, detail });
    }
    if status != expected {
        return Err(invalid());
    }
    Ok(response)
}

async fn read<T: DeserializeOwned>(request: RequestBuilder) -> Result<T, SessionOperationError> {
    let bytes = response(request, StatusCode::OK)
        .await?
        .bytes()
        .await
        .map_err(|e| HyperCliError::Transport(e.without_url().to_string()))?;
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}

// Serde's default struct decoder also accepts positional arrays, and unit
// enums accept externally tagged objects. Product records are JSON objects
// with string discriminators, including when decoded outside the client.
#[derive(Deserialize)]
#[serde(transparent)]
struct Record(Map<String, Value>);

impl Record {
    fn field<T: DeserializeOwned>(&mut self, key: &str) -> Result<T, &'static str> {
        let value = self.0.remove(key).ok_or("Missing session field")?;
        serde_json::from_value(value).map_err(|_| "Invalid session field")
    }

    fn literal<T: DeserializeOwned>(&mut self, key: &str) -> Result<T, &'static str> {
        if !self
            .0
            .get(key)
            .is_some_and(|v| v.is_string() || v.is_null())
        {
            return Err("Expected a string discriminator");
        }
        self.field(key)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResubmitState {
    Queued,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "Record")]
pub struct SessionMessageResubmit {
    pub session_id: String,
    pub seq: u64,
    pub message_id: Option<String>,
    pub state: ResubmitState,
}

impl TryFrom<Record> for SessionMessageResubmit {
    type Error = &'static str;

    fn try_from(mut row: Record) -> Result<Self, Self::Error> {
        Ok(Self {
            session_id: row.field("session_id")?,
            seq: row.field("seq")?,
            message_id: row.field("message_id")?,
            state: row.literal("state")?,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptCapabilityStatus {
    Unknown,
    Observed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "Record")]
pub struct SessionPromptCapabilities {
    pub session_id: String,
    pub agent_id: String,
    pub status: PromptCapabilityStatus,
    pub leg_id: Option<String>,
    pub prompt_capabilities: Option<Map<String, Value>>,
}

impl TryFrom<Record> for SessionPromptCapabilities {
    type Error = &'static str;

    fn try_from(mut row: Record) -> Result<Self, Self::Error> {
        Ok(Self {
            session_id: row.field("session_id")?,
            agent_id: row.field("agent_id")?,
            status: row.literal("status")?,
            leg_id: row.field("leg_id")?,
            prompt_capabilities: row.field("prompt_capabilities")?,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomEventType {
    RoomEpoch,
    RoomKickoff,
    RoomTurnAdmitted,
    RoomTurnRejected,
    RoomTurnCompleted,
    RoomParticipantAdded,
    RoomAttachment,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomEventPhase {
    Admission,
    Publication,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "Record")]
pub struct RoomEvent {
    pub seq: u64,
    #[serde(rename = "type")]
    pub event_type: RoomEventType,
    pub phase: Option<RoomEventPhase>,
    pub attempt_id: Option<String>,
    pub epoch_id: Option<String>,
    pub agent_id: Option<String>,
    pub trigger_message_id: Option<String>,
    pub turn_ordinal: Option<i64>,
    pub code: Option<String>,
    pub message: Option<String>,
    pub usage_total: Option<i64>,
    pub actor_id: Option<String>,
    pub user_id: Option<String>,
    pub created_at: String,
}

impl TryFrom<Record> for RoomEvent {
    type Error = &'static str;

    fn try_from(mut row: Record) -> Result<Self, Self::Error> {
        Ok(Self {
            seq: row.field("seq")?,
            event_type: row.literal("type")?,
            phase: row.literal("phase")?,
            attempt_id: row.field("attempt_id")?,
            epoch_id: row.field("epoch_id")?,
            agent_id: row.field("agent_id")?,
            trigger_message_id: row.field("trigger_message_id")?,
            turn_ordinal: row.field("turn_ordinal")?,
            code: row.field("code")?,
            message: row.field("message")?,
            usage_total: row.field("usage_total")?,
            actor_id: row.field("actor_id")?,
            user_id: row.field("user_id")?,
            created_at: row.field("created_at")?,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "Record")]
pub struct SessionDeleted {
    pub id: String,
    pub room_id: Option<String>,
    pub status: String,
    pub deleted_at: String,
}

fn valid_deletion_timestamp(value: &str) -> bool {
    // Chrono also permits year zero, leap seconds, alternate separators and Unicode minus.
    value.is_ascii()
        && !value.starts_with("0000")
        && value.get(10..11) == Some("T")
        && value.get(17..19) != Some("60")
        && !value.ends_with('z')
        && chrono::DateTime::parse_from_rfc3339(value).is_ok()
}

impl TryFrom<Record> for SessionDeleted {
    type Error = &'static str;

    fn try_from(mut row: Record) -> Result<Self, Self::Error> {
        let receipt = Self {
            id: row.field("id")?,
            room_id: row.field("room_id")?,
            status: row.field("status")?,
            deleted_at: row.field("deleted_at")?,
        };
        if !row.0.is_empty()
            || receipt.status != "deleted"
            || canonical_uuid(&receipt.id).as_ref() != Some(&receipt.id)
            || receipt.room_id.as_ref().is_some_and(|room| {
                room == &receipt.id || canonical_uuid(room).as_ref() != Some(room)
            })
            || !valid_deletion_timestamp(&receipt.deleted_at)
        {
            return Err("Invalid session deletion receipt");
        }
        Ok(receipt)
    }
}

impl SessionsClient<'_> {
    /// Delete one platform conversation, leaving its parent and siblings intact.
    pub async fn delete_session(
        &self,
        session_id: &str,
    ) -> Result<SessionDeleted, SessionOperationError> {
        let session = canonical_uuid(session_id).ok_or_else(invalid)?;
        let receipt: SessionDeleted = read(self.request(Method::DELETE, &[&session])?).await?;
        if receipt.id != session {
            return Err(invalid());
        }
        Ok(receipt)
    }

    /// Explicit owner action only. Multi-leg sessions require an agent selection.
    pub async fn resubmit_session_message(
        &self,
        session_id: &str,
        seq: u64,
        agent_id: Option<&str>,
    ) -> Result<SessionMessageResubmit, SessionOperationError> {
        let session = id(session_id)?;
        if !(1..(1 << 53)).contains(&seq) {
            return Err(invalid());
        }
        let mut req = self.request(
            Method::POST,
            &[&session, "messages", &seq.to_string(), "resubmit"],
        )?;
        if let Some(agent) = agent_id {
            req = req.query(&[("agent_id", id(agent)?)]);
        }
        let row: SessionMessageResubmit = read(req).await?;
        if row.session_id != session || row.seq != seq {
            return Err(invalid());
        }
        Ok(row)
    }

    /// Empty 202 acknowledges background reconciliation only.
    pub async fn request_session_import(
        &self,
        session_id: &str,
    ) -> Result<(), SessionOperationError> {
        let req = self.request(Method::POST, &[&id(session_id)?, "import"])?;
        let bytes = response(req, StatusCode::ACCEPTED)
            .await?
            .bytes()
            .await
            .map_err(|e| HyperCliError::Transport(e.without_url().to_string()))?;
        if !bytes.is_empty() {
            return Err(invalid());
        }
        Ok(())
    }

    /// Observe this leg once, preserving absent and false capability flags.
    pub async fn get_session_prompt_capabilities(
        &self,
        session_id: &str,
        agent_id: &str,
    ) -> Result<SessionPromptCapabilities, SessionOperationError> {
        let session = id(session_id)?;
        let agent = id(agent_id)?;
        let req = self
            .request(Method::GET, &[&session, "capabilities"])?
            .query(&[("agent_id", &agent)])
            .header("Cache-Control", "no-store");
        let row: SessionPromptCapabilities = read(req).await?;
        if row.session_id != session || row.agent_id != agent {
            return Err(invalid());
        }
        if let Some(caps) = &row.prompt_capabilities {
            if row.status == PromptCapabilityStatus::Unknown
                || ["image", "audio", "embeddedContext"]
                    .iter()
                    .any(|k| caps.get(*k).is_some_and(|v| !v.is_boolean()))
            {
                return Err(invalid());
            }
        }
        Ok(row)
    }
}

fn command_error(e: HyperCliError) -> SessionOperationError {
    match e {
        HyperCliError::RoomStatus { status, detail } => {
            SessionOperationError::Http { status, detail }
        }
        other => other.into(),
    }
}
impl RoomsClient<'_> {
    /// Delete only this Room child. For a DM use `sessions().delete_session`.
    pub async fn delete_session(
        &self,
        session_id: &str,
    ) -> Result<SessionDeleted, SessionOperationError> {
        let session = canonical_uuid(session_id).ok_or_else(invalid)?;
        let receipt: SessionDeleted = self
            .command("deleteSession", json!({"sessionId":session}))
            .await
            .map_err(command_error)?;
        if receipt.id != session || receipt.room_id.is_none() {
            return Err(invalid());
        }
        Ok(receipt)
    }

    /// Ordered policy evidence for a child session.
    pub async fn get_room_events(
        &self,
        session_id: &str,
    ) -> Result<Vec<RoomEvent>, SessionOperationError> {
        let events: Vec<RoomEvent> = self
            .command("getRoomEvents", json!({"sessionId":id(session_id)?}))
            .await
            .map_err(command_error)?;
        if events
            .iter()
            .any(|e| e.seq == 0 || e.created_at.trim().is_empty())
        {
            return Err(invalid());
        }
        Ok(events)
    }

    /// Tombstone a parent room, retaining child history.
    pub async fn delete_room(&self, room_id: &str) -> Result<RoomParent, SessionOperationError> {
        Ok(self.delete_room_with_prompt(room_id).await?.room)
    }

    /// Include the server's Markdown and conflict evidence in the tombstone receipt.
    pub async fn delete_room_with_prompt(
        &self,
        room_id: &str,
    ) -> Result<RoomWithPrompt<RoomParent>, SessionOperationError> {
        let room = id(room_id)?;
        let row: Map<String, Value> = self
            .command("deleteRoom", json!({"roomId":room}))
            .await
            .map_err(command_error)?;
        let parent = room_parent_from_wire(&row)?;
        if parent.id != room
            || parent.status != "deleted"
            || parent.viewer_role.as_deref().is_some_and(|r| r != "owner")
            || !row
                .get("title")
                .is_some_and(|v| v.is_null() || v.is_string())
            || !["purpose", "style"]
                .iter()
                .all(|k| row.get(*k).is_some_and(Value::is_string))
            || !row.get("rules").is_some_and(Value::is_array)
            || !row.contains_key("token_limit")
            || !row.contains_key("agent_turn_limit")
            || parent
                .created_at
                .as_deref()
                .is_none_or(|v| v.trim().is_empty())
            || row.get("prompt").is_some_and(|v| !v.is_string())
            || row.get("prompt_conflict").is_some_and(|v| !v.is_boolean())
        {
            return Err(invalid());
        }
        Ok(with_prompt(&row, parent)?)
    }
}
