"""Allowlisted room invitation receipts. Access remains a Backend decision."""

from datetime import datetime
from typing import Literal, NotRequired, TypedDict, cast
from uuid import UUID


class RoomInvitationSessionGrant(TypedDict):
    session_id: str
    grant_id: str


class RoomInvitation(TypedDict):
    invitation_id: str
    room_id: str
    session_ids: list[str]
    status: Literal["pending", "accepted", "cancelled", "declined", "expired"]
    created_at: str
    expires_at: str
    room_title: NotRequired[str | None]
    inviter_name: NotRequired[str | None]
    member_grant_id: NotRequired[str | None]
    session_grants: NotRequired[list[RoomInvitationSessionGrant] | None]
    email_sent: NotRequired[bool | None]
    email_status: NotRequired[Literal[
        "accepted", "test_mode", "unavailable", "failed", "unknown", "not_attempted"
    ] | None]


class RoomInvitationList(TypedDict):
    invitations: list[RoomInvitation]


def invitation_uuid(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("Invalid room invitation UUID")
    return str(UUID(value))


def invitation_receipt(row: object, *, room_id: str | None = None, invitation_id: str | None = None,
                       status: str | None = None, selected: list[str] | None = None) -> RoomInvitation:
    if (not isinstance(row, dict) or not isinstance(row.get("session_ids"), list)
            or row.get("status") not in ("pending", "accepted", "cancelled", "declined", "expired")
            or row.get("email_status") not in (None, "accepted", "test_mode", "unavailable",
                                               "failed", "unknown", "not_attempted")
            or (row.get("email_sent") is not None and not isinstance(row["email_sent"], bool))
            or any(row.get(k) is not None and not isinstance(row[k], str)
                   for k in ("room_title", "inviter_name"))
            or (status is not None and row.get("status") != status)
            or (room_id is not None and row.get("room_id") != room_id)
            or (invitation_id is not None and row.get("invitation_id") != invitation_id)):
        raise ValueError("Invalid room invitation receipt")
    for key in ("created_at", "expires_at"):
        if not isinstance(row.get(key), str) or "T" not in row[key]:
            raise ValueError("Invalid room invitation timestamp")
        datetime.fromisoformat(row[key].replace("Z", "+00:00"))
    invitation_uuid(row.get("room_id"))
    invitation_uuid(row.get("invitation_id"))
    sessions = [invitation_uuid(sid) for sid in row["session_ids"]]
    if len(set(sessions)) != len(sessions) or (selected is not None and set(sessions) != set(selected)):
        raise ValueError("Invalid room invitation selection")
    result = cast(RoomInvitation, {key: row[key] for key in RoomInvitation.__annotations__ if key in row})
    result["session_ids"] = sessions
    grants = row.get("session_grants")
    if row["status"] == "accepted":
        member = invitation_uuid(row.get("member_grant_id"))
        if not isinstance(grants, list) or not all(isinstance(item, dict) for item in grants):
            raise ValueError("Missing room invitation grants")
        periods: list[RoomInvitationSessionGrant] = [
            {"session_id": invitation_uuid(item.get("session_id")), "grant_id": invitation_uuid(item.get("grant_id"))}
            for item in grants
        ]
        if (len(periods) != len(sessions) or {item["session_id"] for item in periods} != set(sessions)
                or len({member, *(item["grant_id"] for item in periods)}) != len(periods) + 1):
            raise ValueError("Invalid room invitation grants")
        result["member_grant_id"] = member
        result["session_grants"] = periods
    elif row.get("member_grant_id") is not None or grants not in (None, []):
        raise ValueError("Unexpected room invitation grants")
    return result


def invitation_list(page: object, room_id: str | None = None) -> RoomInvitationList:
    if not isinstance(page, dict) or not isinstance(page.get("invitations"), list):
        raise ValueError("Invalid room invitation list")
    return {"invitations": [invitation_receipt(row, room_id=room_id) for row in page["invitations"]]}
