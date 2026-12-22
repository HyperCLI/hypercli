//! Interactive job-shell and job-log streaming surfaces for
//! [`crate::JobsClient`]. Both mirror the sibling SDKs' semantics
//! (ts jobs.ts ShellSession, py shell.py and logs.py) over the orchestra
//! WebSocket plane. This session stays one-shot and caller-owned: a closed
//! session never reconnects; a new call dials a new socket.

use std::future::Future;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::{Error as SocketError, Message};

use crate::job_admission::JobStream;
use crate::HyperCliError;

/// Interactive shell session over `/orchestra/ws/shell/{job_id}`.
///
/// Protocol: the client sends raw stdin text, or the xterm resize sequence
/// `\x1b[8;{rows};{cols}t` through [`ShellSession::resize`]; the server
/// sends raw stdout/stderr text frames. Received text goes to the
/// `on_output` callback; the session surfaces a close reason through
/// `on_close`. One socket per job shell: closing ends the session, and a
/// new [`crate::JobsClient::shell_session`] call dials a fresh one.
pub struct ShellSession {
    socket: Option<JobStream>,
    closed: bool,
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

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
enum LogFrame {
    LogSnapshot {
        logs: String,
    },
    Log {
        log: String,
    },
    #[serde(other)]
    Unknown,
}

fn decode_log_frame(
    bytes: &[u8],
    received_snapshot: bool,
) -> Result<Option<String>, HyperCliError> {
    match serde_json::from_slice(bytes) {
        Ok(LogFrame::LogSnapshot { logs }) if !received_snapshot => Ok(Some(logs)),
        Ok(LogFrame::Log { log }) if received_snapshot => Ok(Some(log)),
        Ok(LogFrame::Unknown) => Ok(None),
        _ => Err(HyperCliError::InvalidResponse(
            "invalid job log frame".into(),
        )),
    }
}

async fn consume_logs(
    socket: &mut (impl futures_util::Stream<Item = Result<Message, SocketError>> + Unpin),
    terminal: impl Future<Output = Result<(), HyperCliError>>,
    mut emit: impl FnMut(&str, bool) -> Result<(), HyperCliError>,
) -> Result<(), HyperCliError> {
    let mut received_snapshot = false;
    // Keep the entire poll loop alive across frames, including in-flight reads.
    tokio::pin!(terminal);
    loop {
        let message = tokio::select! {
            biased;
            result = &mut terminal => {
                result?;
                if received_snapshot {
                    return Ok(());
                }
                break;
            }
            frame = socket.next() => match frame {
                Some(Ok(message)) => message,
                _ => break,
            },
        };
        match message {
            Message::Close(frame) => {
                if received_snapshot && frame.is_none_or(|frame| frame.code == CloseCode::Normal) {
                    return Ok(());
                }
                break;
            }
            Message::Text(_) | Message::Binary(_) => {
                if let Some(text) = decode_log_frame(&message.into_data(), received_snapshot)? {
                    emit(&text, !received_snapshot)?;
                    received_snapshot = true;
                }
            }
            // Tungstenite queues the pong and flushes it on the next read.
            _ => {}
        }
    }
    Err(HyperCliError::Transport(
        "job log stream ended unexpectedly".into(),
    ))
}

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
    async fn starting_log_state(&self, job_id: &str) -> Result<String, HyperCliError> {
        loop {
            let state = self.stream_job_state(job_id).await?.state;
            if !matches!(state.as_str(), "pending" | "queued") {
                return Ok(state);
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    }

    /// Follow Director's authoritative snapshot and then each live log in order.
    /// The callback's second argument is true only for the snapshot. Jobs already
    /// terminal use one persisted snapshot instead of opening a live socket.
    pub async fn follow_logs(
        &self,
        job_id: &str,
        mut emit: impl FnMut(&str, bool) -> Result<(), HyperCliError>,
    ) -> Result<(), HyperCliError> {
        let state = self.starting_log_state(job_id).await?;
        if crate::jobs::TERMINAL_JOB_STATES.contains(&state.as_str()) {
            return emit(&self.stream_log_dump(job_id).await?, true);
        }
        let mut socket = self.open_job_logs_socket(job_id).await?;
        let terminal = async {
            loop {
                tokio::time::sleep(Duration::from_secs(2)).await;
                let job = self.stream_job_state(job_id).await?;
                if crate::jobs::TERMINAL_JOB_STATES.contains(&job.state.as_str()) {
                    return Ok(());
                }
            }
        };
        let result = consume_logs(&mut socket, terminal, emit).await;
        let _ = socket.close(None).await;
        result
    }

    /// Connect to a running job's interactive shell
    pub async fn shell_session(
        &self,
        job_id: &str,
        shell: Option<&str>,
    ) -> Result<ShellSession, HyperCliError> {
        let target = self.client.job_socket(
            &["shell"],
            job_id,
            Some(("shell", shell.unwrap_or("/bin/bash"))),
        )?;
        let socket = tokio::time::timeout(Duration::from_secs(10), target.connect())
            .await
            .map_err(|_| HyperCliError::Transport("job shell connect timed out".into()))??;
        Ok(ShellSession {
            socket: Some(socket),
            closed: false,
        })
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
        let state = self.starting_log_state(job_id).await?;
        if stop_states.contains(&state) {
            // Terminal already: optional final fetch, no stream leg.
            if fetch_final {
                for line in split_log_lines(&self.stream_log_dump(job_id).await?, max_initial_lines)
                {
                    on_line(&line);
                }
            }
            return Ok(());
        }
        // One bounded initial fetch while running.
        if fetch_initial && state == "running" {
            for line in split_log_lines(&self.stream_log_dump(job_id).await?, max_initial_lines) {
                on_line(&line);
            }
        }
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
                    let current = self.stream_job_state(job_id).await?;
                    if stop_states.contains(&current.state) {
                        break;
                    }
                }
            }
        }
        let _ = socket.close(None).await;
        if fetch_final {
            for line in split_log_lines(&self.stream_log_dump(job_id).await?, max_initial_lines) {
                on_line(&line);
            }
        }
        Ok(())
    }

    pub(crate) async fn open_job_logs_socket(
        &self,
        job_id: &str,
    ) -> Result<JobStream, HyperCliError> {
        self.client
            .job_socket(&["logs"], job_id, None)?
            .connect()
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

    #[tokio::test]
    async fn director_log_stream_drains_snapshot_and_live_frames_before_clean_close() {
        let mut frames = futures_util::stream::iter([
            Ok(Message::Text(
                r#"{"event":"log_snapshot","logs":"a\nb"}"#.into(),
            )),
            Ok(Message::Ping(Vec::new().into())),
            Ok(Message::Text(r#"{"event":"other"}"#.into())),
            Ok(Message::Text(r#"{"event":"log","log":"東京"}"#.into())),
            Ok(Message::Binary(
                br#"{"event":"log","log":"last"}"#.to_vec().into(),
            )),
            Ok(Message::Text(r#"{"event":"log","log":"last"}"#.into())),
            Ok(Message::Close(None)),
        ]);
        let mut received = Vec::new();
        consume_logs(&mut frames, std::future::pending(), |text, initial| {
            received.push((text.to_owned(), initial));
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(
            received,
            [
                ("a\nb".into(), true),
                ("東京".into(), false),
                ("last".into(), false),
                ("last".into(), false)
            ]
        );
    }

    #[tokio::test]
    async fn constant_log_traffic_cannot_starve_the_terminal_check() {
        let first = Ok(Message::Text(
            r#"{"event":"log_snapshot","logs":"first"}"#.into(),
        ));
        let live = || Ok(Message::Text(r#"{"event":"log","log":"more"}"#.into()));
        let mut frames = futures_util::stream::iter(
            std::iter::once(first).chain(std::iter::repeat_with(live).take(100)),
        );
        let mut polls = 0;
        let terminal = std::future::poll_fn(|_| {
            polls += 1;
            if polls == 4 {
                std::task::Poll::Ready(Ok(()))
            } else {
                std::task::Poll::Pending
            }
        });
        let mut count = 0;
        consume_logs(&mut frames, terminal, |_, _| {
            count += 1;
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(count, 3);
    }

    #[tokio::test]
    async fn bad_log_frames_and_abnormal_closures_fail_without_echoing_content() {
        use tokio_tungstenite::tungstenite::protocol::CloseFrame;
        for invalid in [
            r#"{"event":"log","log":"SENTINEL"}"#,
            r#"{"event":"log_snapshot","logs":1}"#,
            "SENTINEL",
        ] {
            assert!(decode_log_frame(invalid.as_bytes(), false).is_err());
        }
        for end in [
            Some(Ok(Message::Close(Some(CloseFrame {
                code: CloseCode::Policy,
                reason: "SENTINEL".into(),
            })))),
            Some(Ok(Message::Text(
                r#"{"event":"log_snapshot","logs":"SENTINEL"}"#.into(),
            ))),
            Some(Ok(Message::Text(r#"{"event":"log","log":false}"#.into()))),
            Some(Err(tokio_tungstenite::tungstenite::Error::ConnectionClosed)),
            None,
        ] {
            let first = Ok(Message::Text(
                r#"{"event":"log_snapshot","logs":""}"#.into(),
            ));
            let mut socket = futures_util::stream::iter(std::iter::once(first).chain(end));
            let mut count = 0;
            let err = consume_logs(&mut socket, std::future::pending(), |_, _| {
                count += 1;
                Ok(())
            })
            .await
            .unwrap_err();
            assert_eq!(count, 1);
            assert!(!err.to_string().contains("SENTINEL"));
        }
    }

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
            .shell_session("11111111-1111-4111-8111-111111111111", None)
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
        assert!(uri.contains("token=secret"), "{uri}");
        // The default shell value percent-encodes in the query like any value
        // pair would on the wire.
        assert!(uri.contains("shell=%2Fbin%2Fbash"), "{uri}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn shell_session_requires_an_identity_and_a_credential() {
        let mut client = client_with(Url::parse("http://127.0.0.1:1").unwrap());
        assert!(matches!(
            client.jobs().shell_session("", None).await,
            Err(HyperCliError::InvalidResponse(_))
        ));
        client.api_key = SecretString::from("");
        assert!(matches!(
            client.jobs().shell_session("job-1", None).await,
            Err(HyperCliError::InvalidResponse(_))
        ));
    }

    #[tokio::test]
    async fn terminal_job_stream_reads_state_and_bounded_final_logs() {
        let mut server = Server::new_async().await;
        let state = server
            .mock("GET", "/api/jobs/job")
            .match_header("authorization", "Bearer secret")
            .with_body(r#"{"job_id":"job","state":"succeeded"}"#)
            .create_async()
            .await;
        let logs = server
            .mock("GET", "/api/jobs/job/logs")
            .match_header("authorization", "Bearer secret")
            .with_body(json!({"job_id":"job","logs":"one\ntwo\nthree"}).to_string())
            .create_async()
            .await;
        let base = Url::parse(&server.url()).unwrap();
        let client = tokio::task::spawn_blocking(move || client_with(base))
            .await
            .unwrap();
        let mut lines = Vec::new();
        client
            .jobs()
            .stream_logs_until("job", &[], true, true, 2, |line| {
                lines.push(line.to_owned())
            })
            .await
            .unwrap();
        assert_eq!(lines, ["two", "three"]);
        state.assert_async().await;
        logs.assert_async().await;
    }

    #[test]
    fn fetch_log_lines_bounce_through_the_rest_logs_read() {
        let mut server = Server::new();
        let mock = server
            .mock("GET", "/api/jobs/11111111-1111-4111-8111-111111111111/logs")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"job_id":"11111111-1111-4111-8111-111111111111","logs": "one\ntwo\nthree\nfour"}).to_string())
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
