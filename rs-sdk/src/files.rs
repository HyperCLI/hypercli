//! File uploads product API (`{product}/api/files`).
//!
//! Mirrors the Python SDK's `hypercli/files.py`: multipart upload,
//! URL/base64 imports with async backend processing, and `wait_ready`
//! polling.

use std::path::Path;
use std::time::{Duration, Instant};

use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{HyperCliClient, HyperCliError};

/// Uploaded file metadata. The `url` is an internal `s3://` reference usable
/// inside the platform (for example as a workflow or flow input); it is not a
/// download link.
#[derive(Clone, Default, Deserialize, Serialize, PartialEq)]
pub struct File {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub filename: Option<String>,
    #[serde(default)]
    pub content_type: Option<String>,
    #[serde(default)]
    pub file_size: Option<u64>,
    #[serde(default)]
    pub url: Option<String>,
    pub download_url: Option<String>,
    pub expires_at: Option<String>,
    /// `processing`, `done`, or `failed` for async uploads.
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
}

impl std::fmt::Debug for File {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("File")
            .field("id", &self.id)
            .field("file_size", &self.file_size)
            .field("state", &self.state)
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

impl File {
    /// Whether the upload finished and is usable.
    pub fn is_ready(&self) -> bool {
        self.state.as_deref() == Some("done")
    }

    /// Whether the upload failed.
    pub fn is_failed(&self) -> bool {
        self.state.as_deref() == Some("failed")
    }

    /// Whether the upload is still being processed.
    pub fn is_processing(&self) -> bool {
        self.state.as_deref() == Some("processing")
    }
}

/// Default `wait_ready` timeout, matching the Python SDK.
const WAIT_READY_DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);

/// Minimal extension-based content-type guess for common file types; anything
/// unrecognized is `application/octet-stream` (the Python SDK uses
/// `mimetypes.guess_type`).
fn guess_content_type(filename: &str) -> String {
    let lower = filename.to_ascii_lowercase();
    let known = [
        (".png", "image/png"),
        (".jpg", "image/jpeg"),
        (".jpeg", "image/jpeg"),
        (".gif", "image/gif"),
        (".webp", "image/webp"),
        (".svg", "image/svg+xml"),
        (".mp4", "video/mp4"),
        (".webm", "video/webm"),
        (".mov", "video/quicktime"),
        (".mp3", "audio/mpeg"),
        (".wav", "audio/wav"),
        (".flac", "audio/flac"),
        (".ogg", "audio/ogg"),
        (".json", "application/json"),
        (".txt", "text/plain"),
        (".md", "text/markdown"),
        (".pdf", "application/pdf"),
        (".zip", "application/zip"),
    ];
    known
        .iter()
        .find(|(extension, _)| lower.ends_with(extension))
        .map(|(_, content_type)| (*content_type).to_owned())
        .unwrap_or_else(|| "application/octet-stream".to_owned())
}

/// Blocking client for the files product API, obtained through
/// [`HyperCliClient::files`].
pub struct FilesClient<'a> {
    pub(crate) client: &'a HyperCliClient,
}

impl FilesClient<'_> {
    /// Upload a local file to private account storage (30-day retention).
    pub fn upload(&self, file_path: impl AsRef<Path>) -> Result<File, HyperCliError> {
        let file_path = file_path.as_ref();
        let content = std::fs::read(file_path)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        let filename = file_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("file")
            .to_owned();
        let content_type = guess_content_type(&filename);
        self.upload_bytes(&content, &filename, &content_type)
    }

    /// Upload file bytes directly (`POST {product}/api/files/multi`, field
    /// `file`).
    pub fn upload_bytes(
        &self,
        content: &[u8],
        filename: &str,
        content_type: &str,
    ) -> Result<File, HyperCliError> {
        let url = self.client.product_endpoint("api/files/multi");
        let part = reqwest::blocking::multipart::Part::bytes(content.to_vec())
            .file_name(filename.to_owned());
        let part = match part.mime_str(content_type) {
            Ok(part) => part,
            Err(error) => return Err(HyperCliError::InvalidResponse(error.to_string())),
        };
        let form = reqwest::blocking::multipart::Form::new().part("file", part);
        self.client.send_json(
            "files.upload",
            "POST",
            &url,
            Some(json!({
                "filename": filename,
                "content_type": content_type,
                "size": content.len(),
                "content": "<omitted>",
            })),
            self.client
                .http
                .post(&url)
                .bearer_auth(self.client.api_key.expose_secret())
                .multipart(form),
        )
    }

    /// Upload a file from a URL (async backend processing; returns
    /// `state: "processing"` immediately — poll with [`Self::wait_ready`]).
    pub fn upload_url(&self, url: &str, path: Option<&str>) -> Result<File, HyperCliError> {
        let endpoint = self.client.product_endpoint("api/files/url");
        let mut payload = json!({ "url": url });
        if let Some(path) = path {
            payload["path"] = json!(path);
        }
        self.client.send_json(
            "files.upload_url",
            "POST",
            &endpoint,
            None,
            self.client
                .http
                .post(&endpoint)
                .bearer_auth(self.client.api_key.expose_secret())
                .json(&payload),
        )
    }

    /// Upload base64-encoded data (async backend processing).
    pub fn upload_b64(
        &self,
        data: &str,
        filename: &str,
        content_type: Option<&str>,
        path: Option<&str>,
    ) -> Result<File, HyperCliError> {
        let endpoint = self.client.product_endpoint("api/files/b64");
        let mut payload = json!({ "data": data, "filename": filename });
        if let Some(content_type) = content_type {
            payload["content_type"] = json!(content_type);
        }
        if let Some(path) = path {
            payload["path"] = json!(path);
        }
        self.client.send_json(
            "files.upload_b64",
            "POST",
            &endpoint,
            None,
            self.client
                .http
                .post(&endpoint)
                .bearer_auth(self.client.api_key.expose_secret())
                .json(&payload),
        )
    }

    /// Get file metadata and URL.
    pub fn get(&self, file_id: &str) -> Result<File, HyperCliError> {
        let url = self
            .client
            .product_endpoint(&format!("api/files/{file_id}"));
        self.client.send_json(
            "files.get",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
        )
    }

    /// Return the temporary signed storage URL without following the redirect.
    /// Treat the returned URL as a bearer credential. Do not send account headers to storage.
    pub fn download_url(&self, file_id: &str) -> Result<SecretString, HyperCliError> {
        if file_id.trim().is_empty() || matches!(file_id, "." | "..") {
            return Err(HyperCliError::InvalidResponse("Invalid file ID".into()));
        }
        let id = crate::client::encode_path_key(file_id);
        let url = self
            .client
            .product_endpoint(&format!("api/files/{id}/download"));
        // The shared client disables redirects. Keep Location and the entire
        // response out of JSON decoding, HTTP traces and error chains.
        let response = self
            .client
            .send_with_retry(
                self.client
                    .http
                    .get(url)
                    .bearer_auth(self.client.api_key.expose_secret()),
            )
            .map_err(|_| HyperCliError::Transport("File download lookup failed".into()))?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Err(HyperCliError::Status(response.status()));
        }
        let invalid = || HyperCliError::InvalidResponse("Invalid storage download URL".into());
        let mut locations = response.headers().get_all(reqwest::header::LOCATION).iter();
        let location = locations
            .next()
            .and_then(|v| v.to_str().ok())
            .ok_or_else(invalid)?;
        let parsed = url::Url::parse(location).map_err(|_| invalid())?;
        if locations.next().is_some()
            || !matches!(parsed.scheme(), "http" | "https")
            || !location.split_once("://").is_some_and(|(scheme, rest)| {
                scheme.eq_ignore_ascii_case(parsed.scheme()) && !rest.starts_with('/')
            })
            || location.contains(['\\', ' ', '\t'])
            || !parsed.has_host()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(invalid());
        }
        Ok(SecretString::from(location.to_owned()))
    }

    /// Delete an uploaded file. Response shape is backend-owned
    /// (`{"status": "deleted", "id": "..."}`).
    pub fn delete(&self, file_id: &str) -> Result<Value, HyperCliError> {
        let url = self
            .client
            .product_endpoint(&format!("api/files/{file_id}"));
        self.client.send_json(
            "files.delete",
            "DELETE",
            &url,
            None,
            self.client
                .http
                .delete(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
        )
    }

    /// Wait for an async upload to become ready or fail.
    pub fn wait_ready(
        &self,
        file_id: &str,
        timeout: Option<Duration>,
        poll_interval: Option<Duration>,
    ) -> Result<File, HyperCliError> {
        let timeout = timeout.unwrap_or(WAIT_READY_DEFAULT_TIMEOUT);
        let poll_interval = poll_interval.unwrap_or_else(|| Duration::from_secs(1));
        let deadline = Instant::now() + timeout;
        loop {
            let file = self.get(file_id)?;
            if file.is_ready() {
                return Ok(file);
            }
            if file.is_failed() {
                return Err(HyperCliError::InvalidResponse(format!(
                    "File upload failed: {}",
                    file.error.unwrap_or_default()
                )));
            }
            if Instant::now() >= deadline {
                return Err(HyperCliError::Transport(format!(
                    "File {file_id} did not complete within {}s",
                    timeout.as_secs()
                )));
            }
            std::thread::sleep(poll_interval);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClientConfig;
    use mockito::{Matcher, Server};
    use secrecy::SecretString;
    use url::Url;

    fn client(server: &Server) -> HyperCliClient {
        HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn download_url_preserves_signature_without_following_or_tracing_it() {
        let mut server = Server::new();
        let trace = tempfile::NamedTempFile::new().unwrap();
        let sdk = HyperCliClient::with_http_builders(
            ClientConfig {
                api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
                api_key: SecretString::from("test-credential"),
                trace_file: Some(trace.path().to_owned()),
                timeout: None,
            },
            Url::parse(&format!("{}/prefix", server.url())).unwrap(),
            reqwest::blocking::Client::builder().redirect(reqwest::redirect::Policy::limited(5)),
            reqwest::Client::builder(),
        )
        .unwrap();
        let signed = format!("{}/blob?sig=private%2Bvalue&x=1", server.url());
        let target = server
            .mock("GET", "/blob?sig=private%2Bvalue&x=1")
            .expect(0)
            .create();
        for status in [301, 302, 303, 307, 308] {
            let redirect = server
                .mock("GET", "/prefix/api/files/a%2Fb%3Fc%23d/download")
                .match_header("authorization", "Bearer test-credential")
                .with_status(status)
                .with_header("location", &signed)
                .create();
            let url = sdk.files().download_url("a/b?c#d").unwrap();
            assert_eq!(url.expose_secret(), signed);
            assert!(!format!("{url:?}").contains("private"));
            redirect.assert();
        }
        target.assert();
        assert!(!std::fs::read_to_string(trace.path())
            .unwrap()
            .contains("private"));
    }

    #[test]
    fn download_url_refuses_bad_locations_and_omits_response_details() {
        let mut server = Server::new();
        let sdk = client(&server);
        for (status, location) in [
            (200, "https://example.invalid/private"),
            (403, "https://example.invalid/private"),
            (307, ""),
            (307, "/private"),
            (307, "file:///private"),
            (307, "https://user:private@example.invalid"),
            (307, "https:private"),
            (307, "https:///private"),
            (307, "https:private?url=https://example.invalid"),
        ] {
            let reply = server
                .mock("GET", "/api/files/f/download")
                .with_status(status)
                .with_header("location", location)
                .with_body("private")
                .create();
            let err = sdk.files().download_url("f").unwrap_err();
            assert!(!format!("{err:?} {err}").contains("private"));
            if status == 403 {
                assert_eq!(err.status().unwrap().as_u16(), 403);
            }
            reply.assert();
        }
        for id in ["", " ", ".", ".."] {
            assert!(sdk.files().download_url(id).is_err());
        }
    }

    #[test]
    fn metadata_round_trips_pending_and_ready_results() {
        let pending = json!({"state": "processing", "url": null, "filename": null,
            "content_type": null, "file_size": null});
        let file: File = serde_json::from_value(pending.clone()).unwrap();
        let serialized = serde_json::to_value(file).unwrap();
        for (key, expected) in pending.as_object().unwrap() {
            assert_eq!(&serialized[key], expected);
        }
        let ready = json!({"result_url": "legacy", "result_file_id": "f"});
        let render = crate::renders::Render::from_value(&ready).unwrap();
        assert_eq!(serde_json::to_value(render).unwrap()["result_file_id"], "f");
        let file: File = serde_json::from_value(json!({"url":"s3://raw", "file_size":0,
            "download_url":"https://storage.example/?sig=private", "expires_at":"2027-01-01"}))
        .unwrap();
        assert!(!format!("{file:?}").contains("private"));
        let serialized = serde_json::to_value(file).unwrap();
        assert_eq!(
            serialized["download_url"],
            "https://storage.example/?sig=private"
        );
        assert_eq!(serialized["expires_at"], "2027-01-01");
        assert_eq!(serialized["file_size"], 0);
    }

    #[test]
    fn upload_bytes_posts_multipart_with_file_field() {
        let mut server = Server::new();
        let upload = server
            .mock("POST", "/api/files/multi")
            .match_header("authorization", "Bearer test-credential")
            .match_header("content-type", Matcher::Regex("multipart/form-data".into()))
            .match_body(Matcher::AllOf(vec![
                Matcher::Regex("name=\"file\"".into()),
                Matcher::Regex("filename=\"image.png\"".into()),
                Matcher::Regex("some-bytes".into()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "file-1",
                    "filename": "image.png",
                    "content_type": "image/png",
                    "file_size": 10,
                    "url": "s3://bucket/file-1",
                    "state": "done"
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let client = client(&server);

        let file = client
            .files()
            .upload_bytes(b"some-bytes", "image.png", "image/png")
            .unwrap();

        assert_eq!(file.id, "file-1");
        assert!(file.is_ready());
        assert!(!file.is_processing());
        upload.assert();
    }

    #[test]
    fn upload_url_posts_url_and_optional_path() {
        let mut server = Server::new();
        let upload = server
            .mock("POST", "/api/files/url")
            .match_body(Matcher::Json(json!({
                "url": "https://example.com/image.png",
                "path": "renders"
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "file-2", "state": "processing"}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        let file = client
            .files()
            .upload_url("https://example.com/image.png", Some("renders"))
            .unwrap();

        assert_eq!(file.id, "file-2");
        assert!(file.is_processing());
        upload.assert();
    }

    #[test]
    fn wait_ready_polls_until_done() {
        let mut server = Server::new();
        let get = server
            .mock("GET", "/api/files/file-3")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"id": "file-3", "state": "done", "url": "s3://bucket/file-3"}).to_string(),
            )
            .expect(1)
            .create();
        let client = client(&server);

        let file = client
            .files()
            .wait_ready("file-3", None, Some(Duration::from_millis(1)))
            .unwrap();
        assert_eq!(file.url.as_deref(), Some("s3://bucket/file-3"));
        get.assert();
    }

    #[test]
    fn wait_ready_fails_fast_on_failed_uploads() {
        let mut server = Server::new();
        let get = server
            .mock("GET", "/api/files/file-4")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "file-4", "state": "failed", "error": "bad image"}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        let error = client
            .files()
            .wait_ready("file-4", None, Some(Duration::from_millis(1)))
            .unwrap_err();
        assert!(error.to_string().contains("bad image"));
        get.assert();
    }

    #[test]
    fn delete_returns_backend_payload() {
        let mut server = Server::new();
        let delete = server
            .mock("DELETE", "/api/files/file-5")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"status": "deleted", "id": "file-5"}).to_string())
            .expect(1)
            .create();
        let client = client(&server);

        let deleted = client.files().delete("file-5").unwrap();
        assert_eq!(deleted["status"], "deleted");
        delete.assert();
    }
}
