//! One-shot product diagnostics. The authenticated upgrade is the entire
//! request. Never attach an ACP client or read session metadata for a dump.
use crate::{session_observer::observer_request, HyperCliClient, HyperCliError};
use futures_util::StreamExt;
use secrecy::ExposeSecret;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::{http::HeaderValue, protocol::WebSocketConfig, Message};

const MAX_EVENTS: usize = 512;
const MAX_MESSAGE: usize = 128 * 1024;

const KINDS: [&str; 6] = [
    "agent_message_chunk",
    "user_message_chunk",
    "tool_call",
    "tool_call_update",
    "agent_thought_chunk",
    "other",
];

const ROOM_PHASES: &[&str] = &[
    "room_opening_default",
    "room_opening_custom",
    "room_opening_unarmed",
    "room_opening_handoff",
    "room_opening_end_turn",
    "room_opening_refusal",
    "room_opening_cancelled",
    "room_opening_max_tokens",
    "room_opening_max_turn_requests",
    "room_opening_rpc_error",
    "room_opening_malformed",
    "room_opening_unavailable",
    "room_revalidated",
    "room_revalidation_failed",
    "room_prompt_handoff",
    "room_prompt_end_turn",
    "room_prompt_refusal",
    "room_prompt_cancelled",
    "room_prompt_max_tokens",
    "room_prompt_max_turn_requests",
    "room_prompt_rpc_error",
    "room_prompt_malformed",
    "room_prompt_unavailable",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Event {
    kind: String,
    bytes: u64,
    elapsed_ms: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply<'a> {
    #[serde(rename = "type")]
    tag: String,
    status: String,
    truncated: bool,
    #[serde(borrow)]
    events: Vec<&'a serde_json::value::RawValue>,
}

fn invalid() -> HyperCliError {
    HyperCliError::InvalidResponse("Invalid session diagnostic response".into())
}

fn report(text: &str, elapsed: Duration, room: bool) -> Result<Value, HyperCliError> {
    if !text.trim_start().starts_with('{') {
        return Err(invalid());
    }
    let Reply {
        tag,
        status,
        truncated,
        events,
    } = serde_json::from_str(text).map_err(|_| invalid())?;
    if tag != "sessionDumpResult"
        || !matches!(status.as_str(), "observed" | "unavailable")
        || events.len() > MAX_EVENTS
        || (status == "unavailable" && (truncated || !events.is_empty()))
    {
        return Err(invalid());
    }
    let mut counts = BTreeMap::new();
    let mut ordered = Vec::with_capacity(events.len());
    let mut last = 0;
    for raw in events {
        // Serde also accepts positional arrays for structs; require named fields.
        if !raw.get().starts_with('{') {
            return Err(invalid());
        }
        let event: Event = serde_json::from_str(raw.get()).map_err(|_| invalid())?;
        if event.elapsed_ms < last || event.elapsed_ms >= 1 << 53 || event.bytes >= 1 << 53 {
            return Err(invalid());
        }
        last = event.elapsed_ms;
        let kind = KINDS
            .into_iter()
            .chain(
                ROOM_PHASES
                    .iter()
                    .copied()
                    .filter(|_| room && event.bytes == 0),
            )
            .find(|&k| k == event.kind)
            .ok_or_else(invalid)?;
        *counts.entry(kind).or_insert(0usize) += 1;
        ordered.push(json!({"event":kind,"bytes":event.bytes,"elapsed_ms":event.elapsed_ms}));
    }
    let evidence = if ordered.is_empty() {
        "no_evidence"
    } else {
        "observational"
    };
    Ok(json!({
        "status":status, "truncated":truncated, "complete":false,
        "evidence":evidence, "observational":true, "counts":counts,
        "events":ordered, "elapsed_ms":elapsed.as_millis()
    }))
}

impl HyperCliClient {
    /// Receive a bounded worker observation for one public Room child and agent.
    /// Missing observations never establish that the session history is empty.
    pub async fn dump_room_session(
        &self,
        session_id: &str,
        agent_id: &str,
    ) -> Result<Value, HyperCliError> {
        self.dump_session(session_id, agent_id, "room").await
    }

    /// Receive a bounded worker observation for one public DM and its agent.
    /// Neither method sends ACP requests or advances session read receipts.
    pub async fn dump_dm_session(
        &self,
        session_id: &str,
        agent_id: &str,
    ) -> Result<Value, HyperCliError> {
        self.dump_session(session_id, agent_id, "dm").await
    }

    async fn dump_session(
        &self,
        session: &str,
        agent: &str,
        mode: &str,
    ) -> Result<Value, HyperCliError> {
        for id in [session, agent] {
            if !uuid::Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id) {
                return Err(HyperCliError::InvalidResponse(
                    "Expected canonical session and agent UUIDs".into(),
                ));
            }
        }
        let mut url = crate::agents_ws_url_from_product_base(self.api_base.as_str())
            .map_err(|_| invalid())?;
        url.query_pairs_mut()
            .append_pair("agent_id", agent)
            .append_pair("session_dump", session)
            .append_pair("dump_mode", mode);
        let mut request =
            observer_request(&url, self.api_key.expose_secret()).map_err(|_| invalid())?;
        if mode == "room" {
            request.headers_mut().insert(
                "x-hypercli-session-dump-room-phases",
                HeaderValue::from_static("1"),
            );
        }
        let config = WebSocketConfig::default()
            .max_frame_size(Some(MAX_MESSAGE))
            .max_message_size(Some(MAX_MESSAGE));
        let start = Instant::now();
        timeout(Duration::from_secs(10), async {
            let (mut socket, _) =
                tokio_tungstenite::connect_async_with_config(request, Some(config), false)
                    .await
                    .map_err(|_| {
                        HyperCliError::Transport("Session diagnostic connection failed".into())
                    })?;
            match socket.next().await {
                Some(Ok(Message::Text(text))) => report(&text, start.elapsed(), mode == "room"),
                _ => Err(invalid()),
            }
        })
        .await
        .map_err(|_| HyperCliError::Transport("Session diagnostic timed out".into()))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

    #[test]
    fn room_only_accepts_fixed_zero_byte_phases() {
        for kind in ROOM_PHASES {
            let mut wire = reply(json!([{"kind":kind,"bytes":0,"elapsed_ms":1}]));
            let read = |v: &Value| report(&v.to_string(), Duration::ZERO, true);
            assert_eq!(read(&wire).unwrap()["events"][0]["event"], *kind);
            assert!(report(&wire.to_string(), Duration::ZERO, false).is_err());
            wire["events"][0]["bytes"] = json!(1);
            assert!(read(&wire).is_err());
        }
        let wire = reply(json!([{"kind":"room_prompt_secret","bytes":0,"elapsed_ms":1}]));
        assert!(report(&wire.to_string(), Duration::ZERO, true).is_err());
    }

    const SESSION: &str = "11111111-1234-4321-8181-111111111111";
    const AGENT: &str = "22222222-1234-4321-8181-222222222222";

    fn reply(events: Value) -> Value {
        json!({"type":"sessionDumpResult","status":"observed","truncated":false,"events":events})
    }

    #[test]
    fn ordered_bounded_worker_observations() {
        let events: Vec<_> = (0..MAX_EVENTS)
            .map(|i| json!({"kind":KINDS[i%6],"bytes":i,"elapsed_ms":i*2}))
            .collect();
        let mut wire = reply(json!(events));
        wire["truncated"] = json!(true);
        let result = report(&wire.to_string(), Duration::from_millis(3), false).unwrap();
        assert_eq!(
            result["events"][5],
            json!({"event":"other","bytes":5,"elapsed_ms":10})
        );
        assert_eq!(result["counts"]["agent_message_chunk"], 86);
        assert_eq!(result["elapsed_ms"], 3);
        assert_eq!(result["truncated"], true);
        assert_eq!(result["complete"], false);
        assert_eq!(result["evidence"], "observational");
        wire["events"]
            .as_array_mut()
            .unwrap()
            .push(events.last().unwrap().clone());
        assert!(report(&wire.to_string(), Duration::ZERO, false).is_err());
    }

    #[test]
    fn missing_observations_never_claim_empty_history() {
        for status in ["observed", "unavailable"] {
            let mut wire = reply(json!([]));
            wire["status"] = json!(status);
            let result = report(&wire.to_string(), Duration::ZERO, false).unwrap();
            assert_eq!(result["status"], status);
            assert_eq!(result["evidence"], "no_evidence");
            assert_eq!(result["complete"], false);
        }
    }

    #[test]
    fn invalid_or_content_bearing_frames_are_rejected_without_echo() {
        let event = json!({"kind":"tool_call","bytes":1,"elapsed_ms":2});
        let mut bad = vec![
            reply(json!([["tool_call", 1, 2]])),
            reply(json!([event,{"kind":"other","bytes":0,"elapsed_ms":1}])),
        ];
        for (key, value) in [
            ("type", json!("sessionDumpEvent")),
            ("status", json!("secret")),
            ("status", json!("unavailable")),
            ("truncated", json!(0)),
            ("text", json!("secret")),
        ] {
            let mut wire = reply(json!([event]));
            wire[key] = value;
            bad.push(wire);
        }
        for (key, value) in [
            ("kind", json!("secret")),
            ("bytes", json!(-1)),
            ("bytes", json!(1u64 << 53)),
            ("elapsed_ms", json!(1u64 << 53)),
            ("bytes", json!(1.5)),
            ("elapsed_ms", json!("secret")),
            ("sessionId", json!("secret")),
        ] {
            let mut item = event.clone();
            item[key] = value;
            bad.push(reply(json!([item])));
        }
        for wire in bad {
            let err = report(&wire.to_string(), Duration::ZERO, false).unwrap_err();
            assert!(!err.to_string().contains("secret"));
        }
    }

    #[test]
    fn both_methods_only_upgrade_and_receive_once() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let listener = runtime
            .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
            .unwrap();
        let base =
            url::Url::parse(&format!("http://{}/agents", listener.local_addr().unwrap())).unwrap();
        let client = HyperCliClient::new_with_product_api_base(
            crate::ClientConfig {
                api_base: base.clone(),
                api_key: "secret".into(),
                trace_file: None,
                timeout: None,
            },
            base,
        )
        .unwrap();
        runtime.block_on(async {
            assert!(client.dump_dm_session("alias", AGENT).await.is_err());
            assert!(client.dump_room_session(SESSION, "alias").await.is_err());
            for mode in ["room", "dm"] {
                let serve = async {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut socket = tokio_tungstenite::accept_hdr_async(
                        stream,
                        |req: &Request, res: Response| {
                            assert_eq!(req.headers()["authorization"], "Bearer secret");
                            assert_eq!(
                                req.headers()
                                    .get("x-hypercli-session-dump-room-phases")
                                    .map(|v| v.to_str().unwrap()),
                                (mode == "room").then_some("1")
                            );
                            assert_eq!(
                                req.uri().to_string(),
                                format!(
                                    "/ws?agent_id={AGENT}&session_dump={SESSION}&dump_mode={mode}"
                                )
                            );
                            Ok(res)
                        },
                    )
                    .await
                    .unwrap();
                    socket
                        .send(Message::text(reply(json!([])).to_string()))
                        .await
                        .unwrap();
                    assert!(!matches!(socket.next().await, Some(Ok(_))));
                };
                let receive = async {
                    let result = if mode == "room" {
                        client.dump_room_session(SESSION, AGENT).await
                    } else {
                        client.dump_dm_session(SESSION, AGENT).await
                    }
                    .unwrap();
                    assert_eq!(result["status"], "observed");
                    assert!(!result.to_string().contains("secret"));
                };
                tokio::join!(serve, receive);
            }
        });
    }
}
