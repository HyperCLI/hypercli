//! A client-owned product socket. One outstanding exchange at a time: no
//! background reader, replay queue, native attachment or implicit retries.
use crate::session_observer::{observer_request, ObserverSocket};
use crate::{
    HyperCliError, RoomsClient, SessionGoal, SessionMessagePage, SessionMessagesOptions,
    SessionObjective, SessionRecord,
};
use futures_util::{SinkExt, StreamExt};
use secrecy::ExposeSecret;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::{sync::Mutex, time::timeout};
use tokio_tungstenite::{connect_async, tungstenite::Message};

pub(crate) struct RoomCommands {
    base: url::Url,
    key: secrecy::SecretString,
    budget: Duration,
    socket: Mutex<Option<ObserverSocket>>,
}

fn invalid() -> HyperCliError {
    HyperCliError::InvalidResponse("Invalid Room command response; outcome unknown".into())
}
fn lost() -> HyperCliError {
    HyperCliError::Transport("Room command interrupted; outcome unknown".into())
}

async fn frame(socket: &mut ObserverSocket) -> Result<Value, HyperCliError> {
    loop {
        match socket.next().await {
            Some(Ok(Message::Text(text))) => {
                return serde_json::from_str(&text).map_err(|_| invalid())
            }
            Some(Ok(Message::Ping(_))) => socket.flush().await.map_err(|_| lost())?,
            Some(Ok(Message::Pong(_))) => continue,
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Err(lost()),
            _ => return Err(invalid()),
        }
    }
}
impl RoomCommands {
    pub(crate) fn new(base: url::Url, key: secrecy::SecretString, budget: Duration) -> Self {
        Self {
            base,
            key,
            budget,
            socket: Mutex::new(None),
        }
    }
    async fn connect(&self) -> Result<ObserverSocket, HyperCliError> {
        let mut url = crate::agents_ws_url_from_product_base(self.base.as_str())
            .map_err(|_| HyperCliError::InvalidResponse("Invalid Room command base".into()))?;
        url.query_pairs_mut()
            .append_pair("mode", "observe")
            .append_pair("roomCommands", "1");
        let request = observer_request(&url, self.key.expose_secret())?;
        let (mut socket, _) = connect_async(request).await.map_err(|e| match e {
            tokio_tungstenite::tungstenite::Error::Http(r) => HyperCliError::Status(r.status()),
            _ => HyperCliError::Transport("Room command connection failed".into()),
        })?;
        let ready = frame(&mut socket).await?;
        if ready["type"] != "ready" || ready["roomCommands"] != 1 {
            return Err(HyperCliError::InvalidResponse(
                "Room commands v1 unavailable".into(),
            ));
        }
        Ok(socket)
    }
    pub(crate) async fn call<T: DeserializeOwned>(
        &self,
        op: &str,
        mut args: Value,
    ) -> Result<T, HyperCliError> {
        for id in [
            "sessionId",
            "roomId",
            "grantId",
            "invitationId",
            "messageId",
        ] {
            if args.get(id).is_some_and(|v| {
                v.as_str()
                    .is_none_or(|s| matches!(s.trim(), "" | "." | ".."))
            }) {
                return Err(HyperCliError::InvalidResponse(
                    "Invalid Room command identifier".into(),
                ));
            }
        }
        let id = uuid::Uuid::new_v4().to_string();
        args["type"] = json!("roomCommand");
        args["op"] = json!(op);
        args["requestId"] = json!(id);
        let result = timeout(self.budget, async {
            let mut slot = self.socket.lock().await;
            if slot.is_none() {
                *slot = Some(self.connect().await?);
            }
            let socket = slot.as_mut().expect("connected");
            if socket.send(Message::text(args.to_string())).await.is_err() {
                *slot = None;
                return Err(lost());
            }
            loop {
                let mut row = match frame(socket).await {
                    Ok(row) => row,
                    Err(e @ HyperCliError::Transport(_)) => {
                        *slot = None;
                        return Err(e);
                    }
                    Err(e) => return Err(e),
                };
                // A dropped or timed-out caller may still receive a late response.
                if row["type"] != "roomResult" || row["requestId"] != id {
                    continue;
                }
                if row["op"] != op || row.get("data").is_none() {
                    return Err(invalid());
                }
                let status = row["status"]
                    .as_u64()
                    .and_then(|n| u16::try_from(n).ok())
                    .and_then(|n| reqwest::StatusCode::from_u16(n).ok())
                    .ok_or_else(invalid)?;
                if !status.is_success() {
                    return Err(HyperCliError::RoomStatus {
                        status,
                        detail: row["data"].get("detail").cloned().unwrap_or(Value::Null),
                    });
                }
                let expected = match op {
                    "createRoom" | "createRoomSession" | "createRoomMessage"
                    | "createPrivateRoom" => 201,
                    _ => 200,
                };
                if status.as_u16() != expected {
                    return Err(invalid());
                }
                return Ok(row["data"].take());
            }
        })
        .await
        .map_err(|_| {
            HyperCliError::Transport("Room command timed out; outcome unknown".into())
        })??;
        serde_json::from_value(result).map_err(|_| invalid())
    }
}
impl RoomsClient<'_> {
    pub(crate) async fn command<T: DeserializeOwned>(
        &self,
        op: &str,
        args: Value,
    ) -> Result<T, HyperCliError> {
        self.client.room_commands.call(op, args).await
    }
    pub async fn me(&self) -> Result<crate::AgentsMe, HyperCliError> {
        let account: crate::AgentsMe = self.command("me", json!({})).await?;
        if account.user_id.trim().is_empty() {
            return Err(invalid());
        }
        Ok(account)
    }
}

// A platform session id alone cannot distinguish a DM from a Room child.
// Callers select this surface explicitly, including for raw export reads.
impl RoomsClient<'_> {
    pub async fn session_document(&self, id: &str) -> Result<Value, HyperCliError> {
        let row: Value = self.command("getSession", json!({"sessionId":id})).await?;
        if row["id"] != crate::rooms::identity_or_self(id) {
            return Err(invalid());
        }
        Ok(row)
    }
    pub async fn get_session(&self, id: &str) -> Result<SessionRecord, HyperCliError> {
        serde_json::from_value(self.session_document(id).await?).map_err(|_| invalid())
    }
    pub async fn rename_session(
        &self,
        id: &str,
        title: Option<&str>,
    ) -> Result<SessionRecord, HyperCliError> {
        let receipt: SessionRecord = self
            .command(
                "renameSession",
                json!({"sessionId":id,"body":{"title":title}}),
            )
            .await?;
        if receipt.id != crate::rooms::identity_or_self(id) {
            return Err(invalid());
        }
        Ok(receipt)
    }
    pub async fn history_document(
        &self,
        id: &str,
        options: &SessionMessagesOptions,
    ) -> Result<Value, HyperCliError> {
        let page: Value = self
            .command("getMessages", json!({"sessionId":id,"query":options}))
            .await?;
        let id = crate::rooms::identity_or_self(id);
        if page["items"]
            .as_array()
            .is_none_or(|rows| rows.iter().any(|row| row["session_id"] != id))
        {
            return Err(invalid());
        }
        Ok(page)
    }
    pub async fn get_messages(
        &self,
        id: &str,
        options: &SessionMessagesOptions,
    ) -> Result<SessionMessagePage, HyperCliError> {
        serde_json::from_value(self.history_document(id, options).await?).map_err(|_| invalid())
    }
    pub async fn get_session_goal(&self, id: &str) -> Result<SessionGoal, HyperCliError> {
        self.goal(id, None).await
    }
    pub async fn set_session_goal(
        &self,
        id: &str,
        goal: Option<&SessionObjective>,
        active: bool,
    ) -> Result<SessionGoal, HyperCliError> {
        self.goal(id, Some(json!({"goal":goal,"goal_active":active})))
            .await
    }
    pub async fn set_session_goal_if_current(
        &self,
        expected: &SessionGoal,
        goal: Option<&SessionObjective>,
        active: bool,
    ) -> Result<SessionGoal, HyperCliError> {
        let body = json!({
            "goal":goal, "goal_active":active,
            "expected":{"goal":expected.goal,"goal_active":expected.goal_active},
        });
        self.goal(&expected.session_id, Some(body)).await
    }
    async fn goal(&self, id: &str, body: Option<Value>) -> Result<SessionGoal, HyperCliError> {
        let state: SessionGoal = match body {
            None => {
                self.command("getSessionGoal", json!({"sessionId":id}))
                    .await?
            }
            Some(body) => {
                self.command("setSessionGoal", json!({"sessionId":id,"body":body}))
                    .await?
            }
        };
        if state.session_id != crate::rooms::identity_or_self(id) {
            return Err(invalid());
        }
        Ok(state)
    }
}
