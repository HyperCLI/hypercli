//! One-shot product observer for a single session's committed public messages,
//! on the platform `/ws` lane in `mode=observe` (`agents/backend/agents/
//! acp_ws.py`; docs/PROTOCOL.md). Vanilla ACP session observation without
//! native attachment: nothing here is an ACP method.
//!
//! Deliberately caller-owned like the rest of this crate: no reconnect, no
//! replay cursor, no lifecycle supervision. Room recovery uses product commands.

use std::time::Duration;

use futures_util::{future::FusedFuture, FutureExt, SinkExt, StreamExt};
use secrecy::ExposeSecret;
use serde_json::{json, Map, Value};
use tokio_tungstenite::tungstenite::Message;

use crate::room_sync::Observation;
use crate::sessions::{SessionMessage, SessionsClient};
use crate::HyperCliError;

/// Explicit authorization or policy rejections: terminal, not transport noise.
const SESSION_OBSERVER_REJECT_CLOSE_CODES: [u16; 3] = [1008, 4401, 4403];
const SESSION_OBSERVER_TIMEOUT: Duration = Duration::from_secs(10);

/// One event delivered to a session-observer handler.
#[derive(Clone, Debug, PartialEq)]
pub enum SessionObserverEvent {
    /// A committed public message row for the observed session, validated to
    /// the platform history contract (including its reaction metadata).
    Message(Box<SessionMessage>),
    /// Transient room presence hint; an empty actor list clears indicators.
    /// Presence is a wakeup, never read-receipt or turn-completion evidence.
    RoomActivity(Vec<SessionRoomActor>),
    /// Merge policy evidence by sequence within this child only.
    RoomEvents(Vec<crate::RoomEvent>),
    /// Legacy compatibility variant. Exact Room subscriptions report
    /// `RoomSessionChanged(RoomSessionChange::Roster)` instead.
    RoomRosterChanged,
    /// Registration-scoped invalidation; refresh only the affected projection.
    RoomSessionChanged(RoomSessionChange),
    /// A complete reaction snapshot, never a new transcript row.
    RoomReaction(Box<RoomChildReaction>),
    /// Clear all protected data for this child immediately.
    RoomRevoked,
}

/// Projection invalidated by an exact Room child registration.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoomSessionChange {
    Title,
    Meta,
    Settings,
    Permission,
    Roster,
    Access,
    Created,
}

/// Unlike an account tick, an exact child reaction also identifies a speech position.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomChildReaction {
    pub session_id: String,
    pub message_id: String,
    pub seq: u64,
    pub meta: crate::SessionMessageMeta,
}

impl RoomChildReaction {
    fn decode(frame: &Map<String, Value>) -> Option<Self> {
        let seq = frame.get("seq")?.as_u64()?;
        let id = frame.get("messageId")?.as_str()?;
        if frame.len() != 7 || !(1..(1 << 53)).contains(&seq) || id.trim().is_empty() {
            return None;
        }
        let meta = crate::session_message_meta_from_wire(frame.get("meta")?, false).ok()?;
        meta.reaction_updated_at.as_ref()?;
        Some(Self {
            session_id: frame.get("sessionId")?.as_str()?.to_owned(),
            message_id: id.to_owned(),
            seq,
            meta,
        })
    }

    /// Merge with history and account ticks at full UTC microsecond precision.
    pub fn apply_to(&self, row: &mut SessionMessage) -> bool {
        if row.session_id != self.session_id
            || row.seq != self.seq
            || row.message_id.as_deref() != Some(self.message_id.as_str())
            || row
                .meta
                .as_ref()
                .and_then(|m| m.reaction_updated_at.as_ref())
                >= self.meta.reaction_updated_at.as_ref()
        {
            return false;
        }
        row.meta = Some(self.meta.clone());
        true
    }
}

/// One room-activity presence hint actor.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRoomActor {
    /// `user` or `agent`, as observed.
    pub kind: String,
    /// Stable participant identity.
    pub id: String,
    /// Milliseconds this activity lease stays live from arrival.
    pub expires_in_ms: u64,
}

/// Private requests and withdrawals live only for this registration.
pub struct RoomPermissionChannel {
    /// Each request has a permissionId. Clear cards when this sender closes.
    pub events: tokio::sync::mpsc::UnboundedSender<Value>,
    /// Reply with (permissionId, selected optionId), or None to cancel.
    /// Dropping the response sender ends this opt-in subscription.
    pub responses: tokio::sync::mpsc::Receiver<(String, Option<String>)>,
}

/// Tuning and opt-ins for [`observe_session`].
#[derive(Default)]
pub struct SessionObserverOptions {
    /// Register for room presence and typing (the `roomActivity` subscribe
    /// opt-in). Absent keeps the subscription message-only.
    pub room_activity: bool,
    /// Best-effort typing updates forwarded as `roomTyping` frames for this
    /// registration; drop the sender to retire typing.
    pub typing: Option<tokio::sync::mpsc::Receiver<bool>>,
}

/// Connect the observer transport at `ws_url` (already carrying
/// `mode=observe`), run the correlated subscribe handshake, then deliver
/// events to `handler` until the transport ends, a terminal protocol failure
/// surfaces, or the future is dropped.
///
/// The credential rides the Authorization header like the sibling SDKs; the
/// message-history REST reads remain authoritative for gaps.
pub(crate) async fn observe_session<F>(
    ws_url: url::Url,
    client: &crate::HyperCliClient,
    session_id: &str,
    config: crate::RoomObserverOptions,
    observation: Observation,
    handler: F,
) -> Result<(), HyperCliError>
where
    F: FnMut(SessionObserverEvent, Option<Value>),
{
    let sync = observation != Observation::Legacy;
    let crate::RoomObserverOptions {
        presence: options,
        mut permissions,
        mut recent,
        mut goals,
        refresh,
    } = config;
    if session_id.is_empty() {
        return Err(HyperCliError::InvalidResponse(
            "sessionId is required".into(),
        ));
    }
    let request = observer_request(&ws_url, client.api_key.expose_secret())?;
    let (mut socket, _) = tokio::time::timeout(
        SESSION_OBSERVER_TIMEOUT,
        tokio_tungstenite::connect_async(request),
    )
    .await
    .map_err(|_| HyperCliError::Transport("Session observer connection timed out".into()))?
    .map_err(|error| match &error {
        tokio_tungstenite::tungstenite::Error::Http(response)
            if response.status() == reqwest::StatusCode::UNAUTHORIZED
                || response.status() == reqwest::StatusCode::FORBIDDEN =>
        {
            HyperCliError::InvalidResponse(format!(
                "Session observer authorization failed ({})",
                response.status()
            ))
        }
        _ => HyperCliError::Transport(error.to_string()),
    })?;

    // Handshake: ready, then one correlated subscribe/acknowledged exchange.
    let ready = socket_next(&mut socket).await;
    let Some(frame) = text_object(ready) else {
        return Err(HyperCliError::InvalidResponse(
            "Session observer did not send ready".into(),
        ));
    };
    if frame.get("type").and_then(Value::as_str) != Some("ready") {
        return Err(HyperCliError::InvalidResponse(
            "Session observer did not send ready".into(),
        ));
    }
    let mut wants_activity = options.room_activity || options.typing.is_some();
    let mut subscribe = json!({
        "type": "sessionSubscribe", "requestId": "1", "sessionId": session_id,
    });
    if wants_activity {
        subscribe["roomActivity"] = Value::Bool(true);
    }
    if goals.is_some() {
        subscribe["sessionGoal"] = Value::Bool(true);
    }
    if sync {
        subscribe["roomSync"] = json!(1);
        subscribe["roomChanges"] = json!(1);
    }
    if sync || recent.is_some() {
        subscribe["roomRecentActivity"] = Value::Bool(true);
    }
    if permissions.is_some() {
        subscribe["roomPermissions"] = Value::Bool(true);
    }
    if socket
        .send(Message::Text(subscribe.to_string().into()))
        .await
        .is_err()
    {
        return Err(HyperCliError::Transport(
            "Session observer subscription write failed".into(),
        ));
    }
    let Some(ack_message) = socket_next(&mut socket).await else {
        return Err(HyperCliError::InvalidResponse(
            "Invalid session subscription acknowledgement".into(),
        ));
    };
    let Some(ack) = text_object(Some(ack_message)) else {
        return Err(HyperCliError::InvalidResponse(
            "Invalid session observer frame".into(),
        ));
    };
    {
        let ack_type = ack.get("type").and_then(Value::as_str).unwrap_or("");
        if ack_type == "sessionSubscriptionError" {
            let correlated = ack.get("requestId").and_then(Value::as_str) == Some("1")
                && ack.get("sessionId").and_then(Value::as_str) == Some(session_id);
            send_unsubscribe(&mut socket, session_id).await;
            if !correlated {
                return Err(HyperCliError::InvalidResponse(
                    "Uncorrelated session subscription error".into(),
                ));
            }
            let detail = ack
                .get("message")
                .and_then(Value::as_str)
                .filter(|message| !message.trim().is_empty())
                .unwrap_or("Session subscription rejected");
            return Err(HyperCliError::InvalidResponse(detail.to_owned()));
        }
        if ack_type != "sessionSubscribed"
            || ack.get("requestId").and_then(Value::as_str) != Some("1")
            || ack.get("sessionId").and_then(Value::as_str) != Some(session_id)
        {
            return Err(HyperCliError::InvalidResponse(
                "Invalid session subscription acknowledgement".into(),
            ));
        }
        if sync
            && (ack.get("roomSync") != Some(&json!(1)) || ack.get("roomChanges") != Some(&json!(1)))
        {
            return Err(HyperCliError::InvalidResponse(
                "Room sync v1 unavailable: expected roomSync:1 and roomChanges:1".into(),
            ));
        }
        // Presence is only enabled when the server confirms the opt-in.
        let observed_activity = ack.get("roomActivity") == Some(&Value::Bool(true));
        wants_activity &= observed_activity;
        if ack.get("sessionGoal") != Some(&Value::Bool(true)) {
            goals = None;
        }
        if ack.get("roomRecentActivity") != Some(&Value::Bool(true)) {
            recent = None;
        }
        if ack.get("roomPermissions") != Some(&Value::Bool(true)) {
            permissions = None;
        }
    }

    observer_loop(
        socket,
        client.sessions(),
        session_id,
        Negotiated {
            presence: wants_activity,
            sync,
            window: match observation {
                Observation::Window(limit) => Some(limit),
                _ => None,
            },
            recent: (sync || recent.is_some())
                && ack.get("roomRecentActivity") == Some(&Value::Bool(true)),
        },
        crate::RoomObserverOptions {
            presence: options,
            permissions,
            recent,
            goals,
            refresh,
        },
        handler,
    )
    .await
}

pub(crate) type ObserverSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Negotiated {
    presence: bool,
    sync: bool,
    window: Option<u32>,
    recent: bool,
}

async fn observer_loop<F>(
    mut socket: ObserverSocket,
    sessions: SessionsClient<'_>,
    session_id: &str,
    negotiated: Negotiated,
    config: crate::RoomObserverOptions,
    mut handler: F,
) -> Result<(), HyperCliError>
where
    F: FnMut(SessionObserverEvent, Option<Value>),
{
    let crate::RoomObserverOptions {
        presence,
        mut permissions,
        recent,
        goals,
        mut refresh,
    } = config;
    let Negotiated {
        presence: wants_activity,
        sync,
        window,
        recent: turns,
    } = negotiated;
    let typing = presence.typing;
    let mut coverage = if sync {
        crate::room_sync::Coverage::new(recent.clone())
    } else {
        crate::room_sync::Coverage::default()
    };
    let mut compactions = std::collections::VecDeque::new();
    let mut recovery = None;
    let mut initial = true;
    let rooms = sessions.client.rooms();
    let revoke = |handler: &mut F| {
        if let Some(tx) = &goals {
            tx.send_replace(None);
        }
        handler(SessionObserverEvent::RoomRevoked, None);
    };
    // Without the confirmed activity opt-in, the typing registration is
    // retired (sender sends fail) and only message framing remains.
    let mut typing = wants_activity.then_some(typing).flatten();
    // Poll one read only for a negotiated goal subscription. Keep it in the
    // observer so slow reads never block the socket or outlive this call.
    let snapshot = async {
        if sync {
            rooms.get_session_goal(session_id).await
        } else {
            sessions.get_session_goal(session_id).await
        }
    }
    .fuse();
    tokio::pin!(snapshot);
    let mut goal_pushed = false;
    loop {
        if coverage.needs_recovery() && recovery.is_none() {
            recovery = Some(Box::pin(tokio::time::timeout(
                sessions.client.request_timeout,
                crate::room_sync::recover(
                    rooms,
                    session_id,
                    window,
                    initial,
                    coverage.begin_recovery()?,
                ),
            )));
        }
        let message = tokio::select! {
            trigger = async { refresh.as_mut().unwrap().recv().await }, if refresh.is_some() => {
                if trigger.is_some() {
                    coverage.dirty = true;
                } else {
                    refresh = None;
                }
                continue;
            }
            result = async { recovery.as_mut().unwrap().await }, if recovery.is_some() => {
                recovery = None;
                match result.map_err(|_| HyperCliError::Transport("Room recovery timed out".into()))? {
                    Ok(recovered) => {
                        coverage.apply(recovered, &mut handler)?;
                        initial = false;
                    }
                    Err(e) => {
                        if matches!(e.status().map(|s| s.as_u16()), Some(401 | 403 | 404)) {
                            revoke(&mut handler);
                        }
                        return Err(e);
                    }
                }
                continue;
            }
            result = &mut snapshot, if goals.is_some() && !snapshot.is_terminated() => {
                if let (Some(channel), Ok(state)) = (&goals, result) {
                    if !goal_pushed && state.session_id == session_id {
                        channel.send_replace(Some(state));
                    }
                }
                continue;
            }
            active = async { typing.as_mut().unwrap().recv().await }, if typing.is_some() => {
                if let Some(active) = active {
                    send_frame(&mut socket, json!({
                        "type": "roomTyping", "requestId": "1",
                        "sessionId": session_id, "active": active,
                    })).await;
                } else {
                    typing = None;
                }
                continue;
            }
            answer = async { permissions.as_mut().unwrap().responses.recv().await }, if permissions.is_some() => {
                if let Some((id, option)) = answer {
                    send_frame(&mut socket, json!({
                        "type": "roomPermissionResponse", "requestId": "1",
                        "sessionId": session_id, "permissionId": id, "optionId": option,
                    })).await;
                } else {
                    // A receiver without its responder must retire outstanding cards.
                    send_unsubscribe(&mut socket, session_id).await;
                    return Ok(());
                }
                continue;
            }
            message = socket.next() => match message {
                Some(Ok(message)) => message,
                Some(Err(_)) | None => return Ok(()),
            },
        };
        match message {
            Message::Ping(payload) => {
                let _ = socket.send(Message::Pong(payload)).await;
            }
            Message::Close(frame) => {
                let code = frame
                    .as_ref()
                    .map(|close| close.code.into())
                    .unwrap_or(1000u16);
                if SESSION_OBSERVER_REJECT_CLOSE_CODES.contains(&code) {
                    if sync {
                        revoke(&mut handler)
                    }
                    return Err(HyperCliError::InvalidResponse(format!(
                        "Session observer rejected connection ({code})"
                    )));
                }
                // The transport ended; the one-shot subscription simply ends.
                return Ok(());
            }
            Message::Text(text) => {
                let Ok(Value::Object(frame)) = serde_json::from_str::<Value>(&text) else {
                    // Unparseable text frames are a protocol failure on this
                    // observer (matching the sibling SDKs); the subscription
                    // exits with the failure surfaced.
                    send_unsubscribe(&mut socket, session_id).await;
                    return Err(HyperCliError::InvalidResponse(
                        "Invalid session observer frame".into(),
                    ));
                };
                let frame_type = frame.get("type").and_then(Value::as_str).unwrap_or("");
                if sync
                    && matches!(
                        frame_type,
                        "sessionMessage"
                            | "roomRecentActivity"
                            | "roomSyncGap"
                            | "roomSessionChanged"
                            | "roomReaction"
                    )
                {
                    if frame_type == "roomRecentActivity" && !turns {
                        continue;
                    }
                    if frame.get("requestId").and_then(Value::as_str) != Some("1")
                        || frame.get("sessionId").and_then(Value::as_str) != Some(session_id)
                    {
                        continue;
                    }
                    if frame_type == "roomSyncGap" {
                        if frame.get("reason").and_then(Value::as_str) == Some("revoked") {
                            revoke(&mut handler);
                            return Ok(());
                        }
                        coverage.dirty = true;
                        continue;
                    }
                    if !coverage.advance(frame.get("streamSeq").and_then(Value::as_u64)) {
                        continue;
                    }
                }
                match frame_type {
                    "roomSessionChanged" if sync => {
                        let change = frame
                            .get("change")
                            .filter(|kind| kind.is_string() && frame.len() == 5)
                            .and_then(|kind| serde::Deserialize::deserialize(kind).ok());
                        if let Some(change) = change {
                            handler(SessionObserverEvent::RoomSessionChanged(change), None);
                        } else {
                            coverage.dirty = true;
                        }
                    }
                    "roomReaction" if sync => {
                        if let Some(tick) = RoomChildReaction::decode(&frame) {
                            coverage.reaction(tick, &mut |event| handler(event, None));
                        } else {
                            coverage.dirty = true;
                        }
                    }
                    "sessionMessage" => match session_message_event(&frame, session_id) {
                        Ok(message) => {
                            if sync {
                                if !coverage.link(frame.get("previousMessageSeq"), message.seq) {
                                    continue;
                                }
                                let mut raw = window.and_then(|_| frame.get("message").cloned());
                                coverage.message(message, &mut |event| handler(event, raw.take()));
                            } else {
                                handler(SessionObserverEvent::Message(Box::new(message)), None)
                            }
                        }
                        Err(_) if sync => coverage.dirty = true,
                        Err(error) => {
                            send_unsubscribe(&mut socket, session_id).await;
                            return Err(error);
                        }
                    },
                    "roomPermissionRequest" | "roomPermissionWithdrawn" => {
                        if let Some(channel) = &permissions {
                            if frame.get("requestId").and_then(Value::as_str) == Some("1")
                                && frame.get("sessionId").and_then(Value::as_str)
                                    == Some(session_id)
                                && frame
                                    .get("permissionId")
                                    .and_then(Value::as_str)
                                    .is_some_and(|id| !id.is_empty())
                            {
                                if channel.events.send(Value::Object(frame)).is_err() {
                                    send_unsubscribe(&mut socket, session_id).await;
                                    return Ok(());
                                }
                            }
                        }
                    }
                    "sessionGoal" => {
                        if let Some(channel) = &goals {
                            if let Ok(state) =
                                serde_json::from_value::<crate::SessionGoal>(Value::Object(frame))
                            {
                                if state.session_id == session_id {
                                    goal_pushed = true;
                                    channel.send_replace(Some(state));
                                }
                            }
                        }
                    }
                    "roomRecentActivity" if turns => {
                        if let Some(event) = recent_activity_event(&frame, session_id, sync) {
                            if event["kind"] == "compaction" {
                                let key = (
                                    event["agentId"].as_str().unwrap().to_owned(),
                                    event["occurrenceId"].as_str().unwrap().to_owned(),
                                );
                                let terminal = event["status"] != "in_progress";
                                if let Some(index) =
                                    compactions.iter().position(|(id, _)| id == &key)
                                {
                                    if compactions[index].1 || !terminal {
                                        continue;
                                    }
                                    compactions.remove(index);
                                }
                                if compactions.len() == 100 {
                                    compactions.pop_front();
                                }
                                compactions.push_back((key, terminal));
                            }
                            if sync
                                && event["kind"] == "turn"
                                && !coverage.turn(event, frame.get("events"), &mut |event| {
                                    handler(event, None)
                                })
                            {
                                continue;
                            }
                            if let Some(channel) = &recent {
                                // The evidence callback is authoritative. A full
                                // optional activity channel is not a history gap.
                                let _ = channel.try_send(event.clone());
                            }
                        } else if sync && frame.get("event").is_some_and(|e| e["kind"] == "turn") {
                            coverage.dirty = true;
                        }
                    }
                    "roomActivity" if wants_activity => {
                        // Foreign or malformed hints cannot replace valid
                        // leases or interrupt canonical observation.
                        if let Some(actors) = room_activity_event(&frame, session_id) {
                            handler(SessionObserverEvent::RoomActivity(actors), None);
                        }
                    }
                    "sessionSubscriptionError" => {
                        if frame.get("requestId").and_then(Value::as_str) != Some("1")
                            || frame.get("sessionId").and_then(Value::as_str) != Some(session_id)
                        {
                            continue;
                        }
                        let detail = frame
                            .get("message")
                            .and_then(Value::as_str)
                            .filter(|message| !message.trim().is_empty())
                            .unwrap_or("Session subscription rejected")
                            .to_owned();
                        send_unsubscribe(&mut socket, session_id).await;
                        return Err(HyperCliError::InvalidResponse(detail));
                    }
                    // Unknown product frames are never fatal on this
                    // observer: skip without touching the transport.
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

fn recent_activity_event<'a>(
    frame: &'a Map<String, Value>,
    session_id: &str,
    sync: bool,
) -> Option<&'a Value> {
    let event = frame.get("event")?;
    let fields = event.as_object()?;
    if frame.get("sessionId")?.as_str()? != session_id
        || frame.get("requestId")?.as_str()? != "1"
        || event["agentId"].as_str()?.trim().is_empty()
        || chrono::DateTime::parse_from_rfc3339(event["createdAt"].as_str()?).is_err()
    {
        return None;
    }
    if event["kind"] == "compaction" {
        let occurrence = event["occurrenceId"].as_str()?;
        let uuid = uuid::Uuid::parse_str(occurrence).ok()?;
        return (fields.len() == 5
            && uuid.to_string() == occurrence
            && uuid.get_version_num() == 4
            && uuid.get_variant() == uuid::Variant::RFC4122
            && matches!(
                event["status"].as_str()?,
                "in_progress" | "completed" | "failed" | "cancelled"
            ))
        .then_some(event);
    }
    if !(1..(1 << 53)).contains(&event["seq"].as_u64()?) {
        return None;
    }
    match event["kind"].as_str()? {
        "turn" if fields.len() == if sync { 5 } else { 4 } => Some(event),
        "decision" if fields.len() == 12 => {
            let mode = event["mode"].as_str()?;
            let hold = event["hold"].as_bool()?;
            let armed = event["firstMessageArmed"].as_bool()?;
            let disposition = if mode == "enforce" && hold && !armed {
                "held"
            } else {
                "proceed"
            };
            let choice = fields.get("choice")?;
            let score = fields.get("score")?;
            let margin = fields.get("margin")?;
            let reason = event["reason"].as_str()?;
            if !matches!(mode, "enforce" | "shadow")
                || event["disposition"] != disposition
                || !matches!(
                    reason,
                    "score"
                        | "state_size"
                        | "breaker"
                        | "timeout"
                        | "transport"
                        | "http"
                        | "response_size"
                        | "json"
                        | "answer"
                )
                || (!choice.is_null()
                    && !matches!(
                        choice.as_str()?,
                        "answer_now" | "for_someone_else" | "informational" | "told_to_wait"
                    ))
                || (reason == "score") == score.is_null()
                || (score.is_null() && (hold || !choice.is_null() || !margin.is_null()))
            {
                return None;
            }
            for p in [score, margin] {
                if !p.is_null() && !(0.0..=1.0).contains(&p.as_f64()?) {
                    return None;
                }
            }
            Some(event)
        }
        _ => None,
    }
}

pub(crate) fn observer_request(
    ws_url: &url::Url,
    credential: &str,
) -> Result<tokio_tungstenite::tungstenite::http::Request<()>, HyperCliError> {
    use tokio_tungstenite::tungstenite::handshake::client::generate_key;
    let mut builder = tokio_tungstenite::tungstenite::http::Request::builder().uri(ws_url.as_str());
    if !credential.is_empty() {
        builder = builder.header("authorization", format!("Bearer {credential}"));
    }
    builder
        .header("host", ws_url.authority())
        .header("sec-websocket-key", generate_key())
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .body(())
        .map_err(|error| HyperCliError::Transport(error.to_string()))
}

async fn socket_next(socket: &mut ObserverSocket) -> Option<Message> {
    match socket.next().await {
        Some(Ok(message)) => Some(message),
        Some(Err(_)) | None => None,
    }
}

fn text_object(message: Option<Message>) -> Option<Map<String, Value>> {
    match message? {
        Message::Text(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(frame)) => Some(frame),
            _ => None,
        },
        _ => None,
    }
}

/// Best-effort write; a send failure never fails the canonical observation.
async fn send_frame(socket: &mut ObserverSocket, frame: Value) {
    let _ = socket.send(Message::Text(frame.to_string().into())).await;
}

async fn send_unsubscribe(socket: &mut ObserverSocket, session_id: &str) {
    send_frame(
        socket,
        json!({
            "type": "sessionUnsubscribe", "requestId": "2", "sessionId": session_id,
        }),
    )
    .await;
}

/// Validate one sessionMessage frame into a typed row. The frame must be
/// correlated to this session, and the row must hold the platform history
/// contract; otherwise the event is a terminal protocol failure (matching
/// the sibling SDKs).
fn session_message_event(
    frame: &Map<String, Value>,
    session_id: &str,
) -> Result<SessionMessage, HyperCliError> {
    let invalid = |detail: &str| Err(HyperCliError::InvalidResponse(detail.to_owned()));
    if frame.get("sessionId").and_then(Value::as_str) != Some(session_id) {
        return invalid("Invalid session observer event");
    }
    let Some(row) = frame.get("message").and_then(Value::as_object) else {
        return invalid("Invalid session message event");
    };
    if row.get("session_id").and_then(Value::as_str) != Some(session_id) {
        return invalid("Session message does not match selected session");
    }
    if row
        .get("seq")
        .and_then(Value::as_u64)
        .is_none_or(|seq| seq == 0)
    {
        return invalid("Invalid session message event");
    };
    if !matches!(
        row.get("role").and_then(Value::as_str),
        Some("user" | "assistant" | "tool")
    ) {
        return invalid("Invalid session message event");
    }
    if !row.get("acp").is_some_and(Value::is_object) {
        return invalid("Invalid session message event");
    }
    serde_json::from_value::<SessionMessage>(Value::Object(row.clone()))
        .map_err(|_| HyperCliError::InvalidResponse("Invalid session message event".into()))
}

/// Validate one room-activity frame (mirrors the sibling SDKs: kind user/agent,
/// non-empty id, 1..=120000 ms lease). Malformed or foreign hints yield [`None`]
/// and keep the last valid lease intact.
fn room_activity_event(
    frame: &Map<String, Value>,
    session_id: &str,
) -> Option<Vec<SessionRoomActor>> {
    if frame.get("sessionId").and_then(Value::as_str) != Some(session_id) {
        return None;
    }
    let actors = frame.get("actors")?.as_array()?;
    let mut parsed = Vec::new();
    for actor in actors {
        let actor = actor.as_object()?;
        let kind = actor.get("kind").and_then(Value::as_str)?;
        let id = actor.get("id").and_then(Value::as_str)?;
        let expires_in_ms = actor.get("expiresInMs").and_then(Value::as_u64)?;
        if !matches!(kind, "user" | "agent")
            || id.is_empty()
            || !(1..=120_000).contains(&expires_in_ms)
        {
            return None;
        }
        parsed.push(SessionRoomActor {
            kind: kind.to_owned(),
            id: id.to_owned(),
            expires_in_ms,
        });
    }
    Some(parsed)
}
