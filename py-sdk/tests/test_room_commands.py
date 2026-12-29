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
    turn = dict(kind="turn", agentId=F["agent"], seq=9, createdAt=evidence[1]["created_at"],
                messageSeq=None)
    calls = []
    snapshots = []
    refresh = asyncio.Event()
    recovered = asyncio.Event()

    def command(op, **fields):
        assert fields["sessionId"] == sid
        calls.append(op)
        if op == "getMessages":
            if "cursor" in fields["query"]:
                return dict(items=[row], has_more=False)
            return dict(items=[dict(row, seq=4), row], has_more=True, next_cursor="older")
        assert op == "getRoomEvents"
        return []

    async def peer(ws):
        await ws.send('{"type":"ready"}')
        sub = json.loads(await ws.recv())
        assert sub["roomSync"] == sub["roomChanges"] == 1 and sub["roomRecentActivity"] is True
        scope = dict(sessionId=sid, requestId=sub["requestId"])

        async def send(kind, **fields):
            await ws.send(json.dumps({**scope, "type": kind, **fields}))

        await send("sessionSubscribed", roomSync=1, roomChanges=1, roomRecentActivity=True)
        await send("roomSyncGap", requestId="stale", reason="revoked")
        await send("sessionMessage", streamSeq=1, previousMessageSeq=4, message=dict(row, seq=7))
        await send("roomRecentActivity", streamSeq=2, event=turn, events=evidence)
        await send("sessionMessage", streamSeq=3, previousMessageSeq=8, message=dict(row, seq=10))
        await send("sessionMessage", streamSeq=5, previousMessageSeq=10, message=dict(row, seq=15))
        await send("roomRecentActivity", streamSeq=6, event=dict(turn, messageSeq=14, seq=16),
                   events=[dict(evidence[0], seq=13, attempt_id="second"),
                           dict(evidence[1], seq=16, attempt_id="second")])
        await send("roomSyncGap", reason="incomplete")
        await asyncio.wait_for(recovered.wait(), 4)
        await send("roomSyncGap", reason="revoked")
        await ws.wait_closed()

    def changed(snapshot):
        snapshots.append(snapshot)
        if len(snapshots) == 7:
            recovered.set()

    async with serve(peer, "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        await asyncio.wait_for(api.subscribe_room_session(sid, changed, refresh_event=refresh), 5)
    assert snapshots[-1] is None
    assert [m.seq for m in snapshots[0].messages] == [1, 4]
    assert [m.seq for m in snapshots[2].messages] == [1, 4, 7]
    assert [e["seq"] for e in snapshots[2].events] == [6, 9]
    assert [m.seq for m in snapshots[-2].messages] == [1, 4, 7, 10, 15]
    # Missing links require looking past a known page. Ordinary gaps stop there.
    full = ["getMessages", "getMessages", "getRoomEvents"]
    overlap = ["getMessages", "getRoomEvents"]
    assert calls == full + full + overlap + full + overlap
    assert [s.incomplete for s in snapshots if s is not None] == [False] * 3 + [True] * 4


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
@pytest.mark.parametrize("flag,value", [("roomSync", True), ("roomChanges", None), ("roomChanges", True), ("roomChanges", 1.0)])
async def test_room_sync_requires_integer_ack(flag, value):
    async def peer(ws):
        await ws.send('{"type":"ready"}')
        sub = json.loads(await ws.recv())
        await ws.send(json.dumps({**sub, "type": "sessionSubscribed", flag: value}))
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server:
        with pytest.raises(ValueError, match=flag):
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
                await ws.send(json.dumps(dict(type="roomSessionChanged", change="roster", streamSeq=1, sessionId=sid, requestId=rid)))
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


def room_row(sid, seq):
    return dict(session_id=sid, role="assistant", acp={}, seq=seq)


ADMITTED = dict(F["events"][2], seq=6)  # room_turn_admitted: attempt "try", epoch "epoch"
COMPLETED = dict(F["events"][2], type="room_turn_completed", seq=9)
TURN = dict(kind="turn", agentId=F["agent"], seq=9, createdAt=COMPLETED["created_at"], messageSeq=None)
OTHER_AGENT = "00000000-0000-4000-8000-000000000009"
SPEECH_ID = "00000000-0000-4000-8000-000000000010"
COMPACTION = dict(kind="compaction", agentId=F["agent"], createdAt="2026-01-01T00:00:00Z",
                  occurrenceId="6f1c1f3e-3b3a-4c4b-9d2e-0a1b2c3d4e5f", status="in_progress")
SMALL_HISTORY = lambda sid: dict(items=[room_row(sid, 4), room_row(sid, 1)], has_more=False)  # noqa: E731


def agent_speech(sid):
    return dict(session_id=sid, role="assistant", seq=7, message_id=SPEECH_ID, participant_kind="agent",
                created_at=ADMITTED["created_at"], participant_id=F["agent"],
                acp=dict(type="room_message", role="assistant", senderKind="agent", body="reply",
                authorId=F["agent"], attemptId=ADMITTED["attempt_id"], epochId=ADMITTED["epoch_id"], messageId=SPEECH_ID))


def keyset_history(sid, total):
    """Newest-first keyset pages like the Backend: has_more is true exactly when an older row exists."""
    def history(cursor, limit):
        head = total if cursor is None else int(cursor) - 1
        low = max(head - 200 + 1, 1)
        items = [room_row(sid, s) for s in range(head, low - 1, -1)]
        more = low > 1
        return dict(items=items, has_more=more, next_cursor=str(low) if more else None)
    return history


def room_peer(script):
    """Observer lane that ACKs roomSync:1 and hands the scripted server `send(kind, **fields)`."""
    async def peer(ws):
        await ws.send('{"type":"ready"}')
        sub = json.loads(await ws.recv())
        assert sub["roomSync"] == sub["roomChanges"] == 1 and sub["roomRecentActivity"] is True
        scope = dict(sessionId=sub["sessionId"], requestId=sub["requestId"])

        async def send(kind, **fields):
            await ws.send(json.dumps({**scope, "type": kind, **fields}))

        await send("sessionSubscribed", roomSync=1, roomChanges=1, roomRecentActivity=True)
        await script(send)
        await ws.wait_closed()
    return peer


@pytest.mark.asyncio
async def test_selected_changes_share_ordinals_and_preserve_freshness(monkeypatch):
    sid = F["session"]
    calls, snapshots, goals = [], [], []
    refresh, done = asyncio.Event(), asyncio.Event()

    def meta(n):
        return dict(reactionSupport="supported", reactionsComplete=True, reactions={},
                    reactionUpdatedAt=f"2026-10-17T12:00:00.00000{n}Z")

    def command(op, **fields):
        assert fields["sessionId"] == sid
        calls.append(op)
        if op == "getMessages":
            return dict(items=[dict(agent_speech(sid), meta=meta(1))], has_more=False)
        if op == "getRoomEvents":
            return []
        if op == "getSession":
            return detail_row(summary_text="exact")
        if op == "getSessionGoal":
            return dict(sessionId=sid, goal="new" if calls.count(op) == 3 else None,
                        goalActive=calls.count(op) == 3, private=False, stale=False, canEdit=True)
        if op == "getRoomParticipants":
            return dict(roomUrl="current", participants=[])
        assert op == "getRoomSession"
        return dict(id=sid, session_id=sid, room_id=F["room"], kind="room", title=None,
                    purpose="", style="", rules=[], agents=[], users=[], owner_id=F["agent"],
                    configured_agent_turn_limit=None, agent_turn_limit=25, token_limit=None,
                    configured_token_limit=None, status="live", setup_revision=4,
                    created_at=TURN["createdAt"], updated_at=TURN["createdAt"])

    async def peer(ws):
        await ws.send('{"type":"ready"}')
        sub = json.loads(await ws.recv())
        assert sub["sessionGoal"] and sub["roomChanges"] == sub["roomSync"] == 1
        await ws.send(json.dumps(dict(sub, type="sessionSubscriptionError", requestId="foreign")))
        await ws.send(json.dumps(dict(sub, type="sessionSubscribed")))

        async def send(kind, ordinal, **values):
            frame = dict(type=kind, sessionId=sid, requestId=sub["requestId"], streamSeq=ordinal)
            await ws.send(json.dumps({**frame, **values}))

        await send("roomReaction", 1, requestId="old", seq=7, messageId=SPEECH_ID, meta=meta(9))
        await send("roomReaction", 1, seq=7, messageId=SPEECH_ID, meta=meta(3))
        await send("roomReaction", 2, seq=7, messageId="other", meta=meta(8))
        await send("roomReaction", 3, seq=7, messageId=SPEECH_ID, meta=meta(2))
        for n, change in enumerate(("title", "permission", "meta", "settings", "roster", "access", "created"), 4):
            await send("roomSessionChanged", n, change=change)
        await send("roomRecentActivity", 11, event=dict(TURN, messageSeq=7), events=[ADMITTED, COMPLETED])
        await ws.send(json.dumps(dict(type="sessionGoal", sessionId=sid, goal="new", goalActive=True,
                                      private=False, stale=False, canEdit=True)))
        await send("sessionMessage", 12, message=room_row(sid, 10), previousMessageSeq=7)
        await asyncio.wait_for(done.wait(), 4)
        await send("roomSyncGap", None, reason="revoked")
        await ws.wait_closed()

    def changed(snapshot):
        snapshots.append(snapshot)
        if snapshot and snapshot.messages[-1].seq == 10:
            if calls.count("getMessages") == 1:
                refresh.set()
            else:
                done.set()

    async with serve(peer, "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        await asyncio.wait_for(api.subscribe_room_session(sid, changed, refresh_event=refresh, on_goal=goals.append), 6)
    assert snapshots[-1] is None
    assert [s.change for s in snapshots[:-1] if s.change] == [
        "title", "permission", "meta", "settings", "roster", "access", "created"]
    assert all(s.messages[0].meta == meta(3) for s in snapshots[1:-1])
    assert snapshots[0].messages[0].meta == meta(1)
    assert snapshots[-2].room.setup_revision == 4 and snapshots[-2].participants.room_url == "current"
    assert [g.goal for g in goals] == [None, None, "new", "new"]
    roster = ["getSession", "getRoomParticipants"]
    assert calls == (["getSessionGoal", "getMessages", "getRoomEvents"] + ["getSession"] * 3 + ["getRoomSession"]
                     + roster * 2 + ["getSessionGoal"] + roster
                     + ["getRoomSession", *roster, "getSessionGoal", "getMessages", "getRoomEvents"])


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["deleted", "denied", "failed"])
async def test_retired_context_is_distinct_from_lost_child_access(monkeypatch, outcome):
    from hypercli import RoomRecord
    sid = F["session"]
    snapshots = []
    done = asyncio.Event()

    def command(op, **fields):
        if op == "getMessages":
            return SMALL_HISTORY(sid)
        if op == "getRoomEvents":
            return []
        if op == "getSession":
            return detail_row()
        assert op == "getRoomParticipants"
        raise APIError(404, "context gone")

    def record(child):
        assert child == sid
        if outcome != "deleted":
            raise APIError(403 if outcome == "denied" else 503, "read failed")
        return RoomRecord(id=sid, session_id=sid, room_id=F["room"], status="deleted")

    def changed(snapshot):
        snapshots.append(snapshot)
        if len(snapshots) == 2:
            done.set()

    async def script(send):
        await send("roomSessionChanged", streamSeq=1, change="access")
        if outcome == "deleted":
            await asyncio.wait_for(done.wait(), 3)
            await send("roomSyncGap", reason="revoked")

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        monkeypatch.setattr(api, "get_room_session", record)
        run = asyncio.wait_for(api.subscribe_room_session(sid, changed), 4)
        if outcome == "deleted":
            await run
            assert snapshots[1].room.status == "deleted" and snapshots[1].participants is None
            assert snapshots[1].messages == snapshots[0].messages and snapshots[-1] is None
        else:
            with pytest.raises(APIError) as error:
                await run
            assert error.value.status_code == (403 if outcome == "denied" else 503)
            assert len(snapshots) == (2 if outcome == "denied" else 1)
            assert (snapshots[-1] is None) == (outcome == "denied")


@pytest.mark.asyncio
async def test_incomplete_burst_coalesces_behind_one_read(monkeypatch):
    import threading
    started, release = threading.Event(), threading.Event()
    done = asyncio.Event()
    calls, snapshots = [], []

    def command(op, **fields):
        calls.append(op)
        if op == "getRoomEvents":
            return []
        if len(calls) == 1:
            started.set()
            assert release.wait(4)
        return SMALL_HISTORY(F["session"])

    def changed(snapshot):
        snapshots.append(snapshot)
        if snapshot and snapshot.messages[-1].seq == 7:
            done.set()

    async def script(send):
        assert await asyncio.to_thread(started.wait, 3)
        for _ in range(12):
            await send("roomSyncGap", reason="incomplete")
        await send("sessionMessage", streamSeq=1, previousMessageSeq=4, message=agent_speech(F["session"]))
        await asyncio.wait_for(buffered.wait(), 3)
        release.set()
        await asyncio.wait_for(done.wait(), 3)
        await send("roomSyncGap", reason="revoked")

    from hypercli.session_subscription import _ObserverConnect
    buffered = asyncio.Event()
    original = _ObserverConnect.__aenter__

    async def observe(self):
        ws = await original(self)
        recv = ws.recv

        async def receive():
            raw = await recv()
            if json.loads(raw)["type"] == "sessionMessage":
                buffered.set()
            return raw

        monkeypatch.setattr(ws, "recv", receive)
        return ws

    monkeypatch.setattr(_ObserverConnect, "__aenter__", observe)
    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        await asyncio.wait_for(api.subscribe_room_session(F["session"], changed), 6)
    assert calls == ["getMessages", "getRoomEvents"] * 2
    assert snapshots[-2].messages[-1].seq == 7 and snapshots[-1] is None


@pytest.mark.asyncio
async def test_revoke_clears_both_recovery_overflows_before_callback():
    from hypercli.session_subscription import RoomSync

    sync = RoomSync(None, None, None, None)
    sync.link_overflow = sync.turn_overflow = True

    async def cleared(handler, value):
        assert value is None
        assert not sync.link_overflow and not sync.turn_overflow

    await sync.revoke(cleared)


@pytest.mark.asyncio
@pytest.mark.parametrize("foreign", [False, True])
async def test_revoke_during_read_prevents_late_snapshot(monkeypatch, foreign):
    import threading
    started, release = threading.Event(), threading.Event()
    snapshots = []

    def command(op, **fields):
        assert op == "getMessages"
        started.set()
        assert release.wait(5)
        return SMALL_HISTORY(F["session"])

    async def script(send):
        assert await asyncio.to_thread(started.wait, 3)
        if foreign:
            await send("sessionSubscriptionError", requestId="retired", message="old")
            await send("sessionSubscriptionError", sessionId=F["room"], message="other")
        await send("roomSyncGap", reason="revoked")

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        try:
            await asyncio.wait_for(api.subscribe_room_session(F["session"], snapshots.append,
                                                             on_ready=lambda: snapshots.append("ready")), 2)
        finally:
            release.set()
    assert snapshots == [None]


@pytest.mark.asyncio
@pytest.mark.parametrize("blocked", ["getMessages", "getRoomEvents", "getSession"])
@pytest.mark.parametrize("speech", [False, True])
async def test_interrupted_recovery_preserves_missing_links(monkeypatch, blocked, speech):
    import threading
    sid = F["session"]
    started, release = threading.Event(), threading.Event()
    snapshots, recent, registrations = [], [], []
    initial, projected, resumed = asyncio.Event(), asyncio.Event(), asyncio.Event()

    def command(op, **fields):
        if op == blocked and projected.is_set() and not started.is_set():
            started.set()
            assert release.wait(5)
        if op == "getSession":
            return detail_row()
        if op == "getMessages":
            return SMALL_HISTORY(sid)
        assert op == "getRoomEvents"
        return [ADMITTED, COMPLETED] if speech and len(registrations) == 2 else []

    def changed(snapshot):
        snapshots.append(snapshot)
        if len(registrations) == 2:
            resumed.set()
        elif snapshot.change == "title":
            projected.set()
        else:
            initial.set()

    async def script(send):
        registrations.append(send)
        if len(registrations) == 1:
            await asyncio.wait_for(initial.wait(), 2)
            await send("roomSessionChanged", streamSeq=1, change="title")
            await asyncio.wait_for(projected.wait(), 2)
            if speech:
                await send("roomRecentActivity", streamSeq=2, event=dict(TURN, messageSeq=7),
                           events=[ADMITTED, COMPLETED])
            else:
                await send("sessionMessage", streamSeq=2, previousMessageSeq=6, message=agent_speech(sid))
            assert await asyncio.to_thread(started.wait, 2)
            await next(iter(server.connections)).close()
            release.set()
        else:
            await asyncio.wait_for(resumed.wait(), 2)
            await send("roomSyncGap", reason="revoked")

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        try:
            await asyncio.wait_for(api.subscribe_room_session(sid, changed, on_room_recent_activity=recent.append), 6)
        finally:
            release.set()
    assert len(registrations) == 2 and len(snapshots) == 4 and snapshots[-1] is None
    assert [m.seq for m in snapshots[-2].messages] == ([1, 4] if speech else [1, 4, 7])
    assert snapshots[-2].incomplete and not snapshots[-2].events
    assert recent == [None, None]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["silence", "gap_silence", "wrong_role", "empty", "future", "recovered"])
async def test_turn_recovery_never_confirms_contradictory_speech(monkeypatch, case):
    sid = F["session"]
    row = agent_speech(sid)
    if case == "wrong_role":
        row["role"] = "user"
    elif case == "empty":
        row["acp"]["body"] = ""
    elif case == "future":
        row["created_at"] = "2099-01-01T00:00:00Z"
    snapshots, recent, calls = [], [], []
    done = asyncio.Event()

    def command(op, **fields):
        calls.append(op)
        if op == "getMessages":
            return dict(items=[row] if case == "silence" or len(calls) > 2 else [], has_more=False)
        return [ADMITTED, COMPLETED] if len(calls) > 2 else []

    def changed(snapshot):
        snapshots.append(snapshot)
        if len(snapshots) == 2:
            done.set()

    async def script(send):
        await send("roomRecentActivity", streamSeq=2 if case == "gap_silence" else 1,
                   event=dict(TURN, messageSeq=None if case.endswith("silence") else 7),
                   events=[ADMITTED, COMPLETED])
        await asyncio.wait_for(done.wait(), 3)
        await send("roomSyncGap", reason="revoked")

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        await asyncio.wait_for(api.subscribe_room_session(sid, changed, on_room_recent_activity=recent.append), 4)
    assert snapshots[0].events == () and snapshots[-1] is None
    if case == "recovered":
        assert not snapshots[1].incomplete and snapshots[1].events == (ADMITTED, COMPLETED)
        assert recent == [dict(TURN, messageSeq=7), None]
    else:
        assert recent == [None] and snapshots[1].incomplete and snapshots[1].events == ()
    assert calls == ["getMessages", "getRoomEvents"] * 2


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", ["agent", "attempt", "epoch", "role", "message", "time", "invalid_id"])
async def test_linked_speech_and_completion_must_match(monkeypatch, bad):
    sid = F["session"]
    row = agent_speech(sid)
    event = dict(TURN, messageSeq=7)
    if bad == "time":
        event["createdAt"] = "2026-01-01T00:00:00Z"
    elif bad == "invalid_id":
        row["message_id"] = row["acp"]["messageId"] = "invalid"
    elif bad == "role":
        row["role"] = "user"
    else:
        row["acp"][{"agent": "authorId", "attempt": "attemptId", "epoch": "epochId", "message": "messageId"}[bad]] = "other"
    snapshots, recent = [], []
    done = asyncio.Event()

    def changed(snapshot):
        snapshots.append(snapshot)
        if len(snapshots) == 2:
            done.set()

    async def script(send):
        await send("roomRecentActivity", streamSeq=1, event=event, events=[ADMITTED, COMPLETED])
        await asyncio.wait_for(done.wait(), 3)
        await send("roomSyncGap", reason="revoked")

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", lambda op, **kw:
                            dict(items=[row], has_more=False) if op == "getMessages" else [])
        await asyncio.wait_for(api.subscribe_room_session(sid, changed, on_room_recent_activity=recent.append), 4)
    assert recent == [None] and snapshots[1].events == ()


@pytest.mark.asyncio
@pytest.mark.parametrize("total,pages,incomplete", [(5000, 10, True), (1500, 8, False)])
async def test_room_recovery_stops_at_known_rows_or_the_page_cap(monkeypatch, total, pages, incomplete):
    sid = F["session"]
    calls, snapshots, synced = [], [], asyncio.Event()

    def command(op, **fields):
        assert fields["sessionId"] == sid
        calls.append(op)
        return keyset_history(sid, total)(fields["query"].get("cursor"), fields["query"]["limit"]) if op == "getMessages" else []

    async def script(send):
        await asyncio.wait_for(synced.wait(), 5)
        synced.clear()
        await send("roomSyncGap", reason="incomplete")  # no new rows: one page, already held
        await asyncio.wait_for(synced.wait(), 5)
        await send("roomSyncGap", reason="revoked")

    def changed(snapshot):
        snapshots.append(snapshot)
        synced.set()

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        await asyncio.wait_for(api.subscribe_room_session(sid, changed), 20)
    # Registration pages to the cap or to the start of history; a gap with no new rows reads one page.
    assert calls == ["getMessages"] * pages + ["getRoomEvents", "getMessages", "getRoomEvents"]
    assert [len(s.messages) for s in snapshots[:-1]] == [min(total, 2000)] * 2
    # incomplete is honest, and stays until a reconciliation reaches the start of history.
    assert [s.incomplete for s in snapshots[:-1]] == [incomplete] * 2
    assert snapshots[-1] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("cursors", [None, ["A", "A"], ["A", "B", "A"]])
async def test_room_recovery_never_walks_an_endless_history(monkeypatch, cursors):
    sid = F["session"]
    calls, snapshots, asked, synced = [], [], [], asyncio.Event()

    def command(op, **fields):
        assert fields["sessionId"] == sid
        calls.append(op)
        if op != "getMessages":
            return []
        cursor = fields["query"].get("cursor")
        if cursors is None:  # a fresh cursor on every page, has_more forever
            following = str(int(cursor) + 1 if cursor else 1)
        else:
            following = cursors[len(asked)] if len(asked) < len(cursors) else None
        asked.append(cursor)
        return dict(items=[room_row(sid, len(asked))], has_more=following is not None, next_cursor=following)

    async def script(send):
        if cursors is None:
            await asyncio.wait_for(synced.wait(), 5)
            await send("roomSyncGap", reason="revoked")

    def changed(snapshot):
        snapshots.append(snapshot)
        synced.set()

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        if cursors is None:
            await asyncio.wait_for(api.subscribe_room_session(sid, changed), 10)
            assert calls == ["getMessages"] * 10 + ["getRoomEvents"]
            assert len(snapshots[0].messages) == 10 and snapshots[0].incomplete is True and snapshots[-1] is None
        else:
            with pytest.raises(ValueError, match="Repeated Room history cursor"):
                await asyncio.wait_for(api.subscribe_room_session(sid, changed), 10)
            assert calls == ["getMessages"] * len(cursors)


@pytest.mark.asyncio
async def test_unresolved_links_never_repeat_a_walk(monkeypatch):
    sid = F["session"]
    calls, snapshots, synced = [], [], asyncio.Event()

    def command(op, **fields):
        assert fields["sessionId"] == sid
        calls.append(op)
        return SMALL_HISTORY(sid) if op == "getMessages" else []

    async def script(send):
        await asyncio.wait_for(synced.wait(), 5)
        # Rows 2, 3 and 8 are filtered for this reader: no history read can produce them.
        await send("sessionMessage", streamSeq=1, previousMessageSeq=3, message=room_row(sid, 7))
        await send("roomRecentActivity", streamSeq=2, event=dict(TURN, messageSeq=8),
                   events=[dict(ADMITTED, seq=5), COMPLETED])
        await send("roomRecentActivity", streamSeq=3, event=dict(TURN, messageSeq=8),
                   events=[dict(ADMITTED, seq=5), COMPLETED])
        await send("sessionMessage", streamSeq=4, previousMessageSeq=3, message=room_row(sid, 15))
        await send("roomSyncGap", reason="revoked")

    def changed(snapshot):
        snapshots.append(snapshot)
        synced.set()

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        await asyncio.wait_for(api.subscribe_room_session(sid, changed), 10)
    # Registration, then one walk per distinct unresolved link (3, then 8); never again.
    assert calls == ["getMessages", "getRoomEvents"] * 3
    assert [[m.seq for m in s.messages] if s else None for s in snapshots] == [[1, 4], [1, 4, 7], [1, 4, 7], [1, 4, 7], [1, 4, 7, 15], None]
    assert snapshots[-2].incomplete and not snapshots[-2].events


@pytest.mark.asyncio
@pytest.mark.parametrize("rows,link,valid", [
    ([ADMITTED, COMPLETED], 7, True),
    ([ADMITTED, COMPLETED], None, True),
    ([dict(ADMITTED, attempt_id="other"), COMPLETED], 7, False),
    ([dict(ADMITTED, epoch_id="other"), COMPLETED], 7, False),
    ([dict(ADMITTED, attempt_id=None), dict(COMPLETED, attempt_id=None)], 7, False),
    ([dict(ADMITTED, epoch_id=""), dict(COMPLETED, epoch_id="")], 7, False),
    ([dict(ADMITTED, created_at="2026-12-01 10:00:00"), COMPLETED], 7, False),
    ([ADMITTED, COMPLETED], 5, False),  # speech before the admission row
    ([ADMITTED, COMPLETED], 6, False),
    ([ADMITTED, COMPLETED], 9, False),  # speech at the completion row
    ([dict(COMPLETED, seq=6), dict(ADMITTED, seq=9)], 7, False),
])
async def test_turn_evidence_binds_one_attempt_epoch_and_bounded_speech(monkeypatch, rows, link, valid):
    sid = F["session"]
    calls, snapshots, recent, synced = [], [], [], asyncio.Event()
    speech = agent_speech(sid)
    if link is None:
        speech["acp"]["attemptId"] = "unrelated"

    def command(op, **fields):
        assert fields["sessionId"] == sid
        calls.append(op)
        return dict(items=[speech, *SMALL_HISTORY(sid)["items"]], has_more=False) if op == "getMessages" else []

    async def script(send):
        await asyncio.wait_for(synced.wait(), 5)
        synced.clear()
        await send("roomRecentActivity", streamSeq=1, event=dict(TURN, messageSeq=link), events=rows)
        await asyncio.wait_for(synced.wait(), 5)
        await send("roomSyncGap", reason="revoked")

    def changed(snapshot):
        snapshots.append(snapshot)
        synced.set()

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        await asyncio.wait_for(api.subscribe_room_session(sid, changed, on_room_recent_activity=recent.append), 10)
    assert snapshots[-1] is None
    if valid:
        assert calls == ["getMessages", "getRoomEvents"]
        assert [e["seq"] for e in snapshots[1].events] == [6, 9] and [e["kind"] for e in recent if e] == ["turn"]
    else:  # the evidence is not merged or announced; one bounded reconciliation decides
        assert calls == ["getMessages", "getRoomEvents"] * 2
        assert snapshots[1].events == () and recent == [None]


@pytest.mark.asyncio
async def test_compaction_notices_arrive_without_a_history_reread(monkeypatch):
    sid = F["session"]
    calls, snapshots, recent, synced = [], [], [], asyncio.Event()

    def command(op, **fields):
        assert fields["sessionId"] == sid
        calls.append(op)
        return SMALL_HISTORY(sid) if op == "getMessages" else []

    async def script(send):
        await asyncio.wait_for(synced.wait(), 5)
        for n, status in enumerate(("in_progress", "completed", "failed"), 1):
            await send("roomRecentActivity", streamSeq=n, event=dict(COMPACTION, status=status))
        await send("roomSyncGap", reason="revoked")

    def changed(snapshot):
        snapshots.append(snapshot)
        synced.set()

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        await asyncio.wait_for(api.subscribe_room_session(sid, changed, on_room_recent_activity=recent.append), 10)
    assert calls == ["getMessages", "getRoomEvents"]
    assert len(snapshots) == 2 and snapshots[-1] is None
    assert [(e["kind"], e["status"]) for e in recent if e] == [
        ("compaction", "in_progress"), ("compaction", "completed")]


@pytest.mark.asyncio
@pytest.mark.parametrize("event", [
    dict(COMPACTION, status="done"),
    dict(COMPACTION, occurrenceId="6F1C1F3E-3B3A-4C4B-9D2E-0A1B2C3D4E5F"),
    dict(COMPACTION, occurrenceId="00000000-0000-0000-0000-000000000000"),
    dict(COMPACTION, extra=1),
    dict(COMPACTION, seq=1),
    dict(COMPACTION, createdAt="2026-02-30T00:00:00Z"),
])
async def test_malformed_compaction_notices_are_not_delivered(monkeypatch, event):
    sid = F["session"]
    calls, snapshots, recent, synced = [], [], [], asyncio.Event()

    def command(op, **fields):
        assert fields["sessionId"] == sid
        calls.append(op)
        return SMALL_HISTORY(sid) if op == "getMessages" else []

    async def script(send):
        await asyncio.wait_for(synced.wait(), 5)
        await send("roomRecentActivity", streamSeq=1, event=event)
        await send("roomSyncGap", reason="revoked")

    def changed(snapshot):
        snapshots.append(snapshot)
        synced.set()

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        await asyncio.wait_for(api.subscribe_room_session(sid, changed, on_room_recent_activity=recent.append), 10)
    assert calls == ["getMessages", "getRoomEvents"] and recent == [None]
    assert [s is None for s in snapshots] == [False, True]


@pytest.mark.asyncio
async def test_foreign_subscription_errors_do_not_end_the_registration(monkeypatch):
    sid = F["session"]
    calls, snapshots, synced = [], [], asyncio.Event()

    def command(op, **fields):
        assert fields["sessionId"] == sid
        calls.append(op)
        return SMALL_HISTORY(sid) if op == "getMessages" else []

    async def script(send):
        await asyncio.wait_for(synced.wait(), 5)
        rows = ((4, 7), (7, 10), (10, 15))
        for n, error in enumerate((dict(requestId="stale"), dict(sessionId=OTHER_AGENT), dict(requestId=None))):
            await send("sessionSubscriptionError", message="rejected", **error)
            synced.clear()
            await send("sessionMessage", streamSeq=n + 1, previousMessageSeq=rows[n][0], message=room_row(sid, rows[n][1]))
            await asyncio.wait_for(synced.wait(), 5)
        await send("sessionSubscriptionError", message="rejected")  # this registration's own rejection

    def changed(snapshot):
        snapshots.append(snapshot)
        synced.set()

    async with serve(room_peer(script), "127.0.0.1", 0) as server:
        api = client(server).deployments
        monkeypatch.setattr(api._room_commands, "call", command)
        with pytest.raises(ValueError, match="^rejected$"):
            await asyncio.wait_for(api.subscribe_room_session(sid, changed), 10)
    assert calls == ["getMessages", "getRoomEvents"]  # a foreign error neither revokes nor walks
    assert [[m.seq for m in s.messages] if s else None for s in snapshots] == [[1, 4], [1, 4, 7], [1, 4, 7, 10], [1, 4, 7, 10, 15], None]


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


@pytest.mark.parametrize("patch", [
    dict(receipts=[False]), dict(created_at="garbage"), dict(updated_at="2026-02-31T00:00:00Z"),
    dict(participants=[dict(kind="agent", participant_id="")]),
    dict(receipts=[dict(role="user", message_id="m", created_at="garbage")]),
])
def test_malformed_room_detail(monkeypatch, patch):
    api = HyperCLI(api_key="agent").deployments
    monkeypatch.setattr(api._room_commands, "call", lambda *a, **kw: detail_row(**patch))
    with pytest.raises(ValueError):
        api.get_room_session_detail(F["session"])


def test_goal_read_only_cannot_confirm_mutation(monkeypatch):
    api = HyperCLI(api_key="agent").deployments
    state = dict(sessionId=F["session"], goal="target", goalActive=True, private=False, stale=False, canEdit=False)
    monkeypatch.setattr(api._room_commands, "call", lambda *a, **kw: state)
    assert not api.get_room_session_goal(F["session"]).can_edit
    with pytest.raises(ValueError):
        api.set_room_session_goal(F["session"], "target")
    state["canEdit"] = True
    assert api.set_room_session_goal(F["session"], "target").can_edit


def test_valid_room_detail_with_receipts(monkeypatch):
    api = HyperCLI(api_key="agent").deployments
    row = detail_row(participants=[dict(kind="agent", participant_id=F["agent"])],
                     head_seq=7, message_count=1,
                     receipts=[dict(message_id="speech", role="assistant", participant_id=F["agent"],
                                    created_at=TURN["createdAt"], delivered_at=None, completed_at=TURN["createdAt"])])
    monkeypatch.setattr(api._room_commands, "call", lambda *a, **kw: row)
    assert api.get_room_session_detail(F["session"]).id == F["session"]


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
