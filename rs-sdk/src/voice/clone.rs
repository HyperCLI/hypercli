use super::{encode_reference_audio, socket, VoiceCloneOptions, VoiceStreamError};
use serde_json::{json, Map, Value};
use tokio_tungstenite::tungstenite::{Bytes, Message};

type Frame = Map<String, Value>;
pub(super) const REQUEST_ID: &str = "rs-clone-request";

pub(super) fn speak_request(options: &VoiceCloneOptions<'_>) -> Value {
    let format = options.response_format.unwrap_or("pcm");
    let mut request = json!({
        "type": "speak",
        "request_id": REQUEST_ID,
        "op": "clone",
        "format": format,
        "chunks": true,
        "text": options.text,
        "ref_audio_base64": encode_reference_audio(options.ref_audio),
        "language": options.language.unwrap_or("auto"),
        "x_vector_only": options.x_vector_only.unwrap_or(true),
    });
    if format == "pcm" {
        request["stream_mode"] = json!("incremental_pcm");
    }
    request
}

pub(super) fn frame_type(frame: &Frame) -> &str {
    // Legacy controls may be untagged. Never apply another request's controls.
    if let Some(id) = frame.get("request_id") {
        if !id.is_null() && id != "" && id != REQUEST_ID {
            return "";
        }
    }
    frame
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
}

fn protocol(detail: impl Into<String>) -> VoiceStreamError {
    VoiceStreamError {
        code: "protocol".into(),
        detail: detail.into(),
    }
}

// Match the TS wire contract's Number.isSafeInteger for lengths and counts.
fn wire_size(value: &Value) -> Option<u64> {
    value.as_u64().filter(|&size| size < (1u64 << 53))
}

pub(super) fn length(frame: &Frame) -> Result<u64, VoiceStreamError> {
    frame
        .get("bytes")
        .and_then(wire_size)
        .ok_or_else(|| protocol("Audio header has invalid byte length"))
}

pub(super) async fn payload(
    socket: &mut socket::Socket,
    deadline: tokio::time::Instant,
    expected: u64,
) -> Result<Bytes, VoiceStreamError> {
    match socket::next(socket, deadline).await? {
        Message::Binary(bytes) if bytes.len() as u64 == expected => Ok(bytes),
        Message::Binary(_) => Err(protocol(format!(
            "Audio payload length mismatch: expected {expected}"
        ))),
        _ => Err(protocol("Expected binary audio payload after audio header")),
    }
}

#[derive(Default)]
pub(super) struct CloneResponse {
    received: u64,
    saw_final: bool,
    incremental: bool,
    unknown_total: bool,
    announced: Option<u64>,
}

pub(super) struct AudioHeader {
    pub seq: u64,
    pub bytes: u64,
    pub total: Option<u64>,
    pub final_chunk: bool,
}

impl CloneResponse {
    pub fn start(&mut self, request: &Value, frame: &Frame) {
        self.incremental = request["stream_mode"] == "incremental_pcm"
            && frame.get("stream_mode").and_then(Value::as_str) == Some("incremental_pcm")
            && frame.get("format").and_then(Value::as_str) == Some("pcm");
    }

    pub fn audio(&mut self, frame: &Frame) -> Result<AudioHeader, VoiceStreamError> {
        if self.saw_final {
            return Err(protocol("Audio frame received after final chunk"));
        }
        let seq = frame.get("seq").and_then(Value::as_u64).unwrap_or(u64::MAX);
        if seq != self.received {
            return Err(protocol(format!(
                "Unexpected audio sequence: expected {}, got {seq}",
                self.received
            )));
        }
        let bytes = length(frame)?;
        let final_chunk = frame.get("final").and_then(Value::as_bool).unwrap_or(false);
        let total = match frame.get("total") {
            None | Some(Value::Null) if self.incremental => None,
            Some(Value::Null) => return Err(protocol("Unknown audio total was not negotiated")),
            // Legacy single-chunk audio can omit the total.
            None if seq == 0 => Some(1),
            value => Some(
                value
                    .and_then(wire_size)
                    .filter(|&n| seq < n)
                    .ok_or_else(|| protocol(format!("Invalid audio total for sequence {seq}")))?,
            ),
        };
        if let Some(count) = total {
            if self.announced.is_some_and(|previous| previous != count)
                || (final_chunk && seq + 1 != count)
            {
                return Err(protocol("Inconsistent audio chunk count"));
            }
            self.announced = Some(count);
        }
        self.unknown_total |= total.is_none();
        self.received += 1;
        self.saw_final = final_chunk;
        Ok(AudioHeader {
            seq,
            bytes,
            total,
            final_chunk,
        })
    }

    pub fn done(&self, frame: &Frame) -> Result<(), VoiceStreamError> {
        if self.announced.is_some_and(|total| total != self.received) {
            return Err(protocol("Incomplete audio stream"));
        }
        if self.incremental && !frame.contains_key("total_chunks") {
            return Err(protocol("Incremental PCM requires exact DONE total_chunks"));
        }
        for key in ["total_chunks", "chunks"] {
            if let Some(value) = frame.get(key) {
                let count = wire_size(value).ok_or_else(|| protocol("Invalid done chunk count"))?;
                if count != self.received {
                    return Err(protocol(format!(
                        "Done chunk count mismatch: expected {}, got {count}",
                        self.received
                    )));
                }
            }
        }
        if self.received > 0 && !self.saw_final && !self.unknown_total {
            return Err(protocol("Done received before final audio chunk"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(format: Option<&str>) -> Value {
        speak_request(&VoiceCloneOptions {
            text: "hello",
            ref_audio: &[0, 255],
            ref_text: None,
            language: None,
            x_vector_only: None,
            response_format: format,
        })
    }

    fn frame(value: Value) -> Frame {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn encoded_requests_omit_pcm_mode() {
        for format in ["mp3", "wav"] {
            let speak = request(Some(format));
            assert_eq!(speak["format"], format);
            assert_eq!(speak["chunks"], true);
            assert!(speak.get("stream_mode").is_none());
        }
        for format in [None, Some("pcm")] {
            let speak = request(format);
            assert_eq!(speak["format"], "pcm");
            assert_eq!(speak["stream_mode"], "incremental_pcm");
        }
    }

    #[test]
    fn foreign_controls_are_ignored() {
        for kind in ["start", "audio", "error", "done"] {
            assert_eq!(
                frame_type(&frame(json!({"type":kind,"request_id":"other"}))),
                ""
            );
            for id in ["", REQUEST_ID] {
                assert_eq!(
                    frame_type(&frame(json!({"type":kind,"request_id":id}))),
                    kind
                );
            }
            assert_eq!(frame_type(&frame(json!({"type":kind}))), kind);
        }
    }

    #[test]
    fn unknown_total_requires_negotiated_pcm() {
        let audio = frame(json!({"seq":0,"bytes":2,"total":null}));
        for (format, start) in [
            (
                Some("mp3"),
                json!({"stream_mode":"incremental_pcm","format":"pcm"}),
            ),
            (None, json!({"format":"pcm"})),
            (
                None,
                json!({"stream_mode":"incremental_pcm","format":"mp3"}),
            ),
        ] {
            let mut response = CloneResponse::default();
            response.start(&request(format), &frame(start));
            assert!(response.audio(&audio).is_err());
        }
    }

    #[test]
    fn incremental_pcm_requires_exact_total_chunks() {
        let mut response = CloneResponse::default();
        response.start(
            &request(None),
            &frame(json!({"format":"pcm","stream_mode":"incremental_pcm"})),
        );
        assert_eq!(
            response
                .audio(&frame(json!({"seq":0,"bytes":2,"total":null})))
                .unwrap()
                .total,
            None
        );
        for done in [json!({}), json!({"chunks":1}), json!({"total_chunks":2})] {
            assert!(response.done(&frame(done)).is_err());
        }
        response.done(&frame(json!({"total_chunks":1}))).unwrap();
    }

    #[test]
    fn known_total_requires_final() {
        let mut response = CloneResponse::default();
        response
            .audio(&frame(json!({"seq":0,"bytes":2,"total":1})))
            .unwrap();
        assert!(response.done(&frame(json!({"total_chunks":1}))).is_err());
    }

    #[test]
    fn encoded_headers_cannot_change_total_or_finish_early() {
        let mut response = CloneResponse::default();
        assert!(response
            .audio(&frame(json!({"seq":0,"bytes":2,"total":2,"final":true})))
            .is_err());
        response
            .audio(&frame(json!({"seq":0,"bytes":2,"total":2})))
            .unwrap();
        assert!(response
            .audio(&frame(json!({"seq":1,"bytes":2,"total":3})))
            .is_err());
        assert!(response.done(&frame(json!({"total_chunks":1}))).is_err());
    }

    #[test]
    fn validate_both_done_counts() {
        let mut response = CloneResponse::default();
        let audio = frame(json!({"seq":0,"bytes":2,"total":1,"final":true}));
        response.audio(&audio).unwrap();
        assert!(response.audio(&audio).is_err());
        response.done(&frame(json!({"chunks":1}))).unwrap();
        for done in [
            json!({"total_chunks":1,"chunks":2}),
            json!({"chunks":"bad"}),
        ] {
            assert!(response.done(&frame(done)).is_err());
        }
    }

    #[test]
    fn header_sizes_must_be_safe_json_integers() {
        let unsafe_size = 1u64 << 53;
        for header in [
            json!({"seq":0,"bytes":unsafe_size,"total":1}),
            json!({"seq":0,"bytes":2,"total":unsafe_size}),
        ] {
            assert!(CloneResponse::default().audio(&frame(header)).is_err());
        }
    }

    #[test]
    fn reject_invalid_headers() {
        for header in [
            json!({"seq":0,"bytes":2,"total":0}),
            json!({"seq":0,"total":1}),
            json!({"seq":0,"bytes":-1,"total":1}),
            json!({"seq":1,"bytes":2,"total":2}),
            json!({"seq":0,"bytes":2,"total":"bad"}),
        ] {
            assert!(CloneResponse::default().audio(&frame(header)).is_err());
        }
    }
}
