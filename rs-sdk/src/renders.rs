//! Renders / flow product API.
//!
//! Named flows and catalog templates use a fresh Agents entitlement decision. Submissions are
//! attempted once, even when the response is lost or the route rejects them.

use std::collections::BTreeMap;
use std::io::Cursor;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::StatusCode;
use reqwest::blocking::Body;
use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{HyperCliClient, HyperCliError};

/// Callable templates grouped by deployment-specific family name.
pub type RenderCatalog = BTreeMap<String, RenderCatalogFamily>;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderCatalogFamily {
    pub templates: BTreeMap<String, RenderCatalogTemplate>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderCatalogTemplate {
    pub inputs: BTreeMap<String, RenderCatalogInput>,
    pub outputs: Vec<RenderCatalogOutput>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderCatalogInput {
    #[serde(rename = "type")]
    pub input_type: String,
    pub writable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderCatalogOutput {
    pub name: String,
    #[serde(rename = "type")]
    pub output_type: String,
}

/// Render projection returned by the flow/render endpoints.
#[derive(Clone, Serialize)]
pub struct Render {
    pub render_id: String,
    pub state: String,
    pub template: Option<String>,
    pub render_type: Option<String>,
    pub tags: Vec<String>,
    pub result_url: Option<String>,
    pub result_file_id: Option<String>,
    pub error: Option<String>,
    pub created_at: Option<f64>,
    pub started_at: Option<f64>,
    pub completed_at: Option<f64>,
}

impl std::fmt::Debug for Render {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Render")
            .field("state", &self.diagnostic_state())
            .finish_non_exhaustive()
    }
}

fn diagnostic_state(state: &str) -> &str {
    if !state.is_empty()
        && state.len() <= 64
        && state
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        state
    } else {
        "unknown"
    }
}

impl Render {
    fn diagnostic_state(&self) -> &str {
        diagnostic_state(&self.state)
    }

    /// Tolerant wire parse: accepts `id` or `render_id`, `type` or
    /// `render_type`, and `meta.template` as the template fallback.
    pub fn from_value(data: &Value) -> Result<Self, HyperCliError> {
        let render: RenderWire =
            crate::client::decode_response(data.clone()).map_err(HyperCliError::InvalidResponse)?;
        Ok(render.into_render())
    }
}

/// Full reads can carry UTC datetimes or numeric epoch seconds.
fn de_opt_f64<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(
        crate::jobs::parse_flexible_timestamp(&Value::deserialize(deserializer)?)
            .filter(|value| value.is_finite()),
    )
}

#[derive(Deserialize)]
struct RenderWire {
    #[serde(default)]
    render_id: Option<String>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default, rename = "type")]
    render_type_alias: Option<String>,
    #[serde(default)]
    render_type: Option<String>,
    #[serde(default)]
    template: Option<String>,
    #[serde(default)]
    meta: Value,
    #[serde(default)]
    state: String,
    #[serde(default)]
    tags: Option<Vec<String>>,
    #[serde(default)]
    result_url: Option<String>,
    result_file_id: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default, deserialize_with = "de_opt_f64")]
    created_at: Option<f64>,
    #[serde(default, deserialize_with = "de_opt_f64")]
    started_at: Option<f64>,
    #[serde(default, deserialize_with = "de_opt_f64")]
    completed_at: Option<f64>,
}

impl RenderWire {
    fn into_render(self) -> Render {
        Render {
            render_id: self.render_id.or(self.id).unwrap_or_default(),
            state: self.state,
            template: self.template.or_else(|| {
                self.meta
                    .get("template")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            }),
            render_type: self.render_type_alias.or(self.render_type),
            tags: self.tags.unwrap_or_default(),
            result_url: self.result_url,
            result_file_id: self.result_file_id,
            error: self.error,
            created_at: self.created_at,
            started_at: self.started_at,
            completed_at: self.completed_at,
        }
    }
}

/// Lightweight render status from the polling endpoint.
#[derive(Clone)]
pub struct RenderStatus {
    pub render_id: String,
    pub state: String,
    pub progress: Option<f64>,
    pub result_file_id: Option<String>,
    pub result_url: Option<String>,
    pub error: Option<String>,
}

impl std::fmt::Debug for RenderStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RenderStatus")
            .field("state", &diagnostic_state(&self.state))
            .finish_non_exhaustive()
    }
}

impl RenderStatus {
    fn from_value(data: &Value) -> Result<Self, HyperCliError> {
        #[derive(Deserialize)]
        struct StatusWire {
            #[serde(default)]
            render_id: Option<String>,
            #[serde(default)]
            id: Option<String>,
            #[serde(default)]
            state: String,
            #[serde(default)]
            progress: Option<f64>,
            result_file_id: Option<String>,
            result_url: Option<String>,
            error: Option<String>,
        }
        let wire: StatusWire =
            crate::client::decode_response(data.clone()).map_err(HyperCliError::InvalidResponse)?;
        Ok(Self {
            render_id: wire.render_id.or(wire.id).unwrap_or_default(),
            state: wire.state,
            progress: wire.progress,
            result_file_id: wire.result_file_id,
            result_url: wire.result_url,
            error: wire.error,
        })
    }
}

/// Filters for [`RendersClient::list`].
#[derive(Clone, Debug, Default)]
pub struct RenderListFilters {
    pub state: Option<String>,
    pub template: Option<String>,
    pub render_type: Option<String>,
    pub tags: Vec<String>,
}

/// Create a render with workflow-specific params
/// (`POST {product}/api/renders`).
#[derive(Clone, Debug, Serialize)]
pub struct CreateRenderRequest {
    #[serde(rename = "type")]
    pub render_type: String,
    pub params: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notify_url: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

impl CreateRenderRequest {
    pub fn new(params: Value) -> Self {
        Self {
            render_type: "comfyui".to_owned(),
            params,
            notify_url: None,
            tags: Vec::new(),
        }
    }
}

macro_rules! flow_request {
    ($name:ident { $required:ident : $required_ty:ty, $( $field:ident : $ty:ty ),* $(,)? }) => {
        #[derive(Clone, Debug, Default, Serialize)]
        pub struct $name {
            pub $required: $required_ty,
            $(
                #[serde(skip_serializing_if = "Option::is_none")]
                pub $field: Option<$ty>,
            )*
        }

        impl $name {
            pub fn new($required: $required_ty) -> Self {
                Self {
                    $required,
                    ..Default::default()
                }
            }
        }
    };
}

flow_request!(TextToImageRequest {
    prompt: String,
    negative: String,
    width: u32,
    height: u32,
    notify_url: String,
});

flow_request!(TextToVideoRequest {
    prompt: String,
    negative: String,
    width: u32,
    height: u32,
    notify_url: String,
});

flow_request!(ImageToVideoRequest {
    prompt: String,
    image_url: String,
    file_ids: Vec<String>,
    negative: String,
    width: u32,
    height: u32,
    notify_url: String,
});

flow_request!(ImageToImageRequest {
    prompt: String,
    image_urls: Vec<String>,
    file_ids: Vec<String>,
    negative: String,
    width: u32,
    height: u32,
    notify_url: String,
});

flow_request!(SpeakingVideoRequest {
    prompt: String,
    image_url: String,
    audio_url: String,
    file_ids: Vec<String>,
    negative: String,
    length: u32,
    width: u32,
    height: u32,
    notify_url: String,
});

flow_request!(AudioToTextRequest {
    audio_url: String,
    file_ids: Vec<String>,
    notify_url: String,
});

/// `text_to_speech` request (Qwen3-TTS). `mode` and `language` always
/// serialize, matching the Python SDK's non-optional defaults.
#[derive(Clone, Debug, Serialize)]
pub struct TextToSpeechRequest {
    pub text: String,
    pub mode: String,
    pub language: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_size: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voice_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_audio_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub use_xvector_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notify_url: Option<String>,
}

impl TextToSpeechRequest {
    pub fn new(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            mode: "custom".to_owned(),
            language: "Auto".to_owned(),
            speaker: None,
            style: None,
            model_size: None,
            voice_description: None,
            ref_audio_url: None,
            file_ids: None,
            ref_text: None,
            use_xvector_only: None,
            notify_url: None,
        }
    }
}

/// Polling limits for [`RendersClient::wait`]. Set both grace periods to zero
/// for a strict timeout. Each grace period can extend the deadline only once.
#[derive(Clone, Copy, Debug)]
pub struct RenderWaitOptions {
    pub timeout: Duration,
    pub poll_interval: Duration,
    pub queue_grace: Duration,
    /// Measured from the render's start, capped to this duration even for clock skew.
    pub active_grace: Duration,
}

impl Default for RenderWaitOptions {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(3600),
            poll_interval: Duration::from_secs(5),
            queue_grace: Duration::from_secs(1800),
            active_grace: Duration::from_secs(300),
        }
    }
}

impl RenderWaitOptions {
    fn take_grace(&mut self, started_at: Option<f64>, now: Duration) -> Duration {
        let Some(start) = started_at else {
            return std::mem::take(&mut self.queue_grace);
        };
        let age = Duration::try_from_secs_f64((now.as_secs_f64() - start).max(0.0))
            .unwrap_or(Duration::MAX);
        std::mem::take(&mut self.active_grace).saturating_sub(age)
    }
}

/// Blocking client for the renders/flow API, obtained through [`HyperCliClient::renders`].
pub struct RendersClient<'a> {
    pub(crate) client: &'a HyperCliClient,
}

impl RendersClient<'_> {
    /// Local refusal before any audio submission. Safe for CLI display.
    pub const INCLUDED_AUDIO_UNAVAILABLE: &'static str = "Included Render does not support audio flows. Use Voice for transcription or speech. No render submitted.";

    /// Check named visual flow inputs before submission or a local CLI preview.
    pub fn validate_flow_media(
        kind: &str,
        params: &Map<String, Value>,
    ) -> Result<(), &'static str> {
        let (counts, message) = match kind {
            "image-to-video" => (1..=1, "Provide one owned image ID in file_ids"),
            "image-to-image" => (1..=3, "Provide 1-3 owned image IDs in file_ids"),
            "speaking-video" => (2..=2, "Provide owned file_ids in order: image then audio"),
            _ => return Ok(()),
        };
        let valid = params
            .get("file_ids")
            .and_then(Value::as_array)
            .is_some_and(|ids| {
                counts.contains(&ids.len())
                    && ids.iter().all(|id| {
                        id.as_str()
                            .is_some_and(|s| !s.trim().is_empty() && !s.contains("://"))
                    })
            });
        if !valid
            || ["image_url", "image_urls", "audio_url"]
                .iter()
                .any(|key| params.contains_key(*key))
        {
            return Err(message);
        }
        Ok(())
    }

    fn read(
        &self,
        operation: &str,
        url: &str,
        deadline: Option<Instant>,
    ) -> Result<Value, HyperCliError> {
        let request = self
            .client
            .http
            .get(url)
            .bearer_auth(self.client.api_key.expose_secret());
        let Some(deadline) = deadline else {
            return self.client.send_json(operation, "GET", url, None, request);
        };
        // A retry with the original timeout could outlive the poll budget.
        let remaining = deadline.saturating_duration_since(Instant::now());
        let expired = || HyperCliError::RenderWaitTimeout {
            last_state: "unknown".into(),
        };
        if remaining.is_zero() {
            return Err(expired());
        }
        let read_error = |error: reqwest::Error| {
            // An injected connect timeout can fire before the request deadline.
            if error.is_timeout()
                && remaining <= self.client.request_timeout
                && Instant::now() >= deadline
            {
                expired()
            } else if error.is_decode() && !error.is_timeout() {
                HyperCliError::InvalidResponse("Invalid render read".into())
            } else {
                HyperCliError::Transport("Render read failed".into())
            }
        };
        let response = request
            .timeout(remaining.min(self.client.request_timeout))
            .send()
            .map_err(read_error)?;
        if !response.status().is_success() {
            return Err(HyperCliError::Status(response.status()));
        }
        response.json().map_err(read_error)
    }

    fn has_included_render(&self) -> Result<bool, HyperCliError> {
        self.included_before(None)
    }

    fn included_before(&self, deadline: Option<Instant>) -> Result<bool, HyperCliError> {
        let url = self.client.endpoint("flow/access");
        let access = self.read("renders.access", &url, deadline)?;
        access
            .get("render")
            .and_then(Value::as_bool)
            .ok_or_else(|| {
                HyperCliError::InvalidResponse("Invalid render entitlement response".into())
            })
    }

    fn flow_get(
        &self,
        render_id: &str,
        status: bool,
        deadline: Option<Instant>,
    ) -> Result<Value, HyperCliError> {
        let suffix = if status { "/status" } else { "" };
        let agents_url = self
            .client
            .endpoint(&format!("flow/renders/{render_id}{suffix}"));
        let product_url = self
            .client
            .product_endpoint(&format!("api/flow/renders/{render_id}{suffix}"));
        let get = |url: &str| self.read("renders.get", url, deadline);
        if self.included_before(deadline)? {
            match get(&agents_url) {
                Err(error)
                    if matches!(
                        error.status(),
                        Some(StatusCode::FORBIDDEN | StatusCode::NOT_FOUND)
                    ) =>
                {
                    get(&product_url)
                }
                outcome => outcome,
            }
        } else {
            get(&product_url)
        }
    }

    /// Discover the deployment's callable templates without submitting a render.
    pub fn catalog(&self) -> Result<RenderCatalog, HyperCliError> {
        let url = self.client.endpoint("flow/catalog");
        self.client.send_json(
            "renders.catalog",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
        )
    }

    /// Submit once using catalog input names and owned `{"file_id": "..."}` media.
    /// An explicit negative entitlement check selects account billing.
    pub fn submit(
        &self,
        family: &str,
        template: &str,
        inputs: &Map<String, Value>,
    ) -> Result<Render, HyperCliError> {
        let params =
            serde_json::json!({ "family": family, "template": template, "inputs": inputs });
        if self.has_included_render()? {
            let url = self.client.endpoint("flow/catalog");
            self.submit_once("renders.submit", &url, &params)
        } else {
            self.create(&CreateRenderRequest::new(params))
        }
    }

    fn submit_once(
        &self,
        operation: &str,
        url: &str,
        payload: &impl Serialize,
    ) -> Result<Render, HyperCliError> {
        let bytes = serde_json::to_vec(payload)
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        // A reader body cannot be cloned by send_with_retry.
        let len = bytes.len() as u64;
        let invalid = || {
            HyperCliError::InvalidResponse(
                "Invalid render receipt; submission outcome unknown".into(),
            )
        };
        let data: Value = self
            .client
            .send_json(
                operation,
                "POST",
                url,
                None,
                self.client
                    .http
                    .post(url)
                    .bearer_auth(self.client.api_key.expose_secret())
                    .header(reqwest::header::CONTENT_TYPE, "application/json")
                    .body(Body::sized(Cursor::new(bytes), len)),
            )
            .map_err(|error| match error {
                HyperCliError::InvalidResponse(_) => invalid(),
                other => other,
            })?;
        let receipt = data.as_object().ok_or_else(invalid)?;
        let id = match (receipt.get("id"), receipt.get("render_id")) {
            (Some(id), None) | (None, Some(id)) => id,
            (Some(id), Some(alias)) if id == alias => id,
            _ => return Err(invalid()),
        };
        if !id.as_str().is_some_and(|s| !s.trim().is_empty()) {
            return Err(invalid());
        }
        Render::from_value(&data).map_err(|_| invalid())
    }

    fn check_flow_availability(flow_type: &str, included: bool) -> Result<(), HyperCliError> {
        if included && matches!(flow_type, "audio-to-text" | "text-to-speech") {
            return Err(HyperCliError::Transport(
                Self::INCLUDED_AUDIO_UNAVAILABLE.into(),
            ));
        }
        Ok(())
    }

    /// Submit once to Agents for included renders or to the account API
    /// when Agents explicitly reports that rendering is not included.
    pub fn create_flow<S: Serialize>(
        &self,
        flow_type: &str,
        payload: &S,
    ) -> Result<Render, HyperCliError> {
        let mut payload = serde_json::to_value(payload)
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        // Match the Python SDK: silently drop None-valued keys.
        if let Some(object) = payload.as_object_mut() {
            object.retain(|_, value| !value.is_null());
        }
        Self::validate_flow_media(flow_type, payload.as_object().unwrap_or(&Map::new()))
            .map_err(|message| HyperCliError::Transport(message.into()))?;
        let included = self.has_included_render()?;
        Self::check_flow_availability(flow_type, included)?;
        let url = if included {
            self.client.endpoint(&format!("flow/{flow_type}"))
        } else {
            self.client
                .product_endpoint(&format!("api/flow/{flow_type}"))
        };
        self.submit_once("renders.create_flow", &url, &payload)
    }

    /// List renders; the server may return a bare array or an `{items: [...]}`
    /// page.
    pub fn list(&self, filters: &RenderListFilters) -> Result<Vec<Render>, HyperCliError> {
        let render_type = filters.render_type.as_deref().filter(|t| !t.is_empty());
        let url = if matches!(render_type, None | Some("comfyui")) && self.has_included_render()? {
            self.client.endpoint("flow/renders")
        } else {
            self.client.product_endpoint("api/renders")
        };
        let mut query: Vec<(String, String)> = Vec::new();
        if let Some(state) = filters.state.as_deref().filter(|state| !state.is_empty()) {
            query.push(("state".to_owned(), state.to_owned()));
        }
        if let Some(template) = filters.template.as_deref().filter(|t| !t.is_empty()) {
            query.push(("template".to_owned(), template.to_owned()));
        }
        if let Some(render_type) = render_type {
            query.push(("type".to_owned(), render_type.to_owned()));
        }
        query.extend(
            filters
                .tags
                .iter()
                .map(|tag| ("tag".to_owned(), tag.clone())),
        );
        let data: Value = self.client.send_json(
            "renders.list",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret())
                .query(&query),
        )?;
        let items = data.get("items").cloned().unwrap_or_else(|| data.clone());
        let items = items
            .as_array()
            .ok_or_else(|| HyperCliError::InvalidResponse("render list must be an array".into()))?;
        items.iter().map(Render::from_value).collect()
    }

    /// Get one render.
    pub fn get(&self, render_id: &str) -> Result<Render, HyperCliError> {
        Render::from_value(&self.flow_get(render_id, false, None)?)
    }

    /// Poll full render reads. Completed, failed and cancelled renders all
    /// return their terminal record. Match [`HyperCliError::RenderWaitTimeout`]
    /// for the last observed state. Waiting never cancels the render.
    pub fn wait(
        &self,
        render_id: &str,
        mut options: RenderWaitOptions,
    ) -> Result<Render, HyperCliError> {
        let invalid = || HyperCliError::InvalidResponse("Invalid render wait arguments".into());
        if render_id.trim().is_empty()
            || matches!(render_id, "." | "..")
            || options.timeout.is_zero()
            || options.poll_interval.is_zero()
        {
            return Err(invalid());
        }
        let id = crate::client::encode_path_key(render_id);
        let mut deadline = Instant::now()
            .checked_add(options.timeout)
            .ok_or_else(invalid)?;
        let mut last_state = None;
        loop {
            // After a successful poll, one read may straddle the deadline to
            // qualify for grace. Charge it to the remaining grace budget.
            let read_deadline = if last_state.is_some() {
                let reserve = options
                    .queue_grace
                    .max(options.active_grace)
                    .min(self.client.request_timeout);
                deadline.checked_add(reserve).ok_or_else(invalid)?
            } else {
                deadline
            };
            let data = match self.flow_get(&id, false, Some(read_deadline)) {
                Err(HyperCliError::RenderWaitTimeout { .. }) => {
                    return Err(HyperCliError::RenderWaitTimeout {
                        last_state: last_state.unwrap_or_else(|| "unknown".into()),
                    });
                }
                result => result?,
            };
            let row = Render::from_value(&data)
                .map_err(|_| HyperCliError::InvalidResponse("Invalid render record".into()))?;
            if row.render_id != render_id
                || data.get("id").is_some_and(|id| id != render_id)
                || row.state.trim().is_empty()
            {
                return Err(HyperCliError::InvalidResponse(
                    "Invalid render identity or state".into(),
                ));
            }
            if matches!(
                row.state.to_ascii_lowercase().as_str(),
                "completed" | "failed" | "cancelled"
            ) {
                return Ok(row);
            }
            if Instant::now() >= deadline {
                // Measure age at the old deadline so the qualifying read
                // counts only once against the start-relative active window.
                let at_deadline = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .saturating_sub(deadline.elapsed());
                let grace = options.take_grace(row.started_at, at_deadline);
                deadline = deadline.checked_add(grace).ok_or_else(invalid)?;
                if Instant::now() >= deadline {
                    return Err(HyperCliError::RenderWaitTimeout {
                        last_state: row.diagnostic_state().into(),
                    });
                }
            }
            last_state = Some(row.diagnostic_state().to_owned());
            std::thread::sleep(
                options
                    .poll_interval
                    .min(deadline.saturating_duration_since(Instant::now())),
            );
        }
    }

    /// Lightweight render status for polling loops.
    pub fn status(&self, render_id: &str) -> Result<RenderStatus, HyperCliError> {
        RenderStatus::from_value(&self.flow_get(render_id, true, None)?)
    }

    /// Cancel a render. The response shape is backend-owned.
    pub fn cancel(&self, render_id: &str) -> Result<Value, HyperCliError> {
        let agents_url = self.client.endpoint(&format!("flow/renders/{render_id}"));
        let product_url = self
            .client
            .product_endpoint(&format!("api/flow/renders/{render_id}"));
        let delete = |url: &str| {
            self.client
                .http
                .delete(url)
                .bearer_auth(self.client.api_key.expose_secret())
        };
        if self.has_included_render()? {
            match self.client.send_json(
                "renders.cancel",
                "DELETE",
                &agents_url,
                None,
                delete(&agents_url),
            ) {
                Err(error)
                    if matches!(
                        error.status(),
                        Some(StatusCode::FORBIDDEN | StatusCode::NOT_FOUND)
                    ) =>
                {
                    self.client.send_json(
                        "renders.cancel",
                        "DELETE",
                        &product_url,
                        None,
                        delete(&product_url),
                    )
                }
                outcome => outcome,
            }
        } else {
            self.client.send_json(
                "renders.cancel",
                "DELETE",
                &product_url,
                None,
                delete(&product_url),
            )
        }
    }

    /// Create a render with workflow params (`POST {product}/api/renders`).
    pub fn create(&self, request: &CreateRenderRequest) -> Result<Render, HyperCliError> {
        let url = self.client.product_endpoint("api/renders");
        self.submit_once("renders.create", &url, request)
    }

    /// Qwen Image 2.1 text-to-image render.
    pub fn text_to_image(&self, request: &TextToImageRequest) -> Result<Render, HyperCliError> {
        self.create_flow("text-to-image", request)
    }

    /// LTX 2.3 text-to-video render.
    pub fn text_to_video(&self, request: &TextToVideoRequest) -> Result<Render, HyperCliError> {
        self.create_flow("text-to-video", request)
    }

    /// LTX 2.3 image-to-video render. Supply one owned image ID in `file_ids`.
    pub fn image_to_video(&self, request: &ImageToVideoRequest) -> Result<Render, HyperCliError> {
        self.create_flow("image-to-video", request)
    }

    /// Qwen Image 2.1 image editing. Supply 1-3 owned `file_ids`, main image first.
    pub fn image_to_image(&self, request: &ImageToImageRequest) -> Result<Render, HyperCliError> {
        self.create_flow("image-to-image", request)
    }

    /// LTX 2.3 video. Supply owned `file_ids` in order: image then audio.
    pub fn speaking_video(&self, request: &SpeakingVideoRequest) -> Result<Render, HyperCliError> {
        self.create_flow("speaking-video", request)
    }

    /// WhisperX transcription.
    pub fn audio_to_text(&self, request: &AudioToTextRequest) -> Result<Render, HyperCliError> {
        self.create_flow("audio-to-text", request)
    }

    /// Qwen3-TTS speech synthesis.
    pub fn text_to_speech(&self, request: &TextToSpeechRequest) -> Result<Render, HyperCliError> {
        self.create_flow("text-to-speech", request)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClientConfig;
    use mockito::{Matcher, Server};
    use secrecy::SecretString;
    use serde_json::json;
    use std::time::Duration;
    use url::Url;

    #[test]
    fn flow_contract_audio_availability() {
        for kind in ["audio-to-text", "text-to-speech"] {
            assert!(RendersClient::check_flow_availability(kind, false).is_ok());
            let err = RendersClient::check_flow_availability(kind, true).unwrap_err();
            assert!(err.to_string().contains("Voice"));
        }
        assert!(RendersClient::check_flow_availability("speaking-video", true).is_ok());
    }

    #[test]
    fn flow_contract_status_types() {
        for field in ["result_file_id", "result_url", "error"] {
            assert!(RenderStatus::from_value(&json!({(field): 123})).is_err());
        }
        let status = RenderStatus::from_value(
            &json!({"id":"r","result_file_id":"f","result_url":"link","error":"details"}),
        )
        .unwrap();
        assert_eq!(status.result_file_id.as_deref(), Some("f"));
        assert_eq!(status.result_url.as_deref(), Some("link"));
        assert_eq!(status.error.as_deref(), Some("details"));
    }

    #[test]
    fn flow_contract_owned_media() {
        for (kind, counts) in [
            ("image-to-video", 1..=1),
            ("image-to-image", 1..=3),
            ("speaking-video", 2..=2),
        ] {
            for n in 0..=4 {
                let mut params = Map::new();
                params.insert("file_ids".into(), json!(vec!["id"; n]));
                assert_eq!(
                    RendersClient::validate_flow_media(kind, &params).is_ok(),
                    counts.contains(&n)
                );
                params.insert("image_url".into(), json!("url"));
                assert!(RendersClient::validate_flow_media(kind, &params).is_err());
            }
        }
    }

    #[test]
    fn render_mismatch_omits_response_data() {
        let body = json!({"tags":"render-canary", "progress":"render-canary"});
        for error in [
            Render::from_value(&body).unwrap_err(),
            RenderStatus::from_value(&body).unwrap_err(),
        ] {
            assert!(!format!("{error} {error:?}").contains("canary"));
        }
    }

    fn config(server: &Server) -> ClientConfig {
        ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("test-credential"),
            trace_file: None,
            timeout: None,
        }
    }

    fn client(server: &Server) -> HyperCliClient {
        HyperCliClient::new_with_product_api_base(
            config(server),
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap()
    }

    fn access(server: &mut Server, included: bool, count: usize) -> mockito::Mock {
        server
            .mock("GET", "/agents/flow/access")
            .match_header("authorization", "Bearer test-credential")
            .with_body(json!({"render": included}).to_string())
            .expect(count)
            .create()
    }

    #[test]
    fn render_debug_omits_signed_urls_and_server_error_text() {
        let row = Render::from_value(&json!({
            "id":"r","state":"failed","result_url":"https://storage.invalid/?sig=private-url",
            "error":"private-error","tags":["private-tag"]
        }))
        .unwrap();
        assert!(row.result_url.as_deref().unwrap().contains("private-url"));
        assert_eq!(row.error.as_deref(), Some("private-error"));
        assert!(!format!("{row:?} {row:#?}").contains("private"));
    }

    #[test]
    fn render_status_debug_only_shows_safe_state() {
        let url = "https://storage.invalid/?sig=private-url";
        let status = RenderStatus::from_value(&json!({
            "id": "private-id", "state": "failed", "result_file_id": "private-file",
            "result_url": url, "error": "private-error"
        }))
        .unwrap();
        assert_eq!(status.result_url.as_deref(), Some(url));
        assert_eq!(status.error.as_deref(), Some("private-error"));
        for output in [format!("{status:?}"), format!("{status:#?}")] {
            assert!(output.contains("failed"));
            assert!(!output.contains("private"));
        }

        for state in ["", "failed\nprivate", &"x".repeat(65)] {
            let status = RenderStatus::from_value(&json!({"state": state})).unwrap();
            assert_eq!(status.state, state);
            assert!(status.result_url.is_none() && status.error.is_none());
            assert_eq!(
                format!("{status:?}"),
                "RenderStatus { state: \"unknown\", .. }"
            );
        }
    }

    #[test]
    fn wait_rechecks_at_boundary_before_granting_queue_grace() {
        let mut server = Server::new();
        let sdk = client(&server);
        let decision = access(&mut server, false, 2);
        let path = "/api/flow/renders/r";
        let queued = server
            .mock("GET", path)
            .with_body(r#"{"id":"r","state":"queued"}"#)
            .create();
        let started = server
            .mock("GET", path)
            .with_body(r#"{"id":"r","state":"running","started_at":1}"#)
            .create();
        let extra = server
            .mock("GET", path)
            .with_body(r#"{"id":"r","state":"completed"}"#)
            .expect(0)
            .create();
        let options = RenderWaitOptions {
            timeout: Duration::from_millis(100),
            poll_interval: Duration::from_millis(150),
            queue_grace: Duration::from_millis(500),
            ..Default::default()
        };
        let error = sdk.renders().wait("r", options).unwrap_err();
        assert!(
            matches!(error, HyperCliError::RenderWaitTimeout { ref last_state } if last_state == "running"),
            "{error:?}"
        );
        queued.assert();
        started.assert();
        extra.assert();
        decision.assert();
    }

    #[test]
    fn wait_classifies_terminal_crossing_poll_deadline() {
        check_crossing_read(r#"{"id":"r","state":"failed","error":"private"}"#);
    }

    #[test]
    fn wait_preserves_malformed_read_crossing_poll_deadline() {
        check_crossing_read("malformed-private");
    }

    fn check_crossing_read(body: &'static str) {
        let mut server = Server::new();
        let sdk = client(&server);
        let decision = access(&mut server, false, 2);
        let path = "/api/flow/renders/r";
        let queued = server
            .mock("GET", path)
            .with_body(r#"{"id":"r","state":"queued"}"#)
            .create();
        let crossing = server
            .mock("GET", path)
            .with_body_from_request(move |_| {
                std::thread::sleep(Duration::from_millis(200));
                body.as_bytes().to_vec()
            })
            .create();
        let options = RenderWaitOptions {
            timeout: Duration::from_millis(180),
            poll_interval: Duration::from_millis(50),
            queue_grace: Duration::from_millis(500),
            active_grace: Duration::ZERO,
        };
        let result = sdk.renders().wait("r", options);
        if body.starts_with('{') {
            assert_eq!(result.unwrap().error.as_deref(), Some("private"));
        } else {
            let error = result.unwrap_err();
            assert!(matches!(error, HyperCliError::InvalidResponse(_)));
            assert!(!format!("{error:?}").contains("private"));
        }
        queued.assert();
        crossing.assert();
        decision.assert();
    }

    #[test]
    fn wait_reads_full_terminal_evidence_and_rechecks_access() {
        let mut server = Server::new();
        let sdk = client(&server);
        let included = access(&mut server, true, 4);
        let posts = server.mock("POST", Matcher::Any).expect(0).create();
        let deletes = server.mock("DELETE", Matcher::Any).expect(0).create();
        let queued = server
            .mock("GET", "/agents/flow/renders/r")
            .with_body(r#"{"id":"r","state":"queued"}"#)
            .create();
        let options = RenderWaitOptions {
            poll_interval: Duration::from_millis(1),
            ..Default::default()
        };
        for state in ["Completed", "FAILED", "cancelled"] {
            let missed = server
                .mock("GET", "/agents/flow/renders/r")
                .with_status(404)
                .create();
            let final_read = server.mock("GET", "/api/flow/renders/r")
                .with_body(json!({"render_id":"r","state":state,"result_file_id":"file","error":"details"}).to_string()).create();
            let row = sdk.renders().wait("r", options).unwrap();
            assert_eq!(row.state, state);
            assert_eq!(row.result_file_id.as_deref(), Some("file"));
            assert_eq!(row.error.as_deref(), Some("details"));
            missed.assert();
            final_read.assert();
        }
        queued.assert();
        included.assert();
        posts.assert();
        deletes.assert();
    }

    #[test]
    fn wait_bounds_sleep_and_reports_last_state_only() {
        let mut server = Server::new();
        let sdk = client(&server);
        let decision = access(&mut server, false, 1);
        let pending = server
            .mock("GET", "/api/flow/renders/r")
            .with_body(r#"{"id":"r","state":"queued","result_url":"private","error":"private"}"#)
            .create();
        let options = RenderWaitOptions {
            timeout: Duration::from_millis(150),
            queue_grace: Duration::ZERO,
            active_grace: Duration::ZERO,
            ..Default::default()
        };
        let before = Instant::now();
        let error = sdk.renders().wait("r", options).unwrap_err();
        assert!(before.elapsed() < Duration::from_secs(2));
        assert!(
            matches!(error, HyperCliError::RenderWaitTimeout { ref last_state } if last_state == "queued")
        );
        assert!(!format!("{error} {error:?}").contains("private"));
        pending.assert();
        decision.assert();
    }

    #[test]
    fn wait_grace_is_one_shot_and_active_age_is_bounded() {
        let mut options = RenderWaitOptions::default();
        let now = Duration::from_secs(600);
        assert_eq!(options.take_grace(None, now), Duration::from_secs(1800));
        assert_eq!(options.take_grace(None, now), Duration::ZERO);
        let row =
            Render::from_value(&json!({"started_at":"1970-01-01T00:09:00Z","tags":null})).unwrap();
        assert_eq!(
            options.take_grace(row.started_at, now),
            Duration::from_secs(240)
        );
        assert_eq!(options.take_grace(row.started_at, now), Duration::ZERO);
        assert_eq!(
            RenderWaitOptions::default().take_grace(Some(100.0), now),
            Duration::ZERO
        );
        assert_eq!(
            RenderWaitOptions::default().take_grace(Some(1e30), now),
            Duration::from_secs(300)
        );
    }

    #[test]
    fn wait_uses_grace_for_queued_then_started_render() {
        let mut server = Server::new();
        let sdk = client(&server);
        let decision = access(&mut server, false, 4);
        let path = "/api/flow/renders/r";
        let queued = server
            .mock("GET", path)
            .with_body(r#"{"id":"r","state":"pending"}"#)
            .expect(2)
            .create();
        let active = server
            .mock("GET", path)
            .with_body(r#"{"id":"r","state":"running","started_at":"2099-01-01T00:00:00Z"}"#)
            .create();
        let done = server
            .mock("GET", path)
            .with_body(r#"{"id":"r","state":"completed","result_url":"result"}"#)
            .create();
        let options = RenderWaitOptions {
            timeout: Duration::from_millis(150),
            queue_grace: Duration::from_millis(150),
            active_grace: Duration::from_secs(1),
            poll_interval: Duration::from_millis(200),
        };
        assert_eq!(
            sdk.renders()
                .wait("r", options)
                .unwrap()
                .result_url
                .as_deref(),
            Some("result")
        );
        decision.assert();
        queued.assert();
        active.assert();
        done.assert();
    }

    #[test]
    fn wait_deadline_bounds_stalled_read_without_retrying() {
        let mut server = Server::new();
        let sdk = client(&server);
        let decision = access(&mut server, false, 1);
        let stalled = server
            .mock("GET", "/api/flow/renders/r")
            .with_body_from_request(|_| {
                std::thread::sleep(Duration::from_secs(1));
                br#"{"id":"r","state":"completed"}"#.to_vec()
            })
            .create();
        let options = RenderWaitOptions {
            timeout: Duration::from_millis(150),
            ..Default::default()
        };
        let start = Instant::now();
        let error = sdk.renders().wait("r", options).unwrap_err();
        assert!(start.elapsed() < Duration::from_millis(850));
        assert!(
            matches!(error, HyperCliError::RenderWaitTimeout { ref last_state } if last_state == "unknown")
        );
        stalled.assert();
        decision.assert();
    }

    #[test]
    fn wait_bounds_boundary_read_and_does_not_retry_from_stale_queue() {
        let mut server = Server::new();
        let sdk = client(&server);
        let decision = access(&mut server, false, 2);
        let path = "/api/flow/renders/r";
        let queued = server
            .mock("GET", path)
            .with_body(r#"{"id":"r","state":"queued"}"#)
            .create();
        let stalled = server
            .mock("GET", path)
            .with_body_from_request(|_| {
                std::thread::sleep(Duration::from_secs(1));
                br#"{"id":"r","state":"completed"}"#.to_vec()
            })
            .create();
        let options = RenderWaitOptions {
            timeout: Duration::from_millis(150),
            queue_grace: Duration::from_millis(150),
            active_grace: Duration::ZERO,
            ..Default::default()
        };
        let start = Instant::now();
        let error = sdk.renders().wait("r", options).unwrap_err();
        assert!(start.elapsed() < Duration::from_millis(900));
        assert!(
            matches!(error,HyperCliError::RenderWaitTimeout { ref last_state } if last_state == "queued")
        );
        queued.assert();
        stalled.assert();
        decision.assert();
    }

    #[test]
    fn wait_preserves_injected_connect_timeout_before_deadline() {
        // The loopback listener accepts TCP in its backlog but never replies to TLS.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = Url::parse(&format!("https://{}", listener.local_addr().unwrap())).unwrap();
        let sdk = HyperCliClient::with_http_builders(
            ClientConfig {
                api_base: base.join("/agents").unwrap(),
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: Some(Duration::from_secs(30)),
            },
            base,
            reqwest::blocking::Client::builder()
                .no_proxy()
                .connect_timeout(Duration::from_millis(100)),
            reqwest::Client::builder(),
        )
        .unwrap();
        let options = RenderWaitOptions {
            timeout: Duration::from_secs(5),
            ..Default::default()
        };
        let start = Instant::now();
        let error = sdk.renders().wait("r", options).unwrap_err();
        assert!(start.elapsed() < options.timeout);
        assert!(matches!(error, HyperCliError::Transport(_)), "{error:?}");
    }

    #[test]
    fn wait_preserves_shorter_request_timeout_as_transport_failure() {
        let mut server = Server::new();
        let mut cfg = config(&server);
        cfg.timeout = Some(Duration::from_millis(100));
        let sdk =
            HyperCliClient::new_with_product_api_base(cfg, Url::parse(&server.url()).unwrap())
                .unwrap();
        let decision = access(&mut server, false, 1);
        let stalled = server
            .mock("GET", "/api/flow/renders/r")
            .with_body_from_request(|_| {
                std::thread::sleep(Duration::from_millis(400));
                b"{}".to_vec()
            })
            .create();
        let error = sdk.renders().wait("r", Default::default()).unwrap_err();
        assert!(matches!(error, HyperCliError::Transport(_)));
        stalled.assert();
        decision.assert();
    }

    #[test]
    fn wait_rejects_bad_evidence_and_propagates_read_errors() {
        let mut server = Server::new();
        let sdk = client(&server);
        for id in ["", " ", ".", ".."] {
            assert!(sdk.renders().wait(id, Default::default()).is_err());
        }
        for options in [
            RenderWaitOptions {
                timeout: Duration::ZERO,
                ..Default::default()
            },
            RenderWaitOptions {
                poll_interval: Duration::ZERO,
                ..Default::default()
            },
            RenderWaitOptions {
                timeout: Duration::MAX,
                ..Default::default()
            },
        ] {
            assert!(sdk.renders().wait("r", options).is_err());
        }
        let decision = access(&mut server, false, 5);
        for body in [
            r#"{"id":"other","state":"completed"}"#,
            r#"{"id":"r"}"#,
            r#"{"state":"failed"}"#,
            r#"{"id":"other","render_id":"r","state":"completed"}"#,
        ] {
            let read = server
                .mock("GET", "/api/flow/renders/r")
                .with_body(body)
                .create();
            assert!(sdk.renders().wait("r", Default::default()).is_err());
            read.assert();
        }
        let read = server
            .mock("GET", "/api/flow/renders/r")
            .with_status(503)
            .create();
        assert_eq!(
            sdk.renders()
                .wait("r", Default::default())
                .unwrap_err()
                .status(),
            Some(StatusCode::SERVICE_UNAVAILABLE)
        );
        read.assert();
        decision.assert();
    }

    #[test]
    fn invalid_or_failed_access_never_submits() {
        let mut server = Server::new();
        let client = client(&server);
        let auth = server.mock("GET", "/api/auth/me").expect(0).create();
        let posts = server.mock("POST", Matcher::Any).expect(0).create();
        for (status, body) in [
            (200, "{}"),
            (200, r#"{"render":"false"}"#),
            (200, r#"{"render":null}"#),
            (200, r#"{"render":0}"#),
            (200, "[false]"),
            (200, "invalid"),
            (403, r#"{"render":false}"#),
            (503, "{}"),
        ] {
            let lookup = server
                .mock("GET", "/agents/flow/access")
                .with_status(status)
                .with_body(body)
                .expect(1)
                .create();
            let error = client
                .renders()
                .create_flow("text-to-image", &json!({}))
                .unwrap_err();
            posts.assert();
            auth.assert();
            lookup.assert();
            if status == 200 {
                assert!(matches!(error, HyperCliError::InvalidResponse(_)));
            } else {
                assert_eq!(error.status().unwrap().as_u16() as usize, status);
            }
        }
    }

    #[test]
    fn submission_timeout_after_receipt_never_replays() {
        for (included, path) in [
            (None, "/api/renders"),
            (Some(false), "/api/flow/text-to-image"),
            (Some(true), "/agents/flow/text-to-image"),
        ] {
            let mut server = Server::new();
            let lookup = access(
                &mut server,
                included.unwrap_or(false),
                usize::from(included.is_some()),
            );
            let post = server
                .mock("POST", path)
                .match_header("content-type", "application/json")
                .match_header("authorization", "Bearer test-credential")
                .match_body(Matcher::Json(if included.is_some() {
                    json!({"prompt":"test"})
                } else {
                    json!({"type":"comfyui","params":{"prompt":"test"}})
                }))
                .with_body_from_request(|_| {
                    std::thread::sleep(Duration::from_millis(500));
                    br#"{"id":"accepted","state":"pending"}"#.to_vec()
                })
                .expect(1)
                .create();
            let unexpected = server.mock("POST", Matcher::Any).expect(0).create();
            let mut cfg = config(&server);
            cfg.timeout = Some(Duration::from_millis(200));
            let client =
                HyperCliClient::new_with_product_api_base(cfg, Url::parse(&server.url()).unwrap())
                    .unwrap();
            let result = if included.is_some() {
                client
                    .renders()
                    .text_to_image(&TextToImageRequest::new("test".into()))
            } else {
                client
                    .renders()
                    .create(&CreateRenderRequest::new(json!({"prompt":"test"})))
            };
            assert!(
                matches!(result, Err(HyperCliError::Transport(_))),
                "{result:?}"
            );
            post.assert();
            lookup.assert();
            unexpected.assert();
        }
    }

    fn injected_client(server: &Server) -> HyperCliClient {
        HyperCliClient::with_http_builders(
            config(server),
            Url::parse(&server.url()).unwrap(),
            reqwest::blocking::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::limited(5)),
            reqwest::Client::builder().no_proxy(),
        )
        .unwrap()
    }

    #[test]
    fn redirected_access_cannot_select_account_billing() {
        for status in [301, 302, 303, 307, 308] {
            let mut server = Server::new();
            let lookup = server
                .mock("GET", "/agents/flow/access")
                .with_status(status)
                .with_header("location", "/elsewhere")
                .create();
            let target = server
                .mock("GET", "/elsewhere")
                .with_body(r#"{"render":false}"#)
                .expect(0)
                .create();
            let account = server
                .mock("POST", "/api/flow/text-to-image")
                .with_body(r#"{"id":"charged","state":"pending"}"#)
                .expect(0)
                .create();
            let included = server
                .mock("POST", "/agents/flow/text-to-image")
                .expect(0)
                .create();
            let error = injected_client(&server)
                .renders()
                .create_flow("text-to-image", &json!({}))
                .unwrap_err();
            assert_eq!(error.status().unwrap().as_u16() as usize, status);
            lookup.assert();
            target.assert();
            account.assert();
            included.assert();
        }
    }

    fn assert_write_redirect_rejected(status: usize) {
        let mut server = Server::new();
        let lookup = access(&mut server, true, 1);
        let post = server
            .mock("POST", "/agents/flow/text-to-image")
            .with_status(status)
            .with_header("location", "/elsewhere")
            .create();
        let target = server
            .mock("GET", "/elsewhere")
            .with_body(r#"{"id":"unrelated","state":"pending"}"#)
            .expect(0)
            .create();
        let unexpected = server.mock("POST", Matcher::Any).expect(0).create();
        let error = injected_client(&server)
            .renders()
            .create_flow("text-to-image", &json!({}))
            .unwrap_err();
        assert_eq!(error.status().unwrap().as_u16() as usize, status);
        for mock in [lookup, post, target, unexpected] {
            mock.assert();
        }
    }

    #[test]
    fn write_redirect_301_cannot_become_successful_get() {
        assert_write_redirect_rejected(301);
    }

    #[test]
    fn write_redirect_302_cannot_become_successful_get() {
        assert_write_redirect_rejected(302);
    }

    #[test]
    fn write_redirect_303_cannot_become_successful_get() {
        assert_write_redirect_rejected(303);
    }

    #[test]
    fn redirects_cannot_replay_submissions() {
        for make_client in [client, injected_client] {
            let mut server = Server::new();
            let client = make_client(&server);
            let lookup = access(&mut server, true, 1);
            let target = server
                .mock("POST", "/api/flow/text-to-image")
                .expect(0)
                .create();
            let included = server
                .mock("POST", "/agents/flow/text-to-image")
                .with_status(307)
                .with_header("location", "/api/flow/text-to-image")
                .create();
            let direct = server
                .mock("POST", "/api/renders")
                .with_status(308)
                .with_header("location", "/api/flow/text-to-image")
                .create();
            let renders = client.renders();
            let error = renders
                .text_to_image(&TextToImageRequest::new("test".into()))
                .unwrap_err();
            assert_eq!(error.status(), Some(StatusCode::TEMPORARY_REDIRECT));
            let error = renders
                .create(&CreateRenderRequest::new(json!({})))
                .unwrap_err();
            assert_eq!(error.status(), Some(StatusCode::PERMANENT_REDIRECT));
            for mock in [lookup, included, direct, target] {
                mock.assert();
            }
        }
    }

    #[test]
    fn fresh_access_selects_one_route_per_submission() {
        let mut server = Server::new();
        let auth = server.mock("GET", "/api/auth/me").expect(0).create();
        let account = access(&mut server, false, 1);
        let included = access(&mut server, true, 1);
        let flow = server
            .mock("POST", "/api/flow/text-to-image")
            .match_body(Matcher::Json(json!({
                "prompt": "a cat wearing sunglasses",
                "width": 512
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "render-1", "state": "pending"}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        let mut request = TextToImageRequest::new("a cat wearing sunglasses".to_owned());
        request.width = Some(512);
        let render = client.renders().text_to_image(&request).unwrap();

        assert_eq!(render.render_id, "render-1");
        assert_eq!(render.state, "pending");
        account.assert();
        flow.assert();
        let video = server
            .mock("POST", "/agents/flow/text-to-video")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"render_id": "render-2", "state": "pending"}).to_string())
            .expect(1)
            .create();
        let render = client
            .renders()
            .text_to_video(&TextToVideoRequest::new("waves".to_owned()))
            .unwrap();

        assert_eq!(render.render_id, "render-2");
        auth.assert();
        included.assert();
        video.assert();
        flow.assert();
    }

    #[test]
    fn included_audio_refuses_before_post() {
        let mut server = Server::new();
        let lookup = access(&mut server, true, 2);
        let post = server.mock("POST", Matcher::Any).expect(0).create();
        let client = client(&server);
        for kind in ["audio-to-text", "text-to-speech"] {
            let err = client.renders().create_flow(kind, &json!({})).unwrap_err();
            assert!(err.to_string().contains("Voice"));
        }
        lookup.assert();
        post.assert();
    }

    #[test]
    fn included_rejection_never_posts_to_product() {
        let mut server = Server::new();
        let client = client(&server);
        let renders = client.renders();
        let cases = [
            ("text-to-image", 403),
            ("text-to-video", 401),
            ("image-to-image", 429),
            ("image-to-video", 503),
            ("speaking-video", 404),
        ];
        let lookup = access(&mut server, true, cases.len());
        let product = server
            .mock("POST", Matcher::Regex("^/api/".into()))
            .expect(0)
            .create();
        for (name, status) in cases {
            let post = server
                .mock("POST", format!("/agents/flow/{name}").as_str())
                .with_status(status)
                .expect(1)
                .create();
            let result = match name {
                "text-to-image" => renders.text_to_image(&TextToImageRequest::default()),
                "text-to-video" => renders.text_to_video(&TextToVideoRequest::default()),
                "image-to-image" => renders.image_to_image(&ImageToImageRequest {
                    file_ids: Some(vec!["i".into()]),
                    ..Default::default()
                }),
                "image-to-video" => renders.image_to_video(&ImageToVideoRequest {
                    file_ids: Some(vec!["i".into()]),
                    ..Default::default()
                }),
                "speaking-video" => renders.speaking_video(&SpeakingVideoRequest {
                    file_ids: Some(vec!["i".into(), "a".into()]),
                    ..Default::default()
                }),
                _ => unreachable!(),
            };
            assert_eq!(
                result.unwrap_err().status().unwrap().as_u16() as usize,
                status
            );
            post.assert();
        }
        lookup.assert();
        product.assert();
    }

    #[test]
    fn status_uses_meta_template_fallback_and_reports_progress() {
        let mut server = Server::new();
        let lookup = access(&mut server, true, 3);
        let missing = server
            .mock("GET", "/agents/flow/renders/render-4/status")
            .with_status(404)
            .create();
        let denied = server
            .mock("GET", "/agents/flow/renders/render-4")
            .with_status(403)
            .create();
        let cancel_missing = server
            .mock("DELETE", "/agents/flow/renders/render-4")
            .with_status(404)
            .create();
        let cancel = server
            .mock("DELETE", "/api/flow/renders/render-4")
            .with_body("{}")
            .create();
        let status = server
            .mock("GET", "/api/flow/renders/render-4/status")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "render-4", "state": "running", "progress": 0.5}).to_string())
            .expect(1)
            .create();
        let get = server
            .mock("GET", "/api/flow/renders/render-4")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"id": "render-4", "state": "running", "meta": {"template": "txt2img"}})
                    .to_string(),
            )
            .expect(1)
            .create();
        let client = client(&server);

        let renders = client.renders();
        assert_eq!(renders.status("render-4").unwrap().progress, Some(0.5));
        assert_eq!(
            renders.get("render-4").unwrap().template.as_deref(),
            Some("txt2img")
        );
        renders.cancel("render-4").unwrap();
        lookup.assert();
        missing.assert();
        denied.assert();
        cancel_missing.assert();
        cancel.assert();
        status.assert();
        get.assert();
    }

    #[test]
    fn list_routes_by_type_and_current_entitlement() {
        let mut server = Server::new();
        let client = client(&server);
        let included = access(&mut server, true, 2);
        let account = access(&mut server, false, 1);
        let default = server
            .mock("GET", "/agents/flow/renders")
            .with_body("[]")
            .create();
        let filtered = server
            .mock(
                "GET",
                "/agents/flow/renders?state=running&template=t&type=comfyui&tag=a&tag=b",
            )
            .with_body(r#"{"items":[]}"#)
            .create();
        let other = server
            .mock("GET", "/api/renders?type=http")
            .with_body("[]")
            .create();
        let product = server.mock("GET", "/api/renders").with_body("[]").create();
        let renders = client.renders();
        renders.list(&RenderListFilters::default()).unwrap();
        renders
            .list(&RenderListFilters {
                state: Some("running".into()),
                template: Some("t".into()),
                render_type: Some("comfyui".into()),
                tags: vec!["a".into(), "b".into()],
            })
            .unwrap();
        renders
            .list(&RenderListFilters {
                render_type: Some("http".into()),
                ..Default::default()
            })
            .unwrap();
        renders.list(&RenderListFilters::default()).unwrap();
        for mock in [included, account, default, filtered, other, product] {
            mock.assert();
        }
    }

    #[test]
    fn account_tts_serializes_defaults_and_does_not_repeat_an_invalid_success() {
        let mut agents = Server::new();
        let mut product = Server::new();
        let lookup = access(&mut agents, false, 1);
        let included = agents.mock("POST", Matcher::Any).expect(0).create();
        let tts = product
            .mock("POST", "/api/flow/text-to-speech")
            .match_body(Matcher::Json(
                json!({"text":"hello", "mode":"custom", "language":"Auto"}),
            ))
            .with_body("invalid")
            .expect(1)
            .create();
        let client = HyperCliClient::new_with_product_api_base(
            config(&agents),
            Url::parse(&product.url()).unwrap(),
        )
        .unwrap();
        let result = client
            .renders()
            .text_to_speech(&TextToSpeechRequest::new("hello"));
        assert!(matches!(result, Err(HyperCliError::InvalidResponse(_))));
        lookup.assert();
        included.assert();
        tts.assert();
    }
}
