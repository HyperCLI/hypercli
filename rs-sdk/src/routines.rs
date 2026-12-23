//! Scheduled agent routines: cron-driven prompts run by the platform.
//!
//! Mirrors the Python SDK's `RoutinesAPI` (sdk/hypercli/routines.py) and the
//! TypeScript SDK's `RoutinesAPI` (ts-sdk/src/routines.ts), including the
//! `/routines` host-root mount, snake_case wire payloads, and the
//! `HYPER_ROUTINES_API_BASE` override (env first, then the config file).

use std::time::Duration;

use reqwest::{Method, StatusCode};
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use url::Url;

use crate::{HyperCliClient, DEFAULT_AGENTS_API_BASE};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

/// Derive the routines API base URL from an agents API base URL.
///
/// Mirrors the Python SDK's `_derive_routines_base`: an explicit
/// `HYPER_ROUTINES_API_BASE` override (env first, then the config file)
/// wins, then the given agents base, then the agents base discovered from
/// `HYPER_API_BASE` (env first, then the config file), then the prod
/// default agents base. A path ending in `/routines` is kept; a trailing
/// `/agents` segment is stripped; anything else gets `/routines` appended.
pub fn derive_routines_api_base(agents_api_base: Option<&str>) -> Result<Url, RoutinesApiError> {
    let configured = crate::config::discover_config_value("HYPER_ROUTINES_API_BASE");
    let fallback = match configured.as_deref().or(agents_api_base) {
        Some(_) => None,
        None => Some(crate::config::discover_agents_api_base()?.to_string()),
    };
    derive_routines_api_base_from(configured.as_deref(), agents_api_base, fallback.as_deref())
}

fn derive_routines_api_base_from(
    configured: Option<&str>,
    agents_api_base: Option<&str>,
    fallback_agents_api_base: Option<&str>,
) -> Result<Url, RoutinesApiError> {
    let raw = configured
        .or(agents_api_base)
        .filter(|base| !base.trim().is_empty())
        .or(fallback_agents_api_base)
        .unwrap_or(DEFAULT_AGENTS_API_BASE)
        .trim_end_matches('/');
    let with_scheme = if raw.contains("://") {
        raw.to_owned()
    } else {
        format!("https://{raw}")
    };
    let mut url = Url::parse(&with_scheme).map_err(|_| RoutinesApiError::InvalidBaseUrl)?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(RoutinesApiError::InvalidBaseUrl);
    }
    let path = url.path().trim_end_matches('/').to_owned();
    if !path.ends_with("/routines") {
        let stem = path.strip_suffix("/agents").unwrap_or(&path);
        url.set_path(&format!("{stem}/routines"));
    }
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

#[derive(Debug, Error)]
pub enum RoutinesApiError {
    #[error("API key required for routines")]
    MissingApiKey,
    #[error("routines base URL must be an http(s) hierarchical URL")]
    InvalidBaseUrl,
    #[error("could not resolve the agents API base for routines derivation: {0}")]
    BaseDiscovery(#[from] crate::config::ConfigError),
    #[error("routines request could not be sent: {0}")]
    Transport(String),
    #[error("routines returned HTTP {status}: {detail}")]
    Api { status: StatusCode, detail: String },
    #[error("routines returned an invalid response: {0}")]
    InvalidResponse(String),
}

impl RoutinesApiError {
    pub fn status(&self) -> Option<StatusCode> {
        match self {
            Self::Api { status, .. } => Some(*status),
            _ => None,
        }
    }
}

/// One scheduled routine. Timestamps stay on the wire as ISO 8601 strings;
/// `next_run_at` is `null` while a disabled routine has no upcoming run.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct Routine {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub cron: Option<String>,
    #[serde(default)]
    pub prompt: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub run_at: Option<String>,
    /// Bound ACP session the routine resumes; `None` starts a new session per run.
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub next_run_at: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct RoutineCreate {
    pub agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    pub prompt: String,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// A create payload with no `agent_id` key, even when serialized directly.
#[derive(Clone, Debug, Serialize)]
pub struct RoutineCreateWithoutAgent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    pub prompt: String,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

impl RoutineCreateWithoutAgent {
    /// Bind an explicitly selected agent without changing any schedule fields.
    pub fn with_agent(self, agent_id: impl Into<String>) -> RoutineCreate {
        RoutineCreate {
            agent_id: agent_id.into(),
            cron: self.cron,
            prompt: self.prompt,
            enabled: self.enabled,
            name: self.name,
            run_at: self.run_at,
            session_id: self.session_id,
        }
    }
}

impl RoutineCreate {
    /// Set `cron` or `run_at` before calling [`RoutinesApiClient::create_without_agent`].
    pub fn without_agent(prompt: impl Into<String>) -> RoutineCreateWithoutAgent {
        RoutineCreateWithoutAgent {
            cron: None,
            prompt: prompt.into(),
            enabled: true,
            name: None,
            run_at: None,
            session_id: None,
        }
    }

    /// Wire default is `enabled = true`, matching the Python and TypeScript
    /// SDKs.
    pub fn new(
        agent_id: impl Into<String>,
        cron: impl Into<String>,
        prompt: impl Into<String>,
    ) -> Self {
        Self {
            agent_id: agent_id.into(),
            cron: Some(cron.into()),
            prompt: prompt.into(),
            enabled: true,
            name: None,
            run_at: None,
            session_id: None,
        }
    }

    /// Build a one-shot routine scheduled by `run_at` (ISO 8601) instead of a
    /// cron expression. The backend rejects requests with neither.
    pub fn one_shot(
        agent_id: impl Into<String>,
        run_at: impl Into<String>,
        prompt: impl Into<String>,
    ) -> Self {
        Self {
            agent_id: agent_id.into(),
            cron: None,
            prompt: prompt.into(),
            enabled: true,
            name: None,
            run_at: Some(run_at.into()),
            session_id: None,
        }
    }

    pub fn with_name(mut self, name: impl Into<String>) -> Self {
        self.name = Some(name.into());
        self
    }

    pub fn with_session(mut self, session_id: impl Into<String>) -> Self {
        self.session_id = Some(session_id.into());
        self
    }

    pub fn with_run_at(mut self, run_at: impl Into<String>) -> Self {
        self.run_at = Some(run_at.into());
        self
    }
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct RoutinePatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `Some("")` clears the binding: the backend normalizes empty to null.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// For nullable fields, `None` omits the key, `Some(None)` clears it, and
/// `Some(Some(value))` replaces it. Prompt text is always sent verbatim.
#[derive(Clone, Debug, Default, Serialize)]
pub struct RoutineChanges {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cron: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_at: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<Option<String>>,
}

impl RoutinePatch {
    /// Start an empty patch supporting explicit nulls and one-shot schedules.
    pub fn changes() -> RoutineChanges {
        RoutineChanges::default()
    }
}

fn default_true() -> bool {
    true
}

/// Percent-encode a single path segment, matching the TypeScript SDK's
/// `encodeURIComponent`-based `encodeRef` (spaces encode as `%20`).
fn encode_ref(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

fn response_error_detail(status: StatusCode, text: &str) -> String {
    if text.is_empty() {
        return status
            .canonical_reason()
            .unwrap_or("request failed")
            .to_owned();
    }
    if let Ok(payload) = serde_json::from_str::<Value>(text) {
        if let Some(detail) = ["detail", "message", "error"]
            .iter()
            .filter_map(|key| payload.get(key))
            .find(|value| !value.is_null())
        {
            if let Some(detail) = detail.as_str() {
                return detail.to_owned();
            }
            return serde_json::to_string(detail).unwrap_or_else(|_| text.to_owned());
        }
    }
    text.to_owned()
}

async fn handle_response(response: reqwest::Response) -> Result<Value, RoutinesApiError> {
    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        return Err(RoutinesApiError::Api {
            status,
            detail: response_error_detail(status, &text),
        });
    }
    if status == StatusCode::NO_CONTENT || status == StatusCode::RESET_CONTENT {
        return Ok(Value::Null);
    }
    let text = response
        .text()
        .await
        .map_err(|error| RoutinesApiError::Transport(error.to_string()))?;
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&text)
        .map_err(|error| RoutinesApiError::InvalidResponse(error.to_string()))
}

/// Async client for the routines service mounted at `/routines`.
#[derive(Clone)]
pub struct RoutinesApiClient {
    api_base: Url,
    api_key: SecretString,
    http: reqwest::Client,
}

impl HyperCliClient {
    /// Use the resolved Agents origin, credential and async HTTP transport.
    pub fn routines(&self) -> Result<RoutinesApiClient, RoutinesApiError> {
        validate_api_key(&self.api_key)?;
        Ok(RoutinesApiClient {
            api_base: self.sibling_api_base("routines"),
            api_key: self.api_key.clone(),
            http: self.async_http.clone(),
        })
    }
}

fn validate_api_key(api_key: &SecretString) -> Result<(), RoutinesApiError> {
    if api_key.expose_secret().is_empty() {
        return Err(RoutinesApiError::MissingApiKey);
    }
    Ok(())
}

impl RoutinesApiClient {
    pub fn new(api_base: Url, api_key: impl Into<SecretString>) -> Result<Self, RoutinesApiError> {
        Self::with_timeout(api_base, api_key, DEFAULT_TIMEOUT)
    }

    pub fn with_timeout(
        api_base: Url,
        api_key: impl Into<SecretString>,
        timeout: Duration,
    ) -> Result<Self, RoutinesApiError> {
        if !matches!(api_base.scheme(), "http" | "https") || api_base.cannot_be_a_base() {
            return Err(RoutinesApiError::InvalidBaseUrl);
        }
        let api_key = api_key.into();
        validate_api_key(&api_key)?;
        let http = reqwest::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| RoutinesApiError::Transport(error.to_string()))?;
        Ok(Self {
            api_base,
            api_key,
            http,
        })
    }

    /// Build a client from an agents API base URL, honoring the
    /// `HYPER_ROUTINES_API_BASE` environment override.
    pub fn from_agents_api_base(
        agents_api_base: Option<&str>,
        api_key: impl Into<SecretString>,
    ) -> Result<Self, RoutinesApiError> {
        Self::new(derive_routines_api_base(agents_api_base)?, api_key)
    }

    pub fn base_url(&self) -> &Url {
        &self.api_base
    }

    fn endpoint(&self, path: &str) -> String {
        format!("{}{path}", self.api_base.as_str().trim_end_matches('/'))
    }

    async fn request<B>(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<&B>,
    ) -> Result<Value, RoutinesApiError>
    where
        B: Serialize + ?Sized,
    {
        let mut builder = self
            .http
            .request(method, self.endpoint(path))
            .bearer_auth(self.api_key.expose_secret())
            .query(query);
        if let Some(body) = body {
            builder = builder.json(body);
        }
        let response = builder
            .send()
            .await
            .map_err(|error| RoutinesApiError::Transport(error.to_string()))?;
        handle_response(response).await
    }

    fn decode<T: serde::de::DeserializeOwned>(data: Value) -> Result<T, RoutinesApiError> {
        crate::client::decode_response(data).map_err(RoutinesApiError::InvalidResponse)
    }

    pub async fn list(&self, agent_id: Option<&str>) -> Result<Vec<Routine>, RoutinesApiError> {
        let query: Vec<(&str, &str)> = agent_id
            .filter(|value| !value.is_empty())
            .map(|value| ("agent_id", value))
            .into_iter()
            .collect();
        let data = self
            .request(Method::GET, "", &query, Option::<&()>::None)
            .await?;
        match data {
            Value::Null => Ok(Vec::new()),
            Value::Array(_) => Self::decode(data),
            _ => Err(RoutinesApiError::InvalidResponse(
                "Routines response must be an array.".to_owned(),
            )),
        }
    }

    pub async fn get(&self, routine_id: &str) -> Result<Routine, RoutinesApiError> {
        let data = self
            .request(
                Method::GET,
                &format!("/{}", encode_ref(routine_id)),
                &[],
                Option::<&()>::None,
            )
            .await?;
        Self::decode(data)
    }

    /// Ask the owner service to execute its stored binding. No prompt or ACP fallback.
    pub async fn run_private(
        &self,
        routine_id: &str,
        agent_id: &str,
        session_id: &str,
        occurrence: uuid::Uuid,
    ) -> Result<(), RoutinesApiError> {
        let body = serde_json::json!({
            "agent_id": agent_id, "session_id": session_id, "occurrence": occurrence
        });
        let receipt = self
            .request(
                Method::POST,
                &format!("/{}/run", encode_ref(routine_id)),
                &[],
                Some(&body),
            )
            .await?;
        if receipt["session_id"] != session_id || receipt["stop_reason"] != "end_turn" {
            return Err(RoutinesApiError::InvalidResponse(
                "Private routine completion unconfirmed".into(),
            ));
        }
        Ok(())
    }

    pub async fn create(&self, request: &RoutineCreate) -> Result<Routine, RoutinesApiError> {
        self.post_routine(request).await
    }

    /// Submit a payload built with [`RoutineCreate::without_agent`].
    pub async fn create_without_agent(
        &self,
        request: &RoutineCreateWithoutAgent,
    ) -> Result<Routine, RoutinesApiError> {
        self.post_routine(request).await
    }

    async fn post_routine(&self, request: &impl Serialize) -> Result<Routine, RoutinesApiError> {
        let data = self.request(Method::POST, "", &[], Some(request)).await?;
        Self::decode(data)
    }

    pub async fn update(
        &self,
        routine_id: &str,
        patch: &RoutinePatch,
    ) -> Result<Routine, RoutinesApiError> {
        self.patch_routine(routine_id, patch).await
    }

    /// Submit a patch built with [`RoutinePatch::changes`].
    pub async fn update_changes(
        &self,
        routine_id: &str,
        changes: &RoutineChanges,
    ) -> Result<Routine, RoutinesApiError> {
        self.patch_routine(routine_id, changes).await
    }

    async fn patch_routine(
        &self,
        routine_id: &str,
        patch: &impl Serialize,
    ) -> Result<Routine, RoutinesApiError> {
        let data = self
            .request(
                Method::PATCH,
                &format!("/{}", encode_ref(routine_id)),
                &[],
                Some(patch),
            )
            .await?;
        Self::decode(data)
    }

    pub async fn delete(&self, routine_id: &str) -> Result<(), RoutinesApiError> {
        self.request(
            Method::DELETE,
            &format!("/{}", encode_ref(routine_id)),
            &[],
            Option::<&()>::None,
        )
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mockito::{Matcher, Server};
    use serde_json::json;

    #[test]
    fn binding_an_agent_changes_only_the_agent_field() {
        let mut body = RoutineCreate::without_agent(" /test \r\n");
        body.run_at = Some("2030-01-01T00:00:00Z".into());
        body.name = Some("daily".into());
        body.session_id = Some("exact".into());
        body.enabled = false;
        let mut expected = serde_json::to_value(&body).unwrap();
        expected["agent_id"] = json!("agent");
        assert_eq!(
            serde_json::to_value(body.with_agent("agent")).unwrap(),
            expected
        );
    }

    #[tokio::test]
    async fn delete_does_not_report_a_redirect_as_success() {
        let mut server = Server::new_async().await;
        let redirect = server
            .mock("DELETE", "/r")
            .with_status(307)
            .create_async()
            .await;
        let error = client(&server).delete("r").await.unwrap_err();
        assert_eq!(error.status(), Some(StatusCode::TEMPORARY_REDIRECT));
        redirect.assert_async().await;
    }

    #[test]
    fn routine_mismatch_omits_response_data() {
        let error = RoutinesApiClient::decode::<Routine>(json!("routine-canary")).unwrap_err();
        assert!(!format!("{error} {error:?}").contains("canary"));
    }

    fn client(server: &Server) -> RoutinesApiClient {
        RoutinesApiClient::new(Url::parse(&server.url()).unwrap(), "key").unwrap()
    }

    fn json_response(
        server: &mut Server,
        method: &str,
        path: &str,
        status: usize,
        body: Value,
    ) -> mockito::Mock {
        server
            .mock(method, path)
            .match_header("authorization", "Bearer key")
            .with_status(status)
            .with_header("content-type", "application/json")
            .with_body(body.to_string())
            .expect(1)
    }

    fn routine_json(id: &str) -> Value {
        json!({
            "id": id,
            "user_id": "user-1",
            "agent_id": "agent-1",
            "cron": "*/15 * * * *",
            "prompt": "Summarize open pull requests",
            "enabled": true,
            "next_run_at": "2026-09-08T12:15:00Z",
            "created_at": "2026-09-01T09:00:00Z",
            "updated_at": "2026-09-02T10:00:00Z"
        })
    }

    #[test]
    fn derives_routines_base_from_agents_base() {
        assert_eq!(
            derive_routines_api_base_from(None, Some("https://api.hypercli.com/agents"), None)
                .unwrap()
                .as_str(),
            "https://api.hypercli.com/routines"
        );
        assert_eq!(
            derive_routines_api_base_from(None, Some("https://example.com/routines"), None)
                .unwrap()
                .as_str(),
            "https://example.com/routines"
        );
        assert_eq!(
            derive_routines_api_base_from(Some("https://override.example.com/api"), None, None)
                .unwrap()
                .as_str(),
            "https://override.example.com/api/routines"
        );
        assert_eq!(
            derive_routines_api_base_from(None, None, None)
                .unwrap()
                .as_str(),
            "https://api.hypercli.com/routines"
        );
        assert_eq!(
            derive_routines_api_base_from(None, Some("api.hypercli.com/agents"), None)
                .unwrap()
                .as_str(),
            "https://api.hypercli.com/routines"
        );
    }

    #[test]
    fn routines_base_chains_through_discovered_agents_base() {
        // PR-A parity with py `_derive_routines_base` (whose fallback is
        // `get_agents_api_base_url()`, i.e. HYPER_API_BASE env-then-file):
        // without an override or explicit agents base, a dev-configured
        // product base must not bleed the prod default into the derivation.
        assert_eq!(
            derive_routines_api_base_from(None, None, Some("https://api.dev.hypercli.com/agents"),)
                .unwrap()
                .as_str(),
            "https://api.dev.hypercli.com/routines"
        );
        // The explicit override still wins over the discovered fallback.
        assert_eq!(
            derive_routines_api_base_from(
                Some("https://override.example.com/api"),
                None,
                Some("https://api.dev.hypercli.com/agents"),
            )
            .unwrap()
            .as_str(),
            "https://override.example.com/api/routines"
        );
    }

    #[test]
    fn create_defaults_to_enabled_and_patch_omits_unset_fields() {
        let create = RoutineCreate::new("agent-1", "0 * * * *", "ping");
        assert_eq!(
            serde_json::to_value(&create).unwrap(),
            json!({
                "agent_id": "agent-1",
                "cron": "0 * * * *",
                "prompt": "ping",
                "enabled": true
            })
        );

        let patch = RoutinePatch {
            prompt: Some("pong".to_owned()),
            ..RoutinePatch::default()
        };
        assert_eq!(
            serde_json::to_value(&patch).unwrap(),
            json!({ "prompt": "pong" })
        );
    }

    #[test]
    fn session_id_serializes_on_create_patch_and_decodes() {
        let create = RoutineCreate::new("agent-1", "0 * * * *", "ping").with_session("session-abc");
        assert_eq!(
            serde_json::to_value(&create).unwrap(),
            json!({
                "agent_id": "agent-1",
                "cron": "0 * * * *",
                "prompt": "ping",
                "enabled": true,
                "session_id": "session-abc"
            })
        );

        let patch = RoutinePatch {
            session_id: Some("session-abc".to_owned()),
            ..RoutinePatch::default()
        };
        assert_eq!(
            serde_json::to_value(&patch).unwrap(),
            json!({ "session_id": "session-abc" })
        );

        let clear = RoutinePatch {
            session_id: Some(String::new()),
            ..RoutinePatch::default()
        };
        assert_eq!(
            serde_json::to_value(&clear).unwrap(),
            json!({ "session_id": "" })
        );

        let routine: Routine = serde_json::from_value(json!({
            "id": "routine-1",
            "user_id": "user-1",
            "agent_id": "agent-1",
            "cron": "0 * * * *",
            "prompt": "ping",
            "enabled": true,
            "session_id": "session-abc"
        }))
        .unwrap();
        assert_eq!(routine.session_id.as_deref(), Some("session-abc"));

        let routine: Routine = serde_json::from_value(routine_json("routine-2")).unwrap();
        assert_eq!(routine.session_id, None);
    }

    #[test]
    fn create_one_shot_serializes_run_at_without_cron() {
        let create = RoutineCreate::one_shot("agent-1", "2026-12-25T09:00:00Z", "Open presents")
            .with_name("Christmas");
        assert_eq!(
            serde_json::to_value(&create).unwrap(),
            json!({
                "agent_id": "agent-1",
                "prompt": "Open presents",
                "enabled": true,
                "name": "Christmas",
                "run_at": "2026-12-25T09:00:00Z"
            })
        );

        let patch = RoutinePatch {
            name: Some("Renamed".to_owned()),
            ..RoutinePatch::default()
        };
        assert_eq!(
            serde_json::to_value(&patch).unwrap(),
            json!({ "name": "Renamed" })
        );
    }

    #[test]
    fn routine_decodes_name_run_at_and_ignores_unknown_fields() {
        let routine: Routine = serde_json::from_value(json!({
            "id": "routine-1",
            "user_id": "user-1",
            "agent_id": "agent-1",
            "cron": "",
            "prompt": "ping",
            "enabled": true,
            "name": "Christmas",
            "run_at": "2026-12-25T09:00:00Z",
            "next_run_at": "2026-12-25T09:00:00Z",
            "created_at": "2026-09-01T09:00:00Z",
            "updated_at": "2026-09-02T10:00:00Z",
            "some_future_field": { "nested": [1, 2, 3] }
        }))
        .unwrap();
        assert_eq!(routine.name.as_deref(), Some("Christmas"));
        assert_eq!(routine.run_at.as_deref(), Some("2026-12-25T09:00:00Z"));

        let routine: Routine = serde_json::from_value(routine_json("routine-2")).unwrap();
        assert_eq!(routine.name, None);
        assert_eq!(routine.run_at, None);
    }

    #[test]
    fn routine_decodes_snake_case_and_null_schedule() {
        let routine: Routine = serde_json::from_value(json!({
            "id": "routine-1",
            "user_id": "user-1",
            "agent_id": "agent-1",
            "cron": "*/15 * * * *",
            "prompt": "ping",
            "enabled": false,
            "next_run_at": null,
            "created_at": "2026-09-01T09:00:00Z",
            "updated_at": "2026-09-02T10:00:00Z"
        }))
        .unwrap();
        assert_eq!(routine.id, "routine-1");
        assert!(!routine.enabled);
        assert_eq!(routine.next_run_at, None);
        assert_eq!(routine.created_at.as_deref(), Some("2026-09-01T09:00:00Z"));
    }

    #[tokio::test]
    async fn create_without_agent_preserves_prompt_and_propagates_required_id_error() {
        let mut server = Server::new_async().await;
        let prompt = " \t/test 🦀\r\n ";
        let mock = json_response(
            &mut server,
            "POST",
            "/",
            422,
            json!({"detail":[{"loc":["body","agent_id"],"msg":"Field required","type":"missing"}]}),
        )
        .match_body(Matcher::Json(json!({
            "run_at": "2030-01-01T00:00:00Z", "enabled": false, "prompt": prompt
        })))
        .create_async()
        .await;
        let mut body = RoutineCreate::without_agent(prompt);
        body.run_at = Some("2030-01-01T00:00:00Z".into());
        body.enabled = false;
        let err = client(&server)
            .create_without_agent(&body)
            .await
            .unwrap_err();
        assert_eq!(err.status(), Some(StatusCode::UNPROCESSABLE_ENTITY));
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn update_distinguishes_omission_null_and_replacement() {
        let mut server = Server::new_async().await;
        let mut changes = RoutinePatch::changes();
        assert_eq!(serde_json::to_value(&changes).unwrap(), json!({}));
        changes.cron = Some(None);
        changes.run_at = Some(Some("2030-01-01T00:00:00Z".into()));
        changes.session_id = Some(None);
        changes.name = Some(None);
        changes.prompt = Some(" \n\t".into());
        changes.enabled = Some(false);
        let mock = json_response(&mut server, "PATCH", "/r%20%231", 200, routine_json("r #1"))
            .match_body(Matcher::Json(json!({
                "cron": null, "run_at": "2030-01-01T00:00:00Z", "session_id": null,
                "name": null, "prompt": " \n\t", "enabled": false
            })))
            .create_async()
            .await;
        client(&server)
            .update_changes("r #1", &changes)
            .await
            .unwrap();
        mock.assert_async().await;

        let mut changes = RoutinePatch::changes();
        changes.run_at = Some(None);
        changes.cron = Some(Some("0 * * * *".into()));
        changes.name = Some(Some(" name ".into()));
        changes.session_id = Some(Some("s".into()));
        assert_eq!(
            serde_json::to_value(changes).unwrap(),
            json!({"run_at": null, "cron": "0 * * * *", "name": " name ", "session_id": "s"})
        );
    }

    #[tokio::test]
    async fn creates_routines_with_bearer_auth() {
        let mut server = Server::new_async().await;
        let mock = server
            .mock("POST", "/")
            .match_header("authorization", "Bearer key")
            .match_body(Matcher::Json(json!({
                "agent_id": "agent-1",
                "cron": "*/15 * * * *",
                "prompt": "Summarize open pull requests",
                "enabled": true
            })))
            .with_status(201)
            .with_header("content-type", "application/json")
            .with_body(routine_json("routine-1").to_string())
            .expect(1)
            .create_async()
            .await;

        let routine = client(&server)
            .create(&RoutineCreate::new(
                "agent-1",
                "*/15 * * * *",
                "Summarize open pull requests",
            ))
            .await
            .unwrap();

        assert_eq!(routine.id, "routine-1");
        assert_eq!(routine.agent_id, "agent-1");
        assert!(routine.enabled);
        assert_eq!(routine.next_run_at.as_deref(), Some("2026-09-08T12:15:00Z"));
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn lists_routines_with_optional_agent_filter() {
        let mut server = Server::new_async().await;
        let all_mock = json_response(&mut server, "GET", "/", 200, json!([routine_json("r-1")]))
            .create_async()
            .await;
        let routines = client(&server).list(None).await.unwrap();
        assert_eq!(routines.len(), 1);
        assert_eq!(routines[0].id, "r-1");
        all_mock.assert_async().await;

        let mut server = Server::new_async().await;
        let filtered_mock = server
            .mock("GET", "/?agent_id=agent-1")
            .match_header("authorization", "Bearer key")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!([routine_json("r-2")]).to_string())
            .expect(1)
            .create_async()
            .await;
        let routines = client(&server).list(Some("agent-1")).await.unwrap();
        assert_eq!(routines.len(), 1);
        assert_eq!(routines[0].id, "r-2");
        filtered_mock.assert_async().await;
    }

    #[tokio::test]
    async fn gets_updates_and_deletes_routines_by_id() {
        let mut server = Server::new_async().await;
        let get_mock = json_response(
            &mut server,
            "GET",
            "/routine-1",
            200,
            routine_json("routine-1"),
        )
        .create_async()
        .await;
        let routine = client(&server).get("routine-1").await.unwrap();
        assert_eq!(routine.prompt, "Summarize open pull requests");
        get_mock.assert_async().await;

        let mut server = Server::new_async().await;
        let update_mock = server
            .mock("PATCH", "/routine-1")
            .match_header("authorization", "Bearer key")
            .match_body(Matcher::Json(json!({ "enabled": false })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "routine-1",
                    "user_id": "user-1",
                    "agent_id": "agent-1",
                    "cron": "*/15 * * * *",
                    "prompt": "Summarize open pull requests",
                    "enabled": false,
                    "next_run_at": null,
                    "created_at": "2026-09-01T09:00:00Z",
                    "updated_at": "2026-09-08T11:00:00Z"
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;
        let routine = client(&server)
            .update(
                "routine-1",
                &RoutinePatch {
                    enabled: Some(false),
                    ..RoutinePatch::default()
                },
            )
            .await
            .unwrap();
        assert!(!routine.enabled);
        assert_eq!(routine.next_run_at, None);
        update_mock.assert_async().await;

        let mut server = Server::new_async().await;
        let delete_mock = server
            .mock("DELETE", "/routine-1")
            .match_header("authorization", "Bearer key")
            .with_status(204)
            .expect(1)
            .create_async()
            .await;
        client(&server).delete("routine-1").await.unwrap();
        delete_mock.assert_async().await;
    }

    #[tokio::test]
    async fn encodes_routine_ids_and_surfaces_api_errors() {
        let mut server = Server::new_async().await;
        let mock = json_response(
            &mut server,
            "GET",
            "/routine%20%231",
            200,
            routine_json("routine #1"),
        )
        .create_async()
        .await;
        let routine = client(&server).get("routine #1").await.unwrap();
        assert_eq!(routine.id, "routine #1");
        mock.assert_async().await;

        let mut server = Server::new_async().await;
        json_response(
            &mut server,
            "GET",
            "/missing",
            404,
            json!({ "detail": "routine not found" }),
        )
        .create_async()
        .await;
        let error = client(&server).get("missing").await.unwrap_err();
        assert_eq!(error.status(), Some(StatusCode::NOT_FOUND));
        assert!(error.to_string().contains("routine not found"));
    }
}
