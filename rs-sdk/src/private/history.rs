//! Durable history authentication. Preserve one reader across pages of
//! the same epoch to reject duplicated messages, positions and nonces.
use super::{
    b64,
    ops::{self, SessionContext},
    registry::Audit,
    EpochKey, Error, IdentityHalf, LegRecord, Result, LEG_META_KEY,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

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

/// Open a complete page with independently authenticated per-epoch readers.
/// Sequence numbers and publication identities remain session-wide.
pub fn open_epochs(
    page: &crate::SessionMessagePage,
    id: uuid::Uuid,
    current: u32,
    readers: &mut BTreeMap<u32, Reader<'_>>,
) -> Result<BTreeMap<u64, Value>> {
    let mut seen = HashSet::new();
    let mut pubs = HashSet::new();
    let mut result = BTreeMap::new();
    for row in &page.page.items {
        if row.session_id != id.to_string() || !seen.insert(row.seq) {
            return Err(invalid());
        }
        let epoch = match row.acp["_meta"].get(LEG_META_KEY) {
            None => current,
            Some(leg) => serde_json::from_value::<LegRecord>(leg.clone())?.epoch,
        };
        let reader=readers.get_mut(&epoch).ok_or_else(||Error::Invalid(format!("Missing authenticated history key for epoch {epoch}; supply the corresponding prior keybag")))?;
        if reader.context.session_uuid != *id.as_bytes()
            || epoch > current
            || reader.context.epoch != epoch
        {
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
            let bookkeeping = matches!(
                update["sessionUpdate"].as_str(),
                Some("config_option_update" | "current_mode_update")
            ) || (update["sessionUpdate"] == "session_info_update"
                && update["title"].is_null());
            if user
                || attachment
                || frame.get("enc").is_some()
                || (frame["type"] == "session/update" && !bookkeeping)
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
