"""Product /ws observer, independent of native ACP connections."""

import asyncio
import inspect
import json
import re
from collections.abc import Awaitable, Callable
from contextlib import suppress
from datetime import datetime
from typing import Any

import websockets
from websockets.exceptions import ConnectionClosed, InvalidStatus

from .sessions import SessionMessage, SessionMessageEvent
from .http import APIError
from .room_commands import observe_url

_ACTIVITY_TIMESTAMP = re.compile(
    r"(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2})"
    r"(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)",
    re.ASCII | re.IGNORECASE,
)


def _recent_activity(item) -> bool:
    if (not isinstance(item, dict) or type(item.get("seq")) is not int or not 0 < item["seq"] < 2**53
            or not isinstance(item.get("agentId"), str) or not item["agentId"]
            or not isinstance(item.get("createdAt"), str)):
        return False
    timestamp = _ACTIVITY_TIMESTAMP.fullmatch(item["createdAt"])
    if not timestamp:
        return False
    try:
        # Validate the calendar and clock separately from the offset and fraction for Python 3.10.
        datetime.fromisoformat(timestamp[1])
    except ValueError:
        return False
    if item.get("kind") == "turn":
        return len(item) == 4
    if item.get("kind") != "decision" or set(item) != {
        "agentId", "seq", "createdAt", "kind", "mode", "choice", "score", "margin",
        "reason", "hold", "firstMessageArmed", "disposition",
    }:
        return False
    mode, hold, armed = item["mode"], item["hold"], item["firstMessageArmed"]
    score, margin, choice = item["score"], item["margin"], item["choice"]
    return (mode in ("enforce", "shadow") and type(hold) is bool and type(armed) is bool
            and item["disposition"] == ("held" if mode == "enforce" and hold and not armed else "proceed")
            and choice in (None, "answer_now", "for_someone_else", "informational", "told_to_wait")
            and item["reason"] in ("score", "state_size", "breaker", "timeout", "transport", "http",
                                   "response_size", "json", "answer")
            and all(p is None or (type(p) in (float, int) and 0 <= p <= 1) for p in (score, margin))
            and (score is not None if item["reason"] == "score"
                 else not hold and choice is None and score is None and margin is None))


class RoomSync:
    """One child per observer. Serialize reconciliation with live frame delivery."""

    def __init__(self, api, sid, handler, refresh_event):
        self.api = api
        self.sid = sid
        self.handler = handler
        self.refresh_event = refresh_event
        self.messages = {}
        self.events = {}
        self.detail = self.participants = None
        self.ordinal = 0

    async def receive(self, ws):
        if self.refresh_event is None:
            return await ws.recv()
        if self.refresh_event.is_set():
            self.refresh_event.clear()
            return None
        read = asyncio.create_task(ws.recv())
        refresh = asyncio.create_task(self.refresh_event.wait())
        try:
            await asyncio.wait((read, refresh), return_when=asyncio.FIRST_COMPLETED)
            if read.done():
                return read.result()
            self.refresh_event.clear()
            return None
        finally:
            read.cancel()
            refresh.cancel()
            await asyncio.gather(read, refresh, return_exceptions=True)

    async def recover(self):
        # Older pages can overlap, and live frames may already be queued on
        # the observer. Never replace the child map with a single page.
        cursor = None
        cursors = set()
        rows = {}
        while True:
            page = await asyncio.to_thread(self.api.get_room_messages, self.sid, cursor=cursor, limit=200)
            for row in page.items:
                rows.setdefault(row.seq, row)
            if not page.has_more:
                break
            cursor = page.next_cursor
            if cursor in cursors:
                raise ValueError("Repeated Room history cursor")
            cursors.add(cursor)
        events = await asyncio.to_thread(self.api.get_room_events, self.sid)
        self.messages.update(rows)
        self.events.update((row["seq"], row) for row in events)

    def turn(self, event, evidence):
        if not isinstance(event, dict) or set(event) != {
                "agentId", "seq", "createdAt", "kind", "messageSeq"}:
            raise ValueError("Invalid Room turn")
        if not _recent_activity({k: v for k, v in event.items() if k != "messageSeq"}):
            raise ValueError("Invalid Room turn")
        link = event["messageSeq"]
        rows = self.api._room_events(evidence)
        if ((link is not None and (type(link) is not int or link < 1))
                or [row["type"] for row in rows] != ["room_turn_admitted", "room_turn_completed"]
                or not rows[0]["seq"] < rows[1]["seq"] == event["seq"]
                or any(row["agent_id"] != event["agentId"] for row in rows)):
            raise ValueError("Invalid Room turn evidence")
        self.events.update((row["seq"], row) for row in rows)
        return link is not None and link not in self.messages

    async def apply(self, frame, callback, recent, on_recent):
        from .agents import RoomSnapshot
        kind = frame["type"]
        recover = kind in ("sessionSubscribed", "refresh", "roomSyncGap")
        activity = None
        if kind == "sessionSubscribed":
            self.ordinal = 0
        if kind == "roomRosterChanged" or (recover and self.detail is not None):
            self.detail = await asyncio.to_thread(self.api.get_room_session_detail, self.sid)
            if self.detail.id != self.sid:
                raise ValueError("Room detail belongs to another session")
            self.participants = await asyncio.to_thread(self.api.get_room_participants, self.sid)
        elif kind in ("sessionMessage", "roomRecentActivity"):
            seq = frame.get("streamSeq")
            if type(seq) is not int or not 0 < seq < 2**53:
                recover = True
            elif seq <= self.ordinal:
                return
            else:
                recover = seq != self.ordinal + 1
                self.ordinal = seq
                try:
                    if kind == "sessionMessage":
                        row = SessionMessage.from_dict(frame.get("message"))
                        previous = frame["previousMessageSeq"]
                        if row.session_id != self.sid or (previous is not None and (
                                type(previous) is not int or not 0 < previous < row.seq)):
                            raise ValueError("Invalid Room message link")
                        recover |= previous is not None and previous not in self.messages
                        self.messages.setdefault(row.seq, row)
                    elif recent:
                        event = frame["event"]
                        if event.get("kind") == "turn":
                            recover |= self.turn(event, frame["events"])
                        elif not _recent_activity(event):
                            raise ValueError("Invalid Room decision")
                        activity = event
                except (KeyError, TypeError, ValueError, AttributeError):
                    recover = True
        if recover:
            await self.recover()
        if activity is not None:
            await callback(on_recent, activity)
        if not recover and activity is not None and activity["kind"] == "decision":
            return
        await callback(self.handler, RoomSnapshot(
            self.sid, tuple(self.messages[k] for k in sorted(self.messages)),
            tuple(self.events[k] for k in sorted(self.events)), self.detail, self.participants))

    async def revoke(self, callback):
        self.messages.clear()
        self.events.clear()
        self.detail = self.participants = None
        await callback(self.handler, None)


class _ObserverConnect(websockets.connect):
    def process_redirect(self, exc):
        # websockets would resend additional_headers at the redirected endpoint.
        if isinstance(exc, InvalidStatus) and 300 <= exc.response.status_code < 400:
            return ValueError("Session observer endpoint redirected")
        return exc


class _CallbackError(Exception):
    """Keep user callback failures outside transport retry classification."""

    def __init__(self, error: Exception):
        self.error = error


async def subscribe_session(
    ws_url: str, credential: str, session_id: str,
    handler: Callable[[SessionMessageEvent], Any] | None, *,
    room_sync: RoomSync | None = None,
    stop_event: asyncio.Event | None = None, on_ready: Callable[[], Any] | None = None,
    on_room_activity: Callable[[list[dict[str, str]]], Any] | None = None,
    on_goal: Callable[[Any], Any] | None = None,
    on_room_recent_activity: Callable[[dict[str, Any] | None], Any] | None = None,
    on_room_permission: Callable[[dict[str, Any] | None, Callable[[str | None], Awaitable[None]] | None], Any] | None = None,
    on_typing_channel: Callable[[Callable[[bool], Awaitable[None]] | None], Any] | None = None,
) -> None:
    if not session_id:
        raise ValueError("session_id is required")
    url = observe_url(ws_url)

    callback_failure: _CallbackError | None = None
    cleaning_up = False

    async def callback(fn, *args):
        nonlocal callback_failure
        if fn is not None:
            try:
                result = fn(*args)
                if inspect.isawaitable(result):
                    await result
            except Exception as exc:
                # Preserve the first failure without skipping independent loss callbacks.
                if callback_failure is None:
                    callback_failure = _CallbackError(exc)
                if not cleaning_up:
                    raise callback_failure from exc

    async def run():
        nonlocal cleaning_up
        delay = 0.25
        request = 0
        while stop_event is None or not stop_event.is_set():
            started = asyncio.get_running_loop().time()
            connected = False
            try:
                async with _ObserverConnect(url, additional_headers={"Authorization": f"Bearer {credential}"},
                                            ping_interval=20, ping_timeout=20) as ws:
                    connected = True
                    ready = json.loads(await asyncio.wait_for(ws.recv(), 10))
                    if not isinstance(ready, dict) or ready.get("type") != "ready":
                        raise ValueError("Session observer did not send ready")
                    request += 1
                    request_id = str(request)
                    wants_activity = on_room_activity is not None or on_typing_channel is not None
                    await ws.send(json.dumps({"type": "sessionSubscribe", "requestId": request_id, "sessionId": session_id,
                                              **({"roomSync": 1} if room_sync else {}),
                                              **({"roomPermissions": True} if on_room_permission is not None else {}),
                                              **({"sessionGoal": True} if on_goal is not None else {}),
                                              **({"roomRecentActivity": True} if room_sync or on_room_recent_activity is not None else {}),
                                              **({"roomActivity": True} if wants_activity else {})}))
                    ack = json.loads(await asyncio.wait_for(ws.recv(), 10))
                    if (not isinstance(ack, dict) or ack.get("requestId") != request_id
                            or ack.get("sessionId") != session_id):
                        raise ValueError("Invalid session subscription acknowledgement")
                    if ack.get("type") == "sessionSubscriptionError":
                        if room_sync:
                            await room_sync.revoke(callback)
                        raise ValueError(ack.get("message") or "Session subscription rejected")
                    if ack.get("type") != "sessionSubscribed":
                        raise ValueError("Invalid session subscription acknowledgement")
                    enabled = wants_activity and ack.get("roomActivity") is True
                    goals = on_goal is not None and ack.get("sessionGoal") is True
                    if room_sync and (type(ack.get("roomSync")) is not int or ack["roomSync"] != 1):
                        raise ValueError("Server did not negotiate roomSync:1")
                    recent = (room_sync is not None or on_room_recent_activity is not None) and ack.get("roomRecentActivity") is True
                    permissions = on_room_permission is not None and ack.get("roomPermissions") is True
                    retired = asyncio.Event()
                    clock = asyncio.get_running_loop().time
                    leases = []

                    async def typing(active: bool, *, _ws=ws, _retired=retired, _id=request_id):
                        if type(active) is bool and not _retired.is_set() and _ws.state.name == "OPEN":
                            with suppress(ConnectionClosed):
                                await _ws.send(json.dumps({"type": "roomTyping", "requestId": _id,
                                                           "sessionId": session_id, "active": active}))

                    try:
                        if enabled:
                            await callback(on_typing_channel, typing)
                        if room_sync:
                            await room_sync.apply(ack, callback, recent, on_room_recent_activity)
                        await callback(on_ready)
                        while stop_event is None or not stop_event.is_set():
                            receive = room_sync.receive(ws) if room_sync else ws.recv()
                            if leases:
                                try:
                                    data = await asyncio.wait_for(receive, min(end for end, _ in leases) - clock())
                                except asyncio.TimeoutError:
                                    leases = [(end, actor) for end, actor in leases if end > clock()]
                                    await callback(on_room_activity, [actor for _, actor in leases])
                                    continue
                            else:
                                data = await receive
                            if room_sync and data is None:
                                await room_sync.apply({"type": "refresh"}, callback, recent, on_room_recent_activity)
                                continue
                            frame = json.loads(data)
                            if not isinstance(frame, dict):
                                raise ValueError("Invalid session observer event")
                            if room_sync and frame.get("type") in (
                                    "sessionMessage", "roomRecentActivity", "roomSyncGap", "roomRosterChanged"):
                                if frame.get("sessionId") != session_id or frame.get("requestId") != request_id:
                                    continue
                                if frame["type"] == "roomSyncGap" and frame.get("reason") == "revoked":
                                    await room_sync.revoke(callback)
                                    return
                                if frame["type"] == "roomRecentActivity" and not recent:
                                    continue
                                await room_sync.apply(frame, callback, recent, on_room_recent_activity)
                                continue
                            if frame.get("type") in ("roomPermissionRequest", "roomPermissionWithdrawn"):
                                pid = frame.get("permissionId")
                                if (not permissions or frame.get("sessionId") != session_id or
                                        frame.get("requestId") != request_id or not isinstance(pid, str) or not pid):
                                    continue
                                if frame["type"] == "roomPermissionWithdrawn":
                                    await callback(on_room_permission, frame, None)
                                    continue

                                async def respond(option_id, *, _ws=ws, _retired=retired, _id=request_id, _pid=pid):
                                    if not _retired.is_set() and _ws.state.name == "OPEN":
                                        with suppress(ConnectionClosed):
                                            await _ws.send(json.dumps({
                                                "type": "roomPermissionResponse", "requestId": _id,
                                                "sessionId": session_id, "permissionId": _pid, "optionId": option_id,
                                            }))

                                await callback(on_room_permission, frame, respond)
                                continue
                            if frame.get("type") == "sessionGoal":
                                if goals and frame.get("sessionId") == session_id:
                                    from .sessions import SessionGoal
                                    await callback(on_goal, SessionGoal.from_dict(frame))
                                continue
                            if frame.get("type") == "roomRecentActivity":
                                if (recent and frame.get("sessionId") == session_id and frame.get("requestId") == request_id
                                        and _recent_activity(frame.get("event"))):
                                    await callback(on_room_recent_activity, frame["event"])
                                continue
                            if enabled and frame.get("type") == "roomActivity":
                                actors = frame.get("actors")
                                if frame.get("sessionId") != session_id or not isinstance(actors, list) or not all(
                                    isinstance(a, dict) and a.get("kind") in ("user", "agent")
                                    and isinstance(a.get("id"), str) and a["id"]
                                    and type(a.get("expiresInMs")) is int and 0 < a["expiresInMs"] <= 120_000 for a in actors
                                ):
                                    continue  # Leave the last valid leases and canonical subscription intact.
                                if on_room_activity is None:
                                    continue
                                now = clock()
                                leases = [(now + a["expiresInMs"] / 1000, {"id": a["id"], "kind": a["kind"]}) for a in actors]
                                await callback(on_room_activity, [actor for _, actor in leases])
                                continue
                            frame_type = frame.get("type")
                            if frame_type == "sessionSubscriptionError":
                                # A canonical server rejection stays terminal.
                                if frame.get("sessionId") != session_id:
                                    raise ValueError("Invalid session observer event")
                                if room_sync:
                                    await room_sync.revoke(callback)
                                raise ValueError(frame.get("message") or "Session subscription rejected")
                            if frame_type != "sessionMessage":
                                # An unknown product frame is not an exception on this
                                # observer: skip it without touching the transport.
                                continue
                            if frame.get("sessionId") != session_id:
                                raise ValueError("Invalid session observer event")
                            message = SessionMessage.from_dict(frame.get("message"))
                            if message.session_id != session_id:
                                raise ValueError("Session message does not match selected session")
                            await callback(handler, SessionMessageEvent("sessionMessage", session_id, message))
                    finally:
                        cleaning_up = True
                        retired.set()
                        if recent:
                            await callback(on_room_recent_activity, None)
                        if permissions:
                            await callback(on_room_permission, None, None)
                        if enabled:
                            await callback(on_typing_channel, None)
                            await callback(on_room_activity, [])
                        try:
                            if ws.state.name == "OPEN":
                                with suppress(ConnectionClosed):
                                    await ws.send(json.dumps({"type": "sessionUnsubscribe",
                                                              "requestId": str(request + 1), "sessionId": session_id}))
                        finally:
                            cleaning_up = False
                            if callback_failure is not None:
                                raise callback_failure
            except _CallbackError as exc:
                raise exc.error
            except APIError as exc:
                if room_sync and exc.status_code in (401, 403, 404):
                    await room_sync.revoke(callback)
                raise
            except ConnectionClosed as exc:
                if exc.rcvd and exc.rcvd.code in {1008, 4401, 4403}:
                    if room_sync:
                        await room_sync.revoke(callback)
                    raise
            except InvalidStatus as exc:
                if exc.response.status_code in {401, 403}:
                    if room_sync:
                        await room_sync.revoke(callback)
                    raise
            except TimeoutError:
                # Opening the transport can be retried. Once open, a missing
                # ready/subscribed frame is a terminal protocol timeout.
                if connected:
                    raise
            except OSError:
                # Command recovery failures aren't observer connection failures.
                if room_sync and connected:
                    raise
            if asyncio.get_running_loop().time() - started >= 10:
                delay = 0.25
            await asyncio.sleep(delay)
            delay = min(delay * 2, 5)

    if stop_event is None:
        await run()
        return
    if stop_event.is_set():
        return
    task = asyncio.create_task(run())
    stopped = asyncio.create_task(stop_event.wait())
    try:
        done, _ = await asyncio.wait((task, stopped), return_when=asyncio.FIRST_COMPLETED)
        # Stop interrupts a pending read, but must not cut off loss notifications.
        if task in done or cleaning_up:
            await task
    finally:
        task.cancel()
        stopped.cancel()
        await asyncio.gather(task, stopped, return_exceptions=True)
    # Stop can win while the socket is closing or trigger cleanup of an idle read.
    if callback_failure is not None:
        raise callback_failure.error
