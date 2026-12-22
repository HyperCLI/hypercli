use super::{
    socket::{self, failure},
    HyperCliClient, TranscriptionResult, VoiceStreamError, VoiceTranscribeOptions,
    VOICE_STREAM_DEFAULT_TIMEOUT,
};
use futures_util::SinkExt;
use serde_json::{Map, Value};
use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    time::{timeout_at, Instant},
};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

impl HyperCliClient {
    /// Upload one encoded utterance over protocol 1. The callback receives
    /// incremental delta and cumulative text, respectively; only the returned
    /// final transcript is authoritative. Readiness and results have separate
    /// timeout budgets, as in the TypeScript file transcription session.
    pub async fn voice_transcribe_stream(
        &self,
        options: &VoiceTranscribeOptions<'_>,
        timeout: Option<Duration>,
        mut on_delta: impl FnMut(&str, &str),
    ) -> Result<TranscriptionResult, VoiceStreamError> {
        let budget = timeout.unwrap_or(VOICE_STREAM_DEFAULT_TIMEOUT);
        let ready_by = Instant::now() + budget;
        let ws = socket::connect(
            self,
            "voice/transcribe",
            &[
                ("language", options.language),
                ("model", options.model),
                ("response_format", options.response_format),
                ("prompt", options.prompt),
            ],
            ready_by,
        )
        .await?;
        session(ws, options.audio, ready_by, budget, &mut on_delta).await
    }
}

async fn session<S: AsyncRead + AsyncWrite + Unpin>(
    mut ws: WebSocketStream<S>,
    audio: &[u8],
    mut deadline: Instant,
    budget: Duration,
    on_delta: &mut impl FnMut(&str, &str),
) -> Result<TranscriptionResult, VoiceStreamError> {
    let result = transcribe(&mut ws, audio, &mut deadline, budget, on_delta).await;
    // Closing gets only the unused part of the current phase. Preserve the
    // terminal result (or original error) even when the close cannot flush.
    let _ = timeout_at(deadline, ws.close(None)).await;
    result
}

async fn transcribe<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
    audio: &[u8],
    deadline: &mut Instant,
    budget: Duration,
    on_delta: &mut impl FnMut(&str, &str),
) -> Result<TranscriptionResult, VoiceStreamError> {
    let mut committed = false;
    loop {
        let Message::Text(raw) = socket::next(ws, *deadline).await? else {
            return Err(failure("protocol", "expected transcription control"));
        };
        let mut message: Map<String, Value> = serde_json::from_str(&raw)
            .map_err(|_| failure("protocol", "invalid transcription control"))?;
        let field = |key: &str| message.get(key).and_then(Value::as_str);
        match field("type").or_else(|| field("event")) {
            Some("error") => {
                return Err(failure(
                    field("code").unwrap_or("server"),
                    field("detail")
                        .or_else(|| field("error"))
                        .or_else(|| field("message"))
                        .unwrap_or("transcription failed"),
                ));
            }
            Some("ready") if !committed => {
                *deadline = Instant::now() + budget;
                timeout_at(*deadline, async {
                    ws.send(Message::Binary(audio.to_vec().into())).await?;
                    ws.send(Message::Text(r#"{"event":"commit"}"#.into())).await
                })
                .await
                .map_err(|_| socket::timed_out())?
                .map_err(|_| socket::disconnected())?;
                committed = true;
            }
            Some("transcript.delta") if committed => {
                on_delta(
                    field("delta").unwrap_or_default(),
                    field("text").unwrap_or_default(),
                );
            }
            Some("transcript.final") if committed => {
                let Some(Value::String(text)) = message.remove("text") else {
                    return Err(failure("protocol", "missing final transcript text"));
                };
                message.remove("event");
                message.remove("type");
                return Ok(TranscriptionResult {
                    text,
                    extra: message,
                });
            }
            // Legacy acknowledgements and unrelated notices are nonterminal.
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::protocol::Role;

    #[tokio::test(start_paused = true)]
    async fn blocked_audio_commit_and_close_share_one_result_deadline() {
        // A short masked frame adds six bytes. The 64-byte client buffer
        // stalls respectively inside audio, inside commit, and at close.
        let commit = r#"{"event":"commit"}"#;
        let exact = 64 - 6 - commit.len() - 6;
        for size in [64, exact + 1, exact] {
            let (client, server) = tokio::io::duplex(64);
            let ws = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
            let mut peer = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
            peer.send(Message::Text(r#"{"event":"ready"}"#.into()))
                .await
                .unwrap();
            if size == exact {
                peer.send(Message::Text(
                    r#"{"event":"transcript.final","text":"ok"}"#.into(),
                ))
                .await
                .unwrap();
            }
            let start = Instant::now();
            let budget = Duration::from_secs(1);
            let result = tokio::time::timeout(
                budget * 3,
                session(ws, &vec![0; size], start + budget, budget, &mut |_, _| {}),
            )
            .await
            .unwrap();
            assert!((budget..budget * 2).contains(&(Instant::now() - start)));
            if size == exact {
                assert_eq!(result.unwrap().text, "ok");
            } else {
                assert_eq!(result.unwrap_err().code, "timeout");
            }
        }
    }
}
