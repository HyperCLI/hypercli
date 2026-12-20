//! Private parent/worker transport. Only the publisher can authenticate a relay leg.
use super::*;
use std::sync::Arc;
use tokio::process::ChildStdin;
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::protocol::Role;

// Header on the inherited pipe: one bounded Resource, then fixed-size rendezvous
// records. No bearer, relay URL, host proof or relay ticket crosses this boundary.
pub(super) const MAX_RESOURCE: usize = 256 * 1024;
pub(super) const WORKER_SHARE_MODE: &str = "--share-stdio";
pub(super) const WORKER_COMPUTER_MODE: &str = "--computer-stdio";
#[derive(Clone)]
pub(super) struct ProxyInput(Arc<Mutex<ChildStdin>>);

/// The worker mode for one operation: computer exposures get their own
/// `--computer-stdio` worker; connect and exec keep the generic share worker.
pub(super) fn worker_mode(operation: &Resource) -> &'static str {
    match operation {
        Resource::Computer { .. } => WORKER_COMPUTER_MODE,
        _ => WORKER_SHARE_MODE,
    }
}

/// Connect one rendezvous record's local stream and complete the paired
/// proof exchange. Shared by the share worker and the computer worker.
pub(super) async fn connect_rendezvous(record: &[u8; 42]) -> io::Result<TcpStream> {
    let port = u16::from_be_bytes([record[0], record[1]]);
    timeout(HANDSHAKE, async {
        let mut stream = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await?;
        stream.set_nodelay(true)?;
        stream.write_all(&record[2..18]).await?;
        let mut proof = [0u8; 16];
        stream.read_exact(&mut proof).await?;
        let deadline = u64::from_be_bytes(record[34..].try_into().unwrap());
        let expired = UNIX_EPOCH
            .checked_add(Duration::from_millis(deadline))
            .is_none_or(|end| SystemTime::now() >= end);
        if proof != record[18..34] || expired {
            return Err(io::Error::other("stream not paired"));
        }
        Ok(stream)
    })
    .await
    .map_err(|_| io::Error::other("stream not paired"))?
}

pub(super) struct Worker {
    pub input: ProxyInput,
    retire: oneshot::Sender<()>,
    finished: oneshot::Receiver<()>,
}

impl Worker {
    pub async fn start(
        path: &std::path::Path,
        operation: &Resource,
        exposure: Uuid,
        commands: mpsc::UnboundedSender<PublisherCommand>,
    ) -> Result<Self> {
        let bytes = serde_json::to_vec(operation)?;
        if bytes.len() > MAX_RESOURCE {
            return Err(failed("share configuration too large"));
        }
        let mut cmd = Command::new(path);
        cmd.arg(worker_mode(operation))
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        // A terminal interrupt belongs to the foreground publisher. Its private
        // worker must see pipe EOF so SDK process-group / Job teardown can run.
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        cmd.creation_flags(
            windows_sys::Win32::System::Threading::CREATE_NO_WINDOW
                | windows_sys::Win32::System::Threading::CREATE_SUSPENDED,
        );

        for key in [
            "PATH",
            "SystemRoot",
            "HOME",
            "TMPDIR",
            "TEMP",
            "RUST_LOG",
            "HYPER_CUA_DRIVER",
        ] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        let mut child = cmd.spawn().map_err(failed)?;
        #[cfg(windows)]
        let job = match windows_job::attach_and_resume(&child) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill().await;
                return Err(failed(error));
            }
        };
        let mut stdin = child.stdin.take().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let ready = timeout(HANDSHAKE, async {
            stdin.write_u32(bytes.len() as u32).await?;
            stdin.write_all(&bytes).await?;
            if stdout.read_u8().await? != 1 {
                return Err(io::Error::other("worker not ready"));
            }
            Ok(())
        })
        .await
        .map_err(failed)
        .and_then(|result| result.map_err(failed));
        if let Err(error) = ready {
            let _ = child.kill().await;
            return Err(error);
        }
        let (done, finished) = oneshot::channel();
        let (retire, retired) = oneshot::channel();
        tokio::spawn(async move {
            #[cfg(unix)]
            {
                // Observe exit without reaping: this PID cannot be reused while
                // killing the worker's group, including an orphaned literal exec.
                let pid = child.id().unwrap() as i32;
                tokio::select! {
                    _ = retired => (),
                    _ = wait_unreaped(pid) => (),
                }
                unsafe {
                    libc::kill(-pid, libc::SIGKILL);
                }
                let _ = child.start_kill();
            }
            #[cfg(windows)]
            {
                tokio::select! { _ = retired => (), _ = child.wait() => () }
                drop(job);
            }
            let _ = child.wait().await;
            let _ = done.send(());
            let _ = commands.send(PublisherCommand::WorkerExited(exposure));
        });
        Ok(Self {
            input: ProxyInput(Arc::new(Mutex::new(stdin))),
            retire,
            finished,
        })
    }

    pub async fn close(self) {
        drop(self.input);
        let _ = self.retire.send(());
        let _ = self.finished.await;
    }
}

impl ProxyInput {
    pub async fn route(&self, relay: Ws, expiry: SystemTime) -> Result<()> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(failed)?;
        // Authenticate both ends: if the parent cancels before the child dials,
        // even a new listener that reuses the ephemeral port cannot authorize IO.
        let token = Uuid::new_v4();
        let parent_proof = Uuid::new_v4();
        let mut record = [0; 42];
        record[..2].copy_from_slice(&listener.local_addr().map_err(failed)?.port().to_be_bytes());
        record[2..18].copy_from_slice(token.as_bytes());
        record[18..34].copy_from_slice(parent_proof.as_bytes());
        let deadline = u64::try_from(
            expiry
                .duration_since(UNIX_EPOCH)
                .map_err(failed)?
                .as_millis(),
        )
        .map_err(failed)?;
        record[34..].copy_from_slice(&deadline.to_be_bytes());
        let stream = timeout(HANDSHAKE, async {
            self.0.lock().await.write_all(&record).await?;
            let (mut stream, _) = listener.accept().await?;
            let mut proof = [0; 16];
            stream.read_exact(&mut proof).await?;
            if proof != *token.as_bytes() || SystemTime::now() >= expiry {
                return Err(io::Error::other("local stream unavailable"));
            }
            stream.write_all(parent_proof.as_bytes()).await?;
            Ok(stream)
        })
        .await
        .map_err(failed)?
        .map_err(failed)?;
        stream.set_nodelay(true).map_err(failed)?;
        let local = local_socket(stream, Role::Server).await;
        let (local_tx, local_rx) = local.split();
        let (relay_tx, relay_rx) = relay.split();
        // Binary message boundaries (including directional FIN) are the SDK wire.
        async fn pump(
            mut source: futures_util::stream::SplitStream<Ws>,
            mut sink: futures_util::stream::SplitSink<Ws, Message>,
        ) -> Result<()> {
            while let Some(message) = source.next().await {
                match message.map_err(failed)? {
                    frame @ Message::Binary(_) => sink.send(frame).await.map_err(failed)?,
                    Message::Ping(_) | Message::Pong(_) => (),
                    _ => break,
                }
            }
            Ok(())
        }
        tokio::select! { result = pump(local_rx, relay_tx) => result, result = pump(relay_rx, local_tx) => result }
    }
}

pub(super) async fn local_socket(stream: TcpStream, role: Role) -> Ws {
    WebSocketStream::from_raw_socket(
        MaybeTlsStream::Plain(stream),
        role,
        Some(
            WebSocketConfig::default()
                .max_frame_size(Some(65536))
                .max_message_size(Some(65536)),
        ),
    )
    .await
}

/// Run one credential-free foreground share until EOF on the parent pipe.
/// The binary is invoked by a publisher; the approved operation alone does not start IO.
pub async fn run_share_worker() -> Result<()> {
    let mut input = tokio::io::stdin();
    let length = input.read_u32().await.map_err(failed)? as usize;
    if length > MAX_RESOURCE {
        return Err(failed("share configuration too large"));
    }
    let mut bytes = vec![0; length];
    input.read_exact(&mut bytes).await.map_err(failed)?;
    let operation: Resource = serde_json::from_slice(&bytes)?;
    let mut stdout = tokio::io::stdout();
    stdout.write_u8(1).await.map_err(failed)?;
    stdout.flush().await.map_err(failed)?;
    let mut legs = JoinSet::new();
    let mut spent = false;
    let mut record = [0; 42];
    loop {
        match input.read_exact(&mut record).await {
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(failed(e)),
        }
        while legs.try_join_next().is_some() {}
        if spent || legs.len() >= 16 {
            continue;
        }
        spent = matches!(operation, Resource::Exec { .. });
        let operation = operation.clone();
        legs.spawn(async move {
            let stream = connect_rendezvous(&record).await.map_err(failed)?;
            tracing::info!(target: "hyper_proxy", "share stream paired");
            let result =
                serve_paired(local_socket(stream, Role::Client).await, operation, true).await;
            tracing::info!(target: "hyper_proxy", success = result.is_ok(), "share stream closed");
            result
        });
    }
    legs.shutdown().await;
    Ok(())
}
