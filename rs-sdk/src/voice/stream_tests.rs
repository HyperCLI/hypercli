use super::*;
use crate::ClientConfig;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    tungstenite::{
        handshake::server::{Request, Response},
        Message,
    },
    WebSocketStream,
};

async fn fixture() -> (TcpListener, HyperCliClient) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let client = HyperCliClient::new(ClientConfig {
        api_base: format!("http://{address}/prefix/agents").parse().unwrap(),
        api_key: "test+token".into(),
        trace_file: None,
        timeout: None,
    })
    .unwrap();
    (listener, client)
}

async fn peer(listener: TcpListener, path: &str) -> WebSocketStream<TcpStream> {
    let (stream, _) = listener.accept().await.unwrap();
    tokio_tungstenite::accept_hdr_async(
        stream,
        #[allow(clippy::result_large_err)]
        |req: &Request, response: Response| {
            assert_eq!(req.uri().path_and_query().unwrap().as_str(), path);
            assert_eq!(req.headers()["authorization"], "Bearer test+token");
            Ok(response)
        },
    )
    .await
    .unwrap()
}

fn control(value: Value) -> Message {
    Message::Text(value.to_string().into())
}

fn clone_options() -> VoiceCloneOptions<'static> {
    VoiceCloneOptions {
        text: "sample",
        ref_audio: &[0, 255],
        ref_text: None,
        language: None,
        x_vector_only: None,
        response_format: Some("mp3"),
    }
}

const CLONE: &str = "/prefix/ws/voice?token=test%2Btoken";
const STT: &str = "/prefix/ws/voice/transcribe?token=test%2Btoken";
const BUDGET: Option<Duration> = Some(Duration::from_secs(3));

#[tokio::test]
async fn both_handshakes_observe_the_existing_deadline() {
    for clone in [false, true] {
        let (listener, client) = fixture().await;
        // Keep the TCP listener open without completing the HTTP upgrade.
        let budget = Some(Duration::from_millis(150));
        let request = async {
            if clone {
                client
                    .voice_clone_stream(&clone_options(), budget, |_| {})
                    .await
                    .unwrap_err()
            } else {
                client
                    .voice_transcribe_stream(&VoiceTranscribeOptions::default(), budget, |_, _| {})
                    .await
                    .unwrap_err()
            }
        };
        let error = tokio::time::timeout(Duration::from_secs(2), request)
            .await
            .unwrap();
        assert_eq!(error.code, "timeout");
        drop(listener);
    }
}

#[tokio::test]
async fn encoded_clone_discards_foreign_pairs_without_advancing_our_stream() {
    let (listener, client) = fixture().await;
    let server = async {
        let mut ws = peer(listener, CLONE).await;
        let speak: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(speak["format"], "mp3");
        assert_eq!(speak["ref_audio_base64"], "AP8=");
        assert!(speak.get("stream_mode").is_none());
        for frame in [
            control(json!({"type":"start","format":"mp3"})),
            control(json!({"type":"start","request_id":"other","format":"wav"})),
            control(json!({"type":"audio","seq":0,"total":2,"bytes":2})),
            Message::Binary(vec![0, 255].into()),
            control(json!({"type":"audio","request_id":"other","seq":47,"bytes":3})),
            Message::Ping(vec![7].into()),
            Message::Binary(vec![1, 2, 3].into()),
            control(json!({"type":"done","request_id":"other"})),
            control(json!({"type":"error","request_id":"other"})),
            control(
                json!({"type":"audio","request_id":speak["request_id"],"seq":1,"total":2,"bytes":1,"final":true}),
            ),
            Message::Binary(vec![128].into()),
            control(json!({"type":"done","total_chunks":2})),
        ] {
            ws.send(frame).await.unwrap();
        }
    };
    let options = clone_options();
    let mut chunks = Vec::new();
    let ((), result) = tokio::join!(
        server,
        client.voice_clone_stream(&options, BUDGET, |chunk| chunks.push(chunk))
    );
    result.unwrap();
    assert_eq!(chunks.len(), 2);
    assert_eq!(chunks[0].audio, [0, 255]);
    assert_eq!(chunks[1].audio, [128]);
    assert_eq!(chunks[1].metadata["format"], "mp3");
}

#[tokio::test]
async fn wrong_pairing_never_delivers_audio() {
    for (id, payload) in [
        ("other", control(json!({"type":"done"}))),
        ("", Message::Binary(vec![1].into())),
    ] {
        let (listener, client) = fixture().await;
        let server = async {
            let mut ws = peer(listener, CLONE).await;
            ws.next().await.unwrap().unwrap();
            ws.send(control(
                json!({"type":"audio","request_id":id,"seq":0,"bytes":2}),
            ))
            .await
            .unwrap();
            ws.send(payload).await.unwrap();
        };
        let options = clone_options();
        let ((), result) = tokio::join!(
            server,
            client.voice_clone_stream(&options, BUDGET, |_| panic!("unexpected audio"))
        );
        assert_eq!(result.unwrap_err().code, "protocol");
    }
}

#[tokio::test]
async fn encoded_transcription_uses_one_unbound_binary_and_commit() {
    let (listener, client) = fixture().await;
    let server = async {
        let mut ws = peer(listener, &format!("{STT}&language=en+US")).await;
        ws.send(control(json!({"event":"ready"}))).await.unwrap();
        assert_eq!(
            ws.next().await.unwrap().unwrap(),
            Message::Binary(vec![0, 128, 255].into())
        );
        assert_eq!(
            ws.next().await.unwrap().unwrap(),
            control(json!({"event":"commit"}))
        );
        for frame in [
            json!({"event":"ack","bytes":3}),
            json!({"event":"transcript.delta","text":"old","delta":"ol"}),
            json!({"type":"transcript.delta","text":"older"}),
            json!({"event":"transcript.final","text":"correct","language":"en"}),
        ] {
            ws.send(control(frame)).await.unwrap();
        }
        assert!(matches!(ws.next().await, Some(Ok(Message::Close(_)))));
    };
    let mut seen = Vec::new();
    let options = VoiceTranscribeOptions {
        audio: &[0, 128, 255],
        language: Some("en US"),
        ..Default::default()
    };
    let ((), result) = tokio::join!(
        server,
        client.voice_transcribe_stream(&options, BUDGET, |delta, text| seen
            .push(format!("{delta}:{text}")))
    );
    let result = result.unwrap();
    assert_eq!(seen, ["ol:old", ":older"]);
    assert_eq!(result.text, "correct");
    assert_eq!(result.extra["language"], "en");
}

#[tokio::test]
async fn pre_ready_refusal_and_incomplete_transcriptions_fail() {
    for (ready, frame, code) in [
        (
            false,
            json!({"type":"error","code":"403","detail":"refused"}),
            "403",
        ),
        (true, json!({"event":"error","error":"bad audio"}), "server"),
        (
            true,
            json!({"event":"transcript.delta","text":"draft"}),
            "transport",
        ),
        (true, json!({"event":"transcript.final"}), "protocol"),
    ] {
        let (listener, client) = fixture().await;
        let server = async {
            let mut ws = peer(listener, STT).await;
            if ready {
                ws.send(control(json!({"type":"ready"}))).await.unwrap();
                ws.next().await.unwrap().unwrap();
                ws.next().await.unwrap().unwrap();
            }
            ws.send(control(frame)).await.unwrap();
            if !ready {
                assert!(matches!(ws.next().await, Some(Ok(Message::Close(_)))));
            }
        };
        let options = VoiceTranscribeOptions::default();
        let ((), result) = tokio::join!(
            server,
            client.voice_transcribe_stream(&options, BUDGET, |_, _| {})
        );
        assert_eq!(result.unwrap_err().code, code);
    }
}

#[test]
fn malformed_rest_response_is_distinct_from_silence() {
    let parse = |value: Value| {
        transcription_from_response(value.to_string().into_bytes(), Some("application/json"))
    };
    assert!(parse(json!({})).is_err());
    assert!(parse(json!({"text":true})).is_err());
    assert_eq!(parse(json!({"text":""})).unwrap().text, "");
    assert_eq!(
        parse(json!({"text":null,"transcript":"fallback"}))
            .unwrap()
            .text,
        "fallback"
    );
}

#[tokio::test]
async fn pending_payload_and_missing_stt_terminals_time_out() {
    let budget = Some(Duration::from_millis(250));
    for (path, ready) in [(CLONE, false), (STT, false), (STT, true)] {
        let (listener, client) = fixture().await;
        let server = async {
            let mut ws = peer(listener, path).await;
            if path == CLONE {
                ws.next().await.unwrap().unwrap();
                ws.send(control(json!({"type":"audio","seq":0,"bytes":2})))
                    .await
                    .unwrap();
            } else if ready {
                ws.send(control(json!({"event":"ready"}))).await.unwrap();
                ws.next().await.unwrap().unwrap();
                ws.next().await.unwrap().unwrap();
                ws.send(control(json!({"event":"ack","bytes":2})))
                    .await
                    .unwrap();
            }
            // Wait for the caller to finish. No cancel or retransmission.
            let end = tokio::time::timeout(Duration::from_secs(3), ws.next())
                .await
                .unwrap();
            assert!(!matches!(
                end,
                Some(Ok(Message::Text(_) | Message::Binary(_)))
            ));
        };
        let request = async {
            if path == CLONE {
                client
                    .voice_clone_stream(&clone_options(), budget, |_| panic!("incomplete pair"))
                    .await
                    .unwrap_err()
            } else {
                let options = VoiceTranscribeOptions {
                    audio: &[0, 255],
                    ..Default::default()
                };
                client
                    .voice_transcribe_stream(&options, budget, |_, _| {})
                    .await
                    .unwrap_err()
            }
        };
        let ((), error) = tokio::join!(server, request);
        assert_eq!(error.code, "timeout");
    }
}
