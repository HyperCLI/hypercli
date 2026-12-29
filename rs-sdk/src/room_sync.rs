//! Registration-local coverage, never a global history or replay cursor.
use crate::{
    HyperCliError, RoomEvent, RoomEventType, RoomPermissionChannel, RoomsClient, SessionGoal,
    SessionMessage, SessionMessagesOptions, SessionObserverEvent, SessionObserverOptions,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use tokio::sync::{mpsc, watch};

/// Opt-ins for a Room subscription. Send a refresh on focus or manual reload.
#[derive(Default)]
pub struct RoomObserverOptions {
    pub presence: SessionObserverOptions,
    pub permissions: Option<RoomPermissionChannel>,
    pub recent: Option<mpsc::Sender<Value>>,
    pub goals: Option<watch::Sender<Option<SessionGoal>>>,
    pub refresh: Option<mpsc::Receiver<()>>,
}
impl RoomsClient<'_> {
    /// One caller-owned registration. Merge updates by child and sequence. Clear
    /// all protected data on `RoomRevoked`, including buffered recent activity.
    /// Recovery reads back to a confirmed overlap and any required links,
    /// within the client request timeout and 256 pages of 200 messages.
    /// The newest 2,048 messages retain projection versions. Incomplete
    /// recovery returns an error rather than retiring unconfirmed rows.
    pub async fn subscribe_session<F>(
        &self,
        session_id: &str,
        options: RoomObserverOptions,
        mut handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(SessionObserverEvent),
    {
        self.client
            .sessions()
            .observe(session_id, options, Observation::Room, |event, _| {
                handler(event)
            })
            .await
    }

    /// Observe the latest `limit` messages (1–200) and subsequent changes.
    /// Each `Message` includes its original JSON row as the second argument,
    /// preserving unknown fields and explicit nulls. The typed event carries
    /// merged delivery and reaction updates. Other events have no raw row.
    /// Gap recovery can read beyond this initial window to prove coverage.
    pub async fn subscribe_session_window<F>(
        &self,
        session_id: &str,
        limit: u32,
        options: RoomObserverOptions,
        handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(SessionObserverEvent, Option<Value>),
    {
        if !(1..=200).contains(&limit) {
            return Err(HyperCliError::InvalidResponse(
                "Room window must contain 1 to 200 messages".into(),
            ));
        }
        self.client
            .sessions()
            .observe(session_id, options, Observation::Window(limit), handler)
            .await
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Observation {
    Legacy,
    Room,
    Window(u32),
}

// Bound registration-local identities, unresolved links and racing activity.
const WINDOW: usize = 2048;

// Only a committed agent Room message can satisfy a speaking completion.
// Keep its correlation fields, never its body or reaction projection.
#[derive(Clone, PartialEq)]
struct Speech {
    agent: String,
    attempt: String,
    epoch: String,
}

fn speech(row: &SessionMessage) -> Option<Speech> {
    let frame = &row.acp;
    let author = row.participant_id.as_deref()?;
    let id = row.message_id.as_deref()?;
    if row.role != "assistant"
        || row.participant_kind.as_deref() != Some("agent")
        || frame["type"] != "room_message"
        || frame["role"] != "assistant"
        || frame["senderKind"] != "agent"
        || frame["authorId"] != author
        || crate::rooms::canonical_uuid(id).is_none()
        || frame["messageId"] != id
        || frame["body"].as_str()?.is_empty()
    {
        return None;
    }
    Some(Speech {
        agent: author.to_owned(),
        attempt: frame["attemptId"].as_str()?.to_owned(),
        epoch: frame["epochId"].as_str()?.to_owned(),
    })
}

struct Seen {
    message_id: Option<String>,
    created_at: Option<String>,
    stamp: Option<String>,
    speech: Option<Speech>,
    delivery: Delivery,
}

#[derive(Clone, PartialEq)]
struct Delivery {
    delivered: Option<String>,
    completed: Option<String>,
    stop: Option<String>,
}

impl Delivery {
    fn from_row(row: &SessionMessage) -> Self {
        Self {
            delivered: row.delivered_at.clone(),
            completed: row.completed_at.clone(),
            stop: row.stop_reason.clone(),
        }
    }

    fn retain(&self, row: &mut SessionMessage) {
        row.delivered_at = row.delivered_at.take().or_else(|| self.delivered.clone());
        row.completed_at = row.completed_at.take().or_else(|| self.completed.clone());
        row.stop_reason = row.stop_reason.take().or_else(|| self.stop.clone());
    }
}

struct LinkedTurn {
    event: Value,
    evidence: [RoomEvent; 2],
}

fn within_turn(stamp: Option<&str>, start: &RoomEvent, end: &RoomEvent) -> bool {
    let parse = chrono::DateTime::parse_from_rfc3339;
    matches!((parse(&start.created_at), stamp.and_then(|s| parse(s).ok()), parse(&end.created_at)),
        (Ok(a), Some(t), Ok(b)) if a <= t && t <= b)
}

// None requires a visible predecessor; Some requires this exact turn.
type Links = HashMap<u64, Option<Speech>>;

#[derive(Default)]
pub(crate) struct Coverage {
    ordinal: u64,
    messages: BTreeMap<u64, Seen>,
    // A reaction may arrive before the initial history command returns.
    pending: BTreeMap<(u64, String), crate::RoomChildReaction>,
    missing: Links,
    waiting: BTreeMap<u64, LinkedTurn>,
    gap: bool,
    silent: BTreeMap<u64, (Speech, LinkedTurn)>,
    recent: Option<mpsc::Sender<Value>>,
    events: BTreeSet<u64>,
    // History and a chain of visible predecessors can prove overlap.
    // Consecutive delivery ordinals alone cannot.
    checkpoint: u64,
    linked_through: u64,
    // Live successors that arrived before their history anchor.
    detached: BTreeMap<u64, u64>,
    retired_message: u64,
    retired_event: u64,
    incomplete: bool,
    pub dirty: bool,
}
impl Coverage {
    pub fn new(recent: Option<mpsc::Sender<Value>>) -> Self {
        Self {
            recent,
            dirty: true,
            ..Default::default()
        }
    }
    pub fn advance(&mut self, ordinal: Option<u64>) -> bool {
        let Some(n) = ordinal.filter(|n| (1..(1 << 53)).contains(n)) else {
            self.dirty = true;
            return false;
        };
        if n <= self.ordinal {
            return false;
        }
        if self.ordinal.checked_add(1) != Some(n) {
            self.gap = true;
            self.dirty = true;
        }
        self.ordinal = n;
        true
    }
    pub fn link(&mut self, value: Option<&Value>, before: u64) -> bool {
        if matches!(value, Some(Value::Null)) {
            if self.linked_through == 0 {
                self.linked_through = before;
            }
            return true;
        }
        let Some(seq) = value
            .and_then(Value::as_u64)
            .filter(|n| (1..before).contains(n))
        else {
            self.dirty = true;
            return false;
        };
        if seq == self.linked_through && self.messages.contains_key(&seq) {
            self.linked_through = before;
        } else if before > self.linked_through {
            if self.detached.len() == WINDOW && !self.detached.contains_key(&before) {
                self.incomplete = true;
                return false;
            }
            self.detached.insert(before, seq);
        }
        self.require(seq, None)
    }
    fn require(&mut self, seq: u64, expected: Option<Speech>) -> bool {
        let cached = self.messages.get(&seq);
        if cached.is_some_and(|seen| expected.is_none() || seen.speech == expected) {
            return true;
        }
        if self.missing.len() >= WINDOW && !self.missing.contains_key(&seq) {
            self.incomplete = true;
            return false;
        }
        let pending = self.missing.entry(seq).or_default();
        if expected.is_some() {
            if pending.is_some() && *pending != expected {
                self.incomplete = true;
                return false;
            }
            *pending = expected;
        }
        cached.is_none()
    }
    pub fn needs_recovery(&self) -> bool {
        self.dirty || self.incomplete || !self.missing.is_empty()
    }
    pub fn begin_recovery(&mut self) -> Result<Recovery, HyperCliError> {
        if self.incomplete {
            return Err(incomplete());
        }
        self.dirty = false;
        Ok(Recovery {
            checkpoint: self.checkpoint,
            required: self.missing.clone(),
        })
    }
    pub fn apply(
        &mut self,
        recovered: Recovered,
        handler: &mut impl FnMut(SessionObserverEvent, Option<Value>),
    ) -> Result<(), HyperCliError> {
        let Recovered {
            required,
            rows,
            mut raw,
            mut events,
        } = recovered;
        // A link arriving after this pass began belongs to the next pass.
        if self.incomplete
            || self.silent.values().any(|(expected, _)| {
                rows.values()
                    .any(|row| speech(row).as_ref() == Some(expected))
                    || self
                        .messages
                        .values()
                        .any(|seen| seen.speech.as_ref() == Some(expected))
            })
            || required.iter().any(|(seq, expected)| {
                let live = self.messages.get(seq);
                let read = rows.get(seq);
                (live.is_none() && read.is_none())
                    || expected.as_ref().is_some_and(|turn| {
                        live.is_some_and(|seen| seen.speech.as_ref() != Some(turn))
                            || read.is_some_and(|row| speech(row).as_ref() != Some(turn))
                    })
            })
        {
            return Err(incomplete());
        }
        if let Some((&seq, _)) = rows.last_key_value() {
            self.checkpoint = self.checkpoint.max(seq);
            self.linked_through = self.linked_through.max(seq);
        }
        // Every predecessor is smaller than its successor, so one ascending
        // pass joins all chains proven by this snapshot.
        for (&next, &previous) in &self.detached {
            if previous == self.linked_through && self.messages.contains_key(&next) {
                self.linked_through = next;
            }
        }
        self.detached.retain(|seq, _| *seq > self.linked_through);
        events.sort_unstable_by_key(|row| row.seq);
        for row in rows.into_values() {
            let mut original = raw.remove(&row.seq);
            self.message(row, &mut |event| handler(event, original.take()));
        }
        // A live turn can arrive while a history pass is in flight. Its
        // evidence must not escape through that pass's getRoomEvents result.
        if !self.waiting.is_empty() || !self.silent.is_empty() {
            let held: HashSet<_> = self
                .waiting
                .values()
                .chain(self.silent.values().map(|(_, turn)| turn))
                .flat_map(|t| t.evidence.iter().map(|e| e.seq))
                .collect();
            events.retain(|e| !held.contains(&e.seq));
        }
        if self.incomplete {
            return Err(incomplete());
        }
        if !self.dirty {
            self.gap = false;
            for (_, (_, turn)) in std::mem::take(&mut self.silent) {
                self.evidence(turn.evidence.into(), &mut |event| handler(event, None));
                if let Some(channel) = &self.recent {
                    let _ = channel.try_send(turn.event);
                }
            }
        }
        self.evidence(events, &mut |event| handler(event, None));
        Ok(())
    }
    pub fn reaction(
        &mut self,
        tick: crate::RoomChildReaction,
        handler: &mut impl FnMut(SessionObserverEvent),
    ) {
        let stamp = &tick.meta.reaction_updated_at;
        if let Some(seen) = self.messages.get_mut(&tick.seq) {
            if seen.message_id.as_ref() != Some(&tick.message_id) || &seen.stamp >= stamp {
                return;
            }
            seen.stamp.clone_from(stamp);
        } else if tick.seq > self.retired_message {
            let identity = (tick.seq, tick.message_id.clone());
            if self
                .pending
                .get(&identity)
                .is_some_and(|prior| &prior.meta.reaction_updated_at >= stamp)
            {
                return;
            }
            self.pending.insert(identity, tick.clone());
            if self.pending.len() > WINDOW {
                self.pending.pop_first();
            }
        }
        handler(SessionObserverEvent::RoomReaction(Box::new(tick)));
    }

    pub fn message(
        &mut self,
        mut row: SessionMessage,
        handler: &mut impl FnMut(SessionObserverEvent),
    ) {
        let speech = speech(&row);
        if self.waiting.get(&row.seq).is_some_and(|turn| {
            !within_turn(
                row.created_at.as_deref(),
                &turn.evidence[0],
                &turn.evidence[1],
            )
        }) {
            self.incomplete = true;
            return;
        }
        if let Some(Some(expected)) = self.missing.get(&row.seq) {
            if speech.as_ref() != Some(expected) {
                return;
            }
        }
        if row.seq <= self.retired_message {
            if self.waiting.contains_key(&row.seq) {
                self.incomplete = true;
                self.dirty = true;
            }
            self.missing.remove(&row.seq);
            return;
        }
        if !self.pending.is_empty() {
            if let Some(tick) = row
                .message_id
                .as_ref()
                .and_then(|id| self.pending.remove(&(row.seq, id.clone())))
            {
                tick.apply_to(&mut row);
            }
        }
        let mut stamp = version(&row).map(str::to_owned);
        if let Some(seen) = self.messages.get(&row.seq) {
            if seen.message_id != row.message_id || seen.speech != speech {
                self.incomplete = true;
                self.dirty = true;
                return;
            }
            seen.delivery.retain(&mut row);
            if seen.stamp >= stamp && seen.delivery == Delivery::from_row(&row) {
                return;
            }
            if seen.stamp > stamp {
                // Omit an older projection on a delivery-only update.
                row.meta = None;
                stamp.clone_from(&seen.stamp);
            }
        }
        self.missing.remove(&row.seq);
        let seen = Seen {
            message_id: row.message_id.clone(),
            created_at: row.created_at.clone(),
            stamp,
            speech,
            delivery: Delivery::from_row(&row),
        };
        let seq = row.seq;
        self.messages.insert(seq, seen);
        if self.messages.len() > WINDOW {
            let (seq, _) = self.messages.pop_first().unwrap();
            // A visible predecessor chain can extend confirmed coverage.
            // Neither a delivery ordinal nor a large sequence proves this.
            self.checkpoint = self.checkpoint.max(self.linked_through);
            if seq > self.checkpoint {
                self.incomplete = true;
                self.dirty = true;
                return;
            }
            self.retired_message = seq;
        }
        handler(SessionObserverEvent::Message(Box::new(row)));
        if let Some(turn) = self.waiting.remove(&seq) {
            if turn.evidence[1].seq <= self.retired_event {
                self.incomplete = true;
                return;
            }
            self.evidence(turn.evidence.into(), handler);
            if let Some(channel) = &self.recent {
                let _ = channel.try_send(turn.event);
            }
        }
    }
    pub fn evidence(
        &mut self,
        rows: Vec<RoomEvent>,
        handler: &mut impl FnMut(SessionObserverEvent),
    ) {
        let mut fresh = Vec::new();
        for row in rows {
            if row.seq <= self.retired_event || !self.events.insert(row.seq) {
                continue;
            }
            if self.events.len() > WINDOW {
                self.retired_event = self.events.pop_first().unwrap();
            }
            fresh.push(row);
        }
        if !fresh.is_empty() {
            handler(SessionObserverEvent::RoomEvents(fresh))
        }
    }
    pub fn turn(
        &mut self,
        event: &Value,
        events: Option<&Value>,
        handler: &mut impl FnMut(SessionObserverEvent),
    ) -> bool {
        let pair = serde_json::from_value::<[RoomEvent; 2]>(events.cloned().unwrap_or_default());
        let Ok([first, last]) = pair else {
            self.dirty = true;
            return false;
        };
        let admitted = chrono::DateTime::parse_from_rfc3339(&first.created_at).ok();
        let completed = chrono::DateTime::parse_from_rfc3339(&last.created_at).ok();
        let observed = event["createdAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok());
        let (Some(agent), Some(attempt), Some(epoch)) =
            (&last.agent_id, &last.attempt_id, &last.epoch_id)
        else {
            self.dirty = true;
            return false;
        };
        if first.event_type != RoomEventType::RoomTurnAdmitted
            || last.event_type != RoomEventType::RoomTurnCompleted
            || first.seq == 0
            || first.seq >= last.seq
            || last.seq != event["seq"]
            || !admitted
                .zip(completed)
                .is_some_and(|(start, end)| start <= end)
            || completed != observed
            || [agent, attempt, epoch]
                .iter()
                .any(|id| id.trim().is_empty())
            || first.attempt_id != last.attempt_id
            || first.epoch_id != last.epoch_id
            || first.agent_id != last.agent_id
            || first.agent_id.as_deref() != event["agentId"].as_str()
            || !event.get("messageSeq").is_some_and(|s| {
                s.is_null() || s.as_u64().is_some_and(|n| first.seq < n && n < last.seq)
            })
        {
            self.dirty = true;
            return false;
        }
        let expected = Speech {
            agent: agent.clone(),
            attempt: attempt.clone(),
            epoch: epoch.clone(),
        };
        let linked = event["messageSeq"].as_u64();
        if self
            .messages
            .iter()
            .any(|(&seq, seen)| seen.speech.as_ref() == Some(&expected) && Some(seq) != linked)
            || self
                .missing
                .iter()
                .any(|(&seq, pending)| pending.as_ref() == Some(&expected) && Some(seq) != linked)
        {
            self.dirty = true;
            return false;
        }
        if let Some(seq) = linked {
            if self
                .messages
                .get(&seq)
                .is_some_and(|seen| !within_turn(seen.created_at.as_deref(), &first, &last))
            {
                self.incomplete = true;
                return false;
            }
            if !self.require(seq, Some(expected)) || !self.messages.contains_key(&seq) {
                if !self.incomplete {
                    self.waiting.entry(seq).or_insert_with(|| LinkedTurn {
                        event: event.clone(),
                        evidence: [first, last],
                    });
                }
                return false;
            }
        } else if self.gap {
            // A missed ordinal can contain speech contradicting this completion.
            if self.silent.len() >= WINDOW {
                self.incomplete = true;
            } else {
                self.silent.insert(
                    last.seq,
                    (
                        expected,
                        LinkedTurn {
                            event: event.clone(),
                            evidence: [first, last],
                        },
                    ),
                );
            }
            return false;
        }
        self.evidence(vec![first, last], handler);
        true
    }
}

// Validated UTC timestamps sort at microsecond precision. An unstamped
// projection supersedes a legacy row with no metadata, but never a timestamp.
fn version(row: &SessionMessage) -> Option<&str> {
    row.meta
        .as_ref()
        .map(|meta| meta.reaction_updated_at.as_deref().unwrap_or_default())
}

fn incomplete() -> HyperCliError {
    HyperCliError::InvalidResponse("Incomplete Room history".into())
}

pub(crate) struct Recovery {
    checkpoint: u64,
    required: Links,
}

pub(crate) struct Recovered {
    required: Links,
    rows: BTreeMap<u64, SessionMessage>,
    raw: BTreeMap<u64, Value>,
    events: Vec<RoomEvent>,
}

/// A temporary page merge. The observer keeps consuming live frames while
/// this runs, so a revocation can discard the entire in-flight result.
pub(crate) async fn recover(
    rooms: RoomsClient<'_>,
    id: &str,
    window: Option<u32>,
    initial: bool,
    Recovery {
        checkpoint,
        required,
    }: Recovery,
) -> Result<Recovered, HyperCliError> {
    // Distinct opaque cursors alone do not prove progress.
    const MAX_PAGES: usize = 256;
    const PAGE_SIZE: u32 = 200;
    let mut rows = BTreeMap::<u64, SessionMessage>::new();
    let mut raw = BTreeMap::new();
    let mut cursors = HashSet::new();
    let limit = if initial {
        window.unwrap_or(PAGE_SIZE)
    } else {
        PAGE_SIZE
    };
    let mut options = SessionMessagesOptions {
        limit: Some(limit),
        cursor: None,
    };
    loop {
        let (page, mut originals) = if window.is_some() {
            let mut document = rooms.history_document(id, &options).await?;
            let page: crate::SessionMessagePage =
                serde_json::from_value(document.clone()).map_err(|_| incomplete())?;
            let originals =
                std::mem::take(document["items"].as_array_mut().ok_or_else(incomplete)?);
            (page.page, originals.into_iter())
        } else {
            (
                rooms.get_messages(id, &options).await?.page,
                Vec::new().into_iter(),
            )
        };
        let previous_len = rows.len();
        if page.items.len() > limit as usize {
            return Err(incomplete());
        }
        for row in page.items {
            let original = originals.next();
            if row.seq == 0
                || !row.acp.is_object()
                || !matches!(row.role.as_str(), "user" | "assistant" | "tool")
            {
                return Err(incomplete());
            }
            if let Some(old) = rows.get_mut(&row.seq) {
                if old.message_id != row.message_id || speech(old) != speech(&row) {
                    return Err(incomplete());
                }
                if version(&row) <= version(old) {
                    Delivery::from_row(&row).retain(old);
                    continue;
                }
                let mut row = row;
                Delivery::from_row(old).retain(&mut row);
                *old = row;
                if let Some(original) = original {
                    raw.insert(old.seq, original);
                }
            } else {
                if let Some(original) = original {
                    raw.insert(row.seq, original);
                }
                rows.insert(row.seq, row);
            }
        }
        if (initial && window.is_some())
            || !page.has_more
            || (rows.contains_key(&checkpoint) && required.keys().all(|n| rows.contains_key(n)))
        {
            break;
        }
        if rows.len() == previous_len || cursors.len() + 1 >= MAX_PAGES {
            return Err(incomplete());
        }
        let cursor = page
            .next_cursor
            .filter(|s| !s.trim().is_empty() && cursors.insert(s.clone()))
            .ok_or_else(incomplete)?;
        options.cursor = Some(cursor);
    }
    let events = rooms.get_room_events(id).await.map_err(|e| match e {
        crate::SessionOperationError::Http { status, detail } => {
            HyperCliError::RoomStatus { status, detail }
        }
        crate::SessionOperationError::Client(e) => e,
    })?;
    Ok(Recovered {
        required,
        rows,
        raw,
        events,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn duplicate_and_stale_ordinals_do_not_request_recovery() {
        let mut coverage = Coverage::default();
        assert!(coverage.advance(Some(1)));
        assert!(coverage.advance(Some(2)));
        assert!(!coverage.advance(Some(2)));
        assert!(!coverage.advance(Some(1)));
        assert!(!coverage.dirty);
        assert!(coverage.advance(Some(4)));
        assert!(coverage.dirty);
    }

    #[test]
    fn long_registration_bounds_coverage_without_replaying_old_rows() {
        let mut coverage = Coverage::default();
        let mut row: SessionMessage = serde_json::from_value(json!({
            "session_id":"s","seq":1,"role":"user","acp":{}
        }))
        .unwrap();
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/session-operations.json"))
                .unwrap();
        let mut event: RoomEvent = serde_json::from_value(fixture["events"][2].clone()).unwrap();
        let mut count = 0;
        for seq in 1..=10000 {
            row.seq = seq;
            event.seq = seq;
            let previous = if seq == 1 {
                Value::Null
            } else {
                json!(seq - 1)
            };
            assert!(coverage.link(Some(&previous), seq));
            coverage.message(row.clone(), &mut |_| count += 1);
            coverage.evidence(vec![event.clone()], &mut |_| count += 1);
            assert!(!coverage.needs_recovery(), "routine read at {seq}");
        }
        assert_eq!(count, 20000);
        assert!(coverage.messages.len() <= 2048);
        assert!(coverage.events.len() <= 2048);
        row.seq = 1;
        event.seq = 1;
        coverage.message(row, &mut |_| panic!("replayed retired message"));
        coverage.evidence(vec![event], &mut |_| panic!("replayed retired evidence"));
    }

    #[test]
    fn live_chain_can_join_an_in_flight_history_read_without_periodic_recovery() {
        let mut coverage = Coverage::new(None);
        let pass = coverage.begin_recovery().unwrap();
        let row = |seq| {
            serde_json::from_value::<SessionMessage>(json!({
                "session_id":"s","seq":seq,"role":"user","acp":{}
            }))
            .unwrap()
        };
        for seq in 2..=4 {
            assert!(coverage.link(Some(&json!(seq - 1)), seq));
            coverage.message(row(seq), &mut |_| {});
        }
        coverage
            .apply(
                Recovered {
                    required: pass.required,
                    rows: BTreeMap::from([(1, row(1))]),
                    raw: BTreeMap::new(),
                    events: vec![],
                },
                &mut |_, _| {},
            )
            .unwrap();
        for seq in 5..=5000 {
            assert!(coverage.link(Some(&json!(seq - 1)), seq));
            coverage.message(row(seq), &mut |_| {});
            assert!(!coverage.needs_recovery(), "unexpected recovery at {seq}");
        }
    }

    #[test]
    fn unresolved_links_are_never_evicted_to_make_room() {
        let mut coverage = Coverage::default();
        for n in 1..=WINDOW as u64 {
            assert!(coverage.require(n, None));
        }
        assert!(!coverage.require(WINDOW as u64 + 1, None));
        assert_eq!(coverage.missing.len(), WINDOW);
        assert!(coverage.begin_recovery().is_err());
    }
}
