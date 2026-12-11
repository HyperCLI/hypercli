//! Deployment webhooks: outbound webhook endpoints registered per agent
//! deployment.
//!
//! Mirrors the backend's `/agents/deployments/{agent_id}/webhooks` REST
//! surface and its snake_case wire payloads: `POST` registers a webhook and
//! returns its signing `secret` exactly once, `GET` lists metadata only
//! (secrets never round-trip in a list row), and `DELETE` revokes. The
//! delivery-results endpoint is secret-authenticated and is deliberately
//! not SDK surface. Wire field names stay snake_case without serde renames
//! because the DTO fields mirror the wire JSON verbatim, the same
//! convention the routines module documents.

use std::time::Duration;

use reqwest::{Method, StatusCode};
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use url::Url;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

/// Derive the webhooks agents API base from callers' configuration.
///
/// Unlike the routines and workspaces service mounts, deployment webhooks
/// live on the deployments surface of the agents base itself, so an
/// explicitly supplied base is kept exactly as given (scheme-implied and
/// with query/fragment stripped); without one, the agents base discovered
/// from `HYPER_API_BASE` (env first, then the config file) wins. The
/// surfaced path stays the caller's `/agents` mount, since webhook
/// endpoints hang off `{agents}/deployments/{agent_id}/webhooks`.
pub fn derive_webhooks_api_base(agents_api_base: Option<&str>) -> Result<Url, WebhooksApiError> {
    match agents_api_base
        .map(str::trim)
        .filter(|base| !base.is_empty())
    {
        Some(base) => normalize_webhooks_base(base),
        None => Ok(crate::config::discover_agents_api_base()?),
    }
}

fn normalize_webhooks_base(raw: &str) -> Result<Url, WebhooksApiError> {
    let raw = raw.trim_end_matches('/');
    let with_scheme = if raw.contains("://") {
        raw.to_owned()
    } else {
        format!("https://{raw}")
    };
    let mut url = Url::parse(&with_scheme).map_err(|_| WebhooksApiError::InvalidBaseUrl)?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(WebhooksApiError::InvalidBaseUrl);
    }
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

#[derive(Debug, Error)]
pub enum WebhooksApiError {
    #[error("API key required for deployment webhooks")]
    MissingApiKey,
    #[error("deployment webhooks base URL must be an http(s) hierarchical URL")]
    InvalidBaseUrl,
    #[error("could not resolve the agents API base for deployment webhooks: {0}")]
    BaseDiscovery(#[from] crate::config::ConfigError),
    #[error("deployment webhook request could not be sent: {0}")]
    Transport(String),
    #[error("deployment webhooks returned HTTP {status}: {detail}")]
    Api { status: StatusCode, detail: String },
    #[error("deployment webhooks returned an invalid response: {0}")]
    InvalidResponse(String),
}

impl WebhooksApiError {
    pub fn status(&self) -> Option<StatusCode> {
        match self {
            Self::Api { status, .. } => Some(*status),
            _ => None,
        }
    }
}

/// One webhook endpoint metadata row as the list projection reports it.
///
/// The list projection is metadata only: this type has no field that could
/// hold a secret, so a backend row that leaks a `secret` key is dropped by
/// serde before it can reach a caller's logs. Register responses use
/// [`WebhookRegistration`] instead.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct Webhook {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// Register-request body: `kind` selects the webhook kind, and `provider`,
/// `label`, and a caller-supplied `secret` may ride along when the flow
/// needs them.
///
/// Deliberately not `Debug`: a caller-supplied `secret` is secret material
/// and must not enter logs or traces.
#[derive(Clone, Serialize)]
pub struct WebhookCreate {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
}

impl WebhookCreate {
    pub fn new(kind: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            provider: None,
            label: None,
            secret: None,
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

    /// Supply the caller-owned signing secret. `None` (the default) lets
    /// the backend mint one, which it returns exactly once on register.
    pub fn with_secret(mut self, secret: impl Into<String>) -> Self {
        self.secret = Some(secret.into());
        self
    }
}

/// Receipt of registering a webhook: the webhook identity plus its signing
/// `secret` displayed exactly once, as the register response is the only
/// place the wire carries it.
///
/// Deliberately not `Debug`: `secret` is a live credential and must not
/// enter logs or traces. Like the deployment logs token, it is displayed
/// once by the caller and then only ever stored server-side.
#[derive(Clone, Deserialize)]
pub struct WebhookRegistration {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub secret: String,
    #[serde(default)]
    pub state: String,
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

async fn handle_response(response: reqwest::Response) -> Result<Value, WebhooksApiError> {
    let status = response.status();
    if status.as_u16() >= 400 {
        let text = response.text().await.unwrap_or_default();
        return Err(WebhooksApiError::Api {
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
        .map_err(|error| WebhooksApiError::Transport(error.to_string()))?;
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&text)
        .map_err(|error| WebhooksApiError::InvalidResponse(error.to_string()))
}

/// Async client for the deployment webhooks mounted at
/// `{agents}/deployments/{agent_id}/webhooks`.
#[derive(Clone)]
pub struct WebhooksApiClient {
    api_base: Url,
    api_key: SecretString,
    http: reqwest::Client,
}

impl WebhooksApiClient {
    pub fn new(
        agents_api_base: Url,
        api_key: impl Into<SecretString>,
    ) -> Result<Self, WebhooksApiError> {
        Self::with_timeout(agents_api_base, api_key, DEFAULT_TIMEOUT)
    }

    pub fn with_timeout(
        agents_api_base: Url,
        api_key: impl Into<SecretString>,
        timeout: Duration,
    ) -> Result<Self, WebhooksApiError> {
        if !matches!(agents_api_base.scheme(), "http" | "https")
            || agents_api_base.cannot_be_a_base()
        {
            return Err(WebhooksApiError::InvalidBaseUrl);
        }
        let api_key = api_key.into();
        if api_key.expose_secret().is_empty() {
            return Err(WebhooksApiError::MissingApiKey);
        }
        let http = reqwest::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| WebhooksApiError::Transport(error.to_string()))?;
        Ok(Self {
            api_base: agents_api_base,
            api_key,
            http,
        })
    }

    /// Build a client from an agents API base URL string, falling back to
    /// the agents base discovered from `HYPER_API_BASE` (env first, then the
    /// config file) when none is supplied.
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

    fn webhooks_path(&self, agent_id: &str) -> String {
        format!("/deployments/{}/webhooks", encode_ref(agent_id))
    }

    async fn request<B>(
        &self,
        method: Method,
        path: &str,
        body: Option<&B>,
    ) -> Result<Value, WebhooksApiError>
    where
        B: Serialize + ?Sized,
    {
        let mut builder = self
            .http
            .request(method, self.endpoint(path))
            .bearer_auth(self.api_key.expose_secret());
        if let Some(body) = body {
            builder = builder.json(body);
        }
        let response = builder
            .send()
            .await
            .map_err(|error| WebhooksApiError::Transport(error.to_string()))?;
        handle_response(response).await
    }

    fn decode<T: serde::de::DeserializeOwned>(data: Value) -> Result<T, WebhooksApiError> {
        serde_json::from_value(data)
            .map_err(|error| WebhooksApiError::InvalidResponse(error.to_string()))
    }

    /// List a deployment's webhooks. The wire projection is metadata only;
    /// register is the only call that ever carries a secret.
    pub async fn list_webhooks(&self, agent_id: &str) -> Result<Vec<Webhook>, WebhooksApiError> {
        let data = self
            .request(
                Method::GET,
                &self.webhooks_path(agent_id),
                Option::<&()>::None,
            )
            .await?;
        match data {
            Value::Null => Ok(Vec::new()),
            Value::Array(_) => Self::decode(data),
            _ => Err(WebhooksApiError::InvalidResponse(
                "Webhooks response must be an array.".to_owned(),
            )),
        }
    }

    /// Register a webhook for a deployment. The returned receipt carries
    /// the signing `secret` exactly once: the backend never re-displays it.
    pub async fn register_webhook(
        &self,
        agent_id: &str,
        request: &WebhookCreate,
    ) -> Result<WebhookRegistration, WebhooksApiError> {
        let data = self
            .request(Method::POST, &self.webhooks_path(agent_id), Some(request))
            .await?;
        Self::decode(data)
    }

    /// Revoke (delete) a webhook registration.
    pub async fn revoke_webhook(
        &self,
        agent_id: &str,
        webhook_id: &str,
    ) -> Result<(), WebhooksApiError> {
        let path = format!(
            "{}/{}",
            self.webhooks_path(agent_id),
            encode_ref(webhook_id)
        );
        self.request(Method::DELETE, &path, Option::<&()>::None)
            .await?;
        Ok(())
    }
}
