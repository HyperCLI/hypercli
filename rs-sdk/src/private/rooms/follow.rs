//! Socket-local live hints and independently verified retained snapshots.
use super::{invalid, messages::context, PrivateRooms};
use crate::private::{
    b64, children::ChildHistory, ops, receiver::ReceiverState, Error, IdentityHalf, LegRecord,
    Result,
};
use crate::RoomsClient;
use serde_json::{json, Value};
use uuid::Uuid;

type Fingerprint = (u64, u32, [u8; 32]);

fn additions(old: &[Fingerprint], next: &[Fingerprint], epoch: u32) -> Result<()> {
    if !next.starts_with(old)
        || next.windows(2).any(|p| p[1].0 <= p[0].0 || p[1].1 < p[0].1)
        || next[old.len()..].iter().any(|r| r.1 < epoch)
    {
        return Err(Error::Replay);
    }
    Ok(())
}

/// Keep this value for the entire follow, including epoch transitions.
pub struct RoomFollow {
    room: Uuid,
    session: Uuid,
    epoch: u32,
    after: u64,
    agent: Option<Uuid>,
    posts: Vec<Fingerprint>,
    live: ReceiverState,
    children: Option<(Uuid, Option<Uuid>, ChildHistory)>,
    child_digest: Option<[u8; 32]>,
}

impl RoomFollow {
    pub fn history(room: Uuid, session: Uuid, after: u64) -> Self {
        Self {
            room,
            session,
            after,
            epoch: 0,
            agent: None,
            posts: Vec::new(),
            live: ReceiverState::new(0),
            children: None,
            child_digest: None,
        }
    }

    pub fn children(room: Uuid, session: Uuid, agent: Uuid, child: Option<Uuid>) -> Result<Self> {
        let mut view = Self::history(room, session, 0);
        view.children = Some((agent, child, ChildHistory::new(session, agent, child)?));
        Ok(view)
    }

    /// The caller supplies its expected starting epoch. Later refreshes
    /// can advance only under a newly verified current wrap.
    pub async fn refresh(
        &mut self,
        client: &PrivateRooms<'_>,
        rooms: &RoomsClient<'_>,
        initial: u32,
    ) -> Result<Vec<Value>> {
        // Rotation can land between discovery and the last page. Discard
        // the uncommitted traversal and rediscover once, on reads only.
        match self.read(client, rooms, initial).await {
            Err(Error::StaleRoomEpoch) if self.epoch != 0 => self.read(client, rooms, initial).await,
            result => result,
        }
    }

    async fn read(
        &mut self,
        client: &PrivateRooms<'_>,
        rooms: &RoomsClient<'_>,
        initial: u32,
    ) -> Result<Vec<Value>> {
        use sha2::{Digest, Sha256};
        let (room, session) = (self.room, self.session);
        let row = client
            .list(rooms)
            .await?
            .into_iter()
            .find(|r| r.room == room && r.session == session)
            .ok_or_else(|| Error::Invalid("Private Room admission required".into()))?;
        let epoch = row.epoch;
        if (self.epoch == 0 && epoch != initial)
            || epoch < self.epoch
            || (self.epoch != 0 && row.agent != self.agent)
        {
            return Err(Error::Invalid("Stale epoch or changed Room scope".into()));
        }
        let mut events = Vec::new();
        if let Some((agent, child, view)) = &mut self.children {
            if row.agent != Some(*agent) {
                return Err(Error::RefusedKeySet);
            }
            let result = client
                .child_refresh(rooms, room, session, epoch, *agent, *child, view)
                .await?;
            let digest = Sha256::digest(serde_json::to_vec(&result)?).into();
            if Some(digest) != self.child_digest || epoch != self.epoch {
                events.push(json!({"type":"children","epoch":epoch,"snapshot":result}));
            }
            self.child_digest = Some(digest);
        } else {
            let mut next = Vec::new();
            let posts = client
                .read_posts(rooms, room, session, epoch, self.after, &mut next)
                .await?;
            additions(&self.posts, &next, self.epoch)?;
            if let Some(agent) = row.agent {
                if posts.iter().any(|p| {
                    p["unavailable"] != true
                        && (p["agent"] != agent.to_string() || !p["role"].is_string())
                }) {
                    return Err(invalid());
                }
                let key = client.fetch(rooms, room, session, epoch).await?;
                let page = client
                    .call(
                        rooms,
                        "followPrivateRoom",
                        json!({"room":room,"session":session,"epoch":epoch}),
                    )
                    .await?;
                let items = page["items"].as_array().ok_or_else(invalid)?;
                if page["session"] != session.to_string()
                    || page["epoch"] != epoch
                    || page["agent"] != agent.to_string()
                    || items.len() > 128
                    || !page["gap"].is_boolean()
                {
                    return Err(invalid());
                }
                if page["gap"] == true {
                    return Err(Error::Invalid(
                        "Private Room live gap; reopen signed history".into(),
                    ));
                }
                let mut pending = Vec::new();
                for item in items {
                    let leg: LegRecord = serde_json::from_value(
                        item["_meta"]["com.hypercli/encrypted-leg"].clone(),
                    )?;
                    let update = &item["update"];
                    let enc = update["enc"].as_str().ok_or_else(invalid)?;
                    if *item
                        != json!({"_meta":{"com.hypercli/encrypted-leg":leg},
                        "update":{"sessionUpdate":"privateRoomDelta","enc":enc}})
                        || leg.v != 2
                        || leg.epoch != epoch
                        || client.audit.active(&leg.sender)?.agent_id.as_deref()
                            != Some(&agent.to_string())
                    {
                        return Err(invalid());
                    }
                    let bytes = ops::decrypt_delta(
                        &key,
                        &context(session, epoch),
                        &leg,
                        IdentityHalf::from_update(update),
                        &b64::decode(enc)?,
                    )?;
                    let body: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
                    if body["sessionUpdate"] != "privateRoomDelta"
                        || !body["content"]["sessionUpdate"].is_string()
                    {
                        return Err(invalid());
                    }
                    pending.push((leg, body));
                }
                if !pending.is_empty() || epoch != self.epoch {
                    let mut live = if epoch != self.epoch {
                        ReceiverState::new(epoch)
                    } else {
                        self.live.clone()
                    };
                    for (leg, body) in pending {
                        live.accept(&leg)?;
                        events.push(json!({"type":"delta","epoch":epoch,"signature":"unsigned","idx":leg.idx,
                            "update":body["content"]}));
                    }
                    self.live = live;
                }
            }
            if epoch != self.epoch || next.len() != self.posts.len() {
                events.push(json!({"type":"history","epoch":epoch,"items":posts}));
            }
            self.posts = next;
        }
        self.epoch = epoch;
        self.agent = row.agent;
        Ok(events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sparse_prefix_cannot_be_replaced_backfilled_or_reordered() {
        let old = [(2, 1, [1; 32]), (5, 2, [2; 32])];
        let mut next = old.to_vec();
        next.push((8, 3, [3; 32]));
        assert!(additions(&old, &next, 2).is_ok());
        for bad in [
            vec![old[0]],
            vec![old[0], (5, 2, [9; 32])],
            vec![old[0], (3, 1, [7; 32]), old[1]],
            vec![old[0], old[1], (6, 1, [4; 32])],
            vec![old[0], old[1], (4, 3, [3; 32])],
        ] {
            assert!(additions(&old, &bad, 2).is_err());
        }
    }
}
