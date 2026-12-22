//! Owner-scoped runner registry. A lost mutation reply leaves the outcome unknown.
use reqwest::{Method, StatusCode};
use secrecy::ExposeSecret;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::{HyperCliClient, HyperCliError};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RunnerPlatform {
    pub os: String,
    pub arch: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RunnerRegisterRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runner_id: Option<String>,
    pub name: String,
    pub tags: Vec<String>,
    pub version: String,
    pub platform: RunnerPlatform,
    #[serde(default)]
    pub private: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Runner {
    pub runner_id: String,
    pub owner_user_id: String,
    pub kind: String,
    pub name: String,
    pub tags: Vec<String>,
    pub version: String,
    pub platform: RunnerPlatform,
    #[serde(deserialize_with = "timestamp")]
    pub created_at: Option<String>,
    #[serde(deserialize_with = "timestamp")]
    pub last_seen_at: Option<String>,
    #[serde(deserialize_with = "timestamp")]
    pub disconnected_at: Option<String>,
    pub meta: RunnerMeta,
    pub connected: Option<bool>,
    pub ready: Option<bool>,
    pub connection_scope: Option<String>,
    pub private: Option<bool>,
    pub enrolled: Option<bool>,
    pub pairing_eligible: Option<bool>,
}

// Required keys with nullable ISO datetime values, as emitted by datetime.isoformat().
fn timestamp<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    static ISO: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T",
            r"([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,6})?",
            r"(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])?$"
        ))
        .unwrap()
    });
    let value = Option::<String>::deserialize(d)?;
    if value.as_ref().is_some_and(|s| !ISO.is_match(s)) {
        return Err(serde::de::Error::custom("invalid runner timestamp"));
    }
    Ok(value)
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RunnerMeta {
    pub ui: Option<RunnerUiMeta>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RunnerUiMeta {
    pub display_name: Option<String>,
    pub description: Option<String>,
    pub avatar: Option<RunnerAvatar>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RunnerAvatar {
    pub image: Option<String>,
    pub icon_index: Option<i64>,
}

// Missing => None; explicit null => Some(None). Avatar replaces the whole value.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(d).map(Some)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunnerUpdateRequest {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub ui: Option<Option<RunnerUiPatch>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunnerUiPatch {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub display_name: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub avatar: Option<Option<RunnerAvatarPatch>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunnerAvatarPatch {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub image: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub icon_index: Option<Option<i64>>,
}

#[derive(Debug, Deserialize)]
pub struct RunnerDeleteReceipt {
    pub ok: bool,
    pub runner_id: String,
    pub deleted_agents: Vec<String>,
    pub assignments_removed: u64,
}

#[derive(Debug, Deserialize)]
pub struct RunnerRemainingAgent {
    pub agent_id: String,
    pub reason: String,
}

#[derive(Debug, Deserialize)]
pub struct RunnerDeletePartial {
    pub message: String,
    pub deleted_agents: Vec<String>,
    pub remaining_agents: Vec<RunnerRemainingAgent>,
}

#[derive(Debug, thiserror::Error)]
pub enum RunnerDeleteError {
    #[error("Runner has a live control socket; disconnect it first (HTTP 409)")]
    LiveSocket,
    #[error("Runner deletion incomplete; the runner row was kept (HTTP 409)")]
    Incomplete(RunnerDeletePartial),
    #[error(transparent)]
    Request(#[from] HyperCliError),
}

impl RunnerDeleteError {
    pub fn status(&self) -> Option<StatusCode> {
        match self {
            Self::Request(e) => e.status(),
            _ => Some(StatusCode::CONFLICT),
        }
    }
}

fn invalid() -> HyperCliError {
    HyperCliError::InvalidResponse("invalid runner registry response".into())
}

fn valid_id(id: &str) -> bool {
    crate::canonical_uuid(id).as_deref() == Some(id)
}

fn runner(data: Value, id: Option<&str>, inventory: bool) -> Result<Runner, HyperCliError> {
    let private = data.get("private").is_some();
    let ui = data["meta"].get("ui");
    if !data["meta"].is_object()
        || !data["platform"].is_object()
        || ui.is_some_and(|v| {
            !v.is_object()
                || v.get("avatar")
                    .is_some_and(|a| !a.is_null() && !a.is_object())
        })
        || ["connected", "ready", "connection_scope"]
            .iter()
            .any(|k| data.get(k).is_some() != inventory)
        || (private && (!inventory || data["private"] != true))
        || data.get("enrolled").is_some() != private
        || data.get("pairing_eligible").is_some() != (private && id.is_some())
    {
        return Err(invalid());
    }
    let row: Runner = serde_json::from_value(data).map_err(|_| invalid())?;
    if !valid_id(&row.runner_id)
        || !valid_id(&row.owner_user_id)
        || id.is_some_and(|expected| row.runner_id != expected)
        || row.kind.is_empty()
        || row.name.is_empty()
        || row.version.is_empty()
        || row.platform.os.is_empty()
        || row.platform.arch.is_empty()
        || row.tags.iter().any(String::is_empty)
        || (inventory
            && (row.connected.is_none()
                || row.ready.is_none()
                || row.connection_scope.as_deref() != Some("current_backend_instance")))
        || row.enrolled.is_some() != private
        || row.pairing_eligible.is_some() != (private && id.is_some())
    {
        return Err(invalid());
    }
    Ok(row)
}

#[derive(Clone, Copy)]
pub struct RunnersClient<'a> {
    client: &'a HyperCliClient,
}

impl HyperCliClient {
    pub fn runners(&self) -> RunnersClient<'_> {
        RunnersClient { client: self }
    }
}

impl RunnersClient<'_> {
    async fn request(
        &self,
        method: Method,
        id: Option<&str>,
        body: Option<&impl Serialize>,
    ) -> Result<reqwest::Response, HyperCliError> {
        let endpoint = match id {
            None => self.client.endpoint("runners"),
            Some(id) if valid_id(id) => self.client.endpoint(&format!("runners/{id}")),
            _ => {
                return Err(HyperCliError::InvalidResponse(
                    "expected canonical runner UUID".into(),
                ))
            }
        };
        let mut request = self
            .client
            .async_http
            .request(method, endpoint)
            .bearer_auth(self.client.api_key.expose_secret());
        if let Some(body) = body {
            request = request.json(body);
        }
        request
            .send()
            .await
            .map_err(|error| HyperCliError::Transport(error.without_url().to_string()))
    }

    async fn success(response: reqwest::Response) -> Result<Value, HyperCliError> {
        if response.status() != StatusCode::OK {
            return Err(HyperCliError::Status(response.status()));
        }
        response.json().await.map_err(|_| invalid())
    }

    pub async fn list(&self) -> Result<Vec<Runner>, HyperCliError> {
        let response = self.request(Method::GET, None, None::<&()>).await?;
        let Value::Array(rows) = Self::success(response).await? else {
            return Err(invalid());
        };
        rows.into_iter()
            .map(|row| runner(row, None, true))
            .collect()
    }

    pub async fn get(&self, id: &str) -> Result<Runner, HyperCliError> {
        let response = self.request(Method::GET, Some(id), None::<&()>).await?;
        runner(Self::success(response).await?, Some(id), true)
    }

    /// Omit runner_id to allocate an identity. A lost reply may leave a row;
    /// this call never automatically retries an uncertain allocation.
    pub async fn register(&self, body: &RunnerRegisterRequest) -> Result<Runner, HyperCliError> {
        let response = self.request(Method::POST, None, Some(body)).await?;
        runner(
            Self::success(response).await?,
            body.runner_id.as_deref(),
            false,
        )
    }

    pub async fn update(
        &self,
        id: &str,
        body: &RunnerUpdateRequest,
    ) -> Result<Runner, HyperCliError> {
        let response = self.request(Method::PATCH, Some(id), Some(body)).await?;
        runner(Self::success(response).await?, Some(id), false)
    }

    /// Also deletes pinned agents. A 409 may report durable partial progress.
    pub async fn delete(&self, id: &str) -> Result<RunnerDeleteReceipt, RunnerDeleteError> {
        let response = self.request(Method::DELETE, Some(id), None::<&()>).await?;
        if response.status() == StatusCode::CONFLICT {
            let conflict = || HyperCliError::Status(StatusCode::CONFLICT);
            let mut data: Value = response.json().await.map_err(|_| conflict())?;
            if data["detail"] == "Runner has a live control socket; disconnect it first" {
                return Err(RunnerDeleteError::LiveSocket);
            }
            if !data["detail"].is_object()
                || !data["detail"]["remaining_agents"]
                    .as_array()
                    .is_some_and(|agents| !agents.is_empty() && agents.iter().all(Value::is_object))
            {
                return Err(conflict().into());
            }
            let mut detail: RunnerDeletePartial =
                serde_json::from_value(data["detail"].take()).map_err(|_| conflict())?;
            if detail.message.is_empty()
                || !detail.deleted_agents.iter().all(|id| valid_id(id))
                || !detail
                    .remaining_agents
                    .iter()
                    .all(|a| valid_id(&a.agent_id))
            {
                return Err(conflict().into());
            }
            let key = self.client.api_key.expose_secret();
            if !key.is_empty() {
                detail.message = detail.message.replace(key, "[REDACTED]");
                for agent in &mut detail.remaining_agents {
                    agent.reason = agent.reason.replace(key, "[REDACTED]");
                }
            }
            return Err(RunnerDeleteError::Incomplete(detail));
        }
        let data = Self::success(response).await?;
        if !data.is_object() {
            return Err(invalid().into());
        }
        let receipt: RunnerDeleteReceipt = serde_json::from_value(data).map_err(|_| invalid())?;
        if !receipt.ok
            || receipt.runner_id != id
            || !receipt.deleted_agents.iter().all(|id| valid_id(id))
        {
            return Err(invalid().into());
        }
        Ok(receipt)
    }
}
