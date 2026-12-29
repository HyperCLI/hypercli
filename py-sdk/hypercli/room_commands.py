"""Authenticated product commands. One in-flight call per SDK connection."""

import json
import threading
import time
import weakref
from contextlib import ExitStack
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4

from websockets.exceptions import InvalidStatus, WebSocketException
from websockets.sync.client import connect

from .http import APIError


def observe_url(ws_url: str, *, commands: bool = False) -> str:
    parts = urlsplit(ws_url)
    query = dict(parse_qsl(parts.query))
    query.pop("token", None)  # A legacy token takes precedence over Authorization.
    query["mode"] = "observe"
    if commands:
        query["roomCommands"] = "1"
    return urlunsplit(parts._replace(query=urlencode(query)))


def _remaining(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("Room command timed out")
    return remaining


def _receive(ws, deadline):
    raw = ws.recv(timeout=_remaining(deadline))
    if not isinstance(raw, str) or not isinstance(frame := json.loads(raw), dict):
        raise ValueError("Invalid Room command frame")
    return frame


class RoomCommands:
    def __init__(self, url, key, timeout):
        self._url = observe_url(url, commands=True)
        self._key = key
        self._timeout = timeout
        self._lock = threading.Lock()
        self._ws = None

    def close(self):
        with self._lock:
            if self._ws is not None:
                self._ws = None
                self._release()

    def _open(self, deadline):
        from .agents import _one_shot_ws_connection_factory

        class CommandConnection(_one_shot_ws_connection_factory()):
            def handshake(self, *args, **kwargs):
                try:
                    return super().handshake(*args, **kwargs)
                except InvalidStatus as exc:
                    if 300 <= exc.response.status_code < 400:
                        raise ValueError("Room command endpoint redirected") from None
                    raise

        with ExitStack() as stack:
            ws = stack.enter_context(connect(
                self._url, additional_headers={"Authorization": f"Bearer {self._key}"},
                open_timeout=min(10, _remaining(deadline)), close_timeout=1,
                max_size=32 * 1024 * 1024, create_connection=CommandConnection))
            ready = _receive(ws, deadline)
            version = ready.get("roomCommands")
            if ready.get("type") != "ready" or type(version) is not int or version != 1:
                raise ValueError("Server did not negotiate roomCommands:1")
            self._ws = ws
            self._release = weakref.finalize(self, stack.pop_all().close)

    def call(self, op, **fields):
        request_id = str(uuid4())
        payload = json.dumps(dict(type="roomCommand", requestId=request_id, op=op, **fields), allow_nan=False)
        deadline = time.monotonic() + self._timeout
        if not self._lock.acquire(timeout=self._timeout):
            raise TimeoutError("Room command queue timed out")
        try:
            if self._ws is None or self._ws.state.name != "OPEN":
                if self._ws is not None:
                    self._release()
                    self._ws = None
                self._open(deadline)
            timeout = _remaining(deadline)
            try:
                # websockets.sync exposes a recv timeout, but sendall uses
                # the socket timeout. Bound the write without an idle timeout.
                sock = self._ws.socket
                previous = sock.gettimeout()
                sock.settimeout(timeout)
                try:
                    self._ws.send(payload)
                finally:
                    if sock.fileno() >= 0:
                        sock.settimeout(previous)
                while True:
                    frame = _receive(self._ws, deadline)
                    if frame.get("type") == "roomResult" and frame.get("requestId") == request_id:
                        break  # Other product frames and late receipts cannot settle this call.
                status = frame.get("status")
                if (frame.get("op") != op or type(status) is not int or not 200 <= status <= 599
                        or "data" not in frame):
                    raise ValueError("Invalid Room result")
                data = frame["data"]
                if status >= 300:
                    detail = data.get("detail", data) if isinstance(data, dict) else data
                    raise APIError(status, detail if status >= 400 else "Outcome unknown: unexpected redirect",
                                   response_text=json.dumps(data))
                expected = 201 if op in ("createRoom", "createRoomSession", "createRoomMessage") else 200
                shape = list if op in ("getRoomEvents", "listRoomGrants", "listSessionGrants") else dict
                if status != expected or not isinstance(data, shape):
                    raise ValueError("Invalid Room result")
                return data
            except (OSError, WebSocketException, ValueError) as exc:
                raise ConnectionError(f"Outcome unknown: {op} received no valid result") from exc
        finally:
            self._lock.release()
