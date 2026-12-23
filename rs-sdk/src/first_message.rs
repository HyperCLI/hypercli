//! The approved ACP `_meta` extension: the first-message correlation
//! record. Vanilla ACP everywhere else; this crate constructs and validates
//! the record and the backend/host preserves it as opaque metadata.
//!
//! The record is restricted to a deliberate fresh-DM `session/new` and its
//! single first message `session/prompt`: exactly
//! `{app:"hypercli", version:<app release>, requestId:<UUID>, agentId:<id>,
//! runner:boolean}`. It never carries prompt text, persona content or secrets,
//! and never causes resume/import/reconnect turns.

use std::fmt;

use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::APP_VERSION;

/// The exact `_meta` key of the approved correlation record.
pub const FIRST_MESSAGE_META_KEY: &str = "com.hypercli/session-opening";

const APP_TAG: &str = "hypercli";
/// Bounded non-blank strings: the record's version and agent id cap at 128
/// characters, matching the sibling SDKs.
const SHORT_FIELD_CHARS: usize = 128;

/// Error raised when a first-message value does not hold the approved
/// closed shape. The message mirrors the sibling SDKs' boundary error.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FirstMessageError;

impl fmt::Display for FirstMessageError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Invalid first message metadata")
    }
}

impl std::error::Error for FirstMessageError {}

/// The approved first-message correlation record. Fields are private so an
/// invalid record cannot be constructed; the only way in is the validating
/// [`FirstMessageMetadata::new`] (or a round trip from
/// [`first_message_of`], which only returns validated records).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FirstMessageMetadata {
    version: String,
    request_id: String,
    agent_id: String,
    runner: bool,
}

fn bounded_non_blank(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty() && value.chars().count() <= SHORT_FIELD_CHARS
}

/// `[1-8]` UUID version and `[89ab]` variant digits — the same acceptance
/// window as the sibling SDKs (a strict UUID, not only the v4 shape).
fn valid_request_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 || ![8, 13, 18, 23].iter().all(|dash| bytes[*dash] == b'-') {
        return false;
    }
    if !bytes
        .iter()
        .enumerate()
        .filter(|(index, _)| ![8, 13, 18, 23].contains(index))
        .all(|(_, byte)| byte.is_ascii_hexdigit())
    {
        return false;
    }
    let version = bytes[14];
    let variant = bytes[19];
    (b'1'..=b'8').contains(&version)
        && [b'8', b'9', b'a', b'b'].contains(&variant.to_ascii_lowercase())
}

impl FirstMessageMetadata {
    /// Allocate correlation for one deliberate fresh-DM first message.
    ///
    /// The version defaults to this crate's app release version and the
    /// request id to a fresh UUID; both may be supplied. For the prompt that
    /// opens the session, reuse the same record — a second first message prompt for
    /// one session is a new correlation record.
    pub fn new(
        agent_id: &str,
        runner: bool,
        version: Option<&str>,
        request_id: Option<&str>,
    ) -> Result<Self, FirstMessageError> {
        let version = version.unwrap_or(APP_VERSION);
        let request_id = match request_id {
            Some(request_id) => request_id.to_owned(),
            None => Uuid::new_v4().to_string(),
        };
        let record = Self {
            version: version.to_owned(),
            request_id,
            agent_id: agent_id.to_owned(),
            runner,
        };
        if !bounded_non_blank(&record.version)
            || !bounded_non_blank(&record.agent_id)
            || !valid_request_id(&record.request_id)
        {
            return Err(FirstMessageError);
        }
        Ok(record)
    }

    /// App release version, never an extension-schema version.
    pub fn version(&self) -> &str {
        &self.version
    }

    /// Correlation identifier for this one first message.
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    /// Deployment the first message addresses.
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    /// Placement observed for this first message: runner-backed or hosted.
    pub fn runner(&self) -> bool {
        self.runner
    }

    /// The exactly-five-field wire record.
    fn wire_record(&self) -> Value {
        json!({
            "app": APP_TAG.to_owned(),
            "version": self.version.clone(),
            "requestId": self.request_id.clone(),
            "agentId": self.agent_id.clone(),
            "runner": self.runner,
        })
    }

    fn from_validated_record(record: Value) -> Option<Self> {
        let object = record.as_object()?;
        if object.len() != 5
            || !["app", "version", "requestId", "agentId", "runner"]
                .iter()
                .all(|key| object.contains_key(*key))
        {
            return None;
        }
        if object["app"] != json!(APP_TAG) {
            return None;
        }
        let version = object["version"].as_str()?;
        let agent_id = object["agentId"].as_str()?;
        let request_id = object["requestId"].as_str()?;
        let runner = object["runner"].as_bool()?;
        if !bounded_non_blank(version)
            || !bounded_non_blank(agent_id)
            || !valid_request_id(request_id)
        {
            return None;
        }
        Some(Self {
            version: version.to_owned(),
            agent_id: agent_id.to_owned(),
            request_id: request_id.to_owned(),
            runner,
        })
    }
}

/// Construct the approved ACP request metadata for one first message.
pub fn first_message_meta(metadata: &FirstMessageMetadata) -> Value {
    json!({ "_meta": { FIRST_MESSAGE_META_KEY.to_owned(): metadata.wire_record() } })
}

/// Read provenance from retained request params; invalid or unrelated
/// metadata has no meaning and yields [`None`].
pub fn first_message_of(params: &Value) -> Option<FirstMessageMetadata> {
    let meta = params.get("_meta")?.as_object()?;
    match meta.get(FIRST_MESSAGE_META_KEY) {
        Some(record) => FirstMessageMetadata::from_validated_record(record.clone()),
        None => None,
    }
}

/// Merge the first message record into existing request params `_meta`, preserving
/// any unrelated keys already present.
pub(crate) fn merge_first_message_meta(
    params: &mut Map<String, Value>,
    metadata: &FirstMessageMetadata,
) {
    // The record shares the `_meta` object with unrelated keys; the first message
    // key is removed only by the peer, never by this merge.
    let meta = params
        .entry("_meta".to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if let Value::Object(existing) = meta {
        existing.insert(FIRST_MESSAGE_META_KEY.to_owned(), metadata.wire_record());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REQUEST_ID: &str = "123e4567-e89b-42d3-a456-426614174000";

    #[test]
    fn constructs_and_reads_only_the_approved_record() {
        let metadata =
            FirstMessageMetadata::new("agent-1", true, Some("1.2.3"), Some(REQUEST_ID)).unwrap();
        assert_eq!(metadata.version(), "1.2.3");
        assert_eq!(metadata.request_id(), REQUEST_ID);
        assert_eq!(metadata.agent_id(), "agent-1");
        assert!(metadata.runner());
        let params = first_message_meta(&metadata);
        assert_eq!(
            params,
            json!({"_meta": {"com.hypercli/session-opening": {
                "app": "hypercli", "version": "1.2.3", "requestId": REQUEST_ID,
                "agentId": "agent-1", "runner": true }}}),
        );
        assert_eq!(first_message_of(&params).as_ref(), Some(&metadata));
    }

    #[test]
    fn uses_the_committed_app_release_and_a_fresh_uuid_by_default() {
        let first = FirstMessageMetadata::new("agent-1", false, None, None).unwrap();
        let second = FirstMessageMetadata::new("agent-1", false, None, None).unwrap();
        assert_eq!(first.version(), APP_VERSION);
        assert!(valid_request_id(first.request_id()));
        assert_ne!(first.request_id(), second.request_id());
        // Exactly five fields; no createdAt or other provenance leaks in.
        let params = first_message_meta(&first);
        let record = params["_meta"][FIRST_MESSAGE_META_KEY].clone();
        assert_eq!(record.as_object().unwrap().len(), 5);
        assert!(record.get("createdAt").is_none());
        assert!(!record["runner"].as_bool().unwrap());
    }

    #[test]
    fn does_not_recognize_malformed_or_over_broad_metadata() {
        for value in [
            Value::Null,
            json!("metadata"),
            json!({ "app": "other", "version": "1", "requestId": REQUEST_ID, "agentId": "a", "runner": true }),
            json!({ "app": "hypercli", "version": "", "requestId": REQUEST_ID, "agentId": "a", "runner": true }),
            json!({ "app": "hypercli", "version": "  ", "requestId": REQUEST_ID, "agentId": "a", "runner": true }),
            json!({ "app": "hypercli", "version": "1", "requestId": "not-a-uuid", "agentId": "a", "runner": true }),
            json!({ "app": "hypercli", "version": "1", "requestId": "123e4567-e89b-42d3-a456-4266141740000", "agentId": "a", "runner": true }),
            json!({ "app": "hypercli", "version": "1", "requestId": "123e4567-e89b-92d3-a456-426614174000", "agentId": "a", "runner": true }),
            json!({ "app": "hypercli", "version": "1", "requestId": REQUEST_ID, "agentId": "", "runner": true }),
            json!({ "app": "hypercli", "version": "1", "requestId": REQUEST_ID, "agentId": " \t ", "runner": true }),
            json!({ "app": "hypercli", "version": "1", "requestId": REQUEST_ID, "agentId": "a", "runner": "yes" }),
            json!({ "app": "hypercli", "version": "1", "requestId": REQUEST_ID, "agentId": "a", "runner": true, "prompt": "hidden instruction" }),
        ] {
            let params = json!({ "_meta": { FIRST_MESSAGE_META_KEY: value.clone() } });
            assert!(
                first_message_of(&params).is_none(),
                "{value} must not be recognized"
            );
        }
        // Construction runs the same validation and fails closed.
        assert_eq!(
            FirstMessageMetadata::new(" ", false, None, None)
                .unwrap_err()
                .to_string(),
            "Invalid first message metadata"
        );
        assert!(FirstMessageMetadata::new("agent", false, Some(""), None).is_err());
        assert!(FirstMessageMetadata::new("agent", false, None, Some("not-a-uuid")).is_err());
    }

    #[test]
    fn leaves_unrelated_acp_metadata_and_ordinary_params_untouched() {
        assert_eq!(
            first_message_of(&json!({ "_meta": { "traceparent": "00-trace-01" } })),
            None
        );
        assert_eq!(
            first_message_of(&json!({ "prompt": [{ "type": "text", "text": "Session opened." }] })),
            None
        );
        assert_eq!(first_message_of(&Value::Null), None);
    }
}
