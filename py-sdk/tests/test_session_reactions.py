"""Session reaction metadata, product event frames and Room commands.

Mirrors ts-sdk tests/session-reactions.test.ts and the room reactions /
attachments / mentions suites of tests/rooms.test.ts, plus the deployment
event-stream product frames (ts agents.ts subscribe) and the observer's
unknown-frame tolerance.
"""
import asyncio
import json

import httpx
import pytest
from websockets.asyncio.server import serve

from hypercli import HyperCLI
from hypercli.agents import (
    DeploymentEventStreamError,
    Deployments,
    RoomCreatedEvent,
    RoomInvitationsChangedEvent,
    RoomAccessChangedEvent,
    RoomCatalogChangedEvent,
    RoomSessionTitleChangedEvent,
    RunnerPresenceEvent,
)
from hypercli.sessions import (
    SessionMessage,
    SessionReactionError,
    apply_session_reaction_operation,
    newer_session_message_meta,
    parse_session_reaction_operation,
    session_message_meta_from_wire,
    session_reaction_display,
)


def make_deployments(api_base: str) -> Deployments:
    return HyperCLI(api_key="fixture-key", agents_api_base_url=api_base).deployments


REACTION_EVENT = {
    "type": "addReaction", "agent_id": "agent-1", "message_id": "message-1",
    "session_id": "session-1", "seq": 1,
    "target": {"source": "telegram:chat", "account": "telegram:bot", "workspace": None,
               "channel": "telegram:chat", "thread": None, "message": "telegram:chat:message-1"},
    "actor": {"id": "telegram:bot:chat:bot2", "isBot": True},
    "reaction": {"kind": "unicode", "value": "👍"}, "receipt": None,
    "meta": {
        "reactionSupport": "supported", "reactionsComplete": False,
        "reactionUpdatedAt": "2026-10-17T12:00:00.000002Z",
        "reactions": {
            "unicode:👍": {"count": 2, "actorsComplete": True, "actors": {
                "telegram:bot:chat:user1": {"isBot": False, "receipt": "private-native-receipt"},
                "telegram:bot:chat:bot2": {"isBot": True, "receipt": None}}},
            "custom:teams:reaction:heart": {"count": None, "actorsComplete": False, "actors": {
                "teams:tenant:user1": {"isBot": False, "receipt": None}}},
        },
    },
}

MESSAGE_ROW = {
    "session_id": "session-1", "seq": 1, "message_id": "message-1", "role": "user",
    "participant_kind": "user", "participant_id": "user-1",
    "acp": {"type": "user_message", "text": "Existing external message"},
    "meta": {
        "reactionSupport": "supported", "reactionsComplete": False,
        "reactionUpdatedAt": "2026-10-17T12:00:00.000001Z",
        "reactions": {},
    },
}

ROOM_META = {
    "reactions": {
        "unicode:👍": {
            "count": 1,
            "actors": {"user:11111111-1111-4111-8111-111111111111": {"isBot": False, "receipt": None}},
            "actorsComplete": True,
        },
    },
    "reactionSupport": "supported",
    "reactionsComplete": True,
    "reactionUpdatedAt": "2026-11-12T10:06:00.000000Z",
}


def _group_fixture():
    group = REACTION_EVENT["meta"]["reactions"]["unicode:👍"]
    return {
        "reactions": {"unicode:👍": {**group}},
        "reactionSupport": "supported",
        "reactionsComplete": False,
        "reactionUpdatedAt": "2026-10-17T12:00:00.000002Z",
    }


# ---------------------------------------------------------------------------
# Metadata validation (ts session-reactions.test.ts)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_group", [
    {"count": -1}, {"count": 1.5}, {"count": 1}, {"count": None}, {"count": 3}, {"extra": True},
    {"actors": None}, {"actors": {"unscoped": {"isBot": False, "receipt": None}}},
    {"actors": {"teams:u": {"isBot": "false", "receipt": None}}},
    {"actors": {"teams:u": {"isBot": False, "receipt": 42}}},
    {"actors": {"teams:u": {"isBot": False, "receipt": None, "extra": True}}},
])
@pytest.mark.parametrize("mutate", [("meta",), ("event",)])
def test_rejects_malformed_metadata_before_delivering_state(bad_group, mutate):
    def meta_payload():
        if mutate[0] == "meta":
            return {**_group_fixture(), "reactions": {"unicode:👍": bad_group}}
        return {**REACTION_EVENT["meta"], "reactions": {"unicode:👍": bad_group}}

    with pytest.raises(SessionReactionError):
        session_message_meta_from_wire(meta_payload())


@pytest.mark.parametrize("meta", [
    None,
    {"reactions": None, "reactionSupport": "supported", "reactionsComplete": False},
    {**_group_fixture(), "extra": True},
    *[{**_group_fixture(), "reactionUpdatedAt": stamp} for stamp in (
        "zzzz", "2026-02-30T12:00:00.000001Z", "2026-10-17T24:00:00.000001Z",
        "0000-01-01T00:00:00.000001Z", "2026-10-17T12:00:00.001Z")],
    {**_group_fixture(), "reactionSupport": "unknown", "reactionsComplete": True},
    *[{**REACTION_EVENT["meta"], "reactions": {key: REACTION_EVENT["meta"]["reactions"]["unicode:👍"]}}
      for key in ("bad:👍", "custom:unscoped", "unicode:")],
])
def test_rejects_malformed_metadata_envelopes(meta):
    with pytest.raises(SessionReactionError):
        session_message_meta_from_wire(meta)


def test_legacy_rollout_receipt_must_fail_revalidation_when_malformed():
    """ts carries legacy receipts through verbatim and fails the whole read
    when re-validation rejects them (sessions.ts:186-194)."""
    def legacy(receipt):
        return {
            "reactions": [{"reaction": {"kind": "custom", "value": "teams:heart"},
                           "count": None,
                           "actors": [{"actor": {"id": "teams:user", "isBot": False},
                                       "receipt": receipt}],
                           "actorsComplete": False}],
            "reactionSupport": "supported", "reactionsComplete": False,
        }

    # A legitimate null receipt reads fine and stays wire-faithful.
    meta = session_message_meta_from_wire(legacy(None))
    group = meta.reactions["custom:teams:heart"]
    assert group.actors["teams:user"].receipt is None
    assert group.actors["teams:user"].is_bot is False

    # A non-string receipt is malformed, never coerced to null.
    for bad in (42, True, []):
        with pytest.raises(SessionReactionError, match="Invalid session reaction metadata"):
            session_message_meta_from_wire(legacy(bad))


@pytest.mark.asyncio
async def test_non_dict_frames_after_ready_are_ignored_without_teardown():
    """ts drops shape-gate failures on the deployment stream (agents.ts:4551-4580)."""
    transition = {"type": "deployment.transition", "agent_id": "agent-1", "state": "RUNNING"}
    frames = [
        json.dumps(123),
        json.dumps("just a string"),
        json.dumps(transition),
        json.dumps([{"type": "roomReaction"}]),
        json.dumps({"type": "deployment.transition", "agent_id": "agent-2"}),
    ]
    events: list = []
    stop = asyncio.Event()
    sent = asyncio.Event()

    async def handler(ws):
        await ws.send(json.dumps({"type": "ready"}))
        for frame in frames:
            await ws.send(frame)
        sent.set()
        await ws.wait_closed()

    async with serve(handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        api = make_deployments(f"http://127.0.0.1:{port}/agents")
        api._post = lambda path, json=None, headers=None: {
            "token": "fixture-token", "ws_url": f"ws://127.0.0.1:{port}/ws/deployments"}
        task = asyncio.create_task(api.subscribe(events.append, stop_event=stop))
        try:
            await asyncio.wait_for(sent.wait(), 10)
            await asyncio.sleep(0.2)
            stop.set()
            await asyncio.wait_for(task, 10)
        finally:
            stop.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    # Only the dict frames matching the gate survive; no stream error fired.
    assert [getattr(event, "type", None) for event in events] == [
        "deployment.transition", "deployment.transition"]


@pytest.mark.asyncio
async def test_runner_presence_dispatches_raw_values_without_fabrication():
    frames = [{"type": "runner.presence", "runner_id": "runner-1",
               "presence": 7, "at": None}]
    events = await run_event_stream(frames)
    assert len(events) == 1
    assert isinstance(events[0], RunnerPresenceEvent)
    assert events[0].presence == 7  # raw dispatch, never coerced to ""
    assert events[0].at is None


def test_unknown_support_without_complete_meta_reads_with_null_stamp():
    meta = session_message_meta_from_wire(
        {"reactions": {}, "reactionSupport": "unknown", "reactionsComplete": False})
    assert meta.reaction_updated_at is None
    assert meta.reactions == {}


def test_normalizes_legacy_read_arrays_only_at_the_boundary():
    legacy = session_message_meta_from_wire({
        "reactions": [{"reaction": {"kind": "custom", "value": "teams:heart"}, "count": None,
                       "actors": [{"actor": {"id": "teams:user", "isBot": False}, "receipt": None}],
                       "actorsComplete": False}],
        "reactionSupport": "supported", "reactionsComplete": False,
    })
    group = legacy.reactions["custom:teams:heart"]
    assert group.count is None
    assert group.actors_complete is False
    assert group.actors["teams:user"].is_bot is False
    assert legacy.reaction_updated_at is None
    # The live boundary refuses the legacy array shape.
    with pytest.raises(SessionReactionError):
        session_message_meta_from_wire(
            {"reactions": [], "reactionSupport": "supported", "reactionsComplete": False},
            legacy_read=False)


def test_all_six_timestamp_digits_are_compared_not_reparsed_times():
    first = session_message_meta_from_wire(MESSAGE_ROW["meta"])
    newer = session_message_meta_from_wire(REACTION_EVENT["meta"])
    assert newer_session_message_meta(first, newer) is newer
    assert newer_session_message_meta(newer, first) is newer
    # Equal timestamps keep object identity so unchanged rows are untouched.
    duplicate = session_message_meta_from_wire(REACTION_EVENT["meta"])
    assert newer_session_message_meta(newer, duplicate) is newer


def test_display_derenders_reaction_keys():
    assert session_reaction_display("unicode:👍") == "👍"
    assert session_reaction_display("custom:teams:reaction:heart") == \
        "Custom reaction teams:reaction:heart"


# ---------------------------------------------------------------------------
# Snapshot application without count folding
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Session reactions
def test_applies_confirmed_operations_without_folding_counts():
    rows = [SessionMessage.from_dict(MESSAGE_ROW)]
    event = parse_session_reaction_operation(REACTION_EVENT)

    rows = apply_session_reaction_operation(rows, event)
    assert rows[0].meta.reaction_updated_at == REACTION_EVENT["meta"]["reactionUpdatedAt"]

    # Identical retry applies nothing new — same list identity preserved.
    again = apply_session_reaction_operation(rows, parse_session_reaction_operation(REACTION_EVENT))
    assert again is rows or again == rows

    # Stale projection (older stamp) never regresses the row.
    stale = parse_session_reaction_operation({
        **REACTION_EVENT, "session_id": "session-1",
        "meta": {**REACTION_EVENT["meta"], "reactionUpdatedAt": "2026-10-17T12:00:00.000001Z"},
    })
    assert apply_session_reaction_operation(rows, stale) is rows

    # Foreign session or seq never matches.
    foreign = parse_session_reaction_operation({**REACTION_EVENT, "session_id": "other"})
    assert apply_session_reaction_operation(rows, foreign) is rows
    mismatched_seq = parse_session_reaction_operation({**REACTION_EVENT, "seq": 9})
    assert apply_session_reaction_operation(rows, mismatched_seq) is rows

    # A room reaction tick matches by session/message identity only.
    tick = parse_session_reaction_operation({
        "type": "roomReaction", "session_id": "session-1", "message_id": "message-1",
        "meta": {**REACTION_EVENT["meta"], "reactionUpdatedAt": "2026-10-17T12:00:00.000004Z"},
    })
    rows = apply_session_reaction_operation(rows, tick)
    assert rows[0].meta.reaction_updated_at == "2026-10-17T12:00:00.000004Z"


def test_count_folding_is_never_used():
    rows = [SessionMessage.from_dict(MESSAGE_ROW)]
    event = parse_session_reaction_operation(REACTION_EVENT)
    updated = apply_session_reaction_operation(rows, event)[0]
    # The reflected snapshot replaces wholesale; actors and counts come from
    # the event metadata, never from incrementing prior state.
    assert updated.meta.reactions["unicode:👍"].count == 2
    assert set(updated.meta.reactions["unicode:👍"].actors) == {
        "telegram:bot:chat:user1", "telegram:bot:chat:bot2"}


def test_message_page_boundary_rejects_malformed_meta(monkeypatch):
    """ts: 'rejects malformed metadata at both REST and live boundaries'."""
    def send(self, request, **kwargs):
        return httpx.Response(200, json={"items": [{**MESSAGE_ROW, "meta": {
            "reactions": {"nocolon": {"count": 1, "actors": {}, "actorsComplete": True}},
            "reactionSupport": "supported", "reactionsComplete": False}}],
            "next_cursor": None, "has_more": False}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = make_deployments("https://example.test/agents")
    with pytest.raises(SessionReactionError, match="Invalid session reaction metadata"):
        api.get_session_messages("session-1")


def test_message_page_boundary_keeps_meta_absent_and_valid(monkeypatch):
    responses = [
        {"session_id": "session-1", "seq": 3, "role": "assistant",
         "acp": {"type": "assistant_message"}, "message_id": None},
        {**MESSAGE_ROW, "seq": 2},
    ]

    def send(self, request, **kwargs):
        return httpx.Response(200, json={"items": responses,
                                         "next_cursor": None, "has_more": False},
                              request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = make_deployments("https://example.test/agents")
    page = api.get_session_messages("session-1")
    assert page.items[0].meta is None  # older servers omit reaction metadata
    assert page.items[1].meta.reaction_updated_at == "2026-10-17T12:00:00.000001Z"


# ---------------------------------------------------------------------------
# Deployment event stream: product frames (ts agents.ts subscribe)
# ---------------------------------------------------------------------------


async def run_event_stream(frames, *, expect_error=None, error_match=None):
    """Serve one scripted frame sequence; subscribe until the peer closes.

    Returns (events) for success runs, or propagates the stream error for
    ``expect_error`` runs. Unknown frames must never stop the stream on
    their own, so the peer closes the socket after the scripted sequence.
    """
    events: list = []
    stop = asyncio.Event()
    sent = asyncio.Event()

    async def handler(ws):
        await ws.send(json.dumps({"type": "ready"}))
        for frame in frames:
            await ws.send(json.dumps(frame))
        sent.set()
        await ws.wait_closed()

    async with serve(handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        api = make_deployments(f"http://127.0.0.1:{port}/agents")
        api._post = lambda path, json=None, headers=None: {
            "token": "fixture-token", "ws_url": f"ws://127.0.0.1:{port}/ws/deployments"}

        def record(event):
            events.append(event)

        task = asyncio.create_task(api.subscribe(record, stop_event=stop))
        try:
            await asyncio.wait_for(sent.wait(), 10)
            # Drain frames already delivered on the stream before deciding.
            await asyncio.sleep(0.2)
            if expect_error is not None:
                with pytest.raises(expect_error, match=error_match):
                    await asyncio.wait_for(task, 10)
                return None
            stop.set()
            await asyncio.wait_for(task, 10)
        finally:
            stop.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    return events


@pytest.mark.asyncio
@pytest.mark.parametrize("version", [None, True, 1.0, 1], ids=["missing", "bool", "float", "integer"])
async def test_account_room_changes(monkeypatch, version):
    import json
    from uuid import uuid4
    from websockets.asyncio.server import serve
    from hypercli import HyperCLI, RoomMessageCommittedEvent, RoomTitleChangedEvent
    from hypercli.agents import DeploymentEventStreamError

    rid, sid = str(uuid4()), str(uuid4())
    paths, events, ready = [], [], []
    stop = asyncio.Event()

    async def peer(ws):
        paths.append(ws.request.path)
        await ws.send(json.dumps({"type": "ready", **({"roomChanges": version} if version is not None else {})}))
        if type(version) is int:
            notice = dict(type="roomMessageCommitted", room_id=rid, session_id=sid, message_id="opaque", seq=9)
            title = dict(type="roomTitleChanged", room_id=rid)
            for frame in (dict(notice, seq=True), dict(notice, body="excluded"), dict(title, title="excluded"),
                          dict(notice, session_id="bad"), notice, notice, title):
                await ws.send(json.dumps(frame))
        await ws.wait_closed()

    def receive(event):
        events.append(event)
        if isinstance(event, RoomTitleChangedEvent):
            stop.set()

    async with serve(peer, "127.0.0.1", 0) as server:
        api = HyperCLI(api_key="unit").deployments
        url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/ws/deployments"
        monkeypatch.setattr(api, "_post", lambda path: {"token": "ticket", "ws_url": url})
        run = api.subscribe(receive, room_changes=True, on_ready=lambda: ready.append(True), stop_event=stop)
        if type(version) is int:
            await asyncio.wait_for(run, 3)
            assert ready == [True]
            assert events == [RoomMessageCommittedEvent(rid, sid, "opaque", 9), RoomTitleChangedEvent(rid)]
        else:
            with pytest.raises(DeploymentEventStreamError, match="roomChanges"):
                await asyncio.wait_for(run, 3)
            assert not ready and not events
        assert paths == ["/ws/deployments?token=ticket&roomChanges=1"]


@pytest.mark.asyncio
async def test_subscribe_delivers_product_frames_and_ignores_unknowns():
    transition = {"type": "deployment.transition", "agent_id": "agent-1", "state": "RUNNING"}
    presence = {"type": "runner.presence", "runner_id": "runner-1", "presence": "connected",
                "at": "2026-10-17T12:00:00Z"}
    room = {"type": "roomCreated", "room_id": "room-1", "session_id": "session-1", "title": "T"}
    title_tick = {"type": "roomSessionTitleChanged", "room_id": "room-1", "session_id": "session-1"}
    tick = {"type": "roomReaction", "session_id": "session-1", "message_id": "message-1",
            "meta": ROOM_META}
    frames = [
        transition,
        presence,
        {"type": "futureProductFrame", "payload": {"opaque": True}},
        {"type": "roomCreated", "room_id": ""},
        {"type": "runner.presence", "runner_id": 7},
        room,
        dict(REACTION_EVENT),
        {"type": "removeReaction",
         "agent_id": "agent-1", "session_id": "session-1", "seq": 1, "message_id": "message-1",
         "meta": {"reactions": {}, "reactionSupport": "supported", "reactionsComplete": False,
                  "reactionUpdatedAt": "2026-10-17T12:00:00.000003Z"}},
        tick,
        {"type": "roomInvitationsChanged", "room_id": "unexpected"},
        {"type": "roomInvitationsChanged"},
        {"type": "roomAccessChanged", "session_id": "unexpected"},
        {"type": "roomAccessChanged"},
        {"type": "roomSessionTitleChanged", "room_id": "room-1", "session_id": "session-1", "title": "excluded"},
        {"type": "roomSessionTitleChanged", "room_id": "room-1"},
        title_tick,
        {"type": "roomCatalogChanged", "session_id": "unexpected"},
        {"type": "roomCatalogChanged"},
    ]
    events = await run_event_stream(frames)
    by_type = [getattr(event, "type", None) for event in events]
    assert by_type == [
        "deployment.transition", "runner.presence", "roomCreated",
        "addReaction", "removeReaction", "roomReaction", "roomInvitationsChanged", "roomAccessChanged",
        "roomSessionTitleChanged", "roomCatalogChanged",
    ]
    assert isinstance(events[1], RunnerPresenceEvent) and events[1].runner_id == "runner-1"
    assert isinstance(events[2], RoomCreatedEvent) and events[2].room_id == "room-1"
    # Reaction frames arrive as validated operations with parsed metadata.
    assert events[3].meta.reaction_updated_at == "2026-10-17T12:00:00.000002Z"
    assert events[4].meta.reactions == {}
    assert events[5].meta.reactions["unicode:👍"].count == 1
    assert events[6] == RoomInvitationsChangedEvent()
    assert events[7] == RoomAccessChangedEvent()
    assert events[8] == RoomSessionTitleChangedEvent(room_id="room-1", session_id="session-1")
    assert events[9] == RoomCatalogChangedEvent()


@pytest.mark.asyncio
async def test_identity_malformed_product_frames_are_ignored_without_teardown():
    frames = [
        {"type": "roomReaction", "message_id": "message-1", "meta": ROOM_META},
        {"type": "addReaction", "agent_id": "agent-1", "session_id": "session-1",
         "seq": 0, "message_id": "message-1", "meta": ROOM_META},
        {"type": "removeReaction", "agent_id": "agent-1", "session_id": "session-1",
         "seq": 1, "message_id": "", "meta": ROOM_META},
        {"type": "futureProductFrame", "sessionId": "session-9"},
    ]
    # None of these matched the product predicate, so nothing is delivered and
    # the stream stays alive until the scripted close.
    assert await run_event_stream(frames) == []


@pytest.mark.asyncio
async def test_malformed_known_reaction_metadata_fails_the_stream():
    frames = [
        {"type": "roomReaction", "session_id": "session-1", "message_id": "message-1",
         "meta": {"reactions": {"zz": {}}, "reactionSupport": "supported",
                  "reactionsComplete": False}},
    ]
    await run_event_stream(frames, expect_error=DeploymentEventStreamError,
                           error_match="Invalid session reaction metadata")


# ---------------------------------------------------------------------------
# Room commands, binary attachments and session search
# ---------------------------------------------------------------------------


def test_room_reaction_snapshots_and_query(monkeypatch):
    api = make_deployments("https://example.test/agents")
    calls = []

    def command(op, **fields):
        calls.append((op, fields))
        return {"message_id": "msg-1", "meta": ROOM_META}

    monkeypatch.setattr(api._room_commands, "call", command)
    result = api.add_room_reaction("r-1", "msg-1", "👍")
    assert result.message_id == "msg-1"
    assert result.meta.reactions["unicode:👍"].count == 1
    result = api.remove_room_reaction("r-1", "msg-1", "👍")
    assert result.meta.reaction_updated_at == "2026-11-12T10:06:00.000000Z"
    assert calls == [
        ("addRoomReaction", dict(sessionId="r-1", messageId="msg-1", body={"emoji": "👍"})),
        ("removeRoomReaction", dict(sessionId="r-1", messageId="msg-1", query={"emoji": "👍"})),
    ]


def test_room_reaction_rejects_malformed_response(monkeypatch):
    api = make_deployments("https://example.test/agents")
    monkeypatch.setattr(api._room_commands, "call", lambda *a, **kw: {"message_id": "msg-1", "meta": None})
    with pytest.raises(ValueError, match="Invalid room reaction response"):
        api.add_room_reaction("r-1", "msg-1", "👍")


def test_mentions_and_attachment_ids_are_sent_only_when_supplied(monkeypatch):
    calls = []

    def command(op, *, sessionId, body):
        assert op == "createRoomMessage"
        calls.append(body)
        return {"session_id": sessionId, "message_id": body["message_id"], "seq": 5,
                "epoch_id": "e", "sender_id": "u", "sender_kind": "user", "sender_name": "u",
                "body": body["body"], "mentions": body.get("mentions", []), "fanout": {}}

    api = make_deployments("https://example.test/agents")
    monkeypatch.setattr(api._room_commands, "call", command)
    message = api.create_room_message("r-1", "Atlas, look at this.",
                                      mentions=["agent-1"], attachment_ids=["att-1"])
    assert calls[0] == {"message_id": message.message_id, "body": "Atlas, look at this.",
                        "mentions": ["agent-1"], "attachment_ids": ["att-1"]}
    assert message.mentions == ["agent-1"]
    second = api.create_room_message("r-1", "hello")
    assert calls[1] == {"message_id": second.message_id, "body": "hello"}
    assert second.message_id != message.message_id


def test_upload_room_attachment_posts_octet_stream_and_parses_deliveries(monkeypatch):
    captured = {}

    def send(self, request, **kwargs):
        captured["method"] = request.method
        captured["url"] = str(request.url)
        captured["headers"] = dict(request.headers)
        captured["content"] = request.content
        return httpx.Response(200, json={
            "attachment_id": "att-1", "name": "report.pdf", "mime_type": "application/pdf",
            "size": 3,
            "deliveries": [
                {"agent_id": "agent-a", "delivered": True, "reason": None},
                {"agent_id": "agent-b", "delivered": False, "reason": "agent offline"},
            ],
        }, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = make_deployments("https://example.test/agents")
    attachment = api.upload_room_attachment("r-1", b"\x01\x02\x03", "report.pdf", "application/pdf")
    assert captured["method"] == "POST"
    assert captured["url"] == ("https://example.test/agents/sessions/r-1/room/attachments"
                               "?name=report.pdf&mime_type=application%2Fpdf")
    assert captured["headers"]["content-type"] == "application/octet-stream"
    assert captured["content"] == b"\x01\x02\x03"
    assert attachment.attachment_id == "att-1"
    assert attachment.size == 3
    assert [(d.agent_id, d.delivered, d.reason) for d in attachment.deliveries] == [
        ("agent-a", True, None), ("agent-b", False, "agent offline")]


def test_upload_room_attachment_rejects_malformed_payload(monkeypatch):
    def send(self, request, **kwargs):
        return httpx.Response(200, json={
            "attachment_id": "att-1", "name": "report.pdf", "mime_type": "application/pdf",
            "size": 1, "missing_deliveries": True}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = make_deployments("https://example.test/agents")
    with pytest.raises(ValueError, match="Invalid room attachment response"):
        api.upload_room_attachment("r-1", b"x", "report.pdf", "application/pdf")


def test_room_invitations_and_decisions(monkeypatch):
    room, invitation, child = (f"{n:08d}-2222-3333-4444-555555555555" for n in range(1, 4))
    pending = {"invitation_id": invitation, "room_id": room, "session_ids": [child],
               "created_at": "2026-01-01T00:00:00Z", "expires_at": "2026-01-08T00:00:00Z",
               "status": "pending", "email_sent": False, "member_grant_id": None}
    member, grant = (f"{n:08d}-2222-3333-4444-555555555555" for n in (4, 5))
    accepted = {**pending, "status": "accepted", "member_grant_id": member,
                "session_grants": [{"session_id": child, "grant_id": grant}]}
    page = {"invitations": [pending]}
    calls = []

    def command(op, **fields):
        calls.append((op, fields))
        if op in ("listRoomInvitations", "listMyRoomInvitations"):
            return page
        if op == "acceptRoomInvitation":
            return accepted
        status = {"declineRoomInvitation": "declined", "cancelRoomInvitation": "cancelled"}.get(op, "pending")
        return {**pending, "status": status, "private": "omit"}

    api = make_deployments("https://example.test/agents")
    monkeypatch.setattr(api._room_commands, "call", command)
    assert api.invite_room_member(room, email=" guest@example.test ", session_ids=[child]) == pending
    assert api.list_room_invitations(room) == api.list_my_room_invitations() == page
    assert api.get_room_invitation(invitation) == pending
    assert calls == [("inviteRoomMember", dict(roomId=room, body={"email": "guest@example.test", "session_ids": [child]})),
                     ("listRoomInvitations", dict(roomId=room)), ("listMyRoomInvitations", {}),
                     ("getRoomInvitation", dict(invitationId=invitation))]
    assert api.accept_room_invitation(invitation) == accepted
    assert api.decline_room_invitation(invitation)["status"] == "declined"
    assert api.cancel_room_invitation(room, invitation)["status"] == "cancelled"
    assert api.resend_room_invitation(room, invitation) == pending
    assert calls[4:] == [("acceptRoomInvitation", dict(invitationId=invitation)),
                         ("declineRoomInvitation", dict(invitationId=invitation)),
                         ("cancelRoomInvitation", dict(roomId=room, invitationId=invitation)),
                         ("resendRoomInvitation", dict(roomId=room, invitationId=invitation))]
    with pytest.raises(ValueError, match="invitation receipt"):
        api.get_room_invitation(child)

    monkeypatch.setattr(api._room_commands, "call", lambda *args, **kwargs: pytest.fail("unexpected write"))
    with pytest.raises(ValueError, match="Duplicate"):
        api.invite_room_member(room, user_id=member, session_ids=[child, child.replace("-", "")])
    for bad in ({"status": "expired"}, {"room_id": child}, {"session_ids": []},
                {"session_ids": [room]}, {"session_ids": [child, child]}, {"member_grant_id": member}):
        monkeypatch.setattr(api._room_commands, "call", lambda *args, **kwargs: {**pending, **bad})
        with pytest.raises(ValueError):
            api.invite_room_member(room, user_id=member, session_ids=[child])
    for bad in (pending, {**accepted, "invitation_id": child}, {**accepted, "member_grant_id": None},
                {**accepted, "session_grants": None}, {**accepted, "session_grants": []},
                {**accepted, "session_grants": [{"session_id": room, "grant_id": grant}]},
                {**accepted, "session_grants": [{"session_id": child, "grant_id": "invalid"}]},
                {**accepted, "session_grants": accepted["session_grants"] * 2},
                {**accepted, "session_ids": [child, room], "session_grants": [
                    {"session_id": child, "grant_id": grant}, {"session_id": room, "grant_id": grant}]}):
        monkeypatch.setattr(api._room_commands, "call", lambda *args, **kwargs: bad)
        with pytest.raises(ValueError):
            api.accept_room_invitation(invitation)
    monkeypatch.setattr(api._room_commands, "call", lambda *args, **kwargs: {**pending, "status": "expired"})
    with pytest.raises(ValueError):
        api.cancel_room_invitation(room, invitation)
    with pytest.raises(ValueError):
        api.resend_room_invitation(room, invitation)
    with pytest.raises(ValueError):
        api.decline_room_invitation(invitation)


def test_validate_members_window_search_and_set_mode(monkeypatch):
    calls = []

    def send(self, request, **kwargs):
        calls.append((request.method, str(request.url), json.loads(request.content or b"null")))
        url = request.url.path
        if url.endswith("/messages/around"):
            return httpx.Response(200, json={"session_id": "s-1", "focus_seq": 12,
                                             "items": [MESSAGE_ROW]}, request=request)
        if url == "/agents/sessions/search":
            return httpx.Response(200, json={"items": [
                {"session_id": "s-1", "seq": "3", "role": "user", "message_id": "message-1",
                 "excerpt": "hi", "score": 0.5}], "next_cursor": None, "has_more": False},
                request=request)
        if request.url.path.endswith("/discovery"):
            return httpx.Response(200, json={"status": "complete"}, request=request)
        if url == "/agents/sessions/s-1" and request.method == "PATCH":
            return httpx.Response(200, json={"id": "s-1", "mode": "auto",
                                             "created_at": "2026-01-01", "updated_at": "2026-01-02"},
                                   request=request)
        raise AssertionError(f"unexpected request: {request.method} {url}")

    monkeypatch.setattr(httpx.Client, "send", send)
    api = make_deployments("https://example.test/agents")

    def command(op, **fields):
        calls.append((op, fields, fields["body"]))
        if op == "inviteRoomMember":
            return {"room_id": room, "invitation_id": invitation, "session_ids": [], "status": "pending",
                    "created_at": "2026-01-01T00:00:00Z", "expires_at": "2026-01-08T00:00:00Z"}
        assert op == "addRoomParticipant"
        return ROOM_RECORD

    monkeypatch.setattr(api._room_commands, "call", command)
    room, invitation, user = (f"{n:08d}-2222-3333-4444-555555555555" for n in range(1, 4))
    with pytest.raises(ValueError, match="invite_room_member"):
        api.issue_member("rooms", room, invitation, subject_type="user", subject_id=user)
    with pytest.raises(ValueError):
        api.invite_room_member(room)
    with pytest.raises(ValueError):
        api.invite_room_member(room, email="a@x.test", user_id=user)
    assert not calls
    assert api.invite_room_member(room, user_id=user)["status"] == "pending"
    assert calls[0][2] == {"user_id": user, "session_ids": []}

    record = api.add_participant("s-1", "user-2", member_grant_id="mg-1")
    assert record.id == "s-1"
    assert calls[1][2] == {"user_id": "user-2", "member_grant_id": "mg-1"}

    record = api.add_participant_by_email("s-1", " member@example.test ")
    assert calls[2][2] == {"email": "member@example.test"}

    window = api.get_messages_around("s-1", 12, radius=5)
    assert window.focus_seq == 12 and len(window.items) == 1
    assert "radius=5" in calls[3][1]

    page = api.search_transcript("hi", session_id="s-1", limit=10)
    assert page.items[0].seq == 3 and page.items[0].excerpt == "hi"
    assert calls[4][1].startswith("https://example.test/agents/sessions/search?q=hi")

    assert api.get_discovery_status("agent-1") == {"status": "complete"}
    assert "agent_id=agent-1" in calls[5][1]
    assert api.request_discovery("agent-1") == {"status": "complete"}
    assert calls[6][1].endswith("/sessions/discovery?agent_id=agent-1")

    record = api.set_mode("s-1", "auto")
    assert record.mode == "auto"
    assert calls[7][2] == {"mode": "auto"}
    with pytest.raises(ValueError):
        api.set_mode("s-1", "sideways")


ROOM_RECORD = {
    "id": "s-1", "room_id": "room-1", "session_id": "s-1", "kind": "room",
    "purpose": "", "style": "", "rules": [], "owner_id": "user-1",
    "users": [{"user_id": "user-1", "name": "Owner", "role": "owner"}],
    "configured_token_limit": None, "agents": [], "agent_turn_limit": 25,
    "token_limit": None,
    "configured_agent_turn_limit": None, "status": "live", "setup_revision": 0,
}


# ---------------------------------------------------------------------------
# Session observer tolerance (B4)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_session_observer_ignores_unknown_product_frames():
    MESSAGE = {
        "session_id": "s", "seq": 1, "role": "user", "acp": {"type": "user_message", "text": "hi"},
    }
    delivered = []

    async def peer(ws):
        await ws.send(json.dumps({"type": "ready"}))
        subscribe = json.loads(await ws.recv())
        await ws.send(json.dumps({**subscribe, "type": "sessionSubscribed"}))
        # Unknown product frames must not fail the canonical subscription.
        await ws.send(json.dumps({"type": "futureProductFrame", "sessionId": "s"}))
        await ws.send(json.dumps({"sessionId": "s", "not": "even a typed frame"}))
        await ws.send(json.dumps({"type": "roomTyping", "sessionId": "s", "active": True}))
        await ws.send(json.dumps({"type": "sessionMessage", "sessionId": "s", "message": MESSAGE}))
        await ws.wait_closed()

    def handler(event):
        delivered.append(event)

    stop = asyncio.Event()
    async with serve(peer, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        client = HyperCLI(api_key="test", agents_api_base_url=f"http://127.0.0.1:{port}/agents")
        task = asyncio.create_task(
            client.deployments.subscribe_session("s", handler, stop_event=stop))
        deadline = asyncio.get_running_loop().time() + 10
        while len(delivered) < 1 and asyncio.get_running_loop().time() < deadline:
            await asyncio.sleep(0.01)
        stop.set()
        await asyncio.wait_for(task, 5)

    assert len(delivered) == 1
    assert delivered[0].message.acp["text"] == "hi"
