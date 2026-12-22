use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use secrecy::ExposeSecret;
use serde::de::{value::MapAccessDeserializer, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use tokio::time::timeout;
use tokio_tungstenite::{connect_async, tungstenite::Message};
use url::Url;

use crate::runtime_auth::{shell_url, RuntimeSocket};
use crate::{HyperCliClient, HyperCliError};

const FRAME_LIMIT: usize = 65_536;

// Unlike the legacy runtime-login response, an interactive ticket must echo
// the selected executable and has no dry-run variant.
#[derive(Deserialize)]
#[serde(remote = "Self", deny_unknown_fields)]
struct ShellTicket {
    agent_id: String,
    token: String,
    expires_at: String,
    ws_url: String,
    shell: String,
}

impl<'de> Deserialize<'de> for ShellTicket {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct TicketObject;

        impl<'de> Visitor<'de> for TicketObject {
            type Value = ShellTicket;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a deployment shell ticket object")
            }

            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<ShellTicket, A::Error> {
                // Feed the original entries to the derive so duplicate keys remain visible.
                ShellTicket::deserialize(MapAccessDeserializer::new(map))
            }
        }

        deserializer.deserialize_map(TicketObject)
    }
}

fn invalid_ticket() -> HyperCliError {
    HyperCliError::InvalidResponse("invalid deployment shell ticket".into())
}

impl ShellTicket {
    fn into_url(self, id: &str, shell: &str) -> Result<Url, HyperCliError> {
        // URL's parser normalizes missing slashes, backslashes and whitespace.
        // A ticket must already name an absolute WebSocket endpoint.
        let (scheme, authority_path) = self.ws_url.split_once("://").ok_or_else(invalid_ticket)?;
        let authority = authority_path.split('/').next().unwrap_or_default();
        let url = Url::parse(&self.ws_url).map_err(|_| invalid_ticket())?;
        if self.agent_id != id
            || self.shell != shell
            || self.token.trim().is_empty()
            || self.expires_at.trim().is_empty()
            || !matches!(url.scheme(), "ws" | "wss")
            || !scheme.eq_ignore_ascii_case(url.scheme())
            || authority.is_empty()
            || authority.contains('@')
            || self
                .ws_url
                .bytes()
                .any(|b| b.is_ascii_control() || matches!(b, b' ' | b'\\'))
            || url.host_str().is_none()
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.path().ends_with(&format!("/ws/shell/{id}"))
        {
            return Err(invalid_ticket());
        }
        Ok(shell_url(url, &self.token, Some(shell)))
    }
}

impl HyperCliClient {
    /// Open a caller-owned deployment PTY. The default executable is `/bin/bash`.
    /// No command is sent and the session never reconnects.
    pub async fn deployment_shell(
        &self,
        deployment_id: &str,
        shell: Option<&str>,
    ) -> Result<DeploymentShellSession, HyperCliError> {
        let shell = shell.unwrap_or("/bin/bash");
        if uuid::Uuid::try_parse(deployment_id).is_err()
            || !shell.starts_with('/')
            || shell.contains('\0')
            || shell.len() > 4096
        {
            return Err(HyperCliError::InvalidResponse(
                "invalid deployment ID or shell path".into(),
            ));
        }
        // An injected client may have a shorter timeout or no timeout at all.
        // Bound headers and body together without overriding the builder.
        let url = timeout(
            Duration::from_secs(15),
            self.mint_shell_url(deployment_id, shell),
        )
        .await
        .map_err(|_| HyperCliError::Transport("deployment shell ticket timed out".into()))??;
        let (socket, _) = timeout(Duration::from_secs(10), connect_async(url.as_str()))
            .await
            .map_err(|_| HyperCliError::Transport("deployment shell connection timed out".into()))?
            .map_err(|_| HyperCliError::Transport("deployment shell connection failed".into()))?;
        Ok(DeploymentShellSession {
            socket: Some(socket),
        })
    }

    // Keep the credential response and any decode errors out of HTTP traces.
    async fn mint_shell_url(&self, deployment_id: &str, shell: &str) -> Result<Url, HyperCliError> {
        let response = self
            .async_http
            .post(self.endpoint(&format!("deployments/{deployment_id}/shell/token")))
            .bearer_auth(self.api_key.expose_secret())
            .json(&serde_json::json!({"shell": shell}))
            .send()
            .await
            .map_err(|_| {
                HyperCliError::Transport("deployment shell ticket request failed".into())
            })?;
        if !response.status().is_success() {
            return Err(HyperCliError::Status(response.status()));
        }
        response
            .json::<ShellTicket>()
            .await
            .map_err(|error| {
                if error.is_timeout() {
                    HyperCliError::Transport("deployment shell ticket timed out".into())
                } else {
                    invalid_ticket()
                }
            })?
            .into_url(deployment_id, shell)
    }
}

/// One interactive deployment socket. The caller owns terminal modes and input.
/// Use `tokio::select!` to alternate `next_output` with local input and resizes.
pub struct DeploymentShellSession {
    socket: Option<RuntimeSocket>,
}

impl DeploymentShellSession {
    /// Send up to 65,536 bytes unchanged. Only text frames can trigger resize.
    pub async fn send(&mut self, data: &[u8]) -> Result<(), HyperCliError> {
        if data.len() > FRAME_LIMIT {
            return Err(HyperCliError::InvalidResponse(
                "shell input exceeds 65536 bytes".into(),
            ));
        }
        self.write(Message::binary(data.to_vec())).await
    }

    /// Resize the remote PTY, in rows then columns.
    pub async fn resize(&mut self, rows: u16, cols: u16) -> Result<(), HyperCliError> {
        if !(1..=4096).contains(&rows) || !(1..=4096).contains(&cols) {
            return Err(HyperCliError::InvalidResponse(
                "invalid shell dimensions".into(),
            ));
        }
        self.write(Message::text(format!("\x1b[8;{rows};{cols}t")))
            .await
    }

    async fn write(&mut self, frame: Message) -> Result<(), HyperCliError> {
        let socket = self
            .socket
            .as_mut()
            .ok_or_else(|| HyperCliError::Transport("deployment shell is closed".into()))?;
        socket.send(frame).await.map_err(|_| {
            self.socket = None;
            HyperCliError::Transport("deployment shell write failed".into())
        })
    }

    /// Return the next output as bytes (normally UTF-8 text from Backend).
    /// A normal close ends output without providing a remote process exit code.
    pub async fn next_output(&mut self) -> Result<Option<Vec<u8>>, HyperCliError> {
        while let Some(socket) = self.socket.as_mut() {
            let error = match socket.next().await {
                Some(Ok(frame @ (Message::Text(_) | Message::Binary(_)))) => {
                    if frame.len() <= FRAME_LIMIT {
                        return Ok(Some(frame.into_data().to_vec()));
                    }
                    HyperCliError::InvalidResponse("oversized deployment shell output".into())
                }
                Some(Ok(Message::Close(frame))) => {
                    // Tungstenite queues the reply during read. A blocked or
                    // failed flush must not replace the peer's close outcome.
                    let _ = timeout(Duration::from_secs(1), socket.flush()).await;
                    self.socket = None;
                    let Some(frame) = frame else {
                        return Err(HyperCliError::Transport(
                            "deployment shell stream failed".into(),
                        ));
                    };
                    let code = u16::from(frame.code);
                    return if code == 1000 {
                        Ok(None)
                    } else {
                        Err(HyperCliError::Transport(format!(
                            "deployment shell closed with code {code}"
                        )))
                    };
                }
                // Tungstenite queues the pong and flushes it on the next read.
                Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => continue,
                _ => HyperCliError::Transport("deployment shell stream failed".into()),
            };
            self.socket = None;
            return Err(error);
        }
        Ok(None)
    }

    /// Close this socket without sending terminal input.
    pub async fn close(&mut self) -> Result<(), HyperCliError> {
        if let Some(mut socket) = self.socket.take() {
            socket
                .close(None)
                .await
                .map_err(|_| HyperCliError::Transport("deployment shell close failed".into()))?;
        }
        Ok(())
    }
}
