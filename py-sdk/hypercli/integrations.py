"""Integrations facade API - OAuth-backed third-party provider connections.

Fronted by the /integrations FastAPI service (agents/integrations), authenticated
with the caller's product API key.
"""
import json
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote

from .http import request_with_retry, APIError

TAG_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")


def derive_integrations_api_base(agents_api_base: str) -> str:
    """Derive the facade base from the agents API base."""
    raw = (agents_api_base or "").rstrip("/")
    scheme_marker = "://"
    if scheme_marker not in raw:
        raw = f"https://{raw}"
    authority, _, path = raw.partition(scheme_marker)
    scheme, _, host = authority.partition("//")
    path = path.rstrip("/")
    if path.endswith("/integrations"):
        return f"{scheme}://{host}{path}"
    if path.endswith("/agents"):
        path = path[: -len("/agents")]
    return f"{scheme}://{host}{path}/integrations"


@dataclass
class IntegrationProvider:
    name: str
    provider_id: str
    display_name: str
    auth: str
    modes: list[str]
    backend: str
    icon_url: str
    categories: list[str] | None
    docs_url: str | None
    description: str | None
    connect_flow: dict | None = None


@dataclass
class ConnectionInfo:
    id: str
    errors: list[str]
    hyper_enabled: bool | None
    label: str | None
    tags: dict[str, str] | None = None
    created_at: str | None = None
    # Only present when the facade stamped the row at least once.
    updated_at: str | None = field(default=None, repr=False)


@dataclass
class ConnectionEntry:
    name: str
    provider: IntegrationProvider
    connected: bool
    backend_available: bool
    connection: ConnectionInfo | None
    connections: list[ConnectionInfo] | None = None
    filters_applied: bool = False


@dataclass
class ConnectSession:
    provider: str
    authorize_url: str
    expires_at: str | None
    stack: str


@dataclass
class TokenResponse:
    provider: str
    access_token: str
    expires_at: str | None
    stack: str


@dataclass
class CredentialsResponse:
    provider: str
    connection_id: str
    credentials: dict[str, Any]
    stack: str


def _string_or_none(value: Any) -> str | None:
    if isinstance(value, str):
        return value
    if value is None:
        return None
    return str(value)


def _connection_tags(value: Any, status_code: int = 400) -> dict[str, str] | None:
    if value is None:
        return None
    if not isinstance(value, dict):
        raise APIError(status_code, "Invalid connection tags")
    if len(value) > 32:
        raise APIError(status_code, "Invalid connection tags")
    for key, item in value.items():
        if not isinstance(key, str) or TAG_KEY.fullmatch(key) is None or not isinstance(item, str) \
                or len(item) > 256:
            raise APIError(status_code, "Invalid connection tags")
    tags = {key: value[key] for key in sorted(value)}
    if len(json.dumps(tags).encode("utf-8")) > 4096:
        raise APIError(status_code, "Invalid connection tags")
    return tags


def _provider_from_dict(data: dict[str, Any], name: str | None = None) -> IntegrationProvider:
    if not isinstance(data, dict):
        data = {}
    categories = data.get("categories")
    return IntegrationProvider(
        name=data.get("name") or name or "",
        provider_id=data.get("provider_id") or data.get("providerId") or "",
        display_name=data.get("display_name") or data.get("displayName") or data.get("name") or "",
        auth=data.get("auth") or "",
        modes=[str(m) for m in data["modes"]] if isinstance(data.get("modes"), list) else [],
        backend=data.get("backend") or "",
        icon_url=data.get("icon_url") or data.get("iconUrl") or "",
        categories=[str(c) for c in categories] if isinstance(categories, list) else None,
        docs_url=_string_or_none(data.get("docs_url") or data.get("docsUrl")),
        description=_string_or_none(data.get("description")),
        connect_flow=data.get("connect_flow") if isinstance(data.get("connect_flow"), dict) else None,
    )


def _connection_info_from_dict(data: Any) -> ConnectionInfo:
    if not isinstance(data, dict):
        data = {}
    hyper_enabled = data.get("hyper_enabled", data.get("hyperEnabled"))
    if not isinstance(hyper_enabled, bool):
        hyper_enabled = data.get("enabled") if isinstance(data.get("enabled"), bool) else None
    row = ConnectionInfo(
        id=str(data.get("id") or data.get("connection_id") or ""),
        errors=[str(e) for e in data["errors"]] if isinstance(data.get("errors"), list) else [],
        hyper_enabled=hyper_enabled,
        label=data.get("label") if isinstance(data.get("label"), str) and data.get("label") else None,
        tags=_connection_tags(data.get("tags"), 502) if data.get("tags") is not None else None,
        created_at=_string_or_none(data.get("created_at") or data.get("createdAt")),
    )
    if "updated_at" in data or "updatedAt" in data:
        # Emitted only when the facade sent it: a row with no stamp has no key.
        row.updated_at = _string_or_none(data.get("updated_at") or data.get("updatedAt"))
    return row


def _connection_entry_from_dict(name: str, data: Any) -> ConnectionEntry:
    if not isinstance(data, dict):
        data = {}
    connections = data.get("connections")
    return ConnectionEntry(
        name=name,
        provider=_provider_from_dict({**data, "name": data.get("name") or name}, name),
        connected=bool(data.get("connected")),
        backend_available=bool(data.get("backend_available", True)),
        connection=_connection_info_from_dict(data["connection"])
            if isinstance(data.get("connection"), dict) else None,
        connections=[_connection_info_from_dict(row) for row in connections]
            if isinstance(connections, list) else None,
        filters_applied=data.get("filters_applied") is True,
    )


def _connect_session_from_dict(data: Any) -> ConnectSession:
    if not isinstance(data, dict):
        data = {}
    return ConnectSession(
        provider=data.get("provider") or "",
        authorize_url=data.get("authorize_url") or data.get("authorizeUrl") or "",
        expires_at=_string_or_none(data.get("expires_at") or data.get("expiresAt")),
        stack=data.get("stack") or "",
    )


class IntegrationsAPI:
    def __init__(self, api_key: str, *, api_base: str | None = None,
                 agents_api_base: str | None = None, timeout: float = 90.0):
        if not api_key:
            raise ValueError("API key required for integrations")
        from .config import get_agents_api_base_url
        self._api_key = api_key
        self._api_base = (api_base or derive_integrations_api_base(
            agents_api_base or get_agents_api_base_url())).rstrip("/")
        self._timeout = timeout

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        headers = {"Authorization": f"Bearer {self._api_key}",
                   "Content-Type": "application/json"}
        return {**headers, **(extra or {})}

    def _request(self, method: str, path: str, *, json_body=None, params=None,
                 extra_headers: dict[str, str] | None = None) -> Any:
        kwargs: dict[str, Any] = {}
        if method != "GET" and json_body is not None:
            kwargs["json"] = json_body
        if params is not None:
            kwargs["params"] = params
        response = request_with_retry(
            method.lower(),
            f"{self._api_base}{path}",
            headers=self._headers(extra_headers),
            retries=3 if method == "GET" else 1,
            timeout=self._timeout,
            **kwargs,
        )
        if response.status_code >= 400:
            try:
                detail = response.json().get("detail", response.text)
            except Exception:
                detail = response.text
            raise APIError(response.status_code, detail)
        if response.status_code in (204, 205):
            return None
        text = response.text
        if not text:
            return None
        try:
            return response.json()
        except Exception:
            return text

    def list_providers(self) -> list[IntegrationProvider]:
        """GET /providers — catalog of configured integration providers."""
        data = self._request("GET", "/providers")
        providers = data.get("providers") if isinstance(data, dict) else None
        return [_provider_from_dict(row) for row in providers] if isinstance(providers, list) else []

    def list_connections(self, *, provider: str | None = None, query: str | None = None,
                         name: str | None = None, tags: dict[str, str] | None = None
                         ) -> list[ConnectionEntry]:
        """GET /connections — per-provider connection state for the caller."""
        params: dict[str, Any] = {}
        if provider is not None:
            params["provider"] = provider
        if query is not None:
            params["query"] = query
        if name is not None:
            params["name"] = name
        if tags is not None:
            normalized = _connection_tags(tags) or {}
            filters = [f"{key}={value}" for key, value in sorted(normalized.items())]
            if filters:
                params["tag"] = filters
        data = self._request("GET", "/connections", params=params or None)
        connections = data.get("connections") if isinstance(data, dict) else None
        entries = []
        if isinstance(connections, dict):
            for entry_name, entry in connections.items():
                entries.append(_connection_entry_from_dict(entry_name, entry))
        return entries

    def search_connections(self, provider: str, query: str | None = None, *,
                            tags: dict[str, str] | None = None) -> list[ConnectionInfo]:
        """Metadata-only search; re-filter defensively when an older facade ignores query parameters."""
        normalized_tags = _connection_tags(tags) or {} if tags is not None else {}
        entries = self.list_connections(provider=provider,
                                        query=query,
                                        tags=tags if tags is not None else None)
        entry = next((item for item in entries if item.provider.name == provider), None)
        if entry is None or not entry.backend_available:
            raise APIError(503, "Integration backend unavailable")
        rows = entry.connections or ([entry.connection] if entry.connection else [])
        if normalized_tags and any(row.tags is None for row in rows):
            raise APIError(503, "Connection tag metadata unavailable; upgrade the facade "
                               "for authoritative tag search")
        if entry.filters_applied:
            return rows
        rows = [row for row in rows
                if all(row.tags and row.tags.get(key) == value for key, value in normalized_tags.items())]
        if query is None or not query.strip():
            return rows
        needle = query.strip().lower()
        def matches(row: ConnectionInfo) -> bool:
            return (needle in row.id.lower()
                    or needle in (row.label or "").lower()
                    or any(needle in key.lower() or needle in value.lower()
                           for key, value in (row.tags or {}).items()))
        return [row for row in rows if matches(row)]

    def resolve_connection(self, provider: str, name: str) -> ConnectionInfo:
        """Resolve one exact label without choosing arbitrarily among duplicates."""
        entries = self.list_connections(provider=provider, name=name)
        entry = next((item for item in entries if item.provider.name == provider), None)
        if entry is None or not entry.backend_available:
            raise APIError(503, "Integration backend unavailable")
        rows = entry.connections or ([entry.connection] if entry.connection else [])
        if entry.filters_applied and len(rows) == 1:
            return rows[0]
        matches = [row for row in rows if row.label == name.strip()]
        if not matches:
            raise APIError(404, "Connection name not found")
        if len(matches) > 1:
            raise APIError(409, "Multiple connections have that name; use connection_id: "
                                + ", ".join(row.id for row in matches))
        return matches[0]

    def _encoded_ref(self, value: str) -> str:
        return quote(str(value), safe="")

    def start_connection(self, provider: str, connection_id: str | None = None,
                         new_connection: bool = False,
                         *, timeout: float | None = None) -> ConnectSession:
        """POST /connections/{provider}/start — begin an OAuth connect session."""
        params: dict[str, str] = {}
        if connection_id:
            params["connection_id"] = connection_id
        if new_connection:
            params["new_connection"] = "true"
        return _connect_session_from_dict(self._request(
            "POST", f"/connections/{self._encoded_ref(provider)}/start", params=params or None))

    def complete_connection(self, provider: str, connection_id: str | None = None,
                             *, timeout: float | None = None) -> dict[str, Any]:
        """POST /connections/{provider}/complete — verify and enable the connection.

        Raises APIError(409) while the OAuth flow is still unfinished (pollable).
        """
        data = self._request("POST", f"/connections/{self._encoded_ref(provider)}/complete",
                             params={"connection_id": connection_id} if connection_id else None)
        return {
            "provider": data.get("provider") or "" if isinstance(data, dict) else "",
            "connected": bool(data.get("connected")) if isinstance(data, dict) else False,
            "connection": _connection_info_from_dict(data["connection"])
                if isinstance(data, dict) and isinstance(data.get("connection"), dict) else None,
            "stack": data.get("stack") or "" if isinstance(data, dict) else "",
        }

    def _patch_connection(self, provider: str, body: dict[str, Any],
                          connection_id: str | None = None) -> dict[str, Any]:
        return self._request("PATCH", f"/connections/{self._encoded_ref(provider)}",
                             json_body=body,
                             params={"connection_id": connection_id} if connection_id else None)

    def set_connection_enabled(self, provider: str, enabled: bool,
                               connection_id: str | None = None) -> dict[str, Any]:
        """PATCH /connections/{provider} — enable/disable without disconnecting."""
        return self._patch_connection(provider, {"enabled": enabled}, connection_id)

    def set_connection_label(self, provider: str, label: str | None,
                             connection_id: str | None = None) -> dict[str, Any]:
        """PATCH /connections/{provider} — set the user's display name; None clears it."""
        return self._patch_connection(provider, {"label": label}, connection_id)

    def update_connection(self, provider: str, connection_id: str, *,
                          label: str | None = None, tags: dict[str, str] | None = None
                          ) -> dict[str, Any]:
        """PATCH /connections/{provider} — update supplied metadata only."""
        if label is None and tags is None:
            raise APIError(400, "Nothing to update")
        body: dict[str, Any] = {}
        if label is not None:
            body["label"] = label
        if tags is not None:
            body["tags"] = _connection_tags(tags)
        data = self._request("PATCH", f"/connections/{self._encoded_ref(provider)}",
                             json_body=body, params={"connection_id": connection_id})
        if not isinstance(data, dict):
            raise APIError(502, "Invalid connection metadata")
        result: dict[str, Any] = {"provider": data.get("provider", provider)}
        if "label" in data:
            if data["label"] is not None and not isinstance(data["label"], str):
                raise APIError(502, "Invalid connection metadata")
            result["label"] = data["label"]
        if "tags" in data:
            result["tags"] = _connection_tags(data.get("tags"), 502)
        return result

    def disconnect(self, provider: str, connection_id: str | None = None) -> dict[str, Any]:
        """DELETE /connections/{provider}."""
        return self._request("DELETE", f"/connections/{self._encoded_ref(provider)}",
                             params={"connection_id": connection_id} if connection_id else None)

    def mint_token(self, provider: str, connection_id: str | None = None) -> TokenResponse:
        """POST /token/{provider} — mint a fresh access token for the connection."""
        data = self._request("POST", f"/token/{self._encoded_ref(provider)}",
                             params={"connection_id": connection_id} if connection_id else None)
        if not isinstance(data, dict):
            raise APIError(502, "Invalid token response")
        return TokenResponse(
            provider=data.get("provider") or "",
            access_token=data.get("access_token") or data.get("accessToken") or "",
            expires_at=_string_or_none(data.get("expires_at") or data.get("expiresAt")),
            stack=data.get("stack") or "",
        )

    def credentials(self, provider: str, connection_id: str | None = None) -> CredentialsResponse:
        """Native Nango credentials; can include long-lived secrets. Requires credentials mode."""
        data = self._request("POST", f"/credentials/{self._encoded_ref(provider)}",
                             params={"connection_id": connection_id} if connection_id else None)
        return CredentialsResponse(
            provider=data.get("provider") or "",
            connection_id=data.get("connection_id") or "",
            credentials=data.get("credentials") or {},
            stack=data.get("stack") or "",
        ) if isinstance(data, dict) else CredentialsResponse("", "", {}, "")

    def import_connection(self, provider: str, credentials: dict[str, Any], *,
                          connection_id: str | None = None,
                          connection_config: dict[str, Any] | None = None,
                          label: str | None = None,
                          tags: dict[str, str] | None = None) -> ConnectionInfo:
        """Import native Nango credentials. Existing connection IDs must belong to the caller."""
        body: dict[str, Any] = {"credentials": credentials,
                                "connection_config": connection_config or {}}
        if label is not None:
            body["label"] = label
        if tags is not None:
            body["tags"] = _connection_tags(tags)
        data = self._request("POST",
                             f"/connections/{self._encoded_ref(provider)}/import",
                             json_body=body,
                             params={"connection_id": connection_id} if connection_id else None)
        return _connection_info_from_dict(data.get("connection") if isinstance(data, dict) else None)

    def proxy(self, provider: str, path: str, *, method: str = "GET", body: Any = None,
              query: dict[str, Any] | None = None, connection_id: str | None = None,
              headers: dict[str, str] | None = None) -> Any:
        """ANY /proxy/{provider}/{path} — authenticated passthrough to the provider's
        upstream API with the connection's credentials attached server-side."""
        resolved_method = method.upper()
        upstream_headers: dict[str, str] = {}
        if connection_id:
            upstream_headers["X-HyperCLI-Connection-Id"] = connection_id
        for key, value in (headers or {}).items():
            upstream_headers[f"Nango-Proxy-{key}"] = value
        pathname, _, query_string = path.partition("?")
        encoded_path = "/".join(quote(part, safe="") for part in pathname.strip("/").split("/") if part)
        from urllib.parse import parse_qsl
        merged_query: dict[str, Any] = dict(parse_qsl(query_string))
        if query:
            merged_query.update(query)
        return self._request(resolved_method,
                             f"/proxy/{self._encoded_ref(provider)}/{encoded_path}",
                             json_body=body if resolved_method != "GET" else None,
                             params=merged_query or None,
                             extra_headers=upstream_headers or None)
