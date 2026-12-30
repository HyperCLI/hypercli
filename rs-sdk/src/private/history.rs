//! Durable history authentication. Preserve one reader across pages of
//! the same epoch to reject duplicated messages, positions and nonces.
use super::{
    b64,
    ops::{self, SessionContext},
    registry::Audit,
    EpochKey, Error, IdentityHalf, LegRecord, Result, LEG_META_KEY,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};

/// The only plaintext private updates are mode, configuration and bare activity.
/// Check the exact shape before parsing the timestamp. Native metadata is content.
pub fn is_bookkeeping_update(update: &Value) -> bool {
    if update.get("enc").is_some() {
        return false;
    }
    match update["sessionUpdate"].as_str() {
        Some("config_option_update" | "current_mode_update") => true,
        Some("session_info_update") if update.as_object().is_some_and(|o| o.len() == 2) => {
            update["updatedAt"].as_str().is_some_and(|stamp| {
                // Chrono also permits year zero, leap seconds, spaces and Unicode minus.
                stamp.is_ascii()
                    && !stamp.starts_with("0000")
                    && matches!(stamp.get(10..11), Some("T" | "t"))
                    && stamp.get(17..19) != Some("60")
                    && chrono::DateTime::parse_from_rfc3339(stamp).is_ok()
            })
        }
        _ => false,
    }
}

pub struct Reader<'a> {
    key: &'a EpochKey,
    context: &'a SessionContext,
    audit: &'a Audit,
    sequences: HashSet<u64>,
    positions: HashSet<(String, u64)>,
    nonces: HashSet<(String, String)>,
    publications: HashSet<String>,
}

fn invalid() -> Error {
    Error::Invalid("Private message could not be authenticated".into())
}

fn row_epoch(row: &crate::SessionMessage, id: uuid::Uuid, current: u32) -> Result<u32> {
    let epoch = match row.acp["_meta"].get(LEG_META_KEY) {
        None => current,
        Some(leg) => serde_json::from_value::<LegRecord>(leg.clone())?.epoch,
    };
    if row.session_id != id.to_string() || epoch == 0 || epoch > current {
        return Err(invalid());
    }
    Ok(epoch)
}

/// Determine which prior bags a single retained page needs. This is only
/// lookup planning; `open_epochs` authenticates the records before display.
pub fn prior_epochs(
    page: &crate::SessionMessagePage,
    id: uuid::Uuid,
    current: u32,
) -> Result<BTreeSet<u32>> {
    crate::private::bag::check_epoch(current)?;
    let mut epochs = BTreeSet::new();
    for row in &page.page.items {
        let epoch = row_epoch(row, id, current)?;
        if epoch != current {
            epochs.insert(epoch);
        }
    }
    Ok(epochs)
}

/// Open a complete page with independently authenticated per-epoch readers.
/// Sequence numbers and publication identities remain session-wide.
pub fn open_epochs(
    page: &crate::SessionMessagePage,
    id: uuid::Uuid,
    current: u32,
    readers: &mut BTreeMap<u32, Reader<'_>>,
) -> Result<BTreeMap<u64, Value>> {
    crate::private::bag::check_epoch(current)?;
    let mut seen = HashSet::new();
    let mut pubs = HashSet::new();
    let mut result = BTreeMap::new();
    for row in &page.page.items {
        if !seen.insert(row.seq) {
            return Err(invalid());
        }
        let epoch = row_epoch(row, id, current)?;
        let reader=readers.get_mut(&epoch).ok_or_else(||Error::Invalid(format!("Missing authenticated history key for epoch {epoch}; supply the corresponding prior keybag")))?;
        if reader.context.session_uuid != *id.as_bytes() || reader.context.epoch != epoch {
            return Err(invalid());
        }
        if row.acp["type"] == "attachment"
            && (row.participant_id.as_deref() != row.acp["agentId"].as_str()
                || !pubs.insert(row.acp["id"].as_str().ok_or_else(invalid)?))
        {
            return Err(invalid());
        }
        if let Some(content) =
            reader.open_for_participant(row.seq, &row.acp, row.participant_id.as_deref())?
        {
            result.insert(row.seq, content);
        }
    }
    Ok(result)
}

impl<'a> Reader<'a> {
    pub fn new(key: &'a EpochKey, context: &'a SessionContext, audit: &'a Audit) -> Self {
        Self {
            key,
            context,
            audit,
            sequences: HashSet::new(),
            positions: HashSet::new(),
            nonces: HashSet::new(),
            publications: HashSet::new(),
        }
    }

    pub fn page(&mut self, page: &crate::SessionMessagePage) -> Result<BTreeMap<u64, Value>> {
        let mut result = BTreeMap::new();
        for row in &page.page.items {
            if row.acp["type"] == "attachment"
                && (row.session_id != self.context.wire_session_id
                    || row.participant_id.as_deref() != row.acp["agentId"].as_str())
            {
                return Err(invalid());
            }
            if let Some(content) =
                self.open_for_participant(row.seq, &row.acp, row.participant_id.as_deref())?
            {
                result.insert(row.seq, content);
            }
        }
        Ok(result)
    }

    /// Bookkeeping has no encrypted content. Content without its required
    /// leg, or a signed class without its signature, is an error.
    pub fn open(&mut self, seq: u64, frame: &Value) -> Result<Option<Value>> {
        self.open_for_participant(seq, frame, None)
    }

    pub fn open_for_participant(
        &mut self,
        seq: u64,
        frame: &Value,
        participant: Option<&str>,
    ) -> Result<Option<Value>> {
        if self.sequences.contains(&seq) {
            return Err(Error::Replay);
        }
        let params = &frame["params"];
        let update = &params["update"];
        let user = frame["type"] == "user_message";
        let attachment = frame["type"] == "attachment";
        let Some(meta) = frame["_meta"].get(LEG_META_KEY) else {
            if user
                || attachment
                || frame.get("enc").is_some()
                || (frame["type"] == "session/update" && !is_bookkeeping_update(update))
                || update.get("enc").is_some()
                || params["_meta"].get(LEG_META_KEY).is_some()
            {
                return Err(invalid());
            }
            self.sequences.insert(seq);
            return Ok(None);
        };
        let leg: LegRecord = serde_json::from_value(meta.clone())?;
        if (!attachment && params["sessionId"] != self.context.wire_session_id)
            || leg.epoch != self.context.epoch
        {
            return Err(invalid());
        }
        let position = (leg.sender.clone(), leg.idx);
        let nonce = (leg.sender.clone(), leg.n.clone());
        if self.positions.contains(&position) || self.nonces.contains(&nonce) {
            return Err(Error::Replay);
        }
        if attachment {
            let opened = super::attachment::open(self.key, self.context, self.audit, frame)?;
            if !self
                .publications
                .insert(frame["id"].as_str().ok_or_else(invalid)?.to_owned())
            {
                return Err(Error::Replay);
            }
            self.sequences.insert(seq);
            self.positions.insert(position);
            self.nonces.insert(nonce);
            return Ok(Some(opened));
        }
        let encoded = if user {
            let prompt = params["prompt"].as_array().ok_or_else(invalid)?;
            if prompt.len() != 1
                || prompt[0]["type"] != "text"
                || &params["_meta"][LEG_META_KEY] != meta
                || frame.get("blocks").is_some()
                || frame.get("text").is_some()
            {
                return Err(invalid());
            }
            &prompt[0]["text"]
        } else if frame["type"] == "session/update" {
            &update["enc"]
        } else {
            return Err(invalid());
        };
        let content = open_content_for_participant(
            self.key,
            self.context,
            self.audit,
            &leg,
            encoded.as_str().ok_or_else(invalid)?,
            (!user).then_some(update),
            participant,
        )?;
        self.sequences.insert(seq);
        self.positions.insert(position);
        self.nonces.insert(nonce);
        Ok(Some(content))
    }
}

/// Open a durable prompt (`None`) or final (`Some(visible_update)`).
/// Only reserved backend records use the unsigned class here.
pub fn open_content(
    key: &EpochKey,
    context: &SessionContext,
    audit: &Audit,
    leg: &LegRecord,
    encoded: &str,
    update: Option<&Value>,
) -> Result<Value> {
    open_content_for_participant(key, context, audit, leg, encoded, update, None)
}

pub fn open_content_for_participant(
    key: &EpochKey,
    context: &SessionContext,
    audit: &Audit,
    leg: &LegRecord,
    encoded: &str,
    update: Option<&Value>,
    participant: Option<&str>,
) -> Result<Value> {
    if leg.epoch != context.epoch {
        return Err(Error::Fenced);
    }
    let cipher = b64::decode(encoded)?;
    let identity = update.map(IdentityHalf::from_update).unwrap_or_default();
    let (bytes, status) = if update.is_some() && leg.sender == "backend0" {
        (
            ops::decrypt_delta(key, context, leg, identity.clone(), &cipher)?,
            "unsigned",
        )
    } else {
        let agent = participant.filter(|id| {
            update.is_some()
                && identity
                    .agent_id
                    .as_deref()
                    .is_none_or(|visible| visible == *id)
        });
        let (pk, status) = audit.history_signer(&leg.sender, agent)?;
        let bytes = if update.is_none() {
            ops::decrypt_user_turn(key, context, leg, identity.clone(), &cipher, &pk)?
        } else {
            ops::decrypt_item_final(key, context, leg, identity.clone(), &cipher, &pk)?
        };
        (bytes, status)
    };
    let content: Value = serde_json::from_slice(&bytes)?;
    if (update.is_none() && !content.is_array())
        || (update.is_some()
            && (!content.is_object() || IdentityHalf::from_update(&content) != identity))
    {
        return Err(invalid());
    }
    Ok(json!({"signature":status,"content":content}))
}
