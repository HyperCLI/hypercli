//! Validated v2 session envelopes and explicit recipient changes.
use super::{
    b64,
    bag::{self, Stanza},
    keys::{KeySetPrivate, KeySetPublic},
    ops::{self, SessionContext},
    registry::Audit,
    EpochKey, Error, PinnedView, Result,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use uuid::Uuid;

pub struct Keybag {
    id: Uuid,
    epoch: u32,
    pk: Option<[u8; 32]>,
    stanzas: Vec<Stanza>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Change {
    /// Publish the first epoch, explicitly including the creator.
    First,
    /// Add recipients without changing the existing epoch.
    Admit,
    /// Mint a new epoch for precisely the specified recipients.
    Rotate,
}

fn invalid() -> Error {
    Error::Invalid("Invalid session keybag".into())
}

impl Keybag {
    pub fn parse(id: Uuid, body: &Value) -> Result<Self> {
        if body["sessionId"] != id.to_string() || body["enc_v"] != 2 {
            return Err(invalid());
        }
        let epoch = bag::served_epoch(body).ok_or_else(invalid)?;
        let stanzas: Vec<Stanza> =
            serde_json::from_value(body["stanzas"].clone()).map_err(|_| invalid())?;
        let pk = match body.get("state") {
            None => Some(bag::served_epoch_pk(body).ok_or_else(invalid)?),
            Some(state)
                if state == "key_missing"
                    && stanzas.is_empty()
                    && epoch == 1
                    && body.get("enc_pk").is_none() =>
            {
                None
            }
            _ => return Err(invalid()),
        };
        let mut recipients = HashSet::new();
        for s in &stanzas {
            if !recipients.insert(&s.recipient_kid)
                || s.kem.is_empty()
                || s.enc.is_empty()
                || s.ct.is_empty()
                || s.sig.is_empty()
                || s.wrapped_by.is_empty()
                || s.recipient_kid.is_empty()
            {
                return Err(invalid());
            }
            if s.kem == bag::KEM_X25519 {
                s.parse_strict()?;
            }
        }
        Ok(Self {
            id,
            epoch,
            pk,
            stanzas,
        })
    }

    pub fn epoch(&self) -> u32 {
        self.epoch
    }
    pub fn public_key(&self) -> Option<[u8; 32]> {
        self.pk
    }
    pub fn stanzas(&self) -> &[Stanza] {
        &self.stanzas
    }
    pub fn context(&self) -> SessionContext {
        SessionContext {
            session_uuid: *self.id.as_bytes(),
            wire_session_id: self.id.to_string(),
            epoch: self.epoch,
        }
    }

    pub fn unlock(
        &self,
        holder: &KeySetPrivate,
        saved: &PinnedView,
        audit: &Audit,
    ) -> Result<EpochKey> {
        let public = holder.public();
        let pins = audit.resolve(holder, saved, None, None)?;
        let row = bag::first_for_recipient(&self.stanzas, &public.wrap_kid)
            .ok_or(Error::UnrecognizedWrap)?;
        if row.wrapped_by != public.sig_kid && !pins.accepts(&row.wrapped_by) {
            return Err(Error::UnrecognizedWrap);
        }
        let (signer, _) = audit.signer(&row.wrapped_by)?;
        bag::verify_stanza(row, &signer, self.id.as_bytes(), self.epoch)?;
        let pk = self.pk.ok_or_else(invalid)?;
        let sk = bag::unwrap_session_key(row, holder, self.id.as_bytes(), self.epoch)?;
        ops::confirm_epoch_key(&sk, &pk)?;
        Ok(EpochKey::Pair { sk, pk })
    }

    /// Target selection belongs to the caller. A verified pairing never
    /// implicitly adds a recipient to a write.
    pub fn prepare(
        &self,
        holder: &KeySetPrivate,
        saved: &PinnedView,
        audit: &Audit,
        change: Change,
        recipients: &[KeySetPublic],
        now_seconds: u64,
    ) -> Result<PreparedWrite> {
        self.prepare_with_agents(holder, saved, audit, change, recipients, &[], now_seconds)
    }

    /// The caller supplies approved (session participant, wrap kid) pairs
    /// separately from ordinary recipients. Every approval is revalidated.
    #[allow(clippy::too_many_arguments)]
    pub fn prepare_with_agents(
        &self,
        holder: &KeySetPrivate,
        saved: &PinnedView,
        audit: &Audit,
        change: Change,
        ordinary: &[KeySetPublic],
        agents: &[(Uuid, &str)],
        now_seconds: u64,
    ) -> Result<PreparedWrite> {
        let mut recipients = ordinary.to_vec();
        for (agent, kid) in agents {
            recipients.push(audit.agent_recipient(*agent, kid)?.public.clone());
        }
        if recipients.is_empty()
            || (change != Change::Admit && !recipients.contains(&holder.public()))
        {
            return Err(Error::Invalid("Missing required recipient".into()));
        }
        let mut targets = HashSet::new();
        for (index, recipient) in recipients.iter().enumerate() {
            let device = audit.active(&recipient.sig_kid)?;
            if !targets.insert(&recipient.wrap_kid)
                || &device.public != recipient
                || (index < ordinary.len() && device.kind == "agent")
                || (change == Change::Admit
                    && bag::first_for_recipient(&self.stanzas, &recipient.wrap_kid).is_some())
            {
                return Err(Error::Invalid("Invalid or duplicate recipient".into()));
            }
        }
        let mut context = self.context();
        let key = match change {
            Change::First if self.pk.is_none() => {
                audit.resolve(holder, saved, None, None)?;
                EpochKey::mint()?
            }
            Change::First => return Err(invalid()),
            Change::Admit => self.unlock(holder, saved, audit)?,
            Change::Rotate => {
                self.unlock(holder, saved, audit)?;
                context.epoch = context.epoch.checked_add(1).ok_or_else(invalid)?;
                bag::check_epoch(context.epoch)?;
                EpochKey::mint()?
            }
        };
        let written = ops::wrap_session_key_for_view(
            holder,
            &context,
            key.sk().ok_or_else(invalid)?,
            &recipients,
            now_seconds,
        )?;
        Ok(PreparedWrite {
            id: self.id,
            epoch: context.epoch,
            pk: key.pk(),
            written,
            previous: (change == Change::Admit).then(|| self.stanzas.clone()),
        })
    }
}

/// Public material only. Includes the original rows for read-back checks.
pub struct PreparedWrite {
    id: Uuid,
    epoch: u32,
    pk: [u8; 32],
    written: Vec<Stanza>,
    previous: Option<Vec<Stanza>>,
}

impl PreparedWrite {
    /// Mint a fresh successor without opening, admitting to, or reusing its
    /// retired predecessor. Only the required Room operation can submit it.
    pub(super) fn room_successor(
        id: Uuid,
        current: u32,
        holder: &KeySetPrivate,
        recipients: &[KeySetPublic],
    ) -> Result<Self> {
        bag::check_epoch(current)?;
        let epoch = current.checked_add(1).ok_or_else(invalid)?;
        bag::check_epoch(epoch)?;
        let mut kids = HashSet::new();
        if !recipients.contains(&holder.public())
            || !recipients.iter().all(|r| kids.insert(&r.wrap_kid))
        {
            return Err(invalid());
        }
        let context = SessionContext {
            session_uuid: *id.as_bytes(),
            wire_session_id: id.to_string(),
            epoch,
        };
        let key = EpochKey::mint()?;
        let written = ops::wrap_session_key_for_view(
            holder,
            &context,
            key.sk().ok_or_else(invalid)?,
            recipients,
            0,
        )?;
        Ok(Self {
            id,
            epoch,
            pk: key.pk(),
            written,
            previous: None,
        })
    }

    pub fn session_id(&self) -> Uuid {
        self.id
    }
    pub fn epoch(&self) -> u32 {
        self.epoch
    }
    pub fn preview(&self) -> Value {
        json!({"enc_v":2,"epoch":self.epoch,"enc_pk":b64::encode(&self.pk),"stanzas":self.written})
    }
    pub fn body(&self) -> Value {
        let mut rows = json!(self.written);
        for row in rows.as_array_mut().expect("stanza list") {
            row.as_object_mut().expect("stanza").remove("wrapped_at");
        }
        let mut body = json!({"enc_v":2,"stanzas":rows});
        if self.previous.is_none() {
            body["enc_pk"] = json!(b64::encode(&self.pk));
        }
        body
    }
    pub fn confirm(&self, after: &Keybag) -> Result<()> {
        if self.id != after.id
            || self.epoch != after.epoch
            || Some(self.pk) != after.pk
            || self.previous.as_ref().map_or_else(
                || after.stanzas.len() != self.written.len(),
                |old| !old.iter().all(|row| after.stanzas.contains(row)),
            )
        {
            return Err(invalid());
        }
        for expected in &self.written {
            let actual = bag::first_for_recipient(&after.stanzas, &expected.recipient_kid)
                .ok_or_else(invalid)?;
            let mut row = expected.clone();
            row.wrapped_at = actual.wrapped_at;
            if row != *actual {
                return Err(invalid());
            }
        }
        Ok(())
    }
}
