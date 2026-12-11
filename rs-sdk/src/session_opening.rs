//! The single approved ACP `_meta` extension: the session-opening correlation
//! record. Vanilla ACP everywhere else; this crate constructs and validates
//! the record and the backend/host preserves it as opaque metadata.
//!
//! The record is restricted to a deliberate fresh-DM `session/new` and its
//! single opening `session/prompt`: exactly
//! `{app:"hypercli", version:<app release>, requestId:<UUID>, agentId:<id>,
//! runner:boolean}`. It never carries prompt text, persona content or secrets,
//! and never causes resume/import/reconnect turns.

use std::fmt;

use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::APP_VERSION;

/// The exact `_meta` key of the approved correlation record.
pub const SESSION_OPENING_META_KEY: &str = "com.hypercli/session-opening";

const APP_TAG: &str = "hypercli";
/// Bounded non-blank strings: the record's version and agent id cap at 128
/// characters, matching the sibling SDKs.
const SHORT_FIELD_CHARS: usize = 128;

/// Error raised when a session-opening value does not hold the approved
/// closed shape. The message mirrors the sibling SDKs' boundary error.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionOpeningError;

impl fmt::Display for SessionOpeningError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Invalid session opening metadata")
    }
}

impl std::error::Error for SessionOpeningError {}

/// The approved session-opening correlation record. Fields are private so an
/// invalid record cannot be constructed; the only way in is the validating
/// [`SessionOpeningMetadata::new`] (or a round trip from
/// [`session_opening_of`], which only returns validated records).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionOpeningMetadata {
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
    if bytes.len() != 36
        || ![8, 13, 18, 23].iter().all(|dash| bytes[*dash] == b'-')
    {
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

impl SessionOpeningMetadata {
    /// Allocate correlation for one deliberate fresh-DM opening.
    ///
    /// The version defaults to this crate's app release version and the
    /// request id to a fresh UUID; both may be supplied. For the prompt that
    /// opens the session, reuse the same record — a second opening prompt for
    /// one session is a new correlation record.
    pub fn new(
        agent_id: &str,
        runner: bool,
        version: Option<&str>,
        request_id: Option<&str>,
    ) -> Result<Self, SessionOpeningError> {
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
            return Err(SessionOpeningError);
        }
        Ok(record)
    }

    /// App release version, never an extension-schema version.
    pub fn version(&self) -> &str {
        &self.version
    }

    /// Correlation identifier for this one opening.
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    /// Deployment the opening addresses.
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    /// Placement observed for this opening: runner-backed or hosted.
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
            || ![
                "app", "version", "requestId", "agentId", "runner",
            ]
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

/// Construct the approved ACP request metadata for one opening.
pub fn session_opening_meta(opening: &SessionOpeningMetadata) -> Value {
    json!({ "_meta": { SESSION_OPENING_META_KEY.to_owned(): opening.wire_record() } })
}

/// Read provenance from retained request params; invalid or unrelated
/// metadata has no meaning and yields [`None`].
pub fn session_opening_of(params: &Value) -> Option<SessionOpeningMetadata> {
    let meta = params.get("_meta")?.as_object()?;
    match meta.get(SESSION_OPENING_META_KEY) {
        Some(record) => SessionOpeningMetadata::from_validated_record(record.clone()),
        None => None,
    }
}

/// Merge the opening record into existing request params `_meta`, preserving
/// any unrelated keys already present.
pub(crate) fn merge_session_opening_meta(
    params: &mut Map<String, Value>,
    opening: &SessionOpeningMetadata,
) {
    // The record shares the `_meta` object with unrelated keys; the opening
    // key is removed only by the peer, never by this merge.
    let meta = params
        .entry("_meta".to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if let Value::Object(existing) = meta {
        existing.insert(
            SESSION_OPENING_META_KEY.to_owned(),
            opening.wire_record(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REQUEST_ID: &str = "123e4567-e89b-42d3-a456-426614174000";

    #[test]
    fn constructs_and_reads_only_the_approved_record() {
        let opening =
            SessionOpeningMetadata::new("agent-1", true, Some("1.2.3"), Some(REQUEST_ID))
                .unwrap();
        assert_eq!(opening.version(), "1.2.3");
        assert_eq!(opening.request_id(), REQUEST_ID);
        assert_eq!(opening.agent_id(), "agent-1");
        assert!(opening.runner());
        let params = session_opening_meta(&opening);
        assert_eq!(
            params,
            json!({"_meta": {"com.hypercli/session-opening": {
                "app": "hypercli", "version": "1.2.3", "requestId": REQUEST_ID,
                "agentId": "agent-1", "runner": true }}}),
        );
        assert_eq!(session_opening_of(&params).as_ref(), Some(&opening));
    }

    #[test]
    fn uses_the_committed_app_release_and_a_fresh_uuid_by_default() {
        let first = SessionOpeningMetadata::new("agent-1", false, None, None).unwrap();
        let second = SessionOpeningMetadata::new("agent-1", false, None, None).unwrap();
        assert_eq!(first.version(), APP_VERSION);
        assert!(valid_request_id(first.request_id()));
        assert_ne!(first.request_id(), second.request_id());
        // Exactly five fields; no createdAt or other provenance leaks in.
        let params = session_opening_meta(&first);
        let record = params["_meta"][SESSION_OPENING_META_KEY].clone();
        assert_eq!(record.as_object().unwrap().len(), 5);
        assert!(record.get("createdAt").is_none());
        assert!(!record["runner"].as_bool().unwrap());
    }

    #[test]
    fn does_not_recognize_malformed_or_over_broad_metadata() {
        for value in [
            Value::Null,
            json!("opening"),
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
            let params = json!({ "_meta": { SESSION_OPENING_META_KEY: value.clone() } });
            assert!(
                session_opening_of(&params).is_none(),
                "{value} must not be recognized"
            );
        }
        // Construction runs the same validation and fails closed.
        assert_eq!(
            SessionOpeningMetadata::new(" ", false, None, None).unwrap_err().to_string(),
            "Invalid session opening metadata"
        );
        assert!(SessionOpeningMetadata::new("agent", false, Some(""), None).is_err());
        assert!(SessionOpeningMetadata::new("agent", false, None, Some("not-a-uuid")).is_err());
    }

    #[test]
    fn leaves_unrelated_acp_metadata_and_ordinary_params_untouched() {
        assert_eq!(
            session_opening_of(&json!({ "_meta": { "traceparent": "00-trace-01" } })),
            None
        );
        assert_eq!(
            session_opening_of(&json!({ "prompt": [{ "type": "text", "text": "Session opened." }] })),
            None
        );
        assert_eq!(session_opening_of(&Value::Null), None);
    }
}
