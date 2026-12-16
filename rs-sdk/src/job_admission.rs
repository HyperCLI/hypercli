//! GPU job sockets authenticate directly with the product client's bearer.

use secrecy::ExposeSecret;
use tokio_tungstenite::{connect_async, tungstenite::Error, MaybeTlsStream, WebSocketStream};
use url::Url;

use crate::{HyperCliClient, HyperCliError};

pub(crate) type JobStream = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

/// Keep the credential-bearing URL private and out of Debug and errors.
pub(crate) struct JobSocket(Url);

impl HyperCliClient {
    /// Both Director sockets and published-port mints start at the product root.
    pub(crate) fn job_admission_base(&self, job_id: &str) -> Result<Url, HyperCliError> {
        if job_id.trim().is_empty()
            || matches!(job_id, "." | "..")
            || job_id.chars().any(char::is_control)
        {
            return Err(HyperCliError::InvalidResponse("invalid job_id".into()));
        }
        if self.api_key.expose_secret().trim().is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "job access requires a bearer credential".into(),
            ));
        }
        let invalid =
            || HyperCliError::InvalidResponse("invalid HTTP(S) product base for job access".into());
        let mut url = Url::parse(&self.product_api_base()).map_err(|_| invalid())?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.has_host()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(invalid());
        }
        if url.path().ends_with("/api") {
            url.path_segments_mut().map_err(|_| invalid())?.pop();
        }
        Ok(url)
    }

    pub(crate) fn job_socket(
        &self,
        path: &[&str],
        job_id: &str,
        option: Option<(&str, &str)>,
    ) -> Result<JobSocket, HyperCliError> {
        let mut url = self.job_admission_base(job_id)?;
        let scheme = if url.scheme() == "http" { "ws" } else { "wss" };
        url.set_scheme(scheme)
            .map_err(|_| HyperCliError::InvalidResponse("invalid job socket scheme".into()))?;
        url.path_segments_mut()
            .expect("HTTP(S) product base")
            .pop_if_empty()
            .extend(["orchestra", "ws"])
            .extend(path)
            .push(job_id);
        if let Some((key, value)) = option {
            url.query_pairs_mut().append_pair(key, value);
        }
        url.query_pairs_mut()
            .append_pair("token", self.api_key.expose_secret());
        Ok(JobSocket(url))
    }
}

impl JobSocket {
    pub(crate) async fn connect(&self) -> Result<JobStream, HyperCliError> {
        match connect_async(self.0.as_str()).await {
            Ok((socket, _)) => Ok(socket),
            Err(Error::Http(response)) => Err(HyperCliError::Status(response.status())),
            Err(_) => Err(HyperCliError::Transport(
                "job socket connection failed".into(),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ClientConfig, HyperCliClient};
    use futures_util::{SinkExt, StreamExt};
    use secrecy::SecretString;
    use serde_json::json;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
    use tokio_tungstenite::tungstenite::protocol::Role;
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::WebSocketStream;

    const JOB_ID: &str = "11111111-1111-4111-8111-111111111111";
    const ACCOUNT: &str = "fake.account.a+b/=&?#";

    #[test]
    fn bearer_job_sockets_use_only_the_product_base_and_account() {
        let rt = runtime();
        let director = rt.block_on(spawn_director(false));
        let client = client_for(&director.base);
        let mut logs = rt
            .block_on(client.jobs().open_job_logs_socket(JOB_ID))
            .unwrap();
        assert_eq!(read_one(&rt, &mut logs), "later");
        let mut shell = rt
            .block_on(client.jobs().shell_session(JOB_ID, Some("/bin/zsh&x=+")))
            .unwrap();
        assert_eq!(rt.block_on(shell.next_output()).unwrap().unwrap(), "later");
        assert_eq!(
            rt.block_on(client.job_metrics_by_id(JOB_ID)).unwrap(),
            json!({"gpu":[]})
        );
        let mut frames = Vec::new();
        rt.block_on(
            client.subscribe_job_metrics_by_id(JOB_ID, Duration::from_secs(7), |frame| {
                frames.push(frame)
            }),
        )
        .unwrap();
        assert_eq!(frames, [json!({"gpu":[]})]);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        rt.block_on(async {
            let subscription = client.subscribe_job_lifecycle_by_id(JOB_ID, |event| {
                assert_eq!(event.state.as_deref(), Some("running"));
                tx.send(()).unwrap();
            });
            tokio::select! {
                result = subscription => panic!("subscription ended: {result:?}"),
                _ = tokio::time::sleep(Duration::from_secs(3)) => panic!("missing reconnect"),
                _ = async { rx.recv().await.unwrap(); rx.recv().await.unwrap(); } => {}
            }
        });
        let seen = director.handshakes.lock().unwrap();
        assert!(seen.len() >= 6);
        let token = "fake.account.a%2Bb%2F%3D%26%3F%23";
        for ((uri, protocol), path) in seen.iter().zip(
            [
                format!("logs/{JOB_ID}?"),
                format!("shell/{JOB_ID}?shell=%2Fbin%2Fzsh%26x%3D%2B&"),
                format!("metrics/jobs/{JOB_ID}?interval=60&"),
                format!("metrics/jobs/{JOB_ID}?interval=7&"),
            ]
            .into_iter()
            .chain(std::iter::repeat(format!("lifecycle/{JOB_ID}?"))),
        ) {
            assert_eq!(uri, &format!("/prefix/orchestra/ws/{path}token={token}"));
            assert!(protocol.is_none());
        }
    }

    #[test]
    fn bearer_job_refusal_has_status_without_fallback_or_secrets() {
        let rt = runtime();
        let director = rt.block_on(spawn_director(true));
        let client = client_for(&director.base);
        for error in [
            rt.block_on(client.jobs().shell_session(JOB_ID, None))
                .err()
                .unwrap(),
            rt.block_on(client.job_metrics_by_id(JOB_ID)).unwrap_err(),
            rt.block_on(client.jobs().open_job_logs_socket(JOB_ID))
                .err()
                .unwrap(),
        ] {
            assert_eq!(error.status(), Some(reqwest::StatusCode::FORBIDDEN));
            assert!(!format!("{error} {error:?}").contains("fake.account"));
        }
        assert_eq!(director.handshakes.lock().unwrap().len(), 3);
    }

    #[test]
    fn bearer_job_metrics_error_does_not_repeat_the_request() {
        let rt = runtime();
        let director = rt.block_on(spawn_director(false));
        let client = client_for(&director.base);
        let error = rt.block_on(client.job_metrics_by_id("echo")).unwrap_err();
        assert!(matches!(error, HyperCliError::InvalidResponse(_)));
        assert!(!format!("{error} {error:?}").contains("fake.account"));
    }

    #[test]
    fn bearer_job_transport_error_omits_request_url() {
        let rt = runtime();
        let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let base = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let client = client_for(&base);
        rt.spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = stream
                .write_all(b"invalid handshake fake.account\r\n\r\n")
                .await;
        });
        let error = rt.block_on(client.job_metrics_by_id(JOB_ID)).unwrap_err();
        assert!(matches!(error, HyperCliError::Transport(_)));
        let rendered = format!("{error} {error:?}");
        assert!(!rendered.contains("fake.account") && !rendered.contains("token="));
    }

    #[test]
    fn bearer_job_base_and_segment_policy() {
        let mut client = client_for(&Url::parse("https://product.test:8443/path/api/").unwrap());
        let socket = client.job_socket(&["logs"], "a/b?#%", None).unwrap();
        assert_eq!(socket.0.as_str(), "wss://product.test:8443/path/orchestra/ws/logs/a%2Fb%3F%23%25?token=fake.account.a%2Bb%2F%3D%26%3F%23");
        for id in ["", " ", ".", "..", "a\nb"] {
            assert!(client.job_socket(&["logs"], id, None).is_err());
        }
        client.api_key = SecretString::from("");
        assert!(client.job_socket(&["logs"], JOB_ID, None).is_err());
        for base in [
            "ws://product.test",
            "wss://product.test",
            "ftp://product.test",
            "https://product.test?token=x",
            "https://a@product.test",
            "https://product.test/#x",
        ] {
            assert!(client_for(&Url::parse(base).unwrap())
                .job_socket(&["logs"], JOB_ID, None)
                .is_err());
        }
    }

    fn frame_for(path: &str) -> String {
        if path.starts_with("/prefix/orchestra/ws/lifecycle") {
            json!({"event": "job_lifecycle_tick", "job_id": JOB_ID, "state": "running"}).to_string()
        } else if path.starts_with("/prefix/orchestra/ws/metrics/jobs/echo?") {
            json!({"event": "metrics_error", "detail": path}).to_string()
        } else if path.starts_with("/prefix/orchestra/ws/metrics") {
            json!({"event": "metrics_snapshot", "data": {"gpu": []}}).to_string()
        } else {
            "later".to_owned()
        }
    }

    /// One socket handshake the stand-in saw: the request URI and the
    /// `Sec-WebSocket-Protocol` header the client offered.
    type SeenHandshake = (String, Option<String>);

    struct Director {
        base: Url,
        handshakes: Arc<Mutex<Vec<SeenHandshake>>>,
    }

    async fn spawn_director(refuse: bool) -> Director {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = Url::parse(&format!(
            "http://{}/prefix/api/",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let handshakes = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&handshakes);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut reader = BufReader::new(&mut stream);
                let mut head = String::new();
                while !head.ends_with("\r\n\r\n") {
                    assert_ne!(reader.read_line(&mut head).await.unwrap(), 0);
                }
                let path = head.split_whitespace().nth(1).unwrap();
                let offered = header(&head, "sec-websocket-protocol").map(str::to_owned);
                // Record REST attempts too: only direct upgrades are expected.
                seen.lock().unwrap().push((path.to_owned(), offered));
                if refuse || header(&head, "upgrade").is_none() {
                    let _ = stream
                        .write_all(
                            b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nfake.account",
                        )
                        .await;
                    continue;
                }
                let accept =
                    derive_accept_key(header(&head, "sec-websocket-key").unwrap().as_bytes());
                let response = format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n");
                stream.write_all(response.as_bytes()).await.unwrap();
                let mut socket = WebSocketStream::from_raw_socket(stream, Role::Server, None).await;
                let _ = socket.send(Message::Text(frame_for(path).into())).await;
                let _ = socket.close(None).await;
            }
        });
        Director { base, handshakes }
    }

    fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
        head.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name).then(|| value.trim())
        })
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
                api_key: SecretString::from(ACCOUNT),
                trace_file: None,
                timeout: None,
            },
            base.clone(),
        )
        .unwrap()
    }

    fn read_one(runtime: &tokio::runtime::Runtime, socket: &mut JobStream) -> String {
        let frame = runtime.block_on(socket.next()).unwrap().unwrap();
        frame.into_text().unwrap().to_string()
    }
}
