//! Interactive job-shell and job-log streaming surfaces for
//! [`crate::JobsClient`]. Both mirror the sibling SDKs' semantics
//! (ts jobs.ts ShellSession, py shell.py and logs.py) over the orchestra
//! WebSocket plane. This session stays one-shot and caller-owned: a closed
//! session never reconnects; a new call dials a new socket.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio_tungstenite::{tungstenite::Message, MaybeTlsStream, WebSocketStream};

use crate::job_admission::{
    connect_job_stream, open_with_fallback, Handshake, JobSocketTarget, JobStream, JobTicketPurpose,
};
use crate::HyperCliError;

type ShellSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;
/// Interactive shell session over `/orchestra/ws/shell/{job_id}`.
///
/// Protocol: the client sends raw stdin text, or the xterm resize sequence
/// `\x1b[8;{rows};{cols}t` through [`ShellSession::resize`]; the server
/// sends raw stdout/stderr text frames. Received text goes to the
/// `on_output` callback; the session surfaces a close reason through
/// `on_close`. One socket per job shell: closing ends the session, and a
/// new [`HyperCliClient::job_shell`] call dials a fresh one.
pub struct ShellSession {
    socket: Option<ShellSocket>,
    closed: bool,
}

/// The legacy shell dial URL: the job key rides in the query, as it always has.
fn shell_legacy_url(mut ws_base: url::Url, job_id: &str, job_key: &str, shell: &str) -> url::Url {
    ws_base.set_path(&format!("orchestra/ws/shell/{job_id}"));
    ws_base
        .query_pairs_mut()
        .append_pair("token", job_key)
        .append_pair("shell", shell);
    ws_base
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn shell_connect(
    ws_base: url::Url,
    job_id: &str,
    job_key: &str,
    shell: &str,
    timeout: Duration,
) -> Result<ShellSession, HyperCliError> {
    if job_id.is_empty() {
        return Err(HyperCliError::InvalidResponse("job_id is required".into()));
    }
    if job_key.trim().is_empty() {
        return Err(HyperCliError::InvalidResponse(
            "job shell requires the job key".into(),
        ));
    }
    match connect_shell(
        JobSocketTarget::by_job_key(shell_legacy_url(ws_base, job_id, job_key, shell)),
        timeout,
    )
    .await?
    {
        Handshake::Open(session) => Ok(session),
        Handshake::Refused => Err(HyperCliError::Transport(
            "job shell connect failed: the job_key was refused".to_owned(),
        )),
    }
}

/// Dial one job shell socket: by ticket, which travels only as the
/// `Sec-WebSocket-Protocol` header, or by the legacy URL already carrying the
/// job key. A refusal of the upgrade is reported, not treated as a transport
/// error, so the caller can retry the dial by job key.
pub(crate) async fn connect_shell(
    target: JobSocketTarget,
    timeout: Duration,
) -> Result<Handshake<ShellSession>, HyperCliError> {
    let request = target.handshake_request("invalid job shell request")?;
    let socket =
        match tokio::time::timeout(timeout, tokio_tungstenite::connect_async(request)).await {
            Ok(result) => result,
            Err(_) => {
                return Err(HyperCliError::Transport(
                    "job shell connect timed out".into(),
                ));
            }
        };
    match socket {
        Ok((socket, _)) => Ok(Handshake::Open(ShellSession {
            socket: Some(socket),
            closed: false,
        })),
        Err(tokio_tungstenite::tungstenite::Error::Http(_)) => Ok(Handshake::Refused),
        Err(error) => Err(HyperCliError::Transport(format!(
            "job shell connect failed: {error}"
        ))),
    }
}

impl ShellSession {
    /// Whether the session is closed (a closed session never reopens).
    pub fn closed(&self) -> bool {
        self.closed
    }

    /// Send raw stdin text to the shell. Errors on a closed session or a
    /// failed write; a failed write marks the session closed.
    pub async fn send(&mut self, data: &str) -> Result<(), HyperCliError> {
        if self.closed {
            return Err(HyperCliError::InvalidResponse(
                "shell session is closed".into(),
            ));
        }
        let Some(socket) = self.socket.as_mut() else {
            return Err(HyperCliError::InvalidResponse(
                "shell session is closed".into(),
            ));
        };
        socket
            .send(Message::Text(data.to_owned().into()))
            .await
            .map_err(|error| {
                self.closed = true;
                HyperCliError::Transport(format!("job shell write failed: {error}"))
            })
    }

    /// Send the xterm terminal resize control sequence.
    pub async fn resize(&mut self, cols: u16, rows: u16) -> Result<(), HyperCliError> {
        self.send(&format!("\x1b[8;{rows};{cols}t")).await
    }

    /// Read the next output frame the shell produced, or `None` when the
    /// socket has closed. Binary frames decode lossily as text, exactly
    /// like the sibling SDKs' readers.
    pub async fn next_output(&mut self) -> Option<Result<String, HyperCliError>> {
        let socket = self.socket.as_mut()?;
        match socket.next().await {
            Some(Ok(Message::Text(text))) => Some(Ok(text.to_string())),
            Some(Ok(Message::Binary(bytes))) => {
                Some(Ok(String::from_utf8_lossy(&bytes).into_owned()))
            }
            Some(Ok(Message::Close(frame))) => {
                self.closed = true;
                let _ = frame;
                None
            }
            Some(Ok(_)) => None,
            Some(Err(error)) => {
                self.closed = true;
                Some(Err(HyperCliError::Transport(format!(
                    "job shell read failed: {error}"
                ))))
            }
            None => {
                self.closed = true;
                None
            }
        }
    }

    /// Drive the session until the shell closes: every output frame goes to
    /// `on_output`, then `on_close` receives the close reason text (or the
    /// error string when the socket failed).
    pub async fn pump<F, C>(&mut self, mut on_output: F, on_close: C) -> Result<(), HyperCliError>
    where
        F: FnMut(&str),
        C: FnOnce(&str),
    {
        loop {
            match self.next_output().await {
                Some(Ok(line)) => on_output(&line),
                Some(Err(error)) => {
                    let detail = error.to_string();
                    on_close(&detail);
                    return Err(error);
                }
                None => {
                    on_close("connection closed");
                    return Ok(());
                }
            }
        }
    }

    /// Close the shell session; subsequent sends fail and reads end.
    pub async fn close(&mut self) {
        self.closed = true;
        if let Some(mut socket) = self.socket.take() {
            let _ = socket.close(None).await;
        }
    }
}

/// Bounded initial-fetch constants (py logs.py defaults).
const DEFAULT_MAX_INITIAL_LINES: usize = 1000;

/// Terminal job states the log stream stops on; mirrors py logs.py.
const LOG_STREAM_TERMINAL_STATES: [&str; 4] = ["succeeded", "failed", "canceled", "terminated"];

/// Split a REST log dump into lines, newest last, bounded to `tail`.
fn split_log_lines(dump: &str, tail: usize) -> Vec<String> {
    let trimmed = dump.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let lines: Vec<String> = trimmed.split('\n').map(str::to_owned).collect();
    if tail > 0 && lines.len() > tail {
        lines[lines.len() - tail..].to_vec()
    } else {
        lines
    }
}

impl crate::JobsClient<'_> {
    /// Connect to a running job's interactive shell
    /// (`/orchestra/ws/shell/{job_id}`). The dial is admitted by a ticket
    /// minted for it that names the shell; a deployment that issues no ticket,
    /// or refuses the ticket at the handshake, is dialed with the job key,
    /// like [`crate::JobsClient::shell_session_with_key`]. One session per
    /// socket, no reconnection.
    pub async fn shell_session(
        &self,
        job_id: &str,
        shell: Option<&str>,
    ) -> Result<ShellSession, HyperCliError> {
        if job_id.is_empty() {
            return Err(HyperCliError::InvalidResponse("job_id is required".into()));
        }
        let shell = shell.unwrap_or("/bin/bash");
        let ws_base = self.client.product_ws_url(&[""])?;
        let retry_base = ws_base.clone();
        let target =
            self.client
                .job_socket_target(
                    job_id,
                    JobTicketPurpose::Shell,
                    Some(shell),
                    &["orchestra", "ws", "shell", job_id],
                    |job_key| async move {
                        Ok(shell_legacy_url(ws_base.clone(), job_id, &job_key, shell))
                    },
                )
                .await?;
        open_with_fallback(
            target,
            |dial| connect_shell(dial, Duration::from_secs(10)),
            || async move {
                self.client
                    .legacy_job_target(job_id, |job_key| async move {
                        Ok(shell_legacy_url(retry_base, job_id, &job_key, shell))
                    })
                    .await
            },
            &format!("job {job_id} (shell)"),
        )
        .await
    }

    /// The expanded shell-dial form with the job key already in hand.
    pub async fn shell_session_with_key(
        &self,
        job_id: &str,
        job_key: &str,
        shell: Option<&str>,
    ) -> Result<ShellSession, HyperCliError> {
        let ws_base = self.client.product_ws_url(&[""])?;
        shell_connect(
            ws_base,
            job_id,
            job_key,
            shell.unwrap_or("/bin/bash"),
            Duration::from_secs(10),
        )
        .await
    }

    /// stream_logs: fetch existing logs ONCE over REST (bounded), stream
    /// live lines over the job's WebSocket, then fetch the final logs ONCE
    /// more after the job reaches a terminal state (py logs.py stream_logs
    /// semantics: log REST polling is forbidden; only job STATE is polled).
    pub async fn stream_logs<F>(&self, job_id: &str, on_line: F) -> Result<(), HyperCliError>
    where
        F: FnMut(&str),
    {
        self.stream_logs_until(job_id, &[], true, true, DEFAULT_MAX_INITIAL_LINES, on_line)
            .await
    }

    /// The full tuning surface: custom stop states, initial/final fetch
    /// toggles, and the initial-line bound.
    #[allow(clippy::too_many_arguments)]
    pub async fn stream_logs_until<F>(
        &self,
        job_id: &str,
        until_states: &[&str],
        fetch_initial: bool,
        fetch_final: bool,
        max_initial_lines: usize,
        mut on_line: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(&str),
    {
        let stop_states: Vec<String> = if until_states.is_empty() {
            LOG_STREAM_TERMINAL_STATES
                .iter()
                .map(|state| (*state).to_owned())
                .collect()
        } else {
            until_states
                .iter()
                .map(|state| (*state).to_owned())
                .collect()
        };
        let max_initial_lines = max_initial_lines.max(1);
        let mut job = self.get(job_id)?;
        // Wait while the job is pending or queued, polling state only.
        while matches!(job.state.as_str(), "pending" | "queued") {
            tokio::time::sleep(Duration::from_secs(2)).await;
            job = self.get(job_id)?;
        }
        if stop_states.iter().any(|state| state == &job.state) {
            // Terminal already: optional final fetch, no stream leg.
            if fetch_final {
                for line in split_log_lines(&self.logs(job_id)?, max_initial_lines) {
                    on_line(&line);
                }
            }
            return Ok(());
        }
        // One bounded initial fetch while running.
        if fetch_initial && job.state == "running" {
            for line in split_log_lines(&self.logs(job_id)?, max_initial_lines) {
                on_line(&line);
            }
        }
        // Stream leg, admitted by a ticket minted for this dial or, when the
        // API issues none or refuses the ticket, by the job key. No polling;
        // bounded by terminal-state polling of the job itself.
        let mut socket = self.open_job_logs_socket(job_id).await?;
        loop {
            tokio::select! {
                maybe_frame = socket.next() => {
                    match maybe_frame {
                        Some(Ok(Message::Text(text))) => on_line(&text),
                        Some(Ok(Message::Binary(bytes))) => {
                            on_line(&String::from_utf8_lossy(&bytes));
                        }
                        Some(Ok(Message::Close(_))) | None => break,
                        Some(Ok(_)) => {}
                        Some(Err(error)) => {
                            // Socket loss ends the live stream; state and the
                            // final fetch decide the rest, mirroring the
                            // bounded-lossy sibling behavior.
                            let _ = error;
                            break;
                        }
                    }
                }
                _ = tokio::time::sleep(Duration::from_secs(2)) => {
                    let current = self.get(job_id)?;
                    if stop_states.contains(&current.state) {
                        break;
                    }
                }
            }
        }
        let _ = socket.close(None).await;
        if fetch_final {
            for line in split_log_lines(&self.logs(job_id)?, max_initial_lines) {
                on_line(&line);
            }
        }
        Ok(())
    }

    /// The logs socket for one dial: by admission ticket when the API issues
    /// one, otherwise by the job key exactly as before.
    pub(crate) async fn job_logs_target(
        &self,
        job_id: &str,
    ) -> Result<JobSocketTarget, HyperCliError> {
        self.client
            .job_socket_target(
                job_id,
                JobTicketPurpose::Logs,
                None,
                &["orchestra", "ws", "logs", job_id],
                |job_key| async move {
                    self.client
                        .product_ws_url(&["orchestra", "ws", "logs", &job_key])
                },
            )
            .await
    }

    /// Open the log stream's socket: by the ticket minted for this dial, or,
    /// when the API issues none or refuses the ticket at the handshake, once
    /// by the job key.
    pub(crate) async fn open_job_logs_socket(
        &self,
        job_id: &str,
    ) -> Result<JobStream, HyperCliError> {
        let target = self.job_logs_target(job_id).await?;
        open_with_fallback(
            target,
            |dial| connect_job_stream(dial, "invalid job logs request"),
            || async move {
                self.client
                    .legacy_job_target(job_id, |job_key| async move {
                        self.client
                            .product_ws_url(&["orchestra", "ws", "logs", &job_key])
                    })
                    .await
            },
            &format!("job {job_id} (logs)"),
        )
        .await
    }

    /// fetch_logs: the bounded one-time REST read as a line list
    /// (py fetch_logs).
    pub fn fetch_log_lines(
        &self,
        job_id: &str,
        tail: Option<usize>,
    ) -> Result<Vec<String>, HyperCliError> {
        let tail = tail.unwrap_or(DEFAULT_MAX_INITIAL_LINES);
        Ok(split_log_lines(&self.logs(job_id)?, tail))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ClientConfig, HyperCliClient};
    use mockito::Server;
    use secrecy::SecretString;
    use serde_json::json;
    use std::sync::Arc;
    use url::Url;

    fn client_with(product_base: url::Url) -> HyperCliClient {
        HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse("https://unused.example/agents").unwrap(),
                api_key: SecretString::from("secret"),
                trace_file: None,
                timeout: None,
            },
            product_base,
        )
        .unwrap()
    }

    #[test]
    fn split_log_lines_bounds_the_tail() {
        assert!(split_log_lines("", 10).is_empty());
        assert!(split_log_lines(" \n \n ", 10).is_empty());
        assert_eq!(split_log_lines("a\nb\nc", 10), vec!["a", "b", "c"]);
        assert_eq!(split_log_lines("a\nb\nc", 2), vec!["b", "c"]);
        // Falsy bounds (py tail falsiness) never truncate to nothing.
        assert_eq!(split_log_lines("a", 0), vec!["a"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn shell_session_sends_stdin_resize_and_reads_until_close() {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let observed = Arc::new(std::sync::Mutex::new(None::<String>));
        let observed_writer = Arc::clone(&observed);
        let server = tokio::spawn(async move {
            let connection = listener.accept().await.unwrap().0;
            let writer = Arc::clone(&observed_writer);
            let mut socket = tokio_tungstenite::accept_hdr_async(
                connection,
                #[allow(clippy::result_large_err)]
                move |request: &tokio_tungstenite::tungstenite::handshake::server::Request,
                      response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    *writer.lock().unwrap() = Some(request.uri().to_string());
                    Ok::<_, tokio_tungstenite::tungstenite::http::Response<Option<String>>>(response)
                },
            )
            .await
            .unwrap();
            let stdin = socket.next().await.unwrap().unwrap();
            assert_eq!(stdin.to_text().unwrap(), "ls -la\n");
            let resize = socket.next().await.unwrap().unwrap();
            assert_eq!(resize.to_text().unwrap(), "\u{1b}[8;24;80t");
            socket
                .send(Message::Text("total 0\n".into()))
                .await
                .unwrap();
            socket.close(None).await.unwrap();
        });

        let product_base = Url::parse(&format!("http://{address}")).unwrap();
        let client = client_with(product_base);
        let mut session = client
            .jobs()
            .shell_session_with_key("11111111-1111-4111-8111-111111111111", "job-key-1", None)
            .await
            .unwrap();
        assert!(!session.closed());
        session.send("ls -la\n").await.unwrap();
        session.resize(80, 24).await.unwrap();
        let revealed = session.next_output().await.transpose().unwrap().unwrap();
        assert_eq!(revealed, "total 0\n");
        assert!(session.next_output().await.is_none());
        assert!(session.closed());
        // A closed session never silently reopens.
        assert!(session.send("again\n").await.is_err());
        server.abort();
        let uri = observed.lock().unwrap().clone().unwrap();
        assert!(
            uri.contains("/orchestra/ws/shell/11111111-1111-4111-8111-111111111111"),
            "{uri}"
        );
        assert!(uri.contains("token=job-key-1"), "{uri}");
        // The default shell value percent-encodes in the query like any value
        // pair would on the wire.
        assert!(uri.contains("shell=%2Fbin%2Fbash"), "{uri}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn shell_session_requires_an_identity_and_a_key() {
        let client = client_with(Url::parse("http://127.0.0.1:1").unwrap());
        assert!(client
            .jobs()
            .shell_session_with_key("", "key", None)
            .await
            .is_err());
        assert!(client
            .jobs()
            .shell_session_with_key("job-1", "", None)
            .await
            .is_err());
    }

    #[test]
    fn fetch_log_lines_bounce_through_the_rest_logs_read() {
        let mut server = Server::new();
        let mock = server
            .mock("GET", "/api/jobs/11111111-1111-4111-8111-111111111111/logs")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"logs": "one\ntwo\nthree\nfour"}).to_string())
            .expect(2)
            .create();
        let client = HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse("https://unused.example/agents").unwrap(),
                api_key: SecretString::from("secret"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap();
        let lines = client
            .jobs()
            .fetch_log_lines("11111111-1111-4111-8111-111111111111", Some(2))
            .unwrap();
        assert_eq!(lines, vec!["three", "four"]);
        let all = client
            .jobs()
            .fetch_log_lines("11111111-1111-4111-8111-111111111111", None)
            .unwrap();
        assert_eq!(all, vec!["one", "two", "three", "four"]);
        mock.assert();
    }
}
