use super::{ControlAction, Position, TalkCause, TalkEvent};
use crate::{agents_ws_url_from_product_base, HyperCliClient};
use futures_util::{SinkExt, StreamExt};
use secrecy::{ExposeSecret, SecretString};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};
use url::Url;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
#[derive(thiserror::Error, Debug)]
pub enum TalkError {
    #[error("invalid Talk operation: {0}")]
    Invalid(&'static str),
    #[error("invalid Talk wire frame")]
    Protocol,
    #[error("Talk connection unavailable")]
    Connection,
}
use TalkError::{Connection, Invalid, Protocol};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum TalkRole {
    Publisher { offer_covered: bool },
    Observer,
}

#[derive(Debug, PartialEq)]
pub enum TalkInput {
    Talk(TalkEvent),
    Transcript {
        turn_id: String,
        text: String,
        is_final: bool,
    },
    Aborted {
        turn_id: String,
    },
    TurnFailed {
        turn_id: String,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Starting,
    Recording,
    Committed,
    Aborting,
}
struct Take {
    id: String,
    phase: Phase,
    sent: u64,
    acknowledged: u64,
    credit: u64,
    short: bool,
    committed: bool,
    prior_seal: Option<String>,
    terminal_deadline: Option<tokio::time::Instant>,
}

/// Single-owner ordered socket. Poll `next_event` for Talk and correlated ASR;
/// there is no background prompt, retry, or automatic seal acknowledgment.
pub struct TalkSession {
    ws: Socket,
    role: TalkRole,
    covered: bool,
    edit_fence: bool,
    timeout: Duration,
    failed: bool,
    take: Option<Take>,
    sealed: Option<String>,
    used: HashSet<String>,
    owners: HashMap<String, String>,
    checkpoints: HashMap<String, Option<u64>>, // None: Backend retired this stream in this era
    pending: VecDeque<TalkInput>,
}

impl HyperCliClient {
    pub async fn connect_talk(
        &self,
        session_id: &str,
        agent_id: &str,
        role: TalkRole,
    ) -> Result<TalkSession, TalkError> {
        let url = agents_ws_url_from_product_base(self.api_base.as_str())
            .map_err(|_| Invalid("agents URL"))?;
        TalkSession::connect(
            url,
            &self.api_key,
            session_id,
            agent_id,
            role,
            Duration::from_secs(30),
        )
        .await
    }
}

async fn frame(ws: &mut Socket) -> Result<Value, TalkError> {
    loop {
        match ws.next().await.ok_or(Connection)?.map_err(|_| Connection)? {
            Message::Text(s) => {
                let mut v: Value = serde_json::from_str(&s).map_err(|_| Protocol)?;
                if v.get("event").is_none() {
                    v["event"] = v.get("type").cloned().ok_or(Protocol)?;
                }
                return Ok(v);
            }
            Message::Ping(_) => ws.flush().await.map_err(|_| Connection)?,
            Message::Pong(_) => (),
            Message::Close(_) => return Err(Connection),
            _ => return Err(Protocol),
        }
    }
}

impl TalkSession {
    pub async fn connect(
        mut url: Url,
        token: &SecretString,
        session_id: &str,
        agent_id: &str,
        role: TalkRole,
        limit: Duration,
    ) -> Result<Self, TalkError> {
        if !matches!(url.scheme(), "ws" | "wss")
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || session_id.is_empty()
            || agent_id.is_empty()
            || token.expose_secret().is_empty()
        {
            return Err(Invalid("Talk binding"));
        }
        url.path_segments_mut()
            .map_err(|_| Invalid("agents URL"))?
            .pop_if_empty()
            .extend(["voice", "transcribe"]);
        let publisher = matches!(role, TalkRole::Publisher { .. });
        let offer = role
            == (TalkRole::Publisher {
                offer_covered: true,
            });
        url.query_pairs_mut().extend_pairs([
            ("token", token.expose_secret()),
            ("session_id", session_id),
            ("agent_id", agent_id),
            ("role", if publisher { "publisher" } else { "observer" }),
        ]);
        if publisher {
            url.query_pairs_mut().append_pair("protocol", "2");
        }
        if offer {
            url.query_pairs_mut().append_pair("talkFsm", "2");
        }
        let mut req = url
            .as_str()
            .into_client_request()
            .map_err(|_| Invalid("agents URL"))?;
        let mut auth: tokio_tungstenite::tungstenite::http::HeaderValue =
            format!("Bearer {}", token.expose_secret())
                .parse()
                .map_err(|_| Invalid("credential"))?;
        auth.set_sensitive(true);
        req.headers_mut().insert("authorization", auth);
        let cfg = WebSocketConfig::default()
            .max_message_size(Some(262144))
            .max_frame_size(Some(262144));
        let (ws, ready) = timeout(limit, async {
            let (mut ws, _) = connect_async_with_config(req, Some(cfg), false)
                .await
                .map_err(|_| Connection)?;
            let ready = frame(&mut ws).await?;
            Ok::<_, TalkError>((ws, ready))
        })
        .await
        .map_err(|_| Connection)??;
        if publisher {
            if ready["event"] != "ready"
                || ready["protocol"] != 2
                || ready["results"] != "post_commit"
                || !ready["formats"]
                    .as_array()
                    .is_some_and(|f| f.iter().any(|v| v == "pcm_s16le"))
            {
                return Err(Protocol);
            }
        } else if ready["event"] != "talk.ready"
            || ready.get("role").is_some_and(|r| r != "observer")
        {
            return Err(Protocol);
        }
        Ok(Self {
            ws,
            role,
            covered: offer && ready["talkFsm"] == 2,
            edit_fence: ready["editFence"] == true,
            timeout: limit,
            failed: false,
            take: None,
            sealed: None,
            used: HashSet::new(),
            owners: HashMap::new(),
            checkpoints: HashMap::new(),
            pending: VecDeque::new(),
        })
    }

    pub fn covered_talk(&self) -> bool {
        self.covered && !self.failed
    }

    pub fn supports_edit_fence(&self) -> bool {
        self.covered_talk() && self.edit_fence
    }

    fn publisher(&self) -> Result<(), TalkError> {
        if self.failed {
            Err(Connection)
        } else if self.role == TalkRole::Observer {
            Err(Invalid("publisher required"))
        } else {
            Ok(())
        }
    }

    async fn send(&mut self, msg: Message) -> Result<(), TalkError> {
        if self.failed {
            return Err(Connection);
        }
        // A cancelled or failed write has ambiguous delivery. Fence this era.
        self.failed = true;
        timeout(self.timeout, self.ws.send(msg))
            .await
            .map_err(|_| Connection)?
            .map_err(|_| Connection)?;
        self.failed = false;
        Ok(())
    }
    async fn json(&mut self, v: Value) -> Result<(), TalkError> {
        self.send(Message::Text(v.to_string().into())).await
    }

    /// Open a fresh turn and wait for correlated PCM credit.
    pub async fn start_turn(&mut self, id: &str) -> Result<(), TalkError> {
        self.publisher()?;
        if self.take.is_some()
            || id.is_empty()
            || id.chars().count() > 128
            || self.used.len() >= 256
            || !self.used.insert(id.to_owned())
        {
            return Err(Invalid("PCM turn"));
        }
        self.take = Some(Take {
            id: id.to_owned(),
            phase: Phase::Starting,
            sent: 0,
            acknowledged: 0,
            credit: 0,
            short: false,
            committed: false,
            prior_seal: self.sealed.take(),
            terminal_deadline: None,
        });
        self.json(json!({"event":"start","turn_id":id,"format":"pcm_s16le","sample_rate":16000,"channels":1,"frame_ms":20})).await?;
        self.wait_credit(id, 0).await
    }

    fn take(&self, id: &str) -> Result<&Take, TalkError> {
        self.publisher()?;
        self.take
            .as_ref()
            .filter(|t| t.id == id)
            .ok_or(Invalid("stale PCM turn"))
    }

    pub async fn write_pcm(&mut self, id: &str, bytes: &[u8]) -> Result<(), TalkError> {
        let t = self.take(id)?;
        let n = bytes.len() as u64;
        if n == 0
            || n > 640
            || !n.is_multiple_of(2)
            || t.short
            || t.sent + n > 120 * 32000
            || t.phase != Phase::Recording
        {
            return Err(Invalid("PCM frame"));
        }
        self.wait_credit(id, n).await?;
        self.send(Message::Binary(bytes.to_vec().into())).await?;
        let t = self.take.as_mut().unwrap();
        t.sent += n;
        t.short = n < 640;
        Ok(())
    }

    async fn wait_credit(&mut self, id: &str, n: u64) -> Result<(), TalkError> {
        let deadline = tokio::time::Instant::now() + self.timeout;
        loop {
            let t = self.take(id)?;
            if t.phase == Phase::Recording && t.sent + n <= t.acknowledged + t.credit {
                break;
            }
            match tokio::time::timeout_at(deadline, self.read_one()).await {
                Ok(Ok(Some(event))) if self.pending.len() < 64 => self.pending.push_back(event),
                Ok(Ok(None)) => (),
                Ok(Err(e)) => return Err(e),
                _ => {
                    self.failed = true;
                    return Err(Connection);
                }
            }
        }
        Ok(())
    }

    pub async fn commit_turn(&mut self, id: &str) -> Result<(), TalkError> {
        let t = self.take(id)?;
        if t.phase != Phase::Recording || t.sent == 0 {
            return Err(Invalid("no recorded audio"));
        }
        self.json(json!({"event":"commit","turn_id":id,"total_samples":t.sent/2}))
            .await?;
        let t = self.take.as_mut().unwrap();
        t.phase = Phase::Committed;
        t.committed = true;
        t.terminal_deadline = Some(tokio::time::Instant::now() + self.timeout);
        self.sealed = Some(id.to_owned());
        Ok(())
    }
    pub async fn abort_turn(&mut self, id: &str) -> Result<(), TalkError> {
        let t = self.take(id)?;
        if !matches!(t.phase, Phase::Recording | Phase::Committed) {
            return Err(Invalid("no abortable turn"));
        }
        let t = self.take.as_mut().unwrap();
        t.phase = Phase::Aborting;
        t.terminal_deadline
            .get_or_insert_with(|| tokio::time::Instant::now() + self.timeout);
        self.sealed = None;
        self.json(json!({"event":"abort","turn_id":id})).await
    }

    /// `basis` identifies a seal request or the exact stream revision to discard.
    pub async fn control(
        &mut self,
        action: ControlAction,
        through: Option<&str>,
        basis: Option<&Position>,
        cause: Option<TalkCause>,
    ) -> Result<(), TalkError> {
        self.publisher()?;
        if !self.covered && (basis.is_some() || cause.is_some()) {
            return Err(Invalid("covered Talk was not negotiated"));
        }
        let edit = action == ControlAction::Discard && basis.is_some();
        if edit && !self.supports_edit_fence() {
            return Err(Invalid("Talk edit fence was not negotiated"));
        }
        let owner = through.and_then(|id| self.owners.get(id));
        if self.covered
            && matches!(action, ControlAction::End | ControlAction::Silence)
            && (through.is_none()
                || self.sealed.as_deref() != through
                || owner.is_some_and(|s| self.checkpoints.get(s) == Some(&None))
                || basis.is_some_and(|p| {
                    self.checkpoints.get(&p.stream_id) == Some(&None)
                        || owner.is_some_and(|s| s != &p.stream_id)
                }))
        {
            return Err(Invalid("unsealed coverage"));
        }
        let mut msg = json!({"event":"talk.control","action":action});
        if let Some(id) = through {
            msg["through"] = json!(id);
        }
        if let Some(p) = basis {
            if p.seq == 0
                || p.stream_id.is_empty()
                || (edit && p.stream_id.chars().count() > 128)
                || !(edit || matches!(action, ControlAction::End | ControlAction::Silence))
            {
                return Err(Invalid("Talk control position"));
            }
            msg["basisSeq"] = json!(p.seq);
            msg["streamId"] = json!(p.stream_id);
        }
        if let Some(c) = cause {
            if action != ControlAction::End
                || !matches!(c, TalkCause::AppExplicitEnd | TalkCause::AppQuietEnd)
            {
                return Err(Invalid("publisher cause"));
            }
            msg["cause"] = json!(c);
        }
        // A fenced edit can race a successor. Only the server's discard update
        // retires its stream; a stale edit result leaves local coverage intact.
        if action == ControlAction::Discard && !edit {
            self.sealed = None;
        }
        if !edit && matches!(action, ControlAction::Discard | ControlAction::Supersede) {
            if let Some(t) = self.take.as_mut() {
                t.prior_seal = None;
            }
        }
        self.json(msg).await
    }

    pub async fn next_event(&mut self) -> Result<TalkInput, TalkError> {
        if let Some(e) = self.pending.pop_front() {
            return Ok(e);
        }
        loop {
            if let Some(e) = self.read_one().await? {
                return Ok(e);
            }
        }
    }

    pub async fn close(mut self) -> Result<(), TalkError> {
        timeout(self.timeout, self.ws.close(None))
            .await
            .map_err(|_| Connection)?
            .map_err(|_| Connection)
    }

    async fn read_one(&mut self) -> Result<Option<TalkInput>, TalkError> {
        if self.failed {
            return Err(Connection);
        }
        let incoming = match self.take.as_ref().and_then(|t| t.terminal_deadline) {
            Some(deadline) => tokio::time::timeout_at(deadline, frame(&mut self.ws))
                .await
                .unwrap_or(Err(Connection)),
            None => frame(&mut self.ws).await,
        };
        let result = match incoming {
            Ok(v) => self.apply(v),
            Err(e) => Err(e),
        };
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    fn observe_coverage(&mut self, event: &TalkEvent) -> Result<(), TalkError> {
        let (stream, seq, id, discard) = match event {
            TalkEvent::Update {
                position,
                action,
                turn_id,
                through,
                ..
            } => (
                &position.stream_id,
                position.seq,
                turn_id.as_ref().or(through.as_ref()),
                action == "discard",
            ),
            TalkEvent::SealRequested {
                stream_id,
                basis_seq,
                ..
            } => (
                stream_id,
                *basis_seq,
                self.sealed
                    .as_ref()
                    .or_else(|| self.take.as_ref()?.prior_seal.as_ref()),
                false,
            ),
            _ => return Ok(()),
        };
        let last = self.checkpoints.get(stream).copied();
        if stream.is_empty()
            || seq == 0
            || last == Some(None)
            || last.flatten().is_some_and(|n| seq < n)
        {
            return Ok(());
        }
        if last.is_none() && self.checkpoints.len() >= 256 {
            return Err(Protocol);
        }
        if let Some(tid) = id.filter(|id| self.used.contains(*id)) {
            self.owners
                .entry(tid.clone())
                .or_insert_with(|| stream.clone());
        }
        let retired = discard && last != Some(Some(seq));
        self.checkpoints
            .insert(stream.clone(), (!retired).then_some(seq));
        if retired {
            let belongs = |id: &String| self.owners.get(id) == Some(stream);
            if self.sealed.as_ref().is_some_and(belongs) {
                self.sealed = None;
            }
            if let Some(t) = self.take.as_mut() {
                if t.prior_seal.as_ref().is_some_and(belongs) {
                    t.prior_seal = None;
                }
            }
        }
        Ok(())
    }
    fn apply(&mut self, v: Value) -> Result<Option<TalkInput>, TalkError> {
        let kind = v["event"].as_str().ok_or(Protocol)?;
        if kind.starts_with("talk.") {
            if self.role == TalkRole::Observer
                && matches!(
                    kind,
                    "talk.terminal" | "talk.submission" | "talk.sealRequested" | "talk.editResult"
                )
            {
                return Ok(None);
            }
            let event = serde_json::from_value(v).map_err(|_| Protocol)?;
            if self.covered {
                self.observe_coverage(&event)?;
            }
            return Ok(Some(TalkInput::Talk(event)));
        }
        let id = v["turn_id"].as_str().ok_or(Protocol)?;
        // Late frames for an earlier ID cannot mutate or confirm the current take.
        let Some(t) = self.take.as_mut().filter(|t| t.id == id) else {
            return Ok(None);
        };
        match kind {
            "started" | "ack" => {
                let credit = v["credit_bytes"].as_u64().ok_or(Protocol)?.min(6400);
                if kind == "started" {
                    if t.phase != Phase::Starting {
                        return Err(Protocol);
                    }
                    t.phase = Phase::Recording;
                } else {
                    let ack = v["bytes"].as_u64().ok_or(Protocol)?;
                    if !ack.is_multiple_of(2) || ack < t.acknowledged || ack > t.sent {
                        return Err(Protocol);
                    }
                    t.acknowledged = ack;
                }
                t.credit = credit;
                Ok(None)
            }
            "transcript.delta" | "transcript.final" if t.committed => {
                let is_final = kind == "transcript.final";
                if t.phase == Phase::Aborting && !is_final {
                    return Ok(None);
                }
                let text = v["text"].as_str().ok_or(Protocol)?.to_owned();
                if is_final {
                    self.take = None;
                } // Never restore `sealed` from recognizer evidence.
                Ok(Some(TalkInput::Transcript {
                    turn_id: id.to_owned(),
                    text,
                    is_final,
                }))
            }
            "aborted" if t.phase == Phase::Aborting => {
                if t.sent == 0 && !t.committed {
                    self.sealed = t.prior_seal.take();
                }
                self.take = None;
                Ok(Some(TalkInput::Aborted {
                    turn_id: id.to_owned(),
                }))
            }
            "error" => {
                self.take = None;
                self.sealed = None;
                Ok(Some(TalkInput::TurnFailed {
                    turn_id: id.to_owned(),
                }))
            }
            _ => Err(Protocol),
        }
    }
}
