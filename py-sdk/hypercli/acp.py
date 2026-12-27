"""Vanilla ACP v1 client. Prompts settle on their correlated terminal response.

Platform history and receipts are separate APIs. This client never resends input.
"""
from __future__ import annotations

import asyncio
import inspect
import logging
from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from acp import schema
from acp.connection import Connection
from acp.exceptions import RequestError
from acp.ws.client import _WebSocketTransport
from pydantic import TypeAdapter, ValidationError
from websockets.asyncio.client import connect as websocket_connect
from websockets.exceptions import WebSocketException

from .first_message import first_message_meta, _resolve_metadata
from .sessions import _parse_session_setup

logger = logging.getLogger("hypercli.acp")
ACP_PROTOCOL_VERSION = 1
# Transport capacity, not content admission: 25,000,000 decoded image bytes
# become 33,333,336 base64 bytes, duplicated by native OpenCode tool output.
ACP_MESSAGE_BYTES = 100_000_000
DEFAULT_OPEN_TIMEOUT = 30.0
DEFAULT_CLIENT_INFO = {"name": "hypercli-py-sdk", "version": ""}
ACP_PROXY_UNKNOWN_SESSION_CLOSE_CODE = 4404
ACP_TERMINAL_CLOSE_CODES = frozenset({4401, 4403, 4404, 4408})
_NOTICE_QUEUE_ERRORS = (asyncio.QueueFull,)
if hasattr(asyncio, "QueueShutDown"):  # Python 3.13+
    _NOTICE_QUEUE_ERRORS += (asyncio.QueueShutDown,)
RequestListener = Callable[..., Any]
# ts acp.ts:503 — typed elicitation responder refusal carries this code/message.
ELICITATION_NO_RESPONDER_ERROR_CODE = -32603
ELICITATION_NO_RESPONDER_MESSAGE = "No elicitation responder"
_UNSET_CWD = object()
# The pinned schema models elicitation as discriminated unions.
ELICITATION_REQUEST = TypeAdapter(schema.CreateElicitationRequest)
ELICITATION_RESPONSE = TypeAdapter(schema.CreateElicitationResponse)


async def create_websocket_stream(url, *, headers=None):
    # Pinned 9d07d787's helper accepts only url/headers/cookie_store, with no
    # connection kwargs. Reuse its transport constructor over a bounded socket
    # (as the backend does), preserving upstream framing and close semantics.
    # Leave the existing websockets queue/backpressure and handshake defaults.
    connection = await websocket_connect(url, additional_headers=headers, max_size=ACP_MESSAGE_BYTES)
    return _WebSocketTransport(connection)


class ACPError(RuntimeError):
    """Base ACP failure."""


class RetryableACPError(ACPError):
    """Failure before a prompt write; no automatic retry is performed."""


class AmbiguousDeliveryError(ACPError):
    def __init__(self, detail="", *, cause=None):
        self.detail = detail
        super().__init__(f"ACP delivery or foreground outcome is unresolved ({detail}); input is not retried")
        self.__cause__ = cause


class ACPTerminalCloseError(ACPError):
    def __init__(self, code, reason="", *, cause=None):
        self.code, self.reason = code, reason
        super().__init__(f"ACP connection refused ({code}): {reason}")
        self.__cause__ = cause


class ACPClosedError(ACPError):
    pass


class ACPRequestError(ACPError):
    def __init__(self, method, code, message, data=None):
        self.method, self.code, self.rpc_message, self.data = method, code, message, data
        super().__init__(f"ACP {method} failed ({code}): {message}")


class ACPUnavailableError(ACPError):
    def __init__(self, capability, detail):
        self.capability = capability
        super().__init__(f"{capability} is not available: {detail}")


class ACPStartupError(ACPError):
    """Product capacity refusal before native startup; not a native JSON-RPC error."""

    code = "unavailable"

    def __init__(self, message):
        self.message = message
        super().__init__(f"ACP session startup was refused (unavailable): {message}")


@dataclass(frozen=True)
class ACPPromptResult:
    """Native terminal prompt result, without a platform receipt dependency."""
    session_id: str
    stop_reason: str | None
    raw: dict[str, Any]
    message_id: str | None = None


class _Transport:
    """Keep disconnect observation beside the SDK-owned transport/reader."""
    def __init__(self, transport, owner):
        self.transport, self.owner = transport, owner
        self.writing = asyncio.Lock()

    async def send(self, message):
        async with self.writing:
            if (isinstance(message, dict) and message.get("method") == "session/new"
                    and isinstance(message.get("params"), dict)):
                first_message = self.owner._pending_first_messages.pop(id(message["params"]), None)
                if first_message is not None:
                    await self.transport.send({"type": "firstMessage", "text": first_message})
            await self.transport.send(message)

    async def receive(self):
        while True:
            try:
                message = await self.transport.receive()
            except Exception:
                async with self.writing:
                    self.owner._disconnect()
                raise
            if message is None:
                # The pinned SDK transport owns the socket. Preserve its public
                # WebSocket close classification at this one transport boundary.
                async with self.writing:
                    self._observe_close()
                return None
            if (isinstance(message, dict) and message.get("type") == "artifactPublished"
                    and "jsonrpc" not in message):
                notices = self.owner._artifact_notices
                sid = message.get("sessionId")
                if (notices is not None and set(message) == {"type", "sessionId"}
                        and isinstance(sid, str) and sid):
                    try:
                        notices.put_nowait(sid)
                    except _NOTICE_QUEUE_ERRORS:
                        pass  # Optional notices must not interrupt ACP responses.
                continue
            if isinstance(message, dict) and message.get("type") == "sessionStartupError" \
                    and await self._refuse_startup(message):
                # Product capacity refusal consumed here; the JSON-RPC reader
                # keeps reading the still-open connection.
                continue
            return message

    async def _refuse_startup(self, message):
        """Settle the pending request a product ``sessionStartupError`` refuses.

        The host reports session-startup capacity refusals as a product frame,
        not a JSON-RPC response, and keeps the connection open; the upstream
        connection would otherwise leave the request pending forever. Returns
        True when the frame is consumed here.
        """
        error = message.get("error")
        request_id = message.get("requestId")
        if (not isinstance(request_id, (str, int)) or isinstance(request_id, bool)
                or not isinstance(error, dict) or error.get("code") != "unavailable"
                or not isinstance(error.get("message"), str)):
            return False
        pending = getattr(self.owner._connection, "_pending", None)
        if isinstance(pending, dict):
            future = pending.pop(request_id, None)
            if future is not None and not future.done():
                future.set_exception(ACPStartupError(error["message"]))
            return True
        # The upstream pending-request seam is absent in this installed version.
        # Fail the connection with the refusal instead of leaving the request
        # pending forever on an open socket.
        logger.warning("ACP sessionStartupError cannot reach the upstream pending map; closing the connection")
        self.owner._disconnect(ACPStartupError(error["message"]))
        await self.close()
        return True

    async def close(self):
        await self.transport.close()
        self._observe_close()

    def _observe_close(self):
        socket = getattr(self.transport, "_ws", None)
        code = getattr(socket, "close_code", None)
        error = ACPTerminalCloseError(code, getattr(socket, "close_reason", "") or "") if code in ACP_TERMINAL_CLOSE_CODES else None
        self.owner._disconnect(error)


class ACPClient:
    """One connection using the pinned upstream v1 SDK runtime."""
    def __init__(self, transport, *, on_update=None, resolve_default_cwd=None,
                 resolve_session_setup=None, on_permission_request=None,
                 on_elicitation_request=None, artifact_notices: asyncio.Queue[str] | None = None):
        self._artifact_notices = artifact_notices
        self._closed = False
        self._disconnected = False
        self._transport_error = None
        self._initialize_response = {}
        self._update_listeners = [on_update] if on_update else []
        self._request_listeners = {}
        self._resolve_default_cwd = resolve_default_cwd
        self._resolve_session_setup = resolve_session_setup
        self._permission_handler = on_permission_request
        self._elicitation_handler = on_elicitation_request
        self._session_setups: dict[str, dict[str, Any]] = {}
        self._config_revision = 0
        self._session_config_options: dict[str, tuple[int, list[dict[str, Any]]]] = {}
        self._pending_first_messages: dict[int, str] = {}
        self._transport = _Transport(transport, self)
        self._connection = Connection(self._handle_message, self._transport)

    @classmethod
    async def connect(cls, url, *, token=None, open_timeout=DEFAULT_OPEN_TIMEOUT, source=None,
                      client_info=None, client_capabilities=None, on_update=None,
                      resolve_default_cwd=None, resolve_session_setup=None,
                      on_permission_request=None, on_elicitation_request=None,
                      artifact_notices: asyncio.Queue[str] | None = None):
        """Connect with caller-declared capabilities (empty by default).

        Callers advertising filesystem or terminal support must register the
        corresponding request listeners before starting session operations.
        ``on_permission_request`` and ``on_elicitation_request`` pass through
        typed native request handlers; the default permission outcome stays
        ``cancelled`` and an unanswered elicitation gets the typed
        ``No elicitation responder`` error.
        """
        if source is not None:
            parts = urlsplit(url)
            query = dict(parse_qsl(parts.query, keep_blank_values=True))
            query["source"] = source
            url = urlunsplit(parts._replace(query=urlencode(query)))
        try:
            transport = await asyncio.wait_for(create_websocket_stream(url,
                headers={"Authorization": f"Bearer {token}"} if token else None), open_timeout)
        except (TimeoutError, WebSocketException, OSError) as exc:
            raise RetryableACPError(f"ACP connect failed: {exc}") from exc
        client = cls(transport, on_update=on_update, artifact_notices=artifact_notices,
                     resolve_default_cwd=resolve_default_cwd,
                     resolve_session_setup=resolve_session_setup,
                     on_permission_request=on_permission_request,
                     on_elicitation_request=on_elicitation_request)
        try:
            request = schema.InitializeRequest(protocol_version=ACP_PROTOCOL_VERSION,
                client_info=schema.Implementation.model_validate(client_info or DEFAULT_CLIENT_INFO),
                client_capabilities=schema.ClientCapabilities.model_validate(client_capabilities or {}))
            result = schema.InitializeResponse.model_validate(await asyncio.wait_for(
                client._connection.send_request("initialize", request.model_dump(by_alias=True, exclude_unset=True)), open_timeout))
            client._initialize_response = result.model_dump(by_alias=True, exclude_unset=True)
            if result.protocol_version != ACP_PROTOCOL_VERSION:
                raise ACPUnavailableError("initialize", "This client requires ACP v1")
        except BaseException as exc:
            await client.close()
            if isinstance(client._transport_error, ACPTerminalCloseError):
                raise client._transport_error from exc
            if isinstance(exc, RequestError):
                raise ACPRequestError("initialize", exc.code, str(exc), exc.data) from exc
            if isinstance(exc, (TimeoutError, ConnectionError, WebSocketException, OSError)):
                raise RetryableACPError("ACP initialize did not complete") from exc
            raise
        return client

    @property
    def initialize_response(self):
        return self._initialize_response

    @property
    def closed(self):
        return self._closed

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        await self.close()

    async def close(self):
        if not self._closed:
            self._closed = True
            self._disconnect()
            # Let an interrupted write unwind before the SDK rejects remaining
            # RPC waiters. This avoids a second, unobserved future exception in
            # the pinned SDK's write-failure/reader-close race.
            await self._transport.close()
            async with self._transport.writing:
                await self._connection.close()

    def _disconnect(self, error=None):
        self._disconnected = True
        if error is not None:
            self._transport_error = error

    def add_update_listener(self, listener):
        self._update_listeners.append(listener)
        def unsubscribe():
            if listener in self._update_listeners:
                self._update_listeners.remove(listener)
        return unsubscribe

    def add_request_listener(self, method, listener):
        """Register a sync/async handler: exact receives params, '*' receives method, params.

        The first exact handler wins; otherwise the first wildcard handler runs.
        Registration does not change the capabilities sent during initialize.
        """
        self._request_listeners.setdefault(method, []).append(listener)
        return lambda: self.remove_request_listener(method, listener)

    def remove_request_listener(self, method, listener):
        listeners = self._request_listeners.get(method, [])
        if listener in listeners:
            listeners.remove(listener)

    def set_permission_handler(self, handler: RequestListener | None):
        """Register the typed ``session/request_permission`` handler.

        With no handler the client keeps answering ``cancelled``; a
        registered listener for the method still takes precedence.
        """
        self._permission_handler = handler

    def set_elicitation_handler(self, handler: RequestListener | None):
        """Register the typed ``elicitation/create`` responder.

        Without a responder the peer receives the typed
        ``No elicitation responder`` error instead of a generic refusal.
        """
        self._elicitation_handler = handler

    async def request_permission(self, **params):
        request = schema.RequestPermissionRequest.model_validate(params)
        wire = request.model_dump(by_alias=True, exclude_unset=True)
        result = await self._dispatch_request("session/request_permission", wire)
        return schema.RequestPermissionResponse.model_validate(result)

    def _has_request_listener(self, method: str) -> bool:
        return bool(self._request_listeners.get(method) or self._request_listeners.get("*"))

    async def _confirm_permission_request(self, wire: dict[str, Any]) -> dict[str, Any]:
        """Type-check the caller's permission answer before it returns."""
        if self._permission_handler is None:
            return {"outcome": {"outcome": "cancelled"}}
        try:
            result = self._permission_handler(wire)
            if inspect.isawaitable(result):
                result = await result
        except ACPRequestError as exc:
            raise RequestError(exc.code, exc.rpc_message, exc.data) from exc
        return schema.RequestPermissionResponse.model_validate(
            result).model_dump(by_alias=True, exclude_unset=True)

    async def _create_elicitation(self, params):
        wire = ELICITATION_REQUEST.validate_python(params).model_dump(
            by_alias=True, exclude_unset=True)
        if self._has_request_listener("elicitation/create"):
            # Raw escape hatches stay authoritative for their methods.
            result = await self._dispatch_request("elicitation/create", wire)
        elif self._elicitation_handler is None:
            raise RequestError(ELICITATION_NO_RESPONDER_ERROR_CODE,
                                ELICITATION_NO_RESPONDER_MESSAGE)
        else:
            try:
                result = self._elicitation_handler(wire)
                if inspect.isawaitable(result):
                    result = await result
            except ACPRequestError as exc:
                raise RequestError(exc.code, exc.rpc_message, exc.data) from exc
        return ELICITATION_RESPONSE.validate_python(
            result or {}).model_dump(by_alias=True, exclude_unset=True)

    async def _dispatch_request(self, method, params):
        listeners = self._request_listeners.get(method)
        specific = bool(listeners)
        listeners = listeners or self._request_listeners.get("*")
        if not listeners:
            if method == "session/request_permission":
                return await self._confirm_permission_request(params)
            if method == "elicitation/create":
                return await self._create_elicitation(params)
            raise RequestError.method_not_found(method)
        try:
            listener = listeners[0]
            result = listener(params) if specific else listener(method, params)
            if inspect.isawaitable(result):
                result = await result
            return result
        except ACPRequestError as exc:
            raise RequestError(exc.code, exc.rpc_message, exc.data) from exc

    async def _handle_message(self, method, params, is_notification):
        # Upstream owns RPC/callback correlation; updates are opaque peer data.
        if is_notification:
            if method == "session/update":
                update = params.get("update", {})
                if update.get("sessionUpdate") == "config_option_update":
                    self._config_revision += 1
                    self._session_config_options[params["sessionId"]] = (
                        self._config_revision, deepcopy(update["configOptions"]))
                for listener in list(self._update_listeners):
                    try:
                        result = listener(params)
                        if inspect.isawaitable(result):
                            await result
                    except Exception:
                        logger.exception("ACP update listener failed")
            return None
        if method == "session/request_permission":
            result = await self.request_permission(**params)
            return result.model_dump(by_alias=True, exclude_unset=True)
        if method == "elicitation/create":
            return await self._create_elicitation(params)
        return await self._dispatch_request(method, params)

    async def new_session(self, *, cwd=_UNSET_CWD, mcp_servers=None,
                           first_message_metadata=None, session_opening=None, first_message: str | None = None) -> str:
        """Create using the runtime-owned launch default or a verbatim override.

        ``first_message_metadata`` optionally carries the approved
        ``com.hypercli/session-opening`` correlation record; it is sent on this
        request only and never retained into the stored setup, so a resume of
        the same session never repeats it.

        ``first_message`` optionally sends the product ``firstMessage`` frame
        immediately before ``session/new`` on the same socket without adding
        ACP params.
        """
        if first_message is not None and not isinstance(first_message, str):
            raise TypeError("first_message must be a string")
        if cwd is _UNSET_CWD:
            if self._resolve_default_cwd is None:
                raise ACPUnavailableError("session/new", "runtime path discovery is unavailable on this connection")
            cwd = self._resolve_default_cwd()
            if inspect.isawaitable(cwd):
                cwd = await cwd
        setup = {"cwd": cwd, "mcpServers": deepcopy(mcp_servers or [])}
        params = dict(setup)
        metadata = _resolve_metadata(first_message_metadata, session_opening)
        if metadata is not None:
            params.update(first_message_meta(metadata))
        if first_message is not None:
            self._pending_first_messages[id(params)] = first_message
        try:
            started = self._config_revision
            result = await self.request("session/new", params)
        finally:
            self._pending_first_messages.pop(id(params), None)
        session_id = schema.NewSessionResponse.model_validate(result).session_id
        self._session_setups[session_id] = setup
        if "configOptions" in result:
            self._retain_config_reply(session_id, result["configOptions"] or [], started)
        return session_id

    def _retain_config_reply(self, session_id, options, started):
        observed, _ = self._session_config_options.get(session_id, (0, []))
        if observed <= started:
            self._session_config_options[session_id] = (observed, deepcopy(options))

    def session_config_options(self, session_id):
        """Latest native configuration; a copy so callers cannot mutate the cache."""
        return deepcopy(self._session_config_options.get(session_id, (0, []))[1])

    async def list_sessions(self, *, cwd=None, cursor=None):
        """List the peer's standard native ACP session catalog.

        Platform discovery status and retained metadata are separate
        platform surfaces; this is only the native catalog, keyset-paged by
        ``next_cursor``.
        """
        request = schema.ListSessionsRequest(cwd=cwd, cursor=cursor)
        result = await self.request(
            "session/list", request.model_dump(by_alias=True, exclude_unset=True))
        return schema.ListSessionsResponse.model_validate(result)

    async def close_session(self, session_id):
        """Close the remote session using the supported native operation.

        Distinct from closing this client's transport or deleting stored
        platform history; drops the locally tracked setup and configuration.
        """
        request = schema.CloseSessionRequest(session_id=session_id)
        result = await self.request(
            "session/close", request.model_dump(by_alias=True, exclude_unset=True))
        response = schema.CloseSessionResponse.model_validate(result)
        self._session_setups.pop(session_id, None)
        self._session_config_options.pop(session_id, None)
        return response

    async def set_config_option(self, session_id, config_id, value):
        started = self._config_revision
        result = await self.request("session/set_config_option", {
            "sessionId": session_id, "configId": config_id, "value": value,
            **({"type": "boolean"} if isinstance(value, bool) else {}),
        })
        self._retain_config_reply(session_id, result["configOptions"], started)
        return result

    async def _original_session_cwd(self, session_id):
        setup = self._session_setups.get(session_id)
        if setup is not None:
            return setup["cwd"]
        cursor = None
        seen = set()
        while True:
            page = schema.ListSessionsResponse.model_validate(
                await self.request("session/list", {"cursor": cursor} if cursor is not None else {}))
            for entry in page.sessions:
                if entry.session_id == session_id:
                    return entry.cwd
            cursor = page.next_cursor
            if not cursor:
                raise ACPUnavailableError(
                    "session/resume",
                    f"session {session_id!r} was not found in the available session catalog; "
                    "cannot resolve its original cwd. Check the session ID and saved session setup",
                )
            if cursor in seen:
                raise ACPUnavailableError("session/list", "catalog repeated a pagination cursor")
            seen.add(cursor)

    async def resume_session(self, session_id, *, cwd=_UNSET_CWD, mcp_servers=None):
        """Resume the exact identity with its original catalog/stored setup."""
        previous = self._session_setups.get(session_id, {})
        if mcp_servers is None and not previous and self._resolve_session_setup is not None:
            recovered = self._resolve_session_setup(session_id)
            if inspect.isawaitable(recovered):
                recovered = await recovered
            if recovered is not None:
                # Typed standard setup parsing; resolver failures must not turn
                # an unknown intended MCP list into an explicit empty override.
                previous = _parse_session_setup(recovered)
        if cwd is _UNSET_CWD:
            cwd = previous["cwd"] if previous else await self._original_session_cwd(session_id)
        setup = {"cwd": cwd, "mcpServers": deepcopy(mcp_servers if mcp_servers is not None else previous.get("mcpServers", []))}
        params = {"sessionId": session_id, **setup}
        started = self._config_revision
        result = await self.request("session/resume", params)
        self._session_setups[session_id] = setup
        if "configOptions" in result:
            self._retain_config_reply(session_id, result["configOptions"] or [], started)
        return result

    async def submit_prompt(self, session_id, prompt, *, timeout=None, first_message_metadata=None, session_opening=None) -> schema.PromptResponse:
        """Submit once and await the native terminal stop reason."""
        return await self._submit(session_id, prompt, timeout=timeout,
            first_message_metadata=first_message_metadata, session_opening=session_opening)

    async def _submit(self, session_id, prompt, *, timeout=None,
                      first_message_metadata=None, session_opening=None) -> schema.PromptResponse:
        blocks = [{"type": "text", "text": prompt}] if isinstance(prompt, str) else prompt
        params = {"sessionId": session_id, "prompt": blocks}
        metadata = _resolve_metadata(first_message_metadata, session_opening)
        if metadata is not None:
            # The approved correlation record, on this first message prompt only.
            params.update(first_message_meta(metadata))
        operation = self.request("session/prompt", params)
        result = await asyncio.wait_for(operation, timeout) if timeout is not None else await operation
        try:
            return schema.PromptResponse.model_validate(result)
        except ValidationError as exc:
            raise ACPError("Invalid native terminal prompt response; input is not retried") from exc

    async def prompt(self, session_id, prompt, *, timeout=None, first_message_metadata=None, session_opening=None) -> ACPPromptResult:
        """Resolve on this request's terminal response, never activity or history."""
        result = await self._submit(session_id, prompt, timeout=timeout,
            first_message_metadata=first_message_metadata, session_opening=session_opening)
        return ACPPromptResult(session_id, result.stop_reason,
            result.model_dump(mode="json", by_alias=True, exclude_unset=True))

    async def cancel(self, session_id):
        params = schema.CancelNotification(session_id=session_id)
        await self._connection.send_notification("session/cancel", params.model_dump(by_alias=True, exclude_unset=True))

    async def request(self, method, params=None):
        """Low-level SDK JSON-RPC request, preserving result and error data."""
        if self._closed:
            raise ACPClosedError("ACP client is closed")
        if self._disconnected:
            if self._transport_error is not None:
                raise self._transport_error
            raise RetryableACPError("ACP transport disconnected before request write")
        try:
            return dict(await self._connection.send_request(method, params or {}) or {})
        except RequestError as exc:
            raise ACPRequestError(method, exc.code, str(exc), exc.data) from exc
        except (ConnectionError, WebSocketException, OSError) as exc:
            if method == "session/prompt":
                raise AmbiguousDeliveryError(str(exc), cause=exc) from exc
            if self._transport_error is not None:
                raise self._transport_error from exc
            if self._closed:
                raise ACPClosedError("ACP client closed") from exc
            raise RetryableACPError(f"ACP request interrupted: {exc}") from exc
