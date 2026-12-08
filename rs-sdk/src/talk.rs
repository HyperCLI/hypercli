//! Publisher/observer wire projections. A decision or pending submission is not a receipt.
use crate::SessionMessage;
use serde::{Deserialize, Serialize};
use serde_json::Value;

mod socket;
pub use socket::{TalkError, TalkInput, TalkRole, TalkSession};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TalkCause {
    HostDualTimeout,
    AppQuietEnd,
    AppExplicitEnd,
    ModelAdmit,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ControlAction {
    Silence,
    End,
    Supersede,
    Discard,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Boundary {
    Silence,
    End,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AssessmentPhase {
    Started,
    Finished,
    Failed,
    Superseded,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Preview,
    Silence,
    End,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SubmissionStatus {
    Pending,
    Failed,
    Uncertain,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EditStatus {
    Stale,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SubmissionStage {
    AwaitingFinals,
    AwaitingCommit,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Position {
    pub stream_id: String,
    pub seq: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TalkReceipt {
    #[serde(flatten)]
    pub position: Position,
    pub cause: TalkCause,
    pub message_id: String,
    pub committed_seq: u64,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "event", rename_all_fields = "camelCase")]
pub enum TalkEvent {
    #[serde(rename = "talk.update")]
    Update {
        #[serde(flatten)]
        position: Position,
        action: String,
        /// Revision targeted by an accepted edit-discard; absent on ordinary discards.
        basis_seq: Option<u64>,
        segment: Option<u32>,
        text: Option<String>,
        #[serde(rename = "turn_id")]
        turn_id: Option<String>,
        segments: Option<u32>,
        through: Option<String>,
        recent: Option<Vec<String>>,
        cause: Option<TalkCause>,
        confidence: Option<f64>,
        no_speech_probability: Option<f64>,
        language: Option<String>,
    },
    #[serde(rename = "talk.assessment")]
    Assessment {
        #[serde(flatten)]
        position: Position,
        phase: AssessmentPhase,
        scope: Option<Scope>,
        route: Option<String>,
        raw_route: Option<String>,
        confidence: Option<f64>,
        reason: Option<String>,
        superseded: Option<bool>,
    },
    #[serde(rename = "talk.sealRequested")]
    SealRequested {
        stream_id: String,
        basis_seq: u64,
        action: Boundary,
    },
    #[serde(rename = "talk.submission")]
    Submission {
        #[serde(flatten)]
        position: Position,
        status: SubmissionStatus,
        stage: Option<SubmissionStage>,
        cause: Option<TalkCause>,
        reason: Option<String>,
        route: Option<String>,
    },
    #[serde(rename = "talk.editResult")]
    EditResult {
        #[serde(flatten)]
        position: Position,
        status: EditStatus,
    },
    #[serde(rename = "talk.outcome")]
    Outcome {
        #[serde(flatten)]
        position: Position,
        route: String,
        cause: Option<TalkCause>,
        raw_route: Option<String>,
        confidence: Option<f64>,
        detail: Option<String>,
        message_id: Option<String>,
        committed_seq: Option<u64>,
    },
    #[serde(rename = "talk.terminal")]
    Terminal {
        #[serde(flatten)]
        position: Position,
        message_id: String,
        committed_seq: u64,
        #[serde(flatten)]
        result: TerminalResult,
    },
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum TerminalResult {
    Stopped {
        #[serde(rename = "stopReason")]
        stop_reason: String,
    },
    Failed {
        error: String,
    },
}

/// Parse a product `/ws` publication using the same persisted DTO as history.
/// Runtime Room fanout is not a sessionMessage or a private receipt.
#[derive(Deserialize)]
#[serde(tag = "type")]
enum Publication {
    #[serde(rename = "sessionMessage")]
    Message {
        #[serde(rename = "sessionId")]
        session_id: String,
        message: SessionMessage,
    },
}
pub fn session_message_from_event(frame: Value) -> Option<SessionMessage> {
    let Publication::Message {
        session_id,
        message,
    } = serde_json::from_value(frame).ok()?;
    (!session_id.is_empty() && session_id == message.session_id && message.seq > 0)
        .then_some(message)
}

impl SessionMessage {
    /// Only Backend's explicit author projection carries Room recovery evidence.
    pub fn talk_receipt(&self) -> Option<TalkReceipt> {
        let mid = self.message_id.as_deref()?;
        let kind = self.acp["type"].as_str()?;
        if self.role != "user"
            || self.seq == 0
            || !matches!(kind, "room_message" | "user_message")
            || mid.is_empty()
            || self.acp["messageId"].as_str()? != mid
        {
            return None;
        }
        let talk = self.acp.get("talk")?;
        let position: Position = serde_json::from_value(talk.clone()).ok()?;
        if position.seq == 0
            || position.stream_id.is_empty()
            || kind == "room_message" && position.stream_id != mid
        {
            return None;
        }
        Some(TalkReceipt {
            position,
            cause: serde_json::from_value(talk.get("cause")?.clone()).ok()?,
            message_id: mid.to_owned(),
            committed_seq: self.seq,
        })
    }
}
