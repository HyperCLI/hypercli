use super::{invalid, PrivateRooms};
use crate::private::{b64, ops, sender, Error, IdentityHalf, LegRecord, Result};
use crate::RoomsClient;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Post {
    room: Uuid,
    message: Uuid,
    text: String,
}

fn context(session: Uuid, epoch: u32) -> ops::SessionContext {
    ops::SessionContext {
        session_uuid: *session.as_bytes(),
        wire_session_id: session.to_string(),
        epoch,
    }
}

impl PrivateRooms<'_> {
    /// Return a storage receipt only. This never indicates a native turn completed.
    pub async fn post(
        &self,
        rooms: &RoomsClient<'_>,
        directory: &Path,
        room: Uuid,
        session: Uuid,
        epoch: u32,
        text: &str,
    ) -> Result<Value> {
        if text.trim().is_empty() || text.len() > 64 * 1024 {
            return Err(Error::Invalid(
                "Expected nonempty Room text up to 64 KiB".into(),
            ));
        }
        crate::private::bag::check_epoch(epoch)?;
        let key = self.fetch(rooms, room, session, epoch).await?;
        let slot = sender::reserve(
            directory,
            *session.as_bytes(),
            epoch,
            &self.holder.public().sig_kid,
        )?;
        let message = Uuid::new_v4();
        let bytes = serde_json::to_vec(&Post {
            room,
            message,
            text: text.into(),
        })?;
        let sealed = ops::encrypt_user_turn(
            &key,
            &context(session, epoch),
            self.holder,
            slot.idx(),
            IdentityHalf::default(),
            &bytes,
        )?;
        let receipt = self
            .call(
                rooms,
                "postPrivateRoomMessage",
                json!({
                    "room":room,"session":session,"epoch":epoch,"message":message,
                    "leg":sealed.leg,"ciphertext":sealed.ciphertext
                }),
            )
            .await?;
        let seq = receipt["seq"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or_else(invalid)?;
        if receipt != json!({"session":session,"message":message,"seq":seq,"stored":true}) {
            return Err(invalid());
        }
        Ok(receipt)
    }

    /// Only locally authenticated posts reach the caller. Missing historical
    /// wraps produce explicit gaps; a malformed or replayed record fails the read.
    pub async fn messages(
        &self,
        rooms: &RoomsClient<'_>,
        room: Uuid,
        session: Uuid,
        current: u32,
        after: u64,
    ) -> Result<Vec<Value>> {
        crate::private::bag::check_epoch(current)?;
        let mut keys = HashMap::from([(current, self.fetch(rooms, room, session, current).await?)]);
        let mut cursor = after;
        let mut result = Vec::new();
        let mut seen = HashSet::new();
        let mut nonces = HashSet::new();
        let mut positions = HashMap::new();
        let mut last_epoch = 0;
        loop {
            let page = self
                .call(
                    rooms,
                    "readPrivateRoomMessages",
                    json!({
                        "room":room,"session":session,"epoch":current,"after":cursor
                    }),
                )
                .await?;
            let items = page["items"].as_array().ok_or_else(invalid)?;
            let more = page["more"].as_bool().ok_or_else(invalid)?;
            if page["session"] != session.to_string()
                || items.len() > 8
                || (more && items.len() != 8)
            {
                return Err(invalid());
            }
            for item in items {
                let seq = item["seq"]
                    .as_u64()
                    .filter(|n| *n > cursor)
                    .ok_or_else(invalid)?;
                let epoch: u32 = serde_json::from_value(item["epoch"].clone())?;
                if epoch == 0 || epoch > current || epoch < last_epoch {
                    return Err(Error::Fenced);
                }
                cursor = seq;
                last_epoch = epoch;
                if epoch < current && *item == json!({"seq":seq,"epoch":epoch,"unavailable":true}) {
                    result.push(item.clone());
                    continue;
                }
                let leg: LegRecord = serde_json::from_value(item["leg"].clone())?;
                let stream = (epoch, leg.sender.clone());
                if leg.epoch != epoch
                    || leg.v != 2
                    || !nonces.insert((stream.clone(), leg.n.clone()))
                    || positions
                        .insert(stream, leg.idx)
                        .is_some_and(|prev| prev >= leg.idx)
                {
                    return Err(Error::Replay);
                }
                if let std::collections::hash_map::Entry::Vacant(slot) = keys.entry(epoch) {
                    slot.insert(self.fetch(rooms, room, session, epoch).await?);
                }
                let agent = item
                    .get("agent")
                    .map(|a| a.as_str().ok_or_else(invalid))
                    .transpose()?;
                let (pk, status) = self.audit.history_signer(&leg.sender, agent)?;
                let uid = self.audit.generation()?.uid;
                if !self.audit.key_sets.iter().any(|key| {
                    key.kind == if agent.is_some() { "agent" } else { "cli" }
                        && key.agent_id.as_deref() == agent
                        && !key.p0
                        && key.runner_id.is_null()
                        && key.generation_uid == uid
                        && key.public.sig_kid == leg.sender
                }) {
                    return Err(Error::RefusedKeySet);
                }
                let ciphertext = b64::decode(item["ciphertext"].as_str().ok_or_else(invalid)?)?;
                let open = if agent.is_some() {
                    ops::decrypt_item_final
                } else {
                    ops::decrypt_user_turn
                };
                let bytes = open(
                    &keys[&epoch],
                    &context(session, epoch),
                    &leg,
                    IdentityHalf::default(),
                    &ciphertext,
                    &pk,
                )?;
                let post: Post = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
                if post.room != room
                    || item["message"] != post.message.to_string()
                    || !seen.insert(post.message)
                    || post.text.trim().is_empty()
                    || post.text.len() > 64 * 1024
                {
                    return Err(invalid());
                }
                result.push(json!({"seq":seq,"epoch":epoch,"message":post.message,
                    "signature":status,"sender":leg.sender,"agent":agent,"text":post.text}));
            }
            if !more {
                return Ok(result);
            }
        }
    }
}
