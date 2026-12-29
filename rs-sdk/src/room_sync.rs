//! Registration-local coverage, never a global history or replay cursor.
use crate::{
    HyperCliError, RoomEvent, RoomEventType, RoomPermissionChannel, RoomsClient, SessionGoal,
    SessionMessage, SessionMessagesOptions, SessionObserverEvent, SessionObserverOptions,
};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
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
    /// Each recovery must finish within the client request timeout and 256
    /// pages of 200 messages. Incomplete recovery returns an error.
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

#[derive(Default)]
pub(crate) struct Coverage {
    ordinal: u64,
    // Keep only the projection version, never a second copy of reaction state.
    messages: HashMap<u64, Option<String>>,
    missing: HashSet<u64>,
    events: HashSet<u64>,
    pub dirty: bool,
}
impl Coverage {
    pub fn advance(&mut self, ordinal: Option<u64>) -> bool {
        let Some(n) = ordinal.filter(|n| *n > 0) else {
            self.dirty = true;
            return false;
        };
        if self.ordinal.checked_add(1) != Some(n) {
            self.dirty = true;
        }
        if n <= self.ordinal {
            return false;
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
        if !self.messages.contains_key(&seq) {
            self.missing.insert(seq);
            self.dirty = true;
        }
        true
    }
    pub fn begin_recovery(&mut self) -> HashSet<u64> {
        self.dirty = false;
        std::mem::take(&mut self.missing)
    }
    pub fn verify(
        &self,
        required: &HashSet<u64>,
        rows: &BTreeMap<u64, SessionMessage>,
    ) -> Result<(), HyperCliError> {
        // A link arriving after this pass began belongs to the next pass.
        if required
            .iter()
            .any(|seq| !self.messages.contains_key(seq) && !rows.contains_key(seq))
        {
            return Err(incomplete());
        }
        Ok(())
    }
    pub fn message(&mut self, row: SessionMessage, handler: &mut impl FnMut(SessionObserverEvent)) {
        let stamp = version(&row);
        if self
            .messages
            .get(&row.seq)
            .is_some_and(|seen| seen.as_deref() >= stamp)
        {
            return;
        }
        self.missing.remove(&row.seq);
        self.messages.insert(row.seq, stamp.map(str::to_owned));
        handler(SessionObserverEvent::Message(Box::new(row)))
    }
    pub fn evidence(
        &mut self,
        rows: Vec<RoomEvent>,
        handler: &mut impl FnMut(SessionObserverEvent),
    ) {
        let fresh: Vec<_> = rows
            .into_iter()
            .filter(|row| self.events.insert(row.seq))
            .collect();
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
        if first.event_type != RoomEventType::RoomTurnAdmitted
            || last.event_type != RoomEventType::RoomTurnCompleted
            || first.seq == 0
            || first.seq >= last.seq
            || last.seq != event["seq"]
            || chrono::DateTime::parse_from_rfc3339(&first.created_at).is_err()
            || chrono::DateTime::parse_from_rfc3339(&last.created_at).is_err()
            || [&first.attempt_id, &first.epoch_id, &first.agent_id]
                .iter()
                .any(|id| id.as_deref().is_none_or(|s| s.trim().is_empty()))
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
        self.link(event.get("messageSeq"), last.seq);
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
/// A temporary page merge. The observer keeps consuming live frames while
/// this runs, so a revocation can discard the entire in-flight result.
pub(crate) async fn recover(
    rooms: RoomsClient<'_>,
    id: &str,
) -> Result<(BTreeMap<u64, SessionMessage>, Vec<RoomEvent>), HyperCliError> {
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
        if !page.has_more {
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
    Ok((rows, events))
}
