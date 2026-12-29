import asyncio
import json
from http import HTTPStatus
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

import httpx
import pytest
from websockets.asyncio.server import serve

from hypercli import APIError, HyperCLI

F = json.loads((Path(__file__).parents[2] / "rs-sdk/tests/fixtures/session-operations.json").read_text())


def detail_row(**changes):
    return dict(dict(id=F["session"], meta={}, private=False, participants=[], summary_text=None,
                     created_at="2026-01-01T00:00:00Z", updated_at="2026-01-01T00:00:00Z",
                     head_seq=0, message_count=0, receipts=[]), **changes)


@pytest.fixture(autouse=True)
def forbid_http(monkeypatch):
    monkeypatch.setattr(httpx.Client, "send", lambda *a, **kw: pytest.fail("HTTP fallback"))


def client(server):
    port = server.sockets[0].getsockname()[1]
    return HyperCLI(api_key="product", agent_api_key="agent",
                    agents_ws_url=f"ws://127.0.0.1:{port}/ws?token=old&channel=test", timeout=2)


async def result(ws, cmd, data, status=200, **extra):
    frame = dict(type="roomResult", requestId=cmd["requestId"], op=cmd["op"], status=status, data=data)
    await ws.send(json.dumps({**frame, **extra}))


@pytest.mark.asyncio
async def test_shared_authenticated_commands():
    seen = []
    connections = []

    async def peer(ws):
        connections.append(ws)
        assert ws.request.headers["Authorization"] == "Bearer agent"
        assert parse_qs(urlsplit(ws.request.path).query) == {
            "mode": ["observe"], "roomCommands": ["1"], "channel": ["test"]}
        await ws.send('{"type":"ready","roomCommands":1}')
        async for raw in ws:
            cmd = json.loads(raw)
            assert cmd["type"] == "roomCommand"
            seen.append(cmd)
            await result(ws, cmd, {}, requestId="stale")
            if cmd["op"] == "me":
                await result(ws, cmd, {"user_id": "u", "auth_type": "user"})
            elif cmd["op"] == "listRooms":
                await result(ws, cmd, {"items": [], "next_cursor": cmd["query"]["cursor"]})
            else:
                await result(ws, cmd, {"detail": "denied"}, 403)

    async with serve(peer, "127.0.0.1", 0) as server:
        sdk = client(server)
        api = sdk.deployments
        try:
            pages = await asyncio.gather(*(asyncio.to_thread(api.list_rooms, str(i)) for i in range(5)))
            assert [page["next_cursor"] for page in pages] == list("01234")
            with pytest.raises(APIError) as err:
                await asyncio.to_thread(api.remove_room_reaction, "s", "m", "👍")
            assert err.value.status_code == 403 and err.value.detail == "denied"
            assert (await asyncio.to_thread(sdk.agent.agents_me)).user_id == "u"
            assert seen[-2] == dict(type="roomCommand", op="removeRoomReaction", requestId=seen[-2]["requestId"],
                                    sessionId="s", messageId="m", query={"emoji": "👍"})
            assert len(connections) == 1 and len({c["requestId"] for c in seen}) == len(seen) == 7
        finally:
            await asyncio.to_thread(api.close_room_commands)


@pytest.mark.asyncio
async def test_incremental_room_recovery_and_revocation(monkeypatch):
    sid = F["session"]
    row = dict(session_id=sid, role="assistant", acp={}, seq=1)
    evidence = [dict(F["events"][2], seq=6), dict(F["events"][2], type="room_turn_completed", seq=9)]
    turn = dict(kind="turn", agentId=F["agent"], seq=9, createdAt="2026-01-01T00:00:00Z",
                messageSeq=None)
    calls = []
    snapshots = []
    refresh = asyncio.Event()

    def command(op, **fields):
        assert fields["sessionId"] == sid
        calls.append(op)
        if op == "getMessages":
            if "cursor" in fields["query"]:
                return dict(items=[row], has_more=False)
            return dict(items=[row, dict(row, seq=4)], has_more=True, next_cursor="older")
        assert op == "getRoomEvents"
        return []

    async def peer(ws):
        await ws.send('{"type":"ready"}')
        sub = json.loads(await ws.recv())
        assert sub["roomSync"] == 1 and sub["roomRecentActivity"] is True
        scope = dict(sessionId=sid, requestId=sub["requestId"])

        async def send(kind, **fields):
            await ws.send(json.dumps({**scope, "type": kind, **fields}))

        await send("sessionSubscribed", roomSync=1, roomRecentActivity=True)
        await send("roomSyncGap", requestId="stale", reason="revoked")
        await send("sessionMessage", streamSeq=1, previousMessageSeq=4, message=dict(row, seq=7))
        await send("roomRecentActivity", streamSeq=2, event=turn, events=evidence)
        await send("sessionMessage", streamSeq=3, previousMessageSeq=8, message=dict(row, seq=10))
        await send("sessionMessage", streamSeq=5, previousMessageSeq=10, message=dict(row, seq=15))
        await send("roomRecentActivity", streamSeq=6, event=dict(turn, messageSeq=14), events=evidence)
        await send("roomSyncGap", reason="incomplete")
        await send("roomSyncGap", reason="revoked")
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        await asyncio.wait_for(api.subscribe_room_session(sid, snapshots.append, refresh_event=refresh), 5)
    assert snapshots[-1] is None
    assert [m.seq for m in snapshots[0].messages] == [1, 4]
    assert [m.seq for m in snapshots[2].messages] == [1, 4, 7]
    assert [e["seq"] for e in snapshots[2].events] == [6, 9]
    assert [m.seq for m in snapshots[-2].messages] == [1, 4, 7, 10, 15]
    assert calls == ["getMessages", "getMessages", "getRoomEvents"] * 5


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["legacy", "bool", "lost", "op", "status", "timeout", 307, 308])
async def test_no_replay_or_downgrade(failure):
    seen = []

    async def peer(ws):
        await ws.send(json.dumps(dict(type="ready", roomCommands={"legacy": None, "bool": True}.get(failure, 1))))
        async for raw in ws:
            cmd = json.loads(raw)
            seen.append(cmd)
            if failure == "lost":
                return
            if failure == "timeout":
                continue
            if isinstance(failure, int):
                await result(ws, cmd, dict(message_id=cmd["body"]["message_id"]), status=failure)
                continue
            await result(ws, cmd, {}, status=True if failure == "status" else 201,
                         op="wrong" if failure == "op" else cmd["op"])

    async with serve(peer, "127.0.0.1", 0) as server:
        api = client(server).deployments
        try:
            with pytest.raises((ValueError, ConnectionError, APIError)) as error:
                await asyncio.to_thread(api.create_room_message, "s", "once")
            if failure in ("legacy", "bool"):
                assert seen == []
            else:
                assert len(seen) == 1
                mid = seen[0]["body"]["message_id"]
                assert UUID(mid).version == 4 and mid in str(error.value)
                assert "Outcome unknown" in str(error.value)
                if isinstance(failure, int):
                    assert error.value.status_code == failure
        finally:
            await asyncio.to_thread(api.close_room_commands)


@pytest.mark.asyncio
async def test_late_commit_can_only_be_retried_explicitly():
    seen = []

    async def peer(ws):
        await ws.send('{"type":"ready","roomCommands":1}')
        async for raw in ws:
            cmd = json.loads(raw)
            seen.append(cmd)
            if len(seen) == 1:
                continue
            await result(ws, seen[0], {"stale": True}, 201)
            await result(ws, cmd, {
                "session_id": cmd["sessionId"], "message_id": cmd["body"]["message_id"],
                "seq": 7, "epoch_id": "epoch", "sender_id": "u", "sender_kind": "user",
                "sender_name": "name", "body": cmd["body"]["body"], "fanout": {"agent": False},
            }, 201)

    async with serve(peer, "127.0.0.1", 0) as server:
        api = client(server).deployments
        try:
            with pytest.raises(ConnectionError, match="Outcome unknown"):
                await asyncio.to_thread(api.create_room_message, F["session"], "once", message_id=F["agent"])
            assert len(seen) == 1
            receipt = await asyncio.to_thread(api.create_room_message, F["session"], "once", message_id=F["agent"])
            assert receipt.message_id == F["agent"] and receipt.fanout == {"agent": False}
            assert len(seen) == 2 and seen[0]["requestId"] != seen[1]["requestId"]
            assert seen[0]["body"] == seen[1]["body"] == {"body": "once", "message_id": F["agent"]}
        finally:
            await asyncio.to_thread(api.close_room_commands)


@pytest.mark.asyncio
async def test_redirect_never_forwards_bearer():
    paths = []

    def redirect(connection, request):
        paths.append(request.path)
        response = connection.respond(HTTPStatus.TEMPORARY_REDIRECT, "redirect")
        response.headers["Location"] = "/other"
        return response

    async with serve(pytest.fail, "127.0.0.1", 0, process_request=redirect) as server:
        with pytest.raises(ValueError, match="redirected"):
            await asyncio.to_thread(client(server).deployments.list_rooms)
    assert len(paths) == 1


@pytest.mark.asyncio
async def test_room_sync_requires_integer_ack():
    async def peer(ws):
        await ws.send('{"type":"ready"}')
        sub = json.loads(await ws.recv())
        await ws.send(json.dumps({**sub, "type": "sessionSubscribed", "roomSync": True}))
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server:
        with pytest.raises(ValueError, match="roomSync"):
            await client(server).deployments.subscribe_room_session(F["session"], pytest.fail)


@pytest.mark.asyncio
async def test_roster_refresh_focus_reconnect_and_denial(monkeypatch):
    sid = F["session"]
    refresh = asyncio.Event()
    registrations = []
    snapshots = []
    calls = []

    def command(op, **fields):
        calls.append(op)
        if op == "getMessages":
            return dict(items=[], has_more=False)
        if op == "getRoomEvents":
            return []
        if op == "getSession":
            return detail_row()
        assert op == "getRoomParticipants"
        if calls.count(op) == 3:
            raise APIError(403, "revoked")
        return dict(roomUrl="room", participants=[])

    async def peer(ws):
        await ws.send('{"type":"ready"}')
        sub = json.loads(await ws.recv())
        registrations.append(sub["requestId"])
        await ws.send(json.dumps({**sub, "type": "sessionSubscribed"}))
        if len(registrations) == 1:
            for rid in ("stale", sub["requestId"]):
                await ws.send(json.dumps(dict(type="roomRosterChanged", sessionId=sid, requestId=rid)))
        await ws.wait_closed()

    async def changed(snapshot):
        snapshots.append(snapshot)
        if len(snapshots) == 2:
            refresh.set()
        if len(snapshots) == 3:
            await next(iter(server.connections)).close()

    async with serve(peer, "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        with pytest.raises(APIError):
            await asyncio.wait_for(api.subscribe_room_session(sid, changed, refresh_event=refresh), 5)
    assert len(set(registrations)) == 2
    assert calls.count("getMessages") == calls.count("getRoomEvents") == 2
    assert snapshots[1].detail.id == sid and snapshots[1].participants.room_url == "room"
    assert snapshots[-1] is None


def test_wrong_room_receipts_are_rejected(monkeypatch):
    api = HyperCLI(api_key="agent").deployments
    sid, rid, aid = F["session"], F["room"], F["agent"]
    goal = dict(sessionId=rid, goal="other", goalActive=True, private=False, stale=False, canEdit=True)
    for result, method, args, kwargs in [
        (goal, api.get_room_session_goal, [sid], {}),
        (dict(goal, sessionId=sid), api.set_room_session_goal, [sid, "wanted"], {}),
        (detail_row(id=rid), api.get_room_session_detail, [sid], {}),
        (detail_row(participants="bad"), api.get_room_session_detail, [sid], {}),
        (detail_row(), api.rename_room_session, [sid, "wanted"], {}),
        (dict(id=aid), api.revoke_member, ["rooms", rid, aid], {}),
        (dict(id=aid), api.issue_member, ["room_sessions", sid, aid], dict(subject_type="agent", subject_id=rid)),
    ]:
        monkeypatch.setattr(api._room_commands, "call", lambda *a, **kw: result)
        with pytest.raises(ValueError):
            method(*args, **kwargs)


def test_shared_room_variants_and_membership(monkeypatch):
    api = HyperCLI(api_key="agent").deployments
    sid, rid, aid = F["session"], F["room"], F["agent"]
    calls = []
    goal = dict(sessionId=sid, goal="goal", goalActive=True, private=False, stale=False, canEdit=True)
    member = dict(room_id=rid, subject_id=aid, member_grant_id=sid, email_sent=False)

    def command(op, **fields):
        calls.append((op, fields))
        if op in ("getSessionGoal", "setSessionGoal"):
            return dict(goal, goalActive=op == "getSessionGoal")
        if op == "enrollRoomMember":
            return member
        if op.startswith("list"):
            return []
        if op == "revokeRoomMember":
            return dict(id=aid, room_id=rid, session_id=None, subject_type="agent", subject_id=sid,
                        role="member", created_at="2026-01-01T00:00:00Z", created_by_type="user",
                        created_by_id=rid, revoked_at="2026-01-02T00:00:00Z", revoked_by_type="user",
                        revoked_by_id=rid, member_grant_id=None, issued_under_room_grant_id=rid,
                        revoked_under_room_grant_id=rid, removed_with_member_grant_id=None)
        assert op == "setRoomPermission"
        return detail_row(participants=[dict(kind="agent", participant_id=aid, internal_session_id="native",
                                            room_permission=dict(mode="ask", revision=5, grant_id=rid))])

    monkeypatch.setattr(api._room_commands, "call", command)
    expected = api.get_room_session_goal(sid)
    api.set_room_session_goal(sid, "goal", active=False, expected=expected)
    assert api.enroll_room_member(rid, user_id=aid) == member
    api.list_grants("rooms", rid, "cursor")
    api.list_grants("room_sessions", sid)
    api.revoke_member("rooms", rid, aid)
    permission = dict(agent_id=aid, native_session_id="native", grant_id=rid, expected_revision=4, mode="ask")
    api.set_room_permission(sid, **permission)
    assert calls == [
        ("getSessionGoal", dict(sessionId=sid)),
        ("setSessionGoal", dict(sessionId=sid, body=dict(goal="goal", goal_active=False,
                                                        expected=dict(goal="goal", goal_active=True)))),
        ("enrollRoomMember", dict(roomId=rid, body=dict(user_id=aid))),
        ("listRoomGrants", dict(roomId=rid, query=dict(cursor="cursor"))),
        ("listSessionGrants", dict(sessionId=sid, query={})),
        ("revokeRoomMember", dict(roomId=rid, grantId=aid)),
        ("setRoomPermission", dict(sessionId=sid, body=permission)),
    ]
