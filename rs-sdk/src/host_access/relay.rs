//! Foreground SDK endpoints for the product relay. No ACP methods or CLI subprocess.
use super::wire::*;
use super::*;
use futures_util::{SinkExt, StreamExt};
use secrecy::{ExposeSecret, SecretString};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    process::Command,
    sync::{mpsc, oneshot, watch},
    task::{JoinHandle, JoinSet},
    time::{interval, timeout, timeout_at},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{
        protocol::{frame::coding::CloseCode, WebSocketConfig},
        Message,
    },
    MaybeTlsStream, WebSocketStream,
};
use url::Url;

#[path = "approval.rs"]
mod approval;
#[path = "computer.rs"]
mod computer;
#[path = "owner_control.rs"]
mod owner_control;
#[path = "proxy.rs"]
mod proxy;
pub use computer::run_computer_worker;
pub use owner_control::{OwnerControl, PendingApproval};
pub use proxy::run_share_worker;

pub(super) type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Result<T> = std::result::Result<T, HostError>;
// A downstream release_max_level_* can override our ordinary max_level_info.
// Check the resolved logging level in the consuming build, not only in tests.
const _: () = assert!(
    (log::STATIC_MAX_LEVEL as usize) <= (log::LevelFilter::Info as usize),
    "host relay requires log level Info or lower to protect WebSocket credentials"
);
pub(super) const HANDSHAKE: Duration = Duration::from_secs(5);
pub(super) fn failed(e: impl std::fmt::Display) -> HostError {
    HostError::Transport(e.to_string())
}

#[derive(Clone)]
struct Identity {
    base: Url,
    bearer: SecretString,
    role: &'static str,
    proof: SecretString,
}
impl Identity {
    async fn socket(&self, channel: &str, hello: Value) -> Result<Ws> {
        self.dial(channel, hello, None).await
    }

    async fn dial(
        &self,
        channel: &str,
        mut hello: Value,
        connect_approval: Option<&SecretString>,
    ) -> Result<Ws> {
        if self.base.scheme() != "wss"
            && !(self.base.scheme() == "ws"
                && self
                    .base
                    .host_str()
                    .is_some_and(|host| matches!(host, "localhost" | "127.0.0.1" | "[::1]")))
        {
            return Err(failed("expected secure relay or local test endpoint"));
        }
        let mut url = self.base.clone();
        if url.query().is_some() || !url.username().is_empty() || url.password().is_some() {
            return Err(failed("expected credential-free host relay URL"));
        }
        url.set_path(&format!(
            "{}/hosts/{channel}",
            self.base.path().trim_end_matches('/')
        ));
        if let Some(token) = connect_approval {
            url.query_pairs_mut()
                .append_pair("token", token.expose_secret());
        }
        // Control can contain a JSON-escaped exec spec and its base64url JWT.
        let limit = if channel == "control" {
            1024 * 1024
        } else {
            64 * 1024
        };
        let cfg = WebSocketConfig::default()
            .max_message_size(Some(limit))
            .max_frame_size(Some(limit));
        let (mut ws, _) = timeout(
            HANDSHAKE,
            connect_async_with_config(url.as_str(), Some(cfg), false),
        )
        .await
        .map_err(failed)?
        .map_err(|_| failed("host relay handshake failed"))?;
        hello["role"] = self.role.into();
        hello["bearer"] = self.bearer.expose_secret().into();
        if self.role == "runtime" {
            hello["proof"] = self.proof.expose_secret().into();
        } else if hello["type"] != "list" {
            hello["host_proof"] = self.proof.expose_secret().into();
        }
        send(&mut ws, hello).await?;
        Ok(ws)
    }

    async fn pair(&self, ticket: &str) -> Result<Ws> {
        let mut ws = self.socket("streams", json!({"ticket":ticket})).await?;
        if timeout(Duration::from_secs(11), message(&mut ws))
            .await
            .map_err(failed)??
            != Message::text("ready")
        {
            return Err(failed("stream not paired"));
        }
        Ok(ws)
    }
}

async fn send(ws: &mut Ws, value: Value) -> Result<()> {
    timeout(HANDSHAKE, ws.send(Message::text(value.to_string())))
        .await
        .map_err(failed)?
        .map_err(failed)
}
async fn message(ws: &mut Ws) -> Result<Message> {
    loop {
        match ws.next().await {
            Some(Ok(m @ (Message::Text(_) | Message::Binary(_)))) => return Ok(m),
            Some(Ok(Message::Ping(_))) => ws.flush().await.map_err(failed)?,
            Some(Ok(Message::Pong(_))) => (),
            Some(Ok(Message::Close(Some(frame)))) if frame.code == CloseCode::Policy => {
                return Err(HostError::Unavailable);
            }
            _ => return Err(failed("host transport closed")),
        }
    }
}
async fn event(ws: &mut Ws) -> Result<Value> {
    match message(ws).await? {
        Message::Text(text) => Ok(serde_json::from_str(&text)?),
        _ => Err(failed("expected host control frame")),
    }
}
fn field<'a>(frame: &'a Value, key: &str) -> Result<&'a str> {
    frame[key]
        .as_str()
        .ok_or_else(|| failed(format!("missing {key}")))
}

/// One advertised, owner-authenticated foreground connection.
pub struct HostPublisher {
    commands: mpsc::UnboundedSender<PublisherCommand>,
    task: JoinHandle<Result<()>>,
    local_control: Option<JoinHandle<()>>,
    accepts_requests: bool,
}
impl Drop for HostPublisher {
    fn drop(&mut self) {
        if let Some(task) = &self.local_control {
            task.abort();
        }
        self.task.abort();
    }
}

enum PublisherCommand {
    Requests(oneshot::Sender<Vec<PendingApproval>>),
    WorkerExited(Uuid),
    Publish {
        agent: Uuid,
        selector: Resource,
        operation: Resource,
        reply: oneshot::Sender<Result<Publication>>,
    },
    Withdraw {
        exposure: Uuid,
        reply: Option<oneshot::Sender<()>>,
    },
    Owner {
        kind: OwnerCommandKind,
        handle: Uuid,
        reviewed: Option<Resource>,
        reply: oneshot::Sender<Result<()>>,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OwnerCommandKind {
    AllowLocal,
    AllowOnce,
    Decline,
    Stop,
}

enum WithdrawAck {
    Publication(oneshot::Sender<()>),
    Request(Uuid),
    WorkerExited(Uuid),
}

struct Offer {
    approval: Option<approval::Grant>,
    worker: Option<proxy::Worker>,
    /// Inline computer session (no helper): the publisher owns the driver
    /// child directly; with a helper the `--computer-stdio` worker owns it.
    computer: Option<Arc<tokio::sync::Mutex<computer::ComputerSession>>>,
    fence: watch::Receiver<bool>,
    owner_fence: Option<watch::Sender<bool>>,
    operation: Resource,
    claimed_until: Option<SystemTime>,
    spent: bool,
    legs: JoinSet<Result<()>>,
}
impl Offer {
    async fn approved(
        helper: Option<&std::path::Path>,
        exposure: Uuid,
        operation: Resource,
        commands: &mpsc::UnboundedSender<PublisherCommand>,
    ) -> Result<(Self, watch::Sender<bool>)> {
        let worker = match helper {
            Some(path) => {
                Some(proxy::Worker::start(path, &operation, exposure, commands.clone()).await?)
            }
            None => None,
        };
        let computer = match (&worker, &operation) {
            (
                None,
                Resource::Computer {
                    verbs,
                    scope,
                    duration_seconds,
                    max_actions,
                    screenshots,
                },
            ) => {
                validate_computer(verbs, *duration_seconds).map_err(failed)?;
                let session = computer::ComputerSession::start(
                    verbs,
                    *scope,
                    *duration_seconds,
                    max_actions.get(),
                    *screenshots,
                    false,
                    &|name| std::env::var(name).ok(),
                )
                .await?;
                Some(Arc::new(tokio::sync::Mutex::new(session)))
            }
            _ => None,
        };
        let (fence, receiver) = watch::channel(false);
        Ok((
            Self {
                approval: None,
                worker,
                computer,
                fence: receiver,
                owner_fence: None,
                operation,
                claimed_until: None,
                spent: false,
                legs: JoinSet::new(),
            },
            fence,
        ))
    }

    async fn close(mut self) {
        self.legs.shutdown().await;
        if let Some(worker) = self.worker {
            worker.close().await;
        }
    }
}

impl HostPublisher {
    /// Discover the owner's online devices without advertising a publisher.
    pub async fn list_hosts(base: Url, bearer: SecretString) -> Result<Vec<HostPresence>> {
        Identity {
            base,
            bearer,
            role: "host",
            proof: "".into(),
        }
        .list_hosts()
        .await
    }

    /// Observe the terminal control result once. Spending an individual
    /// publication does not end this connection. Cancelling the wait leaves
    /// the publisher available for explicit withdrawal.
    pub async fn closed(&mut self) -> Result<()> {
        (&mut self.task).await.map_err(failed)?
    }

    pub async fn register(base: Url, bearer: SecretString, name: &str) -> Result<Self> {
        Self::register_with_requests(base, bearer, name, None).await
    }

    pub async fn register_with_requests(
        base: Url,
        bearer: SecretString,
        name: &str,
        event_sink: Option<mpsc::UnboundedSender<HostPublisherEvent>>,
    ) -> Result<Self> {
        let accepts = event_sink.is_some();
        Self::register_backend(base, bearer, name, event_sink, None, accepts).await
    }

    /// Register the same owner control connection, executing approved operations only in
    /// the specified installed foreground helper (one child per exposure, no fallback).
    pub async fn register_with_helper(
        base: Url,
        bearer: SecretString,
        name: &str,
        event_sink: Option<mpsc::UnboundedSender<HostPublisherEvent>>,
        helper: PathBuf,
    ) -> Result<Self> {
        let accepts = event_sink.is_some();
        Self::register_backend(base, bearer, name, event_sink, Some(helper), accepts).await
    }

    pub async fn register_publish_only_with_helper(
        base: Url,
        bearer: SecretString,
        name: &str,
        events: mpsc::UnboundedSender<HostPublisherEvent>,
        helper: PathBuf,
    ) -> Result<Self> {
        Self::register_backend(base, bearer, name, Some(events), Some(helper), false).await
    }

    async fn register_backend(
        base: Url,
        bearer: SecretString,
        name: &str,
        event_sink: Option<mpsc::UnboundedSender<HostPublisherEvent>>,
        helper: Option<PathBuf>,
        accepts_requests: bool,
    ) -> Result<Self> {
        let mut identity = Identity {
            base,
            bearer,
            role: "host",
            proof: "".into(),
        };
        let signer = accepts_requests.then(approval::Signer::new).transpose()?;
        let hello = json!({"name":name,"accepts_requests":accepts_requests});
        let mut control = identity.socket("control", hello).await?;
        let frame = timeout(HANDSHAKE, event(&mut control))
            .await
            .map_err(failed)??;
        if frame["type"] != "advertised" {
            return Err(failed("host not advertised"));
        }
        identity.proof = field(&frame, "host_proof")?.to_owned().into();
        let (commands, rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(publisher_loop(
            identity,
            control,
            commands.clone(),
            rx,
            event_sink,
            helper,
            signer,
        ));
        Ok(Self {
            commands,
            task,
            local_control: None,
            accepts_requests,
        })
    }

    /// Serve `hyper-proxy requests` and `approve` for this authenticated publisher.
    /// The listener is restricted to this OS user and ends with the publisher.
    /// Binding fails if another publisher owns the same endpoint.
    pub fn enable_owner_control(&mut self, endpoint: OwnerControl) -> Result<()> {
        self.check_owner_control_available()?;
        self.local_control = Some(endpoint.serve(self.commands.clone())?);
        Ok(())
    }

    /// Like [`Self::enable_owner_control`], but on Windows give the runtime
    /// up to one second to retire a previous publisher's named-pipe handles.
    /// A publisher that still owns the endpoint prevents acquisition.
    pub async fn enable_owner_control_after_shutdown(
        &mut self,
        endpoint: OwnerControl,
    ) -> Result<()> {
        #[cfg(windows)]
        {
            self.check_owner_control_available()?;
            self.local_control = Some(endpoint.serve_after_shutdown(self.commands.clone()).await?);
            Ok(())
        }
        #[cfg(unix)]
        self.enable_owner_control(endpoint)
    }

    fn check_owner_control_available(&self) -> Result<()> {
        if !self.accepts_requests {
            return Err(failed("interactive publisher required"));
        }
        if self.local_control.is_some() {
            return Err(failed("owner control already enabled"));
        }
        Ok(())
    }

    pub async fn publish(&self, agent: Uuid, operation: Resource) -> Result<Publication> {
        let selector = operation.clone();
        let operation = tokio::task::spawn_blocking(move || resolve_publication(operation))
            .await
            .map_err(failed)??;
        let (reply, result) = oneshot::channel();
        self.commands
            .send(PublisherCommand::Publish {
                agent,
                selector,
                operation,
                reply,
            })
            .map_err(|_| failed("publisher disconnected"))?;
        timeout(HANDSHAKE, result)
            .await
            .map_err(failed)?
            .map_err(failed)?
    }

    /// Send one owner approval. The returned result only confirms local socket
    /// delivery; the relay's owner choice is a separate publisher event.
    pub async fn allow_once(&self, handle: Uuid) -> Result<()> {
        self.owner_command(OwnerCommandKind::AllowOnce, handle, None)
            .await
    }

    /// Approve only if `reviewed` equals the stored literal review returned by
    /// [`prepare_operation`]. Resolve host paths after that check, recheck the
    /// live review ID, and sign the exact plan that will be handed to the worker.
    /// As with `allow_once`, relay confirmation arrives via `OwnerChoice`.
    pub async fn allow_reviewed(&self, handle: Uuid, reviewed: Resource) -> Result<()> {
        self.owner_command(OwnerCommandKind::AllowOnce, handle, Some(reviewed))
            .await
    }

    /// Send one owner refusal without manufacturing a choice receipt.
    pub async fn decline(&self, handle: Uuid) -> Result<()> {
        self.owner_command(OwnerCommandKind::Decline, handle, None)
            .await
    }

    /// Stop claimed access or withdraw an approved unclaimed interactive offer.
    /// Closure is reported separately after the relay's close event or withdrawal
    /// acknowledgement, not when this method returns.
    pub async fn stop(&self, handle: Uuid) -> Result<()> {
        self.owner_command(OwnerCommandKind::Stop, handle, None)
            .await
    }

    async fn owner_command(
        &self,
        kind: OwnerCommandKind,
        handle: Uuid,
        reviewed: Option<Resource>,
    ) -> Result<()> {
        let (reply, result) = oneshot::channel();
        self.commands
            .send(PublisherCommand::Owner {
                kind,
                handle,
                reviewed,
                reply,
            })
            .map_err(|_| failed("publisher disconnected"))?;
        timeout(HANDSHAKE, result)
            .await
            .map_err(failed)?
            .map_err(failed)?
    }
}

/// Prepare a literal owner review without inspecting the requested executable or directory.
/// Relative and omitted working directories are anchored to the publisher process cwd.
/// Path components and argv remain literal during review. Only on explicit Allow
/// does the publisher resolve the cwd and Windows executable, then sign and retain
/// that exact execution plan. Claims never repeat the path lookup.
/// Display this value and pass it unchanged to `HostPublisher::allow_reviewed`.
pub fn prepare_operation(mut operation: Resource) -> Result<Resource> {
    if let Resource::Exec {
        argv,
        cwd,
        timeout_seconds,
        ..
    } = &mut operation
    {
        if argv.first().is_none_or(String::is_empty)
            || argv.len() > 256
            || timeout_seconds.get() > 300
            || argv
                .iter()
                .any(|arg| arg.contains('\0') || arg.len() > 16384)
            || argv.iter().map(String::len).sum::<usize>() > 32768
            || cwd
                .as_ref()
                .is_some_and(|s| s.is_empty() || s.len() > 4096 || s.contains('\0'))
        {
            return Err(failed("invalid exec request"));
        }
        let path = PathBuf::from(cwd.as_deref().unwrap_or(""));
        let path = if path.is_absolute() {
            path
        } else {
            std::env::current_dir().map_err(failed)?.join(path)
        };
        if !path.is_absolute() {
            return Err(failed("ambiguous working directory"));
        }
        *cwd = Some(
            path.into_os_string()
                .into_string()
                .map_err(|_| failed("non-Unicode working directory"))?,
        );
    }
    if let Resource::Computer {
        verbs,
        duration_seconds,
        ..
    } = &operation
    {
        validate_computer(verbs, *duration_seconds).map_err(failed)?;
    }
    Ok(operation)
}

// Only for explicit owner publication or approval. Run on the blocking pool.
fn resolve_publication(mut operation: Resource) -> Result<Resource> {
    if let Resource::Exec {
        argv,
        cwd,
        timeout_seconds,
        ..
    } = &mut operation
    {
        if argv.first().is_none_or(String::is_empty) || timeout_seconds.get() > 300 {
            return Err(failed("invalid exec publication"));
        }
        let dir = match cwd {
            Some(dir) => PathBuf::from(&*dir),
            None => std::env::current_dir().map_err(failed)?,
        };
        let dir = dir.canonicalize().map_err(failed)?;
        if !dir.is_dir() {
            return Err(failed("invalid working directory"));
        }
        #[cfg(windows)]
        {
            argv[0] = windows_job::executable(&argv[0], &dir)?
                .into_os_string()
                .into_string()
                .map_err(|_| failed("non-Unicode executable"))?;
        }
        *cwd = Some(
            dir.into_os_string()
                .into_string()
                .map_err(|_| failed("non-Unicode working directory"))?,
        );
    }
    if let Resource::Computer {
        verbs,
        duration_seconds,
        ..
    } = &operation
    {
        validate_computer(verbs, *duration_seconds).map_err(failed)?;
    }
    Ok(operation)
}

fn emit(
    sink: &Option<mpsc::UnboundedSender<HostPublisherEvent>>,
    event: HostPublisherEvent,
) -> Result<()> {
    if let Some(sink) = sink {
        sink.send(event)
            .map_err(|_| failed("host publisher event sink closed"))?;
    }
    Ok(())
}

async fn publisher_loop(
    identity: Identity,
    mut control: Ws,
    commands: mpsc::UnboundedSender<PublisherCommand>,
    mut rx: mpsc::UnboundedReceiver<PublisherCommand>,
    event_sink: Option<mpsc::UnboundedSender<HostPublisherEvent>>,
    helper: Option<PathBuf>,
    signing: Option<approval::Signer>,
) -> Result<()> {
    let mut pending = HashMap::new();
    let mut requests: HashMap<Uuid, (HostRequestNotice, Option<(Resource, approval::Grant)>)> =
        HashMap::new();
    let mut reviews: HashMap<Uuid, PendingApproval> = HashMap::new();
    let mut local_decisions = HashMap::new();
    let mut resolving = HashSet::new();
    let mut preparations = JoinSet::new();
    let mut offers: HashMap<Uuid, Offer> = HashMap::new();
    // A pong after withdraw proves that the relay processed that command.
    // Heartbeat pongs share the FIFO and cannot acknowledge a later withdraw.
    let mut pongs: VecDeque<Option<WithdrawAck>> = VecDeque::new();
    let mut heartbeat = interval(Duration::from_secs(5));
    let mut last_reply = tokio::time::Instant::now();
    loop {
        tokio::select! {
            Some(command) = rx.recv() => match command {
                PublisherCommand::WorkerExited(exposure) => {
                    if let Some(offer) = offers.remove(&exposure) {
                        offer.close().await;
                        send(&mut control,serde_json::to_value(OwnerCommand::Withdraw {exposure})?).await?;
                        pongs.push_back(Some(WithdrawAck::WorkerExited(exposure)));
                        send(&mut control,json!({"type":"ping"})).await?;
                    }
                }
                PublisherCommand::Publish {agent, selector, operation, reply} => {
                    if reply.is_closed() { continue; }
                    if offers.len()+pending.len() >= 16 {
                        let _ = reply.send(Err(failed("host publication capacity reached")));
                        continue;
                    }
                    let publisher = Uuid::new_v4();
                    send(&mut control,serde_json::to_value(OwnerCommand::Publish {
                        publisher,agent,operation:selector
                    })?).await?;
                    pending.insert(publisher,(operation,reply));
                }
                PublisherCommand::Withdraw {exposure, reply} => {
                    if let Some(offer) = offers.remove(&exposure) { offer.close().await; }
                    send(&mut control,serde_json::to_value(OwnerCommand::Withdraw {exposure})?).await?;
                    if let Some(reply) = reply {
                        pongs.push_back(Some(WithdrawAck::Publication(reply)));
                        send(&mut control,json!({"type":"ping"})).await?;
                    }
                }
                PublisherCommand::Requests(reply) => {
                    let _ = reply.send(reviews.values().cloned().collect());
                }
                PublisherCommand::Owner {kind, handle, reviewed, reply} => {
                    if matches!(kind, OwnerCommandKind::AllowLocal | OwnerCommandKind::AllowOnce) {
                        let local = kind == OwnerCommandKind::AllowLocal;
                        let review = if local {
                            reviews.iter().find(|(_, r)| r.id == handle)
                        } else { reviews.get_key_value(&handle) };
                        let Some((&handle, review)) = review else {
                            let _ = reply.send(Err(HostError::Unavailable));
                            continue;
                        };
                        if reply.is_closed() || preparations.len() >= 16 || reviewed.as_ref().is_some_and(|expected| expected != &review.operation)
                            || !resolving.insert(review.id) {
                            let _ = reply.send(Err(HostError::Unavailable));
                            continue;
                        }
                        let id = review.id;
                        let operation = review.operation.clone();
                        preparations.spawn_blocking(move || (handle, id, local, reply, resolve_publication(operation)));
                        continue;
                    }
                    let result = async {
                        if kind == OwnerCommandKind::Stop && offers.get(&handle).is_some_and(|offer| offer.owner_fence.is_some() && offer.claimed_until.is_none()) {
                            if let Some(offer) = offers.remove(&handle) { offer.close().await; }
                            send(&mut control,serde_json::to_value(OwnerCommand::Withdraw {exposure:handle})?).await?;
                            pongs.push_back(Some(WithdrawAck::Request(handle)));
                            send(&mut control,json!({"type":"ping"})).await?;
                            return Ok(());
                        }
                        if kind == OwnerCommandKind::Decline && !matches!(requests.get(&handle), Some((_, None))) {
                            return Err(failed("request is no longer pending"));
                        }
                        if kind == OwnerCommandKind::Stop {
                            if let Some(fence) = offers.get(&handle).and_then(|offer| offer.owner_fence.as_ref()) {
                                fence.send_replace(true);
                            }
                        }
                        let action = if kind == OwnerCommandKind::Decline { "decline" } else { "stop" };
                        send(&mut control,json!({"type":action,"handle":handle})).await?;
                        reviews.remove(&handle);
                        if kind == OwnerCommandKind::Decline { requests.remove(&handle); }
                        Ok(())
                    }.await;
                    let _ = reply.send(result);
                }
            },
            Some(result) = preparations.join_next(), if !preparations.is_empty() => {
                let (handle, id, local, reply, prepared) = result.map_err(failed)?;
                resolving.remove(&id);
                // The socket kept processing expiry, decline and disconnect while
                // this owner-initiated path lookup ran. Never mint for an old review.
                let Some((notice, state @ None)) = requests.get_mut(&handle) else {
                    let _ = reply.send(Err(HostError::Unavailable));
                    continue;
                };
                if reply.is_closed() || reviews.get(&handle).is_none_or(|review| review.id != id) {
                    let _ = reply.send(Err(HostError::Unavailable));
                    continue;
                }
                let operation = match prepared {
                    Ok(operation) => operation,
                    Err(err) => { let _ = reply.send(Err(err)); continue; }
                };
                let key = signing.as_ref().ok_or(HostError::Unavailable)?;
                let (grant, token) = key.mint(notice, &operation)?;
                send(&mut control,json!({"type":"allow","handle":handle,"approval":token})).await?;
                *state = Some((operation, grant));
                reviews.remove(&handle);
                if local { local_decisions.insert(handle, reply); }
                else { let _ = reply.send(Ok(())); }
            },
            frame = event(&mut control) => {
                let frame = frame?;
                last_reply = tokio::time::Instant::now();
                let kind = field(&frame,"type")?.to_owned();
                if kind == "pong" {
                    match pongs.pop_front() {
                        Some(Some(WithdrawAck::Publication(reply))) => { let _ = reply.send(()); }
                        Some(Some(WithdrawAck::WorkerExited(handle))) => {
                            emit(&event_sink,HostPublisherEvent::Closed {handle,state:HostOperationState::Unavailable})?;
                        }
                        Some(Some(WithdrawAck::Request(handle))) => {
                            emit(&event_sink,HostPublisherEvent::Closed {handle,state:HostOperationState::Stopped})?;
                        }
                        _ => (),
                    }
                    continue;
                }
                if kind == "published" {
                    let PublicationReply::Published {publisher,exposure} = serde_json::from_value(frame)? else {return Err(HostError::Unavailable)};
                    let (operation,reply) = pending.remove(&publisher).ok_or_else(|| failed("unexpected publication receipt"))?;
                    let (offer,fence) = match Offer::approved(helper.as_deref(),exposure,operation,&commands).await {
                        Ok(pair) => pair,
                        Err(error) => {
                            send(&mut control,serde_json::to_value(OwnerCommand::Withdraw {exposure})?).await?;
                            let _ = reply.send(Err(error));
                            continue;
                        }
                    };
                    offers.insert(exposure, offer);
                    // A cancelled caller drops the undelivered handle, withdrawing this offer only.
                    let _ = reply.send(Ok(Publication {id:exposure,fence,commands:Some(commands.clone())}));
                    continue;
                }
                if kind == "unavailable" {
                    if let Some(publisher) = frame["publisher"].as_str().and_then(|id| Uuid::parse_str(id).ok()) {
                        if let Some((_,reply)) = pending.remove(&publisher) { let _ = reply.send(Err(HostError::Unavailable)); }
                    }
                    continue;
                }
                if kind == "request" {
                    if event_sink.is_none() {
                        send(&mut control,json!({"type":"decline","handle":frame["handle"]})).await?;
                        continue;
                    }
                    let mut notice = frame.clone();
                    notice.as_object_mut().unwrap().remove("type");
                    let notice: HostRequestNotice = serde_json::from_value(notice)?;
                    if requests.contains_key(&notice.handle) { continue; }
                    if let Ok(operation) = prepare_operation(notice.operation.clone()) {
                        reviews.insert(notice.handle, PendingApproval {
                            id: Uuid::new_v4(), request_id: notice.request_id, agent: notice.agent,
                            session_id: notice.session_id, operation,
                        });
                    }
                    requests.insert(notice.handle,(notice.clone(),None));
                    emit(&event_sink,HostPublisherEvent::Request(notice))?;
                    continue;
                }
                let Some(id) = frame["handle"].as_str().and_then(|s| Uuid::parse_str(s).ok()) else {continue};
                if kind == "choice" {
                    reviews.remove(&id);
                    let choice: HostOwnerChoice = serde_json::from_value(frame["choice"].clone())?;
                    if let Some(reply) = local_decisions.remove(&id) {
                        let _ = reply.send(if choice == HostOwnerChoice::Approved { Ok(()) } else { Err(HostError::Unavailable) });
                    }
                    if choice == HostOwnerChoice::Approved {
                        let Some((_,Some((operation, grant)))) = requests.remove(&id) else {
                            return Err(failed("unexpected interactive approval"));
                        };
                        let (mut offer, fence) = match Offer::approved(helper.as_deref(),id,operation,&commands).await {
                            Ok(pair) => pair,
                            Err(_) => {
                                send(&mut control,serde_json::to_value(OwnerCommand::Withdraw {exposure:id})?).await?;
                                // The owner really approved. Report local execution unavailability
                                // separately, after the relay processes the withdrawal.
                                emit(&event_sink, HostPublisherEvent::OwnerChoice {handle:id,choice})?;
                                pongs.push_back(Some(WithdrawAck::WorkerExited(id)));
                                send(&mut control,json!({"type":"ping"})).await?;
                                continue;
                            }
                        };
                        offer.owner_fence = Some(fence);
                        offer.approval = Some(grant);
                        offers.insert(id, offer);
                    } else {
                        requests.remove(&id);
                    }
                    emit(&event_sink,HostPublisherEvent::OwnerChoice {handle:id,choice})?;
                    continue;
                }
                if kind == "expired" {
                    local_decisions.remove(&id);
                    reviews.remove(&id);
                    requests.remove(&id);
                    if let Some(offer) = offers.remove(&id) { offer.close().await; }
                    emit(&event_sink,HostPublisherEvent::Expired {handle:id})?;
                    continue;
                }
                if kind == "closed" || kind == "stop" {
                    let state = if kind == "stop" {
                        HostOperationState::Stopped
                    } else {
                        HostOperationState::from(field(&frame,"state")?.to_owned())
                    };
                    if let Some(offer) = offers.remove(&id) { offer.close().await; }
                    emit(&event_sink,HostPublisherEvent::Closed {handle:id,state})?;
                    continue;
                }
                if kind == "ready" {
                    let port = serde_json::from_value(frame["port"].clone())?;
                    emit(&event_sink,HostPublisherEvent::Ready {handle:id,port})?;
                    continue;
                }
                let Some(offer) = offers.get_mut(&id) else { continue };
                match kind.as_str() {
                    "claimed" => {
                        let expiry = frame["expires_at_ms"].as_u64()
                            .and_then(|ms| UNIX_EPOCH.checked_add(Duration::from_millis(ms)));
                        let mut end = expiry.filter(|t| *t > SystemTime::now() && offer.claimed_until.is_none()
                            && frame["exposure"] == json!(id) && !*offer.fence.borrow());
                        if let Some(grant) = &offer.approval {
                            end = end.and_then(|end| signing.as_ref()?.verify(grant, &offer.operation, &frame)
                                .ok().map(|limit| end.min(limit)));
                            let Some(attempt) = frame["attempt"].as_str().and_then(|s| Uuid::parse_str(s).ok()) else { continue };
                            send(&mut control,json!({"type":"claim_result","handle":id,"attempt":attempt,"accepted":end.is_some()})).await?;
                        }
                        let Some(end) = end else { continue };
                        offer.claimed_until = Some(end);
                        let expires_at_ms = end.duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
                        emit(&event_sink,HostPublisherEvent::Claimed {handle:id,exposure:id,expires_at_ms})?;
                    }
                    "open" if !offer.spent && !*offer.fence.borrow() => {
                        while offer.legs.try_join_next().is_some() {}
                        if offer.legs.len() >= 16 { continue; }
                        let Some(expiry) = offer.claimed_until else { continue };
                        let ticket = field(&frame,"ticket")?.to_owned();
                        offer.spent = matches!(offer.operation,Resource::Exec {..});
                        let identity = identity.clone();
                        let op = offer.operation.clone();
                        let worker = offer.worker.as_ref().map(|worker| worker.input.clone());
                        let computer = offer.computer.clone();
                        let mut fence = offer.fence.clone();
                        offer.legs.spawn(async move {
                            tokio::select! {
                                biased;
                                _ = fence.wait_for(|closed| *closed) => Ok(()),
                                result = serve_offer(identity, ticket, expiry, op, worker, computer) => result,
                            }
                        });
                    }
                    _ => (),
                }
            }
            _ = heartbeat.tick() => {
                if last_reply.elapsed() >= Duration::from_secs(20) { return Err(failed("publisher control timed out")); }
                pongs.push_back(None);
                send(&mut control,json!({"type":"ping"})).await?;
            }
        }
    }
}

async fn serve_offer(
    identity: Identity,
    ticket: String,
    expiry: SystemTime,
    operation: Resource,
    worker: Option<proxy::ProxyInput>,
    computer: Option<Arc<tokio::sync::Mutex<computer::ComputerSession>>>,
) -> Result<()> {
    let ws = identity.pair(&ticket).await?;
    if SystemTime::now() >= expiry {
        return Err(HostError::Unavailable);
    }
    if let Some(worker) = worker {
        return worker.route(ws, expiry).await;
    }
    if let Some(computer) = computer {
        return computer::serve_computer(ws, computer).await;
    }
    serve_paired(ws, operation, false).await
}

async fn serve_paired(ws: Ws, operation: Resource, in_worker: bool) -> Result<()> {
    match operation {
        Resource::Connect { port } => {
            let socket = TcpStream::connect(("127.0.0.1", port.get()))
                .await
                .map_err(failed)?;
            bridge(ws, socket).await
        }
        Resource::Exec {
            argv,
            cwd,
            timeout_seconds,
            piped_stdin,
        } => run_process(ws, argv, cwd, timeout_seconds, piped_stdin, in_worker).await,
        // A computer exposure is served by its dedicated worker session, which
        // the offer always starts; this arm is unreachable defense in depth.
        Resource::Computer { .. } => Err(failed("computer exposure requires its worker session")),
    }
}

/// Dropping the owner requests withdrawal. `close` also waits for local streams.
pub struct Publication {
    pub id: Uuid,
    fence: watch::Sender<bool>,
    commands: Option<mpsc::UnboundedSender<PublisherCommand>>,
}
impl Publication {
    pub async fn close(mut self) -> Result<()> {
        self.fence.send_replace(true);
        let (reply, done) = oneshot::channel();
        self.commands
            .take()
            .unwrap()
            .send(PublisherCommand::Withdraw {
                exposure: self.id,
                reply: Some(reply),
            })
            .map_err(|_| failed("publisher disconnected"))?;
        timeout(HANDSHAKE, done)
            .await
            .map_err(failed)?
            .map_err(failed)
    }
}
impl Drop for Publication {
    fn drop(&mut self) {
        self.fence.send_replace(true);
        if let Some(commands) = self.commands.take() {
            let _ = commands.send(PublisherCommand::Withdraw {
                exposure: self.id,
                reply: None,
            });
        }
    }
}

async fn bridge(ws: Ws, stream: TcpStream) -> Result<()> {
    let (mut send, mut receive) = ws.split();
    let (mut reader, mut writer) = stream.into_split();
    let upload = async {
        let mut buf = vec![0; 32768];
        loop {
            let n = reader.read(&mut buf).await.map_err(failed)?;
            send.send(Message::binary(buf[..n].to_vec()))
                .await
                .map_err(failed)?;
            if n == 0 {
                return Ok(());
            }
        }
    };
    let download = async {
        while let Some(frame) = receive.next().await {
            match frame.map_err(failed)? {
                Message::Binary(bytes) if bytes.is_empty() => {
                    return writer.shutdown().await.map_err(failed);
                }
                Message::Binary(bytes) => writer.write_all(&bytes).await.map_err(failed)?,
                Message::Ping(_) | Message::Pong(_) => (),
                _ => break,
            }
        }
        Err(failed("stream reset"))
    };
    tokio::try_join!(upload, download)?;
    Ok(())
}

async fn drain(
    mut pipe: impl AsyncRead + Unpin,
    tag: u8,
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
) -> io::Result<()> {
    let mut buffer = vec![tag; 32768];
    loop {
        let n = pipe.read(&mut buffer[1..]).await?;
        if n == 0 {
            return Ok(());
        }
        tx.send(buffer[..=n].to_vec())
            .await
            .map_err(io::Error::other)?;
    }
}

#[cfg(windows)]
#[path = "windows_job.rs"]
mod windows_job;

#[cfg(unix)]
struct ProcessGroup {
    child: i32,
    group: i32,
    publisher_group: Option<i32>,
}

#[cfg(unix)]
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        // An inline command owns its group. In a one-shot worker the publisher
        // reserves the worker's PID until its whole group has been swept. Leave
        // that group before killing the command tree so we can deliver its exit
        // receipt. If the publisher group vanished on parent death, the worker
        // is killed along with the command; there is no receipt to deliver.
        unsafe {
            if let Some(publisher) = self.publisher_group {
                libc::setpgid(0, publisher);
            }
            libc::kill(-self.group, libc::SIGKILL);
        }
    }
}

#[cfg(unix)]
impl ProcessGroup {
    async fn wait(self) -> Result<()> {
        wait_unreaped(self.child).await
    }
}

#[cfg(unix)]
async fn wait_unreaped(pid: i32) -> Result<()> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::{FromRawFd, OwnedFd};
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
        if fd < 0 {
            return Err(failed(io::Error::last_os_error()));
        }
        let exited = tokio::io::unix::AsyncFd::new(unsafe { OwnedFd::from_raw_fd(fd as i32) })
            .map_err(failed)?;
        let _ready = exited.readable().await.map_err(failed)?;
    }
    #[cfg(not(target_os = "linux"))]
    loop {
        {
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let rc = unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid as _,
                    &mut info,
                    libc::WEXITED | libc::WNOWAIT | libc::WNOHANG,
                )
            };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() != io::ErrorKind::Interrupted {
                    return Err(failed(err));
                }
            } else if unsafe { info.si_pid() } != 0 {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Ok(())
}

async fn run_process(
    mut ws: Ws,
    argv: Vec<String>,
    cwd: Option<String>,
    seconds: NonZeroU16,
    piped: bool,
    _in_worker: bool,
) -> Result<()> {
    let mut cmd = Command::new(&argv[0]);
    #[cfg(unix)]
    let publisher_group = if _in_worker {
        let parent = unsafe { libc::getpgid(libc::getppid()) };
        if unsafe { libc::getpgrp() } != std::process::id() as i32 || parent <= 0 {
            return Err(failed("worker lacks an isolated process group"));
        }
        Some(parent)
    } else {
        cmd.process_group(0);
        None
    };
    #[cfg(windows)]
    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_SUSPENDED);
    cmd.args(&argv[1..])
        .current_dir(cwd.expect("resolved at publication"))
        .env_clear()
        .stdin(if piped { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for key in ["PATH", "SystemRoot", "HOME", "TMPDIR", "TEMP"] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(_) => {
            ws.send(Message::binary(b"ZL".to_vec()))
                .await
                .map_err(failed)?;
            return Ok(());
        }
    };
    #[cfg(unix)]
    let group = ProcessGroup {
        child: child.id().unwrap() as i32,
        group: if _in_worker {
            std::process::id() as i32
        } else {
            child.id().unwrap() as i32
        },
        publisher_group,
    };
    #[cfg(windows)]
    let job = match windows_job::attach_and_resume(&child) {
        Ok(job) => job,
        Err(_) => {
            child.kill().await.map_err(failed)?;
            ws.send(Message::binary(b"ZL".to_vec()))
                .await
                .map_err(failed)?;
            return Ok(());
        }
    };
    let (tx, mut rx) = tokio::sync::mpsc::channel(4);
    let mut pipes = JoinSet::new();
    pipes.spawn(drain(child.stdout.take().unwrap(), b'O', tx.clone()));
    pipes.spawn(drain(child.stderr.take().unwrap(), b'E', tx));
    let mut input = child.stdin.take();
    let (mut sink, mut source) = ws.split();
    let upload = async {
        while let Some(bytes) = rx.recv().await {
            sink.send(Message::binary(bytes)).await.map_err(failed)?;
        }
        while let Some(task) = pipes.join_next().await {
            task.map_err(failed)?.map_err(failed)?;
        }
        Ok(())
    };
    let receive = async {
        while let Some(frame) = source.next().await {
            match frame.map_err(failed)? {
                Message::Binary(bytes) if bytes.as_ref() == b"F" => {
                    input.take();
                    return Ok(());
                }
                Message::Binary(bytes) if piped && bytes.first() == Some(&b'I') => {
                    if let Some(pipe) = &mut input {
                        if let Err(e) = pipe.write_all(&bytes[1..]).await {
                            if e.kind() != io::ErrorKind::BrokenPipe {
                                return Err(failed(e));
                            }
                            input.take();
                        }
                    }
                }
                Message::Ping(_) | Message::Pong(_) => (),
                _ => break,
            }
        }
        Err(failed("stdin transport closed"))
    };
    #[cfg(unix)]
    let exit = group.wait();
    #[cfg(windows)]
    let exit = async {
        child.wait().await.map_err(failed)?;
        drop(job);
        Ok(())
    };
    let frame = match timeout(Duration::from_secs(seconds.get().into()), async {
        tokio::try_join!(exit, upload, receive)
    })
    .await
    {
        Ok(Ok(((), (), ()))) => {
            let status = child.wait().await.map_err(failed)?;
            let code = status.code();
            #[cfg(unix)]
            let code =
                code.or_else(|| std::os::unix::process::ExitStatusExt::signal(&status).map(|s| -s));
            let code = code.ok_or_else(|| failed("missing exit status"))?;
            [b"X".as_slice(), &code.to_be_bytes()].concat()
        }
        Ok(Err(err)) => return Err(err),
        Err(_) => {
            child.wait().await.map_err(failed)?;
            b"ZT".to_vec()
        }
    };
    sink.send(Message::binary(frame)).await.map_err(failed)
}

/// Authenticated runtime. Clones share pending grants in memory. Constructing a
/// new runtime, even with the same credentials, does not transfer those grants.
#[derive(Clone)]
pub struct HostRuntime {
    identity: Identity,
    grants: Arc<Mutex<HashMap<Uuid, Arc<RuntimeGrant>>>>,
}

struct RuntimeGrant {
    host: String,
    operation: Resource,
    token: SecretString,
    deadline: tokio::time::Instant,
    claiming: tokio::sync::Mutex<()>,
}

#[derive(Debug, serde::Deserialize, serde::Serialize)]
pub struct HostPresence {
    pub handle: String,
    pub accepts_requests: Option<bool>,
}
impl Identity {
    async fn list_hosts(&self) -> Result<Vec<HostPresence>> {
        let mut ws = self.socket("control", json!({"type":"list"})).await?;
        let frame = timeout(HANDSHAKE, event(&mut ws)).await.map_err(failed)??;
        if frame["type"] != "hosts" {
            return Err(failed("unexpected host list reply"));
        }
        if let Some(hosts) = frame.get("hosts") {
            return Ok(serde_json::from_value(hosts.clone())?);
        }
        let names: Vec<String> = serde_json::from_value(frame["names"].clone())?;
        Ok(names
            .into_iter()
            .map(|handle| HostPresence {
                handle,
                accepts_requests: None,
            })
            .collect())
    }
}

impl HostRuntime {
    pub async fn list_hosts(&self) -> Result<Vec<HostPresence>> {
        self.identity.list_hosts().await
    }

    pub fn new(base: Url, bearer: SecretString, proof: SecretString) -> Self {
        Self {
            identity: Identity {
                base,
                bearer,
                proof,
                role: "runtime",
            },
            grants: Default::default(),
        }
    }

    /// Ask the owner for access without consuming an approved exposure or
    /// opening a listener, stream, or process. The relay supplies its default
    /// approval deadline; this request deliberately has no timeout override.
    pub async fn request_access(&self, request: HostAccessRequest) -> Result<HostChoice> {
        let request_id = request.request_id.clone();
        let unavailable = || HostChoice::Unavailable {
            request_id: request_id.clone(),
        };
        let hello = json!({
            "type":"ask",
            "name":request.host,
            "session_id":request.session_id,
            "request_id":request.request_id,
            "operation":request.operation,
        });
        let mut control = match self.identity.socket("control", hello).await {
            Err(HostError::Unavailable) => return Ok(unavailable()),
            result => result?,
        };
        let mut frame = match event(&mut control).await {
            Err(HostError::Unavailable) => return Ok(unavailable()),
            result => result?,
        };
        if frame["type"] == "unavailable" {
            return Ok(unavailable());
        }
        if frame["type"] != "choice" {
            return Err(failed("unexpected host access reply"));
        }
        let object = frame.as_object_mut().unwrap();
        object.remove("type");
        let token = object.remove("approval");
        let ttl = object.remove("ttl_ms");
        if object.get("exposure").is_some_and(Value::is_null) {
            object.remove("exposure");
        }
        let choice: HostChoice = serde_json::from_value(frame)?;
        let correlated = match &choice {
            HostChoice::Approved { request_id: id, .. }
            | HostChoice::Declined { request_id: id }
            | HostChoice::Expired { request_id: id }
            | HostChoice::Unavailable { request_id: id } => id == &request_id,
        };
        if !correlated {
            return Err(failed("wrong host request"));
        }
        if let HostChoice::Approved { exposure, .. } = &choice {
            let Some(Value::String(token)) = token else {
                return Ok(unavailable());
            };
            let ttl = ttl
                .and_then(|v| v.as_u64())
                .filter(|v| *v > 0 && *v <= 300_000)
                .ok_or(HostError::Unavailable)?;
            let now = tokio::time::Instant::now();
            let mut grants = self.grants.lock().unwrap();
            grants.retain(|_, grant| {
                grant.deadline > now
                    && !(matches!(request.operation, Resource::Connect { .. })
                        && grant.host.eq_ignore_ascii_case(&request.host)
                        && grant.operation == request.operation)
            });
            if grants.len() >= 1024 {
                return Err(HostError::Unavailable);
            }
            grants.insert(
                *exposure,
                Arc::new(RuntimeGrant {
                    host: request.host,
                    operation: request.operation,
                    token: token.into(),
                    deadline: now + Duration::from_millis(ttl),
                    claiming: Default::default(),
                }),
            );
        }
        Ok(choice)
    }

    async fn claim(&self, lookup: Lookup) -> Result<(Ws, Resource)> {
        let cached = {
            let mut grants = self.grants.lock().unwrap();
            grants.retain(|_, grant| grant.deadline > tokio::time::Instant::now());
            match &lookup {
                Lookup::ExactExec { exposure, .. } => {
                    grants.get(exposure).map(|g| (*exposure, g.clone()))
                }
                Lookup::ExactComputer { exposure, .. } => {
                    grants.get(exposure).map(|g| (*exposure, g.clone()))
                }
                Lookup::Named {
                    name,
                    operation: op @ Resource::Connect { .. },
                    ..
                } => grants
                    .iter()
                    .find(|(_, g)| g.host.eq_ignore_ascii_case(name) && g.operation == *op)
                    .map(|(id, g)| (*id, g.clone())),
                _ => None,
            }
        };
        let connect = matches!(
            lookup,
            Lookup::Named {
                operation: Resource::Connect { .. },
                ..
            }
        );
        let mut hello = serde_json::to_value(lookup)?;
        let mut query = None;
        let _claim = if let Some((id, grant)) = &cached {
            hello["exposure"] = json!(id);
            if connect {
                approval::check_connect_transport(grant.token.expose_secret(), &grant.operation)?;
                query = Some(&grant.token);
            } else {
                hello["approval"] = json!(grant.token.expose_secret());
            }
            Some(
                grant
                    .claiming
                    .try_lock()
                    .map_err(|_| HostError::Unavailable)?,
            )
        } else {
            None
        };
        let mut ws = self.identity.dial("control", hello, query).await?;
        let mut frame = timeout(HANDSHAKE, event(&mut ws)).await.map_err(failed)??;
        // The relay echoes an omitted runtime bind as local_port:null. It is
        // never part of a publisher's resource or a source of bind authority.
        if frame["operation"]["kind"] == "connect" && frame["operation"]["local_port"].is_null() {
            frame["operation"]
                .as_object_mut()
                .unwrap()
                .remove("local_port");
        }
        match serde_json::from_value(frame)? {
            LookupReply::Approved { operation } => {
                if let Some((id, grant)) = &cached {
                    let mut grants = self.grants.lock().unwrap();
                    if grants
                        .get(id)
                        .is_some_and(|current| Arc::ptr_eq(current, grant))
                    {
                        grants.remove(id);
                    }
                }
                Ok((ws, operation))
            }
            LookupReply::Unavailable {} => Err(HostError::Unavailable),
        }
    }
    pub async fn connect(&self, request: ConnectRequest) -> Result<Forward> {
        let id = Uuid::new_v4();
        let (mut ws, op) = self.claim(request.lookup(id)).await?;
        if op != (Resource::Connect { port: request.port }) {
            return Err(failed("wrong published resource"));
        }
        let listener =
            TcpListener::bind(("127.0.0.1", request.local_port.map_or(0, NonZeroU16::get)))
                .await
                .map_err(failed)?;
        let address = listener.local_addr().map_err(failed)?;
        send(&mut ws, json!({"type":"ready","port":address.port()})).await?;
        let identity = self.identity.clone();
        let (stop, mut stopping) = oneshot::channel();
        let task = tokio::spawn(async move {
            let mut clients = std::collections::HashMap::new();
            let mut streams = JoinSet::new();
            let mut heartbeat = interval(Duration::from_secs(5));
            let mut last_reply = tokio::time::Instant::now();
            loop {
                tokio::select! {
                    _ = &mut stopping => {
                        drop(listener);
                        drop(ws);
                        drop(clients);
                        streams.shutdown().await;
                        return Ok(());
                    }
                    conn = listener.accept(), if clients.len()+streams.len()<16 => {
                        let id = Uuid::new_v4().to_string();
                        clients.insert(id.clone(), conn.map_err(failed)?.0);
                        send(&mut ws,json!({"type":"open","client_id":id})).await?;
                    }
                    frame = event(&mut ws) => {
                        let frame = frame?;
                        last_reply = tokio::time::Instant::now();
                        if frame["type"] == "pong" { continue; }
                        let stream = clients.remove(field(&frame,"client_id")?).ok_or_else(|| failed("unknown client"))?;
                        let ticket = field(&frame,"ticket")?.to_owned();
                        let identity = identity.clone();
                        streams.spawn(async move { bridge(identity.pair(&ticket).await?,stream).await });
                    }
                    _ = streams.join_next(), if !streams.is_empty() => (),
                    _ = heartbeat.tick() => {
                        if last_reply.elapsed() >= Duration::from_secs(20) { return Err(failed("listener control timed out")); }
                        send(&mut ws,json!({"type":"ping"})).await?;
                    }
                }
            }
        });
        Ok(Forward {
            id,
            address,
            task,
            stop: Some(stop),
        })
    }

    pub async fn exec(&self, request: ExecRequest) -> Result<ExecResult> {
        self.exec_lookup(request.lookup(Uuid::new_v4()), request.stdin, Err)
            .await
    }

    /// Like `exec`, but distinguish pre-stream errors from loss of the
    /// terminal receipt once pairing could have started the command.
    pub async fn exec_with_outcome(&self, request: ExecRequest) -> Result<ExecResult> {
        self.exec_lookup(request.lookup(Uuid::new_v4()), request.stdin, |_| {
            Ok(ExecResult::Failed(ExecFailure::Unknown {}))
        })
        .await
    }

    /// Attempt exactly one named literal invocation. Ambiguous identical
    /// publications are unavailable; callers can instead select an exposure ID.
    pub async fn exec_named(
        &self,
        host: &str,
        operation: Resource,
        stdin: Option<Binary>,
    ) -> Result<ExecResult> {
        if !matches!(operation, Resource::Exec { .. }) {
            return Err(failed("expected exec resource"));
        }
        if stdin.is_some()
            && matches!(
                operation,
                Resource::Exec {
                    piped_stdin: false,
                    ..
                }
            )
        {
            return Err(failed("stdin not published"));
        }
        self.exec_lookup(
            Lookup::Named {
                request_id: Uuid::new_v4(),
                name: host.to_owned(),
                operation,
            },
            stdin,
            Err,
        )
        .await
    }

    /// Claim one approved computer exposure and open its paired observe
    /// carriage. The exposure is consumed by this claim; dropping the
    /// returned session closes the claim.
    pub async fn computer(&self, request: ComputerRequest) -> Result<ComputerObserve> {
        let (mut control, op) = self.claim(request.lookup(Uuid::new_v4())).await?;
        let Resource::Computer {
            duration_seconds, ..
        } = op
        else {
            return Err(failed("not a computer grant"));
        };
        let client_id = Uuid::new_v4().to_string();
        send(&mut control, json!({"type":"open","client_id":client_id})).await?;
        let open = timeout(HANDSHAKE, event(&mut control))
            .await
            .map_err(failed)??;
        if open["type"] != "open" || open["client_id"] != json!(client_id) {
            return Err(failed("unexpected computer stream reply"));
        }
        let ws = self.identity.pair(field(&open, "ticket")?).await?;
        let deadline = tokio::time::Instant::now()
            + Duration::from_secs(u64::from(duration_seconds.get()) + 12);
        let heartbeat = tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                send(&mut control, json!({"type":"ping"})).await?;
                if event(&mut control).await?["type"] != "pong" {
                    return Err(failed("unexpected control event"));
                }
            }
        });
        Ok(ComputerObserve::new(ws, deadline, heartbeat))
    }

    /// The deadline of one still-live cached grant, for removal timing on the
    /// consumer side. Reading grants no access and never extends a deadline.
    pub fn grant_deadline(&self, exposure: &Uuid) -> Option<tokio::time::Instant> {
        let now = tokio::time::Instant::now();
        self.grants
            .lock()
            .unwrap()
            .get(exposure)
            .filter(|grant| grant.deadline > now)
            .map(|grant| grant.deadline)
    }

    async fn exec_lookup(
        &self,
        lookup: Lookup,
        stdin: Option<Binary>,
        lost_receipt: fn(HostError) -> Result<ExecResult>,
    ) -> Result<ExecResult> {
        let expected = match &lookup {
            Lookup::Named { operation, .. } => Some(operation.clone()),
            _ => None,
        };
        let (mut control, op) = match self.claim(lookup).await {
            Err(HostError::Unavailable) => {
                return Ok(ExecResult::Failed(ExecFailure::Unavailable {}));
            }
            other => other?,
        };
        if expected.is_some_and(|expected| expected != op) {
            return Err(failed("unexpected approved command"));
        }
        let Resource::Exec {
            piped_stdin,
            timeout_seconds,
            ..
        } = op
        else {
            return Err(failed("not an exec"));
        };
        if !piped_stdin && stdin.is_some() {
            return Err(failed("stdin not published"));
        }
        let client_id = Uuid::new_v4().to_string();
        send(&mut control, json!({"type":"open","client_id":client_id})).await?;
        let open = timeout(HANDSHAKE, event(&mut control))
            .await
            .map_err(failed)??;
        if open["type"] != "open" || open["client_id"] != client_id {
            return Err(failed("unexpected exec stream reply"));
        }
        let ticket = field(&open, "ticket")?;
        self.exec_stream(control, ticket, timeout_seconds, stdin)
            .await
            .or_else(lost_receipt)
    }

    async fn exec_stream(
        &self,
        mut control: Ws,
        ticket: &str,
        timeout_seconds: NonZeroU16,
        stdin: Option<Binary>,
    ) -> Result<ExecResult> {
        let ws = self.identity.pair(ticket).await?;
        let (mut sink, mut source) = ws.split();
        let input = async {
            if let Some(Binary(bytes)) = stdin {
                for chunk in bytes.chunks(32768) {
                    sink.send(Message::binary([b"I".as_slice(), chunk].concat()))
                        .await
                        .map_err(failed)?;
                }
            }
            sink.send(Message::binary(b"F".to_vec()))
                .await
                .map_err(failed)
        };
        let output = async {
            let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
            while let Some(frame) = source.next().await {
                match frame.map_err(failed)? {
                    Message::Binary(bytes) => match bytes.as_ref() {
                        [b'X', a, b, c, d] => {
                            return Ok(ExecResult::Exited {
                                exit: i32::from_be_bytes([*a, *b, *c, *d]),
                                stdout: Binary(stdout),
                                stderr: Binary(stderr),
                            });
                        }
                        [b'Z', why] => {
                            return Ok(ExecResult::Failed(match why {
                                b'L' => ExecFailure::LaunchFailed {},
                                b'T' => ExecFailure::TimedOut {},
                                b'S' => ExecFailure::Stopped {},
                                b'U' => ExecFailure::Unknown {},
                                _ => return Err(failed("invalid terminal frame")),
                            }));
                        }
                        [tag @ (b'O' | b'E'), chunk @ ..]
                            if stdout.len() + stderr.len() + chunk.len() <= 256 * 1024 =>
                        {
                            if *tag == b'O' {
                                stdout.extend_from_slice(chunk);
                            } else {
                                stderr.extend_from_slice(chunk);
                            }
                        }
                        _ => return Err(failed("invalid frame or output limit exceeded")),
                    },
                    Message::Ping(_) | Message::Pong(_) => (),
                    _ => break,
                }
            }
            Err(failed("exec exit not delivered"))
        };
        let heartbeat = async {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                send(&mut control, json!({"type":"ping"})).await?;
                if event(&mut control).await?["type"] != "pong" {
                    return Err(failed("unexpected control event"));
                }
            }
        };
        timeout(
            Duration::from_secs(u64::from(timeout_seconds.get()) + 12),
            async {
                tokio::select! {
                    done = async { tokio::try_join!(input,output) } => done.map(|(_,result)|result),
                    closed = heartbeat => closed,
                }
            },
        )
        .await
        .map_err(failed)?
    }
}

/// Only constructed after a successful lookup and actual runtime loopback bind.
pub struct Forward {
    /// Correlation ID used by the runtime to claim this forward.
    pub id: Uuid,
    pub address: SocketAddr,
    task: JoinHandle<Result<()>>,
    stop: Option<oneshot::Sender<()>>,
}
impl Forward {
    /// Observe the listener's terminal control result once. Loss of control
    /// reports a transport error, not confirmation of any host-side teardown.
    pub async fn closed(mut self) -> Result<()> {
        self.wait_closed().await
    }

    /// Cancel-safe wait for control loss. A cancelled wait leaves the
    /// listener owned by this handle so the caller can still await close.
    pub async fn wait_closed(&mut self) -> Result<()> {
        (&mut self.task).await.map_err(failed)?
    }

    /// Release the local listener, pending clients and paired streams before
    /// returning. This is not a receipt for remote host teardown.
    pub async fn close(mut self) -> Result<()> {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        self.wait_closed().await
    }
}
impl Drop for Forward {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// The claimed computer carriage: one paired stream speaking the
/// endpoint-owned length-prefixed JSON grammar for the grant's window.
/// Dropping it closes the claim's control connection.
pub struct ComputerObserve {
    client: computer::CarriageClient,
    deadline: tokio::time::Instant,
    control: JoinHandle<Result<()>>,
}
impl ComputerObserve {
    pub(super) fn new(
        ws: Ws,
        deadline: tokio::time::Instant,
        control: JoinHandle<Result<()>>,
    ) -> Self {
        Self {
            client: computer::CarriageClient::new(ws),
            deadline,
            control,
        }
    }

    /// One observe request. The reply is the host endpoint's carriage
    /// document verbatim: the driver's structured result, or its honest
    /// refusal, correlated by id. A request past the grant window fails.
    pub async fn observe(&mut self, verb: ComputerVerb, arguments: &Value) -> Result<Value> {
        match timeout_at(self.deadline, self.client.observe(verb, arguments)).await {
            Ok(result) => result,
            Err(_) => Err(failed("computer observe window elapsed")),
        }
    }
}
impl Drop for ComputerObserve {
    fn drop(&mut self) {
        self.control.abort();
    }
}
