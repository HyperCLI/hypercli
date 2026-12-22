//! Integrations facade surface: OAuth-backed third-party provider
//! connections (GitHub, Slack, ...) fronted by the `/integrations` FastAPI
//! service. Mirrors ts integrations.ts and py integrations.py: the facade's
//! own API base derives from the agents base, tags are validated to the
//! facade's closed shape, and searches re-filter defensively when an older
//! facade ignores query parameters.

use std::{collections::BTreeMap, time::Instant};

use secrecy::ExposeSecret;
use serde_json::{json, Map, Value};

use crate::{HyperCliClient, HyperCliError};

mod mcp;
pub use mcp::IntegrationsMcp;

/// The facade's API base rule (ts `deriveIntegrationsApiBase`): a base
/// already ending in `/integrations` stays; an agents base (or any other
/// base) has its `/agents` suffix stripped and gains `/integrations`.
pub fn derive_integrations_api_base(agents_api_base: &str) -> Result<url::Url, HyperCliError> {
    let raw = agents_api_base.trim().trim_end_matches('/');
    let with_scheme = if raw.contains("://") {
        raw.to_owned()
    } else {
        format!("https://{raw}")
    };
    let parsed = url::Url::parse(&with_scheme)
        .map_err(|_| HyperCliError::InvalidResponse("invalid integrations base".into()))?;
    let trimmed_path = parsed.path().trim_end_matches('/');
    if trimmed_path.ends_with("/integrations") {
        return Ok(parsed);
    }
    let root = trimmed_path.strip_suffix("/agents").unwrap_or(trimmed_path);
    let mut path = String::from("/");
    if root.is_empty() {
        path.push_str("integrations");
    } else {
        path.push_str(&format!("{}/integrations", root.trim_start_matches('/')));
    }
    let mut output = parsed.clone();
    output.set_path(&path);
    output.set_query(None);
    output.set_fragment(None);
    Ok(output)
}

/// One integration provider from the catalog.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Provider {
    pub name: String,
    pub provider_id: String,
    pub display_name: String,
    /// OAuth flow name the facade uses.
    pub auth: String,
    pub modes: Vec<String>,
    pub backend: String,
    pub icon_url: String,
    pub categories: Option<Vec<String>>,
    pub docs_url: Option<String>,
    pub description: Option<String>,
    pub connect_flow: Option<Value>,
}

/// One connection row the facade tracks for the caller.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ConnectionInfo {
    pub id: String,
    pub errors: Vec<String>,
    /// Hyper enablement when the facade reports it.
    pub hyper_enabled: Option<bool>,
    /// User-pencilled display name, or provider-derived label.
    pub label: Option<String>,
    /// Facade metadata; `None` only when the facade did not report tags.
    pub tags: Option<BTreeMap<String, String>>,
    pub created_at: Option<String>,
    /// Last facade-accepted write stamp; absent on rows it never stamped.
    pub updated_at: Option<String>,
}

/// A provider plus the caller's connection state within it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ConnectionEntry {
    pub provider: Provider,
    pub connected: bool,
    pub backend_available: bool,
    pub connection: Option<ConnectionInfo>,
    pub connections: Option<Vec<ConnectionInfo>>,
    /// True when the facade authoritatively applied the requested filters.
    pub filters_applied: Option<bool>,
}

/// An OAuth connect session the user must visit.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ConnectSession {
    pub provider: String,
    pub authorize_url: String,
    pub expires_at: Option<String>,
    pub stack: String,
}

/// A freshly minted provider access token.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TokenResponse {
    pub provider: String,
    pub access_token: String,
    pub expires_at: Option<String>,
    pub stack: String,
}

/// Native Nango credentials (may include long-lived secrets; requires the
/// credentials mode).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CredentialsResponse {
    pub provider: String,
    pub connection_id: String,
    pub credentials: Map<String, Value>,
    pub stack: String,
}

/// Completion receipt for the OAuth flow.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ConnectCompletion {
    pub provider: String,
    pub connected: bool,
    pub connection: Option<ConnectionInfo>,
    pub stack: String,
}

/// Toggle receipt.
#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
pub struct EnabledReceipt {
    pub provider: String,
    pub enabled: bool,
}

/// Label write receipt.
#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(default)]
pub struct LabelReceipt {
    pub provider: String,
    pub label: Option<String>,
}

/// Metadata update receipt.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct UpdateReceipt {
    pub provider: String,
    pub label: Option<String>,
    pub tags: Option<BTreeMap<String, String>>,
}

/// Disconnect receipt.
#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
pub struct DisconnectReceipt {
    pub provider: String,
    pub deleted: bool,
}

/// Facade-level failure with an HTTP status and a machine-oriented detail.
#[derive(Clone, Debug, thiserror::Error, PartialEq)]
#[error("integrations API error {status}: {detail}")]
pub struct IntegrationsError {
    pub status: reqwest::StatusCode,
    pub detail: String,
}

impl IntegrationsError {
    pub(crate) fn new(status: u16, detail: impl Into<String>) -> Self {
        Self {
            status: reqwest::StatusCode::from_u16(status)
                .unwrap_or(reqwest::StatusCode::BAD_GATEWAY),
            detail: detail.into(),
        }
    }
}

/// Integrations surface errors: facade API failures stay typed, transport
/// failures stay [`HyperCliError`].
#[derive(Debug, thiserror::Error)]
pub enum IntegrationsApiError {
    #[error(transparent)]
    Transport(#[from] HyperCliError),
    #[error("{error}")]
    Api { error: IntegrationsError },
}

impl From<IntegrationsError> for IntegrationsApiError {
    fn from(error: IntegrationsError) -> Self {
        Self::Api { error }
    }
}

/// Connection-tag validation state: the facade's closed tag shape
/// (`[A-Za-z0-9][A-Za-z0-9_.-]{0,63}` keys, at most 32 entries, values of
/// at most 256 characters, sorted keys, and a 4096-byte serialized bound).
const MAX_CONNECTION_TAGS: usize = 32;
const MAX_TAG_VALUE_CHARS: usize = 256;
const MAX_TAGS_JSON_BYTES: usize = 4096;

fn valid_tag_key(key: &str) -> bool {
    let mut bytes = key.bytes();
    matches!(bytes.next(), Some(first) if first.is_ascii_alphanumeric())
        && key.len() <= 64
        && key.bytes().skip(1).all(|byte| {
            byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'.' || byte == b'-'
        })
}

/// Validate connection tags against the facade's closed shape. `status`
/// mirrors the ts convention: 400 for caller-supplied tags, 502 for wire
/// tags.
pub fn connection_tags(
    value: Option<&Value>,
    status: u16,
) -> Result<BTreeMap<String, String>, IntegrationsError> {
    let invalid = || IntegrationsError::new(status, "Invalid connection tags");
    let Some(record) = value else {
        // Absent tags are a no-op filter (ts `value === undefined => {}`),
        // and row-side absence stays visible through `ConnectionInfo::tags`
        // being None rather than empty.
        return Ok(BTreeMap::new());
    };
    let Some(record) = record.as_object() else {
        return Err(invalid());
    };
    if record.len() > MAX_CONNECTION_TAGS {
        return Err(invalid());
    }
    let mut tags = BTreeMap::new();
    for (key, item) in record {
        if !valid_tag_key(key) {
            return Err(invalid());
        }
        let Some(text) = item.as_str() else {
            return Err(invalid());
        };
        if text.chars().count() > MAX_TAG_VALUE_CHARS {
            return Err(invalid());
        }
        tags.insert(key.clone(), text.to_owned());
    }
    let encoded = serde_json::to_vec(&tags).unwrap_or_default();
    if encoded.len() > MAX_TAGS_JSON_BYTES {
        return Err(invalid());
    }
    Ok(tags)
}

fn string_or_none(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(text) => Some(text.clone()),
        other => Some(other.to_string()),
    }
}

fn field<'value>(record: &'value Map<String, Value>, key: &str, alias: &str) -> &'value Value {
    record
        .get(key)
        .filter(|value| !value.is_null())
        .or_else(|| record.get(alias))
        .unwrap_or(&Value::Null)
}

fn tags_checked(tags: &BTreeMap<String, String>) -> Option<BTreeMap<String, String>> {
    let value = serde_json::to_value(tags).unwrap_or(Value::Null);
    connection_tags(Some(&value), 400).ok()
}

fn encode_component(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char);
            }
            other => encoded.push_str(&format!("%{other:02X}")),
        }
    }
    encoded
}

fn provider_from_value(name: &str, data: &Map<String, Value>) -> Provider {
    Provider {
        name: name.to_owned(),
        provider_id: field(data, "provider_id", "providerId")
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        display_name: field(data, "display_name", "displayName")
            .as_str()
            .or_else(|| data.get("name").and_then(Value::as_str))
            .unwrap_or(name)
            .to_owned(),
        auth: data
            .get("auth")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        modes: data
            .get("modes")
            .and_then(Value::as_array)
            .map(|modes| {
                modes
                    .iter()
                    .map(|mode| mode.to_string().trim_matches('"').to_owned())
                    .collect()
            })
            .unwrap_or_default(),
        backend: field(data, "backend", "")
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        icon_url: field(data, "icon_url", "iconUrl")
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        categories: data
            .get("categories")
            .and_then(Value::as_array)
            .map(|entries| {
                entries
                    .iter()
                    .map(|entry| entry.to_string().trim_matches('"').to_owned())
                    .collect::<Vec<_>>()
            }),
        docs_url: string_or_none(field(data, "docs_url", "docsUrl")),
        description: data
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_owned),
        connect_flow: data
            .get("connect_flow")
            .cloned()
            .filter(|value| !value.is_null()),
    }
}

fn connection_info_from_value(value: &Value) -> Result<ConnectionInfo, IntegrationsApiError> {
    let record = value
        .as_object()
        .ok_or_else(|| IntegrationsError::new(502, "Invalid connection info"))?;
    let id = record
        .get("id")
        .filter(|value| !value.is_null())
        .or_else(|| record.get("connection_id"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let errors = record
        .get("errors")
        .and_then(Value::as_array)
        .map(|errors| {
            errors
                .iter()
                .map(|error| error.to_string().trim_matches('"').to_owned())
                .collect()
        })
        .unwrap_or_default();
    let hyper_enabled = match record
        .get("hyper_enabled")
        .or_else(|| record.get("hyperEnabled"))
    {
        Some(Value::Bool(enabled)) => Some(*enabled),
        Some(Value::Null) | None => record.get("enabled").and_then(Value::as_bool),
        _ => None,
    };
    let label = match record.get("label") {
        Some(value) => value
            .as_str()
            .filter(|label| !label.is_empty())
            .map(str::to_owned),
        None => None,
    };
    let tags = match record.get("tags") {
        Some(tags) => Some(connection_tags(Some(tags), 502)?),
        None => None,
    };
    let created_at = string_or_none(field(record, "created_at", "createdAt"));
    // Emitted only when the facade sent it: no stamp means no key at all.
    let updated_at = record
        .get("updated_at")
        .or_else(|| record.get("updatedAt"))
        .and_then(string_or_none);
    Ok(ConnectionInfo {
        id,
        errors,
        hyper_enabled,
        label,
        tags,
        created_at,
        updated_at,
    })
}

fn connection_entry_from_value(
    name: &str,
    data: &Map<String, Value>,
) -> Result<ConnectionEntry, IntegrationsApiError> {
    Ok(ConnectionEntry {
        provider: provider_from_value(name, data),
        connected: data
            .get("connected")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        backend_available: data
            .get("backend_available")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        connection: match data.get("connection") {
            Some(connection) if !connection.is_null() => {
                Some(connection_info_from_value(connection)?)
            }
            _ => None,
        },
        connections: match data.get("connections") {
            Some(Value::Array(rows)) => {
                let mut parsed = Vec::new();
                for row in rows {
                    parsed.push(connection_info_from_value(row)?);
                }
                Some(parsed)
            }
            _ => None,
        },
        filters_applied: data
            .get("filters_applied")
            .and_then(Value::as_bool)
            .filter(|applied| *applied),
    })
}

fn connect_session_from_value(data: &Value) -> ConnectSession {
    let record = data.as_object().cloned().unwrap_or_default();
    ConnectSession {
        provider: record
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        authorize_url: field(&record, "authorize_url", "authorizeUrl")
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        expires_at: string_or_none(field(&record, "expires_at", "expiresAt")),
        stack: record
            .get("stack")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
    }
}

fn token_response_from_value(data: &Value) -> TokenResponse {
    let record = data.as_object().cloned().unwrap_or_default();
    TokenResponse {
        provider: record
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        access_token: field(&record, "access_token", "accessToken")
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        expires_at: string_or_none(field(&record, "expires_at", "expiresAt")),
        stack: record
            .get("stack")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
    }
}

/// Filters for the provider-connection listing.
#[derive(Clone, Debug, Default)]
pub struct ConnectionListFilters<'filters> {
    pub provider: Option<&'filters str>,
    /// Metadata search needle the facade filters on.
    pub query: Option<&'filters str>,
    /// Exact connection-label filter.
    pub name: Option<&'filters str>,
    /// Tag filters: applied as repeated `tag=key=value` query entries.
    pub tags: Option<BTreeMap<String, String>>,
}

/// Bound options for the proxy passthrough.
#[derive(Default)]
pub struct ProxyOptions {
    /// Upstream method; defaults to GET.
    pub method: Option<String>,
    pub body: Option<Value>,
    /// Query entries appended to the path's own query.
    pub query: Option<Vec<(String, String)>>,
    pub connection_id: Option<String>,
    /// Upstream headers, forwarded as `Nango-Proxy-*`.
    pub headers: Option<Vec<(String, String)>>,
}

/// Blocking integrations-facade client, rooted at
/// [`derive_integrations_api_base`] of the parent's agents base.
#[derive(Clone)]
pub struct IntegrationsClient<'client> {
    client: &'client HyperCliClient,
    base: url::Url,
    deadline: Option<Instant>,
}

impl HyperCliClient {
    /// The integrations facade API on the derived `/integrations` base.
    pub fn integrations(&self) -> IntegrationsClient<'_> {
        IntegrationsClient {
            client: self,
            deadline: None,
            base: derive_integrations_api_base(self.api_base.as_str())
                .expect("the parent's normalized agents base has already validated"),
        }
    }

    /// The integrations facade on an explicit base URL.
    pub fn integrations_on(&self, base: url::Url) -> IntegrationsClient<'_> {
        IntegrationsClient {
            client: self,
            base,
            deadline: None,
        }
    }
}

impl IntegrationsClient<'_> {
    /// Share a single monotonic deadline across REST requests and GET attempts.
    pub fn with_deadline(mut self, deadline: Instant) -> Self {
        self.deadline = Some(deadline);
        self
    }

    fn remaining(&self) -> Result<Option<std::time::Duration>, IntegrationsApiError> {
        self.deadline
            .map(|deadline| {
                deadline
                    .checked_duration_since(Instant::now())
                    .filter(|remaining| !remaining.is_zero())
                    .map(|remaining| remaining.min(self.client.request_timeout))
                    .ok_or_else(|| {
                        IntegrationsError::new(408, "Integration deadline exceeded").into()
                    })
            })
            .transpose()
    }

    fn url(&self, path: &str) -> url::Url {
        let mut url = self.base.clone();
        url.set_query(None);
        url.set_fragment(None);
        // set_path keeps caller-provided percent-encoding verbatim (the proxy
        // surface encodes its own segments; re-encoding would corrupt them).
        let mut path_text = url.path().trim_end_matches('/').to_owned();
        path_text.push('/');
        path_text.push_str(path.trim_start_matches('/'));
        url.set_path(&path_text);
        url
    }

    /// Facade request ladder (ts `requestWithRetry`): GET gets three
    /// attempts, other methods one; only pre-response transport failures
    /// retry. 204/205 and empty bodies read as no content; text bodies stay
    /// text.
    fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        query: &[(&str, String)],
        headers: &[(String, String)],
    ) -> Result<Value, IntegrationsApiError> {
        if path.split('/').any(|segment| matches!(segment, "." | "..")) {
            return Err(IntegrationsError::new(400, "Invalid integrations path").into());
        }
        let url = self.url(path);
        let attempts = if method == "GET" { 3 } else { 1 };
        let mut last_error: Option<String> = None;
        let mut response = None;
        for _ in 0..attempts {
            let mut builder = self
                .client
                .http
                .request(
                    reqwest::Method::from_bytes(method.as_bytes()).expect("valid method"),
                    url.clone(),
                )
                .bearer_auth(self.client.api_key.expose_secret());
            for (name, value) in headers {
                builder = builder.header(name.as_str(), value.as_str());
            }
            if !query.is_empty() {
                let query: Vec<(&str, &str)> = query
                    .iter()
                    .map(|(key, value)| (*key, value.as_str()))
                    .collect();
                builder = builder.query(&query);
            }
            if let Some(body) = body {
                builder = builder.json(body);
            }
            if let Some(remaining) = self.remaining()? {
                builder = builder.timeout(remaining);
            }
            match builder.send() {
                Ok(sent) => {
                    response = Some(sent);
                    break;
                }
                Err(error) => {
                    last_error = Some(error.to_string());
                }
            }
        }
        let _ = self.remaining()?;
        let Some(response) = response else {
            return Err(HyperCliError::Transport(
                last_error.unwrap_or_else(|| "integrations request failed".into()),
            )
            .into());
        };
        let status = response.status();
        if !status.is_success() {
            let detail = response.text().unwrap_or_default();
            let detail = serde_json::from_str::<Value>(&detail)
                .ok()
                .and_then(|payload| {
                    payload
                        .get("detail")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .unwrap_or(detail);
            return Err(IntegrationsError::new(status.as_u16(), detail).into());
        }
        if status.as_u16() == 204 || status.as_u16() == 205 {
            return Ok(Value::Null);
        }
        let text = response
            .text()
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        let _ = self.remaining()?;
        if text.is_empty() {
            return Ok(Value::Null);
        }
        match serde_json::from_str::<Value>(&text) {
            Ok(value) => Ok(value),
            Err(_) => Ok(Value::String(text)),
        }
    }

    /// GET /providers - catalog of configured integration providers.
    pub fn list_providers(&self) -> Result<Vec<Provider>, IntegrationsApiError> {
        let data = self.request("GET", "providers", None, &[], &[])?;
        let providers = data
            .get("providers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut parsed = Vec::new();
        for provider in providers {
            let Some(record) = provider.as_object() else {
                continue;
            };
            let name = record
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            parsed.push(provider_from_value(name, record));
        }
        Ok(parsed)
    }

    /// GET /connections - per-provider connection state for the caller.
    pub fn list_connections(
        &self,
        filters: &ConnectionListFilters<'_>,
    ) -> Result<Vec<ConnectionEntry>, IntegrationsApiError> {
        let mut query: Vec<(&str, String)> = Vec::new();
        if let Some(provider) = filters.provider {
            query.push(("provider", provider.to_owned()));
        }
        if let Some(needle) = filters.query {
            query.push(("query", needle.to_owned()));
        }
        if let Some(name) = filters.name {
            query.push(("name", name.to_owned()));
        }
        // Tag filters validate before the request leaves.
        let tags = match &filters.tags {
            Some(tags) => {
                let value = serde_json::to_value(tags).unwrap_or(Value::Null);
                let tags = connection_tags(Some(&value), 400)?;
                for (key, item) in &tags {
                    query.push(("tag", format!("{key}={item}")));
                }
                tags
            }
            None => BTreeMap::new(),
        };
        let data = self.request("GET", "connections", None, &query, &[])?;
        let mut entries = Vec::new();
        if let Some(connections) = data.get("connections").and_then(Value::as_object) {
            for (name, entry) in connections {
                let Some(record) = entry.as_object() else {
                    continue;
                };
                entries.push(connection_entry_from_value(name, record)?);
            }
        }
        let _ = tags;
        Ok(entries)
    }

    /// Metadata-only search; re-filters defensively when an older facade
    /// ignores query parameters.
    pub fn search_connections(
        &self,
        provider: &str,
        query: Option<&str>,
        tags: Option<&BTreeMap<String, String>>,
    ) -> Result<Vec<ConnectionInfo>, IntegrationsApiError> {
        let tags = match tags {
            Some(tags) => {
                let value = serde_json::to_value(tags).unwrap_or(Value::Null);
                connection_tags(Some(&value), 400)?
            }
            None => BTreeMap::new(),
        };
        let mut filters = ConnectionListFilters {
            provider: Some(provider),
            ..Default::default()
        };
        if let Some(query) = query {
            filters.query = Some(query);
        }
        if let Some(source) = tags_checked(&tags) {
            filters.tags = Some(source);
        }
        let entries = self.list_connections(&filters)?;
        let entry = entries
            .iter()
            .find(|candidate| candidate.provider.name == provider)
            .ok_or_else(|| IntegrationsError::new(503, "Integration backend unavailable"))?;
        if !entry.backend_available {
            return Err(IntegrationsError::new(503, "Integration backend unavailable").into());
        }
        let mut rows = entry
            .connections
            .clone()
            .or_else(|| entry.connection.clone().map(|connection| vec![connection]))
            .unwrap_or_default();
        if !tags.is_empty() && rows.iter().any(|row| row.tags.is_none()) {
            return Err(IntegrationsError::new(
                503,
                "Connection tag metadata unavailable; upgrade the facade for authoritative tag search",
            )
            .into());
        }
        if entry.filters_applied == Some(true) {
            return Ok(rows);
        }
        rows.retain(|row| {
            tags.iter().all(|(key, value)| {
                row.tags.as_ref().and_then(|row_tags| row_tags.get(key)) == Some(value)
            })
        });
        match query {
            None => Ok(rows),
            Some(query) => {
                let needle = query.trim().to_lowercase();
                if needle.is_empty() {
                    return Ok(rows);
                }
                rows.retain(|row| {
                    row.id.to_lowercase().contains(&needle)
                        || row
                            .label
                            .as_deref()
                            .unwrap_or_default()
                            .to_lowercase()
                            .contains(&needle)
                        || row
                            .tags
                            .as_ref()
                            .map(|row_tags| {
                                row_tags.iter().any(|(key, value)| {
                                    key.to_lowercase().contains(&needle)
                                        || value.to_lowercase().contains(&needle)
                                })
                            })
                            .unwrap_or(false)
                });
                Ok(rows)
            }
        }
    }

    /// Resolve one exact label without choosing arbitrarily among duplicates.
    pub fn resolve_connection(
        &self,
        provider: &str,
        name: &str,
    ) -> Result<ConnectionInfo, IntegrationsApiError> {
        let entries = self.list_connections(&ConnectionListFilters {
            provider: Some(provider),
            name: Some(name),
            ..Default::default()
        })?;
        let entry = entries
            .iter()
            .find(|candidate| candidate.provider.name == provider)
            .ok_or_else(|| IntegrationsError::new(503, "Integration backend unavailable"))?;
        if !entry.backend_available {
            return Err(IntegrationsError::new(503, "Integration backend unavailable").into());
        }
        let rows = entry
            .connections
            .clone()
            .or_else(|| entry.connection.clone().map(|connection| vec![connection]))
            .unwrap_or_default();
        if entry.filters_applied == Some(true) && rows.len() == 1 {
            return Ok(rows[0].clone());
        }
        let normalized_name = name.trim();
        let matches: Vec<&ConnectionInfo> = rows
            .iter()
            .filter(|row| row.label.as_deref() == Some(normalized_name))
            .collect();
        match matches.len() {
            0 => Err(IntegrationsError::new(404, "Connection name not found").into()),
            1 => Ok(matches[0].clone()),
            _ => {
                let ids = matches
                    .iter()
                    .map(|row| row.id.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                Err(IntegrationsError::new(
                    409,
                    format!("Multiple connections have that name; use connection_id: {ids}"),
                )
                .into())
            }
        }
    }

    /// POST /connections/{provider}/start - begin an OAuth connect session.
    pub fn start_connection(
        &self,
        provider: &str,
        connection_id: Option<&str>,
        new_connection: bool,
    ) -> Result<ConnectSession, IntegrationsApiError> {
        let mut query = Vec::new();
        if let Some(connection_id) = connection_id {
            query.push(("connection_id", connection_id.to_owned()));
        }
        if new_connection {
            query.push(("new_connection", "true".to_owned()));
        }
        let encoded = encode_component(provider);
        let data = self.request(
            "POST",
            &format!("connections/{encoded}/start"),
            None,
            &query,
            &[],
        )?;
        Ok(connect_session_from_value(&data))
    }

    /// POST /connections/{provider}/complete - verify the
    /// connection. Incomplete OAuth flows surface as 409 (pollable).
    pub fn complete_connection(
        &self,
        provider: &str,
        connection_id: Option<&str>,
    ) -> Result<ConnectCompletion, IntegrationsApiError> {
        let query = connection_id
            .map(|id| vec![("connection_id", id.to_owned())])
            .unwrap_or_default();
        let encoded = encode_component(provider);
        let data = self.request(
            "POST",
            &format!("connections/{encoded}/complete"),
            None,
            &query,
            &[],
        )?;
        let record = data.as_object().cloned().unwrap_or_default();
        Ok(ConnectCompletion {
            provider: record
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            connected: record
                .get("connected")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            connection: match record.get("connection") {
                Some(connection) if !connection.is_null() => {
                    Some(connection_info_from_value(connection)?)
                }
                _ => None,
            },
            stack: record
                .get("stack")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        })
    }

    /// PATCH /connections/{provider} - enable/disable without disconnecting.
    pub fn set_connection_enabled(
        &self,
        provider: &str,
        enabled: bool,
        connection_id: Option<&str>,
    ) -> Result<EnabledReceipt, IntegrationsApiError> {
        let body = json!({"enabled": enabled});
        let query = connection_id
            .map(|id| vec![("connection_id", id.to_owned())])
            .unwrap_or_default();
        let encoded = encode_component(provider);
        self.request(
            "PATCH",
            &format!("connections/{encoded}"),
            Some(&body),
            &query,
            &[],
        )
        .and_then(|data| {
            serde_json::from_value(data).map_err(|error| TransportDecode(error).into())
        })
    }

    /// PATCH /connections/{provider} - set the user's display name; `None`
    /// clears it.
    pub fn set_connection_label(
        &self,
        provider: &str,
        label: Option<&str>,
        connection_id: Option<&str>,
    ) -> Result<LabelReceipt, IntegrationsApiError> {
        let body = json!({"label": label});
        let query = connection_id
            .map(|id| vec![("connection_id", id.to_owned())])
            .unwrap_or_default();
        let encoded = encode_component(provider);
        self.request(
            "PATCH",
            &format!("connections/{encoded}"),
            Some(&body),
            &query,
            &[],
        )
        .and_then(|data| {
            serde_json::from_value(data).map_err(|error| TransportDecode(error).into())
        })
    }

    /// PATCH /connections/{provider} - update supplied metadata only.
    pub fn update_connection(
        &self,
        provider: &str,
        connection_id: &str,
        label: Option<Option<&str>>,
        tags: Option<&BTreeMap<String, String>>,
    ) -> Result<UpdateReceipt, IntegrationsApiError> {
        let mut body = Map::new();
        if let Some(label) = label {
            body.insert("label".into(), json!(label));
        }
        if let Some(tags) = tags {
            let value = serde_json::to_value(tags).unwrap_or(Value::Null);
            body.insert(
                "tags".into(),
                serde_json::Value::Object(
                    connection_tags(Some(&value), 400)?
                        .into_iter()
                        .map(|(key, item)| (key, json!(item)))
                        .collect(),
                ),
            );
        }
        if body.is_empty() {
            return Err(IntegrationsError::new(400, "Nothing to update").into());
        }
        let encoded = encode_component(provider);
        let expected = Value::Object(body);
        let data = self.request(
            "PATCH",
            &format!("connections/{encoded}"),
            Some(&expected),
            &[("connection_id", connection_id.to_owned())],
            &[],
        )?;
        let record = data
            .as_object()
            .ok_or_else(|| IntegrationsError::new(502, "Invalid connection metadata"))?;
        if record.get("provider").and_then(Value::as_str) != Some(provider)
            || (label.is_some() && record.get("label") != expected.get("label"))
            || (tags.is_some() && record.get("tags") != expected.get("tags"))
        {
            return Err(IntegrationsError::new(502, "Invalid connection metadata").into());
        }
        let mut receipt = UpdateReceipt {
            provider: provider.to_owned(),
            label: None,
            tags: None,
        };
        if let Some(label) = record.get("label") {
            if !label.is_null() && label.as_str().is_none() {
                return Err(IntegrationsError::new(502, "Invalid connection metadata").into());
            }
            receipt.label = label.as_str().map(str::to_owned);
        }
        if let Some(tags) = record.get("tags") {
            receipt.tags = Some(connection_tags(Some(tags), 502)?);
        }
        Ok(receipt)
    }

    /// DELETE /connections/{provider}.
    pub fn disconnect(
        &self,
        provider: &str,
        connection_id: Option<&str>,
    ) -> Result<DisconnectReceipt, IntegrationsApiError> {
        let query = connection_id
            .map(|id| vec![("connection_id", id.to_owned())])
            .unwrap_or_default();
        let encoded = encode_component(provider);
        self.request(
            "DELETE",
            &format!("connections/{encoded}"),
            None,
            &query,
            &[],
        )
        .and_then(|data| {
            serde_json::from_value(data).map_err(|error| TransportDecode(error).into())
        })
    }

    /// POST /token/{provider} - mint a fresh access token for the connection.
    pub fn mint_token(
        &self,
        provider: &str,
        connection_id: Option<&str>,
    ) -> Result<TokenResponse, IntegrationsApiError> {
        let query = connection_id
            .map(|id| vec![("connection_id", id.to_owned())])
            .unwrap_or_default();
        let encoded = encode_component(provider);
        let data = self.request("POST", &format!("token/{encoded}"), None, &query, &[])?;
        Ok(token_response_from_value(&data))
    }

    /// POST /credentials/{provider} - native Nango credentials; can include
    /// long-lived secrets. Requires the credentials mode.
    pub fn credentials(
        &self,
        provider: &str,
        connection_id: Option<&str>,
    ) -> Result<CredentialsResponse, IntegrationsApiError> {
        let data = self.req("credentials", provider, connection_id, None)?;
        let record = data.as_object().cloned().unwrap_or_default();
        Ok(CredentialsResponse {
            provider: record
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            connection_id: record
                .get("connection_id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            credentials: record
                .get("credentials")
                .and_then(Value::as_object)
                .cloned()
                .ok_or_else(|| IntegrationsError::new(502, "Invalid credentials response"))?,
            stack: record
                .get("stack")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        })
    }

    fn req(
        &self,
        prefix: &str,
        provider: &str,
        connection_id: Option<&str>,
        extra: Option<&Value>,
    ) -> Result<Value, IntegrationsApiError> {
        let query = connection_id
            .map(|id| vec![("connection_id", id.to_owned())])
            .unwrap_or_default();
        let encoded = encode_component(provider);
        self.request("POST", &format!("{prefix}/{encoded}"), extra, &query, &[])
    }

    /// POST /connections/{provider}/import - import native Nango
    /// credentials. Existing connection IDs must belong to the caller.
    pub fn import_connection(
        &self,
        provider: &str,
        credentials: &Map<String, Value>,
        connection_id: Option<&str>,
        connection_config: Option<&Map<String, Value>>,
        label: Option<Option<&str>>,
        tags: Option<&BTreeMap<String, String>>,
    ) -> Result<ConnectionInfo, IntegrationsApiError> {
        let mut body = Map::new();
        body.insert("credentials".into(), Value::Object(credentials.clone()));
        body.insert(
            "connection_config".into(),
            json!(connection_config.cloned().unwrap_or_default()),
        );
        if let Some(label) = label {
            body.insert("label".into(), json!(label));
        }
        if let Some(tags) = tags {
            let value = serde_json::to_value(tags).unwrap_or(Value::Null);
            body.insert(
                "tags".into(),
                serde_json::Value::Object(
                    connection_tags(Some(&value), 400)?
                        .into_iter()
                        .map(|(key, item)| (key, json!(item)))
                        .collect(),
                ),
            );
        }
        let encoded = encode_component(provider);
        let data = self.request(
            "POST",
            &format!("connections/{encoded}/import"),
            Some(&Value::Object(body)),
            &connection_id
                .map(|id| vec![("connection_id", id.to_owned())])
                .unwrap_or_default(),
            &[],
        )?;
        if data.get("provider").and_then(Value::as_str) != Some(provider)
            || data.get("connected").and_then(Value::as_bool) != Some(true)
        {
            return Err(IntegrationsError::new(502, "Invalid connection import receipt").into());
        }
        let connection = data
            .get("connection")
            .ok_or_else(|| IntegrationsError::new(502, "Invalid connection metadata"))?;
        connection_info_from_value(connection)
    }

    /// ANY /proxy/{provider}/{path} - authenticated passthrough to the
    /// provider's upstream API with the connection's credentials attached
    /// server-side.
    pub fn proxy(
        &self,
        provider: &str,
        path: &str,
        options: &ProxyOptions,
    ) -> Result<Value, IntegrationsApiError> {
        let method = options
            .method
            .as_deref()
            .unwrap_or("GET")
            .to_ascii_uppercase();
        if !matches!(
            method.as_str(),
            "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"
        ) {
            return Err(IntegrationsError::new(400, "Invalid proxy method").into());
        }
        let mut headers: Vec<(String, String)> = Vec::new();
        if let Some(connection_id) = &options.connection_id {
            headers.push(("X-HyperCLI-Connection-Id".to_owned(), connection_id.clone()));
        }
        if let Some(extra) = &options.headers {
            for (name, value) in extra {
                headers.push((format!("Nango-Proxy-{name}"), value.clone()));
            }
        }
        let (pathname, query_string) = match path.split_once('?') {
            Some((pathname, query)) => (pathname, Some(query)),
            None => (path, None),
        };
        let query: Vec<(String, String)> = query_string
            .into_iter()
            .flat_map(|text| {
                url::form_urlencoded::parse(text.as_bytes())
                    .map(|(key, value)| (key.into_owned(), value.into_owned()))
                    .collect::<Vec<_>>()
            })
            .chain(options.query.clone().unwrap_or_default())
            .collect();
        let encoded_provider = encode_component(provider);
        let encoded_path: Vec<String> = pathname
            .trim_matches('/')
            .split('/')
            .map(encode_component)
            .collect();
        let proxy_path = format!("proxy/{encoded_provider}/{}", encoded_path.join("/"));
        let query: Vec<(&str, String)> = query
            .iter()
            .map(|(key, value): &(String, String)| (key.as_str(), value.clone()))
            .collect();
        self.request(
            &method,
            &proxy_path,
            options.body.as_ref(),
            &query,
            &headers,
        )
    }
}

#[derive(Debug, thiserror::Error)]
#[error("integrations reply did not decode into the typed receipt")]
struct TransportDecode(#[source] serde_json::Error);

impl From<TransportDecode> for IntegrationsApiError {
    fn from(error: TransportDecode) -> Self {
        Self::Transport(HyperCliError::InvalidResponse(error.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClientConfig;
    use mockito::Server;
    use secrecy::SecretString;
    use serde_json::json;
    use url::Url;

    fn client(server: &Server) -> HyperCliClient {
        client_at(&server.url())
    }

    fn client_at(base: &str) -> HyperCliClient {
        HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{base}/agents")).unwrap(),
            api_key: SecretString::from("secret"),
            trace_file: None,
            timeout: None,
        })
        .unwrap()
    }

    #[test]
    fn authenticated_mcp_pages_and_calls_on_the_derived_base() {
        use mockito::Matcher;
        let mut server = Server::new();
        let path = "/prefix/integrations/mcp";
        let init=server.mock("POST",path)
            .match_header("authorization","Bearer secret")
            .match_body(Matcher::PartialJson(json!({"method":"initialize"})))
            .with_header("Mcp-Session-Id","session")
            .with_body(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}}}}"#).create();
        let ready = server
            .mock("POST", path)
            .match_header("mcp-session-id", "session")
            .match_body(Matcher::PartialJson(
                json!({"method":"notifications/initialized"}),
            ))
            .with_status(202)
            .create();
        let first = server
            .mock("POST", path)
            .match_header("mcp-protocol-version", "2025-03-26")
            .match_body(Matcher::Json(
                json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
            ))
            .with_body(r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[],"nextCursor":"page2"}}"#)
            .create();
        let second=server.mock("POST",path)
            .match_body(Matcher::PartialJson(json!({"method":"tools/list","params":{"cursor":"page2"}})))
            .with_header("content-type","text/event-stream")
            .with_body("data: {\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"tools\":[{\"name\":\"example\",\"inputSchema\":{\"type\":\"object\"}}]}}\n\n").create();
        let call=server.mock("POST",path).match_header("mcp-session-id","session")
            .match_body(Matcher::PartialJson(json!({"method":"tools/call","params":{"name":"example","arguments":{"n":1}}})))
            .with_body(r#"{"jsonrpc":"2.0","id":4,"result":{"isError":true,"content":[{"type":"text","text":"Bearer secret"}],"structuredContent":{"secret":"secret"}}}"#).create();
        let root = client_at(&format!("{}/prefix", server.url()));
        let mut mcp = root.integrations().mcp().unwrap();
        assert_eq!(mcp.list_tools().unwrap()[0]["name"], "example");
        let result = mcp
            .call_tool("example", Map::from_iter([("n".into(), json!(1))]))
            .unwrap();
        assert_eq!(result["isError"], true);
        assert!(!result.to_string().contains("secret"));
        for mock in [init, ready, first, second, call] {
            mock.assert();
        }
    }

    #[test]
    fn mcp_refuses_cursor_loops_and_uncorrelated_responses() {
        use mockito::Matcher;
        let mut server = Server::new();
        let path = "/integrations/mcp";
        let init=server.mock("POST",path)
            .match_body(Matcher::PartialJson(json!({"method":"initialize"})))
            .with_body(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}"#).create();
        let ready = server
            .mock("POST", path)
            .match_body(Matcher::PartialJson(
                json!({"method":"notifications/initialized"}),
            ))
            .with_status(202)
            .create();
        let mut pages = Vec::new();
        for id in [2, 3] {
            pages.push(
                server
                    .mock("POST", path)
                    .match_body(Matcher::PartialJson(json!({"id":id,"method":"tools/list"})))
                    .with_body(
                        json!({"jsonrpc":"2.0","id":id,"result":{"tools":[],"nextCursor":"same"}})
                            .to_string(),
                    )
                    .create(),
            );
        }
        let wrong = server
            .mock("POST", path)
            .match_body(Matcher::PartialJson(json!({"method":"tools/call"})))
            .with_body(r#"{"jsonrpc":"2.0","id":99,"result":{"content":[]}}"#)
            .create();
        let root = client(&server);
        let mut mcp = root.integrations().mcp().unwrap();
        assert!(mcp
            .list_tools()
            .unwrap_err()
            .to_string()
            .contains("repeated pagination cursor"));
        assert!(mcp.call_tool("example", Map::new()).is_err());
        for mock in pages.into_iter().chain([init, ready, wrong]) {
            mock.assert();
        }
    }

    #[test]
    fn dropped_responses_retry_reads_but_never_replay_writes() {
        use std::io::{BufRead, BufReader};
        use std::net::{TcpListener, TcpStream};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");
        let client = client_at(&base);
        let api = client.integrations_on(Url::parse(&base).unwrap());
        let peer = std::thread::spawn(move || {
            let mut methods = Vec::new();
            loop {
                let mut reader = BufReader::new(listener.accept().unwrap().0);
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 {
                    return methods;
                }
                methods.push(line.split_whitespace().next().unwrap().to_owned());
                // Consume the headers, then drop the connection without a response.
                for header in reader.lines() {
                    if header.unwrap().is_empty() {
                        break;
                    }
                }
            }
        });
        let post = api.mint_token("fixture", None);
        let delete = api.disconnect("fixture", None);
        let get = api.list_providers();
        drop(TcpStream::connect(addr).unwrap());
        assert_eq!(
            peer.join().unwrap(),
            ["POST", "DELETE", "GET", "GET", "GET"]
        );
        assert!(post.is_err() && delete.is_err() && get.is_err());
    }

    fn info_row(id: &str, label: Option<&str>, tags: Option<Value>) -> Value {
        let mut row = json!({
            "id": id,
            "errors": id.contains("broken").then_some("upstream revoked").map(|v: &str| vec![v.to_owned()]).unwrap_or_default(),
            "hyper_enabled": id.contains("enabled"),
            "label": label,
            "created_at": "2026-01-01T00:00:00Z",
        });
        if let Some(tags) = tags {
            row["tags"] = tags;
        }
        row
    }

    fn entry_with_connections(connections: Value) -> Value {
        json!({
            "connected": true,
            "backend_available": true,
            "filters_applied": false,
            "connection": null,
            "connections": connections,
            "provider": {"unsupported_key": true},
            "provider_id": "github",
            "display_name": "GitHub",
            "auth": "oauth",
            "modes": ["repo"],
            "backend": "nango",
            "icon_url": "",
        })
    }

    #[test]
    fn derives_the_integrations_base_from_agents_bases() {
        assert_eq!(
            derive_integrations_api_base("https://api.hypercli.com/agents")
                .unwrap()
                .as_str(),
            "https://api.hypercli.com/integrations"
        );
        assert_eq!(
            derive_integrations_api_base("https://api.agents.dev.hypercli.com/agents")
                .unwrap()
                .as_str(),
            "https://api.agents.dev.hypercli.com/integrations"
        );
        assert_eq!(
            derive_integrations_api_base("https://api.dev.hypercli.com/agents/")
                .unwrap()
                .as_str(),
            "https://api.dev.hypercli.com/integrations"
        );
        // An explicit integrations base stays untouched while a malformed
        // base (embedded spaces in the netloc) is refused.
        assert!(derive_integrations_api_base("https:// facade.example/ integrations").is_err());

        assert_eq!(
            derive_integrations_api_base("https://relay.example/integrations")
                .unwrap()
                .as_str(),
            "https://relay.example/integrations"
        );
    }

    #[test]
    fn tag_validation_enforces_the_facade_shape() {
        let valid = json!({"env": "prod", "team": "core"});
        assert!(connection_tags(Some(&valid), 400).is_ok());
        let sorted = connection_tags(Some(&valid), 400).unwrap();
        assert!(sorted.contains_key("env") && sorted.contains_key("team"));
        // Key shape, count, value length, and encoded size all closed-set.
        for invalid in [
            json!({"": "x"}),
            json!({"-key": "x"}),
            json!({"k)": "x"}),
            json!({"key": 42}),
            json!({"key": ["x"]}),
            json!({"email": null}),
            json!((0..40)
                .map(|i| (format!("key{i}"), "v"))
                .collect::<Vec<_>>()),
            json!({"key": "x".repeat(257)}),
        ] {
            assert!(
                connection_tags(Some(&invalid), 400).is_err(),
                "must be rejected: {invalid}"
            );
        }
        // Absent tags read as an empty filter map: a no-op filter, not a
        // wire shape (row decoding keeps absent tags None).
        let tags = connection_tags(None, 400).unwrap();
        assert!(tags.is_empty());
    }

    #[test]
    fn narrows_the_keyed_connections_map_into_typed_entries() {
        let mut server = Server::new();
        let listing = server
            .mock("GET", "/integrations/connections")
            .match_header("authorization", "Bearer secret")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({
                "connections": {
                    "github": entry_with_connections(json!([
                        info_row("github/0", Some("primary"), Some(json!({"env": "prod", "team": "core"}))),
                        info_row("github/enabled/1", Some("broken-enabled"), None),
                    ])),
                },
            }).to_string())
            .expect(1)
            .create();
        let root = client(&server);
        let listing_entries = root
            .integrations()
            .list_connections(&ConnectionListFilters::default())
            .unwrap();
        assert_eq!(listing_entries.len(), 1);
        let entry = &listing_entries[0];
        assert_eq!(entry.provider.name, "github");
        assert!(entry.backend_available);
        let connections = entry.connections.as_deref().unwrap_or_default();
        assert_eq!(connections.len(), 2);
        // Legacy rows without tags keep tags None: an older facade's absence
        // is not an empty map.
        assert!(connections[0].tags.is_some());
        assert!(connections[1].tags.is_none());
        assert_eq!(connections[1].hyper_enabled, Some(true));
        listing.assert();
    }

    #[test]
    fn search_refilters_tags_and_needles_when_the_facade_does_not() {
        let mut server = Server::new();
        let listing = server
            .mock("GET", "/integrations/connections")
            .match_query(mockito::Matcher::Any)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "connections": {
                        "github": entry_with_connections(json!([
                            info_row("github/0", Some("primary"), Some(json!({"env": "prod"}))),
                            info_row("github/1", Some("secondary"), Some(json!({"env": "dev"}))),
                        ])),
                    },
                })
                .to_string(),
            )
            .expect(3)
            .create();
        let root = client(&server);
        let tags: BTreeMap<String, String> = [("env".to_owned(), "prod".to_owned())]
            .into_iter()
            .collect();
        let rows = root
            .integrations()
            .search_connections("github", None, Some(&tags))
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].label.as_deref(), Some("primary"));
        // Exposed-credential needles match ids and labels.
        let rows = root
            .integrations()
            .search_connections("github", Some("SECONDARY"), None)
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].label.as_deref(), Some("secondary"));
        // A dangling provider implies the backend itself is unavailable.
        let error = root
            .integrations()
            .search_connections("missing", None, None)
            .err()
            .unwrap();
        assert!(format!("{error:?}").contains("Integration backend unavailable"));
        listing.assert();
    }

    #[test]
    fn starts_completes_mints_credentials_and_disconnects() {
        let mut server = Server::new();
        let start = server
            .mock("POST", "/integrations/connections/github/start")
            .match_header("authorization", "Bearer secret")
            .match_query(mockito::Matcher::UrlEncoded(
                "new_connection".into(),
                "true".into(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "provider": "github", "authorize_url": "https://github.com/oauth",
                    "expires_at": "2026-12-31T23:59:59Z", "stack": "prod",
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let complete = server
            .mock("POST", "/integrations/connections/github/complete")
            .match_query(mockito::Matcher::UrlEncoded(
                "connection_id".into(),
                "conn-0".into(),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "provider": "github", "connected": true,
                    "connection": info_row("github/enabled/0", Some("primary"), None),
                    "stack": "prod",
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let mint = server
            .mock("POST", "/integrations/token/github")
            .match_query(mockito::Matcher::Any)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "provider": "github", "access_token": "fresh-token",
                    "expires_at": "2026-12-31T23:59:59Z", "stack": "prod",
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let credentials = server
            .mock("POST", "/integrations/credentials/github")
            .match_query(mockito::Matcher::Any)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "provider": "github", "connection_id": "conn-0",
                    "credentials": {"access_token": "secret-1", "refresh_token": "secret-2"},
                    "stack": "prod",
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let disconnect = server
            .mock("DELETE", "/integrations/connections/github")
            .match_query(mockito::Matcher::Any)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"provider": "github", "deleted": true}).to_string())
            .expect(1)
            .create();
        let root = client(&server);
        let facade = root.integrations();
        let session = facade.start_connection("github", None, true).unwrap();
        assert_eq!(session.authorize_url, "https://github.com/oauth");
        assert_eq!(session.expires_at.as_deref(), Some("2026-12-31T23:59:59Z"));
        start.assert();
        let completed = facade
            .complete_connection("github", Some("conn-0"))
            .unwrap();
        assert!(completed.connected);
        assert!(completed.connection.is_some());
        let minted = facade.mint_token("github", None).unwrap();
        assert_eq!(minted.access_token, "fresh-token");
        let creds = facade.credentials("github", None).unwrap();
        assert_eq!(creds.connection_id, "conn-0");
        assert_eq!(creds.credentials["refresh_token"], "secret-2");
        let deleted = facade.disconnect("github", None).unwrap();
        assert!(deleted.deleted);
        complete.assert();
        mint.assert();
        credentials.assert();
        disconnect.assert();
    }

    #[test]
    fn imports_credentials_and_resolves_exact_labels() {
        let mut server = Server::new();
        let import = server
            .mock("POST", "/integrations/connections/github/import")
            .match_query(mockito::Matcher::UrlEncoded(
                "connection_id".into(),
                "conn-9".into(),
            ))
            .match_body(mockito::Matcher::PartialJson(json!({
                "credentials": {"access_token": "a"},
                "connection_config": {},
                "label": "imported",
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"provider":"github","connected":true,"connection": info_row("github/9", Some("imported"), None)}).to_string(),
            )
            .expect(1)
            .create();
        let listing = server
            .mock("GET", "/integrations/connections")
            .match_query(mockito::Matcher::Any)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "connections": {
                        "github": entry_with_connections(json!([
                            info_row("github/0", Some("shared"), None),
                            info_row("github/1", Some("shared"), None),
                        ])),
                    },
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let root = client(&server);
        let facade = root.integrations();
        let mut credentials = Map::new();
        credentials.insert("access_token".into(), json!("a"));
        let imported = facade
            .import_connection(
                "github",
                &credentials,
                Some("conn-9"),
                None,
                Some(Some("imported")),
                None,
            )
            .unwrap();
        assert_eq!(imported.label.as_deref(), Some("imported"));
        let error = facade.resolve_connection("github", "shared").err().unwrap();
        assert!(
            format!("{error:?}").contains("Multiple connections have that name"),
            "{error:?}"
        );
        import.assert();
        listing.assert();
    }

    #[test]
    fn updates_metadata_and_patches_enable_labels() {
        let mut server = Server::new();
        let enable = server
            .mock("PATCH", "/integrations/connections/github")
            .match_query(mockito::Matcher::UrlEncoded(
                "connection_id".into(),
                "conn-0".into(),
            ))
            .match_body(mockito::Matcher::Json(json!({"enabled": true})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"provider": "github", "enabled": true}).to_string())
            .expect(1)
            .create();
        let label = server
            .mock("PATCH", "/integrations/connections/github")
            .match_body(mockito::Matcher::Json(json!({"label": "pencil"})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"provider": "github", "label": "pencil"}).to_string())
            .expect(1)
            .create();
        let update = server
            .mock("PATCH", "/integrations/connections/github")
            .match_query(mockito::Matcher::UrlEncoded(
                "connection_id".into(),
                "conn-2".into(),
            ))
            .match_body(mockito::Matcher::PartialJson(json!({
                "label": null,
                "tags": {"env": "prod"},
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"provider": "github", "label": null, "tags": {"env": "prod"}}).to_string(),
            )
            .expect(1)
            .create();
        let root = client(&server);
        let facade = root.integrations();
        assert!(
            facade
                .set_connection_enabled("github", true, Some("conn-0"))
                .unwrap()
                .enabled
        );
        let receipt = facade
            .set_connection_label("github", Some("pencil"), None)
            .unwrap();
        assert_eq!(receipt.label.as_deref(), Some("pencil"));
        let tags: BTreeMap<String, String> = [("env".to_owned(), "prod".to_owned())]
            .into_iter()
            .collect();
        let updated = facade
            .update_connection("github", "conn-2", Some(None), Some(&tags))
            .unwrap();
        assert_eq!(updated.label, None);
        assert_eq!(
            updated
                .tags
                .as_ref()
                .and_then(|tags| tags.get("env"))
                .map(String::as_str),
            Some("prod")
        );
        // An empty patch never writes.
        let root_2 = client(&server);
        let error = root_2
            .integrations()
            .update_connection("github", "conn-2", None, None)
            .err()
            .unwrap();
        assert!(format!(": {error}").contains("Nothing to update"));
        enable.assert();
        label.assert();
        update.assert();
    }

    #[test]
    fn expired_budget_prevents_every_rest_attempt() {
        let mut server = Server::new();
        let get = server.mock("GET", mockito::Matcher::Any).expect(0).create();
        let post = server
            .mock("POST", mockito::Matcher::Any)
            .expect(0)
            .create();
        let root = client(&server);
        let api = root.integrations().with_deadline(Instant::now());
        assert!(api.list_connections(&Default::default()).is_err());
        assert!(api.start_connection("mail", None, false).is_err());
        assert!(api.complete_connection("mail", None).is_err());
        get.assert();
        post.assert();
    }

    #[test]
    fn legacy_search_lowercases_unicode_in_labels_ids_and_tags() {
        let mut server = Server::new();
        let listing=server.mock("GET","/integrations/connections")
            .match_query(mockito::Matcher::Any)
            .with_body(json!({"connections":{"mail":{"backend_available":true,"connections":[
                {"id":"ÉCOLE"},{"id":"a","label":"École"},{"id":"b","tags":{"site":"ÉCOLE"}},{"id":"c"}
            ]}}}).to_string()).create();
        let root = client(&server);
        let rows = root
            .integrations()
            .search_connections("mail", Some("école"), None)
            .unwrap();
        assert_eq!(rows.len(), 3);
        listing.assert();
    }

    #[test]
    fn mismatched_update_and_import_receipts_are_rejected() {
        let mut server = Server::new();
        let root = client(&server);
        let api = root.integrations();
        let tags = BTreeMap::from([("env".to_owned(), "prod".to_owned())]);
        for reply in [
            json!({"provider":"mail","label":"retained","tags":tags}),
            json!({"provider":"mail","label":null,"tags":{"env":"dev"}}),
        ] {
            let patch = server
                .mock("PATCH", "/integrations/connections/mail?connection_id=c")
                .with_body(reply.to_string())
                .expect(1)
                .create();
            assert!(api
                .update_connection("mail", "c", Some(None), Some(&tags))
                .is_err());
            patch.assert();
        }
        for reply in [
            json!({"provider":"other","connected":true,"connection":{"id":"c"}}),
            json!({"provider":"mail","connected":false,"connection":{"id":"c"}}),
            json!({"connection":{"id":"c"}}),
        ] {
            let post = server
                .mock("POST", "/integrations/connections/mail/import")
                .with_body(reply.to_string())
                .expect(1)
                .create();
            assert!(api
                .import_connection("mail", &Map::new(), None, None, None, None)
                .is_err());
            post.assert();
        }
    }

    #[test]
    fn proxies_methods_paths_headers_and_queries() {
        let mut server = Server::new();
        let proxied = server
            .mock(
                "POST",
                "/integrations/proxy/github/repos/hypercli/hypercli/issues",
            )
            .match_query(mockito::Matcher::AllOf(vec![
                mockito::Matcher::UrlEncoded("state".into(), "open".into()),
                mockito::Matcher::UrlEncoded("per_page".into(), "10".into()),
            ]))
            .match_header("x-hypercli-connection-id", "conn-0")
            .match_header("nango-proxy-x-github-api-version", "2022-11-28")
            .match_header("authorization", "Bearer secret")
            .match_body(mockito::Matcher::Json(json!({"title": "bug"})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"number": 42}).to_string())
            .expect(1)
            .create();
        // Plain-text proxy passthrough stays text, never coerced to JSON.
        let textual = server
            .mock("GET", "/integrations/proxy/github/user")
            .match_query(mockito::Matcher::Any)
            .with_status(200)
            .with_header("content-type", "text/plain")
            // NOTE: with_body on a raw text string works with \n escapes replaced
            // properly (the crate renders this body verbatim).
            .with_body("Octocat")
            .expect(1)
            .create();
        let root = client(&server);
        let facade = root.integrations();
        let response = facade
            .proxy(
                "github",
                "repos/hypercli/hypercli/issues?per_page=10",
                &ProxyOptions {
                    method: Some("POST".to_owned()),
                    body: Some(json!({"title": "bug"})),
                    query: Some(vec![("state".to_owned(), "open".to_owned())]),
                    connection_id: Some("conn-0".to_owned()),
                    headers: Some(vec![(
                        "X-GitHub-Api-Version".to_owned(),
                        "2022-11-28".to_owned(),
                    )]),
                },
            )
            .unwrap();
        assert_eq!(response["number"], 42);
        let text = facade
            .proxy(
                "github",
                "/user/",
                &ProxyOptions {
                    method: Some("GET".to_owned()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(text, json!("Octocat"));
        proxied.assert();
        textual.assert();
    }

    #[test]
    fn surfaces_facade_status_details_verbatim() {
        let mut server = Server::new();
        let erroring = server
            .mock("GET", "/integrations/connections")
            .match_query(mockito::Matcher::Any)
            .with_status(400)
            .with_header("content-type", "application/json")
            .with_body(json!({"detail": "invalid tags"}).to_string())
            .expect(1)
            .create();
        let root = client(&server);
        let error = root
            .integrations()
            .list_connections(&ConnectionListFilters::default())
            .err()
            .unwrap();
        let detail = format!("{error}");
        assert!(detail.contains("400"), "{detail}");
        assert!(detail.contains("invalid tags"), "{detail}");
        erroring.assert();
    }
}
