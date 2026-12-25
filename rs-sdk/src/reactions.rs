//! Current reaction metadata retained on session messages, and the product
//! surfaces that mutate it.
//!
//! Reactions are product surface, never ACP: `addReaction`, `removeReaction`
//! and `reactionsLoad` are product `/ws` commands, never native ACP methods.
//! This crate intentionally implements no `reactionsLoad`; backend-owned
//! reconciliation reads retained metadata through that command on its own
//! transport. The SDK types here cover the metadata shape carried by REST
//! session reads and by the confirmed reaction frames delivered on the
//! deployment-event stream.

use std::fmt;

use std::collections::BTreeMap;

use serde_json::{Map, Value};

use crate::sessions::SessionMessage;

/// Error raised when reaction metadata does not match the closed wire shape.
///
/// The message mirrors the sibling SDKs exactly so boundary tests can match
/// on it: `Invalid session reaction metadata`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReactionMetaError;

impl fmt::Display for ReactionMetaError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Invalid session reaction metadata")
    }
}

impl std::error::Error for ReactionMetaError {}

fn fail() -> ReactionMetaError {
    ReactionMetaError
}

/// Live support state the backend reports for a message's reactions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReactionSupport {
    Supported,
    Unsupported,
    Unknown,
}

/// How a reaction was keyed: a unicode emoji or a scoped custom reference.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReactionKind {
    Unicode,
    Custom,
}

/// One actor currently reacted on a message: botness and optional receipt.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct SessionReactionActor {
    pub is_bot: bool,
    pub receipt: Option<String>,
}

/// Current projected group for one reaction key. `count` is null when the
/// backend can only prove a partial actor list.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct SessionReactionGroup {
    /// None means unknown, never zero; the actor list may be partial.
    pub count: Option<u64>,
    pub actors: BTreeMap<String, SessionReactionActor>,
    pub actors_complete: bool,
}

/// Current product metadata on an existing session message, never ACP
/// metadata. Reactions map keys are exact `unicode:<value>` or
/// `custom:<scopedReference>` strings.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct SessionMessageMeta {
    pub reactions: BTreeMap<String, SessionReactionGroup>,
    pub reaction_support: ReactionSupport,
    pub reactions_complete: bool,
    /// Canonical UTC, six fractional digits; compare as strings.
    pub reaction_updated_at: Option<String>,
}

/// Where a reacted message lives, per the platform's scoped references.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionReactionTarget {
    pub source: String,
    pub account: String,
    pub workspace: Option<String>,
    pub channel: Option<String>,
    pub thread: Option<String>,
    pub message: String,
}

/// Identity of the acting participant inside one reaction operation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionReactionActorId {
    /// Scoped platform reference, e.g. `telegram:bot:chat:bot2`.
    pub id: String,
    pub is_bot: bool,
}

/// One add/remove operation key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionReactionKey {
    pub kind: ReactionKind,
    pub value: String,
}

/// Whether a confirmed operation added or removed the actor's reaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionReactionOpKind {
    Add,
    Remove,
}

impl SessionReactionOpKind {
    /// Exact wire tag of this operation kind.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Add => "addReaction",
            Self::Remove => "removeReaction",
        }
    }
}

/// A confirmed live operation on one session message, delivered on the
/// deployment-event product stream. Carries the resulting metadata snapshot;
/// application never folds actor deltas or increments counts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionReactionOperation {
    pub kind: SessionReactionOpKind,
    pub agent_id: String,
    pub session_id: String,
    pub seq: u64,
    pub message_id: String,
    pub target: SessionReactionTarget,
    pub actor: SessionReactionActorId,
    pub reaction: SessionReactionKey,
    pub receipt: Option<String>,
    pub meta: SessionMessageMeta,
}

/// Snapshot tick of one room message's reaction metadata. Addressed by
/// session and stable message identity only; there is no sequence anchor.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoomReactionTick {
    pub session_id: String,
    pub message_id: String,
    pub meta: SessionMessageMeta,
}

/// The two reaction deliveries the product stream emits.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SessionReactionDelivery {
    /// Resulting-snapshot tick for a room message.
    Tick(Box<RoomReactionTick>),
    /// Confirmed add/remove operation on a session message.
    Operation(Box<SessionReactionOperation>),
}

impl SessionReactionDelivery {
    /// Session the delivery concerns.
    pub fn session_id(&self) -> &str {
        match self {
            Self::Tick(tick) => &tick.session_id,
            Self::Operation(operation) => &operation.session_id,
        }
    }

    /// Stable platform identity of the affected message.
    pub fn message_id(&self) -> &str {
        match self {
            Self::Tick(tick) => &tick.message_id,
            Self::Operation(operation) => &operation.message_id,
        }
    }

    /// The resulting metadata snapshot this delivery carries.
    pub fn meta(&self) -> &SessionMessageMeta {
        match self {
            Self::Tick(tick) => &tick.meta,
            Self::Operation(operation) => &operation.meta,
        }
    }
}

fn object(value: Option<&Value>) -> Option<&Map<String, Value>> {
    value.and_then(Value::as_object)
}

/// Exact-key set check: every required key present, no other keys beyond the
/// required and optional sets (mirrors the backend's closed models and the
/// sibling SDKs' `closed()` helper).
fn closed(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    required.iter().all(|key| record.contains_key(*key))
        && record
            .keys()
            .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
}

fn code_points(value: &str) -> usize {
    value.chars().count()
}

/// Scoped-reference characters forbidden anywhere in a custom reference.
fn forbidden_reference_char(character: char) -> bool {
    matches!(character,
        '\u{0}'..='\u{20}'
            | '\u{7f}'
            | '\u{85}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}')
        || character.is_whitespace()
}

/// A tracked reaction value cannot contain control or whitespace characters
/// (a narrower set than scoped references: unicode emoji are not references).
fn forbidden_unicode_char(character: char) -> bool {
    // JS `\s` includes the BOM; Rust whitespace does not, so cover it here.
    matches!(character, '\u{0}'..='\u{20}' | '\u{7f}' | '\u{85}')
        || character.is_whitespace()
        || character == '\u{feff}'
}

/// Scoped platform reference: `[a-z0-9-]+:<opaque>`, within 1024 UTF-8
/// bytes, with no whitespace or control characters.
fn scoped_reference(value: &str) -> bool {
    if value.len() > 1024 {
        return false;
    }
    let Some(separator) = value.find(':') else {
        return false;
    };
    let (kind, opaque) = value.split_at(separator);
    let opaque = &opaque[1..];
    if kind.is_empty() || kind.contains(|_: char| kind_chars_invalid(kind)) {
        return false;
    }
    if opaque.is_empty() || opaque.chars().any(forbidden_reference_char) {
        return false;
    }
    true
}

fn kind_chars_invalid(kind: &str) -> bool {
    !kind.chars().all(|character| {
        character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
    })
}

/// Key-shape check for one reaction map key: `<kind>:<value>` split at the
/// first colon. Custom values must themselves be scoped references; unicode
/// values only exclude control/whitespace characters.
fn valid_reaction_key(key: &str) -> bool {
    let Some(separator) = key.find(':') else {
        return false;
    };
    let (kind, value) = key.split_at(separator);
    let value = &value[1..];
    if value.is_empty() || code_points(value) > 1024 {
        return false;
    }
    match kind {
        "custom" => {
            if value.chars().any(forbidden_reference_char) {
                return false;
            }
            let Some(inner) = value.find(':') else {
                return false;
            };
            let (prefix, opaque) = value.split_at(inner);
            let opaque = &opaque[1..];
            !prefix.is_empty()
                && !kind_chars_invalid(prefix)
                && !opaque.is_empty()
                && !opaque.chars().any(forbidden_reference_char)
        }
        "unicode" => !value.chars().any(forbidden_unicode_char),
        _ => false,
    }
}

/// Canonical UTC instant with exactly six fractional digits, matching the
/// sibling SDK's calendar validation (`0000` year and impossible dates like
/// Feb 30 or hour 24 are rejected, not normalized).
fn valid_reaction_timestamp(stamp: &str) -> bool {
    let bytes = stamp.as_bytes();
    if bytes.len() != 27
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'.'
        || bytes[26] != b'Z'
    {
        return false;
    }
    let digits: Vec<u8> = (0..27)
        .filter(|index| ![4, 7, 10, 13, 16, 19, 26].contains(index))
        .map(|index| bytes[index])
        .collect();
    if digits.len() != 20 || digits.iter().any(|digit| !digit.is_ascii_digit()) {
        return false;
    }

    let year: u32 = stamp[0..4].parse().unwrap_or(0);
    let month: u32 = stamp[5..7].parse().unwrap_or(0);
    let day: u32 = stamp[8..10].parse().unwrap_or(0);
    let hour: u32 = stamp[11..13].parse().unwrap_or(0);
    let minute: u32 = stamp[14..16].parse().unwrap_or(0);
    let second: u32 = stamp[17..19].parse().unwrap_or(0);
    if year == 0 || !(1..=12).contains(&month) || hour > 23 || minute > 59 || second > 59 {
        return false;
    }
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days_in_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => u32::from(leap) + 28,
        _ => 0,
    };
    (1..=days_in_month).contains(&day)
}

fn reaction_support(value: &Value) -> Option<ReactionSupport> {
    match value.as_str()? {
        "supported" => Some(ReactionSupport::Supported),
        "unsupported" => Some(ReactionSupport::Unsupported),
        "unknown" => Some(ReactionSupport::Unknown),
        _ => None,
    }
}

fn reaction_group(group: &Value) -> Result<SessionReactionGroup, ReactionMetaError> {
    if !closed(group, &["count", "actors", "actorsComplete"], &[]) {
        return Err(fail());
    }
    let actors = object(Some(group))
        .and_then(|record| record.get("actors"))
        .and_then(Value::as_object)
        .ok_or_else(fail)?;
    let actors_complete = group["actorsComplete"].as_bool().ok_or_else(fail)?;
    let size = actors.len() as u64;
    let count = match &group["count"] {
        Value::Null => None,
        value => {
            let count = value
                .as_u64()
                .filter(|count| *count >= size)
                .ok_or_else(fail)?;
            Some(count)
        }
    };
    if actors_complete && count != Some(size) {
        return Err(fail());
    }
    let mut parsed = BTreeMap::new();
    for (id, member) in actors {
        if !scoped_reference(id) || !closed(member, &["isBot", "receipt"], &[]) {
            return Err(fail());
        }
        let is_bot = member["isBot"].as_bool().ok_or_else(fail)?;
        let receipt = match &member["receipt"] {
            Value::Null => None,
            value => {
                let receipt = value.as_str().ok_or_else(fail)?;
                let length = code_points(receipt);
                if length == 0 || length > 4096 {
                    return Err(fail());
                }
                Some(receipt.to_owned())
            }
        };
        parsed.insert(id.clone(), SessionReactionActor { is_bot, receipt });
    }
    Ok(SessionReactionGroup {
        count,
        actors: parsed,
        actors_complete,
    })
}

/// Read one reaction metadata object from wire form.
///
/// `legacy_read` mirrors the sibling SDKs' default: revision-069 stored the
/// groups as an array of `{reaction, count, actors, actorsComplete}` records
/// with actor tuples, and only retained reads normalize that shape. Live
/// product frames must be current-form only and pass `false`.
///
/// Anything absent from the closed shape, or inconsistent with it, is an
/// error — never a silently defaulted projection.
pub fn session_message_meta_from_wire(
    value: &Value,
    legacy_read: bool,
) -> Result<SessionMessageMeta, ReactionMetaError> {
    if !closed(
        value,
        &["reactions", "reactionSupport", "reactionsComplete"],
        &["reactionUpdatedAt"],
    ) {
        return Err(fail());
    }
    let reactions = object(Some(value))
        .and_then(|record| record.get("reactions"))
        .ok_or_else(fail)?;
    if reactions.is_array() {
        if !legacy_read {
            return Err(fail());
        }
        return session_message_meta_from_wire(&legacy_reactions(value, reactions)?, false);
    }
    let reactions = reactions.as_object().ok_or_else(fail)?;
    let reaction_support = reaction_support(&value["reactionSupport"]).ok_or_else(fail)?;
    let reactions_complete = value["reactionsComplete"].as_bool().ok_or_else(fail)?;
    if reaction_support != ReactionSupport::Supported && reactions_complete {
        return Err(fail());
    }
    let reaction_updated_at = match value.get("reactionUpdatedAt") {
        None | Some(Value::Null) => None,
        Some(stamp) => {
            let stamp = stamp.as_str().ok_or_else(fail)?;
            if !valid_reaction_timestamp(stamp) {
                return Err(fail());
            }
            Some(stamp.to_owned())
        }
    };
    let mut parsed = BTreeMap::new();
    for (key, group) in reactions {
        if !valid_reaction_key(key) {
            return Err(fail());
        }
        parsed.insert(key.clone(), reaction_group(group)?);
    }
    Ok(SessionMessageMeta {
        reactions: parsed,
        reaction_support,
        reactions_complete,
        reaction_updated_at,
    })
}

/// Convert revision-069's array groups into the current dictionary shape,
/// then re-run the full current validation on the converted object (same
/// two-phase contract as the sibling SDKs' reader).
fn legacy_reactions(value: &Value, reactions: &Value) -> Result<Value, ReactionMetaError> {
    let mut converted = Map::new();
    for group in reactions.as_array().ok_or_else(fail)? {
        if !closed(
            group,
            &["reaction", "count", "actors", "actorsComplete"],
            &[],
        ) {
            return Err(fail());
        }
        let reaction = &group["reaction"];
        if !closed(reaction, &["kind", "value"], &[]) {
            return Err(fail());
        }
        let kind = reaction["kind"].as_str().ok_or_else(fail)?;
        let reaction_value = reaction["value"].as_str().ok_or_else(fail)?;
        let key = format!("{kind}:{reaction_value}");
        if converted.contains_key(&key) {
            return Err(fail());
        }
        let actors = group["actors"].as_array().ok_or_else(fail)?;
        let mut members = Map::new();
        for member in actors {
            if !closed(member, &["actor", "receipt"], &[]) {
                return Err(fail());
            }
            let actor = &member["actor"];
            if !closed(actor, &["id", "isBot"], &[]) {
                return Err(fail());
            }
            let id = actor["id"].as_str().ok_or_else(fail)?;
            if members.contains_key(id) {
                return Err(fail());
            }
            members.insert(
                id.to_owned(),
                serde_json::json!({
                    "isBot": actor["isBot"],
                    "receipt": member["receipt"],
                }),
            );
        }
        converted.insert(
            key,
            serde_json::json!({
                "count": group["count"],
                "actors": members,
                "actorsComplete": group["actorsComplete"],
            }),
        );
    }
    let mut record = value.as_object().ok_or_else(fail)?.clone();
    if !record.contains_key("reactionUpdatedAt") {
        record.insert("reactionUpdatedAt".into(), Value::Null);
    }
    record.insert("reactions".into(), Value::Object(converted));
    Ok(Value::Object(record))
}

/// Retain the freshest current projection; equal timestamps preserve the
/// current snapshot (string comparison over all six fractional digits).
pub fn newer_session_message_meta<'meta>(
    current: Option<&'meta SessionMessageMeta>,
    incoming: Option<&'meta SessionMessageMeta>,
) -> Option<&'meta SessionMessageMeta> {
    let incoming = incoming?;
    let Some(current) = current else {
        return Some(incoming);
    };
    if current.reaction_updated_at.is_some()
        && (incoming.reaction_updated_at.is_none()
            || incoming.reaction_updated_at <= current.reaction_updated_at)
    {
        Some(current)
    } else {
        Some(incoming)
    }
}

fn reaction_delivery_matches(row: &SessionMessage, delivery: &SessionReactionDelivery) -> bool {
    if row.session_id != *delivery.session_id() {
        return false;
    }
    match delivery {
        // Ticks are addressed by session and message identity only.
        SessionReactionDelivery::Tick(_) => {}
        SessionReactionDelivery::Operation(operation) => {
            if row.seq != operation.seq {
                return false;
            }
        }
    }
    row.message_id.as_deref() == Some(delivery.message_id())
}

/// Apply the resulting snapshot one confirmed delivery reports, never
/// incrementing counts or replaying actor deltas. Rows whose metadata is
/// already at least as fresh are left unchanged.
pub fn apply_session_reaction_operation(
    messages: &[SessionMessage],
    delivery: &SessionReactionDelivery,
) -> Vec<SessionMessage> {
    let Some(index) = messages
        .iter()
        .position(|row| reaction_delivery_matches(row, delivery))
    else {
        return messages.to_vec();
    };
    let row = &messages[index];
    // Equal-or-staler stamps keep the current snapshot (identity comparison,
    // exactly like the sibling SDKs); only a fresher delivery replaces it.
    let fresh = row.meta.as_ref().is_some_and(|current| {
        newer_session_message_meta(Some(current), Some(delivery.meta()))
            .is_some_and(|kept| !std::ptr::eq(kept, current))
    });
    if !fresh {
        return messages.to_vec();
    }
    let mut next = messages.to_vec();
    let updated = &mut next[index];
    updated.meta = Some(delivery.meta().clone());
    next
}

/// Human-readable rendering of one reaction map key.
pub fn session_reaction_display(key: &str) -> String {
    if let Some(value) = key.strip_prefix("unicode:") {
        value.to_owned()
    } else {
        format!(
            "Custom reaction {}",
            key.strip_prefix("custom:").unwrap_or(key)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../tests/fixtures/session-reactions.json")).unwrap()
    }

    fn current_meta(value: &Value) -> Result<SessionMessageMeta, ReactionMetaError> {
        session_message_meta_from_wire(value, false)
    }

    #[test]
    fn valid_metadata_parses_with_exact_keys() {
        let meta = current_meta(&fixture()["event"]["meta"]).unwrap();
        assert_eq!(
            meta.reaction_updated_at.as_deref(),
            Some("2026-10-17T12:00:00.000002Z")
        );
        assert_eq!(meta.reaction_support, ReactionSupport::Supported);
        assert!(!meta.reactions_complete);
        let group = &meta.reactions["unicode:👍"];
        assert_eq!(group.count, Some(2));
        assert!(group.actors_complete);
        assert_eq!(
            group.actors["telegram:bot:chat:bot2"],
            SessionReactionActor {
                is_bot: true,
                receipt: None
            }
        );
        assert_eq!(
            group.actors["telegram:bot:chat:user1"].receipt.as_deref(),
            Some("private-native-receipt")
        );
        assert_eq!(meta.reactions["custom:teams:reaction:heart"].count, None);
    }

    #[test]
    fn malformed_current_metadata_is_rejected_without_defaults() {
        let group = &fixture()["event"]["meta"]["reactions"]["unicode:👍"];
        let base = &fixture()["event"]["meta"];
        for key in [
            "bad:👍",
            "custom:unscoped",
            "unicode:",
            "custom:UPPER:x",
            "nocolon",
        ] {
            let mut meta = json!({
                "reactions": { key: group },
                "reactionSupport": "supported",
                "reactionsComplete": false,
            });
            if let Some(stamp) = base.get("reactionUpdatedAt") {
                meta["reactionUpdatedAt"] = stamp.clone();
            }
            assert!(current_meta(&meta).is_err(), "{key} must be rejected");
        }
        let mutated = json!({
            "reactions": group, "reactionSupport": "supported", "reactionsComplete": false,
        });
        assert!(current_meta(&mutated).is_err());
    }

    #[test]
    fn group_shapes_are_closed_and_consistent() {
        let valid = json!({
            "reactions": { "unicode:👍": {
                "count": 1, "actorsComplete": true,
                "actors": { "teams:u": { "isBot": false, "receipt": null } } } },
            "reactionSupport": "supported",
            "reactionsComplete": false,
        });
        assert!(current_meta(&valid).is_ok());
        for group in [
            json!({ "count": -1, "actors": {}, "actorsComplete": true }),
            json!({ "count": 1.5, "actors": {}, "actorsComplete": true }),
            json!({ "count": 1, "actors": {}, "actorsComplete": true }),
            json!({ "count": 3, "actors": {}, "actorsComplete": true }),
            json!({ "count": null, "actors": {}, "actorsComplete": true }),
            json!({ "count": 0, "actors": {}, "actorsComplete": true, "extra": true }),
            json!({ "count": 0, "actors": null, "actorsComplete": true }),
            json!({ "count": 0, "actors": { "unscoped": { "isBot": false, "receipt": null } }, "actorsComplete": false }),
            json!({ "count": 0, "actors": { "teams:u": { "isBot": "false", "receipt": null } }, "actorsComplete": false }),
            json!({ "count": 0, "actors": { "teams:u": { "isBot": false, "receipt": 42 } }, "actorsComplete": false }),
            json!({ "count": 0, "actors": { "teams:u": { "isBot": false, "receipt": null, "extra": true } }, "actorsComplete": false }),
        ] {
            let mut meta = valid.clone();
            meta["reactions"]["unicode:👍"] = group.clone();
            assert!(current_meta(&meta).is_err(), "{} must be rejected", group);
        }
    }

    #[test]
    fn timestamps_must_be_canonical_calendar_instants() {
        let base = &fixture()["event"]["meta"];
        for stamp in [
            "zzzz",
            "2026-02-30T12:00:00.000001Z",
            "2026-10-17T24:00:00.000001Z",
            "0000-01-01T00:00:00.000001Z",
            "2026-10-17T12:00:00.001Z",
        ] {
            let mut meta = base.clone();
            meta["reactionUpdatedAt"] = json!(stamp);
            assert!(current_meta(&meta).is_err(), "{stamp} must be rejected");
        }
        let mut meta = base.clone();
        meta["reactionUpdatedAt"] = json!("2028-02-29T23:59:59.999999Z");
        assert!(current_meta(&meta).is_ok());
    }

    #[test]
    fn closed_top_level_shape_without_unknown_keys() {
        let base = &fixture()["event"]["meta"];
        for meta in [
            Value::Null,
            json!({ "reactions": null, "reactionSupport": "supported", "reactionsComplete": false }),
            json!({ "reactions": {}, "reactionSupport": "unsupported", "reactionsComplete": true }),
            json!({ "reactions": {}, "reactionSupport": "shaky", "reactionsComplete": false }),
        ] {
            assert!(current_meta(&meta).is_err(), "{} must be rejected", meta);
        }
        let mut meta = base.clone();
        meta["extra"] = json!(true);
        assert!(current_meta(&meta).is_err());
    }

    #[test]
    fn legacy_arrays_normalize_only_at_the_read_boundary() {
        let legacy = json!({
            "reactions": [
                { "reaction": { "kind": "custom", "value": "teams:heart" }, "count": null,
                  "actors": [ { "actor": { "id": "teams:user", "isBot": false }, "receipt": null } ],
                  "actorsComplete": false }
            ],
            "reactionSupport": "supported",
            "reactionsComplete": false,
        });
        // Live frames never accept the array shape.
        assert!(current_meta(&legacy).is_err());
        let meta = session_message_meta_from_wire(&legacy, true).unwrap();
        let group = &meta.reactions["custom:teams:heart"];
        assert_eq!(group.count, None);
        assert!(!group.actors_complete);
        assert_eq!(
            group.actors["teams:user"],
            SessionReactionActor {
                is_bot: false,
                receipt: None
            }
        );
        assert_eq!(meta.reaction_updated_at, None);
        // Duplicate keys/actors and unknown members stay rejected under legacy.
        let first_group = json!({
            "reaction": {"kind": "custom", "value": "teams:heart"}, "count": null,
            "actors": [], "actorsComplete": false,
        });
        let second_group = json!({
            "reaction": {"kind": "custom", "value": "teams:heart"}, "count": null,
            "actors": [
                {"actor": {"id": "teams:user", "isBot": false}, "receipt": null},
            ],
            "actorsComplete": false,
        });
        let with_duplicate = json!({
            "reactions": [first_group, second_group],
            "reactionSupport": "supported", "reactionsComplete": false,
        });
        assert!(session_message_meta_from_wire(&with_duplicate, true).is_err());
        let duplicate_actor = json!({
            "reactions": [
                { "reaction": { "kind": "custom", "value": "teams:heart" }, "count": null,
                  "actors": [
                    { "actor": { "id": "teams:user", "isBot": false }, "receipt": null },
                    { "actor": { "id": "teams:user", "isBot": true }, "receipt": null },
                  ],
                  "actorsComplete": false }
            ],
            "reactionSupport": "supported",
            "reactionsComplete": false,
        });
        assert!(session_message_meta_from_wire(&duplicate_actor, true).is_err());
    }

    #[test]
    fn freshness_compares_six_digit_stamps_as_strings() {
        let fixture = fixture();
        let first = current_meta(&fixture["row"]["meta"]).unwrap();
        let newer = current_meta(&fixture["event"]["meta"]).unwrap();
        assert_eq!(
            newer_session_message_meta(Some(&first), Some(&newer)).cloned(),
            Some(newer.clone())
        );
        assert_eq!(
            newer_session_message_meta(Some(&newer), Some(&first)).cloned(),
            Some(newer.clone())
        );
        // Equal timestamps preserve the current snapshot.
        let copy = current_meta(&fixture["event"]["meta"]).unwrap();
        assert_eq!(
            newer_session_message_meta(Some(&newer), Some(&copy)).cloned(),
            Some(newer)
        );
    }

    #[test]
    fn confirmed_operations_apply_snapshots_without_per_operation_fetches() {
        let fixture = fixture();
        // Platform history row as the REST boundary parses it (legacy reads).
        let row: SessionMessage = serde_json::from_value(fixture["row"].clone()).unwrap();
        assert_eq!(
            row.meta.as_ref().unwrap().reaction_updated_at.as_deref(),
            Some("2026-10-17T12:00:00.000001Z")
        );
        let op_event = fixture["event"].clone();

        // Parse helpers through the same wire the deployment stream delivers.
        let op = |session_id: &str, kind: &str, meta: Value| {
            let mut frame = op_event.clone();
            frame["session_id"] = json!(session_id);
            frame["type"] = json!(kind);
            frame["meta"] = meta;
            let event = crate::deployment_event_from_wire(&frame).unwrap().unwrap();
            match event {
                crate::DeploymentEvent::AddReaction(op) => {
                    SessionReactionDelivery::Operation(Box::new(op))
                }
                crate::DeploymentEvent::RemoveReaction(op) => {
                    SessionReactionDelivery::Operation(Box::new(op))
                }
                crate::DeploymentEvent::ReactionTick(tick) => {
                    SessionReactionDelivery::Tick(Box::new(tick))
                }
                other => panic!("unexpected wire event {other:?}"),
            }
        };

        let mut rows = vec![row];
        // addReaction stamp .000002 over row stamp .000001 applies.
        rows = apply_session_reaction_operation(
            &rows,
            &op("session-1", "addReaction", fixture["event"]["meta"].clone()),
        );
        assert_eq!(
            rows[0].meta.as_ref().unwrap(),
            &current_meta(&fixture["event"]["meta"]).unwrap()
        );

        // The same delivery again keeps the current snapshot.
        let reapplied = apply_session_reaction_operation(
            &rows,
            &op("session-1", "addReaction", fixture["event"]["meta"].clone()),
        );
        assert_eq!(reapplied, rows);

        // Unrelated sessions never touch this row set.
        let untouched = apply_session_reaction_operation(
            &rows,
            &op(
                "other-session",
                "addReaction",
                fixture["event"]["meta"].clone(),
            ),
        );
        assert_eq!(untouched, rows);

        // A newer removeReaction snapshot replaces, emptying the groups.
        let removed_meta = json!({
            "reactions": {},
            "reactionSupport": "supported",
            "reactionsComplete": false,
            "reactionUpdatedAt": "2026-10-17T12:00:00.000003Z",
        });
        rows = apply_session_reaction_operation(
            &rows,
            &op("session-1", "removeReaction", removed_meta),
        );
        assert!(rows[0].meta.as_ref().unwrap().reactions.is_empty());

        // A staler addReaction is retained-unchanged next to the removal.
        let stale = apply_session_reaction_operation(
            &rows,
            &op("session-1", "addReaction", fixture["event"]["meta"].clone()),
        );
        assert_eq!(stale, rows);

        // A tick addressed by session+message only (no seq anchor) applies.
        let mut tick_meta = fixture["event"]["meta"].clone();
        tick_meta["reactionUpdatedAt"] = json!("2026-10-17T12:00:00.000004Z");
        rows = apply_session_reaction_operation(&rows, &op("session-1", "roomReaction", tick_meta));
        assert_eq!(
            rows[0].meta.as_ref().unwrap().reactions["unicode:👍"].count,
            Some(2)
        );
    }
}
