//! Renders / flow product API.
//!
//! Named flows and catalog templates use a fresh Agents entitlement decision. Submissions are
//! attempted once, even when the response is lost or the route rejects them.

use std::collections::BTreeMap;
use std::io::Cursor;

use reqwest::blocking::Body;
use reqwest::StatusCode;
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
#[derive(Clone, Debug, Serialize)]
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

impl Render {
    /// Tolerant wire parse: accepts `id` or `render_id`, `type` or
    /// `render_type`, and `meta.template` as the template fallback.
    pub fn from_value(data: &Value) -> Result<Self, HyperCliError> {
        let render = serde_json::from_value::<RenderWire>(data.clone())
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        Ok(render.into_render())
    }
}

/// Numbers and numeric strings parse; anything else becomes `None`.
fn de_opt_f64<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Raw {
        Num(f64),
        Str(String),
        Other(serde::de::IgnoredAny),
    }
    Ok(match Option::<Raw>::deserialize(deserializer)? {
        Some(Raw::Num(value)) => Some(value),
        Some(Raw::Str(value)) => value.trim().parse().ok(),
        _ => None,
    })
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
    tags: Vec<String>,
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
            tags: self.tags,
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
#[derive(Clone, Debug)]
pub struct RenderStatus {
    pub render_id: String,
    pub state: String,
    pub progress: Option<f64>,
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
        }
        let wire = serde_json::from_value::<StatusWire>(data.clone())
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        Ok(Self {
            render_id: wire.render_id.or(wire.id).unwrap_or_default(),
            state: wire.state,
            progress: wire.progress,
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

/// Blocking client for the renders/flow API, obtained through [`HyperCliClient::renders`].
pub struct RendersClient<'a> {
    pub(crate) client: &'a HyperCliClient,
}

impl RendersClient<'_> {
    fn has_included_render(&self) -> Result<bool, HyperCliError> {
        let url = self.client.endpoint("flow/access");
        let access: Value = self.client.send_json(
            "renders.access",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
        )?;
        access
            .get("render")
            .and_then(Value::as_bool)
            .ok_or_else(|| {
                HyperCliError::InvalidResponse("Invalid render entitlement response".into())
            })
    }

    fn flow_get(&self, render_id: &str, status: bool) -> Result<Value, HyperCliError> {
        let suffix = if status { "/status" } else { "" };
        let agents_url = self
            .client
            .endpoint(&format!("flow/renders/{render_id}{suffix}"));
        let product_url = self
            .client
            .product_endpoint(&format!("api/flow/renders/{render_id}{suffix}"));
        let get = |url: &str| {
            self.client
                .http
                .get(url)
                .bearer_auth(self.client.api_key.expose_secret())
        };
        if self.has_included_render()? {
            match self
                .client
                .send_json("renders.get", "GET", &agents_url, None, get(&agents_url))
            {
                Err(error)
                    if matches!(
                        error.status(),
                        Some(StatusCode::FORBIDDEN | StatusCode::NOT_FOUND)
                    ) =>
                {
                    self.client.send_json(
                        "renders.get",
                        "GET",
                        &product_url,
                        None,
                        get(&product_url),
                    )
                }
                outcome => outcome,
            }
        } else {
            self.client
                .send_json("renders.get", "GET", &product_url, None, get(&product_url))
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
        let url = if self.has_included_render()? {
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
        Render::from_value(&self.flow_get(render_id, false)?)
    }

    /// Lightweight render status for polling loops.
    pub fn status(&self, render_id: &str) -> Result<RenderStatus, HyperCliError> {
        RenderStatus::from_value(&self.flow_get(render_id, true)?)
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

    /// LTX 2.3 image-to-video render.
    pub fn image_to_video(&self, request: &ImageToVideoRequest) -> Result<Render, HyperCliError> {
        self.create_flow("image-to-video", request)
    }

    /// Qwen Image 2.1 image editing.
    pub fn image_to_image(&self, request: &ImageToImageRequest) -> Result<Render, HyperCliError> {
        self.create_flow("image-to-image", request)
    }

    /// LTX 2.3 image-and-audio-driven video.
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
                .mock("POST", "/api/flow/text-to-speech")
                .expect(0)
                .create();
            let included = server
                .mock("POST", "/agents/flow/text-to-speech")
                .with_status(307)
                .with_header("location", "/api/flow/text-to-speech")
                .create();
            let direct = server
                .mock("POST", "/api/renders")
                .with_status(308)
                .with_header("location", "/api/flow/text-to-speech")
                .create();
            let renders = client.renders();
            let error = renders
                .text_to_speech(&TextToSpeechRequest::new("test"))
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
            ("audio-to-text", 404),
            ("text-to-speech", 404),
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
                "image-to-image" => renders.image_to_image(&ImageToImageRequest::default()),
                "image-to-video" => renders.image_to_video(&ImageToVideoRequest::default()),
                "speaking-video" => renders.speaking_video(&SpeakingVideoRequest::default()),
                "audio-to-text" => renders.audio_to_text(&AudioToTextRequest::default()),
                "text-to-speech" => renders.text_to_speech(&TextToSpeechRequest::new("test")),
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
