use super::{HyperCliClient, VoiceStreamError};
use futures_util::StreamExt;
use secrecy::ExposeSecret;
use tokio::time::{timeout_at, Instant};
use tokio_tungstenite::{
    tungstenite::{client::IntoClientRequest, Message},
    MaybeTlsStream, WebSocketStream,
};

pub(super) type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

pub(super) fn failure(code: &str, detail: &str) -> VoiceStreamError {
    VoiceStreamError {
        code: code.into(),
        detail: detail.into(),
    }
}

pub(super) fn timed_out() -> VoiceStreamError {
    failure("timeout", "voice stream timed out")
}

pub(super) fn disconnected() -> VoiceStreamError {
    failure("transport", "voice socket closed before completion")
}

// Both standalone voice sockets use mixed-dial authentication. Never include
// the request URI, a handshake body or the peer's close reason in diagnostics.
pub(super) async fn connect(
    client: &HyperCliClient,
    path: &str,
    params: &[(&str, Option<&str>)],
    deadline: Instant,
) -> Result<Socket, VoiceStreamError> {
    let mut url = crate::agents_ws_url_from_product_base(client.api_base.as_str())
        .map_err(|_| failure("invalid_url", "invalid voice endpoint"))?;
    url.set_path(&format!("{}/{path}", url.path().trim_end_matches('/')));
    let credential = client.api_key.expose_secret();
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("token", credential);
        for (key, value) in params {
            if let Some(value) = value.filter(|v| !v.is_empty()) {
                query.append_pair(key, value);
            }
        }
    }
    let invalid = || failure("invalid_request", "invalid voice handshake");
    let mut request = url.as_str().into_client_request().map_err(|_| invalid())?;
    request.headers_mut().insert(
        "authorization",
        format!("Bearer {credential}")
            .parse()
            .map_err(|_| invalid())?,
    );
    timeout_at(deadline, tokio_tungstenite::connect_async(request))
        .await
        .map_err(|_| timed_out())?
        .map(|(socket, _)| socket)
        .map_err(|err| match err {
            tokio_tungstenite::tungstenite::Error::Http(response) => failure(
                &response.status().as_u16().to_string(),
                "voice handshake refused",
            ),
            _ => failure("transport", "voice connection failed"),
        })
}

// Control frames do not interrupt a header/binary pair or reset the budget.
pub(super) async fn next<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    deadline: Instant,
) -> Result<Message, VoiceStreamError> {
    loop {
        if Instant::now() >= deadline {
            return Err(timed_out());
        }
        match timeout_at(deadline, socket.next())
            .await
            .map_err(|_| timed_out())?
        {
            Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => return Ok(message),
            Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => continue,
            _ => return Err(disconnected()),
        }
    }
}
