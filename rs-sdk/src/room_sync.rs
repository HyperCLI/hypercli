//! Registration-local coverage, never a global history or replay cursor.
use crate::{
    HyperCliError, RoomEvent, RoomEventType, RoomPermissionChannel, RoomsClient, SessionGoal,
    SessionMessage, SessionMessagesOptions, SessionObserverEvent, SessionObserverOptions,
};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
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
    messages: HashSet<u64>,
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
    pub fn link(&mut self, value: Option<&Value>) {
        if !matches!(value, Some(Value::Null))
            && !value
                .and_then(Value::as_u64)
                .is_some_and(|seq| self.messages.contains(&seq))
        {
            self.dirty = true
        }
    }
    pub fn message(&mut self, row: SessionMessage, handler: &mut impl FnMut(SessionObserverEvent)) {
        if self.messages.insert(row.seq) {
            handler(SessionObserverEvent::Message(Box::new(row)))
        }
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
            || first.created_at.trim().is_empty()
            || last.created_at.trim().is_empty()
            || !event
                .get("messageSeq")
                .is_some_and(|s| s.is_null() || s.as_u64().is_some_and(|n| n > 0))
        {
            self.dirty = true;
            return false;
        }
        self.link(event.get("messageSeq"));
        self.evidence(vec![first, last], handler);
        true
    }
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
    let mut rows = BTreeMap::new();
    let mut cursors = HashSet::new();
    let mut options = SessionMessagesOptions {
        limit: Some(200),
        cursor: None,
    };
    loop {
        let page = rooms.get_messages(id, &options).await?.page;
        for row in page.items {
            if row.seq == 0
                || !row.acp.is_object()
                || !matches!(row.role.as_str(), "user" | "assistant" | "tool")
            {
                return Err(incomplete());
            }
            rows.entry(row.seq).or_insert(row);
        }
        if !page.has_more {
            break;
        }
        let cursor = page
            .next_cursor
            .filter(|s| !s.is_empty() && cursors.insert(s.clone()))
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
