//! Voice REST surface: the two one-shot voice operations on the agents base
//! — clone (`POST /voice/clone`) returns synthesized audio bytes, and
//! transcribe (`POST /voice/transcribe`) posts one audio file and returns
//! the transcription (JSON row or plain text, mirrored from ts voice.ts and
//! the py helper surface). The TalkSession on `/ws/voice/transcribe` is
//! untouched; the streaming TTS session over `/ws/voice` is a separate
//! one-shot socket client (ts voice-session.ts, py voice_stream.py) kept
//! caller-owned like everything else in this crate.

use std::io::{Read, Write};
use std::time::Duration;

use base64::Engine as _;
use secrecy::ExposeSecret;

use crate::{HyperCliClient, HyperCliError};

/// Options for the one-shot voice clone.
pub struct VoiceCloneOptions<'clone_options> {
    /// Text to speak in the cloned voice.
    pub text: &'clone_options str,
    /// Reference audio for the voice clone (raw bytes).
    pub ref_audio: &'clone_options [u8],
    /// Optional transcript of the reference audio for higher fidelity.
    pub ref_text: Option<&'clone_options str>,
    /// Language tag for synthesis; defaults to the sibling SDKs' `auto`.
    pub language: Option<&'clone_options str>,
    /// Use only the x-vector embedding for the cloned voice; default true.
    pub x_vector_only: Option<bool>,
    /// Encoded output format; default `mp3` (the streaming session's PCM is
    /// a different surface).
    pub response_format: Option<&'clone_options str>,
}

/// Options for the one-shot transcription.
pub struct VoiceTranscribeOptions<'transcribe> {
    /// The raw audio bytes.
    pub audio: &'transcribe [u8],
    /// File name for the multipart part; defaults to `audio`.
    pub filename: Option<&'transcribe str>,
    /// Content type of the audio; defaults to `application/octet-stream`.
    pub content_type: Option<&'transcribe str>,
    pub language: Option<&'transcribe str>,
    pub model: Option<&'transcribe str>,
    pub response_format: Option<&'transcribe str>,
    pub prompt: Option<&'transcribe str>,
}

/// One transcription reply: `text` plus any backend-provided extra fields.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TranscriptionResult {
    pub text: String,
    /// Other backend-provided fields (model, duration, segments, ...),
    /// preserved verbatim.
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// One voice streaming chunk, delivered in order by the TTS socket.
#[derive(Clone, Debug, PartialEq)]
pub struct VoiceCloneChunk {
    pub request_id: String,
    pub index: u64,
    /// Total chunk count when the negotiation announced it (incremental PCM
    /// streams may leave the total unknown until done).
    pub total: Option<u64>,
    pub audio: Vec<u8>,
    pub final_chunk: bool,
    /// Announcement metadata (format, content type, sample rate, channels,
    /// sample format, bytes per sample), when the server sent it.
    pub metadata: serde_json::Map<String, serde_json::Value>,
}

/// Error type for the TTS streaming socket: server-reported failures carry
/// a code and a detail; local protocol failures carry "timeout" or
/// "protocol".
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("voice stream error {code}: {detail}")]
pub struct VoiceStreamError {
    pub code: String,
    pub detail: String,
}

/// Decode an audio row's text, or the whole reply for plain-text bodies.
fn transcription_from_response(
    body: Vec<u8>,
    content_type: Option<&str>,
) -> Result<TranscriptionResult, HyperCliError> {
    if content_type.is_some_and(|kind| kind.contains("application/json")) {
        let payload: serde_json::Value = serde_json::from_slice(&body)
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        let mut extra = payload
            .as_object()
            .cloned()
            .unwrap_or_default();
        let text = extra
            .get("text")
            .or_else(|| extra.get("transcript"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_owned();
        extra.remove("text");
        return Ok(TranscriptionResult { text, extra });
    }
    let text = String::from_utf8(body)
        .map_err(|_| HyperCliError::InvalidResponse("transcription body is not UTF-8".into()))?;
    Ok(TranscriptionResult { text, extra: serde_json::Map::new() })
}

fn encode_reference_audio(ref_audio: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(ref_audio)
}

/// A voice streaming risk guard: this connection speaks one request at a
/// time and owns its cancel best-effort when drops happen.
const VOICE_STREAM_DEFAULT_TIMEOUT: Duration = Duration::from_secs(300);

impl HyperCliClient {
    /// One-shot voice clone: synthesize `text` in the voice cloned from
    /// `ref_audio` (`POST /voice/clone`). Returns the encoded audio bytes.
    pub fn voice_clone(
        &self,
        options: &VoiceCloneOptions<'_>,
    ) -> Result<Vec<u8>, HyperCliError> {
        let mut body = serde_json::json!({
            "text": options.text,
            "ref_audio_base64": encode_reference_audio(options.ref_audio),
            "language": options.language.unwrap_or("auto"),
            "x_vector_only": options.x_vector_only.unwrap_or(true),
            "response_format": options.response_format.unwrap_or("mp3"),
        });
        if let Some(ref_text) = options.ref_text {
            body["ref_text"] = serde_json::json!(ref_text);
        }
        let url = self.endpoint("voice/clone");
        let response = self
            .http
            .post(&url)
            .bearer_auth(self.api_key.expose_secret())
            .json(&body)
            .send()
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        let status = response.status();
        if !status.is_success() {
            return Err(HyperCliError::Status(status));
        }
        let mut bytes = Vec::new();
        let mut response = response;
        response
            .read_to_end(&mut bytes)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        Ok(bytes)
    }

    /// One-shot transcription: post one audio file
    /// (`POST /voice/transcribe`) and return its text plus backend extras.
    pub fn voice_transcribe(
        &self,
        options: &VoiceTranscribeOptions<'_>,
    ) -> Result<TranscriptionResult, HyperCliError> {
        let file_name = options.filename.unwrap_or("audio");
        let content_type = options.content_type.unwrap_or("application/octet-stream");
        let mut audio_part =
            reqwest::blocking::multipart::Part::bytes(options.audio.to_vec())
                .file_name(file_name.to_owned());
        audio_part = audio_part
            .mime_str(content_type)
            .map_err(|_| HyperCliError::InvalidResponse("invalid audio content type".into()))?;
        let mut form = reqwest::blocking::multipart::Form::new().part("file", audio_part);
        for (name, value) in [
            ("language", options.language),
            ("model", options.model),
            ("response_format", options.response_format),
            ("prompt", options.prompt),
        ] {
            if let Some(value) = value {
                form = form.text(name, value.to_owned());
            }
        }
        let url = self.endpoint("voice/transcribe");
        let response = self
            .http
            .post(&url)
            .bearer_auth(self.api_key.expose_secret())
            .multipart(form)
            .send()
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        let status = response.status();
        if !status.is_success() {
            return Err(HyperCliError::Status(status));
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let mut bytes = Vec::new();
        let mut response = response;
        response
            .read_to_end(&mut bytes)
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        transcription_from_response(bytes, content_type.as_deref())
    }

    /// One-shot streaming TTS clone over `/ws/voice`: opens the socket,
    /// pushes the entire clone request, delivers ordered audio chunks to
    /// the handler until the server streams the final chunk, and then ends.
    /// One request per connection: reconnect via a new call. The held
    /// credential rides both the request-header family and the literal
    /// `?token=` query parameter to match the mixed-dial service.
    pub async fn voice_clone_stream<F>(
        &self,
        options: &VoiceCloneOptions<'_>,
        timeout: Option<Duration>,
        mut on_chunk: F,
    ) -> Result<(), VoiceStreamError>
    where
        F: FnMut(VoiceCloneChunk),
    {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::{handshake::client::generate_key, Message};

        let timeout = timeout.unwrap_or(VOICE_STREAM_DEFAULT_TIMEOUT);
        let credential = self.api_key.expose_secret();
        let mut ws_url = crate::agents_ws_url_from_product_base(self.api_base.as_str())
            .map_err(|error| VoiceStreamError {
                code: "invalid_url".to_owned(),
                detail: error.to_string(),
            })?;
        // The historic mixed-dial contract: literal query credential plus
        // the header, so whatever the peer checks is present.
        ws_url.set_path(&format!("{}voice", if ws_url.path().ends_with('/') { "" } else { "/" }));
        ws_url.query_pairs_mut().append_pair("token", credential);
        let mut request = tokio_tungstenite::tungstenite::http::Request::builder()
            .uri(ws_url.as_str());
        request = request.header("authorization", format!("Bearer {credential}"));
        let request = request
            .header("host", ws_url.authority())
            .header("sec-websocket-key", generate_key())
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13")
            .body(())
            .map_err(|error| VoiceStreamError {
                code: "invalid_request".to_owned(),
                detail: error.to_string(),
            })?;
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.map_err(|error| {
            VoiceStreamError {
                code: "transport".to_owned(),
                detail: error.to_string(),
            }
        })?;
        // Incremental PCM by default for chunked streams, exactly like the
        // sibling SDKs' automatic negotiation.
        let speak = serde_json::json!({
            "type": "speak",
            "request_id": "rs-clone-request",
            "op": "clone",
            "format": options.response_format.unwrap_or("pcm"),
            "chunks": true,
            "stream_mode": "incremental_pcm",
            "text": options.text,
            "ref_audio_base64": encode_reference_audio(options.ref_audio),
            "language": options.language.unwrap_or("auto"),
            "x_vector_only": options.x_vector_only.unwrap_or(true),
        });
        socket
            .send(Message::Text(speak.to_string().into()))
            .await
            .map_err(|error| VoiceStreamError {
                code: "transport".to_owned(),
                detail: error.to_string(),
            })?;
        let deadline = tokio::time::Instant::now() + timeout;
        let mut expected_seq: u64 = 0;
        let mut received = 0u64;
        let mut saw_final = false;
        let mut metadata = serde_json::Map::new();
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(VoiceStreamError {
                    code: "timeout".to_owned(),
                    detail: format!("voice stream timed out after {}s", timeout.as_secs()),
                });
            }
            let raw = match tokio::time::timeout(remaining, socket.next()).await {
                Err(_) => {
                    return Err(VoiceStreamError {
                        code: "timeout".to_owned(),
                        detail: format!("voice stream timed out after {}s", timeout.as_secs()),
                    });
                }
                Ok(Some(Ok(message))) => message,
                _ => {
                    return Err(VoiceStreamError {
                        code: "transport".to_owned(),
                        detail: "voice socket closed before the final chunk".to_owned(),
                    });
                }
            };
            match raw {
                Message::Binary(_) => {
                    return Err(VoiceStreamError {
                        code: "protocol".to_owned(),
                        detail: "Unexpected binary frame without audio header".to_owned(),
                    });
                }
                Message::Text(text) => {
                    let frame: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                        VoiceStreamError {
                            code: "protocol".to_owned(),
                            detail: "Expected JSON control frame".to_owned(),
                        }
                    })?;
                    let frame = match frame {
                        serde_json::Value::Object(frame) => frame,
                        _ => {
                            return Err(VoiceStreamError {
                                code: "protocol".to_owned(),
                                detail: "Expected JSON control frame".to_owned(),
                            });
                        }
                    };
                    let frame_type = frame
                        .get("type")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default();
                    match frame_type {
                        "start" => {
                            for key in [
                                "format",
                                "content_type",
                                "sample_rate",
                                "channels",
                                "sample_format",
                                "bytes_per_sample",
                            ] {
                                if let Some(value) = frame.get(key) {
                                    metadata.insert(key.to_owned(), value.clone());
                                }
                            }
                        }
                        "audio" => {
                            if saw_final {
                                return Err(VoiceStreamError {
                                    code: "protocol".to_owned(),
                                    detail: "Audio frame received after final chunk".to_owned(),
                                });
                            }
                            let seq = frame
                                .get("seq")
                                .and_then(serde_json::Value::as_u64)
                                .unwrap_or(u64::MAX);
                            if seq != expected_seq {
                                return Err(VoiceStreamError {
                                    code: "protocol".to_owned(),
                                    detail: format!(
                                        "Unexpected audio sequence: expected {expected_seq}, got {seq}"
                                    ),
                                });
                            }
                            let expected_bytes = frame
                                .get("bytes")
                                .and_then(serde_json::Value::as_u64)
                                .unwrap_or(u64::MAX);
                            let final_chunk = frame
                                .get("final")
                                .and_then(serde_json::Value::as_bool)
                                .unwrap_or(false);
                            let total = frame.get("total").and_then(serde_json::Value::as_u64);
                            let payload = match tokio::time::timeout(
                                deadline.saturating_duration_since(tokio::time::Instant::now()),
                                socket.next(),
                            )
                            .await
                            {
                                Ok(Some(Ok(Message::Binary(payload))))
                                    if payload.len() as u64 == expected_bytes =>
                                {
                                    payload
                                }
                                _ => {
                                    return Err(VoiceStreamError {
                                        code: "protocol".to_owned(),
                                        detail: format!(
                                            "Audio payload length mismatch: expected {expected_bytes}"
                                        ),
                                    });
                                }
                            };
                            expected_seq += 1;
                            received += 1;
                            saw_final = final_chunk;
                            on_chunk(VoiceCloneChunk {
                                request_id: "rs-clone-request".to_owned(),
                                index: seq,
                                total,
                                audio: payload.to_vec(),
                                final_chunk,
                                metadata: metadata.clone(),
                            });
                        }
                        "done" => {
                            let total_done = frame
                                .get("total_chunks")
                                .or_else(|| frame.get("chunks"))
                                .and_then(serde_json::Value::as_u64);
                            if total_done.is_some_and(|count| count != received) {
                                return Err(VoiceStreamError {
                                    code: "protocol".to_owned(),
                                    detail: format!(
                                        "Done chunk count mismatch: expected {received}, got {}",
                                        total_done.unwrap_or(0)
                                    ),
                                });
                            }
                            return Ok(());
                        }
                        "error" => {
                            return Err(VoiceStreamError {
                                code: frame
                                    .get("code")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or_default()
                                    .to_owned(),
                                detail: frame
                                    .get("detail")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or_default()
                                    .to_owned(),
                            });
                        }
                        unexpected => {
                            let _ = unexpected;
                        }
                    }
                }
                _ => {}
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClientConfig;
    use mockito::Server;
    use secrecy::SecretString;
    use serde_json::json;
    use std::sync::Arc;
    use url::Url;

    fn client(server: &Server) -> HyperCliClient {
        HyperCliClient::new(ClientConfig {
            api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
            api_key: SecretString::from("secret"),
            trace_file: None,
            timeout: None,
        })
        .unwrap()
    }

    #[test]
    fn clone_posts_the_reference_audio_and_returns_bytes() {
        let mut server = Server::new();
        let reference: Vec<u8> = (0..24).collect();
        let encoded = base64::engine::general_purpose::STANDARD.encode(&reference);
        let mock = server
            .mock("POST", "/agents/voice/clone")
            .match_header("authorization", "Bearer secret")
            .match_body(mockito::Matcher::Json(json!({
                "text": "Hello there.",
                "ref_audio_base64": encoded,
                "language": "en",
                "x_vector_only": false,
                "response_format": "mp3",
                "ref_text": "the reference words",
            })))
            .with_status(200)
            .with_header("content-type", "audio/mpeg")
            .with_body_from_fn(|body| body.write_all(b"ID3mp3-clone"))
            .expect(1)
            .create();
        let audio = client(&server)
            .voice_clone(&VoiceCloneOptions {
                text: "Hello there.",
                ref_audio: &reference,
                ref_text: Some("the reference words"),
                language: Some("en"),
                x_vector_only: Some(false),
                response_format: None,
            })
            .unwrap();
        assert_eq!(audio, b"ID3mp3-clone");
        mock.assert();
    }

    #[test]
    fn transcribe_decodes_json_rows_and_plain_text_bodies() {
        let mut json_server = Server::new();
        let transcribe = json_server
            .mock("POST", "/agents/voice/transcribe")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"text": "ship it", "model": "whisper-tts"}).to_string())
            .expect(1)
            .create();
        let result = client(&json_server)
            .voice_transcribe(&VoiceTranscribeOptions {
                audio: b"audio-blob".as_slice(),
                filename: None,
                content_type: None,
                language: None,
                model: None,
                response_format: None,
                prompt: None,
            })
            .unwrap();
        assert_eq!(result.text, "ship it");
        assert_eq!(result.extra["model"], "whisper-tts");
        transcribe.assert();

        let mut text_server = Server::new();
        let transcribe = text_server
            .mock("POST", "/agents/voice/transcribe")
            .with_status(200)
            .with_header("content-type", "text/plain")
            .with_body("plain words")
            .expect(1)
            .create();
        let result = client(&text_server)
            .voice_transcribe(&VoiceTranscribeOptions {
                audio: b"audio-blob".as_slice(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(result.text, "plain words");
        assert!(result.extra.is_empty());
        transcribe.assert();
    }

    impl Default for VoiceTranscribeOptions<'_> {
        fn default() -> Self {
            Self {
                audio: &[],
                filename: None,
                content_type: None,
                language: None,
                model: None,
                response_format: None,
                prompt: None,
            }
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn voice_clone_stream_negotiates_and_delivers_ordered_chunks() {
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::tungstenite::{
            handshake::server::{Request, Response},
            Message,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let observed = Arc::new(std::sync::Mutex::new(None::<(String, Option<String>)>));
        let observed_writer = Arc::clone(&observed);
        let server = tokio::spawn(async move {
            let connection = listener.accept().await.unwrap().0;
            let mut socket = tokio_tungstenite::accept_hdr_async(
                connection,
                move |request: &Request, response: Response| {
                    *observed_writer.lock().unwrap() = Some((
                        request.uri().to_string(),
                        request
                            .headers()
                            .get("authorization")
                            .and_then(|value| value.to_str().ok())
                            .map(str::to_owned),
                    ));
                    Ok::<_, tokio_tungstenite::tungstenite::http::Response<Option<String>>>(response)
                },
            )
            .await
            .unwrap();
            let speak: serde_json::Value = serde_json::from_str(
                socket.next().await.unwrap().unwrap().to_text().unwrap(),
            )
            .unwrap();
            assert_eq!(speak["type"], "speak");
            assert_eq!(speak["op"], "clone");
            assert_eq!(speak["stream_mode"], "incremental_pcm");
            assert_eq!(speak["language"], "auto");
            assert_eq!(speak["x_vector_only"], true);
            socket
                .send(Message::Text(
                    serde_json::json!({
                        "type": "start", "request_id": "rs-clone-request",
                        "stream_mode": "incremental_pcm", "format": "pcm",
                        "content_type": "audio/pcm", "sample_rate": 24000,
                        "channels": 1, "sample_format": "s16le", "bytes_per_sample": 2,
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            for (index, audio) in [b"alpha".as_slice(), b"beta".as_slice()].into_iter().enumerate() {
                socket
                    .send(Message::Text(
                        serde_json::json!({
                            "type": "audio", "request_id": "rs-clone-request",
                            "seq": index, "total": null, "bytes": audio.len(),
                            "final": index == 1,
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .unwrap();
                socket
                    .send(Message::Binary(Vec::from(audio).into()))
                    .await
                    .unwrap();
            }
            socket
                .send(Message::Text(
                    serde_json::json!({
                        "type": "done", "request_id": "rs-clone-request",
                        "total_chunks": 2,
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
        });

        let config = ClientConfig {
            api_base: Url::parse(&format!("http://{address}/agents")).unwrap(),
            api_key: SecretString::from("voice-secret"),
            trace_file: None,
            timeout: None,
        };
        let client = tokio::task::spawn_blocking(move || HyperCliClient::new(config).unwrap())
            .await
            .unwrap();
        let delivered = Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured = Arc::clone(&delivered);
        client
            .voice_clone_stream(
                &VoiceCloneOptions {
                    text: "Hello there.",
                    ref_audio: b"reference".as_slice(),
                    ref_text: None,
                    language: None,
                    x_vector_only: None,
                    response_format: None,
                },
                Some(Duration::from_secs(10)),
                move |chunk| captured.lock().unwrap().push(chunk),
            )
            .await
            .unwrap();
        server.abort();
        let (uri, authorization) = observed.lock().unwrap().clone().unwrap();
        assert_eq!(authorization.as_deref(), Some("Bearer voice-secret"));
        let query = uri.rsplit_once('?').map(|(_, query)| query).unwrap_or_default();
        assert!(
            query.contains("token=voice-secret"),
            "the historic mixed-dial query credential must ride the URL: {uri}"
        );
        let delivered = delivered.lock().unwrap();
        assert_eq!(delivered.len(), 2);
        assert_eq!(delivered[0].audio, b"alpha");
        assert_eq!(delivered[0].metadata["sample_rate"], 24000);
        assert!(delivered[1].final_chunk);
        assert_eq!(delivered[1].total, None);
    }
}
