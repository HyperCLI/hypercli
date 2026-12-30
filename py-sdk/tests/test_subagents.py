import asyncio
import json
from pathlib import Path

import pytest
from websockets.asyncio.server import serve

from hypercli import HyperCLI, SubagentError, SubagentObserver, SubagentTranscript
from hypercli.subagents import decode_frame

DATA = json.loads(
    (Path(__file__).parents[2] / "rs-sdk/tests/fixtures/subagent-observation.json").read_text()
)
HISTORY = json.loads(
    (Path(__file__).parents[2] / "rs-sdk/tests/fixtures/subagent-history.json").read_text()
)


def test_shared_product_frames():
    for frame in DATA["responses"] + DATA["events"] + DATA["errors"]:
        assert (
            decode_frame(frame).model_dump(by_alias=True, exclude_unset=True, mode="json") == frame
        )
    row = DATA["events"][1]["item"]
    for update in DATA["updates"] + DATA["unsafeUpdates"]:
        item = {
            **row,
            "acp": {"type": "session/update", "params": {"sessionId": "c7", "update": update}},
        }
        event = {**DATA["events"][1], "item": item}
        if update in DATA["unsafeUpdates"]:
            with pytest.raises(SubagentError, match="invalid_request"):
                decode_frame(event)
        else:
            decode_frame(event)
    for frame in DATA["invalid"]:
        with pytest.raises(SubagentError, match="invalid_request"):
            decode_frame(frame)


async def open_reader(server):
    port = server.sockets[0].getsockname()[1]
    client = HyperCLI(
        api_key="product",
        agent_api_key="agent",
        agents_ws_url=f"ws://127.0.0.1:{port}/ws?token=stale",
    )
    return await client.deployments.open_subagent_observer(
        "dm1", login_token="signed.in.human"
    )


async def ready(ws):
    assert ws.request.path == "/ws?mode=observe&subagentStream=1&subagentHistory=1"
    assert ws.request.headers["Authorization"] == "Bearer signed.in.human"
    await ws.send(json.dumps(DATA["ready"]))


async def reply(ws, i):
    frame = json.loads(await ws.recv())
    assert frame == {**DATA["requests"][i], "requestId": frame["requestId"]}
    await ws.send(json.dumps({**DATA["responses"][i], "requestId": frame["requestId"]}))


async def detail_reply(ws, frame, **fields):
    request = json.loads(await ws.recv())
    kind = "subagentTail" if frame["type"] == "subagentTailResult" else "subagentRead"
    assert request == {
        "type": kind, "sessionId": "dm1", "childId": "c7", "requestId": request["requestId"],
        **fields,
    }
    await ws.send(json.dumps({**frame, "requestId": request["requestId"]}))


@pytest.mark.asyncio
@pytest.mark.parametrize("coverage", ["complete", "partial"])
async def test_subscribe_transcript_independent_viewers_and_live_handoff(coverage):
    resume = asyncio.Event()

    async def peer(ws):
        await ws.send(json.dumps(HISTORY["ready"]))
        await detail_reply(ws, HISTORY["read"])
        await reply(ws, 2)
        await ws.send(json.dumps(HISTORY["events"][0]))
        await detail_reply(ws, {**HISTORY["tail"], "coverage": coverage})
        await detail_reply(ws, {
            **HISTORY["tail"], "items": [], "coverage": coverage, "nextCursor": "shared",
        }, cursor="items")
        await ws.send(json.dumps(HISTORY["events"][1]))
        await detail_reply(ws, {**HISTORY["older"], "coverage": coverage}, cursor="shared")
        await detail_reply(ws, {**HISTORY["read"], "nextCursor": "shared"}, cursor="runs")
        await detail_reply(ws, HISTORY["prior"], cursor="shared")
        await resume.wait()
        await ws.send(json.dumps(HISTORY["events"][2]))
        await reply(ws, 5)
        await ws.wait_closed()

    async with (
        serve(peer, "127.0.0.1", 0) as server,
        await open_reader(server) as a,
        await open_reader(server) as b,
    ):
        viewers = await asyncio.gather(a.subscribe_transcript("c7"), b.subscribe_transcript("c7"))
        assert viewers[0][0] is not viewers[1][0]
        for view, watch in viewers:
            snapshot = view.snapshot()
            assert snapshot.coverage == coverage
            assert snapshot.position == watch.position == "k5"
            assert list(snapshot.runs) == ["r1", "r2"]
            assert snapshot.runs["r1"].stop_reason == "error"
            assert [row.item_id for row in snapshot.items] == ["m", "a", "b"]
            assert snapshot.items[1].exit_code == 0
        resume.set()
        for observer, (view, watch) in zip((a, b), viewers):
            assert (await asyncio.wait_for(watch.next_event(), 2)).position == "k6"
            assert view.snapshot().items[-1].phase == "final"
            await observer.unsubscribe(watch.subscription_id)


@pytest.mark.asyncio
async def test_transcript_folds_each_history_row_once(monkeypatch):
    history = HISTORY["tail"]["items"] + HISTORY["older"]["items"]
    # Split the command's baseline and live completion across page boundaries.
    folds = []
    append = SubagentTranscript._append

    def count_fold(view, row):
        folds.append(row.seq)
        append(view, row)

    monkeypatch.setattr(SubagentTranscript, "_append", count_fold)

    async def peer(ws):
        await ws.send(json.dumps(HISTORY["ready"]))
        await detail_reply(ws, HISTORY["prior"])
        await reply(ws, 2)
        for i, row in enumerate(history):
            more = i + 1 < len(history)
            await detail_reply(ws, {
                **HISTORY["tail"], "items": [row], "hasMore": more,
                "nextCursor": str(i + 1) if more else None,
            }, **({"cursor": str(i)} if i else {}))
            if i == 0:
                await ws.send(json.dumps(HISTORY["events"][0]))
        await reply(ws, 5)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        view, watch = await observer.subscribe_transcript("c7")
        assert view.snapshot().items[1].exit_code == 0
        await observer.unsubscribe(watch.subscription_id)
        assert folds == [10, 11, 12, 13]


@pytest.mark.asyncio
async def test_transcript_requires_history_without_fallback():
    async def peer(ws):
        await ready(ws)
        await reply(ws, 2)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        with pytest.raises(SubagentError, match="unsupported"):
            await observer.subscribe_transcript("c7")
        assert (await observer.subscribe("c7", after="k3")).position == "k3"


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["read", "subscribe"])
async def test_transcript_refusal_never_falls_back(stage):
    async def peer(ws):
        await ws.send(json.dumps(HISTORY["ready"]))
        if stage == "subscribe":
            await detail_reply(ws, HISTORY["read"])
        req = json.loads(await ws.recv())
        assert req["childId"] == "c7" and req["sessionId"] == "dm1"
        assert req["type"] == "subagent" + stage.title()
        await ws.send(json.dumps({
            "type": "subagentError", "requestId": req["requestId"], "code": code,
        }))
        await reply(ws, 0)
        await ws.wait_closed()

    code = "denied" if stage == "read" else "unsupported"
    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        with pytest.raises(SubagentError, match="invalid_request"):
            await observer.subscribe_transcript("")
        with pytest.raises(SubagentError, match=code):
            await observer.subscribe_transcript("c7")
        assert (await observer.list()).items


@pytest.mark.asyncio
async def test_transcript_duplicate_refusal_and_live_revocation():
    async def peer(ws):
        await ws.send(json.dumps(HISTORY["ready"]))
        await detail_reply(ws, HISTORY["prior"])
        await reply(ws, 2)
        await detail_reply(ws, HISTORY["older"])
        await detail_reply(ws, HISTORY["prior"])
        duplicate = json.loads(await ws.recv())
        assert duplicate["type"] == "subagentSubscribe"
        await ws.send(json.dumps({
            "type": "subagentError", "requestId": duplicate["requestId"], "code": "unavailable",
        }))
        await ws.send(json.dumps(HISTORY["events"][0]))
        await ws.send(json.dumps(HISTORY["events"][1]))
        await reply(ws, 0)
        await ws.send(json.dumps({
            "type": "subagentError", "subscriptionId": "watch", "code": "revoked",
        }))
        await reply(ws, 0)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        view, watch = await observer.subscribe_transcript("c7")
        with pytest.raises(SubagentError, match="unavailable"):
            await observer.subscribe_transcript("c7")
        assert (await asyncio.wait_for(watch.next_event(), 2)).position == "k4"
        assert view.snapshot().items[-1].exit_code == 0
        await observer.list()
        await observer.list()
        with pytest.raises(SubagentError, match="revoked"):
            view.snapshot()
        with pytest.raises(SubagentError, match="revoked"):
            await watch.next_event()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure", ["ack", "cut", "coverage", "slot", "runs", "items", "gap", "denied", "revoked"]
)
async def test_transcript_failure_preserves_sibling(failure):
    async def peer(ws):
        await ws.send(json.dumps(HISTORY["ready"]))
        sibling = json.loads(await ws.recv())
        assert sibling["childId"] == "c8"
        await ws.send(json.dumps({
            **DATA["responses"][2], "subscriptionId": "other", "requestId": sibling["requestId"],
        }))
        await detail_reply(ws, HISTORY["read"])
        if failure == "ack":
            req = json.loads(await ws.recv())
            await ws.send(json.dumps({
                **DATA["responses"][2], "requestId": req["requestId"], "position": "wrong",
            }))
        else:
            await reply(ws, 2)
            await detail_reply(ws, HISTORY["tail"])
            if failure == "items":
                await detail_reply(ws, HISTORY["tail"], cursor="items")
            elif failure == "runs":
                await detail_reply(ws, HISTORY["older"], cursor="items")
                await detail_reply(ws, HISTORY["read"], cursor="runs")
            elif failure == "cut":
                await detail_reply(ws, {**HISTORY["older"], "asOf": "other"}, cursor="items")
            elif failure in ("coverage", "slot"):
                # Reject an invalid intermediate page before requesting its continuation.
                page = {**HISTORY["tail"], "nextCursor": "unreachable"}
                if failure == "coverage":
                    page["coverage"] = "partial"
                else:
                    page["items"] = [{**HISTORY["older"]["items"][0], "order": 12}]
                await detail_reply(ws, page, cursor="items")
            else:
                req = json.loads(await ws.recv())
                assert req["cursor"] == "items"
                if failure == "gap":
                    await ws.send(json.dumps(HISTORY["events"][1]))
                elif failure == "denied":
                    await ws.send(json.dumps({
                        "type": "subagentError", "requestId": req["requestId"], "code": "denied",
                    }))
                else:
                    await ws.send(json.dumps({
                        "type": "subagentError", "subscriptionId": "watch", "code": "revoked",
                    }))
                if failure != "gap":
                    await ws.send(json.dumps({**HISTORY["older"], "requestId": req["requestId"]}))
        if failure not in ("denied", "revoked"):
            await reply(ws, 5)
        await ws.send(json.dumps({
            **HISTORY["events"][1], "subscriptionId": "other", "previousPosition": "k3",
        }))
        await reply(ws, 0)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        sibling = await observer.subscribe("c8")
        code = failure if failure in ("denied", "revoked") else "resync_required"
        with pytest.raises(SubagentError, match=code):
            await asyncio.wait_for(observer.subscribe_transcript("c7"), 2)
        assert (await asyncio.wait_for(sibling.next_event(), 2)).position == "k5"
        assert (await observer.list()).items


@pytest.mark.asyncio
@pytest.mark.parametrize("when", ["before_ack", "at_ack", "paging"])
async def test_cancel_transcript_releases_exact_watch(when, monkeypatch):
    cancel = asyncio.Event()
    proceed = asyncio.Event()
    released = asyncio.Event()

    async def peer(ws):
        await ws.send(json.dumps(HISTORY["ready"]))
        await detail_reply(ws, HISTORY["read"])
        req = json.loads(await ws.recv())
        assert req["type"] == "subagentSubscribe" and req["after"] == "k3"
        if when == "before_ack":
            cancel.set()
            await proceed.wait()
        await ws.send(json.dumps({**DATA["responses"][2], "requestId": req["requestId"]}))
        if when == "paging":
            await detail_reply(ws, HISTORY["tail"])
            req = json.loads(await ws.recv())
            assert req["cursor"] == "items"
            cancel.set()
        await reply(ws, 5)
        released.set()
        await reply(ws, 0)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        dispatch = observer._dispatch

        async def cancel_after_ack(frame):
            await dispatch(frame)
            if frame.type == "subagentSubscribed":
                task.cancel()

        if when == "at_ack":
            monkeypatch.setattr(observer, "_dispatch", cancel_after_ack)
        task = asyncio.create_task(observer.subscribe_transcript("c7"))
        if when != "at_ack":
            await asyncio.wait_for(cancel.wait(), 2)
            task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 2)
        proceed.set()
        await asyncio.wait_for(released.wait(), 2)
        assert (await observer.list()).items


@pytest.mark.asyncio
@pytest.mark.parametrize("handshake", DATA["unsupportedReady"])
async def test_observer_requires_current_stream_before_sending_commands(handshake):
    received = []

    async def peer(ws):
        await ws.send(json.dumps(handshake))
        async for message in ws:
            received.append(message)

    async with serve(peer, "127.0.0.1", 0) as server:
        with pytest.raises(SubagentError, match="unsupported"):
            async with await open_reader(server):
                pytest.fail("opened an observer without a current stream")
    assert not received


@pytest.mark.asyncio
async def test_agent_argument_is_rejected_before_dial(monkeypatch):
    def unexpected_dial(*args, **kwargs):
        pytest.fail("unexpected observer connection")

    monkeypatch.setattr("hypercli.subagents._ObserverConnect", unexpected_dial)
    endpoint = "ws://127.0.0.1:1/ws"
    api = HyperCLI(api_key="product", agent_api_key="agent", agents_ws_url=endpoint)
    with pytest.raises(TypeError):
        await api.deployments.open_subagent_observer("dm1", "ivy")
    with pytest.raises(TypeError):
        await SubagentObserver.connect(endpoint, "dm1", "ivy", login_token="product")


@pytest.mark.asyncio
async def test_negotiated_history():
    async def peer(ws):
        assert ws.request.path.endswith("&subagentHistory=1")
        await ws.send(json.dumps(HISTORY["ready"]))
        for key in ("read", "subscribe", "tail", "prior", "older"):
            req = json.loads(await ws.recv())
            frame = DATA["responses"][2] if key == "subscribe" else HISTORY[key]
            assert req.get("cursor") == {"prior": "runs", "older": "items"}.get(key)
            await ws.send(json.dumps({**frame, "requestId": req["requestId"]}))
            if key == "subscribe":
                for event in HISTORY["events"]:
                    await ws.send(json.dumps(event))
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        assert observer.history
        view = SubagentTranscript(await observer.read("c7"))
        await observer.subscribe("c7", transcript=view)
        view.merge_tail(await observer.tail("c7"))
        assert [row.item_id for row in view.snapshot().items] == ["a", "b", "z"]
        view.merge_read(await observer.read("c7", cursor="runs"))
        view.merge_tail(await observer.tail("c7", cursor="items"))
        state = view.snapshot()
        assert state.position == "k6" and state.current_run_id == "r2"
        assert state.runs["r1"].stop_reason == "error"
        assert state.runs["r2"].assignment.parent_session_id == "dm1"
        progress, command, file, final = state.items
        assert progress.phase == "progress" and final.phase == "final"
        assert command.exit_code == 0 and command.result == "Checks passed"
        assert file.action.kind == "file"


@pytest.mark.asyncio
@pytest.mark.parametrize("ack", HISTORY["badAcks"])
async def test_history_ack_must_be_exact(ack):
    async def peer(ws):
        await ws.send(json.dumps({**DATA["ready"], "subagentHistory": ack}))
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server:
        with pytest.raises(SubagentError, match="unsupported"):
            async with await open_reader(server):
                pytest.fail("accepted invalid history acknowledgement")


@pytest.mark.asyncio
async def test_unacknowledged_history_never_exposes_extended_fields():
    async def peer(ws):
        await ready(ws)
        req = json.loads(await ws.recv())
        await ws.send(json.dumps({**HISTORY["read"], "requestId": req["requestId"]}))
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        assert not observer.history
        with pytest.raises(SubagentError, match="invalid_request"):
            await observer.read("c7")


def test_sparse_completion_preserves_action_and_rejects_terminal_regression():
    view = SubagentTranscript(decode_frame(HISTORY["read"], history=True))
    for key in ("tail", "older"):
        view.merge_tail(decode_frame(HISTORY[key], history=True))
    event = HISTORY["events"][0]
    item = event["item"].copy()
    del item["action"]
    view.apply(decode_frame({**event, "item": item}, history=True))
    completed = view.snapshot().items[1]
    assert completed.action.kind == "command" and completed.exit_code == 0
    running = {**HISTORY["older"]["items"][0], "seq": 14, "revision": 6}
    with pytest.raises(SubagentError, match="resync_required"):
        view.apply(decode_frame({
            **event, "previousPosition": "k4", "position": "k5", "item": running,
        }, history=True))


def test_closed_history_fields():
    for frame in [HISTORY[k] for k in ("read", "prior", "tail", "older")] + HISTORY["events"]:
        with pytest.raises(SubagentError):
            decode_frame(frame)
        decode_frame(frame, history=True)
    command = HISTORY["events"][0]["item"]
    for fields in HISTORY["invalidCommandFields"]:
        with pytest.raises(SubagentError):
            decode_frame({**HISTORY["tail"], "items": [{**command, **fields}]}, history=True)
    for frame in [
        DATA["responses"][1],
        {**HISTORY["read"], "assignment": {"parentSessionId": "dm1", "extra": 1}},
        {**HISTORY["tail"], "items": [{**HISTORY["older"]["items"][0], "result": "Too early"}]},
    ]:
        with pytest.raises(SubagentError):
            decode_frame(frame, history=True)


@pytest.mark.parametrize("mismatch", ["cut", "coverage", "slot", "revision", "current", "run"])
def test_history_conflicts_invalidate_transcript(mismatch):
    view = SubagentTranscript(decode_frame(HISTORY["read"], history=True))
    view.merge_tail(decode_frame(HISTORY["tail"], history=True))
    event = decode_frame(HISTORY["events"][0], history=True)
    with pytest.raises(SubagentError, match="resync_required"):
        if mismatch == "run":
            view.merge_read(decode_frame({**HISTORY["prior"], "order": 20}, history=True))
        elif mismatch == "slot":
            view.apply(event.model_copy(update={"item": event.item.model_copy(update={"order": 12})}))
        else:
            view.apply(event)
            if mismatch == "current":
                view.apply(decode_frame({**HISTORY["events"][1], "currentRunId": "r1"}, history=True))
            else:
                page = {**HISTORY["older"]}
                if mismatch == "revision":
                    page["items"] = [{**page["items"][0], "order": 9}]
                elif mismatch == "coverage":
                    page["coverage"] = "partial"
                else:
                    page["asOf"] = "other"
                view.merge_tail(decode_frame(page, history=True))
    with pytest.raises(SubagentError, match="resync_required"):
        view.snapshot()


@pytest.mark.asyncio
async def test_isolated_observer_and_replay():
    async def peer(ws):
        await ready(ws)
        for i in range(3):
            await reply(ws, i)
        for event in DATA["events"]:
            await ws.send(json.dumps(event))
        for i in range(3, 7):
            await reply(ws, i)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        assert (await observer.list()).items[0].child_id == "c7"
        view = SubagentTranscript(await observer.read("c7"))
        watch = await observer.subscribe("c7", transcript=view)
        view.merge_tail(await observer.tail("c7", limit=20))
        view.merge_tail(await observer.tail("c7", cursor="older"))
        state = view.snapshot()
        assert state.position == "k9" and state.current_run_id == "r2"
        assert state.runs["r1"].stop_reason == "error"
        assert state.items[-1].acp.params.update.content.text == "Timer done."
        assert (await watch.next_event()).position == "k4"
        await observer.unsubscribe(watch.subscription_id)
        with pytest.raises(SubagentError):
            await watch.next_event()
        assert (await observer.tail("c7", run_id="r0")).coverage == "unavailable"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "configured,override",
    [("agent-key", None), ("signed.in.user", None), ("agent-key", "other-key")],
)
async def test_observer_uses_session_credential_or_explicit_override(configured, override):
    async def peer(ws):
        assert ws.request.path == "/ws?mode=observe&subagentStream=1&subagentHistory=1"
        assert ws.request.headers["Authorization"] == f"Bearer {override or configured}"
        await ws.send(json.dumps(DATA["ready"]))
        await reply(ws, 0)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        api = HyperCLI(
            api_key="product",
            agent_api_key=configured,
            agents_ws_url=f"ws://127.0.0.1:{port}/ws?token=stale",
        )
        options = {} if override is None else {"login_token": override}
        async with await api.deployments.open_subagent_observer("dm1", **options) as observer:
            assert (await observer.list()).items


@pytest.mark.asyncio
async def test_custom_viewer_url_removes_stale_selectors_and_keeps_dm_in_commands():
    upgrades = []

    async def peer(ws):
        upgrades.append((ws.request.path, ws.request.headers["Authorization"]))
        await ws.send(json.dumps(DATA["ready"]))
        await reply(ws, 0)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        endpoint = (
            f"ws://127.0.0.1:{port}/prefix/ws?route=a&agent_id=one&agent_id=two&agentId=three"
            "&session_id=old&session_id=older&sessionId=other&side=runtime"
            "&backend_session_id=old&backendSessionId=other&route=b&flag="
            "&mode=client&mode=runtime&token=old&token=older&subagentStream=0&subagentStream=2"
        )
        api = HyperCLI(api_key="product", agents_ws_url=endpoint)
        async with await api.deployments.open_subagent_observer("dm1") as observer:
            assert (await observer.list()).items
    assert upgrades == [
        ("/prefix/ws?route=a&route=b&flag=&mode=observe&subagentStream=1&subagentHistory=1", "Bearer product")
    ]


@pytest.mark.asyncio
async def test_empty_credential_and_wrong_endpoint_never_dial():
    api = HyperCLI(api_key="signed.in.human", agents_ws_url="ws://127.0.0.1:1/ws/acp")
    for token in ("", "a b", "a\nb"):
        with pytest.raises(SubagentError, match="denied"):
            await api.deployments.open_subagent_observer("dm1", login_token=token)
    with pytest.raises(SubagentError, match="invalid_request"):
        await api.deployments.open_subagent_observer("dm1", login_token="signed.in.human")


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["revoked", "denied"])
async def test_withdrawal_fences_pending_tail_and_queued_events(code):
    async def peer(ws):
        await ready(ws)
        await reply(ws, 1)
        await reply(ws, 2)
        query = json.loads(await ws.recv())
        await ws.send(json.dumps(DATA["events"][0]))
        await ws.send(
            json.dumps({"type": "subagentError", "subscriptionId": "watch", "code": code})
        )
        await ws.send(json.dumps({**DATA["responses"][3], "requestId": query["requestId"]}))
        await reply(ws, 0)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        view = SubagentTranscript(await observer.read("c7"))
        watch = await observer.subscribe("c7", transcript=view)
        with pytest.raises(SubagentError, match=code):
            await observer.tail("c7")
        with pytest.raises(SubagentError, match=code):
            view.snapshot()
        with pytest.raises(SubagentError, match=code):
            await watch.next_event()
        assert (await observer.list()).items


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case", ["legacy", "close", "early", "wrong-position", "wrong-child", "gap"]
)
async def test_watch_failures_are_explicit(case):
    async def peer(ws):
        await ready(ws)
        query = json.loads(await ws.recv())
        ack = {**DATA["responses"][2], "requestId": query["requestId"]}
        if case == "close":
            return
        if case == "legacy":
            await ws.send(
                json.dumps({"type": "sessionSubscriptionError", "requestId": query["requestId"]})
            )
        elif case == "early":
            await ws.send(json.dumps(DATA["events"][0]))
        elif case == "wrong-position":
            await ws.send(json.dumps({**ack, "position": "k9"}))
            await reply(ws, 5)
        else:
            await ws.send(json.dumps(ack))
            event = json.loads(json.dumps(DATA["events"][1]))
            if case == "wrong-child":
                event["previousPosition"] = "k3"
                event["item"]["acp"]["params"]["sessionId"] = "sibling"
            await ws.send(json.dumps(event))
            await reply(ws, 5)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        code = {"legacy": "invalid_request", "close": "unavailable"}.get(case, "resync_required")
        with pytest.raises(SubagentError, match=code):
            watch = await observer.subscribe("c7", after="k3")
            await asyncio.wait_for(watch.next_event(), 2)


@pytest.mark.asyncio
async def test_denial_of_one_watch_leaves_its_sibling_and_fences_old_pages():
    async def peer(ws):
        await ready(ws)
        for child in ("a", "b"):
            query = json.loads(await ws.recv())
            assert query["childId"] == child
            await ws.send(
                json.dumps(
                    {
                        **DATA["responses"][2],
                        "requestId": query["requestId"],
                        "subscriptionId": child,
                    }
                )
            )
        query = json.loads(await ws.recv())
        await ws.send(
            json.dumps({"type": "subagentError", "requestId": query["requestId"], "code": "denied"})
        )
        for child in ("a", "b"):
            await ws.send(json.dumps({**DATA["events"][0], "subscriptionId": child}))
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        first = await observer.subscribe("a")
        other = await observer.subscribe("b")
        with pytest.raises(SubagentError, match="denied"):
            await observer.read("a", cursor="old")
        with pytest.raises(SubagentError, match="denied"):
            await first.next_event()
        assert (await asyncio.wait_for(other.next_event(), 2)).position == "k4"


def test_missing_base_and_pre_tail_buffer_overflow_withdraw_view():
    view = SubagentTranscript(decode_frame(DATA["responses"][1]))
    view.merge_tail(decode_frame({**DATA["responses"][3], "items": []}))
    with pytest.raises(SubagentError, match="resync_required"):
        view.apply(decode_frame({**DATA["events"][2], "previousPosition": "k3"}))
    view = SubagentTranscript(decode_frame(DATA["responses"][1]))
    with pytest.raises(SubagentError, match="resync_required"):
        for i in range(3, 3 + 1025):
            view.apply(
                decode_frame(
                    {**DATA["events"][0], "previousPosition": f"k{i}", "position": f"k{i + 1}"}
                )
            )
    with pytest.raises(SubagentError, match="resync_required"):
        view.snapshot()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["cancel", "unsubscribe", "both"])
async def test_late_read_denial_after_cancellation_or_unsubscribe(case):
    received = asyncio.Event()
    release = asyncio.Event()

    async def peer(ws):
        await ready(ws)
        await reply(ws, 1)
        await reply(ws, 2)
        query = json.loads(await ws.recv())
        received.set()
        if case != "cancel":
            await reply(ws, 5)
        await release.wait()
        await ws.send(
            json.dumps({"type": "subagentError", "requestId": query["requestId"], "code": "denied"})
        )
        await reply(ws, 0)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        view = SubagentTranscript(await observer.read("c7"))
        watch = await observer.subscribe("c7", transcript=view)
        pending = asyncio.create_task(observer.read("c7"))
        await asyncio.wait_for(received.wait(), 2)
        if case != "unsubscribe":
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
        if case != "cancel":
            await observer.unsubscribe(watch.subscription_id)
        assert view.snapshot().position == "k3"
        release.set()
        if case == "unsubscribe":
            with pytest.raises(SubagentError, match="denied"):
                await pending
        assert (await observer.list()).items
        with pytest.raises(SubagentError, match="denied"):
            view.snapshot()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["empty-position", "bad-timestamp", "overflow"])
async def test_bad_live_change_releases_only_its_watch(case):
    async def peer(ws):
        await ready(ws)
        await reply(ws, 1)
        await reply(ws, 2)
        other = json.loads(await ws.recv())
        assert other["childId"] == "c8"
        await ws.send(
            json.dumps(
                {**DATA["responses"][2], "requestId": other["requestId"], "subscriptionId": "b"}
            )
        )
        event = DATA["events"][0]
        if case == "overflow":
            for i in range(3, 3 + 1025):
                await ws.send(
                    json.dumps({**event, "previousPosition": f"k{i}", "position": f"k{i + 1}"})
                )
        else:
            broken = (
                {**event, "position": ""}
                if case == "empty-position"
                else {**event, "status": {**event["status"], "startedAt": "invalid"}}
            )
            await ws.send(json.dumps(broken))
        await reply(ws, 5)
        if case != "overflow":
            await ws.send(json.dumps(broken))  # Retired id: ignore queued frames.
        await ws.send(json.dumps({**event, "subscriptionId": "b"}))
        await reply(ws, 0)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        view = SubagentTranscript(await observer.read("c7"))
        first = await observer.subscribe("c7", transcript=view)
        sibling = await observer.subscribe("c8", after="k3")
        assert (await asyncio.wait_for(sibling.next_event(), 3)).position == "k4"
        with pytest.raises(SubagentError, match="resync_required"):
            await first.next_event()
        with pytest.raises(SubagentError, match="resync_required"):
            view.snapshot()
        assert (await observer.list()).items


@pytest.mark.asyncio
async def test_saturated_observer_does_not_orphan_a_watch():
    full = asyncio.Event()
    drain = asyncio.Event()

    async def peer(ws):
        await ready(ws)
        await reply(ws, 2)
        pending = [json.loads(await ws.recv()) for _ in range(8)]
        full.set()
        await drain.wait()
        for request in pending:
            await ws.send(json.dumps({**DATA["responses"][0], "requestId": request["requestId"]}))
        await reply(ws, 5)
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        watch = await observer.subscribe("c7", after="k3")
        calls = [asyncio.create_task(observer.list()) for _ in range(8)]
        await asyncio.wait_for(full.wait(), 2)
        try:
            with pytest.raises(SubagentError, match="unavailable"):
                await observer.unsubscribe(watch.subscription_id)
        finally:
            drain.set()
        await asyncio.gather(*calls)
        await observer.unsubscribe(watch.subscription_id)


def test_offset_timestamps_and_conflicting_replay():
    read = decode_frame({**DATA["responses"][1], "startedAt": "2026-01-03T17:23:02.321-05:30"})
    assert read.started_at.utcoffset().total_seconds() == -19800
    for stamp in ("2026-01-03T17:23:02", "2026-01-03T17:23:02+03:99"):
        with pytest.raises(SubagentError):
            decode_frame({**DATA["responses"][1], "startedAt": stamp})
    view = SubagentTranscript(read)
    view.merge_tail(decode_frame(DATA["responses"][3]))
    view.apply(decode_frame(DATA["events"][0]))
    conflict = {**DATA["events"][1], "item": {**DATA["events"][1]["item"], "itemId": "other"}}
    with pytest.raises(SubagentError, match="resync_required"):
        view.apply(decode_frame(conflict))
    with pytest.raises(SubagentError, match="resync_required"):
        view.snapshot()


def test_incomplete_or_foreign_arrival_and_malformed_pages():
    for frame in (
        {**DATA["responses"][0], "arrivalChildId": "c8"},
        {**DATA["responses"][0], "coverage": "partial", "arrivalChildId": "c7"},
        {**DATA["responses"][0], "hasMore": True},
        {**DATA["responses"][3], "items": list(reversed(DATA["responses"][3]["items"]))},
    ):
        with pytest.raises(SubagentError, match="invalid_request"):
            decode_frame(frame)


@pytest.mark.asyncio
async def test_roster_is_negotiated_and_separate_from_child_detail():
    async def peer(ws):
        await ready(ws)
        request = json.loads(await ws.recv())
        assert request == {
            "type": "subagentRoster",
            "sessionId": "dm1",
            "requestId": "1",
        }
        await ws.send(json.dumps({**DATA["responses"][2], "requestId": "1"}))
        await ws.send(json.dumps(DATA["roster"]))
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        watch = await observer.subscribe_roster()
        event = await watch.next_event()
        assert event.roster[1].stop_reason == "end_turn"
        assert event.roster[0].activity == "Waiting"
        with pytest.raises(SubagentError):
            decode_frame({**DATA["roster"], "roster": list(reversed(DATA["roster"]["roster"]))})


@pytest.mark.asyncio
async def test_denial_fences_queued_roster_and_descendant_but_keeps_verified_sibling():
    async def peer(ws):
        await ready(ws)
        for sid in ("watch", "c8", "c9"):
            request = json.loads(await ws.recv())
            ack = {**DATA["responses"][2], "requestId": request["requestId"], "subscriptionId": sid}
            await ws.send(json.dumps(ack))
            if sid == "watch":
                rows = [*DATA["roster"]["roster"], {"childId": "c9", "state": "running"}]
                await ws.send(json.dumps({**DATA["roster"], "roster": rows}))
            else:
                await ws.send(json.dumps({**DATA["events"][0], "subscriptionId": sid}))
        request = json.loads(await ws.recv())
        await ws.send(
            json.dumps(
                {"type": "subagentError", "requestId": request["requestId"], "code": "revoked"}
            )
        )
        await ws.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server, await open_reader(server) as observer:
        roster = await observer.subscribe_roster()
        child = await observer.subscribe("c8")
        sibling = await observer.subscribe("c9")
        with pytest.raises(SubagentError, match="revoked"):
            await observer.read("c7")
        for watch in (roster, child):
            with pytest.raises(SubagentError, match="revoked"):
                await watch.next_event()
        assert (await sibling.next_event()).position == "k4"
