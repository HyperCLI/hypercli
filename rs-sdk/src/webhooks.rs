//! Agent deployment webhook registrations API.
//!
//! Wire contract: `agents/backend/agents/webhooks/registration_routes.py`
//! - `POST   /agents/deployments/{agent_id}/webhooks`
//! - `GET    /agents/deployments/{agent_id}/webhooks`
//! - `DELETE /agents/deployments/{agent_id}/webhooks/{webhook_id}`

use std::fmt;
use std::time::Duration;

use reqwest::header::{HeaderName, HeaderValue};
use reqwest::{Method, StatusCode};
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use url::Url;
use uuid::Uuid;

use crate::HyperCliClient;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
const IDEMPOTENCY_KEY_HEADER: HeaderName = HeaderName::from_static("idempotency-key");

/// Resolve the agents API base URL for deployment webhook routes (ensuring `/agents`).
///
/// When `agents_api_base` is provided, preserves its origin while normalizing a
/// trailing `/api` or bare origin to `/agents`. When omitted, discovers the
/// configured agents API base via [`crate::config::discover_agents_api_base`].
pub fn derive_webhooks_api_base(agents_api_base: Option<&str>) -> Result<Url, WebhooksApiError> {
    match agents_api_base
        .map(str::trim)
        .filter(|base| !base.is_empty())
    {
        Some(raw) => crate::config::normalize_explicit_agents_api_base(raw)
            .map_err(|_| WebhooksApiError::InvalidBaseUrl),
        None => Ok(crate::config::discover_agents_api_base()?),
    }
}

#[derive(Error)]
pub enum WebhooksApiError {
    #[error("API key required for webhooks")]
    MissingApiKey,
    #[error("webhooks base URL must be an http(s) hierarchical URL")]
    InvalidBaseUrl,
    #[error("could not resolve the agents API base for webhooks derivation: {0}")]
    BaseDiscovery(#[from] crate::config::ConfigError),
    #[error("invalid webhooks request header: {0}")]
    InvalidHeader(String),
    #[error("webhooks request could not be sent: {0}")]
    Transport(String),
    #[error("webhooks returned HTTP {status}")]
    Api { status: StatusCode, detail: String },
    #[error("webhooks returned an invalid response: {0}")]
    InvalidResponse(String),
}

// Validation errors can include the original request input. Keep the detail
// available to explicit callers without copying it into logs or panic output.
impl fmt::Debug for WebhooksApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

impl WebhooksApiError {
    pub fn status(&self) -> Option<StatusCode> {
        match self {
            Self::Api { status, .. } => Some(*status),
            _ => None,
        }
    }

    /// Untrusted server detail. May contain private inputs; do not log it.
    pub fn detail(&self) -> Option<&str> {
        match self {
            Self::Api { detail, .. } => Some(detail.as_str()),
            _ => None,
        }
    }
}

/// Registration kind accepted by `WebhookRegistration` on the backend.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum WebhookKind {
    Trigger,
    Chat,
}

/// Lifecycle state of a webhook registration row.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum WebhookState {
    Active,
    Revoked,
}

/// Request payload for `POST /agents/deployments/{agent_id}/webhooks`.
///
/// The backend enforces `extra="forbid"` and mints the display-once secret
/// server-side; this type intentionally omits any `secret` field, and
/// `idempotency_key` is forwarded only as the `Idempotency-Key` request header.
#[derive(Clone, Serialize, Eq, PartialEq)]
pub struct CreateWebhookRequest {
    pub kind: WebhookKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(rename = "sessionId", skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Forwarded as the `Idempotency-Key` HTTP header, never serialized in the JSON body.
    #[serde(skip_serializing)]
    pub idempotency_key: Option<String>,
}

impl fmt::Debug for CreateWebhookRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateWebhookRequest")
            .field("kind", &self.kind)
            .finish_non_exhaustive()
    }
}

impl CreateWebhookRequest {
    pub fn trigger() -> Self {
        Self {
            kind: WebhookKind::Trigger,
            provider: None,
            label: None,
            session_id: None,
            idempotency_key: None,
        }
    }

    pub fn chat(provider: impl Into<String>) -> Self {
        Self {
            kind: WebhookKind::Chat,
            provider: Some(provider.into()),
            label: None,
            session_id: None,
            idempotency_key: None,
        }
    }

    pub fn with_provider(mut self, provider: impl Into<String>) -> Self {
        self.provider = Some(provider.into());
        self
    }

    pub fn with_label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    pub fn with_session_id(mut self, session_id: impl Into<String>) -> Self {
        self.session_id = Some(session_id.into());
        self
    }

    pub fn with_idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.idempotency_key = Some(key.into());
        self
    }
}

/// Response from `POST /agents/deployments/{agent_id}/webhooks`.
///
/// `secret` is minted server-side and returned once on fresh creation; an
/// idempotent replay omits it (`None`). `Debug` redacts `secret` so it cannot
/// leak into logs.
#[derive(Clone, Deserialize, Eq, PartialEq)]
pub struct WebhookRegistration {
    pub id: String,
    pub url: String,
    #[serde(default)]
    pub secret: Option<String>,
    pub state: WebhookState,
    pub kind: WebhookKind,
    #[serde(deserialize_with = "Option::deserialize")]
    pub provider: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub label: Option<String>,
    #[serde(rename = "sessionId", deserialize_with = "Option::deserialize")]
    pub session_id: Option<String>,
}

impl fmt::Debug for WebhookRegistration {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebhookRegistration")
            .field("id", &self.id)
            .field("url", &"[REDACTED]")
            .field("secret", &self.secret.as_ref().map(|_| "[REDACTED]"))
            .field("state", &self.state)
            .field("kind", &self.kind)
            .field("provider", &self.provider)
            .field("label", &self.label)
            .field("session_id", &self.session_id)
            .finish()
    }
}

/// Metadata item returned inside `{"items": [...]}` from
/// `GET /agents/deployments/{agent_id}/webhooks`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct Webhook {
    pub id: String,
    pub kind: WebhookKind,
    #[serde(deserialize_with = "Option::deserialize")]
    pub provider: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub label: Option<String>,
    #[serde(rename = "sessionId", deserialize_with = "Option::deserialize")]
    pub session_id: Option<String>,
    pub state: WebhookState,
    #[serde(rename = "createdAt", deserialize_with = "Option::deserialize")]
    pub created_at: Option<String>,
    #[serde(rename = "updatedAt", deserialize_with = "Option::deserialize")]
    pub updated_at: Option<String>,
}

#[derive(Deserialize)]
struct WebhookListEnvelope {
    items: Vec<Webhook>,
}

/// Receipt returned by `DELETE /agents/deployments/{agent_id}/webhooks/{webhook_id}`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct WebhookRevokeReceipt {
    pub id: String,
    pub state: WebhookState,
    pub kind: WebhookKind,
    #[serde(deserialize_with = "Option::deserialize")]
    pub provider: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub label: Option<String>,
    #[serde(rename = "sessionId", deserialize_with = "Option::deserialize")]
    pub session_id: Option<String>,
}

/// Percent-encode a single path segment (spaces encode as `%20`).
fn encode_ref(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

pub(crate) fn same_id(received: &str, requested: &str) -> bool {
    received == requested
        || matches!((Uuid::parse_str(received), Uuid::parse_str(requested)), (Ok(a), Ok(b)) if a == b)
}

fn normalized(value: Option<&str>) -> Option<&str> {
    // Python str.strip() also treats the four ASCII separators as whitespace.
    value
        .map(|s| s.trim_matches(|c: char| c.is_whitespace() || matches!(c, '\x1c'..='\x1f')))
        .filter(|s| !s.is_empty())
}

fn valid_registration(w: &WebhookRegistration, request: &CreateWebhookRequest) -> bool {
    let receiver = Url::parse(&w.url).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.path().ends_with(&format!("/agents/webhooks/{}", w.id))
    });
    if !receiver
        || w.id.trim().is_empty()
        || w.state != WebhookState::Active
        || w.kind != request.kind
        || w.provider.as_deref() != normalized(request.provider.as_deref())
        || w.label.as_deref() != normalized(request.label.as_deref())
        || w.session_id.as_deref() != normalized(request.session_id.as_deref())
    {
        return false;
    }
    // Only an explicit key or label can produce a replay. A fresh registration
    // must supply a usable bearer exactly once, never embedded in metadata.
    match &w.secret {
        None => normalized(request.idempotency_key.as_deref()).is_some() || w.label.is_some(),
        Some(secret) => {
            !secret.is_empty()
                && secret.bytes().all(|b| b.is_ascii_graphic())
                && ![
                    Some(&w.url),
                    Some(&w.id),
                    w.provider.as_ref(),
                    w.label.as_ref(),
                    w.session_id.as_ref(),
                ]
                .into_iter()
                .flatten()
                .any(|field| field.contains(secret))
        }
    }
}

fn valid_metadata(row: &Value, api_key: &str, idempotency_key: Option<&str>) -> bool {
    // valid_registration checks these three fields against the normalized
    // request. A label, provider or session may intentionally double as the
    // idempotency key. The owner credential is never permitted in metadata.
    row.as_object().is_some_and(|fields| {
        fields.iter().all(|(field, value)| {
            matches!(field.as_str(), "kind" | "state")
                || value.as_str().is_none_or(|s| {
                    !s.contains(api_key)
                        && (Some(s) != idempotency_key
                            || matches!(field.as_str(), "label" | "provider" | "sessionId"))
                })
        })
    })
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

async fn handle_response(response: reqwest::Response) -> Result<Value, WebhooksApiError> {
    let status = response.status();
    if status.as_u16() >= 400 {
        let text = response.text().await.unwrap_or_default();
        return Err(WebhooksApiError::Api {
            status,
            detail: response_error_detail(status, &text),
        });
    }
    if status != StatusCode::OK {
        return Err(WebhooksApiError::Api {
            status,
            detail: "unexpected webhook response status".into(),
        });
    }
    let text = response
        .text()
        .await
        .map_err(|error| WebhooksApiError::Transport(error.without_url().to_string()))?;
    if text.trim().is_empty() {
        return Err(WebhooksApiError::InvalidResponse(
            "webhooks response body was empty".to_owned(),
        ));
    }
    serde_json::from_str(&text)
        .map_err(|error| WebhooksApiError::InvalidResponse(error.to_string()))
}

/// Async client for deployment webhook registrations mounted under the agents API base.
#[derive(Clone)]
pub struct WebhooksApiClient {
    api_base: Url,
    api_key: SecretString,
    http: reqwest::Client,
}

impl fmt::Debug for WebhooksApiClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebhooksApiClient")
            .field("api_base", &self.api_base)
            .field("api_key", &"[REDACTED]")
            .finish()
    }
}

impl HyperCliClient {
    /// Async client for deployment webhook registrations sharing this client's
    /// agents API base, credential, and async HTTP transport.
    pub fn webhooks(&self) -> WebhooksApiClient {
        WebhooksApiClient {
            api_base: self.api_base.clone(),
            api_key: self.api_key.clone(),
            http: self.async_http.clone(),
        }
    }
}

impl WebhooksApiClient {
    pub fn new(api_base: Url, api_key: impl Into<SecretString>) -> Result<Self, WebhooksApiError> {
        Self::with_timeout(api_base, api_key, DEFAULT_TIMEOUT)
    }

    pub fn with_timeout(
        api_base: Url,
        api_key: impl Into<SecretString>,
        timeout: Duration,
    ) -> Result<Self, WebhooksApiError> {
        if !matches!(api_base.scheme(), "http" | "https") || api_base.cannot_be_a_base() {
            return Err(WebhooksApiError::InvalidBaseUrl);
        }
        let api_key = api_key.into();
        if api_key.expose_secret().is_empty() {
            return Err(WebhooksApiError::MissingApiKey);
        }
        let http = reqwest::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .map_err(|error| WebhooksApiError::Transport(error.to_string()))?;
        Ok(Self {
            api_base,
            api_key,
            http,
        })
    }

    /// Build a client from an agents API base URL (ensuring `/agents` is present).
    pub fn from_agents_api_base(
        agents_api_base: Option<&str>,
        api_key: impl Into<SecretString>,
    ) -> Result<Self, WebhooksApiError> {
        Self::new(derive_webhooks_api_base(agents_api_base)?, api_key)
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
        body: Option<&B>,
        idempotency_key: Option<&str>,
    ) -> Result<Value, WebhooksApiError>
    where
        B: Serialize + ?Sized,
    {
        let mut builder = self
            .http
            .request(method, self.endpoint(path))
            .bearer_auth(self.api_key.expose_secret());
        if let Some(key) = idempotency_key {
            let mut value = HeaderValue::from_str(key)
                .map_err(|error| WebhooksApiError::InvalidHeader(error.to_string()))?;
            value.set_sensitive(true);
            builder = builder.header(IDEMPOTENCY_KEY_HEADER, value);
        }
        if let Some(body) = body {
            builder = builder.json(body);
        }
        let response = builder
            .send()
            .await
            .map_err(|error| WebhooksApiError::Transport(error.without_url().to_string()))?;
        let api_key = self.api_key.expose_secret();
        let idempotency_key = normalized(idempotency_key);
        let data = handle_response(response).await?;
        let valid = |row: &Value| valid_metadata(row, api_key, idempotency_key);
        if !valid(&data)
            || data["items"]
                .as_array()
                .is_some_and(|rows| !rows.iter().all(valid))
        {
            return Err(WebhooksApiError::InvalidResponse(
                "invalid webhook metadata".into(),
            ));
        }
        Ok(data)
    }

    fn decode<T: serde::de::DeserializeOwned>(data: Value) -> Result<T, WebhooksApiError> {
        crate::client::decode_response(data).map_err(WebhooksApiError::InvalidResponse)
    }

    /// Register a deployment webhook (`POST /agents/deployments/{agent_id}/webhooks`).
    ///
    /// Mutations are sent once (never automatically retried).
    pub async fn create(
        &self,
        agent_id: &str,
        request: &CreateWebhookRequest,
    ) -> Result<WebhookRegistration, WebhooksApiError> {
        let data = self
            .request(
                Method::POST,
                &format!("/deployments/{}/webhooks", encode_ref(agent_id)),
                Some(request),
                request.idempotency_key.as_deref(),
            )
            .await?;
        if data.get("secret").is_some_and(Value::is_null) {
            return Err(WebhooksApiError::InvalidResponse(
                "webhook registration response contained a null secret".to_owned(),
            ));
        }
        let registration: WebhookRegistration = Self::decode(data)?;
        if !valid_registration(&registration, request) {
            return Err(WebhooksApiError::InvalidResponse(
                "invalid webhook registration receipt".to_owned(),
            ));
        }
        Ok(registration)
    }

    /// List metadata for all webhooks registered on a deployment
    /// (`GET /agents/deployments/{agent_id}/webhooks`).
    pub async fn list(&self, agent_id: &str) -> Result<Vec<Webhook>, WebhooksApiError> {
        let data = self
            .request(
                Method::GET,
                &format!("/deployments/{}/webhooks", encode_ref(agent_id)),
                Option::<&()>::None,
                None,
            )
            .await?;
        let envelope: WebhookListEnvelope = Self::decode(data)?;
        if envelope.items.iter().any(|item| item.id.trim().is_empty()) {
            return Err(WebhooksApiError::InvalidResponse(
                "missing webhook id".into(),
            ));
        }
        Ok(envelope.items)
    }

    /// Revoke an active webhook registration
    /// (`DELETE /agents/deployments/{agent_id}/webhooks/{webhook_id}`).
    ///
    /// Mutations are sent once (never automatically retried).
    pub async fn revoke(
        &self,
        agent_id: &str,
        webhook_id: &str,
    ) -> Result<WebhookRevokeReceipt, WebhooksApiError> {
        let data = self
            .request(
                Method::DELETE,
                &format!(
                    "/deployments/{}/webhooks/{}",
                    encode_ref(agent_id),
                    encode_ref(webhook_id),
                ),
                Option::<&()>::None,
                None,
            )
            .await?;
        let receipt: WebhookRevokeReceipt = Self::decode(data)?;
        if receipt.id.trim().is_empty()
            || !same_id(&receipt.id, webhook_id)
            || receipt.state != WebhookState::Revoked
        {
            return Err(WebhooksApiError::InvalidResponse(
                "invalid webhook revocation receipt".to_owned(),
            ));
        }
        Ok(receipt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webhook_mismatch_omits_response_data() {
        let error = WebhooksApiClient::decode::<Vec<Webhook>>(serde_json::json!("webhook-canary"))
            .unwrap_err();
        assert!(!format!("{error} {error:?}").contains("canary"));
    }
}
