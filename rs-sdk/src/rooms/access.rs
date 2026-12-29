use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{canonical_uuid, HyperCliError, RoomsClient};

/// One current grant subject. Identity is the pair of kind and UUID.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct RoomParticipantAccess {
    pub kind: String,
    pub id: String,
    pub name: String,
    pub handle: String,
    pub room_role: String,
    pub room_grant_id: String,
    pub admission_id: String,
    pub session_grant_id: Option<String>,
    pub access: String,
    pub can_read: bool,
    pub can_post: bool,
    pub can_list_grants: bool,
}

/// Current membership of a parent Room or access to exactly one child.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct RoomAccessRoster {
    pub room_id: String,
    pub session_id: Option<String>,
    pub status: String,
    pub participants: Vec<RoomParticipantAccess>,
}

fn canonical(id: &str) -> bool {
    canonical_uuid(id).as_deref() == Some(id)
}

impl RoomsClient<'_> {
    /// List current parent membership as a Room owner or admin.
    pub async fn list_room_participants(
        &self,
        room_id: &str,
    ) -> Result<RoomAccessRoster, HyperCliError> {
        self.participant_access(room_id, false).await
    }

    /// List access to one conversation, including observation-only grants.
    pub async fn list_room_session_participants(
        &self,
        session_id: &str,
    ) -> Result<RoomAccessRoster, HyperCliError> {
        self.participant_access(session_id, true).await
    }

    async fn participant_access(
        &self,
        id: &str,
        child: bool,
    ) -> Result<RoomAccessRoster, HyperCliError> {
        let invalid = || HyperCliError::InvalidResponse("Invalid Room participant access".into());
        let id = canonical_uuid(id).ok_or_else(invalid)?;
        let data: Value = if child {
            self.command("listRoomSessionParticipants", json!({"sessionId":id}))
                .await?
        } else {
            self.command("listRoomParticipants", json!({"roomId":id}))
                .await?
        };
        // Nullable IDs must be explicit. Serde alone also accepts positional arrays.
        if data.get("session_id").is_none()
            || !data["participants"]
                .as_array()
                .is_some_and(|rows| rows.iter().all(|r| r.get("session_grant_id").is_some()))
        {
            return Err(invalid());
        }
        let roster: RoomAccessRoster = serde_json::from_value(data).map_err(|_| invalid())?;
        if !canonical(&roster.room_id)
            || roster.session_id.as_deref() != child.then_some(id.as_str())
            || (child && roster.room_id == id)
            || (!child && roster.room_id != id)
            || !matches!(roster.status.as_str(), "live" | "archived")
        {
            return Err(invalid());
        }
        let mut subjects = HashSet::new();
        let mut handles = HashSet::new();
        for row in &roster.participants {
            if !subjects.insert((&row.kind, &row.id))
                || !handles.insert(&row.handle)
                || row.name.trim().is_empty()
                || row.handle.trim().is_empty()
                || !canonical(&row.id)
                || !canonical(&row.room_grant_id)
                || !canonical(&row.admission_id)
                || !matches!(
                    (row.kind.as_str(), row.room_role.as_str()),
                    ("user", "owner" | "admin" | "member") | ("agent", "member")
                )
                || !matches!(
                    (child, row.access.as_str(), row.kind.as_str()),
                    (false, "room", _) | (true, "chat", _) | (true, "observe", "agent")
                )
                || match &row.session_grant_id {
                    Some(grant) => !child || !canonical(grant),
                    None => child && row.room_role != "owner",
                }
                || (!row.can_read && (child || row.kind == "user"))
                || row.can_list_grants != (row.room_role != "member")
                || row.can_post != (roster.status == "live" && row.access == "chat")
            {
                return Err(invalid());
            }
        }
        Ok(roster)
    }
}
