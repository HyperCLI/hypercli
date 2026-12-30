"""One read-only product observer for one signed-in conversation and agent."""

from __future__ import annotations

import asyncio
import json
from contextlib import suppress
from dataclasses import dataclass
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from weakref import WeakKeyDictionary

from websockets.exceptions import ConnectionClosed, InvalidStatus, WebSocketException

from .session_subscription import _ObserverConnect
from .subagent_transcript import SubagentTranscript
from .subagent_wire import (
    ErrorCode,
    Event,
    ItemEvent,
    ListResult,
    ReadResult,
    RequestError,
    RosterEvent,
    StatusEvent,
    SubagentError,
    Subscribed,
    TailResult,
    Unsubscribed,
    WatchError,
    decode_frame,
)

# Each of the initial and up to 1024 earlier history windows can carry
# 1600 records, delivered in pages of 20. Read and Tail have separate budgets.
_MAX_DETAIL_CURSORS = (1 + 1024) * (1600 // 20) - 1


def _identifier(value):
    return isinstance(value, str) and bool(value)


def _check(condition):
    if not condition:
        raise SubagentError("invalid_request")


def _page(cursor, limit):
    _check(cursor is None or _identifier(cursor))
    _check(limit is None or (type(limit) is int and 1 <= limit <= 0xFFFFFFFF))
    return {"cursor": cursor, "limit": limit}


def _transport_error(exc):
    if (isinstance(exc, InvalidStatus) and exc.response.status_code in (401, 403)) or (
        isinstance(exc, ConnectionClosed) and exc.rcvd and exc.rcvd.code in (1008, 4401, 4403)
    ):
        return "denied"
    return "unavailable"


class SubagentWatch:
    """Connection-local watch. Call observer.unsubscribe(subscription_id) to release."""

    def __init__(self, ack: Subscribed, child: str | None, transcript: SubagentTranscript | None):
        self.subscription_id = ack.subscription_id
        self.position = ack.position
        self.child_id = child
        self._transcript = transcript
        self._events: asyncio.Queue[Event | RosterEvent | None] = asyncio.Queue(
            8 if child is None else 1024
        )
        self._error: ErrorCode | None = None

    def _check_active(self):
        if self._error:
            raise SubagentError(self._error)

    async def next_event(self) -> Event | RosterEvent:
        """Receive a validated change. On withdrawal even queued changes are inaccessible."""
        self._check_active()
        event = await self._events.get()
        if event is None or self._error:
            raise SubagentError(self._error or "unavailable")
        return event

    def _clear_events(self):
        while not self._events.empty():
            self._events.get_nowait()

    def _end(self, code: ErrorCode):
        self._error = code
        if self._transcript and code in ("denied", "revoked", "resync_required"):
            self._transcript.invalidate(code)
        self._clear_events()
        self._events.put_nowait(None)

    def _deliver(self, event: Event | RosterEvent):
        if self.position == event.position:
            return
        if (
            event.previous_position != self.position
            or isinstance(event, RosterEvent) != (self.child_id is None)
            or self._events.full()
            or isinstance(event, ItemEvent)
            and event.item.acp.params.session_id != self.child_id
        ):
            raise SubagentError("resync_required")
        if self._transcript and not isinstance(event, RosterEvent):
            self._transcript.apply(event.model_copy(deep=True))
        self._events.put_nowait(event)
        self.position = event.position


@dataclass
class _Pending:
    command: dict
    result: asyncio.Future
    transcript: SubagentTranscript | None


class SubagentObserver:
    """List, Read and Tail need no subscription. No automatic replay on transport loss."""

    @classmethod
    async def connect(cls, endpoint: str, session_id: str, *, login_token: str):
        _check(_identifier(session_id))
        if (
            not isinstance(login_token, str)
            or not login_token
            or any(c.isspace() for c in login_token)
        ):
            raise SubagentError("denied")
        parts = urlsplit(endpoint)
        _check(
            parts.scheme in ("ws", "wss")
            and parts.path.rstrip("/").endswith("/ws")
            and not parts.username
            and not parts.password
            and not parts.fragment
        )
        # Only the product command selects the DM on this shared endpoint.
        reserved = {
            "agent_id", "agentId", "session_id", "sessionId", "backend_session_id",
            "backendSessionId", "side", "token", "mode", "subagentStream", "subagentHistory",
        }
        query = [
            (key, value)
            for key, value in parse_qsl(parts.query, keep_blank_values=True)
            if key not in reserved
        ]
        query.extend([("mode", "observe"), ("subagentStream", "1"), ("subagentHistory", "1")])
        url = urlunsplit(parts._replace(query=urlencode(query)))
        ws = None
        try:
            ws = await _ObserverConnect(
                url, additional_headers={"Authorization": f"Bearer {login_token}"}
            )
            ready = json.loads(await asyncio.wait_for(ws.recv(), 10))
            _check(isinstance(ready, dict) and ready.get("type") == "ready")
            version = ready.get("subagentStream")
            if type(version) is not int or version != 1:
                raise SubagentError("unsupported")
            history = ready.get("subagentHistory")
            if "subagentHistory" in ready and (type(history) is not int or history != 1):
                raise SubagentError("unsupported")
            return cls(ws, session_id, history=history == 1)
        except (SubagentError, asyncio.CancelledError):
            if ws is not None:
                await ws.close()
            raise
        except (ValueError, WebSocketException, OSError, asyncio.TimeoutError) as exc:
            if ws is not None:
                await ws.close()
            raise SubagentError(_transport_error(exc)) from None

    def __init__(self, ws, session_id, *, history=False):
        self._history = history
        self._parents: dict[str, str | None] | None = None
        self._ws = ws
        self._session_id = session_id
        self._pending: dict[str, _Pending] = {}
        self._scopes: dict[str, str | None] = {}
        self._views: WeakKeyDictionary[SubagentTranscript, str] = WeakKeyDictionary()
        self._watches: dict[str, SubagentWatch] = {}
        self._retired: set[str] = set()
        self._sequence = 0
        self._closed: ErrorCode | None = None
        self._reader = asyncio.create_task(self._receive())

    @property
    def history(self) -> bool:
        return self._history

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        await self.close()

    async def close(self):
        self._finish("unavailable")
        await self._ws.close()
        await self._reader

    def _finish(self, code):
        if not self._closed:
            self._closed = code
            self._withdraw(code, None)

    def _retire(self, sid, code):
        watch = self._watches.pop(sid, None)
        self._retired.add(sid)
        if watch:
            watch._end(code)
            # A gap can arrive without a reply to the outstanding history
            # page. Fail only the page owned by this exact bootstrap.
            if watch._transcript is not None:
                for rid, pending in list(self._pending.items()):
                    if pending.transcript is watch._transcript and pending.command["type"] in (
                        "subagentRead", "subagentTail"
                    ):
                        self._fail(rid, code)

    def _fail(self, rid, code):
        pending = self._pending.pop(rid)
        if pending.transcript and code in ("denied", "revoked", "resync_required"):
            pending.transcript.invalidate(code)
        if not pending.result.done():
            pending.result.set_exception(SubagentError(code))

    def _withdraw(self, code, child):
        def affected(target):
            if child is None or child == target:
                return True
            if self._parents is None:
                return False
            # Roster watches span every branch. Unknown ancestry cannot
            # establish independence while a new baseline is in flight.
            if target not in self._parents:
                return True
            while target is not None:
                if target == child:
                    return True
                target = self._parents[target]
            return False

        if code in ("denied", "revoked"):
            for view, owner in list(self._views.items()):
                if affected(owner):
                    view.invalidate(code)
                    del self._views[view]
        for rid, pending in list(self._pending.items()):
            if affected(pending.command.get("childId")):
                self._fail(rid, code)
        for sid, watch in list(self._watches.items()):
            if affected(watch.child_id):
                self._retire(sid, code)

    async def _request(self, kind, transcript=None, **fields):
        if self._closed:
            raise SubagentError(self._closed)
        if len(self._pending) >= 8:
            raise SubagentError("unavailable")
        self._sequence += 1
        rid = str(self._sequence)
        command = {
            "type": kind,
            "requestId": rid,
            **{k: v for k, v in fields.items() if v is not None},
        }
        if kind == "subagentUnsubscribe":
            # Fence delivery only once the request is admitted. A full queue
            # must leave the watch available for an explicit retry.
            self._retire(command["subscriptionId"], "unavailable")
        else:
            command["sessionId"] = self._session_id
            # Correlate late denials even when the awaiting task is cancelled.
            # Refuse excess work rather than evict an unresolved authorization.
            if len(self._scopes) >= 64:
                raise SubagentError("unavailable")
            if transcript:
                if len(self._views) >= 1024 and transcript not in self._views:
                    raise SubagentError("unavailable")
                self._views[transcript] = command["childId"]
            self._scopes[rid] = command.get("childId")
        future = asyncio.get_running_loop().create_future()
        self._pending[rid] = _Pending(command, future, transcript)
        try:
            await asyncio.wait_for(self._ws.send(json.dumps(command)), 10)
            return await asyncio.wait_for(future, 10)
        except (WebSocketException, OSError, asyncio.TimeoutError) as exc:
            raise SubagentError(_transport_error(exc)) from None
        finally:
            self._pending.pop(rid, None)

    async def list(self, *, cursor: str | None = None, limit: int | None = None) -> ListResult:
        return await self._request("subagentList", **_page(cursor, limit))

    async def read(
        self, child_id: str, *, cursor: str | None = None, limit: int | None = None
    ) -> ReadResult:
        _check(_identifier(child_id))
        return await self._request("subagentRead", childId=child_id, **_page(cursor, limit))

    async def tail(
        self,
        child_id: str,
        *,
        run_id: str | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> TailResult:
        _check(_identifier(child_id) and (run_id is None or _identifier(run_id)))
        return await self._request(
            "subagentTail", childId=child_id, runId=run_id, **_page(cursor, limit)
        )

    async def subscribe_roster(self) -> SubagentWatch:
        """Follow one DM's roster. The first event is its bounded baseline."""
        if self._parents is None:
            self._parents = {}
        return await self._request("subagentRoster")

    async def subscribe(
        self,
        child_id: str,
        *,
        after: str | None = None,
        transcript: SubagentTranscript | None = None,
    ) -> SubagentWatch:
        _check(_identifier(child_id) and (after is None or _identifier(after)))
        if transcript is not None:
            _check(transcript.child_id == child_id and after in (None, transcript.position))
            after = transcript.position
        return await self._request("subagentSubscribe", transcript, childId=child_id, after=after)

    async def subscribe_transcript(
        self, child_id: str
    ) -> tuple[SubagentTranscript, SubagentWatch]:
        """Return one selected child's live transcript and its change watch.

        Requires ordered history. All available pages have been merged on return;
        check view.snapshot().coverage for incomplete provider evidence. The view
        applies changes automatically. watch.next_event() reports only subsequent
        changes. Release with await observer.unsubscribe(watch.subscription_id).
        """
        if not self.history:
            raise SubagentError("unsupported")
        read = await self.read(child_id)
        view = SubagentTranscript(read)
        try:
            watch = await self.subscribe(child_id, transcript=view)
            watch._check_active()
            # Subscribe at Read.asOf before the first unfiltered Tail. Each
            # continuation stays pinned to that cut, even across empty pages.
            tail = await self._request("subagentTail", view, childId=child_id)
            watch._check_active()
            view._bootstrap_tail(tail)
            for kind, merge, cursor in (
                ("subagentTail", view._bootstrap_tail, tail.next_cursor),
                ("subagentRead", view.merge_read, read.next_cursor),
            ):
                seen: set[str] = set()
                while cursor is not None:
                    if cursor in seen or len(seen) >= _MAX_DETAIL_CURSORS:
                        raise SubagentError("resync_required")
                    seen.add(cursor)
                    page = await self._request(kind, view, childId=child_id, cursor=cursor)
                    watch._check_active()
                    merge(page)
                    cursor = page.next_cursor
            # No await between discarding notifications already folded into
            # the hydrated view and handing the live stream to the caller.
            watch._clear_events()
            return view, watch
        except BaseException:
            # Dispatch can install the ACK just before cancellation interrupts
            # subscribe(). Match the private view, never another caller's child.
            # ACKs arriving after cancellation are released by _dispatch.
            for sid, active in list(self._watches.items()):
                if active._transcript is view:
                    with suppress(WebSocketException, OSError, asyncio.TimeoutError):
                        await self._release(sid)
                    break
            raise

    async def unsubscribe(self, subscription_id: str) -> None:
        _check(_identifier(subscription_id) and subscription_id in self._watches)
        view = self._watches[subscription_id]._transcript
        await self._request("subagentUnsubscribe", view, subscriptionId=subscription_id)

    async def _release(self, sid):
        # A late or unusable ACK must not leave the peer streaming indefinitely.
        self._retire(sid, "resync_required")
        self._sequence += 1
        await asyncio.wait_for(
            self._ws.send(
                json.dumps(
                    {
                        "type": "subagentUnsubscribe",
                        "requestId": str(self._sequence),
                        "subscriptionId": sid,
                    }
                )
            ),
            10,
        )

    async def _receive(self):
        try:
            while not self._closed:
                raw = json.loads(await self._ws.recv())
                _check(isinstance(raw, dict))
                rid = raw.get("requestId")
                try:
                    frame = decode_frame(raw, history=self._history)
                    await self._dispatch(frame)
                except SubagentError as exc:
                    # A malformed change on one known watch breaks only its
                    # continuity. Never infer scope from child display data.
                    sid = raw.get("subscriptionId")
                    if (
                        exc.code == "invalid_request"
                        and raw.get("type") == "subagentEvent"
                        and "requestId" not in raw
                        and _identifier(sid)
                    ):
                        if sid in self._retired:
                            continue
                        if sid in self._watches:
                            await self._release(sid)
                            continue
                    self._scopes.pop(rid, None)
                    if rid not in self._pending:
                        raise
                    self._fail(rid, exc.code)
        except SubagentError as exc:
            self._finish(exc.code)
        except (ValueError, TypeError, RecursionError):
            self._finish("invalid_request")
        except (WebSocketException, OSError, asyncio.TimeoutError) as exc:
            self._finish(_transport_error(exc))
        finally:
            self._finish("unavailable")
            await self._ws.close()

    async def _dispatch(self, frame):
        if isinstance(frame, (ItemEvent, StatusEvent, RosterEvent, WatchError)):
            sid = frame.subscription_id
            if sid in self._retired:
                return
            watch = self._watches.get(sid)
            if not watch:
                raise SubagentError("resync_required")
            if isinstance(frame, WatchError):
                if frame.code in ("revoked", "denied"):
                    self._withdraw(frame.code, watch.child_id)
                else:
                    self._retire(sid, frame.code)
            else:
                try:
                    if isinstance(frame, RosterEvent) and watch.position != frame.position:
                        watch._deliver(frame)
                        self._parents = {row.child_id: row.parent_child_id for row in frame.roster}
                    else:
                        watch._deliver(frame)
                except SubagentError:
                    await self._release(sid)
            return
        rid = frame.request_id
        if rid in self._scopes:
            scope = self._scopes.pop(rid)
            if isinstance(frame, RequestError) and frame.code in ("revoked", "denied"):
                self._withdraw(frame.code, scope)
                return
        pending = self._pending.get(rid)
        if pending is None or pending.result.done():
            _check(rid.isdecimal() and 0 < int(rid) <= self._sequence)
            if (
                isinstance(frame, Subscribed)
                and frame.subscription_id not in self._watches
                and frame.subscription_id not in self._retired
            ):
                await self._release(frame.subscription_id)
            return
        command = pending.command
        kind = command["type"]
        child = command.get("childId")
        if isinstance(frame, RequestError):
            self._fail(rid, frame.code)
            return
        result = frame
        if isinstance(frame, Subscribed):
            sid = frame.subscription_id
            _check(
                kind in ("subagentSubscribe", "subagentRoster")
                and sid not in self._watches
                and sid not in self._retired
            )
            if command.get("after", frame.position) != frame.position:
                await self._release(sid)
                raise SubagentError("resync_required")
            result = self._watches[sid] = SubagentWatch(frame, child, pending.transcript)
        elif isinstance(frame, Unsubscribed):
            _check(
                kind == "subagentUnsubscribe" and command["subscriptionId"] == frame.subscription_id
            )
        else:
            _check(frame.type == kind + "Result")
            if isinstance(frame, ReadResult):
                _check(frame.child_id == child)
            if isinstance(frame, TailResult) and any(
                row.acp.params.session_id != child or row.run_id != command.get("runId", row.run_id)
                for row in frame.items
            ):
                raise SubagentError("resync_required")
        self._pending.pop(rid)
        pending.result.set_result(result)
