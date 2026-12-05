use super::*;
use serde::{Deserialize, Serialize};

#[cfg(unix)]
#[path = "owner_unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "owner_windows.rs"]
mod platform;

/// A pending request as reviewed locally. Pass `id` verbatim to `allow`.
/// The review ID is fresh even if another publisher sees the same DM request.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PendingApproval {
    pub id: Uuid,
    pub request_id: Uuid,
    pub agent: Uuid,
    pub session_id: Uuid,
    pub operation: Resource,
}

/// Same-user local control for an embedded or foreground publisher. The default
/// endpoint is shared with the owner CLI. Named instances isolate independent
/// publishers (set `HYPER_OWNER_CONTROL_INSTANCE` to that UUID in the CLI).
#[derive(Clone, Copy, Default)]
pub struct OwnerControl {
    instance: Uuid,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "command", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Requests,
    Allow { id: Uuid },
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "result", rename_all = "snake_case", deny_unknown_fields)]
enum Reply {
    Requests { requests: Vec<PendingApproval> },
    Approved,
    Unavailable,
}

async fn read_frame<T: serde::de::DeserializeOwned>(
    io: &mut (impl AsyncRead + Unpin),
    limit: usize,
) -> Result<T> {
    let length = io.read_u32().await.map_err(failed)? as usize;
    if length > limit {
        return Err(HostError::Unavailable);
    }
    let mut buffer = vec![0; length];
    io.read_exact(&mut buffer).await.map_err(failed)?;
    Ok(serde_json::from_slice(&buffer)?)
}

async fn write_frame(
    io: &mut (impl tokio::io::AsyncWrite + Unpin),
    frame: &impl Serialize,
) -> Result<()> {
    let bytes = serde_json::to_vec(frame)?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err(HostError::Unavailable);
    }
    io.write_u32(bytes.len() as u32).await.map_err(failed)?;
    io.write_all(&bytes).await.map_err(failed)?;
    io.flush().await.map_err(failed)
}

impl OwnerControl {
    /// Select a distinct endpoint within this OS user's namespace.
    pub fn named(instance: Uuid) -> Self {
        Self { instance }
    }

    /// Return the current publisher's pending, prepared operations.
    pub async fn requests(self) -> Result<Vec<PendingApproval>> {
        match self.call(Command::Requests).await? {
            Reply::Requests { requests } => Ok(requests),
            _ => Err(HostError::Unavailable),
        }
    }

    /// Approve exactly one listed review, awaiting the relay's owner choice.
    /// Stale, duplicate and foreign review IDs fail without minting.
    pub async fn allow(self, id: Uuid) -> Result<()> {
        match self.call(Command::Allow { id }).await? {
            Reply::Approved => Ok(()),
            _ => Err(HostError::Unavailable),
        }
    }

    async fn call(self, cmd: Command) -> Result<Reply> {
        timeout(HANDSHAKE, async {
            let mut socket = platform::connect(self.instance).await.map_err(failed)?;
            write_frame(&mut socket, &cmd).await?;
            read_frame(&mut socket, 8 * 1024 * 1024).await
        })
        .await
        .map_err(failed)?
    }

    pub(super) fn serve(
        self,
        commands: mpsc::UnboundedSender<PublisherCommand>,
    ) -> Result<JoinHandle<()>> {
        let listener = platform::Listener::bind(self.instance).map_err(failed)?;
        Ok(Self::run(listener, commands))
    }

    #[cfg(windows)]
    pub(super) async fn serve_after_shutdown(
        self,
        commands: mpsc::UnboundedSender<PublisherCommand>,
    ) -> Result<JoinHandle<()>> {
        let listener = platform::Listener::bind_after_shutdown(self.instance)
            .await
            .map_err(failed)?;
        Ok(Self::run(listener, commands))
    }

    fn run(
        mut listener: platform::Listener,
        commands: mpsc::UnboundedSender<PublisherCommand>,
    ) -> JoinHandle<()> {
        tokio::spawn(async move {
            loop {
                let incoming = tokio::select! {
                    _ = commands.closed() => break,
                    incoming = listener.accept() => incoming,
                };
                let Ok(mut io) = incoming else { break };
                let _ = timeout(HANDSHAKE, async {
                    let reply = match read_frame(&mut io, 256).await? {
                        Command::Requests => {
                            let (tx, rx) = oneshot::channel();
                            commands
                                .send(PublisherCommand::Requests(tx))
                                .map_err(|_| HostError::Unavailable)?;
                            Reply::Requests {
                                requests: rx.await.map_err(failed)?,
                            }
                        }
                        Command::Allow { id } => {
                            let (reply, rx) = oneshot::channel();
                            commands
                                .send(PublisherCommand::Owner {
                                    kind: OwnerCommandKind::AllowLocal,
                                    handle: id,
                                    reviewed: None,
                                    reply,
                                })
                                .map_err(|_| HostError::Unavailable)?;
                            if matches!(rx.await, Ok(Ok(()))) {
                                Reply::Approved
                            } else {
                                Reply::Unavailable
                            }
                        }
                    };
                    write_frame(&mut io, &reply).await
                })
                .await;
            }
        })
    }
}
