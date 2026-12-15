//! Admission tickets for Director's job client sockets.
//!
//! Every socket dial first asks the API for a short-lived ticket and presents
//! it to Director as `Sec-WebSocket-Protocol: job-ticket, <ticket>`; the
//! ticket never goes in a URL. A deployment that issues no ticket yet (the
//! endpoint is missing or answers 503, or the account cannot mint one) is
//! dialed with the legacy `job_key` exactly as before, and so is a ticketed
//! dial that Director refuses at the handshake (a Director that predates
//! tickets or lacks its keys answers 403): that dial is retried once by
//! `job_key`. Either way, Backend and Director can be rolled in any order.

use std::future::Future;

use secrecy::{ExposeSecret, SecretString};
use tokio_tungstenite::tungstenite::handshake::client::generate_key;
use tokio_tungstenite::{connect_async, tungstenite::Error, MaybeTlsStream, WebSocketStream};
use url::Url;

use crate::HyperCliError;

/// The WebSocket subprotocol scheme a ticket travels as.
pub const JOB_TICKET_PROTOCOL: &str = "job-ticket";

/// Which job client socket an admission ticket opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobTicketPurpose {
    Logs,
    Lifecycle,
    Metrics,
    Shell,
}

impl JobTicketPurpose {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Logs => "logs",
            Self::Lifecycle => "lifecycle",
            Self::Metrics => "metrics",
            Self::Shell => "shell",
        }
    }
}

/// A short-lived admission ticket for one job client socket.
///
/// Present it to Director as `Sec-WebSocket-Protocol: job-ticket, <ticket>`
/// on `ws_url`. The SDK's streaming surfaces do this per dial themselves.
#[derive(Clone, Debug)]
pub struct JobTicket {
    pub job_id: String,
    /// The credential. Its `Debug` output is redacted so it cannot reach logs.
    pub ticket: SecretString,
    pub expires_at: Option<String>,
    pub ws_url: Option<String>,
}

impl JobTicket {
    pub(crate) fn from_value(data: &serde_json::Value) -> Self {
        let text = |key: &str| {
            data.get(key)
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        };
        Self {
            job_id: text("job_id").unwrap_or_default(),
            ticket: SecretString::from(text("ticket").unwrap_or_default()),
            expires_at: text("expires_at"),
            ws_url: text("ws_url"),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.ticket.expose_secret().is_empty()
    }

    /// The socket URL to dial: the one the API named when it is a WebSocket
    /// URL the ticket may ride, otherwise the client's own Director base.
    ///
    /// A ticket never rides plaintext `ws://` unless the client is itself
    /// configured for plain http, which is when its own Director base is
    /// `ws://` too (a proxy reporting http must not downgrade the socket).
    pub(crate) fn socket_url(&self, fallback: Url) -> Url {
        self.ws_url
            .as_deref()
            .and_then(|ws_url| Url::parse(ws_url).ok())
            .filter(|url| matches!(url.scheme(), "ws" | "wss") && url.has_host())
            .filter(|url| url.scheme() != "ws" || fallback.scheme() == "ws")
            .unwrap_or(fallback)
    }
}

/// A job socket, or Director's refusal of the upgrade.
pub(crate) enum Handshake<T> {
    Open(T),
    /// Director answered the WebSocket upgrade with an HTTP status (403)
    /// before accepting anything.
    Refused,
}

/// The stream of an admitted job client socket.
pub(crate) type JobStream = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

/// Send the handshake for a job socket. A refusal is reported as
/// [`Handshake::Refused`], not as a transport error.
pub(crate) async fn connect_job_stream(
    target: JobSocketTarget,
    invalid: &'static str,
) -> Result<Handshake<JobStream>, HyperCliError> {
    match connect_async(target.handshake_request(invalid)?).await {
        Ok((socket, _response)) => Ok(Handshake::Open(socket)),
        Err(Error::Http(_)) => Ok(Handshake::Refused),
        Err(error) => Err(HyperCliError::Transport(error.to_string())),
    }
}

/// Open a job socket. A ticketed dial refused at the handshake is retried
/// once with the legacy `job_key`, when `legacy` finds one.
///
/// Director answers a refused upgrade with HTTP 403, so a client cannot tell
/// why a ticket was refused. The legacy `job_key` still admits while it is
/// issued, so exactly one fallback dial covers a Director that predates
/// tickets or lacks its keys; whatever refuses the key too is then an error.
/// Nothing is retried twice. `context` names the dial in the one log line
/// (job and purpose; never the ticket or the key).
pub(crate) async fn open_with_fallback<T, O, FO, L, FL>(
    target: JobSocketTarget,
    open: O,
    legacy: L,
    context: &str,
) -> Result<T, HyperCliError>
where
    O: Fn(JobSocketTarget) -> FO,
    FO: Future<Output = Result<Handshake<T>, HyperCliError>>,
    L: FnOnce() -> FL,
    FL: Future<Output = Result<Option<JobSocketTarget>, HyperCliError>>,
{
    let ticketed = target.ticket.is_some();
    match open(target).await {
        Ok(Handshake::Open(value)) => return Ok(value),
        Ok(Handshake::Refused) => {}
        Err(error) => return Err(error),
    }
    if !ticketed {
        return Err(HyperCliError::Transport(
            "job socket refused the job_key".to_owned(),
        ));
    }
    match legacy().await {
        Ok(Some(legacy)) => {
            log::warn!(
                "Admission ticket dial for {context} was refused at the handshake; \
                 retrying once with the legacy job_key"
            );
            match open(legacy).await {
                Ok(Handshake::Open(value)) => Ok(value),
                Ok(Handshake::Refused) => Err(HyperCliError::Transport(
                    "job socket refused the admission ticket and then the job_key".to_owned(),
                )),
                Err(error) => Err(error),
            }
        }
        Ok(None) => Err(HyperCliError::Transport(
            "job socket refused the admission ticket and the job has no job_key".to_owned(),
        )),
        Err(error) => Err(error),
    }
}

/// The handshake for one job client socket.
pub(crate) struct JobSocketTarget {
    pub url: Url,
    /// Set when a ticket admits. It travels only in the `Sec-WebSocket-Protocol`
    /// header, never in the URL.
    pub ticket: Option<SecretString>,
}

impl JobSocketTarget {
    /// A legacy dial: the URL already carries the `job_key`.
    pub(crate) fn by_job_key(url: Url) -> Self {
        Self { url, ticket: None }
    }

    pub(crate) fn handshake_request(
        &self,
        invalid: &'static str,
    ) -> Result<tokio_tungstenite::tungstenite::http::Request<()>, HyperCliError> {
        let mut builder = tokio_tungstenite::tungstenite::http::Request::builder()
            .uri(self.url.as_str())
            .header("host", self.url.authority())
            .header("sec-websocket-key", generate_key())
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13");
        if let Some(ticket) = &self.ticket {
            let protocols = format!("{JOB_TICKET_PROTOCOL}, {}", ticket.expose_secret());
            builder = builder.header("sec-websocket-protocol", protocols);
        }
        builder
            .body(())
            .map_err(|error| HyperCliError::InvalidResponse(format!("{invalid}: {error}")))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ClientConfig, HyperCliClient};
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
    use tokio_tungstenite::tungstenite::protocol::Role;
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::WebSocketStream;

    const JOB_ID: &str = "11111111-1111-4111-8111-111111111111";
    const TICKET: &str = "header.payload.signature";

    fn protocol() -> Option<String> {
        Some(format!("{JOB_TICKET_PROTOCOL}, {TICKET}"))
    }

    fn socket_path(purpose: &str) -> &'static str {
        match purpose {
            "logs" => "logs",
            "lifecycle" => "lifecycle",
            "metrics" => "metrics/jobs",
            _ => "shell",
        }
    }

    fn frame_for(path: &str) -> String {
        if path.starts_with("/orchestra/ws/lifecycle") {
            json!({"event": "job_lifecycle_tick", "job_id": JOB_ID, "state": "running"}).to_string()
        } else if path.starts_with("/orchestra/ws/metrics") {
            json!({"event": "metrics_snapshot", "data": {"gpu": []}}).to_string()
        } else {
            "later".to_owned()
        }
    }

    /// One socket handshake the stand-in saw: the request URI and the
    /// `Sec-WebSocket-Protocol` header the client offered.
    type SeenHandshake = (String, Option<String>);

    /// A Director stand-in on one port: it answers the ticket and job REST
    /// calls, records every request, and upgrades every job socket. Offering a
    /// subprotocol gets `job-ticket` selected back, exactly as Director does.
    struct Director {
        base: Url,
        /// `Some` replaces the socket URL in a ticket response.
        ws_url: Option<String>,
        /// refuse_ticketed: Director predates tickets or lacks its keys and
        /// answers a ticketed upgrade with 403. refuse_all: nothing is admitted.
        refuse_ticketed: AtomicBool,
        refuse_all: AtomicBool,
        /// Whether the job response carries a job_key.
        with_job_key: AtomicBool,
        /// "METHOD path body", in arrival order.
        http: Arc<Mutex<Vec<String>>>,
        /// (uri, `Sec-WebSocket-Protocol`), in arrival order.
        handshakes: Arc<Mutex<Vec<SeenHandshake>>>,
    }

    impl Director {
        fn http(&self) -> Vec<String> {
            self.http.lock().unwrap().clone()
        }

        fn handshakes(&self) -> Vec<SeenHandshake> {
            self.handshakes.lock().unwrap().clone()
        }

        fn ticket_bodies(&self) -> Vec<Value> {
            self.http()
                .iter()
                .filter(|request| request.starts_with("POST "))
                .map(|request| {
                    serde_json::from_str(request.splitn(3, ' ').nth(2).unwrap()).unwrap()
                })
                .collect()
        }

        fn ticket_posts(&self) -> usize {
            self.ticket_bodies().len()
        }

        fn job_reads(&self) -> usize {
            self.http()
                .iter()
                .filter(|request| request.starts_with(&format!("GET /api/jobs/{JOB_ID} ")))
                .count()
        }
    }

    fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
        head.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name).then(|| value.trim())
        })
    }

    /// Read one HTTP request (head plus a content-length body).
    async fn read_request(stream: &mut TcpStream) -> (String, String) {
        let mut bytes = Vec::new();
        let mut buffer = [0u8; 4096];
        loop {
            let read = stream.read(&mut buffer).await.unwrap();
            assert!(read > 0, "client closed before the request ended");
            bytes.extend_from_slice(&buffer[..read]);
            if let Some(at) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&bytes[..at]).into_owned();
                let length: usize = header(&head, "content-length")
                    .map(|value| value.parse().unwrap())
                    .unwrap_or(0);
                while bytes.len() < at + 4 + length {
                    let read = stream.read(&mut buffer).await.unwrap();
                    bytes.extend_from_slice(&buffer[..read]);
                }
                let start = at + 4;
                return (
                    head,
                    String::from_utf8_lossy(&bytes[start..start + length]).into_owned(),
                );
            }
        }
    }

    async fn serve(mut stream: TcpStream, director: Arc<Director>, ticket_status: u16) {
        let (head, body) = read_request(&mut stream).await;
        let mut request_line = head.lines().next().unwrap().split_whitespace();
        let method = request_line.next().unwrap().to_owned();
        let path = request_line.next().unwrap().to_owned();
        if header(&head, "upgrade").is_some() {
            let offered = header(&head, "sec-websocket-protocol").map(str::to_owned);
            director
                .handshakes
                .lock()
                .unwrap()
                .push((path.clone(), offered.clone()));
            // Director refuses an upgrade before accepting anything: plain HTTP 403.
            let refused = director.refuse_all.load(Ordering::SeqCst)
                || (director.refuse_ticketed.load(Ordering::SeqCst) && offered.is_some());
            if refused {
                let response =
                    "HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
                return;
            }
            let accept = derive_accept_key(header(&head, "sec-websocket-key").unwrap().as_bytes());
            let mut response = format!(
                "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: {accept}\r\n"
            );
            if offered.is_some() {
                response.push_str(&format!(
                    "sec-websocket-protocol: {JOB_TICKET_PROTOCOL}\r\n"
                ));
            }
            response.push_str("\r\n");
            stream.write_all(response.as_bytes()).await.unwrap();
            let mut socket = WebSocketStream::from_raw_socket(stream, Role::Server, None).await;
            let _ = socket.send(Message::Text(frame_for(&path).into())).await;
            let _ = socket.close(None).await;
            return;
        }
        director
            .http
            .lock()
            .unwrap()
            .push(format!("{method} {path} {body}"));
        let ticket_path = format!("/api/jobs/{JOB_ID}/ticket");
        let (status, payload) = if path == ticket_path {
            if ticket_status == 200 {
                let purpose = serde_json::from_str::<Value>(&body)
                    .ok()
                    .and_then(|body| {
                        body.get("purpose")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    })
                    .unwrap_or_default();
                let ws_url = director.ws_url.clone().unwrap_or_else(|| {
                    format!(
                        "ws://{}/orchestra/ws/{}/{}",
                        director.base.authority(),
                        socket_path(&purpose),
                        JOB_ID
                    )
                });
                (
                    200,
                    json!({"job_id": JOB_ID, "ticket": TICKET, "expires_at": "2026-12-15T12:05:00Z", "ws_url": ws_url})
                        .to_string(),
                )
            } else {
                (
                    ticket_status,
                    json!({"detail": "admission tickets not configured"}).to_string(),
                )
            }
        } else if path == format!("/api/jobs/{JOB_ID}") {
            let mut job = json!({"job_id": JOB_ID, "state": "running", "gpu_type": "l40s", "gpu_count": 1,
                       "region": "oh", "docker_image": "nvidia/cuda", "runtime": 120});
            if director.with_job_key.load(Ordering::SeqCst) {
                job["job_key"] = json!("job-key-1");
            }
            (200, job.to_string())
        } else if path == format!("/api/jobs/{JOB_ID}/logs") {
            (200, json!({"logs": "earlier\n"}).to_string())
        } else {
            (404, json!({"detail": "Not Found"}).to_string())
        };
        let response = format!(
            "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
            payload.len(),
            payload
        );
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.shutdown().await;
    }

    async fn spawn_director(ticket_status: u16, ws_url: Option<&str>) -> Arc<Director> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let director = Arc::new(Director {
            base: Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap(),
            ws_url: ws_url.map(str::to_owned),
            refuse_ticketed: AtomicBool::new(false),
            refuse_all: AtomicBool::new(false),
            with_job_key: AtomicBool::new(true),
            http: Default::default(),
            handshakes: Default::default(),
        });
        let acceptor = Arc::clone(&director);
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serve(stream, Arc::clone(&acceptor), ticket_status));
            }
        });
        director
    }

    /// A multi-thread runtime, as the sibling socket tests use. Clients are
    /// built outside it and dropped after `block_on` returns.
    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    fn client_for(base: &Url) -> HyperCliClient {
        HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse("https://unused.example/agents").unwrap(),
                api_key: SecretString::from("secret"),
                trace_file: None,
                timeout: None,
            },
            base.clone(),
        )
        .unwrap()
    }

    async fn wait_until(predicate: impl Fn() -> bool) {
        for _ in 0..400 {
            if predicate() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(predicate(), "condition was not met in time");
    }

    #[test]
    fn job_ticket_posts_the_purpose_and_shell_and_keeps_the_ticket_out_of_debug() {
        let runtime = runtime();
        let director = runtime.block_on(spawn_director(200, None));
        let client = client_for(&director.base);
        let ticket = runtime
            .block_on(client.job_ticket(JOB_ID, JobTicketPurpose::Shell, Some("/bin/zsh")))
            .unwrap();
        assert_eq!(ticket.job_id, JOB_ID);
        assert_eq!(ticket.ticket.expose_secret(), TICKET);
        assert_eq!(
            ticket.ws_url.as_deref(),
            Some(
                format!(
                    "ws://{}/orchestra/ws/shell/{JOB_ID}",
                    director.base.authority()
                )
                .as_str()
            )
        );
        runtime
            .block_on(client.job_ticket(JOB_ID, JobTicketPurpose::Logs, None))
            .unwrap();
        assert_eq!(
            director.ticket_bodies(),
            [
                json!({"purpose": "shell", "shell": "/bin/zsh"}),
                json!({"purpose": "logs"})
            ]
        );
        let rendered = format!("{ticket:?}");
        assert!(
            !rendered.contains(TICKET),
            "the ticket reached Debug output"
        );
    }

    #[test]
    fn shell_by_id_mints_one_ticket_and_presents_it_as_the_subprotocol() {
        let runtime = runtime();
        let director = runtime.block_on(spawn_director(200, None));
        let client = client_for(&director.base);
        let mut session = runtime
            .block_on(client.jobs().shell_session(JOB_ID, Some("/bin/zsh")))
            .unwrap();
        let output = runtime
            .block_on(session.next_output())
            .transpose()
            .unwrap()
            .unwrap();
        assert_eq!(output, "later");
        assert!(runtime.block_on(session.next_output()).is_none());
        assert_eq!(
            director.ticket_bodies(),
            [json!({"purpose": "shell", "shell": "/bin/zsh"})]
        );
        assert_eq!(director.job_reads(), 0); // a ticket needs no job lookup
        assert_eq!(
            director.handshakes(),
            [(format!("/orchestra/ws/shell/{JOB_ID}"), protocol())]
        );
    }

    /// The logs socket is admitted exactly like the others: a ticket minted for
    /// the dial, presented as the subprotocol, with no job lookup. The stream
    /// itself (`stream_logs`) mixes the blocking REST client into an async
    /// function, which reqwest's blocking client refuses on a runtime thread in
    /// debug builds, so the dial is exercised through the same primitives that
    /// function uses: the target, its handshake request, and the socket.
    #[test]
    fn logs_by_id_mints_one_ticket_per_dial_and_presents_it_as_the_subprotocol() {
        let runtime = runtime();
        let director = runtime.block_on(spawn_director(200, None));
        let client = client_for(&director.base);
        let mut socket = runtime
            .block_on(client.jobs().open_job_logs_socket(JOB_ID))
            .unwrap();
        assert_eq!(read_one(&runtime, &mut socket), "later");
        assert_eq!(director.ticket_bodies(), [json!({"purpose": "logs"})]);
        assert_eq!(director.job_reads(), 0);
        assert_eq!(
            director.handshakes(),
            [(format!("/orchestra/ws/logs/{JOB_ID}"), protocol())]
        );
    }

    #[test]
    fn lifecycle_by_id_mints_again_on_every_reconnect() {
        let runtime = runtime();
        let director = runtime.block_on(spawn_director(200, None));
        let client = client_for(&director.base);
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let subscriber = runtime.spawn(async move {
            client
                .subscribe_job_lifecycle_by_id(JOB_ID, move |event| {
                    sink.lock().unwrap().push(event)
                })
                .await
        });
        runtime.block_on(wait_until(|| director.handshakes().len() >= 3));
        subscriber.abort();
        assert_eq!(director.handshakes().len(), 3);
        assert_eq!(
            director.ticket_bodies(),
            vec![json!({"purpose": "lifecycle"}); 3]
        ); // one mint per dial
        assert_eq!(director.job_reads(), 0);
        for (uri, offered) in director.handshakes() {
            assert_eq!(
                (uri.as_str(), offered),
                (
                    format!("/orchestra/ws/lifecycle/{JOB_ID}").as_str(),
                    protocol()
                )
            );
        }
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .all(|event| event.state.as_deref() == Some("running")));
    }

    #[test]
    fn metrics_by_id_mints_one_ticket_per_dial() {
        let runtime = runtime();
        let director = runtime.block_on(spawn_director(200, None));
        let client = client_for(&director.base);
        assert_eq!(
            runtime.block_on(client.job_metrics_by_id(JOB_ID)).unwrap(),
            json!({"gpu": []})
        );
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        runtime
            .block_on(client.subscribe_job_metrics_by_id(
                JOB_ID,
                Duration::from_secs(1),
                move |metrics| sink.lock().unwrap().push(metrics),
            ))
            .unwrap();
        assert_eq!(
            director.ticket_bodies(),
            vec![json!({"purpose": "metrics"}); 2]
        );
        assert_eq!(director.job_reads(), 0);
        assert_eq!(
            director.handshakes(),
            [
                (
                    format!("/orchestra/ws/metrics/jobs/{JOB_ID}?interval=60"),
                    protocol()
                ),
                (
                    format!("/orchestra/ws/metrics/jobs/{JOB_ID}?interval=1"),
                    protocol()
                ),
            ]
        );
        assert_eq!(*seen.lock().unwrap(), [json!({"gpu": []})]);
    }

    #[test]
    fn without_a_ticket_the_by_id_surfaces_dial_by_job_key_exactly_as_before() {
        for status in [404, 503, 403] {
            let runtime = runtime();
            let director = runtime.block_on(spawn_director(status, None));
            let client = client_for(&director.base);
            let mut session = runtime
                .block_on(client.jobs().shell_session(JOB_ID, None))
                .unwrap();
            let output = runtime
                .block_on(session.next_output())
                .transpose()
                .unwrap()
                .unwrap();
            assert_eq!(output, "later");
            drop(session);
            assert_eq!(
                runtime.block_on(client.job_metrics_by_id(JOB_ID)).unwrap(),
                json!({"gpu": []})
            );
            let mut socket = runtime
                .block_on(client.jobs().open_job_logs_socket(JOB_ID))
                .unwrap();
            assert_eq!(read_one(&runtime, &mut socket), "later");
            let other = client_for(&director.base);
            let subscriber = runtime
                .spawn(async move { other.subscribe_job_lifecycle_by_id(JOB_ID, |_| {}).await });
            runtime.block_on(wait_until(|| director.handshakes().len() >= 4));
            subscriber.abort();
            assert_eq!(
                director.handshakes(),
                [
                    (
                        format!("/orchestra/ws/shell/{JOB_ID}?token=job-key-1&shell=%2Fbin%2Fbash"),
                        None
                    ),
                    (
                        "/orchestra/ws/metrics/jobs/job-key-1?interval=60".to_string(),
                        None
                    ),
                    ("/orchestra/ws/logs/job-key-1".to_string(), None),
                    ("/orchestra/ws/lifecycle/job-key-1".to_string(), None),
                ],
                "ticket status {status}"
            );
            // One mint attempt per dial, then the job is read for its key.
            assert_eq!(director.ticket_posts(), 4, "ticket status {status}");
            assert!(director.job_reads() >= 4, "ticket status {status}");
        }
    }

    #[test]
    fn an_unusable_ticket_ws_url_still_dials_by_ticket_on_the_clients_base() {
        let runtime = runtime();
        let director = runtime.block_on(spawn_director(200, Some("not a url")));
        let client = client_for(&director.base);
        assert_eq!(
            runtime.block_on(client.job_metrics_by_id(JOB_ID)).unwrap(),
            json!({"gpu": []})
        );
        assert_eq!(director.job_reads(), 0); // still a ticket, still no job lookup
        assert_eq!(
            director.handshakes(),
            [(
                format!("/orchestra/ws/metrics/jobs/{JOB_ID}?interval=60"),
                protocol()
            )]
        );
    }

    #[test]
    fn key_taking_surfaces_never_mint() {
        let runtime = runtime();
        let director = runtime.block_on(spawn_director(200, None));
        let client = client_for(&director.base);
        assert_eq!(
            runtime.block_on(client.job_metrics("job-key-1")).unwrap(),
            json!({"gpu": []})
        );
        let other = client_for(&director.base);
        let subscriber =
            runtime.spawn(async move { other.subscribe_job_lifecycle("job-key-1", |_| {}).await });
        runtime.block_on(wait_until(|| director.handshakes().len() >= 2));
        subscriber.abort();
        assert_eq!(director.http(), Vec::<String>::new());
        assert_eq!(
            director.handshakes(),
            [
                (
                    "/orchestra/ws/metrics/jobs/job-key-1?interval=60".to_string(),
                    None
                ),
                ("/orchestra/ws/lifecycle/job-key-1".to_string(), None),
            ]
        );
    }

    #[test]
    fn a_mint_that_cannot_be_sent_is_not_masked_by_a_legacy_attempt() {
        let runtime = runtime();
        // Nothing listens: the API is unreachable, so nothing can be resolved.
        let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let base = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        drop(listener);
        let client = client_for(&base);
        let shell = runtime
            .block_on(client.jobs().shell_session(JOB_ID, None))
            .err()
            .unwrap();
        let metrics = runtime
            .block_on(client.job_metrics_by_id(JOB_ID))
            .err()
            .unwrap();
        for error in [shell, metrics] {
            assert!(matches!(error, HyperCliError::Transport(_)), "{error:?}");
        }
    }

    // --- a ticketed dial refused at the handshake is retried once by job_key ---------------

    fn read_one(runtime: &tokio::runtime::Runtime, socket: &mut JobStream) -> String {
        let frame = runtime.block_on(socket.next()).unwrap().unwrap();
        frame.into_text().unwrap().to_string()
    }

    #[test]
    fn a_ticketed_dial_refused_at_the_handshake_is_retried_once_by_job_key() {
        let runtime = runtime();
        let director = runtime.block_on(spawn_director(200, None));
        // Backend is new with its key while Director is still old or keyless:
        // every ticketed upgrade is answered with HTTP 403.
        director.refuse_ticketed.store(true, Ordering::SeqCst);
        let client = client_for(&director.base);

        // Shell: the session works, over the legacy dial.
        let mut session = runtime
            .block_on(client.jobs().shell_session(JOB_ID, Some("/bin/zsh")))
            .unwrap();
        assert_eq!(
            runtime
                .block_on(session.next_output())
                .transpose()
                .unwrap()
                .unwrap(),
            "later"
        );
        // Metrics: a snapshot arrives, over the legacy dial.
        assert_eq!(
            runtime.block_on(client.job_metrics_by_id(JOB_ID)).unwrap(),
            json!({"gpu": []})
        );
        // Logs: the log stream's own dial, over the legacy dial.
        let mut logs = runtime
            .block_on(client.jobs().open_job_logs_socket(JOB_ID))
            .unwrap();
        assert_eq!(read_one(&runtime, &mut logs), "later");

        let handshakes = director.handshakes();
        assert_eq!(
            handshakes,
            [
                (format!("/orchestra/ws/shell/{JOB_ID}"), protocol()),
                (
                    format!("/orchestra/ws/shell/{JOB_ID}?token=job-key-1&shell=%2Fbin%2Fzsh"),
                    None
                ),
                (
                    format!("/orchestra/ws/metrics/jobs/{JOB_ID}?interval=60"),
                    protocol()
                ),
                (
                    "/orchestra/ws/metrics/jobs/job-key-1?interval=60".to_string(),
                    None
                ),
                (format!("/orchestra/ws/logs/{JOB_ID}"), protocol()),
                ("/orchestra/ws/logs/job-key-1".to_string(), None),
            ]
        );

        // Lifecycle reconnects forever: every dial is ticketed first, then by key.
        let other = client_for(&director.base);
        let subscriber =
            runtime.spawn(async move { other.subscribe_job_lifecycle_by_id(JOB_ID, |_| {}).await });
        runtime.block_on(wait_until(|| director.handshakes().len() >= 10));
        subscriber.abort();
        let handshakes = director.handshakes();
        for pair in handshakes[6..].chunks(2) {
            assert_eq!(
                pair,
                [
                    (format!("/orchestra/ws/lifecycle/{JOB_ID}"), protocol()),
                    ("/orchestra/ws/lifecycle/job-key-1".to_string(), None),
                ]
            );
        }
        // One mint per dial, then the key was read once for that dial's retry.
        assert_eq!(director.ticket_posts(), handshakes.len() / 2);
        assert_eq!(director.job_reads(), handshakes.len() / 2);
    }

    #[test]
    fn without_a_job_key_a_refused_ticketed_dial_surfaces_the_refusal() {
        let runtime = runtime();
        let director = runtime.block_on(spawn_director(200, None));
        director.refuse_ticketed.store(true, Ordering::SeqCst);
        director.with_job_key.store(false, Ordering::SeqCst);
        let client = client_for(&director.base);
        let shell = runtime
            .block_on(client.jobs().shell_session(JOB_ID, None))
            .err()
            .unwrap();
        let metrics = runtime
            .block_on(client.job_metrics_by_id(JOB_ID))
            .err()
            .unwrap();
        let logs = runtime
            .block_on(client.jobs().open_job_logs_socket(JOB_ID))
            .err()
            .unwrap();
        for error in [shell, metrics, logs] {
            assert!(matches!(error, HyperCliError::Transport(_)), "{error:?}");
            assert!(!error.to_string().contains("job-key"), "{error}");
        }
        assert_eq!(
            director.handshakes(),
            [
                (format!("/orchestra/ws/shell/{JOB_ID}"), protocol()),
                (
                    format!("/orchestra/ws/metrics/jobs/{JOB_ID}?interval=60"),
                    protocol()
                ),
                (format!("/orchestra/ws/logs/{JOB_ID}"), protocol()),
            ]
        );
    }

    #[test]
    fn the_legacy_retry_is_never_retried_again() {
        let runtime = runtime();
        let director = runtime.block_on(spawn_director(200, None));
        director.refuse_all.store(true, Ordering::SeqCst);
        let client = client_for(&director.base);
        assert!(runtime.block_on(client.job_metrics_by_id(JOB_ID)).is_err());
        assert_eq!(
            director.handshakes(),
            [
                (
                    format!("/orchestra/ws/metrics/jobs/{JOB_ID}?interval=60"),
                    protocol()
                ),
                (
                    "/orchestra/ws/metrics/jobs/job-key-1?interval=60".to_string(),
                    None
                ),
            ]
        );
    }

    // --- a ticket never rides a plaintext ws:// URL -----------------------------------------

    #[test]
    fn a_ticket_never_rides_a_plaintext_ws_url_unless_the_client_is_plain_http() {
        // A proxy reporting http made the API name a plaintext socket URL.
        let ticket = JobTicket::from_value(&json!({
            "job_id": JOB_ID, "ticket": TICKET,
            "ws_url": "ws://director.example.test/orchestra/ws/x",
        }));
        let tls_base = Url::parse("wss://api.example.test/orchestra/ws/metrics/jobs/x").unwrap();
        assert_eq!(
            ticket.socket_url(tls_base.clone()).as_str(),
            tls_base.as_str()
        );
        // Only a client configured for plain http (its own Director base is ws://) dials it.
        let plain_base = Url::parse("ws://localhost:8000/orchestra/ws/metrics/jobs/x").unwrap();
        assert_eq!(
            ticket.socket_url(plain_base).as_str(),
            "ws://director.example.test/orchestra/ws/x"
        );
    }
}
