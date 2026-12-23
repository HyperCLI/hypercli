"""Current Room membership and conversation access for owners and admins."""
from typing import Annotated, Literal
from uuid import UUID

from pydantic import AfterValidator, BaseModel, ConfigDict


def _canonical(value: str) -> str:
    if str(UUID(value)) != value:
        raise ValueError("Expected a canonical UUID")
    return value


_Id = Annotated[str, AfterValidator(_canonical)]


class RoomParticipantAccess(BaseModel):
    model_config = ConfigDict(strict=True)

    kind: Literal["user", "agent"]
    id: _Id
    name: str
    handle: str
    room_role: Literal["owner", "admin", "member"]
    room_grant_id: _Id
    admission_id: _Id
    session_grant_id: _Id | None
    access: Literal["room", "chat", "observe"]
    can_read: bool
    can_post: bool
    can_list_grants: bool


class RoomAccessRoster(BaseModel):
    model_config = ConfigDict(strict=True)

    room_id: _Id
    session_id: _Id | None
    status: Literal["live", "archived"]
    participants: list[RoomParticipantAccess]

    @classmethod
    def from_wire(cls, data: object, *, room_id: str | None = None, session_id: str | None = None) -> "RoomAccessRoster":
        roster = cls.model_validate(data)
        if (roster.session_id != session_id or roster.room_id == session_id
                or (room_id is not None and roster.room_id != room_id)):
            raise ValueError("Mismatched Room participant scope")
        subjects, handles = set(), set()
        for row in roster.participants:
            subject = row.kind, row.id
            if (subject in subjects or row.handle in handles or not row.handle.strip() or not row.name.strip()
                    or (row.kind == "agent" and row.room_role != "member")
                    or (row.kind == "user" and row.access == "observe")
                    or (row.access == "room") != (session_id is None)
                    or (session_id is None and row.session_grant_id is not None)
                    or (session_id is not None and row.room_role != "owner" and row.session_grant_id is None)
                    or (not row.can_read and (session_id is not None or row.kind == "user"))
                    or row.can_list_grants != (row.room_role != "member")
                    or row.can_post != (roster.status == "live" and row.access == "chat")):
                raise ValueError("Invalid Room participant access")
            subjects.add(subject)
            handles.add(row.handle)
        return roster
