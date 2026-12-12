"""Agent deployment webhook registrations API client.

Wire contract: agents/backend/agents/webhooks/registration_routes.py
  POST   /agents/deployments/{agent_id}/webhooks
  GET    /agents/deployments/{agent_id}/webhooks
  DELETE /agents/deployments/{agent_id}/webhooks/{webhook_id}
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import quote

import httpx

from .config import _normalize_agents_api_base, get_agents_api_base_url
from .http import _handle_response

WebhookKind = Literal["trigger", "chat"]
WebhookState = Literal["active", "revoked"]

_VALID_KINDS = frozenset({"trigger", "chat"})
_VALID_STATES = frozenset({"active", "revoked"})


def derive_webhooks_api_base(agents_api_base: str | None = None) -> str:
    """Resolve the agents API base URL for deployment webhook routes (ensuring `/agents`)."""
    raw = agents_api_base or get_agents_api_base_url()
    return _normalize_agents_api_base(raw, preserve_origin=True).rstrip("/")


def _encode_ref(value: str) -> str:
    return quote(value, safe="")


def _as_dict(data: Any, context: str) -> dict[str, Any]:
    if not isinstance(data, dict):
        raise ValueError(f"{context} must be a JSON object.")
    return data


def _require_str(record: dict[str, Any], key: str, context: str) -> str:
    if key not in record or not isinstance(record[key], str) or not record[key]:
        raise ValueError(f'{context} missing required string field "{key}".')
    return record[key]


def _require_nullable_str(record: dict[str, Any], key: str, context: str) -> str | None:
    if key not in record:
        raise ValueError(f'{context} missing required field "{key}".')
    value = record[key]
    if value is not None and not isinstance(value, str):
        raise ValueError(f'{context} field "{key}" must be a string or null.')
    return value


def _require_kind(record: dict[str, Any], context: str) -> WebhookKind:
    value = _require_str(record, "kind", context)
    if value not in _VALID_KINDS:
        raise ValueError(f'{context} has invalid kind "{value}".')
    return value  # type: ignore[return-value]


def _require_state(record: dict[str, Any], context: str) -> WebhookState:
    value = _require_str(record, "state", context)
    if value not in _VALID_STATES:
        raise ValueError(f'{context} has invalid state "{value}".')
    return value  # type: ignore[return-value]


@dataclass
class WebhookRegistration:
    """Response from `POST /agents/deployments/{agent_id}/webhooks`.

    `secret` is minted server-side and returned only on fresh creation; an
    idempotent replay omits it (`secret is None`). Excluded from `repr` to
    prevent accidental log exposure.
    """

    id: str
    url: str
    state: WebhookState
    kind: WebhookKind
    provider: str | None = None
    label: str | None = None
    session_id: str | None = None
    secret: str | None = field(default=None, repr=False)

    @classmethod
    def from_dict(cls, data: Any) -> WebhookRegistration:
        context = "Webhook registration response"
        record = _as_dict(data, context)
        secret: str | None = None
        if "secret" in record:
            raw_secret = record["secret"]
            if not isinstance(raw_secret, str) or not raw_secret:
                raise ValueError(f'{context} field "secret" must be a non-empty string when present.')
            secret = raw_secret
        return cls(
            id=_require_str(record, "id", context),
            url=_require_str(record, "url", context),
            state=_require_state(record, context),
            kind=_require_kind(record, context),
            provider=_require_nullable_str(record, "provider", context),
            label=_require_nullable_str(record, "label", context),
            session_id=_require_nullable_str(record, "sessionId", context),
            secret=secret,
        )


@dataclass
class Webhook:
    """Metadata item from `GET /agents/deployments/{agent_id}/webhooks`."""

    id: str
    kind: WebhookKind
    provider: str | None
    label: str | None
    state: WebhookState
    created_at: str | None
    updated_at: str | None
    session_id: str | None = None

    @classmethod
    def from_dict(cls, data: Any) -> Webhook:
        context = "Webhook list item"
        record = _as_dict(data, context)
        return cls(
            id=_require_str(record, "id", context),
            kind=_require_kind(record, context),
            provider=_require_nullable_str(record, "provider", context),
            label=_require_nullable_str(record, "label", context),
            session_id=_require_nullable_str(record, "sessionId", context),
            state=_require_state(record, context),
            created_at=_require_nullable_str(record, "createdAt", context),
            updated_at=_require_nullable_str(record, "updatedAt", context),
        )


@dataclass
class WebhookRevokeReceipt:
    """Receipt returned by `DELETE /agents/deployments/{agent_id}/webhooks/{webhook_id}`."""

    id: str
    state: WebhookState
    kind: WebhookKind
    provider: str | None = None
    label: str | None = None
    session_id: str | None = None

    @classmethod
    def from_dict(cls, data: Any) -> WebhookRevokeReceipt:
        context = "Webhook revoke response"
        record = _as_dict(data, context)
        return cls(
            id=_require_str(record, "id", context),
            state=_require_state(record, context),
            kind=_require_kind(record, context),
            provider=_require_nullable_str(record, "provider", context),
            label=_require_nullable_str(record, "label", context),
            session_id=_require_nullable_str(record, "sessionId", context),
        )


class WebhooksAPI:
    """Client for deployment-scoped webhook registrations under `/agents/deployments/{agent_id}/webhooks`."""

    def __init__(
        self,
        api_key: str,
        api_base: str | None = None,
        agents_api_base: str | None = None,
        *,
        timeout: float = 30.0,
        transport: httpx.BaseTransport | None = None,
    ):
        if not api_key:
            raise ValueError("API key required for webhooks")
        self.api_key = api_key
        self.api_base = derive_webhooks_api_base(api_base or agents_api_base)
        self.timeout = timeout
        self._transport = transport

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        if extra:
            headers.update(extra)
        return headers

    def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        retries: int | None = None,
        backoff: float = 1.0,
    ) -> Any:
        attempts = retries if retries is not None else (3 if method == "GET" else 1)
        url = f"{self.api_base}{path}"
        req_headers = self._headers(headers)
        last_error: Exception | None = None
        for attempt in range(attempts):
            try:
                with httpx.Client(timeout=self.timeout, transport=self._transport) as client:
                    response = client.request(method, url, headers=req_headers, json=json)
                return _handle_response(response)
            except (httpx.ProxyError, httpx.ConnectError, httpx.ReadTimeout) as exc:
                last_error = exc
                if attempt < attempts - 1:
                    time.sleep(backoff * (attempt + 1))
                    continue
                raise
        assert last_error is not None
        raise last_error

    def create(
        self,
        agent_id: str,
        *,
        kind: WebhookKind,
        provider: str | None = None,
        label: str | None = None,
        session_id: str | None = None,
        idempotency_key: str | None = None,
    ) -> WebhookRegistration:
        """Register a deployment webhook (`POST /agents/deployments/{agent_id}/webhooks`)."""
        payload: dict[str, Any] = {"kind": kind}
        if provider is not None:
            payload["provider"] = provider
        if label is not None:
            payload["label"] = label
        if session_id is not None:
            payload["sessionId"] = session_id
        extra_headers = {"Idempotency-Key": idempotency_key} if idempotency_key is not None else None
        data = self._request(
            "POST",
            f"/deployments/{_encode_ref(agent_id)}/webhooks",
            json=payload,
            headers=extra_headers,
            retries=1,
        )
        return WebhookRegistration.from_dict(data)

    def list(self, agent_id: str) -> list[Webhook]:
        """List metadata for all webhooks registered on a deployment (`GET /agents/deployments/{agent_id}/webhooks`)."""
        data = self._request(
            "GET",
            f"/deployments/{_encode_ref(agent_id)}/webhooks",
            retries=3,
        )
        record = _as_dict(data, "Webhooks list response")
        items = record.get("items")
        if not isinstance(items, list):
            raise ValueError("Webhooks list response must contain an items array.")
        return [Webhook.from_dict(item) for item in items]

    def revoke(self, agent_id: str, webhook_id: str) -> WebhookRevokeReceipt:
        """Revoke an active webhook registration (`DELETE /agents/deployments/{agent_id}/webhooks/{webhook_id}`)."""
        data = self._request(
            "DELETE",
            f"/deployments/{_encode_ref(agent_id)}/webhooks/{_encode_ref(webhook_id)}",
            retries=1,
        )
        return WebhookRevokeReceipt.from_dict(data)
