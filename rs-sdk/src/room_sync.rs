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
        handler: F,
    ) -> Result<(), HyperCliError>
    where
        F: FnMut(SessionObserverEvent),
    {
        self.client
            .sessions()
            .observe(session_id, options, true, handler)
            .await
    }
}

// Reserve half the window for live delivery during a checkpoint read.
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
        || id.is_empty()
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
    stamp: Option<String>,
    speech: Option<Speech>,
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
    events: BTreeSet<u64>,
    // Only successful history reads establish a checkpoint. Live rows
    // beyond it can have holes, even with consecutive delivery ordinals.
    checkpoint: u64,
    event_checkpoint: u64,
    retired_message: u64,
    retired_event: u64,
    unconfirmed: usize,
    incomplete: bool,
    pub dirty: bool,
}
impl Coverage {
    pub fn advance(&mut self, ordinal: Option<u64>) -> bool {
        let Some(n) = ordinal.filter(|n| (1..(1 << 53)).contains(n)) else {
            self.dirty = true;
            return false;
        };
        if n <= self.ordinal {
            return false;
        }
        if self.ordinal.checked_add(1) != Some(n) {
            self.dirty = true;
        }
        self.ordinal = n;
        true
    }
    pub fn link(&mut self, value: Option<&Value>, before: u64) -> bool {
        if matches!(value, Some(Value::Null)) {
            return true;
        }
        let Some(seq) = value
            .and_then(Value::as_u64)
            .filter(|n| (1..before).contains(n))
        else {
            self.dirty = true;
            return false;
        };
        self.require(seq, None)
    }
    fn require(&mut self, seq: u64, expected: Option<Speech>) -> bool {
        let cached = self.messages.get(&seq);
        if cached.is_some_and(|seen| expected.is_none() || seen.speech == expected) {
            return true;
        }
        self.dirty = true;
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
        handler: &mut impl FnMut(SessionObserverEvent),
    ) -> Result<(), HyperCliError> {
        let Recovered {
            required,
            rows,
            mut events,
        } = recovered;
        // A link arriving after this pass began belongs to the next pass.
        if self.incomplete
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
        }
        events.sort_unstable_by_key(|row| row.seq);
        if let Some(last) = events.last() {
            self.event_checkpoint = self.event_checkpoint.max(last.seq);
        }
        self.unconfirmed = self
            .messages
            .keys()
            .rev()
            .take_while(|&&n| n > self.checkpoint)
            .count()
            + self
                .events
                .iter()
                .rev()
                .take_while(|&&n| n > self.event_checkpoint)
                .count();
        for row in rows.into_values() {
            self.message(row, handler);
        }
        self.evidence(events, handler);
        Ok(())
    }
    fn note_live(&mut self) {
        self.unconfirmed += 1;
        if self.unconfirmed >= WINDOW / 2 {
            self.dirty = true;
        }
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
        if let Some(Some(expected)) = self.missing.get(&row.seq) {
            if speech.as_ref() != Some(expected) {
                return;
            }
        }
        self.missing.remove(&row.seq);
        if row.seq <= self.retired_message {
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
        let stamp = version(&row);
        if self
            .messages
            .get(&row.seq)
            .is_some_and(|seen| seen.message_id != row.message_id || seen.stamp.as_deref() >= stamp)
        {
            return;
        }
        let seen = Seen {
            message_id: row.message_id.clone(),
            stamp: stamp.map(str::to_owned),
            speech,
        };
        if self.messages.insert(row.seq, seen).is_none() && row.seq > self.checkpoint {
            self.note_live();
        }
        if self.messages.len() > WINDOW {
            let (seq, _) = self.messages.pop_first().unwrap();
            if seq > self.checkpoint {
                self.incomplete = true;
                self.dirty = true;
                return;
            }
            self.retired_message = seq;
        }
        handler(SessionObserverEvent::Message(Box::new(row)))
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
            if row.seq > self.event_checkpoint {
                self.note_live();
            }
            if self.events.len() > WINDOW {
                let seq = self.events.pop_first().unwrap();
                if seq > self.event_checkpoint {
                    self.incomplete = true;
                    self.dirty = true;
                    return;
                }
                self.retired_event = seq;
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
            || chrono::DateTime::parse_from_rfc3339(&first.created_at).is_err()
            || completed.is_none()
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
        if let Some(seq) = event["messageSeq"].as_u64() {
            let expected = Speech {
                agent: agent.clone(),
                attempt: attempt.clone(),
                epoch: epoch.clone(),
            };
            if !self.require(seq, Some(expected)) {
                return false;
            }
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
    events: Vec<RoomEvent>,
}

/// A temporary page merge. The observer keeps consuming live frames while
/// this runs, so a revocation can discard the entire in-flight result.
pub(crate) async fn recover(
    rooms: RoomsClient<'_>,
    id: &str,
    Recovery {
        checkpoint,
        required,
    }: Recovery,
) -> Result<Recovered, HyperCliError> {
    // Distinct opaque cursors alone do not prove progress.
    const MAX_PAGES: usize = 256;
    const PAGE_SIZE: u32 = 200;
    let mut rows = BTreeMap::new();
    let mut cursors = HashSet::new();
    let mut options = SessionMessagesOptions {
        limit: Some(PAGE_SIZE),
        cursor: None,
    };
    loop {
        let page = rooms.get_messages(id, &options).await?.page;
        let previous_len = rows.len();
        if page.items.len() > PAGE_SIZE as usize {
            return Err(incomplete());
        }
        for row in page.items {
            if row.seq == 0
                || !row.acp.is_object()
                || !matches!(row.role.as_str(), "user" | "assistant" | "tool")
            {
                return Err(incomplete());
            }
            if rows
                .get(&row.seq)
                .is_none_or(|old| version(&row) > version(old))
            {
                rows.insert(row.seq, row);
            }
        }
        if !page.has_more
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
            coverage.message(row.clone(), &mut |_| count += 1);
            coverage.evidence(vec![event.clone()], &mut |_| count += 1);
            if coverage.dirty {
                let pass = coverage.begin_recovery().unwrap();
                coverage
                    .apply(
                        Recovered {
                            required: pass.required,
                            rows: BTreeMap::from([(seq, row.clone())]),
                            events: vec![event.clone()],
                        },
                        &mut |_| panic!("replayed live row"),
                    )
                    .unwrap();
            }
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
