//! Draft product observation frames for human DM viewers. No socket is opened.
//!
//! The sender must verify ownership and classify text before projection. These
//! types restrict structure, not the contents of strings. Never submit display
//! rows to a model, ACP peer, or ordinary conversation history.

use serde::{Deserialize, Serialize};

/// Opaque older-page token scoped to one query and snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cursor(pub String);

/// Exclusive position in one child's ordered stream, spanning all runs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Position(pub String);

/// Subscribe and Roster create watches. Unsubscribe names a watch on this connection.
/// The platform session identifies the DM for all reads and subscriptions.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Request {
    SubagentList {
        request_id: String,
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        cursor: Option<Cursor>,
        #[serde(skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    SubagentRead {
        request_id: String,
        session_id: String,
        child_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        cursor: Option<Cursor>,
        #[serde(skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    SubagentTail {
        request_id: String,
        session_id: String,
        child_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cursor: Option<Cursor>,
        #[serde(skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    SubagentRoster {
        request_id: String,
        session_id: String,
    },
    SubagentSubscribe {
        request_id: String,
        session_id: String,
        child_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        after: Option<Position>,
    },
    SubagentUnsubscribe {
        request_id: String,
        subscription_id: String,
    },
}

/// Server replies and notifications on the product observer connection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Frame {
    SubagentListResult {
        request_id: String,
        items: Vec<Child>,
        #[serde(skip_serializing_if = "Option::is_none")]
        coverage: Option<Coverage>,
        #[serde(skip_serializing_if = "Option::is_none")]
        arrival_child_id: Option<String>,
        next_cursor: Option<Cursor>,
        has_more: bool,
    },
    SubagentReadResult(ReadResult),
    /// Descending sequence. This watermark never advances a live subscription.
    SubagentTailResult {
        request_id: String,
        as_of: Position,
        items: Vec<Row>,
        next_cursor: Option<Cursor>,
        has_more: bool,
        coverage: Coverage,
    },
    SubagentSubscribed {
        request_id: String,
        subscription_id: String,
        position: Position,
    },
    SubagentUnsubscribed {
        request_id: String,
        subscription_id: String,
    },
    SubagentEvent(Event),
    SubagentError(ObservationError),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Child {
    pub child_id: String,
    pub parent_child_id: Option<String>,
    pub name: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Summary {
    pub child_id: String,
    pub parent_child_id: Option<String>,
    pub name: Option<String>,
    pub state: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<StopReason>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadResult {
    pub request_id: String,
    pub child_id: String,
    pub as_of: Position,
    #[serde(flatten)]
    pub current: Run,
    pub previous_runs: Vec<Run>,
    pub next_cursor: Option<Cursor>,
    pub has_more: bool,
}

/// Full replacement at a newer revision within this run. An absent reason
/// does not establish success. Times, when verified, are RFC 3339 strings.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Run {
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignment: Option<Assignment>,
    pub revision: u64,
    pub state: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<StopReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Assignment {
    pub parent_session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssistantPhase {
    Progress,
    Final,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionKind {
    Command,
    File,
    Tool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Action {
    pub kind: ActionKind,
    pub summary: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Running,
    RequiresAction,
    Idle,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    EndTurn,
    MaxTokens,
    MaxTurnRequests,
    Refusal,
    Cancelled,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Coverage {
    Complete,
    Partial,
    Unavailable,
}

/// A missing predecessor requires resync. Compare positions only for equality.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub subscription_id: String,
    pub previous_position: Position,
    pub position: Position,
    #[serde(flatten)]
    pub change: Change,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Change {
    /// Complete replacement for the visible roster. No child transcript content.
    Roster {
        roster: Vec<Summary>,
        coverage: Coverage,
        #[serde(skip_serializing_if = "Option::is_none")]
        arrival_child_id: Option<String>,
    },
    Item {
        item: Row,
    },
    /// A late outcome can name a different run from the current one.
    Status {
        current_run_id: String,
        status: Run,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum ObservationError {
    Request {
        request_id: String,
        code: ErrorCode,
    },
    Subscription {
        subscription_id: String,
        code: ErrorCode,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidRequest,
    Denied,
    NotFound,
    Unsupported,
    Unavailable,
    ResyncRequired,
    Revoked,
}

/// Deduplicate by child and seq before folding revisions by run and item.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Row {
    pub seq: u64,
    /// Stable logical position, independent of delivery sequence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<AssistantPhase>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<Action>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub run_id: String,
    pub item_id: String,
    pub revision: u64,
    pub acp: Display,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum Display {
    #[serde(rename = "session/update")]
    SessionUpdate { params: Params },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Params {
    /// Opaque child ID, never the outer platform session.
    pub session_id: String,
    pub update: Update,
}

/// Safe presentation subset. A sparse patch needs a known base. Directed
/// message snapshots include both endpoints and replace the text in full.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "sessionUpdate",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Update {
    AgentMessageChunk {
        #[serde(skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        content: Text,
    },
    ToolCall {
        tool_call_id: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<ToolStatus>,
    },
    ToolCallUpdate {
        tool_call_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<ToolStatus>,
    },
    SessionMessage {
        message_id: String,
        sender_session_id: String,
        recipient_session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        sender_message_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        recipient_message_id: Option<String>,
        content: Vec<Text>,
    },
    SessionMessageChunk {
        message_id: String,
        content: Text,
    },
    Plan {
        entries: Vec<PlanEntry>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Text {
    Text { text: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanEntry {
    pub content: String,
    pub priority: Priority,
    pub status: PlanStatus,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    Low,
    Medium,
    High,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanStatus {
    Pending,
    InProgress,
    Completed,
}
