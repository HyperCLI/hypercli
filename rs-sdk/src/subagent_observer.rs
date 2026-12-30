//! Dedicated product transport. No session registration, attachment or automatic replay.
use crate::{subagent_transcript::ViewRef, subagents::*, SubagentTranscript};
use futures_util::{SinkExt, StreamExt};
use secrecy::{ExposeSecret, SecretString};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    net::TcpStream,
    sync::{mpsc, oneshot, Notify},
    time::{timeout, Instant},
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Error, Message},
    MaybeTlsStream, WebSocketStream,
};
use ErrorCode::{Denied, InvalidRequest as Invalid, ResyncRequired as Resync, Unavailable};

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_PENDING: usize = 8;
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Result<T> = std::result::Result<T, ErrorCode>;

#[derive(Debug)]
pub struct SubagentList {
    pub items: Vec<Child>,
    pub coverage: Option<Coverage>,
    pub arrival_child_id: Option<String>,
    pub next_cursor: Option<Cursor>,
    pub has_more: bool,
}

#[derive(Debug)]
pub struct SubagentTail {
    pub as_of: Position,
    pub items: Vec<Row>,
    pub coverage: Coverage,
    pub next_cursor: Option<Cursor>,
    pub has_more: bool,
}

/// A connection-local watch, not a control or chat grant.
pub struct SubagentWatch {
    pub subscription_id: String,
    /// Position acknowledged at registration. Resume from the applied transcript instead.
    pub position: Position,
    events: mpsc::Receiver<Event>,
    error: Arc<Mutex<Option<ErrorCode>>>,
}

impl SubagentWatch {
    fn check(&self) -> Result<()> {
        match self.error.lock().map_err(|_| Unavailable)?.clone() {
            Some(code) => Err(code),
            None => Ok(()),
        }
    }

    /// Revocation and unsubscribe fence events already in the local queue.
    pub async fn next_event(&mut self) -> Result<Event> {
        let event = self.events.recv().await;
        self.check()?;
        event.ok_or(Unavailable)
    }
}

struct Watch {
    child: Option<String>,
    position: Position,
    events: mpsc::Sender<Event>,
    error: Arc<Mutex<Option<ErrorCode>>>,
    transcript: Option<SubagentTranscript>,
}

impl Watch {
    fn end(&self, code: ErrorCode) {
        if let Ok(mut error) = self.error.lock() {
            *error = Some(code.clone());
        }
        invalidate(&self.transcript, &code);
    }

    fn deliver(&mut self, event: Event) -> Result<()> {
        id(&event.position.0)?;
        id(&event.previous_position.0)?;
        if self.position == event.position {
            return Ok(());
        }
        if self.position != event.previous_position || self.events.capacity() == 0 {
            return Err(Resync);
        }
        if self.child.is_none() != matches!(&event.change, Change::Roster { .. }) {
            return Err(Resync);
        }
        match &event.change {
            Change::Roster {
                roster,
                coverage,
                arrival_child_id,
            } => {
                if roster.len() > 256 || *coverage == Coverage::Unavailable {
                    return Err(Invalid);
                }
                let mut known = HashSet::new();
                for child in roster {
                    id(&child.child_id)?;
                    if child
                        .parent_child_id
                        .as_ref()
                        .is_some_and(|p| !known.contains(p))
                        || !known.insert(&child.child_id)
                        || child.stop_reason.as_ref().is_some_and(|reason| {
                            child.state != crate::subagents::State::Idle
                                || !matches!(
                                    reason,
                                    StopReason::EndTurn | StopReason::Cancelled | StopReason::Error
                                )
                        })
                    {
                        return Err(Invalid);
                    }
                }
                if arrival_child_id
                    .as_ref()
                    .is_some_and(|id| *coverage != Coverage::Complete || !known.contains(id))
                {
                    return Err(Invalid);
                }
            }
            Change::Item { item } => {
                validate_row(item, self.child.as_deref().ok_or(Invalid)?, None)?
            }
            Change::Status {
                current_run_id,
                status,
            } => {
                id(current_run_id)?;
                validate_run(status)?;
            }
        }
        // Serialize apply + enqueue with the transcript handoff.
        let _guard = self.error.lock().map_err(|_| Unavailable)?;
        if let Some(view) = &self.transcript {
            view.apply(event.clone())?;
        }
        self.position = event.position.clone();
        self.events.try_send(event).map_err(|_| Resync)
    }
}

fn invalidate(view: &Option<SubagentTranscript>, code: &ErrorCode) {
    if matches!(code, Denied | ErrorCode::Revoked | Resync) {
        if let Some(view) = view {
            view.invalidate(code.clone());
        }
    }
}

fn id(value: &str) -> Result<()> {
    if value.is_empty() {
        Err(Invalid)
    } else {
        Ok(())
    }
}

fn page(cursor: &Option<Cursor>, limit: Option<u32>) -> Result<()> {
    if limit == Some(0) || cursor.as_ref().is_some_and(|c| c.0.is_empty()) {
        Err(Invalid)
    } else {
        Ok(())
    }
}

fn page_result(cursor: &Option<Cursor>, more: bool) -> Result<()> {
    if cursor.is_some() != more {
        return Err(Invalid);
    }
    page(cursor, None)
}

const MAX_SAFE: u64 = (1 << 53) - 1;

// Check field presence before serde turns explicit nulls into absent options.
fn history_shape(frame: &Value, history: bool) -> bool {
    let record = |v: &Value| {
        v.get("order").is_some() == history
            && [
                "order",
                "assignment",
                "action",
                "result",
                "phase",
                "exitCode",
            ]
            .iter()
            .all(|key| v.get(key).is_none_or(|value| history && !value.is_null()))
            && !v
                .get("assignment")
                .and_then(|a| a.get("description"))
                .is_some_and(Value::is_null)
    };
    match frame["type"].as_str() {
        Some("subagentReadResult") => {
            record(frame)
                && frame["previousRuns"]
                    .as_array()
                    .is_some_and(|runs| runs.iter().all(record))
        }
        Some("subagentTailResult") => frame["items"]
            .as_array()
            .is_some_and(|items| items.iter().all(record)),
        Some("subagentEvent") => ["status", "item"]
            .iter()
            .all(|key| frame.get(key).is_none_or(record)),
        _ => true,
    }
}

fn summary(value: &str, limit: usize) -> bool {
    !value.trim().is_empty() && value.len() <= limit
}

fn validate_run(run: &Run) -> Result<()> {
    if run.revision > MAX_SAFE || run.order.is_some_and(|n| n > MAX_SAFE) {
        return Err(Invalid);
    }
    if let Some(task) = &run.assignment {
        id(&task.parent_session_id)?;
        if task.description.as_ref().is_some_and(|s| !summary(s, 1024)) {
            return Err(Invalid);
        }
    }
    for stamp in [&run.started_at, &run.ended_at].into_iter().flatten() {
        let time = chrono::DateTime::parse_from_rfc3339(stamp).map_err(|_| Invalid)?;
        // Match datetime.fromisoformat's calendar range and exclude leap seconds.
        if stamp.starts_with("0000")
            || stamp.as_bytes().get(10) != Some(&b'T')
            || stamp.ends_with('z')
            || time.timestamp_subsec_nanos() >= 1_000_000_000
        {
            return Err(Invalid);
        }
    }
    id(&run.run_id)
}

fn validate_row(row: &Row, child: &str, run: Option<&str>) -> Result<()> {
    let Display::SessionUpdate { params } = &row.acp;
    if params.session_id != child || run.is_some_and(|run| run != row.run_id) {
        return Err(Resync);
    }
    if row.seq > MAX_SAFE || row.revision > MAX_SAFE || row.order.is_some_and(|n| n > MAX_SAFE) {
        return Err(Invalid);
    }
    if row.phase.is_some() && !matches!(params.update, Update::AgentMessageChunk { .. }) {
        return Err(Invalid);
    }
    let outcome = row.result.is_some() || row.exit_code.is_some();
    if row.action.is_some() || outcome {
        let Update::ToolCall { title, status, .. } = &params.update else {
            return Err(Invalid);
        };
        let terminal = matches!(status, Some(ToolStatus::Completed | ToolStatus::Failed))
            || (status.is_none() && title.ends_with(" · interrupted"));
        if (outcome && !terminal)
            || row
                .action
                .as_ref()
                .is_some_and(|a| !summary(&a.summary, 1024))
            || row.result.as_ref().is_some_and(|s| !summary(s, 4096))
            || (row.exit_code.is_some()
                && !matches!(title.split(" · ").next(), Some("Command" | "Read file")))
        {
            return Err(Invalid);
        }
    }
    id(&row.run_id)?;
    id(&row.item_id)?;
    match &params.update {
        Update::ToolCall { tool_call_id, .. } | Update::ToolCallUpdate { tool_call_id, .. } => {
            id(tool_call_id)
        }
        Update::SessionMessage {
            message_id,
            sender_session_id,
            recipient_session_id,
            ..
        } => {
            id(message_id)?;
            id(sender_session_id)?;
            id(recipient_session_id)
        }
        Update::SessionMessageChunk { message_id, .. } => id(message_id),
        _ => Ok(()),
    }
}

enum Reply {
    List(SubagentList),
    Read(Box<ReadResult>),
    Tail(SubagentTail),
    Watch(SubagentWatch),
    Released,
}

struct Pending {
    request: Request,
    result: oneshot::Sender<Result<Reply>>,
    transcript: Option<SubagentTranscript>,
    deadline: Instant,
}

impl Pending {
    fn child(&self) -> Option<&str> {
        match &self.request {
            Request::SubagentRead { child_id, .. }
            | Request::SubagentTail { child_id, .. }
            | Request::SubagentSubscribe { child_id, .. } => Some(child_id),
            _ => None,
        }
    }

    fn fail(self, code: ErrorCode) {
        invalidate(&self.transcript, &code);
        let _ = self.result.send(Err(code));
    }
}

/// One socket bound to a single authorized DM. Close or drop it
/// when switching accounts. Subscribe and Roster register watches.
pub struct SubagentObserver {
    session_id: String,
    history: bool,
    commands: mpsc::Sender<Pending>,
    closed: tokio::task::JoinHandle<()>,
    abandoned: Arc<Notify>,
}

// Cancellation can land after dispatch installs a watch but before the
// caller receives its ID. Only this particular private view may be retired.
struct Bootstrap<'a> {
    view: Option<&'a SubagentTranscript>,
    wake: &'a Notify,
}

impl Drop for Bootstrap<'_> {
    fn drop(&mut self) {
        if let Some(view) = self.view {
            view.abandon();
            self.wake.notify_one();
        }
    }
}

impl SubagentObserver {
    /// True once the transport stopped accepting requests. A product
    /// `unavailable` reply alone is not a reason to reconnect.
    pub fn is_disconnected(&self) -> bool {
        self.commands.is_closed()
    }

    pub fn history(&self) -> bool {
        self.history
    }

    pub(crate) async fn connect(
        base: &str,
        session: &str,
        credential: &SecretString,
    ) -> Result<Self> {
        id(session)?;
        let token = credential.expose_secret();
        if token.is_empty() || token.chars().any(char::is_whitespace) {
            return Err(Denied);
        }
        let mut url = crate::agents_ws_url_from_product_base(base).map_err(|_| Invalid)?;
        if !url.path().ends_with("/ws") || !url.username().is_empty() || url.password().is_some() {
            return Err(Invalid);
        }
        url.set_query(Some("mode=observe&subagentStream=1&subagentHistory=1"));
        let mut req = url.as_str().into_client_request().map_err(|_| Invalid)?;
        let mut bearer =
            tokio_tungstenite::tungstenite::http::HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| Denied)?;
        bearer.set_sensitive(true);
        req.headers_mut().insert("authorization", bearer);
        let (mut socket, _) = timeout(TIMEOUT, connect_async(req))
            .await
            .map_err(|_| Unavailable)?
            .map_err(|e| match e {
                Error::Http(response) if matches!(response.status().as_u16(), 401 | 403) => Denied,
                _ => Unavailable,
            })?;
        let ready = timeout(TIMEOUT, receive(&mut socket))
            .await
            .map_err(|_| Unavailable)??;
        if ready["type"] != "ready" {
            return Err(Invalid);
        }
        if ready["subagentStream"] != 1 {
            return Err(ErrorCode::Unsupported);
        }
        let history = match ready.get("subagentHistory") {
            None => false,
            Some(value) if value.as_u64() == Some(1) => true,
            _ => return Err(ErrorCode::Unsupported),
        };
        let (commands, receiver) = mpsc::channel(MAX_PENDING);
        let abandoned = Arc::new(Notify::new());
        let wake = abandoned.clone();
        let closed = tokio::spawn(async move {
            let mut state = State {
                history,
                ..State::default()
            };
            let code = state
                .drive(&mut socket, receiver, wake)
                .await
                .err()
                .unwrap_or(Unavailable);
            state.withdraw(None, code);
            let _ = timeout(TIMEOUT, socket.close(None)).await;
        });
        Ok(Self {
            history,
            session_id: session.into(),
            commands,
            closed,
            abandoned,
        })
    }

    async fn request(
        &self,
        request: Request,
        transcript: Option<SubagentTranscript>,
    ) -> Result<Reply> {
        let (result, response) = oneshot::channel();
        self.commands
            .try_send(Pending {
                request,
                result,
                transcript,
                deadline: Instant::now() + TIMEOUT,
            })
            .map_err(|_| Unavailable)?;
        timeout(TIMEOUT, response)
            .await
            .map_err(|_| Unavailable)?
            .map_err(|_| Unavailable)?
    }

    pub async fn list(&self, cursor: Option<Cursor>, limit: Option<u32>) -> Result<SubagentList> {
        page(&cursor, limit)?;
        match self
            .request(
                Request::SubagentList {
                    request_id: String::new(),
                    session_id: self.session_id.clone(),
                    cursor,
                    limit,
                },
                None,
            )
            .await?
        {
            Reply::List(result) => Ok(result),
            _ => Err(Invalid),
        }
    }

    pub async fn read(
        &self,
        child: &str,
        cursor: Option<Cursor>,
        limit: Option<u32>,
    ) -> Result<ReadResult> {
        id(child)?;
        page(&cursor, limit)?;
        match self
            .request(
                Request::SubagentRead {
                    request_id: String::new(),
                    session_id: self.session_id.clone(),
                    child_id: child.into(),
                    cursor,
                    limit,
                },
                None,
            )
            .await?
        {
            Reply::Read(result) => Ok(*result),
            _ => Err(Invalid),
        }
    }

    pub async fn tail(
        &self,
        child: &str,
        run: Option<&str>,
        cursor: Option<Cursor>,
        limit: Option<u32>,
    ) -> Result<SubagentTail> {
        id(child)?;
        page(&cursor, limit)?;
        if let Some(run) = run {
            id(run)?;
        }
        match self
            .request(
                Request::SubagentTail {
                    request_id: String::new(),
                    session_id: self.session_id.clone(),
                    child_id: child.into(),
                    run_id: run.map(str::to_owned),
                    cursor,
                    limit,
                },
                None,
            )
            .await?
        {
            Reply::Tail(result) => Ok(result),
            _ => Err(Invalid),
        }
    }

    /// Follow the DM's bounded, parent-first tree. The first event is the baseline.
    pub async fn subscribe_roster(&self) -> Result<SubagentWatch> {
        let request = Request::SubagentRoster {
            request_id: String::new(),
            session_id: self.session_id.clone(),
        };
        match self.request(request, None).await? {
            Reply::Watch(result) => Ok(result),
            _ => Err(Invalid),
        }
    }

    /// Hydrate one selected child and return its live, automatically updated
    /// transcript. Check snapshot coverage. Release the watch with unsubscribe.
    pub async fn subscribe_transcript(
        &self,
        child: &str,
    ) -> Result<(SubagentTranscript, SubagentWatch)> {
        if !self.history {
            return Err(ErrorCode::Unsupported);
        }
        let read = self.read(child, None, None).await?;
        let runs = read.next_cursor.clone();
        let view = SubagentTranscript::new(read);
        let mut guard = Bootstrap {
            view: Some(&view),
            wake: &self.abandoned,
        };
        let mut watch = self.subscribe(child, None, Some(view.clone())).await?;
        let result = self.hydrate(child, &view, &mut watch, runs).await;
        if let Err(code) = result {
            // A watch gap may race a denial on the outstanding page.
            // Authorization loss must win over any recoverable watch error.
            if matches!(code, Denied | ErrorCode::Revoked) {
                return Err(code);
            }
            watch.check()?;
            if let Err(cleanup) = self.unsubscribe(&watch.subscription_id).await {
                // Withdrawal can retire the watch between check and dispatch,
                // leaving the queued unsubscribe with an invalid local ID.
                if let Err(cause @ (Denied | ErrorCode::Revoked)) = watch.check() {
                    return Err(cause);
                }
                // Only an acknowledged release permits retrying this failed
                // baseline. Neither a gap nor transport loss confirms release.
                return Err(match cleanup {
                    Resync | Unavailable => Invalid,
                    other => other,
                });
            }
            return Err(code);
        }
        guard.view = None;
        drop(guard);
        Ok((view, watch))
    }

    async fn hydrate(
        &self,
        child: &str,
        view: &SubagentTranscript,
        watch: &mut SubagentWatch,
        runs: Option<Cursor>,
    ) -> Result<()> {
        // Same ceiling as the Python reader: initial cut + 1024 older
        // windows, each up to 1600 rows at the default page size of 20.
        const MAX_CURSORS: usize = 1025 * (1600 / 20) - 1;
        let mut seen = HashSet::new();
        let mut cursor = None;
        loop {
            watch.check()?;
            let page = self.tail(child, None, cursor, None).await?;
            watch.check()?;
            cursor = page.next_cursor.clone();
            view.add_tail(page, true)?;
            let Some(next) = &cursor else { break };
            if seen.len() >= MAX_CURSORS || !seen.insert(next.0.clone()) {
                return Err(Resync);
            }
        }
        seen.clear();
        cursor = runs;
        while let Some(next) = cursor {
            if seen.len() >= MAX_CURSORS || !seen.insert(next.0.clone()) {
                return Err(Resync);
            }
            watch.check()?;
            let page = self.read(child, Some(next), None).await?;
            watch.check()?;
            cursor = page.next_cursor.clone();
            view.merge_read(page)?;
        }
        let error = watch.error.lock().map_err(|_| Unavailable)?;
        if let Some(code) = &*error {
            return Err(code.clone());
        }
        while watch.events.try_recv().is_ok() {}
        Ok(())
    }

    pub async fn subscribe(
        &self,
        child: &str,
        mut after: Option<Position>,
        transcript: Option<SubagentTranscript>,
    ) -> Result<SubagentWatch> {
        id(child)?;
        if let Some(view) = &transcript {
            let current = view.position_for(child)?;
            if after.as_ref().is_some_and(|p| *p != current) {
                return Err(Invalid);
            }
            after = Some(current);
        }
        if let Some(after) = &after {
            id(&after.0)?;
        }
        match self
            .request(
                Request::SubagentSubscribe {
                    request_id: String::new(),
                    session_id: self.session_id.clone(),
                    child_id: child.into(),
                    after,
                },
                transcript,
            )
            .await?
        {
            Reply::Watch(result) => Ok(result),
            _ => Err(Invalid),
        }
    }

    pub async fn unsubscribe(&self, subscription_id: &str) -> Result<()> {
        id(subscription_id)?;
        match self
            .request(
                Request::SubagentUnsubscribe {
                    request_id: String::new(),
                    subscription_id: subscription_id.into(),
                },
                None,
            )
            .await?
        {
            Reply::Released => Ok(()),
            _ => Err(Invalid),
        }
    }

    pub async fn close(self) {
        drop(self.commands);
        let _ = self.closed.await;
    }
}

async fn receive(socket: &mut Socket) -> Result<Value> {
    loop {
        match socket.next().await {
            Some(Ok(Message::Text(text))) => {
                return serde_json::from_str(&text).map_err(|_| Invalid);
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(Some(close))))
                if matches!(u16::from(close.code), 1008 | 4401 | 4403) =>
            {
                return Err(Denied);
            }
            Some(Ok(Message::Binary(_))) => return Err(Invalid),
            _ => return Err(Unavailable),
        }
    }
}

async fn send(socket: &mut Socket, request: &Request) -> Result<()> {
    let text = serde_json::to_string(request).map_err(|_| Invalid)?;
    timeout(TIMEOUT, socket.send(Message::Text(text.into())))
        .await
        .map_err(|_| Unavailable)?
        .map_err(|_| Unavailable)
}

#[derive(Default)]
struct State {
    history: bool,
    sequence: u64,
    pending: HashMap<String, Pending>,
    // Keep only authorization scope until the peer replies, even if a caller
    // drops its future. Never evict an unanswered denial to admit another call.
    scopes: HashMap<String, Option<String>>,
    views: Vec<(String, ViewRef)>,
    watches: HashMap<String, Watch>,
    parents: Option<HashMap<String, Option<String>>>,
    retired: HashSet<String>,
}

impl State {
    fn next_id(&mut self) -> String {
        self.sequence += 1;
        self.sequence.to_string()
    }

    fn retire(&mut self, sid: &str, code: ErrorCode) -> Option<Watch> {
        let watch = self.watches.remove(sid)?;
        self.retired.insert(sid.to_string());
        watch.end(code);
        Some(watch)
    }

    fn withdraw(&mut self, child: Option<&str>, code: ErrorCode) {
        let affected = |target: Option<&str>| {
            if child.is_none() || child == target {
                return true;
            }
            let Some(parents) = &self.parents else {
                return false;
            };
            // A roster spans every child. Only a verified path to the
            // root proves that a detail watch is independent.
            let mut cursor = target;
            while let Some(id) = cursor {
                if Some(id) == child {
                    return true;
                }
                let Some(parent) = parents.get(id) else {
                    return true;
                };
                cursor = parent.as_deref();
            }
            target.is_none()
        };
        if matches!(code, Denied | ErrorCode::Revoked) {
            self.views.retain(|(owner, reference)| {
                let Some(view) = reference.upgrade() else {
                    return false;
                };
                if affected(Some(owner)) {
                    view.invalidate(code.clone());
                    return false;
                }
                true
            });
        }
        for (_, pending) in self.pending.extract_if(|_, p| affected(p.child())) {
            pending.fail(code.clone());
        }
        for (sid, watch) in self.watches.extract_if(|_, w| affected(w.child.as_deref())) {
            self.retired.insert(sid);
            watch.end(code.clone());
        }
    }

    async fn start(&mut self, socket: &mut Socket, mut pending: Pending) -> Result<()> {
        if pending.result.is_closed() {
            return Ok(());
        }
        if self.pending.len() >= MAX_PENDING || pending.deadline <= Instant::now() {
            pending.fail(Unavailable);
            return Ok(());
        }
        if let Request::SubagentUnsubscribe {
            subscription_id, ..
        } = &pending.request
        {
            let Some(watch) = self.retire(subscription_id, Unavailable) else {
                pending.fail(Invalid);
                return Ok(());
            };
            pending.transcript = watch.transcript;
        }
        let rid = self.next_id();
        if matches!(pending.request, Request::SubagentRoster { .. }) {
            self.parents.get_or_insert_with(HashMap::new);
        }
        if !matches!(pending.request, Request::SubagentUnsubscribe { .. }) {
            if self.scopes.len() >= 64 {
                pending.fail(Unavailable);
                return Ok(());
            }
            if let (Some(view), Some(child)) = (&pending.transcript, pending.child()) {
                self.views
                    .retain(|(_, r)| r.upgrade().is_some() && !r.matches(view));
                if self.views.len() >= 1024 {
                    pending.fail(Unavailable);
                    return Ok(());
                }
                self.views.push((child.to_owned(), view.downgrade()));
            }
            self.scopes
                .insert(rid.clone(), pending.child().map(str::to_owned));
        }
        match &mut pending.request {
            Request::SubagentList { request_id, .. }
            | Request::SubagentRead { request_id, .. }
            | Request::SubagentTail { request_id, .. }
            | Request::SubagentSubscribe { request_id, .. }
            | Request::SubagentRoster { request_id, .. }
            | Request::SubagentUnsubscribe { request_id, .. } => *request_id = rid.clone(),
        }
        send(socket, &pending.request).await?;
        self.pending.insert(rid, pending);
        Ok(())
    }

    async fn drive(
        &mut self,
        socket: &mut Socket,
        mut commands: mpsc::Receiver<Pending>,
        abandoned: Arc<Notify>,
    ) -> Result<()> {
        loop {
            let deadline = self.pending.values().map(|p| p.deadline).min();
            tokio::select! {
                _ = abandoned.notified() => {
                    while let Some(sid) = self.watches.iter().find_map(|(id, w)| {
                        w.transcript.as_ref().is_some_and(SubagentTranscript::abandoned).then(|| id.clone())
                    }) {
                        self.retire(&sid, Resync);
                        send(socket, &Request::SubagentUnsubscribe {
                            request_id: self.next_id(), subscription_id: sid,
                        }).await?;
                    }
                }
                command = commands.recv() => {
                    let Some(pending) = command else { return Ok(()); };
                    self.start(socket, pending).await?;
                }
                raw = receive(socket) => {
                    if let Some(subscription_id) = self.dispatch(raw?)? {
                        self.retired.insert(subscription_id.clone());
                        send(socket, &Request::SubagentUnsubscribe {
                            request_id: self.next_id(), subscription_id
                        }).await?;
                    }
                }
                _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                    for (_, pending) in self.pending.extract_if(|_,p| p.deadline <= Instant::now()) {
                        pending.fail(Unavailable);
                    }
                }
            }
        }
    }

    fn dispatch(&mut self, raw: Value) -> Result<Option<String>> {
        let rid = raw["requestId"].as_str().map(str::to_owned);
        let null_list_field = raw["type"] == "subagentListResult"
            && ["coverage", "arrivalChildId"]
                .iter()
                .any(|key| raw.get(*key).is_some_and(Value::is_null));
        // A malformed change can still identify its watch, never via the payload.
        let event_sid = if raw["type"] == "subagentEvent" && raw.get("requestId").is_none() {
            raw["subscriptionId"].as_str().map(str::to_owned)
        } else {
            None
        };
        let frame = if history_shape(&raw, self.history) {
            serde_json::from_value::<Frame>(raw).map_err(|_| Invalid)
        } else {
            Err(Invalid)
        };
        if let Some(id) = rid {
            if let (
                Some(scope),
                Ok(Frame::SubagentError(ObservationError::Request {
                    code: code @ (Denied | ErrorCode::Revoked),
                    ..
                })),
            ) = (self.scopes.remove(&id), &frame)
            {
                self.withdraw(scope.as_deref(), code.clone());
                return Ok(None);
            }
            let Some(pending) = self.pending.remove(&id).filter(|p| !p.result.is_closed()) else {
                if !id.parse::<u64>().is_ok_and(|n| n > 0 && n <= self.sequence) {
                    return Err(Invalid);
                }
                if let Ok(Frame::SubagentSubscribed {
                    subscription_id, ..
                }) = frame
                {
                    if !self.watches.contains_key(&subscription_id)
                        && !self.retired.contains(&subscription_id)
                    {
                        return Ok(Some(subscription_id));
                    }
                }
                return Ok(None);
            };
            let ack = match &frame {
                Ok(Frame::SubagentSubscribed {
                    subscription_id, ..
                }) if !self.watches.contains_key(subscription_id)
                    && !self.retired.contains(subscription_id) =>
                {
                    Some(subscription_id.clone())
                }
                _ => None,
            };
            let result = if null_list_field {
                Err(Invalid)
            } else {
                frame.and_then(|frame| self.reply(&pending, frame))
            };
            match result {
                Ok(reply) => {
                    if pending.result.send(Ok(reply)).is_err() {
                        if let Some(sid) = &ack {
                            self.retire(sid, Unavailable);
                        }
                        return Ok(ack);
                    }
                }
                Err(code) => {
                    pending.fail(code);
                    return Ok(ack);
                }
            }
            return Ok(None);
        }
        if let (Err(_), Some(sid)) = (&frame, event_sid) {
            id(&sid)?;
            if self.retired.contains(&sid) {
                return Ok(None);
            }
            self.retire(&sid, Resync).ok_or(Invalid)?;
            return Ok(Some(sid));
        }
        let (sid, change) = match frame? {
            Frame::SubagentEvent(event) => (event.subscription_id.clone(), Ok(event)),
            Frame::SubagentError(ObservationError::Subscription {
                subscription_id,
                code,
            }) => (subscription_id, Err(code)),
            _ => return Err(Invalid),
        };
        if self.retired.contains(&sid) {
            // Local retirement fences queued events before Unsubscribe is
            // sent. A concurrent withdrawal still owns its pending result,
            // even if the request itself subsequently gets not_found.
            if let Err(code @ (Denied | ErrorCode::Revoked)) = change {
                for (_, pending) in self.pending.extract_if(|_, p| {
                    matches!(&p.request, Request::SubagentUnsubscribe { subscription_id, .. } if subscription_id == &sid)
                }) {
                    pending.fail(code.clone());
                }
            }
            return Ok(None);
        }
        let watch = self.watches.get_mut(&sid).ok_or(Resync)?;
        match change {
            Err(code @ (Denied | ErrorCode::Revoked)) => {
                let child = watch.child.clone();
                self.withdraw(child.as_deref(), code);
            }
            Err(code) => {
                self.retire(&sid, code);
            }
            Ok(event) => {
                let parents = match &event.change {
                    Change::Roster { roster, .. } if event.position != watch.position => Some(
                        roster
                            .iter()
                            .map(|row| (row.child_id.clone(), row.parent_child_id.clone()))
                            .collect(),
                    ),
                    _ => None,
                };
                if watch.deliver(event).is_err() {
                    self.retire(&sid, Resync);
                    return Ok(Some(sid));
                }
                if let Some(parents) = parents {
                    self.parents = Some(parents);
                }
            }
        }
        Ok(None)
    }

    fn reply(&mut self, pending: &Pending, frame: Frame) -> Result<Reply> {
        match (&pending.request, frame) {
            (_, Frame::SubagentError(ObservationError::Request { code, .. })) => Err(code),
            (
                Request::SubagentList { .. },
                Frame::SubagentListResult {
                    items,
                    coverage,
                    arrival_child_id,
                    next_cursor,
                    has_more,
                    ..
                },
            ) => {
                page_result(&next_cursor, has_more)?;
                for child in &items {
                    id(&child.child_id)?;
                    if let Some(parent) = &child.parent_child_id {
                        id(parent)?;
                    }
                }
                if let Some(child) = &arrival_child_id {
                    id(child)?;
                    if !matches!(coverage, None | Some(Coverage::Complete))
                        || !items.iter().any(|item| item.child_id == *child)
                    {
                        return Err(Invalid);
                    }
                }
                Ok(Reply::List(SubagentList {
                    items,
                    coverage,
                    arrival_child_id,
                    next_cursor,
                    has_more,
                }))
            }
            (Request::SubagentRead { child_id, .. }, Frame::SubagentReadResult(read))
                if *child_id == read.child_id =>
            {
                page_result(&read.next_cursor, read.has_more)?;
                id(&read.as_of.0)?;
                validate_run(&read.current)?;
                for run in &read.previous_runs {
                    validate_run(run)?;
                }
                Ok(Reply::Read(Box::new(read)))
            }
            (
                Request::SubagentTail {
                    child_id, run_id, ..
                },
                Frame::SubagentTailResult {
                    as_of,
                    items,
                    coverage,
                    next_cursor,
                    has_more,
                    ..
                },
            ) => {
                page_result(&next_cursor, has_more)?;
                id(&as_of.0)?;
                if items.windows(2).any(|p| p[0].seq <= p[1].seq) {
                    return Err(Invalid);
                }
                for row in &items {
                    validate_row(row, child_id, run_id.as_deref())?;
                }
                Ok(Reply::Tail(SubagentTail {
                    as_of,
                    items,
                    coverage,
                    next_cursor,
                    has_more,
                }))
            }
            (
                Request::SubagentSubscribe { .. } | Request::SubagentRoster { .. },
                Frame::SubagentSubscribed {
                    subscription_id,
                    position,
                    ..
                },
            ) => {
                id(&subscription_id)?;
                id(&position.0)?;
                if self.watches.contains_key(&subscription_id)
                    || self.retired.contains(&subscription_id)
                {
                    return Err(Invalid);
                }
                if matches!(&pending.request, Request::SubagentSubscribe { after: Some(after), .. } if after != &position)
                {
                    return Err(Resync);
                }
                let (events, receiver) =
                    mpsc::channel(if pending.child().is_none() { 8 } else { 1024 });
                let error = Arc::new(Mutex::new(None));
                self.watches.insert(
                    subscription_id.clone(),
                    Watch {
                        child: pending.child().map(str::to_owned),
                        position: position.clone(),
                        events,
                        error: error.clone(),
                        transcript: pending.transcript.clone(),
                    },
                );
                Ok(Reply::Watch(SubagentWatch {
                    subscription_id,
                    position,
                    events: receiver,
                    error,
                }))
            }
            (
                Request::SubagentUnsubscribe {
                    subscription_id, ..
                },
                Frame::SubagentUnsubscribed {
                    subscription_id: sid,
                    ..
                },
            ) if sid == *subscription_id => Ok(Reply::Released),
            _ => Err(Invalid),
        }
    }
}
