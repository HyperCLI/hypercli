//! Private, one-shot webhook receiver lookup, independent of the account client.
use reqwest::{redirect, retry, StatusCode};
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fmt, time::Duration};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum WebhookResultError {
    #[error("invalid webhook lookup parameters")]
    InvalidInput,
    #[error("receiver request failed")]
    Transport,
    #[error("malformed webhook result")]
    InvalidResponse,
    #[error("HTTP {status}: {detail}")]
    Http {
        status: StatusCode,
        detail: &'static str,
        retry_after_seconds: Option<u32>,
    },
}

#[derive(Serialize, Deserialize)]
pub struct WebhookResultFailure {
    pub code: String,
    pub message: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookSettlement {
    pub request_id: String,
    pub settled_at: String,
    pub usage: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<WebhookResultFailure>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum WebhookResult {
    Queued {
        #[serde(rename = "requestId")]
        request_id: String,
    },
    Completed(WebhookSettlement),
    Failed(WebhookSettlement),
    Cancelled(WebhookSettlement),
}

pub struct WebhookResultLookup {
    pub result: WebhookResult,
    pub retry_after_seconds: Option<u32>,
}

impl fmt::Debug for WebhookResultLookup {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebhookResultLookup")
            .field("retry_after_seconds", &self.retry_after_seconds)
            .finish_non_exhaustive()
    }
}

fn parse(body: Value, id: &str, secret: &str) -> Result<WebhookResult, WebhookResultError> {
    use WebhookResultError::InvalidResponse;
    let received = body["requestId"].as_str().ok_or(InvalidResponse)?;
    if received.contains(secret)
        || (received != id
            && !matches!((Uuid::parse_str(received), Uuid::parse_str(id)), (Ok(a), Ok(b)) if a == b))
    {
        return Err(InvalidResponse);
    }
    let queued = body["state"] == "queued";
    for key in ["settledAt", "usage", "message", "stopReason", "error"] {
        if let Some(value) = body.get(key) {
            if queued || (key != "usage" && value.is_null()) {
                return Err(InvalidResponse);
            }
        }
    }
    if (!queued && body.get("usage").is_none()) || body.get("error").is_some_and(|e| !e.is_object())
    {
        return Err(InvalidResponse);
    }
    let result = serde_json::from_value(body).map_err(|_| InvalidResponse)?;
    if let WebhookResult::Completed(s) | WebhookResult::Cancelled(s) | WebhookResult::Failed(s) =
        &result
    {
        if s.settled_at.trim().is_empty()
            || s.usage.is_some_and(|n| n >= 1 << 53)
            || s.settled_at.contains(secret)
            || s.message.as_ref().is_some_and(|v| v.contains(secret))
            || s.stop_reason.as_ref().is_some_and(|v| v.contains(secret))
            || s.error
                .as_ref()
                .is_some_and(|e| e.code.contains(secret) || e.message.contains(secret))
        {
            return Err(InvalidResponse);
        }
    }
    Ok(result)
}

/// Read one trigger receipt. The returned delay is advisory; no polling or redirects.
pub async fn get_webhook_result(
    webhook_id: &str,
    request_id: &str,
    secret: &SecretString,
    agents_api_base: Option<&str>,
) -> Result<WebhookResultLookup, WebhookResultError> {
    use WebhookResultError::{Http, InvalidInput, InvalidResponse, Transport};
    let secret = secret.expose_secret();
    if secret.is_empty()
        || !secret.bytes().all(|b| b.is_ascii_graphic())
        || [webhook_id, request_id].iter().any(|id| {
            id.trim().is_empty()
                || matches!(*id, "." | "..")
                || id.contains(secret)
                || id.chars().any(char::is_control)
        })
    {
        return Err(InvalidInput);
    }
    let mut url = crate::derive_webhooks_api_base(agents_api_base).map_err(|_| InvalidInput)?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(InvalidInput);
    }
    url.path_segments_mut()
        .map_err(|_| InvalidInput)?
        .pop_if_empty()
        .extend(["webhooks", webhook_id, "results", request_id]);
    let response = reqwest::Client::builder()
        .redirect(redirect::Policy::none())
        .retry(retry::never())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| Transport)?
        .get(url)
        .bearer_auth(secret)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|_| Transport)?;
    let status = response.status();
    let mut headers = response.headers().get_all("retry-after").iter();
    let delay = headers
        .next()
        .and_then(|h| h.to_str().ok())
        .filter(|s| {
            headers.next().is_none()
                && s.len() <= 10
                && !s.contains(secret)
                && s.bytes().all(|b| b.is_ascii_digit())
        })
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|n| *n <= i32::MAX as u32);
    if status != StatusCode::OK {
        let detail = match status {
            StatusCode::UNAUTHORIZED => "Webhook secret verification failed",
            StatusCode::NOT_FOUND => {
                match response.json::<Value>().await.unwrap_or_default()["detail"].as_str() {
                    Some("Webhook endpoint not found") => "Webhook endpoint not found",
                    Some("Webhook request not found") => "Webhook request not found",
                    _ => "not found",
                }
            }
            _ => "Receiver rejected lookup",
        };
        return Err(Http {
            status,
            detail,
            retry_after_seconds: if matches!(status.as_u16(), 429 | 503) {
                delay
            } else {
                None
            },
        });
    }
    let body = response.json().await.map_err(|_| InvalidResponse)?;
    let result = parse(body, request_id, secret)?;
    Ok(WebhookResultLookup {
        retry_after_seconds: if matches!(result, WebhookResult::Queued { .. }) {
            delay
        } else {
            None
        },
        result,
    })
}
