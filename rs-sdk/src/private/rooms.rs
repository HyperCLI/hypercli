//! Device-authorized private Room setup. Each session gets a new epoch key.
use super::{
    b64,
    keys::KeySetPrivate,
    registry::Audit,
    session::{Change, Keybag, PreparedWrite},
    sign, EpochKey, Error, PinnedView, Result,
};
use crate::RoomsClient;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use uuid::Uuid;

mod follow;
mod messages;
pub use follow::RoomFollow;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Unavailable {
    RotationRequired,
    KeybagUnavailable,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoomSession {
    pub room: Uuid,
    pub session: Uuid,
    pub agent: Option<Uuid>,
    pub epoch: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<Unavailable>,
}

pub struct PrivateRooms<'a> {
    holder: &'a KeySetPrivate,
    audit: &'a Audit,
    saved: &'a PinnedView,
}

fn invalid() -> Error {
    Error::Invalid("Invalid private Room response; outcome unknown".into())
}

impl<'a> PrivateRooms<'a> {
    /// Account-authorized recovery has no predecessor read and grants no
    /// general Room handle. Backend checks the signer and required fence.
    #[allow(clippy::too_many_arguments)]
    pub async fn recover(
        holder: &'a KeySetPrivate,
        audit: &'a Audit,
        saved: &'a PinnedView,
        rooms: &RoomsClient<'_>,
        room: Uuid,
        session: Uuid,
        epoch: u32,
        agents: &[(Uuid, &str)],
        devices: &[Uuid],
    ) -> Result<Value> {
        let public = holder.public();
        if audit.active(&public.sig_kid)?.public != public || !(1..=16).contains(&agents.len()) {
            return Err(Error::RefusedKeySet);
        }
        let client = Self {
            holder,
            audit,
            saved,
        };
        let mut recipients = vec![public.clone()];
        for id in devices {
            let row = audit
                .key_sets
                .iter()
                .find(|r| r.key_set_id == *id)
                .ok_or(Error::RefusedKeySet)?;
            audit.room_device(&row.public.sig_kid)?;
            if !saved.accepts(&row.public.sig_kid)
                && !audit.pairing_admissions.iter().any(|edge| {
                    !edge.consumed_at.is_null() && edge.verify(&public, &row.public).is_ok()
                })
            {
                return Err(Error::UnrecognizedWrap);
            }
            recipients.push(row.public.clone());
        }
        for (agent, kid) in agents {
            recipients.push(audit.agent_recipient(*agent, kid)?.public.clone());
        }
        let write = PreparedWrite::room_successor(session, epoch, holder, &recipients)?;
        let result = client
            .call(
                rooms,
                "recoverPrivateRoomSession",
                json!({
                    "room":room,"session":session,"epoch":epoch,"bag":write.body()
                }),
            )
            .await?;
        confirm(&write, &result["receipt"])?;
        let bag = Keybag::parse(session, &result["bag"])?;
        let [own] = bag.stanzas() else {
            return Err(invalid());
        };
        if bag.epoch() != write.epoch()
            || own.wrapped_by != public.sig_kid
            || own.recipient_kid != public.wrap_kid
            || result["bag"]["enc_pk"] != result["receipt"]["enc_pk"]
        {
            return Err(invalid());
        }
        let (signer, _) = audit.signer(&public.sig_kid)?;
        super::bag::verify_stanza(own, &signer, session.as_bytes(), bag.epoch())?;
        let sk = super::bag::unwrap_session_key(own, holder, session.as_bytes(), bag.epoch())?;
        super::ops::confirm_epoch_key(
            &sk,
            &super::bag::served_epoch_pk(&result["bag"]).ok_or_else(invalid)?,
        )?;
        Ok(json!({"room":room,"session":session,"epoch":bag.epoch(),"verified":true}))
    }

    pub fn new(holder: &'a KeySetPrivate, audit: &'a Audit, saved: &'a PinnedView) -> Result<Self> {
        audit.resolve(holder, saved, None, None)?;
        audit.room_device(&holder.public().sig_kid).map_err(|_| {
            Error::Invalid("Private Room admission required: use an admitted CLI".into())
        })?;
        Ok(Self {
            holder,
            audit,
            saved,
        })
    }

    async fn call(&self, rooms: &RoomsClient<'_>, op: &str, params: Value) -> Result<Value> {
        let recipient = self.holder.public().wrap_kid;
        let stamp = chrono::Utc::now().timestamp();
        let payload = params.to_string();
        let msg = format!(
            "hypercli/private-room/v1\n{op}\n{}\n{}\n{recipient}\n{stamp}\n{payload}",
            self.audit.account,
            self.audit.generation()?.uid
        );
        let signature = sign::sign(&self.holder.signing_key(), msg.as_bytes());
        rooms
            .command(
                op,
                json!({"body":{"recipient":recipient,"issued_at":stamp,
            "payload":payload,"signature":b64::encode(&signature)}}),
            )
            .await
            .map_err(|e| match e {
                crate::HyperCliError::RoomStatus { status, detail } if status.is_client_error() => {
                    let reason = match detail.as_str() {
                        Some("private_room_rotation_required") => {
                            "rotation required; rotate this session"
                        }
                        Some("private_room_stale_epoch") => return Error::StaleRoomEpoch,
                        Some("private_room_history_unavailable") => {
                            "history unavailable for this epoch"
                        }
                        _ => "check Room admission and session access",
                    };
                    Error::Invalid(format!("Private Room request refused ({status}): {reason}"))
                }
                _ => invalid(),
            })
    }

    /// Fetch one addressed wrap, verify its signer and confirm the epoch public key locally.
    pub async fn fetch(
        &self,
        rooms: &RoomsClient<'_>,
        room: Uuid,
        session: Uuid,
        epoch: u32,
    ) -> Result<EpochKey> {
        let value = self
            .call(
                rooms,
                "fetchPrivateRoomBag",
                json!({
                    "room":room,"session":session,"epoch":epoch
                }),
            )
            .await?;
        let bag = Keybag::parse(session, &value)?;
        if epoch == 0 || bag.epoch() != epoch || bag.stanzas().len() != 1 {
            return Err(invalid());
        }
        let pins = self.audit.room_wrap_pins(
            &self.holder.public(),
            self.saved,
            &bag.stanzas()[0].wrapped_by,
        )?;
        bag.unlock(self.holder, &pins, self.audit)
    }

    /// Metadata only. A shared entry never implies access to another session.
    pub async fn list(&self, rooms: &RoomsClient<'_>) -> Result<Vec<RoomSession>> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Page {
            items: Vec<RoomSession>,
            cursor: Value,
        }
        let mut entries = Vec::new();
        let mut cursor = None::<Uuid>;
        loop {
            let page: Page = serde_json::from_value(
                self.call(rooms, "listPrivateRoomSessions", json!({"cursor":cursor}))
                    .await?,
            )?;
            let next: Option<Uuid> = serde_json::from_value(page.cursor)?;
            if page.items.len() > 16
                || next.is_some_and(|id| {
                    page.items.len() != 16 || page.items.last().map(|r| r.session) != Some(id)
                })
            {
                return Err(invalid());
            }
            for item in page.items {
                if item.room.is_nil()
                    || item.session.is_nil()
                    || item.epoch == 0
                    || Some(item.session) <= cursor
                    || next.is_some_and(|id| item.session > id)
                {
                    return Err(invalid());
                }
                cursor = Some(item.session);
                entries.push(item);
            }
            if next.is_none() {
                return Ok(entries);
            }
            cursor = next;
        }
    }

    /// Additional explicitly selected paired CLIs receive all sessions.
    /// Each approved hosted agent receives the shared and its own session only.
    pub async fn create(
        &self,
        rooms: &RoomsClient<'_>,
        agents: &[(Uuid, &str)],
        devices: &[Uuid],
    ) -> Result<Vec<RoomSession>> {
        if !(1..=16).contains(&agents.len())
            || agents
                .iter()
                .map(|(id, _)| id)
                .collect::<HashSet<_>>()
                .len()
                != agents.len()
        {
            return Err(Error::Invalid(
                "Expected 1–16 distinct hosted agents".into(),
            ));
        }
        let targets = self.targets(devices)?;
        let prepare = |selected: &[(Uuid, &str)]| {
            let id = Uuid::new_v4();
            Keybag::parse(
                id,
                &json!({"state":"key_missing","sessionId":id,"enc_v":2,"epoch":1,"stanzas":[]}),
            )?
            .prepare_with_agents(
                self.holder,
                self.saved,
                self.audit,
                Change::First,
                &targets,
                selected,
                0,
            )
        };
        let shared = prepare(agents)?;
        let mut payload =
            json!({"shared":{"session":shared.session_id(),"bag":shared.body()},"agents":[]});
        let mut writes = vec![(None, shared)];
        for pair in agents {
            let write = prepare(std::slice::from_ref(pair))?;
            payload["agents"].as_array_mut().unwrap().push(json!({
                "agent":pair.0,"session":write.session_id(),"bag":write.body()
            }));
            writes.push((Some(pair.0), write));
        }
        let response = self.call(rooms, "createPrivateRoom", payload).await?;
        let room: Uuid = serde_json::from_value(response["room"].clone())?;
        let receipts = response["receipts"].as_array().ok_or_else(invalid)?;
        if room.is_nil() || receipts.len() != writes.len() {
            return Err(invalid());
        }
        for ((_, write), receipt) in writes.iter().zip(receipts) {
            confirm(write, receipt)?;
        }
        let mut sessions = Vec::new();
        for (agent, write) in writes {
            let session = write.session_id();
            let epoch = write.epoch();
            let key = self.fetch(rooms, room, session, epoch).await?;
            if write.preview()["enc_pk"] != b64::encode(&key.pk()) {
                return Err(invalid());
            }
            sessions.push(RoomSession {
                room,
                session,
                agent,
                epoch,
                unavailable: None,
            });
        }
        Ok(sessions)
    }

    fn targets(&self, devices: &[Uuid]) -> Result<Vec<super::keys::KeySetPublic>> {
        let pins = self.audit.resolve(self.holder, self.saved, None, None)?;
        let mut targets = vec![self.holder.public()];
        for id in devices {
            let row = self
                .audit
                .key_sets
                .iter()
                .find(|r| r.key_set_id == *id)
                .ok_or(Error::RefusedKeySet)?;
            self.audit.room_device(&row.public.sig_kid)?;
            if !pins.accepts(&row.public.sig_kid) {
                return Err(Error::RefusedKeySet);
            }
            targets.push(row.public.clone());
        }
        Ok(targets)
    }

    /// Rotate exactly one session, retaining only explicitly selected recipients and this holder.
    pub async fn rotate(
        &self,
        rooms: &RoomsClient<'_>,
        room: Uuid,
        session: Uuid,
        epoch: u32,
        agents: &[(Uuid, &str)],
        devices: &[Uuid],
    ) -> Result<Value> {
        if epoch == 0 || epoch >= i32::MAX as u32 || !(1..=16).contains(&agents.len()) {
            return Err(Error::Fenced);
        }
        let targets = self.targets(devices)?;
        let mut payload = json!({"room":room,"session":session,"epoch":epoch});
        let bag = Keybag::parse(
            session,
            &self
                .call(rooms, "preparePrivateRoomRotation", payload.clone())
                .await?,
        )?;
        if bag.epoch() != epoch || bag.stanzas().len() != 1 {
            return Err(invalid());
        }
        let pins = self.audit.room_wrap_pins(
            &self.holder.public(),
            self.saved,
            &bag.stanzas()[0].wrapped_by,
        )?;
        let write = bag.prepare_with_agents(
            self.holder,
            &pins,
            self.audit,
            Change::Rotate,
            &targets,
            agents,
            0,
        )?;
        payload["bag"] = write.body();
        let receipt = self
            .call(rooms, "rotatePrivateRoomSession", payload)
            .await?;
        confirm(&write, &receipt)?;
        let key = self.fetch(rooms, room, session, epoch + 1).await?;
        if receipt["enc_pk"] != b64::encode(&key.pk()) {
            return Err(invalid());
        }
        Ok(json!({"room":room,"session":session,"epoch":epoch+1,"verified":true}))
    }
}

fn confirm(write: &PreparedWrite, receipt: &Value) -> Result<()> {
    let preview = write.preview();
    let mut signatures: Vec<_> = preview["stanzas"]
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|r| r["sig"].as_str().ok_or_else(invalid))
        .collect::<Result<_>>()?;
    signatures.sort_unstable();
    if *receipt
        != json!({"sessionId":write.session_id(),"epoch":write.epoch(),
        "enc_pk":preview["enc_pk"],"accepted":signatures,"complete":true})
    {
        return Err(invalid());
    }
    Ok(())
}
