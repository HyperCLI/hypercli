"""Single secret-authenticated GET for a private trigger receipt."""
from __future__ import annotations

import json
import re
import ssl
from contextlib import closing
from dataclasses import dataclass, field
from http.client import HTTPConnection, HTTPSConnection
from typing import Literal, TypedDict
from urllib.parse import SplitResult, quote, unquote, urlsplit
from uuid import UUID

from .config import DEFAULT_AGENTS_API_BASE_URL, _normalize_agents_api_base, get_config_value


class _Queued(TypedDict):
    requestId: str
    state: Literal["queued"]


class _Failure(TypedDict):
    code: str
    message: str


class _OptionalFields(TypedDict, total=False):
    message: str
    stopReason: str
    error: _Failure


class _Settled(_OptionalFields):
    requestId: str
    state: Literal["completed", "failed", "cancelled"]
    settledAt: str
    usage: int | None


WebhookResult = _Queued | _Settled


@dataclass(frozen=True)
class WebhookResultLookup:
    result: WebhookResult = field(repr=False)
    retry_after_seconds: int | None = None


class WebhookResultError(Exception):
    def __init__(self, message: str, status: int | None = None, retry_after_seconds: int | None = None):
        super().__init__(message)
        self.status = status
        self.retry_after_seconds = retry_after_seconds


def _canonical(value: str) -> str:
    try:
        return str(UUID(value))
    except ValueError:
        return value


def _parse(body: object, request_id: str, secret: str) -> WebhookResult:
    invalid = WebhookResultError("Malformed webhook result")

    def text(value: object) -> str:
        if not isinstance(value, str) or secret in value:
            raise invalid
        return value

    if not isinstance(body, dict):
        raise invalid
    received = text(body.get("requestId"))
    if _canonical(received) != _canonical(request_id):
        raise invalid
    state = body.get("state")
    if state == "queued":
        if body.keys() & {"settledAt", "usage", "stopReason", "message", "error"}:
            raise invalid
        return {"requestId": received, "state": "queued"}
    if state not in ("completed", "failed", "cancelled") or "usage" not in body:
        raise invalid
    settled = text(body.get("settledAt"))
    usage = body["usage"]
    if not settled.strip() or (usage is not None and (type(usage) is not int or not 0 <= usage < 2**53)):
        raise invalid
    result: _Settled = {"requestId": received, "state": state, "settledAt": settled, "usage": usage}
    if "message" in body:
        result["message"] = text(body["message"])
    if "stopReason" in body:
        result["stopReason"] = text(body["stopReason"])
    if "error" in body:
        error = body["error"]
        if not isinstance(error, dict):
            raise invalid
        result["error"] = {"code": text(error.get("code")), "message": text(error.get("message"))}
    return result


def _receiver_base(explicit: str | None) -> SplitResult:
    # Validate before normalization: it drops userinfo, bad ports and queries.
    agents = explicit if explicit is not None else get_config_value("HYPER_AGENTS_API_BASE")
    raw = agents if agents is not None else get_config_value("HYPER_API_BASE") or DEFAULT_AGENTS_API_BASE_URL
    if not re.fullmatch(r"[!-~]+", raw) or any(c in raw for c in "\\?#"):
        raise ValueError
    base = urlsplit(raw)
    if (
        base.scheme not in ("http", "https")
        or not base.hostname
        or not re.fullmatch(r"(?:[a-zA-Z0-9._-]+|\[[a-fA-F0-9:.]+\])(?::[0-9]+)?", base.netloc)
        or base.port == 0
        or base.path.startswith("//")
        or re.search(r"%(?![0-9a-fA-F]{2})", base.path)
    ):
        raise ValueError
    for segment in base.path.split("/"):
        decoded = unquote(segment)
        if decoded in (".", "..") or re.search(r"[/\\\x00-\x1f\x7f]", decoded):
            raise ValueError
    return urlsplit(_normalize_agents_api_base(raw, preserve_origin=agents is not None))


def _receive(webhook_id: str, request_id: str, secret: str, base: SplitResult) -> tuple[int, str, bytes]:
    # HTTPX and httpcore can log the peer's reason phrase, headers or parse
    # failures before SDK sanitization. Keep wire diagnostics local and off.
    path = f"{base.path}/webhooks/{quote(webhook_id, safe='')}/results/{quote(request_id, safe='')}"
    # Keep IPv6 brackets intact when the connection parses the authority.
    connection: HTTPConnection
    if base.scheme == "https":
        connection = HTTPSConnection(base.netloc, timeout=30, context=ssl.create_default_context())
    else:
        connection = HTTPConnection(base.netloc, timeout=30)
    with closing(connection):
        connection.set_debuglevel(0)
        connection.request("GET", path, headers={"Authorization": f"Bearer {secret}", "Accept": "application/json"})
        with connection.getresponse() as response:
            data = response.read() if response.status in (200, 404) else b""
            return response.status, response.getheader("Retry-After", "").strip(), data


def get_webhook_result(
    webhook_id: str, request_id: str, secret: str, *, agents_api_base: str | None = None,
) -> WebhookResultLookup:
    """Read once without an account key. Use an absolute HTTP(S) base without
    credentials, query or fragment. Retry delays are advisory only.
    """
    if not isinstance(secret, str) or not re.fullmatch(r"[!-~]+", secret) or any(
        not isinstance(ref, str) or not ref.strip() or ref in (".", "..") or secret in ref
        for ref in (webhook_id, request_id)
    ):
        raise WebhookResultError("Invalid webhook lookup parameters")
    try:
        response = _receive(webhook_id, request_id, secret, _receiver_base(agents_api_base))
    except Exception:
        # A transport exception may retain the request and its Authorization header.
        response = None
    if response is None:
        raise WebhookResultError("Receiver request failed")
    status, raw, data = response
    retry = None
    if secret not in raw and re.fullmatch("[0-9]{1,10}", raw) and int(raw) <= 2147483647:
        retry = int(raw)
    body = None
    if status in (200, 404):
        try:
            body = json.loads(data)
        except (ValueError, RecursionError):
            pass
    if status != 200:
        detail = "Webhook secret verification failed" if status == 401 else "Receiver rejected lookup"
        if status == 404 and isinstance(body, dict):
            if body.get("detail") in ("Webhook endpoint not found", "Webhook request not found"):
                detail = body["detail"]
        raise WebhookResultError(f"HTTP {status}: {detail}", status, retry if status in (429, 503) else None)
    result = _parse(body, request_id, secret)
    return WebhookResultLookup(result, retry if result["state"] == "queued" else None)
