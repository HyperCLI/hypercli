import json
from pathlib import Path

import httpx
import pytest

from hypercli import HyperCLI, RoomMessage, RoomRecord
from hypercli.http import APIError

ROOM_ID = "2f5d8a10-97c3-4a1e-8b4d-9a2f6c0e7d31"
AGENT_A = "3f6c9a20-1b4d-4e5f-8a7c-2d0e9f1b3a45"
AGENT_B = "8d1f2b34-56a7-48b9-9c01-d23e4f5a6b7c"
OWNER_ID = "81c2f4e6-7a8b-49c0-b1d2-3e4f5a6b7c8d"


def room_row(**overrides):
    row = {
        "id": ROOM_ID, "room_id": OWNER_ID, "session_id": ROOM_ID,
        "kind": "room",
        "title": "Build triage",
        "purpose": "Investigate CI failures.",
        "style": "Concise technical discussion.",
        "rules": ["Respond with new information only."],
        "owner_id": OWNER_ID,
        "agents": [
            {"agent_id": AGENT_A, "name": "Atlas", "internal_session_id": "claude-9f2e"},
            {"agent_id": AGENT_B, "name": "Maya", "internal_session_id": None},
        ],
        "token_limit": None,
        "agent_turn_limit": 25,
        "configured_agent_turn_limit": None, "configured_token_limit": None,
        "users": [{"user_id": OWNER_ID, "name": "Owner", "role": "owner"}],
        "status": "live",
        "setup_revision": 3,
        "created_at": "2026-11-12T10:00:00Z",
        "updated_at": "2026-11-12T10:00:00Z",
    }
    row.update(overrides)
    return row


def parent_row(**overrides):
    return {"id": OWNER_ID, "title": None, "purpose": "", "style": "", "rules": [], "status": "live",
            "token_limit": None, "agent_turn_limit": None, "created_at": "2026-11-12T10:00:00Z", **overrides}


def child_row(**overrides):
    return {"id": ROOM_ID, "room_id": OWNER_ID, "title": None, "has_access": True,
            "token_limit": None, "agent_turn_limit": None, **overrides}


@pytest.mark.parametrize("op,result", [
    ("getRoom", parent_row(id=ROOM_ID)),
    ("getRoom", parent_row(created_at="garbage")),
    ("getRoom", parent_row(status="deleted")),
    ("updateRoom", parent_row(title="other")),
    ("updateRoom", parent_row(id=ROOM_ID, title="requested")),
    ("createRoomSession", child_row(room_id=AGENT_A)),
    ("createRoomSession", child_row(has_access=False)),
    ("createRoomSession", child_row(has_access=1)),
    ("createRoomSession", child_row(id=OWNER_ID)),
    ("createRoomSession", child_row(id="")),
    ("createRoomSession", child_row(token_limit=False)),
    ("createRoomSession", child_row(agent_turn_limit=0)),
    ("createRoomSession", child_row(title="other")),
])
def test_parent_and_child_receipt_identity(monkeypatch, op, result):
    patch_transport(monkeypatch, {(op, OWNER_ID): result})
    api = make_api()
    with pytest.raises(ValueError):
        if op == "getRoom":
            api.get_room(OWNER_ID)
        elif op == "updateRoom":
            api.rename_room(OWNER_ID, " requested ")
        else:
            api.create_room_session(OWNER_ID, [])


def test_child_creation_normalized_title_and_explicit_zero(monkeypatch):
    child = child_row(title="Second", agent_turn_limit=0)
    patch_transport(monkeypatch, {("createRoomSession", OWNER_ID): child})
    assert make_api().create_room_session(OWNER_ID, [], title=" Second ", agent_turn_limit=0) == child


def message_row(**overrides):
    row = {
        "session_id": ROOM_ID,
        "message_id": "msg-1",
        "seq": 7,
        "epoch_id": "epoch-1",
        "sender_id": OWNER_ID,
        "sender_kind": "user",
        "sender_name": "Dmitry",
        "body": "Can you look at the build failure?",
        "reply_to": None,
        "created_at": "2026-11-12T10:05:00Z",
        "fanout": {AGENT_A: True, AGENT_B: False},
    }
    row.update(overrides)
    return row


def patch_transport(monkeypatch, responses):
    requests = []

    def call(self, op, **fields):
        requests.append(dict(op=op, **fields))
        key = (op, *(fields[k] for k in ('roomId', 'sessionId', 'grantId') if k in fields))
        reply = responses[key]
        if isinstance(reply, httpx.Response):
            raise APIError(reply.status_code, reply.json().get('detail', 'Outcome unknown'))
        return reply

    monkeypatch.setattr('hypercli.room_commands.RoomCommands.call', call)
    return requests


def make_api():
    return HyperCLI(api_key="caller-key", api_url="https://example.com").deployments


def test_participant_access(monkeypatch):
    child = json.loads((Path(__file__).parents[2] / "rs-sdk/tests/fixtures/room-access.json").read_text())
    rid, sid = child["room_id"], child["session_id"]
    owner, agent = child["participants"]
    parent = dict(child, session_id=None, participants=[
        dict(owner, access="room", can_post=False), dict(agent, access="room", can_read=False, session_grant_id=None)])
    paths = {("listRoomParticipants", rid): parent,
             ("listRoomSessionParticipants", sid): child}
    requests = patch_transport(monkeypatch, paths)
    api = make_api()
    members = api.list_room_participants(rid.replace("-", "")).participants
    assert members[0].access == "room" and not members[1].can_read
    assert api.list_room_session_participants(sid).participants[1].session_grant_id == agent["session_grant_id"]
    assert len(requests) == 2
    with pytest.raises(ValueError):
        api.list_room_participants(sid + "/bad")
    assert len(requests) == 2
    parent["room_id"] = sid
    with pytest.raises(ValueError):
        api.list_room_participants(rid)
    for bad in [dict(child, session_id=rid), dict(child, participants=[owner, owner]),
                dict(child, participants=[dict(agent, room_role="owner")]),
                dict(child, participants=[dict(agent, can_post="false")]),
                dict(child, participants=[dict(agent, session_grant_id=None)]), []]:
        paths["listRoomSessionParticipants", sid] = bad
        with pytest.raises(ValueError):
            api.list_room_session_participants(sid)
    paths["listRoomSessionParticipants", sid] = httpx.Response(403, json={"detail": "Denied"})
    with pytest.raises(APIError) as exc:
        api.list_room_session_participants(sid)
    assert exc.value.status_code == 403


def test_shared_room_drafts():
    from hypercli import format_room_prompt, unroll_room_prompt
    for case in json.loads((Path(__file__).parents[2] / "rs-sdk/tests/fixtures/room-prompt.json").read_text()):
        if "draft" in case:
            assert format_room_prompt(**case["draft"]) == case["prompt"]
        reopened = unroll_room_prompt(case["prompt"])
        assert ("prompt" in reopened) == case.get("raw", False)
        assert format_room_prompt(**reopened) == case["prompt"]
    assert format_room_prompt(rules="a\r\nb") == "## Rules\n- a\n- b"
    for fields in ({"prompt": "", "purpose": ""}, {"prompt": None}, {"rules": [1]}, {"purpose": "\0"}):
        with pytest.raises(ValueError):
            format_room_prompt(**fields)


def test_room_conflicts_and_additional_child_fields(monkeypatch):
    child = room_row(prompt="", prompt_conflict=True, purpose="older")
    requests = patch_transport(monkeypatch, {
        ("getRoom", OWNER_ID): parent_row(prompt="", prompt_conflict=False),
        ("createRoomSession", OWNER_ID): child_row(token_limit=0),
        ("getRoomSession", ROOM_ID): child,
        ("addRoomParticipant", ROOM_ID): child,
    })
    api = make_api()
    assert api.get_room(OWNER_ID)["prompt_conflict"] is False
    for row in (api.get_room_session(ROOM_ID), api.add_participant(ROOM_ID, OWNER_ID),
                api.add_participant_by_email(ROOM_ID, "a@example.com")):
        assert (row.prompt_conflict, row.prompt, row.purpose) == (True, "", "older")
    for extra in ({}, {"purpose": "", "rules": ["one"]}):
        api.create_room_session(OWNER_ID, [AGENT_A], token_limit=0, **extra)
        assert requests[-1]["body"] == {
            "agents": [AGENT_A], "title": None, "token_limit": 0, "agent_turn_limit": None, **extra}
    for fields in ({"prompt_conflict": 1}, {"prompt_conflict": None}, {"prompt": "\0"}, {"rules": ["\ud800"]}):
        with pytest.raises(ValueError):
            RoomRecord.from_dict(room_row(**fields))


@pytest.mark.parametrize("fields", [{"rules": "AB"}, {"rules": ["\0"]}, {"title": "\ud800"}, {"style": 1}])
def test_invalid_room_settings_before_dispatch(monkeypatch, fields):
    requests = patch_transport(monkeypatch, {})
    api = make_api()
    for method, args in [(api.create_room, ()), (api.update_room, (OWNER_ID,)), (api.create_room_session, (OWNER_ID, []))]:
        with pytest.raises(ValueError):
            method(*args, **fields)
    assert not requests


@pytest.mark.parametrize("prompt", ["", "  # 調査\r\n\n- text  \n"])
def test_parent_markdown_is_verbatim_and_never_a_child_override(monkeypatch, prompt):
    parent = parent_row(prompt=prompt, token_limit=0)
    child = room_row(prompt=prompt)
    for key in ("purpose", "style", "rules"):
        del child[key]

    requests = patch_transport(monkeypatch, {
        ("createRoom",): dict(parent, session_id=ROOM_ID),
        ("updateRoom", OWNER_ID): parent,
        ("getRoom", OWNER_ID): parent,
        ("listRooms",): {"items": [parent, parent_row()], "next_cursor": "more"},
        ("getRoomSession", ROOM_ID): child,
    })
    api = make_api()
    created = api.create_room([AGENT_A], prompt=prompt, title="Title")
    updated = api.update_room(OWNER_ID, prompt=prompt, token_limit=0)
    page = api.list_rooms()
    assert created["session_id"] == ROOM_ID
    assert page["next_cursor"] == "more" and page["items"][1] == parent_row()
    for row in (created, updated, page["items"][0], api.get_room(OWNER_ID)):
        assert row["prompt"] == prompt
        assert (row["purpose"], row["style"], row["rules"]) == ("", "", [])
    assert requests[0]["body"] == {
        "agents": [AGENT_A], "title": "Title", "prompt": prompt,
        "agent_turn_limit": None, "token_limit": None,
    }
    assert requests[1]["body"] == {"prompt": prompt, "token_limit": 0}
    record = api.get_room_session(ROOM_ID)
    assert (record.prompt, record.purpose, record.style, record.rules) == (prompt, "", "", [])
    with pytest.raises(TypeError):
        api.create_room_session(OWNER_ID, [], prompt=prompt)
    assert len(requests) == 5


@pytest.mark.parametrize("fields", [
    {"prompt": None}, {"prompt": 42}, {"prompt": "", "purpose": ""},
    {"prompt": "x", "style": None}, {"prompt": "", "rules": []},
])
def test_invalid_or_mixed_prompt_never_dispatched(monkeypatch, fields):
    requests = patch_transport(monkeypatch, {})
    api = make_api()
    with pytest.raises(ValueError, match="prompt"):
        api.create_room(**fields)
    with pytest.raises(ValueError, match="prompt"):
        api.update_room(OWNER_ID, **fields)
    assert not requests


@pytest.mark.parametrize("prompt", [None, 42])
def test_invalid_prompt_on_read(monkeypatch, prompt):
    patch_transport(monkeypatch, {("getRoom", OWNER_ID): dict(parent_row(), prompt=prompt)})
    with pytest.raises(ValueError, match="prompt"):
        make_api().get_room(OWNER_ID)
    with pytest.raises(ValueError, match="prompt"):
        RoomRecord.from_dict(room_row(prompt=prompt))


def test_invalid_message_uuid_is_not_sent(monkeypatch):
    calls = patch_transport(monkeypatch, {})
    with pytest.raises(ValueError, match="message UUID"):
        make_api().create_room_message(ROOM_ID, "hello", message_id="bad")
    assert not calls


def grant_period(**fields):
    return dict(dict(room_id=None, session_id=None, created_at="2026-11-12T10:00:00Z",
                     created_by_id=OWNER_ID, created_by_type="user", revoked_at=None,
                     revoked_by_id=None, revoked_by_type=None, issued_under_room_grant_id=OWNER_ID,
                     revoked_under_room_grant_id=None, removed_with_member_grant_id=None), **fields)


def test_appoint_room_admin_requires_current_human_period(monkeypatch):
    body = {"subject_type": "user", "subject_id": OWNER_ID, "member_grant_id": AGENT_A, "role": "admin"}
    receipt = grant_period(**body, id=AGENT_B, room_id=ROOM_ID)
    responses = {("issueRoomMember", ROOM_ID, AGENT_B): receipt}
    requests = patch_transport(monkeypatch, responses)
    api = make_api()
    assert api.issue_member("rooms", ROOM_ID, AGENT_B, **body) == receipt
    assert requests[0]["body"] == body
    for override in ({"subject_type": "agent"}, {"member_grant_id": " "}, {"member_grant_id": None},
                     {"role": "owner"}, {"role": "member", "member_grant_id": None}, {"role": None}):
        with pytest.raises(ValueError):
            api.issue_member("rooms", ROOM_ID, AGENT_B, **{**body, **override})
    with pytest.raises(ValueError):
        api.issue_member("room_sessions", ROOM_ID, AGENT_B, **body)
    responses["issueRoomMember", ROOM_ID, AGENT_B] = httpx.Response(403, json={"detail": "Room owner required"})
    with pytest.raises(APIError) as exc:
        api.issue_member("rooms", ROOM_ID, AGENT_B, **body)
    assert exc.value.status_code == 403
    assert len(requests) == 2


def test_current_room_grant_for_child_and_demotion_preserves_original_binding(monkeypatch):
    subject = {"subject_type": "user", "subject_id": OWNER_ID, "member_grant_id": AGENT_B}
    receipt = grant_period(**dict(subject, member_grant_id=ROOM_ID), role="member", id=AGENT_B, session_id=AGENT_A)
    parent = dict(receipt, id=AGENT_A, room_id=ROOM_ID, session_id=None)
    requests = patch_transport(monkeypatch, {("issueSessionMember", AGENT_A, AGENT_B): receipt,
                                             ("issueRoomMember", ROOM_ID, AGENT_A): parent})
    api = make_api()
    assert api.issue_member("room_sessions", AGENT_A, AGENT_B, **subject) == receipt
    assert api.issue_member("rooms", ROOM_ID, AGENT_A, **subject, role="member") == parent
    assert [r["body"] for r in requests] == [subject, {**subject, "role": "member"}]


@pytest.mark.parametrize("session_id", [ROOM_ID, ROOM_ID.upper(), ROOM_ID.replace("-", "")])
def test_unjoined_admin_adds_existing_human_without_joining(monkeypatch, session_id):
    row = {"id": ROOM_ID, "room_id": OWNER_ID, "title": None, "has_access": False}
    requests = patch_transport(monkeypatch, {("addRoomParticipant", session_id): row})
    api = make_api()
    assert api.add_participant(session_id, OWNER_ID, member_grant_id=AGENT_A) == row
    assert api.add_participant_by_email(session_id, "a@example.org", member_grant_id=AGENT_A) == row
    assert [r["body"] for r in requests] == [
        {"user_id": OWNER_ID, "member_grant_id": AGENT_A},
        {"email": "a@example.org", "member_grant_id": AGENT_A},
    ]
    row["room_id"] = ROOM_ID.upper()
    with pytest.raises(ValueError, match="receipt"):
        api.add_participant(session_id, OWNER_ID)
    row.update(id=AGENT_B, room_id=OWNER_ID)
    with pytest.raises(ValueError, match="receipt"):
        api.add_participant_by_email(session_id, "a@example.org")


def test_room_admin_catalog_and_explicit_agent_join(monkeypatch):
    summary = {"id": AGENT_B, "room_id": OWNER_ID, "title": "Triage", "has_access": False}
    legacy = {"id": ROOM_ID, "room_id": OWNER_ID, "title": None, "token_limit": None, "agent_turn_limit": 0}
    page = {"items": [summary, legacy, {**legacy, "id": AGENT_A, "has_access": True}], "next_cursor": None}
    receipt = {"session_id": ROOM_ID, "agent_id": AGENT_A, "member_grant_id": OWNER_ID, "grant_id": AGENT_B}
    join = ("addRoomAgent", ROOM_ID)
    responses = {("getRoom", OWNER_ID): parent_row(viewer_role="admin"),
                 ("listRoomSessions", OWNER_ID): page, join: receipt}
    requests = patch_transport(monkeypatch, responses)
    api = make_api()
    assert api.get_room(OWNER_ID)["viewer_role"] == "admin"
    assert api.list_room_sessions(OWNER_ID) == page
    assert api.add_room_agent(ROOM_ID, AGENT_A) == receipt
    assert requests[-1]["body"] == {"agent_id": AGENT_A}
    for patch in ({"agent_id": OWNER_ID}, {"session_id": OWNER_ID}, {"grant_id": ""}, {"member_grant_id": None}):
        responses[join] = {**receipt, **patch}
        with pytest.raises(ValueError, match="receipt"):
            api.add_room_agent(ROOM_ID, AGENT_A)
    responses[join] = httpx.Response(403, json={"detail": "Agent unavailable"})
    with pytest.raises(APIError) as exc:
        api.add_room_agent(ROOM_ID, AGENT_A)
    assert exc.value.status_code == 403


def test_session_member_grant_and_period_addressed_revocation(monkeypatch):
    created = {"id": AGENT_B, "session_id": ROOM_ID, "room_id": None, "role": "member", "subject_type": "agent",
               "subject_id": AGENT_A, "member_grant_id": OWNER_ID, "revoked_at": None}
    created = grant_period(**created)
    revoked = dict(created, revoked_at="2026-11-12T10:00:01Z", revoked_by_id=OWNER_ID, revoked_by_type="user")
    requests = patch_transport(monkeypatch, {("issueSessionMember", ROOM_ID, AGENT_B): created,
                                             ("revokeSessionMember", ROOM_ID, AGENT_B): revoked})
    api = make_api()
    assert api.issue_member("room_sessions", ROOM_ID, AGENT_B, subject_type="agent",
                            subject_id=AGENT_A, member_grant_id=OWNER_ID) == created
    assert requests[0]["body"] == {"subject_type": "agent", "subject_id": AGENT_A, "member_grant_id": OWNER_ID}
    assert api.revoke_member("room_sessions", ROOM_ID, AGENT_B) == revoked


def test_create_room_exact_wire_and_default_readback(monkeypatch):
    requests = patch_transport(monkeypatch, {("createRoom",): {"id": OWNER_ID,"session_id": ROOM_ID}})
    room = make_api().create_room([AGENT_A, AGENT_B], title="Build triage",
                                  purpose="Investigate CI failures.",
                                  style="Concise technical discussion.",
                                  rules=["Respond with new information only."])
    assert len(requests) == 1
    request = requests[0]
    assert request["op"] == "createRoom"
    assert request["body"] == {
        "title": "Build triage",
        "purpose": "Investigate CI failures.",
        "style": "Concise technical discussion.",
        "rules": ["Respond with new information only."],
        "agents": [AGENT_A, AGENT_B],
        "token_limit": None,
        "agent_turn_limit": None,
    }
    assert room["id"] != room["session_id"]


def test_create_room_defaults_send_documented_body(monkeypatch):
    requests = patch_transport(monkeypatch, {("createRoom",): {"id": OWNER_ID,"session_id": ROOM_ID}})
    make_api().create_room([AGENT_A])
    assert requests[0]["body"] == {
        "title": None, "purpose": "", "style": "", "rules": [],
        "agents": [AGENT_A], "token_limit": None, "agent_turn_limit": None,
    }


def test_create_room_passes_explicit_policy_knobs(monkeypatch):
    requests = patch_transport(monkeypatch, {
        ("createRoom",): room_row(
            token_limit=100000, agent_turn_limit=0, configured_agent_turn_limit=0,
        ),
    })
    room = make_api().create_room([AGENT_A], token_limit=100000, agent_turn_limit=0)
    body = requests[0]["body"]
    assert body["token_limit"] == 100000 and body["agent_turn_limit"] == 0
    assert room["session_id"] == ROOM_ID


def test_create_room_and_child_send_verbatim_first_message_and_reject_nul(monkeypatch):
    requests = patch_transport(monkeypatch, {
        ("createRoom",): {"id": OWNER_ID, "session_id": ROOM_ID},
        ("createRoomSession", OWNER_ID): child_row(),
    })
    api = make_api()
    verbatim = "  \tFirst message text\r\n  "
    api.create_room([AGENT_A], first_message=verbatim)
    api.create_room_session(OWNER_ID, [AGENT_A], first_message="   ")
    assert requests[0]["body"]["firstMessage"] == verbatim
    assert requests[1]["body"]["firstMessage"] == "   "
    with pytest.raises(ValueError, match="Room"):
        api.create_room([AGENT_A], first_message="bad\x00")
    with pytest.raises(ValueError, match="Room"):
        api.create_room_session(OWNER_ID, [AGENT_A], first_message="bad\x00")
    assert len(requests) == 2


def test_get_room_exact_wire(monkeypatch):
    requests = patch_transport(monkeypatch, {("getRoom", OWNER_ID): parent_row()})
    room = make_api().get_room(OWNER_ID)
    assert len(requests) == 1
    request = requests[0]
    assert request == {"op": "getRoom", "roomId": OWNER_ID}
    assert room["id"] == OWNER_ID
    assert room["status"] == "live"


@pytest.mark.parametrize("title", [" 文 ", None])
def test_rename_room_and_session(monkeypatch, title):
    stored = title.strip() if title else None
    requests = patch_transport(monkeypatch, {
        ("updateRoom", OWNER_ID): parent_row(title=stored),
        ("renameSession", ROOM_ID): dict(id=ROOM_ID, summary_text=stored, private=False, participants=[],
                                         meta={}, created_at="2026-01-01T00:00:00Z", updated_at="2026-01-01T00:00:00Z"),
    })
    api = make_api()
    assert api.rename_room(OWNER_ID, title)["title"] == stored
    assert api.rename_room_session(ROOM_ID, title).summary_text == stored
    assert requests[0]["roomId"] == OWNER_ID and requests[1]["sessionId"] == ROOM_ID
    assert [r["body"] for r in requests] == [{"title": title}, {"title": title}]


def test_update_room_omits_unsupplied_fields(monkeypatch):
    requests = patch_transport(
        monkeypatch,
        {("updateRoom", OWNER_ID): parent_row(title="New focus", status="archived")},
    )
    room = make_api().update_room(OWNER_ID, title="New focus", status="archived")
    assert requests[0]["body"] == {"title": "New focus", "status": "archived"}
    assert requests[0]["op"] == "updateRoom"
    assert room["title"] == "New focus"


@pytest.mark.parametrize("patch,expected", [
    ({"purpose": "Only this"}, {"purpose": "Only this"}),
    ({"style": "  文\n"}, {"style": "  文\n"}),
    ({"purpose": None}, {"purpose": None}),
    ({"rules": None}, {"rules": None}),
    ({"rules": []}, {"rules": []}),
    ({"token_limit": None}, {"token_limit": None}),
    ({"agent_turn_limit": 5}, {"agent_turn_limit": 5}),
])
def test_update_room_null_semantics(monkeypatch, patch, expected):
    requests = patch_transport(monkeypatch, {("updateRoom", OWNER_ID): parent_row(agent_turn_limit=patch.get("agent_turn_limit"))})
    make_api().update_room(OWNER_ID, **patch)
    assert requests[0]["body"] == expected


def test_update_room_sends_empty_patch_when_nothing_supplied(monkeypatch):
    requests = patch_transport(monkeypatch, {("updateRoom", OWNER_ID): parent_row()})
    make_api().update_room(OWNER_ID)
    assert requests[0]["body"] == {}


def test_delete_room_exact_wire_and_tombstone_receipt(monkeypatch):
    requests = patch_transport(
        monkeypatch,
        {("deleteRoom", OWNER_ID): parent_row(status="deleted")},
    )
    room = make_api().delete_room(OWNER_ID)
    assert len(requests) == 1
    request = requests[0]
    assert request == {"op": "deleteRoom", "roomId": OWNER_ID}
    assert room["status"] == "deleted"


def test_create_room_message_exact_wire_and_readback(monkeypatch):
    requests = patch_transport(
        monkeypatch, {("createRoomMessage", ROOM_ID): message_row(message_id=AGENT_A, reply_to="msg-0")},
    )
    message = make_api().create_room_message(
        ROOM_ID, "Can you look at the build failure?", message_id=AGENT_A, reply_to="msg-0",
    )
    assert len(requests) == 1
    request = requests[0]
    assert request["sessionId"] == ROOM_ID and request["op"] == "createRoomMessage"

    assert request["body"] == {
        "message_id": AGENT_A, "body": "Can you look at the build failure?", "reply_to": "msg-0",
    }
    assert message == RoomMessage(
        session_id=ROOM_ID, message_id=AGENT_A, seq=7, epoch_id="epoch-1",
        sender_id=OWNER_ID, sender_kind="user", sender_name="Dmitry",
        body="Can you look at the build failure?", reply_to="msg-0",
        created_at="2026-11-12T10:05:00Z", fanout={AGENT_A: True, AGENT_B: False},
    )


def test_create_room_message_omits_absent_reply_to(monkeypatch):
    requests = patch_transport(
        monkeypatch, {("createRoomMessage", ROOM_ID): message_row(message_id=AGENT_A)},
    )
    make_api().create_room_message(ROOM_ID, "hello", message_id=AGENT_A)
    assert requests[0]["body"] == {"body": "hello", "message_id": AGENT_A}


def test_room_message_raw_session_id(monkeypatch):
    sid = "platform/odd id?#%"
    calls = patch_transport(monkeypatch, {("createRoomMessage", sid): message_row(session_id=sid, message_id=AGENT_A)})
    make_api().create_room_message(sid, "hello", message_id=AGENT_A)
    assert calls[0]["sessionId"] == sid


@pytest.mark.parametrize("status", [401, 403, 404, 422])
def test_room_errors_propagate_without_fallback(monkeypatch, status):
    denied = httpx.Response(status, json={"detail": "Only the room owner may manage this room"})
    requests = patch_transport(monkeypatch, {
        ("createRoom",): denied,
        ("getRoom", ROOM_ID): denied,
        ("updateRoom", ROOM_ID): denied,
        ("createRoomMessage", ROOM_ID): denied,
    })
    api = make_api()
    with pytest.raises(APIError) as exc:
        api.create_room([AGENT_A])
    assert exc.value.status_code == status
    with pytest.raises(APIError):
        api.get_room(ROOM_ID)
    with pytest.raises(APIError):
        api.update_room(ROOM_ID, title="x")
    with pytest.raises(APIError):
        api.create_room_message(ROOM_ID, "hello")
    assert len(requests) == 4


@pytest.mark.parametrize("overrides", [
    {"kind": "dm"}, {"id": None}, {"agent_turn_limit": None}, {"setup_revision": "3"},
    {"token_limit": True}, {"rules": "be nice"}, {"agents": [{"agent_id": AGENT_A}]},
])
def test_room_record_rejects_malformed_responses(overrides):
    with pytest.raises(ValueError):
        RoomRecord.from_dict(room_row(**overrides))


@pytest.mark.parametrize("overrides", [
    {"seq": "7"}, {"fanout": {AGENT_A: "yes"}}, {"body": None}, {"sender_kind": None},
])
def test_room_message_rejects_malformed_responses(overrides):
    with pytest.raises(ValueError):
        RoomMessage.from_dict(message_row(**overrides))


def test_room_helpers_use_the_sessions_transport_scope():
    api = make_api()
    assert api._room_commands._key == "caller-key"


def test_session_budget_exact_patch_and_configured_effective_receipt(monkeypatch):
    receipt = {"agent_turn_limit": None, "token_limit": 0, "effective_agent_turn_limit": 3, "effective_token_limit": 0}
    requests = patch_transport(monkeypatch, {("getSessionBudgets", ROOM_ID): receipt, ("updateSessionBudgets", ROOM_ID): receipt})
    api = make_api()
    assert api.update_room_session_budgets(ROOM_ID, token_limit=0) == receipt
    assert api.update_room_session_budgets(ROOM_ID, agent_turn_limit=None) == receipt
    assert api.get_room_session_budgets(ROOM_ID) == receipt
    assert [r["body"] for r in requests[:2]] == [{"token_limit": 0}, {"agent_turn_limit": None}]


@pytest.mark.parametrize("override", [None, 0])
def test_child_retains_roster_and_explicit_budget(monkeypatch, override):
    patch_transport(monkeypatch, {("getRoomSession", ROOM_ID): room_row(configured_token_limit=override)})
    child = make_api().get_room_session(ROOM_ID)
    assert child.room_id == OWNER_ID and child.session_id == child.id == ROOM_ID
    assert child.configured_token_limit == override
    assert [(u.user_id,u.role) for u in child.users] == [(OWNER_ID,"owner")]
    missing = room_row(); del missing["configured_token_limit"]
    with pytest.raises(ValueError): RoomRecord.from_dict(missing)


def test_standalone_session_grants_and_budgets_remain_http(monkeypatch):
    calls = []

    def send(self, request, **kwargs):
        calls.append((request.method, request.url.path))
        return httpx.Response(200, json={}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = make_api()
    api.list_grants("sessions", ROOM_ID)
    api.issue_member("sessions", ROOM_ID, AGENT_B, subject_type="agent", subject_id=AGENT_A)
    api.revoke_member("sessions", ROOM_ID, AGENT_B)
    api.get_session_budgets(ROOM_ID)
    api.update_session_budgets(ROOM_ID, token_limit=1)
    prefix = f"/agents/sessions/{ROOM_ID}"
    assert calls == [("GET", f"{prefix}/grants"), ("POST", f"{prefix}/grants/{AGENT_B}"),
                     ("POST", f"{prefix}/grants/{AGENT_B}/revoke"),
                     ("GET", f"{prefix}/budgets"), ("PATCH", f"{prefix}/budgets")]


@pytest.mark.parametrize("field,value", [(None,None),("session_id",OWNER_ID),("session_id",None),
                                           ("message_id",AGENT_B),("message_id",None)])
def test_correlates_room_acceptance(monkeypatch, field, value):
    sid, mid = (v.replace("-", "").upper() for v in (ROOM_ID, AGENT_A))
    row = message_row(message_id=AGENT_A)
    if field and value is None:
        del row[field]
    elif field:
        row[field] = value

    requests = patch_transport(monkeypatch, {("createRoomMessage", sid): row})
    if field:
        with pytest.raises(ValueError, match="Outcome unknown"):
            make_api().create_room_message(sid,"hello",message_id=mid)
    else:
        message = make_api().create_room_message(sid,"hello",message_id=mid)
        assert (message.session_id,message.message_id) == (ROOM_ID,AGENT_A)
    assert requests == [dict(op="createRoomMessage", sessionId=sid, body={"body":"hello","message_id":mid})]
