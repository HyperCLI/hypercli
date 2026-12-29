//! Room invitations are reviewed separately from membership grants.
use super::{canonical_uuid, RoomMemberTarget, RoomsClient};
use crate::HyperCliError;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::LazyLock;

static ISO_TIMESTAMP: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})?$")
        .expect("valid ISO timestamp pattern")
});

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RoomInvitationStatus {
    Pending,
    Accepted,
    Cancelled,
    Declined,
    Expired,
}

/// Mail service outcome, independent of the invited user's decision.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RoomInvitationEmailStatus {
    Accepted,
    TestMode,
    Unavailable,
    Failed,
    Unknown,
    NotAttempted,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct RoomInvitationSessionGrant {
    pub session_id: String,
    pub grant_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct RoomInvitation {
    pub invitation_id: String,
    pub room_id: String,
    pub session_ids: Vec<String>,
    pub status: RoomInvitationStatus,
    pub created_at: String,
    pub expires_at: String,
    pub room_title: Option<String>,
    pub inviter_name: Option<String>,
    pub member_grant_id: Option<String>,
    pub session_grants: Option<Vec<RoomInvitationSessionGrant>>,
    pub email_sent: Option<bool>,
    pub email_status: Option<RoomInvitationEmailStatus>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct RoomInvitationList {
    pub invitations: Vec<RoomInvitation>,
}

fn invalid() -> HyperCliError {
    HyperCliError::InvalidResponse("Invalid room invitation receipt".into())
}

fn id(value: &str) -> Result<String, HyperCliError> {
    canonical_uuid(value)
        .ok_or_else(|| HyperCliError::InvalidResponse("Invalid room invitation UUID".into()))
}

impl RoomInvitation {
    fn validate(
        &self,
        room: Option<&str>,
        invitation: Option<&str>,
        status: Option<RoomInvitationStatus>,
        selected: Option<&[String]>,
    ) -> Result<(), HyperCliError> {
        id(&self.room_id)?;
        id(&self.invitation_id)?;
        let mut sessions = self.session_ids.iter().map(|s| id(s)).collect::<Result<HashSet<_>, _>>()?;
        if room.is_some_and(|expected| self.room_id != expected)
            || invitation.is_some_and(|expected| self.invitation_id != expected)
            || status.is_some_and(|expected| self.status != expected)
            || sessions.len() != self.session_ids.len()
            || selected.is_some_and(|ids| {
                ids.len() != sessions.len() || ids.iter().any(|s| !sessions.contains(s))
            })
            || !ISO_TIMESTAMP.is_match(&self.created_at)
            || !ISO_TIMESTAMP.is_match(&self.expires_at)
        {
            return Err(invalid());
        }
        if self.status == RoomInvitationStatus::Accepted {
            let member = id(self.member_grant_id.as_deref().ok_or_else(invalid)?)?;
            let grants = self.session_grants.as_ref().ok_or_else(invalid)?;
            let mut periods = HashSet::from([member]);
            for grant in grants {
                if !sessions.remove(&id(&grant.session_id)?) || !periods.insert(id(&grant.grant_id)?) {
                    return Err(invalid());
                }
            }
            if !sessions.is_empty() {
                return Err(invalid());
            }
        } else if self.member_grant_id.is_some()
            || self.session_grants.as_ref().is_some_and(|grants| !grants.is_empty())
        {
            return Err(invalid());
        }
        Ok(())
    }
}

impl RoomsClient<'_> {
    fn invitation(
        data: Value,
        room: Option<&str>,
        invitation: Option<&str>,
        status: Option<RoomInvitationStatus>,
        selected: Option<&[String]>,
    ) -> Result<RoomInvitation, HyperCliError> {
        let row: RoomInvitation = serde_json::from_value(data).map_err(|_| invalid())?;
        row.validate(room, invitation, status, selected)?;
        Ok(row)
    }

    /// Create a pending invitation. Pass `&[]` for no child sessions.
    pub async fn invite_room_member(
        &self,
        room_id: &str,
        target: &RoomMemberTarget,
        session_ids: &[String],
    ) -> Result<RoomInvitation, HyperCliError> {
        let room = id(room_id)?;
        let sessions = session_ids.iter().map(|s| id(s)).collect::<Result<Vec<_>, _>>()?;
        if sessions.iter().collect::<HashSet<_>>().len() != sessions.len() {
            return Err(HyperCliError::InvalidResponse("Duplicate room invitation session".into()));
        }
        let mut body = json!({ "session_ids": sessions });
        match target {
            RoomMemberTarget::Email(email) if !email.trim().is_empty() => {
                body["email"] = json!(email.trim());
            }
            RoomMemberTarget::Email(_) => {
                return Err(HyperCliError::InvalidResponse("Expected an email".into()));
            }
            RoomMemberTarget::UserId(user) => body["user_id"] = json!(id(user)?),
        }
        let data = self
            .command("inviteRoomMember", json!({"roomId":room,"body":body}))
            .await?;
        Self::invitation(
            data,
            Some(&room),
            None,
            Some(RoomInvitationStatus::Pending),
            Some(&sessions),
        )
    }

    async fn invitations(&self, room: Option<&str>) -> Result<RoomInvitationList, HyperCliError> {
        let value = match room {
            Some(room) => {
                self.command("listRoomInvitations", json!({"roomId":room}))
                    .await?
            }
            None => self.command("listMyRoomInvitations", json!({})).await?,
        };
        let page: RoomInvitationList = serde_json::from_value(value).map_err(|_| invalid())?;
        for row in &page.invitations {
            row.validate(room, None, None, None)?;
        }
        Ok(page)
    }

    pub async fn list_room_invitations(
        &self,
        room_id: &str,
    ) -> Result<RoomInvitationList, HyperCliError> {
        let room = id(room_id)?;
        self.invitations(Some(&room)).await
    }

    pub async fn list_my_room_invitations(&self) -> Result<RoomInvitationList, HyperCliError> {
        self.invitations(None).await
    }

    pub async fn get_room_invitation(
        &self,
        invitation_id: &str,
    ) -> Result<RoomInvitation, HyperCliError> {
        let invitation = id(invitation_id)?;
        let data = self
            .command("getRoomInvitation", json!({"invitationId":invitation}))
            .await?;
        Self::invitation(data, None, Some(&invitation), None, None)
    }

    /// Explicit recipient decision: the invited account's login, or its own non-runtime
    /// key with `agents:*` or `*:*` access.
    pub async fn accept_room_invitation(
        &self,
        invitation_id: &str,
    ) -> Result<RoomInvitation, HyperCliError> {
        let invitation = id(invitation_id)?;
        let data = self
            .command("acceptRoomInvitation", json!({"invitationId":invitation}))
            .await?;
        Self::invitation(
            data,
            None,
            Some(&invitation),
            Some(RoomInvitationStatus::Accepted),
            None,
        )
    }

    /// Explicit recipient decision; the same caller rule as `accept_room_invitation`.
    pub async fn decline_room_invitation(
        &self,
        invitation_id: &str,
    ) -> Result<RoomInvitation, HyperCliError> {
        let invitation = id(invitation_id)?;
        let data = self
            .command("declineRoomInvitation", json!({"invitationId":invitation}))
            .await?;
        Self::invitation(
            data,
            None,
            Some(&invitation),
            Some(RoomInvitationStatus::Declined),
            None,
        )
    }

    pub async fn cancel_room_invitation(
        &self,
        room_id: &str,
        invitation_id: &str,
    ) -> Result<RoomInvitation, HyperCliError> {
        let (room, invitation) = (id(room_id)?, id(invitation_id)?);
        let data = self
            .command(
                "cancelRoomInvitation",
                json!({"roomId":room,"invitationId":invitation}),
            )
            .await?;
        Self::invitation(
            data,
            Some(&room),
            Some(&invitation),
            Some(RoomInvitationStatus::Cancelled),
            None,
        )
    }

    pub async fn resend_room_invitation(
        &self,
        room_id: &str,
        invitation_id: &str,
    ) -> Result<RoomInvitation, HyperCliError> {
        let (room, invitation) = (id(room_id)?, id(invitation_id)?);
        let data = self
            .command(
                "resendRoomInvitation",
                json!({"roomId":room,"invitationId":invitation}),
            )
            .await?;
        Self::invitation(
            data,
            Some(&room),
            Some(&invitation),
            Some(RoomInvitationStatus::Pending),
            None,
        )
    }
}
