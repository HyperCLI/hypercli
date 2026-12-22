"""Owner-scoped Agents runner registry. A lost mutation reply leaves the outcome unknown."""
from __future__ import annotations

import re
from datetime import datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .config import get_agents_api_base_url
from .http import APIError


def _derive_runners_base(agents_api_base: str | None = None) -> str:
    raw = (agents_api_base or get_agents_api_base_url()).strip().rstrip("/")
    parsed = urlsplit(raw if "://" in raw else f"https://{raw}")
    path = parsed.path.rstrip("/")
    if not path.endswith("/runners"):
        path += "/runners"
    return f"{parsed.scheme}://{parsed.netloc}{path}"


_UNSET = object()
_UUID = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
_Id = Annotated[str, Field(pattern=_UUID)]
_Text = Annotated[str, Field(min_length=1)]


class _Wire(BaseModel):
    model_config = ConfigDict(strict=True, hide_input_in_errors=True)

    @classmethod
    def _parse(cls, data):
        try:
            return cls.model_validate(data)
        except ValueError:
            pass
        # Raise outside the handler: ValidationError retains input even when hidden.
        raise ValueError("Invalid runner registry data")


class RunnerAvatar(_Wire):
    image: str | None = None
    icon_index: int | None = None


class RunnerUiMeta(_Wire):
    display_name: str | None = None
    description: str | None = None
    avatar: RunnerAvatar | None = None

    @classmethod
    def from_dict(cls, data: dict | None) -> RunnerUiMeta | None:
        return None if data is None else cls._parse(data)


class RunnerMeta(_Wire):
    ui: RunnerUiMeta | None = None

    @classmethod
    def from_dict(cls, data: dict | None) -> RunnerMeta | None:
        return None if data is None else cls._parse(data)


class Runner(_Wire):
    runner_id: _Id
    owner_user_id: _Id
    kind: _Text
    name: _Text
    tags: list[_Text]
    platform: dict[str, _Text]
    version: _Text
    created_at: datetime | None
    last_seen_at: datetime | None
    disconnected_at: datetime | None
    meta: RunnerMeta
    connected: bool | None = None
    ready: bool | None = None
    connection_scope: Literal["current_backend_instance"] | None = None
    private: bool | None = None
    enrolled: bool | None = None
    pairing_eligible: bool | None = None

    @field_validator("created_at", "last_seen_at", "disconnected_at", mode="before")
    @classmethod
    def _time(cls, value):
        if isinstance(value, str) and "T" in value:
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        return value

    @classmethod
    def from_dict(cls, data: dict) -> Runner:
        row = cls._parse(data)
        if not {"os", "arch"} <= row.platform.keys() or (
            "ui" in row.meta.model_fields_set and row.meta.ui is None
        ):
            raise ValueError("Invalid runner platform or metadata")
        return row


def _runner(data, runner_id=None, *, inventory=False) -> Runner:
    row = Runner.from_dict(data)
    if runner_id is not None and row.runner_id != runner_id:
        raise ValueError("Runner identity mismatch")
    presence = {"connected", "ready", "connection_scope"}
    expected = presence.copy() if inventory else set()
    if inventory and row.private is True:
        expected.update(("private", "enrolled"))
        if runner_id is not None:
            expected.add("pairing_eligible")
    projected = presence | {"private", "enrolled", "pairing_eligible"}
    if projected & row.model_fields_set != expected or any(data[k] is None for k in expected):
        raise ValueError("Invalid runner inventory projection")
    return row


class RunnerDeleteReceipt(_Wire):
    ok: bool
    runner_id: _Id
    deleted_agents: list[_Id]
    assignments_removed: int = Field(ge=0)


class RunnerRemainingAgent(_Wire):
    agent_id: _Id
    reason: str


class RunnerDeletePartial(_Wire):
    message: _Text
    deleted_agents: list[_Id]
    remaining_agents: list[RunnerRemainingAgent] = Field(min_length=1)


class RunnerDeleteIncomplete(APIError):
    """The runner was kept, but the listed agent deletions are durable."""

    def __init__(self, receipt: RunnerDeletePartial):
        super().__init__(409, "Runner deletion incomplete; the runner row was kept", method="DELETE")
        self.receipt = receipt


class RunnersAPI:
    def __init__(self, api_key: str, api_base: str | None = None, agents_api_base: str | None = None):
        if not api_key:
            raise ValueError("API key required for runners")
        self.api_key = api_key
        self.api_base = (api_base or _derive_runners_base(agents_api_base)).rstrip("/")

    def _request(self, method, runner_id=_UNSET, body=None):
        url = self.api_base
        if runner_id is not _UNSET:
            if not isinstance(runner_id, str) or not re.fullmatch(_UUID, runner_id):
                raise ValueError("Expected canonical runner UUID")
            url += f"/{runner_id}"
        with httpx.Client(timeout=30, follow_redirects=False) as client:
            response = client.request(method, url, headers={"Authorization": f"Bearer {self.api_key}"}, json=body)
        if response.status_code == 200:
            try:
                return response.json()
            except (ValueError, RecursionError):
                pass
            raise ValueError("Invalid runner registry response")
        if method == "DELETE" and response.status_code == 409:
            try:
                data = response.json()
                detail = data.get("detail") if isinstance(data, dict) else None
                if detail == "Runner has a live control socket; disconnect it first":
                    raise APIError(409, detail, method=method)
                if isinstance(detail, dict):
                    receipt = RunnerDeletePartial.model_validate(detail)
                    receipt.message = receipt.message.replace(self.api_key, "[REDACTED]")
                    for agent in receipt.remaining_agents:
                        agent.reason = agent.reason.replace(self.api_key, "[REDACTED]")
                    raise RunnerDeleteIncomplete(receipt)
            except (ValueError, RecursionError):
                pass
        raise APIError(response.status_code, "Runner registry request failed", method=method)

    def list(self) -> list[Runner]:
        data = self._request("GET")
        if not isinstance(data, list):
            raise ValueError("Runners response must be an array.")  # noqa: TRY004 - malformed wire value
        return [_runner(item, inventory=True) for item in data]

    def get(self, runner_id: str) -> Runner:
        return _runner(self._request("GET", runner_id), runner_id, inventory=True)

    def register(self, *, name: str, version: str, platform: dict, tags: list[str] | None = None,
                 runner_id: str | None = None, private: bool = False) -> Runner:
        """Allocate if runner_id is omitted. Private mode must match on re-registration."""
        body = {"name": name, "version": version, "platform": platform, "tags": [] if tags is None else tags}
        if runner_id is not None:
            body["runner_id"] = runner_id
        if private is not False:
            body["private"] = private
        return _runner(self._request("POST", body=body), runner_id)

    def update(self, runner_id: str, *, ui: RunnerUiMeta | dict | None | object = _UNSET,
               display_name: str | None | object = _UNSET, description: str | None | object = _UNSET,
               avatar: RunnerAvatar | dict | None | object = _UNSET) -> Runner:
        """Shallow UI merge. Omit to keep, pass None to clear a field. Avatar replaces the whole object."""
        fields = {"display_name": display_name, "description": description, "avatar": avatar}
        patch = {key: value for key, value in fields.items() if value is not _UNSET}
        if patch:
            if ui is not _UNSET:
                raise ValueError("Supply ui or individual fields")
            ui = patch
        body = {}
        if ui is not _UNSET:
            if isinstance(ui, dict):
                if ui.keys() - RunnerUiMeta.model_fields.keys():
                    raise ValueError("Unknown runner UI field")
                avatar = ui.get("avatar")
                if isinstance(avatar, dict) and avatar.keys() - RunnerAvatar.model_fields.keys():
                    raise ValueError("Unknown runner avatar field")
            body["ui"] = None if ui is None else RunnerUiMeta._parse(ui).model_dump(exclude_unset=True)
        return _runner(self._request("PATCH", runner_id, body), runner_id)

    def delete(self, runner_id: str) -> RunnerDeleteReceipt:
        """Delete the runner and pinned agents. RunnerDeleteIncomplete carries partial progress."""
        receipt = RunnerDeleteReceipt._parse(self._request("DELETE", runner_id))
        if not receipt.ok or receipt.runner_id != runner_id:
            raise ValueError("Invalid runner deletion receipt")
        return receipt
