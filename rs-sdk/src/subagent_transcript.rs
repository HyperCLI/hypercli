//! Merge pinned historical pages without advancing a live position from Tail.
use crate::{subagents::*, SubagentTail};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, Weak};
use ErrorCode::ResyncRequired as Resync;

#[derive(Clone, Debug)]
pub struct SubagentSnapshot {
    pub child_id: String,
    pub current_run_id: String,
    pub position: Position,
    pub coverage: Option<Coverage>,
    pub runs: BTreeMap<String, Run>,
    /// Oldest first, patches and chunks folded into their base item.
    pub items: Vec<Row>,
}

struct Transcript {
    snapshot: SubagentSnapshot,
    read_at: Position,
    tail_at: Option<Position>,
    rows: BTreeMap<u64, Row>,
    indices: HashMap<(String, String), usize>,
    buffer: Vec<Event>,
    error: Option<ErrorCode>,
}

/// Clones share withdrawal and applied position. Obtain a fresh Read after resync.
#[derive(Clone)]
pub struct SubagentTranscript(Arc<Mutex<Transcript>>);

/// Revocation still reaches a retained view after its watch was released.
/// The observer must not retain the transcript itself.
pub(crate) struct ViewRef(Weak<Mutex<Transcript>>);

impl ViewRef {
    pub(crate) fn upgrade(&self) -> Option<SubagentTranscript> {
        self.0.upgrade().map(SubagentTranscript)
    }

    pub(crate) fn matches(&self, view: &SubagentTranscript) -> bool {
        self.0.as_ptr() == Arc::as_ptr(&view.0)
    }
}

impl SubagentTranscript {
    pub(crate) fn downgrade(&self) -> ViewRef {
        ViewRef(Arc::downgrade(&self.0))
    }

    pub fn new(read: ReadResult) -> Self {
        let mut state = Transcript {
            snapshot: SubagentSnapshot {
                child_id: read.child_id.clone(),
                current_run_id: read.current.run_id.clone(),
                position: read.as_of.clone(),
                coverage: None,
                runs: BTreeMap::new(),
                items: vec![],
            },
            read_at: read.as_of.clone(),
            tail_at: None,
            rows: BTreeMap::new(),
            indices: HashMap::new(),
            buffer: vec![],
            error: None,
        };
        state.add_runs(read);
        Self(Arc::new(Mutex::new(state)))
    }

    fn access<T>(
        &self,
        action: impl FnOnce(&mut Transcript) -> Result<T, ErrorCode>,
    ) -> Result<T, ErrorCode> {
        let mut state = self.0.lock().map_err(|_| Resync)?;
        if let Some(error) = &state.error {
            return Err(error.clone());
        }
        let result = action(&mut state);
        if matches!(result, Err(Resync)) {
            state.invalidate(Resync);
        }
        result
    }

    pub fn snapshot(&self) -> Result<SubagentSnapshot, ErrorCode> {
        self.access(|s| Ok(s.snapshot.clone()))
    }

    pub(crate) fn position_for(&self, child: &str) -> Result<Position, ErrorCode> {
        self.access(|s| {
            if s.snapshot.child_id == child {
                Ok(s.snapshot.position.clone())
            } else {
                Err(ErrorCode::InvalidRequest)
            }
        })
    }

    pub fn merge_read(&self, page: ReadResult) -> Result<(), ErrorCode> {
        self.access(|s| {
            if page.as_of != s.read_at || page.child_id != s.snapshot.child_id {
                return Err(Resync);
            }
            s.add_runs(page);
            Ok(())
        })
    }

    /// Pass the newest unfiltered page first, then its pinned older pages.
    pub fn merge_tail(&self, page: SubagentTail) -> Result<(), ErrorCode> {
        self.access(|s| {
            if s.tail_at.as_ref().is_some_and(|p| *p != page.as_of) {
                return Err(Resync);
            }
            s.tail_at = Some(page.as_of);
            s.snapshot.coverage = Some(page.coverage);
            for row in page.items {
                s.record(row)?;
            }
            s.indices.clear();
            s.snapshot.items.clear();
            for row in s.rows.values() {
                fold(&mut s.snapshot.items, &mut s.indices, row.clone())?;
            }
            for event in std::mem::take(&mut s.buffer) {
                s.apply(event)?;
            }
            Ok(())
        })
    }

    pub fn apply(&self, event: Event) -> Result<(), ErrorCode> {
        self.access(|s| s.apply(event))
    }

    pub(crate) fn invalidate(&self, error: ErrorCode) {
        if let Ok(mut state) = self.0.lock() {
            state.invalidate(error);
        }
    }
}

impl Transcript {
    fn invalidate(&mut self, error: ErrorCode) {
        self.error = Some(error);
        self.rows.clear();
        self.indices.clear();
        self.buffer.clear();
        self.snapshot.runs.clear();
        self.snapshot.items.clear();
    }

    fn add_runs(&mut self, read: ReadResult) {
        for run in std::iter::once(read.current).chain(read.previous_runs) {
            self.run(run);
        }
    }

    fn run(&mut self, run: Run) {
        if self
            .snapshot
            .runs
            .get(&run.run_id)
            .is_none_or(|old| run.revision > old.revision)
        {
            self.snapshot.runs.insert(run.run_id.clone(), run);
        }
    }

    fn record(&mut self, row: Row) -> Result<bool, ErrorCode> {
        let Display::SessionUpdate { params } = &row.acp;
        if params.session_id != self.snapshot.child_id {
            return Err(Resync);
        }
        if let Some(old) = self.rows.get(&row.seq) {
            return if *old == row { Ok(false) } else { Err(Resync) };
        }
        self.rows.insert(row.seq, row);
        Ok(true)
    }

    fn apply(&mut self, event: Event) -> Result<(), ErrorCode> {
        let position = self
            .buffer
            .last()
            .map(|e| &e.position)
            .unwrap_or(&self.snapshot.position);
        if *position == event.position {
            return Ok(());
        }
        if *position != event.previous_position {
            return Err(Resync);
        }
        if self.tail_at.is_none() {
            if self.buffer.len() == 1024 {
                return Err(Resync);
            }
            self.buffer.push(event);
            return Ok(());
        }
        match event.change {
            Change::Roster { .. } => return Err(Resync),
            Change::Status {
                current_run_id,
                status,
            } => {
                self.run(status);
                self.snapshot.current_run_id = current_run_id;
            }
            Change::Item { item } => {
                let older = self
                    .rows
                    .last_key_value()
                    .is_some_and(|(seq, _)| *seq >= item.seq);
                if self.record(item.clone())? {
                    if older {
                        return Err(Resync);
                    }
                    fold(&mut self.snapshot.items, &mut self.indices, item)?;
                }
            }
        }
        self.snapshot.position = event.position;
        Ok(())
    }
}

fn fold(
    items: &mut Vec<Row>,
    indices: &mut HashMap<(String, String), usize>,
    row: Row,
) -> Result<(), ErrorCode> {
    let key = (row.run_id.clone(), row.item_id.clone());
    let Display::SessionUpdate { params } = &row.acp;
    let Some(&index) = indices.get(&key) else {
        if matches!(
            params.update,
            Update::ToolCallUpdate { .. } | Update::SessionMessageChunk { .. }
        ) {
            return Err(Resync);
        }
        indices.insert(key, items.len());
        items.push(row);
        return Ok(());
    };
    let base = &mut items[index];
    let contiguous = base.revision.checked_add(1) == Some(row.revision);
    let Display::SessionUpdate { params: prior } = &mut base.acp;
    match (&mut prior.update, &params.update) {
        (
            Update::ToolCall {
                tool_call_id,
                title,
                status,
            },
            Update::ToolCallUpdate {
                tool_call_id: id,
                title: patch,
                status: next,
            },
        ) if contiguous && tool_call_id == id => {
            if let Some(value) = patch {
                title.clone_from(value);
            }
            if next.is_some() {
                status.clone_from(next);
            }
        }
        (
            Update::SessionMessage {
                message_id,
                content,
                ..
            },
            Update::SessionMessageChunk {
                message_id: id,
                content: chunk,
            },
        ) if contiguous && message_id == id => content.push(chunk.clone()),
        (
            Update::AgentMessageChunk {
                message_id,
                content: Text::Text { text },
            },
            Update::AgentMessageChunk {
                message_id: id,
                content: Text::Text { text: chunk },
            },
        ) if contiguous && (id.is_none() || message_id.is_none() || message_id == id) => {
            if id.is_some() {
                message_id.clone_from(id);
            }
            text.push_str(chunk);
        }
        (
            _,
            Update::ToolCallUpdate { .. }
            | Update::SessionMessageChunk { .. }
            | Update::AgentMessageChunk { .. },
        ) => return Err(Resync),
        (old, next)
            if row.revision > base.revision
                && std::mem::discriminant(old) == std::mem::discriminant(next) =>
        {
            old.clone_from(next)
        }
        _ => return Err(Resync),
    }
    base.revision = row.revision;
    base.seq = row.seq;
    Ok(())
}
