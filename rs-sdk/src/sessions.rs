//! Platform session metadata and retained history, separate from ACP wire traffic.
//! All paths are relative to the configured agents API base. Reads never dial a runtime.

use crate::reactions::SessionMessageMeta;
use crate::session_observer::{
    RoomPermissionChannel, SessionObserverEvent, SessionObserverOptions,
};
use crate::{
    canonical_uuid, persona_resolution_from_value, HyperCliClient, HyperCliError, PersonaResolution,
};
use reqwest::Method;
use secrecy::ExposeSecret;
use serde::{de::DeserializeOwned, Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// Shared objective or an opaque signed private-session record.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum SessionObjective {
    Plain(String),
    Private { leg: Value, ciphertext: String },
}

/// Current conversation goal. No objective text in Debug output.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionGoal {
    pub session_id: String,
    pub goal: Option<SessionObjective>,
    pub goal_active: bool,
    pub private: bool,
    pub stale: bool,
    pub can_edit: bool,
}

/// Original standard ACP setup retained by the platform.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSetup {
    pub cwd: String,
    // Retained session/resume params may omit the server list.
    #[serde(default)]
    pub mcp_servers: Vec<Value>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct SessionSetupResponse {
    pub session_id: String,
    pub agent_id: String,
    // Required even when null: a missing field is not an unknown setup.
    #[serde(deserialize_with = "Option::deserialize")]
    pub setup: Option<SessionSetup>,
}

pub(crate) struct SessionSetupContext {
    commands: std::sync::Arc<crate::room_commands::RoomCommands>,
    http: reqwest::Client,
    base: url::Url,
    key: secrecy::SecretString,
    agent_id: String,
}

impl SessionSetupContext {
    pub(crate) fn new(client: &HyperCliClient, agent_id: &str) -> Self {
        Self {
            commands: client.room_commands.clone(),
            http: client.async_http.clone(),
            base: client.api_base.clone(),
            key: client.api_key.clone(),
            agent_id: agent_id.to_owned(),
        }
    }

    pub(crate) fn agent_id(&self) -> &str {
        &self.agent_id
    }

    /// The sessions API path for one session — `sessions/{id}` plus any
    /// trailing segments — with the id validated as a single safe segment.
    fn sessions_url(&self, session_id: &str, segments: &[&str]) -> Result<url::Url, HyperCliError> {
        if matches!(session_id, "" | "." | "..") {
            return Err(HyperCliError::InvalidResponse(
                "invalid session path segment".into(),
            ));
        }
        let mut url = self.base.clone();
        url.set_query(None);
        url.set_fragment(None);
        url.path_segments_mut()
            .map_err(|_| HyperCliError::InvalidResponse("invalid agents API base".into()))?
            .pop_if_empty()
            .extend(
                std::iter::once("sessions")
                    .chain(std::iter::once(session_id))
                    .chain(segments.iter().copied()),
            );
        Ok(url)
    }

    pub(crate) async fn get(
        &self,
        session_id: &str,
        room: bool,
    ) -> Result<SessionSetupResponse, HyperCliError> {
        let response: SessionSetupResponse = if room {
            self.commands
                .call(
                    "getRoomSetup",
                    serde_json::json!({"sessionId":session_id,"query":{"agent_id":self.agent_id}}),
                )
                .await?
        } else {
            let url = self.sessions_url(session_id, &["setup"])?;
            SessionsClient::read(
                self.http
                    .get(url)
                    .bearer_auth(self.key.expose_secret())
                    .query(&[("agent_id", &self.agent_id)]),
            )
            .await?
        };
        if response.session_id != session_id || response.agent_id != self.agent_id {
            return Err(HyperCliError::InvalidResponse(
                "session setup identity mismatch".into(),
            ));
        }
        Ok(response)
    }

    /// Read the platform session detail — the persisted record of what each
    /// leg's native runtime has confirmed. This is the product record, never the
    /// ACP wire: it stays current across connections and answers for legs
    /// that are not attached right now.
    pub(crate) async fn session_detail(
        &self,
        session_id: &str,
    ) -> Result<SessionDetail, HyperCliError> {
        self.commands
            .call("getSession", serde_json::json!({"sessionId":session_id}))
            .await
    }
}

/// One session-detail participant row. `native_config` parses the backend's
/// persisted envelope: absent or null reads as no native evidence, while a
/// malformed envelope fails the read loudly — a platform contract change
/// cannot masquerade as "no native confirmation".
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub(crate) struct SessionDetailParticipant {
    pub kind: String,
    pub participant_id: String,
    #[serde(default)]
    pub native_config: Option<SessionNativeConfig>,
}

/// The backend's persisted native-confirmed settings for one leg
/// (`session_native_config.py`: `configOptions`/`modes`, camelCase keys).
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionNativeConfig {
    #[serde(default)]
    pub config_options: Option<Vec<crate::acp::SessionConfigOption>>,
    #[serde(default)]
    pub modes: Option<serde_json::Map<String, Value>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub(crate) struct SessionDetail {
    #[serde(default)]
    pub participants: Vec<SessionDetailParticipant>,
}

fn null_vec<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Option::<Vec<T>>::deserialize(deserializer)?.unwrap_or_default())
}

/// Validate present reaction metadata with the closed wire rules; a present
/// `null` is malformed metadata, not an absent field (mirrors the sibling
/// SDKs: the read errors rather than defaulting a projection).
fn message_meta_from_wire<'de, D>(deserializer: D) -> Result<Option<SessionMessageMeta>, D::Error>
where
    D: Deserializer<'de>,
{
    match Option::<Value>::deserialize(deserializer)? {
        None | Some(Value::Null) => Err(serde::de::Error::custom(
            crate::reactions::ReactionMetaError,
        )),
        Some(value) => crate::reactions::session_message_meta_from_wire(&value, true)
            .map(Some)
            .map_err(|error| serde::de::Error::custom(error.to_string())),
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct RoomPermission {
    pub mode: String,
    pub revision: u64,
    pub grant_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct SessionParticipant {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_permission: Option<RoomPermission>,
    pub kind: String,
    pub participant_id: String,
    pub internal_session_id: Option<String>,
    pub native_config: Option<Value>,
    #[serde(default)]
    pub cursor_pos: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct SessionReceipt {
    pub message_id: String,
    pub participant_id: Option<String>,
    pub role: String,
    pub created_at: Option<String>,
    pub delivered_at: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct SessionImportOutcome {
    pub status: String,
    pub protocol_version: Option<u64>,
    pub generation: u64,
    pub recorded_at: String,
    pub observed_updates: u64,
    pub valid_updates: u64,
    pub filtered_updates: u64,
    pub invalid_updates: u64,
    pub foreign_updates: u64,
    pub retained_rows: u64,
}

/// Catalog record plus optional detail fields. Absent detail counters are unknown,
/// not evidence of an empty session. Source and agent state remain forward-open.
#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct SessionRecord {
    pub id: String,
    /// Unknown on older servers. Only Some(false) confirms a public session.
    pub private: Option<bool>,
    /// Client JSON object, separate from message metadata; empty on older servers.
    #[serde(default)]
    pub meta: serde_json::Map<String, Value>,
    pub mode: Option<String>,
    pub source: Option<String>,
    /// Opaque external reference, independent of source; absent on older servers.
    pub external_url: Option<String>,
    pub summary_text: Option<String>,
    #[serde(default, deserialize_with = "null_vec")]
    pub summary_keywords: Vec<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    #[serde(default)]
    pub participants: Vec<SessionParticipant>,
    pub import_outcome: Option<SessionImportOutcome>,
    pub last_message_id: Option<String>,
    pub message_count: Option<u64>,
    pub head_seq: Option<u64>,
    #[serde(default)]
    pub receipts: Vec<SessionReceipt>,
    /// Platform availability, never turn completion evidence.
    #[serde(rename = "agentState", alias = "agent_state")]
    pub agent_state: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct SessionMessage {
    pub session_id: String,
    /// Stable platform identity, separate from the retained ACP payload.
    pub message_id: Option<String>,
    pub seq: u64,
    pub role: String,
    pub acp: Value,
    /// Current product reaction metadata, validated at the read boundary;
    /// absent on rows older than reaction support. Never ACP metadata.
    #[serde(default, deserialize_with = "message_meta_from_wire")]
    pub meta: Option<SessionMessageMeta>,
    pub participant_kind: Option<String>,
    pub participant_id: Option<String>,
    pub stop_reason: Option<String>,
    pub created_at: Option<String>,
    pub delivered_at: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct RoomParticipant {
    pub kind: String,
    pub id: String,
    pub role: String,
    pub handle: String,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomParticipants {
    pub room_url: String,
    pub participants: Vec<RoomParticipant>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct SessionPage<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct SessionMessagePage {
    #[serde(flatten)]
    pub page: SessionPage<SessionMessage>,
    pub import_outcome: Option<SessionImportOutcome>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct SessionDiscoveryStatus {
    pub status: String,
    pub history_status: Option<String>,
    pub error_code: Option<String>,
    pub discovered_count: Option<u64>,
    #[serde(default)]
    pub queued_count: u64,
    #[serde(default)]
    pub importing_count: u64,
    pub last_attempt_at: Option<String>,
    pub last_completed_at: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct SessionListOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// Omitted fields preserve stored values. Metadata merges top-level keys;
/// null values delete keys and nested values replace (16 KiB stored UTF-8 JSON).
#[derive(Clone, Debug, Default, Serialize)]
pub struct SessionUpdate {
    /// None omits; Some(None) explicitly clears the title.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Map<String, Value>>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct SessionMessagesOptions {
    /// Opaque REST cursor, never an ACP replay cursor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct SessionSearchOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct SessionSearchHit {
    pub agent_id: Option<String>,
    pub title: Option<String>,
    pub session_id: String,
    pub seq: u64,
    pub role: String,
    pub message_id: Option<String>,
    pub excerpt: String,
    pub score: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct SessionMessagesWindow {
    pub session_id: String,
    pub focus_seq: u64,
    pub items: Vec<SessionMessage>,
}

/// Receipt of a room-reaction mutation: the message's refreshed session-style
/// reaction metadata (the two room-reaction endpoints reply with the same
/// metadata shape as session messages).
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct RoomReactionReceipt {
    pub message_id: String,
    pub meta: SessionMessageMeta,
}

/// Async session reads using the parent's credentials and injected HTTP transport.
#[derive(Clone, Copy)]
pub struct SessionsClient<'a> {
    pub(crate) client: &'a HyperCliClient,
}

impl HyperCliClient {
    pub fn sessions(&self) -> SessionsClient<'_> {
        SessionsClient { client: self }
    }
}

impl SessionsClient<'_> {
    /// Observe an owned DM with the same credential as session reads.
    pub async fn session_subagents(
        &self,
        session_id: &str,
    ) -> Result<crate::SubagentObserver, crate::subagents::ErrorCode> {
        self.open_session_subagents(session_id, &self.client.api_key)
            .await
    }

    /// Observe one session using an explicit API key or JWT.
    pub async fn open_session_subagents(
        &self,
        session_id: &str,
        credential: &secrecy::SecretString,
    ) -> Result<crate::SubagentObserver, crate::subagents::ErrorCode> {
        crate::SubagentObserver::connect(self.client.api_base.as_str(), session_id, credential)
            .await
    }

    /// Opaque adapter reference. It identifies a lookup, never an access grant.
    pub fn session_reference(&self, agent: &str, session: &str) -> Result<String, HyperCliError> {
        let base = format!("{}/", self.client.api_base.as_str().trim_end_matches('/'));
        Ok(format!(
            "hyper:{}",
            serde_json::json!([
                "v1",
                base,
                Self::context_session_id(agent)?,
                Self::context_session_id(session)?
            ])
        ))
    }

    pub fn parse_session_reference(
        &self,
        reference: &str,
    ) -> Result<(String, String), HyperCliError> {
        let invalid =
            || HyperCliError::InvalidResponse("Invalid or foreign session reference".into());
        let [version, base, agent, session]: [String; 4] =
            serde_json::from_str(reference.strip_prefix("hyper:").ok_or_else(invalid)?)
                .map_err(|_| invalid())?;
        if version != "v1"
            || self.session_reference(&agent, &session)? != reference
            || base != format!("{}/", self.client.api_base.as_str().trim_end_matches('/'))
        {
            return Err(invalid());
        }
        Ok((
            Self::context_session_id(&agent)?,
            Self::context_session_id(&session)?,
        ))
    }

    /// Current authorized executing leg. No account or local-file fallback.
    pub async fn whoami(&self, session: &str, agent: Option<&str>) -> Result<Value, HyperCliError> {
        let session = Self::context_session_id(session)?;
        let agent = agent.map(Self::context_session_id).transpose()?;
        let mut req = self
            .request(Method::GET, &[&session, "whoami"])?
            .header("Cache-Control", "no-store");
        if let Some(id) = &agent {
            req = req.query(&[("agent_id", id)]);
        }
        let result: Value = Self::read(req).await?;
        if result["session_id"] != session
            || result["agent_id"]
                .as_str()
                .and_then(canonical_uuid)
                .is_none()
            || agent.is_some_and(|id| result["agent_id"] != id)
            || !matches!(result["mode"].as_str(), Some("DM" | "MULTI"))
            || result["markdown"]
                .as_str()
                .is_none_or(|s| s.contains('\0') || s.is_empty())
        {
            return Err(HyperCliError::InvalidResponse(
                "Invalid session context".into(),
            ));
        }
        Ok(result)
    }

    /// Preserve extension fields, nulls and original field spelling for export.
    pub async fn session_document(&self, id: &str) -> Result<Value, HyperCliError> {
        let id = Self::context_session_id(id)?;
        let row: Value = Self::read(self.request(Method::GET, &[&id])?).await?;
        if row["id"] != id {
            return Err(HyperCliError::InvalidResponse(
                "Session identity mismatch".into(),
            ));
        }
        Ok(row)
    }

    pub async fn catalog_document(
        &self,
        options: &SessionListOptions,
    ) -> Result<Value, HyperCliError> {
        Self::read(self.request(Method::GET, &[])?.query(options)).await
    }

    pub async fn history_document(
        &self,
        id: &str,
        options: &SessionMessagesOptions,
    ) -> Result<Value, HyperCliError> {
        let id = Self::context_session_id(id)?;
        let page: Value = Self::read(
            self.request(Method::GET, &[&id, "messages"])?
                .query(options),
        )
        .await?;
        if page["items"]
            .as_array()
            .is_none_or(|rows| rows.iter().any(|row| row["session_id"] != id))
        {
            return Err(HyperCliError::InvalidResponse(
                "Session history identity mismatch".into(),
            ));
        }
        Ok(page)
    }
    /// Read original setup for this exact session and agent; null means unknown.
    pub async fn get_setup(
        &self,
        session_id: &str,
        agent_id: &str,
    ) -> Result<SessionSetupResponse, HyperCliError> {
        SessionSetupContext::new(self.client, agent_id)
            .get(session_id, false)
            .await
    }

    pub async fn get_room_setup(
        &self,
        session_id: &str,
        agent_id: &str,
    ) -> Result<SessionSetupResponse, HyperCliError> {
        SessionSetupContext::new(self.client, agent_id)
            .get(session_id, true)
            .await
    }

    pub(crate) fn session_url(&self, segments: &[&str]) -> Result<url::Url, HyperCliError> {
        if segments
            .iter()
            .any(|segment| matches!(*segment, "" | "." | ".."))
        {
            return Err(HyperCliError::InvalidResponse(
                "session path segment must not be empty or a dot segment".into(),
            ));
        }
        let mut url = self.client.api_base.clone();
        url.set_query(None);
        url.set_fragment(None);
        url.path_segments_mut()
            .map_err(|_| HyperCliError::InvalidResponse("invalid agents API base".into()))?
            .pop_if_empty()
            .push("sessions")
            .extend(segments.iter().copied());
        Ok(url)
    }

    pub(crate) fn request(
        &self,
        method: Method,
        segments: &[&str],
    ) -> Result<reqwest::RequestBuilder, HyperCliError> {
        let url = self.session_url(segments)?;
        Ok(self
            .client
            .async_http
            .request(method, url)
            .bearer_auth(self.client.api_key.expose_secret()))
    }

    pub(crate) async fn read<T: DeserializeOwned>(
        request: reqwest::RequestBuilder,
    ) -> Result<T, HyperCliError> {
        let response = request
            .send()
            .await
            .map_err(|error| HyperCliError::Transport(error.without_url().to_string()))?;
        if !response.status().is_success() {
            return Err(HyperCliError::Status(response.status()));
        }
        response.json().await.map_err(|error| {
            // Serde may quote response data. Recognize only our exact reaction
            // diagnostic, with or without serde_json's source location.
            if let Some(source) = std::error::Error::source(&error)
                .and_then(|source| source.downcast_ref::<serde_json::Error>())
            {
                let reaction = crate::ReactionMetaError.to_string();
                let message = source.to_string();
                let location = format!(" at line {} column {}", source.line(), source.column());
                if message.strip_suffix(&location).unwrap_or(&message) == reaction {
                    return HyperCliError::InvalidResponse(reaction);
                }
            }
            HyperCliError::InvalidResponse("error decoding response body".into())
        })
    }

    pub async fn get_session_goal(&self, id: &str) -> Result<SessionGoal, HyperCliError> {
        Self::read(self.request(Method::GET, &[id, "goal"])?).await
    }

    pub async fn set_session_goal(
        &self,
        id: &str,
        goal: Option<&SessionObjective>,
        active: bool,
    ) -> Result<SessionGoal, HyperCliError> {
        Self::read(
            self.request(Method::PUT, &[id, "goal"])?
                .json(&serde_json::json!({"goal": goal, "goal_active": active})),
        )
        .await
    }

    /// Apply a control only if the observed objective and active flag are unchanged.
    pub async fn set_session_goal_if_current(
        &self,
        expected: &SessionGoal,
        goal: Option<&SessionObjective>,
        active: bool,
    ) -> Result<SessionGoal, HyperCliError> {
        Self::read(
            self.request(Method::PUT, &[&expected.session_id, "goal"])?
                .json(&serde_json::json!({
                    "goal": goal, "goal_active": active,
                    "expected": {"goal": expected.goal, "goal_active": expected.goal_active},
                })),
        )
        .await
    }

    /// Detail reads best-effort advance the caller's user read receipt to the head.
    pub async fn get_session(&self, session_id: &str) -> Result<SessionRecord, HyperCliError> {
        Self::read(self.request(Method::GET, &[session_id])?).await
    }

    /// Rename one conversation by platform session ID. `None` clears its label.
    pub async fn rename_session(
        &self,
        session_id: &str,
        title: Option<&str>,
    ) -> Result<SessionRecord, HyperCliError> {
        self.update_session(
            session_id,
            &SessionUpdate {
                title: Some(title.map(str::to_owned)),
                ..Default::default()
            },
        )
        .await
    }

    /// Change one owned Room agent using the participant's current binding and revision.
    /// A 503 may follow a committed change. Read back `rooms().get_session()` before acting again.
    pub async fn set_room_permission(
        &self,
        session_id: &str,
        participant: &SessionParticipant,
        mode: &str,
    ) -> Result<SessionRecord, HyperCliError> {
        let missing = || HyperCliError::InvalidResponse("Missing owned Room binding".into());
        let policy = participant.room_permission.as_ref().ok_or_else(missing)?;
        let native = participant
            .internal_session_id
            .as_ref()
            .ok_or_else(missing)?;
        let body = serde_json::json!({
            "agent_id": participant.participant_id, "native_session_id": native, "mode": mode,
            "grant_id": policy.grant_id, "expected_revision": policy.revision,
        });
        let row: SessionRecord = self
            .client
            .rooms()
            .command(
                "setRoomPermission",
                serde_json::json!({"sessionId":session_id,"body":body}),
            )
            .await?;
        if row.id != crate::rooms::identity_or_self(session_id) {
            return Err(HyperCliError::InvalidResponse(
                "Room permission session mismatch".into(),
            ));
        }
        Ok(row)
    }

    pub async fn update_session(
        &self,
        session_id: &str,
        patch: &SessionUpdate,
    ) -> Result<SessionRecord, HyperCliError> {
        Self::read(self.request(Method::PATCH, &[session_id])?.json(patch)).await
    }

    pub async fn list_sessions(
        &self,
        options: &SessionListOptions,
    ) -> Result<SessionPage<SessionRecord>, HyperCliError> {
        Self::read(self.request(Method::GET, &[])?.query(options)).await
    }

    fn context_session_id(session_id: &str) -> Result<String, HyperCliError> {
        canonical_uuid(session_id)
            .ok_or_else(|| HyperCliError::InvalidResponse("Invalid session UUID".into()))
    }

    /// Current parent Markdown for this child session, including explicit empty text.
    pub async fn get_room_prompt(&self, session_id: &str) -> Result<String, HyperCliError> {
        let id = Self::context_session_id(session_id)?;
        let data: Value = self
            .client
            .rooms()
            .command("getRoomPrompt", serde_json::json!({"sessionId":id}))
            .await?;
        data.get("prompt")
            .and_then(Value::as_str)
            .filter(|text| !text.contains('\0'))
            .map(str::to_owned)
            .ok_or_else(|| HyperCliError::InvalidResponse("Invalid Room prompt".into()))
    }

    /// Current child roster, with the Backend's handles and Room address.
    pub async fn get_room_participants(
        &self,
        session_id: &str,
    ) -> Result<RoomParticipants, HyperCliError> {
        let id = Self::context_session_id(session_id)?;
        let data: Value = self
            .client
            .rooms()
            .command("getRoomParticipants", serde_json::json!({"sessionId":id}))
            .await?;
        let invalid = || HyperCliError::InvalidResponse("Invalid Room participants".into());
        // Serde also accepts positional arrays for structs; this endpoint uses objects.
        if !data
            .get("participants")
            .and_then(Value::as_array)
            .is_some_and(|rows| rows.iter().all(Value::is_object))
        {
            return Err(invalid());
        }
        let roster: RoomParticipants = serde_json::from_value(data).map_err(|_| invalid())?;
        if roster.room_url.trim().is_empty()
            || roster.participants.iter().any(|row| {
                row.id.trim().is_empty()
                    || row.handle.trim().is_empty()
                    || !matches!(
                        (row.kind.as_str(), row.role.as_str()),
                        ("user", "owner" | "user") | ("agent", "agent")
                    )
            })
        {
            return Err(invalid());
        }
        Ok(roster)
    }

    /// Resolve the authenticated session participant's current USER and effective SOUL.
    pub async fn get_session_persona(
        &self,
        session_id: &str,
    ) -> Result<PersonaResolution, HyperCliError> {
        let id = Self::context_session_id(session_id)?;
        let data: Value = Self::read(self.request(Method::GET, &[&id, "persona"])?).await?;
        if data.get("persona").is_none() {
            return Err(HyperCliError::InvalidResponse(
                "Invalid session persona resolution".into(),
            ));
        }
        persona_resolution_from_value(&data, None)
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))
    }

    /// Retained history, newest first; no runtime attachment required.
    pub async fn get_messages(
        &self,
        session_id: &str,
        options: &SessionMessagesOptions,
    ) -> Result<SessionMessagePage, HyperCliError> {
        Self::read(
            self.request(Method::GET, &[session_id, "messages"])?
                .query(options),
        )
        .await
    }

    pub async fn get_discovery_status(
        &self,
        agent_id: &str,
    ) -> Result<SessionDiscoveryStatus, HyperCliError> {
        Self::read(
            self.request(Method::GET, &["discovery"])?
                .query(&[("agent_id", agent_id)]),
        )
        .await
    }

    /// Explicit platform discovery request. Unsupported is retained as a status.
    pub async fn request_discovery(
        &self,
        agent_id: &str,
    ) -> Result<SessionDiscoveryStatus, HyperCliError> {
        Self::read(
            self.request(Method::POST, &["discovery"])?
                .query(&[("agent_id", agent_id)]),
        )
        .await
    }

    pub async fn search_transcript(
        &self,
        query: &str,
        options: &SessionSearchOptions,
    ) -> Result<SessionPage<SessionSearchHit>, HyperCliError> {
        Self::read(
            self.request(Method::GET, &["search"])?
                .query(&[("q", query)])
                .query(options),
        )
        .await
    }

    pub async fn get_messages_around(
        &self,
        session_id: &str,
        seq: u64,
        radius: Option<u32>,
    ) -> Result<SessionMessagesWindow, HyperCliError> {
        let doc = self.around_document(session_id, seq, radius).await?;
        serde_json::from_value(doc)
            .map_err(|_| HyperCliError::InvalidResponse("Invalid session window".into()))
    }

    /// Validate the requested ascending window without dropping extension fields.
    /// A filtered bookkeeping row can leave the focus absent or the window empty.
    pub async fn around_document(
        &self,
        session_id: &str,
        seq: u64,
        radius: Option<u32>,
    ) -> Result<Value, HyperCliError> {
        let invalid = || HyperCliError::InvalidResponse("Invalid session window".into());
        if seq == 0 || radius.is_some_and(|r| r > 50) {
            return Err(invalid());
        }
        let mut request = self
            .request(Method::GET, &[session_id, "messages", "around"])?
            .query(&[("seq", seq)]);
        if let Some(radius) = radius {
            request = request.query(&[("radius", radius)]);
        }
        let doc: Value = Self::read(request).await?;
        if doc["session_id"] != session_id || doc["focus_seq"] != seq {
            return Err(invalid());
        }
        let mut previous = 0;
        for item in doc["items"].as_array().ok_or_else(invalid)? {
            let n = item["seq"].as_u64().ok_or_else(invalid)?;
            if item["session_id"] != session_id
                || n <= previous
                || n.abs_diff(seq) > u64::from(radius.unwrap_or(10))
                || !item["acp"].is_object()
                || item.get("privateContent").is_some()
                || !matches!(item["role"].as_str(), Some("user" | "assistant" | "tool"))
            {
                return Err(invalid());
            }
            previous = n;
        }
        Ok(doc)
    }

    /// Add the caller's reaction to one room message
    /// and return the message's refreshed metadata.
    pub async fn add_room_reaction(
        &self,
        session_id: &str,
        message_id: &str,
        emoji: &str,
    ) -> Result<RoomReactionReceipt, HyperCliError> {
        let fields = serde_json::json!({
            "sessionId":session_id, "messageId":message_id, "body":{"emoji":emoji}
        });
        let data = self
            .client
            .rooms()
            .command("addRoomReaction", fields)
            .await?;
        Self::read_reaction_receipt(data, message_id)
    }

    /// Remove the caller's reaction from one room message
    /// and return the message's refreshed metadata.
    pub async fn remove_room_reaction(
        &self,
        session_id: &str,
        message_id: &str,
        emoji: &str,
    ) -> Result<RoomReactionReceipt, HyperCliError> {
        let fields = serde_json::json!({
            "sessionId":session_id, "messageId":message_id, "query":{"emoji":emoji}
        });
        let data = self
            .client
            .rooms()
            .command("removeRoomReaction", fields)
            .await?;
        Self::read_reaction_receipt(data, message_id)
    }

    fn read_reaction_receipt(
        payload: Value,
        expected: &str,
    ) -> Result<RoomReactionReceipt, HyperCliError> {
        let invalid_receipt =
            || HyperCliError::InvalidResponse("Invalid room reaction response".to_owned());
        let message_id = payload
            .get("message_id")
            .or_else(|| payload.get("messageId"))
            .and_then(Value::as_str)
            .ok_or_else(invalid_receipt)?;
        if message_id != expected {
            return Err(invalid_receipt());
        }
        let Some(meta_value) = payload.get("meta") else {
            // An absent metadata object is a malformed receipt, not unknown metadata.
            return Err(invalid_receipt());
        };
        let meta = crate::reactions::session_message_meta_from_wire(meta_value, true)
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        Ok(RoomReactionReceipt {
            message_id: message_id.to_owned(),
            meta,
        })
    }

    /// Observe one session's committed public messages on the dedicated
    /// product observer lane (`/ws` with `mode=observe`), using the parent's
    /// credential.
    ///
    /// This is a one-shot subscription: the transport stays connected until
    /// it closes, the caller drops the future or the typing channel, or a
    /// protocol/authorization failure surfaces. Reconnection and rehydration
    /// policy belong to the caller; a resubscribe does not get a gap-free
    /// replay guarantee, and message-history REST reads remain authoritative.
    ///
    /// Frame contract (mirroring the sibling SDKs): `ready`, correlated
    /// `sessionSubscribe`/`sessionSubscribed`, delivery of `sessionMessage`
    /// rows as [`SessionObserverEvent::Message`], opt-in room presence hints
    /// as [`SessionObserverEvent::RoomActivity`], best-effort `roomTyping`
    /// forwarding through the typing channel, and a best-effort
    /// `sessionUnsubscribe` when the subscription ends while the socket is
    /// still live. Unknown product frames are skipped without breaking the
    /// subscription; authorization and protocol failures are terminal.
    pub async fn subscribe_session<F>(
        &self,
        session_id: &str,
        options: SessionObserverOptions,
        handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(SessionObserverEvent),
    {
        self.subscribe_session_with_permissions(session_id, options, None, handler)
            .await
    }

    /// Opt in to private Room permission requests on a separate channel.
    pub async fn subscribe_session_with_permissions<F>(
        &self,
        session_id: &str,
        options: SessionObserverOptions,
        permissions: Option<RoomPermissionChannel>,
        handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(SessionObserverEvent),
    {
        self.subscribe_session_with_observers(session_id, options, permissions, None, handler)
            .await
    }

    /// Independently opt into a Room's live decisions and committed turns.
    /// The bounded recent channel receives validated decision/turn objects.
    /// Clear transient decisions on channel closure and recover turns via Room events.
    pub async fn subscribe_session_with_observers<F>(
        &self,
        session_id: &str,
        options: SessionObserverOptions,
        permissions: Option<RoomPermissionChannel>,
        recent: Option<tokio::sync::mpsc::Sender<Value>>,
        handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(SessionObserverEvent),
    {
        self.subscribe_session_with_goals(session_id, options, permissions, recent, None, handler)
            .await
    }

    /// A negotiated, latest-value goal channel for this subscription.
    /// After ACK, read the current goal alongside live events. A matching push
    /// takes precedence over that read. A failed read leaves the channel unchanged.
    pub async fn subscribe_session_with_goals<F>(
        &self,
        session_id: &str,
        options: SessionObserverOptions,
        permissions: Option<RoomPermissionChannel>,
        recent: Option<tokio::sync::mpsc::Sender<Value>>,
        goals: Option<tokio::sync::watch::Sender<Option<SessionGoal>>>,
        mut handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(SessionObserverEvent),
    {
        self.observe(
            session_id,
            crate::RoomObserverOptions {
                presence: options,
                permissions,
                recent,
                goals,
                refresh: None,
            },
            crate::room_sync::Observation::Legacy,
            |event, _| handler(event),
        )
        .await
    }
    pub(crate) async fn observe<F>(
        &self,
        session_id: &str,
        options: crate::RoomObserverOptions,
        observation: crate::room_sync::Observation,
        handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(SessionObserverEvent, Option<Value>),
    {
        let mut ws_url = crate::agents_ws_url_from_product_base(self.client.api_base.as_str())
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        ws_url.query_pairs_mut().append_pair("mode", "observe");
        // Backend echoes the subscribe ID but publishes canonical UUIDs.
        let session_id = crate::rooms::identity_or_self(session_id);
        crate::session_observer::observe_session(
            ws_url,
            self.client,
            &session_id,
            options,
            observation,
            handler,
        )
        .await
    }
}
