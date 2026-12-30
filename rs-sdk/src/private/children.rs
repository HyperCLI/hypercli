//! Retained private DM child evidence. A roster and a single child's history
//! are separate signed requests; neither opens a native observer.
use super::{
    b64,
    history::open_content_for_participant,
    keys::KeySetPrivate,
    ops::SessionContext,
    receiver::RECORD_BUDGET,
    registry::{Audit, Registry},
    sign, EpochKey, Error, LegRecord, Result, LEG_META_KEY,
};
use reqwest::Method;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use uuid::Uuid;

const KIND: &str = "privateChildProjection";
const LIMIT: usize = 16;

fn invalid() -> Error {
    Error::Invalid("Invalid private child history".into())
}

fn exact(value: &Value, fields: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|obj| obj.len() == fields.len() && fields.iter().all(|k| obj.contains_key(*k)))
}

fn child_id(value: &Value) -> Result<Uuid> {
    let text = value.as_str().ok_or_else(invalid)?;
    Uuid::parse_str(text)
        .ok()
        .filter(|id| {
            id.to_string() == text
                && id.get_version_num() == 8
                && id.get_variant() == uuid::Variant::RFC4122
        })
        .ok_or_else(invalid)
}

/// Keep one selection across refreshes. Only fingerprints survive a read.
pub struct ChildHistory {
    session: Uuid,
    agent: Uuid,
    selected: Option<Uuid>,
    previous: BTreeMap<u64, [u8; 32]>,
    epoch: u32,
}

struct Row {
    seq: u64,
    epoch: u32,
    sealed: Option<(LegRecord, Value)>,
}

/// An untrusted page traversal. No displayable content until `open` succeeds.
pub struct PendingChildren<'a> {
    view: &'a mut ChildHistory,
    rows: Vec<Row>,
    fingerprints: BTreeMap<u64, [u8; 32]>,
    current: u32,
}

impl ChildHistory {
    pub fn new(session: Uuid, agent: Uuid, selected: Option<Uuid>) -> Result<Self> {
        if session.is_nil() || agent.is_nil() {
            return Err(invalid());
        }
        if let Some(id) = selected {
            child_id(&json!(id))?;
        }
        Ok(Self {
            session,
            agent,
            selected,
            previous: BTreeMap::new(),
            epoch: 0,
        })
    }

    fn request(&self, holder: &KeySetPrivate, current: u32, before: Option<u64>) -> Value {
        let recipient = holder.public().wrap_kid;
        let child = self
            .selected
            .map(|id| id.to_string())
            .unwrap_or_else(|| "-".into());
        let stamp = chrono::Utc::now().timestamp();
        let message = format!("hypercli/private-child-read/v1\n{}\n{recipient}\n{current}\n{child}\n{}\n{LIMIT}\n{stamp}",
            self.session, before.unwrap_or(0));
        let signature = sign::sign(&holder.signing_key(), message.as_bytes());
        json!({"recipient":recipient,"epoch":current,"child_id":self.selected,
               "before":before,"limit":LIMIT,"issued_at":stamp,"signature":b64::encode(&signature)})
    }

    /// Fetch only the requested scope. The current bag must be unlocked by
    /// the device first; a previous successful fetch conveys no authority.
    pub fn fetch(
        &mut self,
        api: &Registry,
        holder: &KeySetPrivate,
        current: u32,
    ) -> Result<PendingChildren<'_>> {
        let path = format!("/sessions/{}/private-children/read", self.session);
        self.traverse(current, |view, before| {
            api.send(
                Method::POST,
                &path,
                Some(view.request(holder, current, before)),
            )
        })
    }

    pub(super) fn traverse(
        &mut self,
        current: u32,
        mut page_for: impl FnMut(&Self, Option<u64>) -> Result<Value>,
    ) -> Result<PendingChildren<'_>> {
        crate::private::bag::check_epoch(current)?;
        if current < self.epoch {
            return Err(Error::Fenced);
        }
        let mut rows = Vec::new();
        let mut fingerprints = BTreeMap::new();
        let mut before = None;
        let mut upper_epoch = current;
        let previous_max = self.previous.keys().next_back().copied().unwrap_or(0);
        let mut positions = HashSet::new();
        let mut nonces = HashSet::new();
        let mut bytes = 0usize;
        loop {
            let page = page_for(self, before)?;
            let items = page["items"].as_array().ok_or_else(invalid)?;
            if !exact(&page, &["items", "next_before"])
                || items.len() > LIMIT
                || (items.is_empty() && (before.is_some() || !page["next_before"].is_null()))
            {
                return Err(invalid());
            }
            for item in items {
                let seq = item["seq"]
                    .as_u64()
                    .filter(|n| *n > 0 && *n <= i64::MAX as u64)
                    .ok_or_else(invalid)?;
                let epoch = item["epoch"]
                    .as_u64()
                    .filter(|e| *e > 0 && *e <= current as u64)
                    .ok_or_else(invalid)? as u32;
                if before.is_some_and(|upper| seq >= upper) || epoch > upper_epoch {
                    return Err(Error::Replay);
                }
                // Filtered sequences can be sparse, but a completed read fixes
                // every position through its maximum, including absent rows.
                if seq <= previous_max {
                    if !self.previous.contains_key(&seq) {
                        return Err(Error::Replay);
                    }
                } else if epoch < self.epoch {
                    return Err(Error::Replay);
                }
                before = Some(seq);
                upper_epoch = epoch;
                let encoded = serde_json::to_vec(item)?;
                bytes += encoded.len();
                if bytes > 64 * 1024 * 1024 || rows.len() >= 65536 {
                    return Err(Error::Invalid("Private child history exceeds the bounded read window; coverage unavailable".into()));
                }
                let digest: [u8; 32] = Sha256::digest(encoded).into();
                fingerprints.insert(seq, digest);
                let sealed = if exact(item, &["seq", "epoch", "unavailable"])
                    && item["unavailable"] == true
                    && epoch < current
                {
                    None
                } else {
                    if !exact(item, &["seq", "epoch", "projection"]) {
                        return Err(invalid());
                    }
                    let frame = &item["projection"];
                    let id = child_id(&frame["childId"])?;
                    if !exact(
                        frame,
                        &["type", "sessionId", "childId", "scope", "update", "_meta"],
                    ) || frame["type"] != KIND
                        || frame["sessionId"] != self.session.to_string()
                        || self.selected.is_some_and(|expected| id != expected)
                        || frame["scope"]
                            != if self.selected.is_some() {
                                "history"
                            } else {
                                "roster"
                            }
                        || !exact(&frame["update"], &["agentId", "enc"])
                        || frame["update"]["agentId"] != self.agent.to_string()
                        || !exact(&frame["_meta"], &[LEG_META_KEY])
                    {
                        return Err(invalid());
                    }
                    let leg: LegRecord =
                        serde_json::from_value(frame["_meta"][LEG_META_KEY].clone())?;
                    if leg.v != 2
                        || leg.epoch != epoch
                        || leg.idx >= RECORD_BUDGET
                        || leg.sender_bytes()?.len() != 32
                        || leg.nonce()? == [0; 24]
                        || !frame["update"]["enc"]
                            .as_str()
                            .is_some_and(|s| s.len() <= 700_000)
                    {
                        return Err(invalid());
                    }
                    if !positions.insert((epoch, leg.sender.clone(), leg.idx))
                        || !nonces.insert((epoch, leg.sender.clone(), leg.n.clone()))
                    {
                        return Err(Error::Replay);
                    }
                    Some((leg, frame.clone()))
                };
                rows.push(Row { seq, epoch, sealed });
            }
            if page["next_before"].is_null() {
                break;
            }
            if page["next_before"].as_u64() != before {
                return Err(invalid());
            }
        }
        if self
            .previous
            .iter()
            .any(|(s, d)| fingerprints.get(s) != Some(d))
        {
            return Err(Error::Replay);
        }
        Ok(PendingChildren {
            view: self,
            rows,
            fingerprints,
            current,
        })
    }
}

impl PendingChildren<'_> {
    pub fn prior_epochs(&self) -> BTreeSet<u32> {
        self.rows
            .iter()
            .filter(|r| r.sealed.is_some() && r.epoch < self.current)
            .map(|r| r.epoch)
            .collect()
    }

    /// Retained sequence is the only order asserted here. Multiple snapshots
    /// of a run do not establish native revisions, completion or a full cut.
    pub fn open(
        self,
        keys: &BTreeMap<u32, (EpochKey, SessionContext)>,
        audit: &Audit,
    ) -> Result<Value> {
        let mut items = Vec::new();
        let mut unavailable = Vec::new();
        let agent = self.view.agent.to_string();
        let session = self.view.session;
        let mut roster = HashSet::new();
        for row in self.rows {
            let Some((leg, frame)) = row.sealed else {
                unavailable.push(json!({"seq":row.seq,"epoch":row.epoch}));
                continue;
            };
            let (key, ctx) = keys.get(&row.epoch).ok_or_else(invalid)?;
            let signer = audit
                .key_sets
                .iter()
                .find(|r| r.public.sig_kid == leg.sender)
                .ok_or(Error::RefusedKeySet)?;
            if ctx.session_uuid != *session.as_bytes()
                || ctx.wire_session_id != session.to_string()
                || ctx.epoch != row.epoch
                || signer.kind != "agent"
                || signer.agent_id.as_deref() != Some(&agent)
                || signer.generation_uid != audit.generation()?.uid
                || (!signer.live() && row.epoch == self.current)
            {
                return Err(Error::RefusedKeySet);
            }
            let update = &frame["update"];
            let mut opened = open_content_for_participant(
                key,
                ctx,
                audit,
                &leg,
                update["enc"].as_str().ok_or_else(invalid)?,
                Some(update),
                Some(&agent),
            )?;
            let content = &opened["content"];
            validate(content, &frame)?;
            // A newer anonymous gap could supersede any older roster entry.
            // Still verify all rows and retain selected history across gaps.
            if self.view.selected.is_none()
                && (!unavailable.is_empty() || !roster.insert(child_id(&content["childId"])?))
            {
                continue;
            }
            opened["seq"] = json!(row.seq);
            opened["epoch"] = json!(row.epoch);
            items.push(opened);
        }
        items.reverse();
        unavailable.reverse();
        let coverage = if items.is_empty() {
            "unavailable"
        } else {
            "partial"
        };
        self.view.previous = self.fingerprints;
        self.view.epoch = self.current;
        Ok(
            json!({"sessionId":session,"childId":self.view.selected,"coverage":coverage,
            "items":items,"unavailable":unavailable}),
        )
    }
}

fn digest(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}

fn state(value: &Value) -> bool {
    matches!(
        value.as_str(),
        Some(
            "running"
                | "requires_action"
                | "idle"
                | "completed"
                | "interrupted"
                | "failed"
                | "unknown"
        )
    )
}

fn validate(body: &Value, frame: &Value) -> Result<()> {
    let roster = frame["scope"] == "roster";
    if !exact(
        body,
        &[
            "type",
            "v",
            "scope",
            "agentId",
            "childId",
            "launch",
            "state",
            "partial",
            if roster { "name" } else { "run" },
        ],
    ) || body["type"] != KIND
        || body["v"] != 1
        || body["scope"] != frame["scope"]
        || body["childId"] != frame["childId"]
        || !digest(&body["launch"])
        || !state(&body["state"])
        || !body["partial"].is_boolean()
    {
        return Err(invalid());
    }
    if roster {
        if !body["name"].is_null() && !body["name"].as_str().is_some_and(|v| v.len() <= 128) {
            return Err(invalid());
        }
        return Ok(());
    }
    let run = &body["run"];
    if !exact(run, &["id", "state", "items"]) || !digest(&run["id"]) || !state(&run["state"]) {
        return Err(invalid());
    }
    let mut ids = HashSet::new();
    for item in run["items"].as_array().ok_or_else(invalid)? {
        let text = &item["text"];
        if !exact(item, &["id", "kind", "state", "text"])
            || !digest(&item["id"])
            || !ids.insert(&item["id"])
            || !state(&item["state"])
            || !matches!(
                item["kind"].as_str(),
                Some("message" | "tool" | "command" | "file_change")
            )
            || !(text
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.len() <= 4096)
                || (text.is_null() && item["kind"] != "message"))
        {
            return Err(invalid());
        }
    }
    Ok(())
}
