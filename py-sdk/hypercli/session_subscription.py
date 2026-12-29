"""Product /ws observer, independent of native ACP connections."""

import asyncio
import inspect
import json
import re
from collections.abc import Awaitable, Callable
from contextlib import suppress
from copy import deepcopy
from dataclasses import replace
from datetime import datetime
from typing import Any
from uuid import UUID

import websockets
from websockets.exceptions import ConnectionClosed, InvalidStatus

from .sessions import (SessionMessage, SessionMessageEvent, newer_session_message_meta,
                       session_message_meta_from_wire)
from .http import APIError
from .room_commands import observe_url

# One reconciliation never reads more than this many history pages. The
# Backend places no depth bound on getMessages, so the client must.
_RECOVERY_PAGES = 10
_COMPACTION_STATUSES = frozenset({"in_progress", "completed", "failed", "cancelled"})
_UUID4 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", re.ASCII)

_ACTIVITY_TIMESTAMP = re.compile(
    r"(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2})"
    r"(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)",
    re.ASCII | re.IGNORECASE,
)


def _valid_timestamp(value) -> bool:
    timestamp = _ACTIVITY_TIMESTAMP.fullmatch(value) if isinstance(value, str) else None
    if not timestamp:
        return False
    try:
        # Validate the calendar and clock separately from the offset and fraction for Python 3.10.
        datetime.fromisoformat(timestamp[1])
    except ValueError:
        return False
    return True


def _recent_activity(item) -> bool:
    if (not isinstance(item, dict) or not isinstance(item.get("agentId"), str) or not item["agentId"]
            or not _valid_timestamp(item.get("createdAt"))):
        return False
    kind = item.get("kind")
    if kind == "compaction":
        # Status-only notice: no sequence, history row or evidence to reconcile.
        return (set(item) == {"agentId", "createdAt", "kind", "occurrenceId", "status"}
                and isinstance(item["occurrenceId"], str) and _UUID4.fullmatch(item["occurrenceId"]) is not None
                and isinstance(item["status"], str) and item["status"] in _COMPACTION_STATUSES)
    if type(item.get("seq")) is not int or not 0 < item["seq"] < 2**53:
        return False
    if kind == "turn":
        return len(item) == 4
    if kind != "decision" or set(item) != {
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


def _instant(value):
    if not _valid_timestamp(value):
        raise ValueError("Invalid Room timestamp")
    return datetime.fromisoformat(value.upper().replace("Z", "+00:00"))


def _merge_message(rows, row):
    old = rows.get(row.seq)
    if old is not None:
        if (old.message_id, old.role, old.participant_id) != (row.message_id, row.role, row.participant_id):
            raise ValueError("Conflicting Room message identity")
        row = replace(row, meta=newer_session_message_meta(old.meta, row.meta))
    rows[row.seq] = row


def _speech_matches(row, admission, completion):
    acp = row.acp
    if not isinstance(row.message_id, str):
        return False
    try:
        identity = UUID(row.message_id)
        if not _instant(admission["created_at"]) <= _instant(row.created_at) <= _instant(completion["created_at"]):
            return False
    except (TypeError, ValueError):
        return False
    return (row.role == acp.get("role") == "assistant" and acp.get("type") == "room_message"
            and isinstance(acp.get("body"), str) and bool(acp["body"])
            and row.participant_kind == acp.get("senderKind") == "agent"
            and row.participant_id == acp.get("authorId") == admission["agent_id"]
            and acp.get("epochId") == admission["epoch_id"] and acp.get("attemptId") == admission["attempt_id"]
            and row.message_id.lower() in (str(identity), identity.hex) and row.message_id == acp.get("messageId"))


class _RoomDenied(Exception):
    """A matching denial interrupted an outstanding command read."""


class RoomSync:
    """One child per observer. Serialize reconciliation with live frame delivery."""

    def __init__(self, api, sid, handler, refresh_event):
        self.api = api
        self.sid = sid
        self.handler = handler
        self.refresh_event = refresh_event
        self.messages = {}
        self.events = {}
        self.detail = self.participants = self.room = None
        self.ordinal = 0
        self.unresolved = {}
        self.pending_turns = {}
        self.link_overflow = self.turn_overflow = False
        self.compactions = {}
        # False until a reconciliation has reached the start of history.
        self.complete = False
        self.checkpoint = None
        self.pending = None

    async def reconcile(self, change, recover, links):
        await self.projections(change, recover)
        if recover:
            await self.recover(links)

    async def read_changes(self, change, recover, links):
        """Watch for denial during a read, stopping at the first other FIFO frame."""
        if self.pending is not None:
            await self.reconcile(change, recover, links)
            return
        read = asyncio.create_task(self.reconcile(change, recover, links))
        watch = None
        try:
            while not read.done():
                watch = asyncio.create_task(self.ws.recv())
                await asyncio.wait((read, watch), return_when=asyncio.FIRST_COMPLETED)
                if not watch.done():
                    break
                raw = watch.result()
                frame = json.loads(raw)
                if (isinstance(frame, dict) and frame.get("requestId") == self.request_id
                        and frame.get("sessionId") == self.sid):
                    if (frame.get("type") == "sessionSubscriptionError"
                            or frame.get("type") == "roomSyncGap" and frame.get("reason") == "revoked"):
                        raise _RoomDenied(frame)
                    if recover and frame.get("type") == "roomSyncGap" and frame.get("reason") == "incomplete":
                        # One pending refresh covers this burst, including commits
                        # that happened after the in-flight snapshot was taken.
                        self.follow_up = raw
                        continue
                elif isinstance(frame, dict) and frame.get("type") == "sessionSubscriptionError":
                    continue
                self.pending = raw
                break
            await read
        finally:
            read.cancel()
            if watch is not None:
                watch.cancel()
            await asyncio.gather(read, *([watch] if watch is not None else []), return_exceptions=True)

    async def receive(self, ws):
        if self.follow_up:
            raw, self.follow_up = self.follow_up, None
            return raw
        if self.pending is not None:
            raw, self.pending = self.pending, None
            return raw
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

    async def recover(self, links):
        # Stage a whole recovery before publishing. A held live row isn't proof
        # that a missing predecessor or linked speech below it is covered.
        cursor = None
        cursors = set()
        rows = self.messages.copy()
        complete = self.complete
        checkpoint = None
        for _ in range(_RECOVERY_PAGES):
            page = await asyncio.to_thread(self.api.get_room_messages, self.sid, cursor=cursor, limit=200)
            for row in page.items:
                if checkpoint is None or row.seq > checkpoint:
                    checkpoint = row.seq
                _merge_message(rows, row)
            if not page.has_more:
                complete = True
                break
            if (any(row.seq == self.checkpoint for row in page.items) and not links.difference(rows)):
                break
            cursor = page.next_cursor
            if cursor in cursors:
                raise ValueError("Repeated Room history cursor")
            cursors.add(cursor)
        else:
            # The cap ended coverage: older rows may be missing, so the next
            # snapshot says so instead of implying a whole history.
            complete = False
        events = await asyncio.to_thread(self.api.get_room_events, self.sid)
        self.checkpoint = checkpoint
        self.messages, self.complete = rows, complete
        self.events.update((row["seq"], row) for row in events)
        self.unresolved = dict.fromkeys(self.unresolved.keys() - rows.keys())

    async def projections(self, change, recover):
        detail, participants, room = self.detail, self.participants, self.room
        roster = change in ("roster", "access", "created")
        if change == "settings" or (recover and room is not None):
            room = await asyncio.to_thread(self.api.get_room_session, self.sid)
        if roster or change in ("title", "meta", "permission") or (recover and detail is not None):
            detail = await asyncio.to_thread(self.api.get_room_session_detail, self.sid)
        if roster or (recover and participants is not None):
            try:
                participants = await asyncio.to_thread(self.api.get_room_participants, self.sid)
            except APIError as exc:
                if exc.status_code != 404:
                    raise
                # Deleted parents lose live context while entitled history
                # remains readable. Only the exact retained record proves it.
                room = await asyncio.to_thread(self.api.get_room_session, self.sid)
                if room.status != "deleted":
                    raise
                participants = None
        self.detail, self.participants, self.room = detail, participants, room
        if self.on_goal is not None and (recover or change == "access"):
            self.goal = await asyncio.to_thread(self.api.get_room_session_goal, self.sid)

    def turn(self, event, evidence):
        """Validate one completed turn against its admission and completion rows.

        Returns the two evidence rows and the committed speech sequence
        to reconcile (None for silence). Raises when the evidence is not one
        attempt of one agent in one epoch with that speech strictly between.
        """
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
                or any(row["agent_id"] != event["agentId"] for row in rows)
                or not rows[0]["attempt_id"] or rows[0]["attempt_id"] != rows[1]["attempt_id"]
                or not rows[0]["epoch_id"] or rows[0]["epoch_id"] != rows[1]["epoch_id"]
                or not rows[0]["attempt_id"].strip() or not rows[0]["epoch_id"].strip()
                or not _instant(rows[0]["created_at"]) <= _instant(rows[1]["created_at"]) == _instant(event["createdAt"])
                or (link is not None and not rows[0]["seq"] < link < rows[1]["seq"])):
            raise ValueError("Invalid Room turn evidence")
        return rows, link

    def verified(self, rows, link):
        if link is not None:
            return link in self.messages and _speech_matches(self.messages[link], *rows)
        return not any((row.acp or {}).get("attemptId") == rows[0]["attempt_id"]
                       for row in self.messages.values())

    def resolve_turns(self):
        # History and evidence are separate reads. Neither a completion row
        # nor mere presence of its linked sequence proves the speech.
        for seq, (rows, link) in list(self.pending_turns.items()):
            if self.verified(rows, link):
                self.events.update((row["seq"], row) for row in rows)
                del self.pending_turns[seq]
            else:
                for row in rows:
                    self.events.pop(row["seq"], None)

    async def apply(self, frame, callback, recent, on_recent):
        from .agents import RoomSnapshot
        kind = frame["type"]
        recover = kind in ("sessionSubscribed", "refresh", "roomSyncGap")
        activity = None
        change = None
        links = set(self.unresolved) if kind in ("refresh", "sessionSubscribed") else set()
        turn = None
        if kind == "sessionSubscribed":
            self.ordinal = 0
            self.compactions.clear()
        if kind in ("sessionMessage", "roomRecentActivity", "roomSessionChanged", "roomReaction"):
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
                        if (previous is not None and previous not in self.messages
                                and previous not in self.unresolved):
                            recover = True
                            links.add(previous)
                        _merge_message(self.messages, row)
                        self.unresolved.pop(row.seq, None)
                    elif kind == "roomSessionChanged":
                        if frame.get("change") not in ("title", "meta", "permission", "settings", "roster", "access", "created"):
                            raise ValueError("Unknown Room change")
                        change = frame["change"]
                    elif kind == "roomReaction":
                        pos, mid = frame["seq"], frame["messageId"]
                        if type(pos) is not int or pos < 1 or not isinstance(mid, str) or not mid.strip():
                            raise ValueError("Invalid Room reaction identity")
                        meta = session_message_meta_from_wire(frame["meta"], legacy_read=False)
                        held = self.messages.get(pos)
                        if held is None or held.message_id != mid:
                            if not recover:
                                return
                        else:
                            _merge_message(self.messages, replace(held, meta=meta))
                    elif recent:
                        event = frame["event"]
                        if isinstance(event, dict) and event.get("kind") == "turn":
                            turn = self.turn(event, frame["events"])
                            rows, link = turn
                            if (recover or not self.verified(rows, link)) and event["seq"] not in self.pending_turns:
                                if len(self.pending_turns) >= 100:
                                    self.turn_overflow = True
                                else:
                                    self.pending_turns[event["seq"]] = turn
                                recover = link not in self.unresolved or recover
                            if link is not None and link not in self.messages and link not in self.unresolved:
                                recover = True
                                links.add(link)
                        elif not _recent_activity(event):
                            if not recover:
                                return
                            event = None
                        elif event["kind"] == "compaction":
                            key = (event["agentId"], event["occurrenceId"])
                            status = self.compactions.get(key)
                            if status is not None and (status != "in_progress" or status == event["status"]):
                                event = None
                                if not recover:
                                    return
                            else:
                                self.compactions[key] = event["status"]
                                if len(self.compactions) > 100:
                                    del self.compactions[next(iter(self.compactions))]
                        activity = event
                except (KeyError, TypeError, ValueError, AttributeError):
                    recover = True
        if recover or change is not None:
            # A disconnect can cancel even the first projection. Retain the
            # obligations alongside the live message across registrations.
            self.unresolved.update(dict.fromkeys(links))
            if len(self.unresolved) > 100:
                self.link_overflow = True
                self.unresolved = dict.fromkeys(sorted(self.unresolved)[-100:])
            await self.read_changes(change, recover, links)
            if self.on_goal is not None and (recover or change == "access"):
                await callback(self.on_goal, self.goal)
        self.resolve_turns()
        if turn is not None:
            rows, link = turn
            if self.verified(rows, link):
                self.events.update((row["seq"], row) for row in rows)
            else:
                activity = None
        if activity is not None:
            await callback(on_recent, activity)
        if not recover and activity is not None and activity["kind"] != "turn":
            return
        await callback(self.handler, deepcopy(RoomSnapshot(
            self.sid, tuple(self.messages[k] for k in sorted(self.messages)),
            tuple(self.events[k] for k in sorted(self.events) if not self.turn_overflow or
                  self.events[k]["type"] not in ("room_turn_admitted", "room_turn_completed")),
            self.detail, self.participants,
            incomplete=(self.link_overflow or self.turn_overflow or not self.complete
                        or bool(self.unresolved or self.pending_turns)),
            room=self.room, change=change)))

    async def revoke(self, callback):
        self.messages.clear()
        self.events.clear()
        self.detail = self.participants = self.room = None
        self.goal = self.checkpoint = None
        self.compactions.clear()
        self.unresolved.clear()
        self.pending_turns.clear()
        self.link_overflow = self.turn_overflow = False
        self.complete = False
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
                                              **({"roomSync": 1, "roomChanges": 1} if room_sync else {}),
                                              **({"roomPermissions": True} if on_room_permission is not None else {}),
                                              **({"sessionGoal": True} if on_goal is not None else {}),
                                              **({"roomRecentActivity": True} if room_sync or on_room_recent_activity is not None else {}),
                                              **({"roomActivity": True} if wants_activity else {})}))
                    deadline = asyncio.get_running_loop().time() + 10
                    while True:
                        ack = json.loads(await asyncio.wait_for(ws.recv(), deadline - asyncio.get_running_loop().time()))
                        if (isinstance(ack, dict) and ack.get("type") == "sessionSubscriptionError"
                                and (ack.get("requestId") != request_id or ack.get("sessionId") != session_id)):
                            continue
                        break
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
                    if room_sync:
                        for flag in ("roomSync", "roomChanges"):
                            if type(ack.get(flag)) is not int or ack[flag] != 1:
                                raise ValueError(f"Server did not negotiate {flag}:1")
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
                            room_sync.ws, room_sync.request_id = ws, request_id
                            room_sync.pending = room_sync.follow_up = None
                            room_sync.on_goal = on_goal if goals else None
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
                                    "sessionMessage", "roomRecentActivity", "roomSyncGap", "roomSessionChanged", "roomReaction"):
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
                                    from .agents import _room_goal
                                    await callback(on_goal, _room_goal(session_id, frame) if room_sync else SessionGoal.from_dict(frame))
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
                                # Only this registration's own rejection is terminal. A
                                # foreign error (other request or session) is not its verdict.
                                if frame.get("requestId") != request_id or frame.get("sessionId") != session_id:
                                    continue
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
                    except _RoomDenied as denied:
                        frame = denied.args[0]
                        await room_sync.revoke(callback)
                        if frame["type"] == "sessionSubscriptionError":
                            raise ValueError(frame.get("message") or "Session subscription rejected") from None
                        return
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
