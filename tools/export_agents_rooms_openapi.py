#!/usr/bin/env python3
"""Refresh only the room surface in docs/agents-openapi.json, offline.

Provenance: FastAPI main.app.openapi() from the sibling private Agents backend,
whose session router mounts agents.session_room_routes. Requires that backend's
Python dependencies; from the mono root run:

  agents/venv/bin/python hypercli/tools/export_agents_rooms_openapi.py
  agents/venv/bin/python hypercli/tools/export_agents_rooms_openapi.py --check

The offline export and the surface merge are shared with the skills exporter
(tools/_agents_openapi.py). Only Room, invitation and grant paths and their generated
component closure are merged.
"""

import _agents_openapi

ROOM_SCHEMA_PREFIXES = (
    "Room", "ParentMemberReceipt", "Invitation", "SessionPeriod",
    "ChildPage", "ChildSummary", "UnjoinedChild", "ChatAgentRequest", "ChatAgentReceipt",
    "GrantIssue", "GrantPeriod",
)


def room_path(path: str) -> bool:
    return (path == "/agents/rooms" or path.startswith("/agents/rooms/")
            or path == "/agents/room-invitations" or path.startswith("/agents/room-invitations/")
            or (path.startswith("/agents/sessions/{") and ("/room" in path or path.endswith("/budgets")))
            or path.startswith("/agents/{resource_kind}/{resource_id}/grants"))


if __name__ == "__main__":
    _agents_openapi.run(
        __doc__, path_filter=room_path,
        owned_prefix=ROOM_SCHEMA_PREFIXES,
        noun="room", label="Room",
    )
