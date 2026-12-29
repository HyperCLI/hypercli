"""
Deployments API — managed agent runtimes.

Client for the authenticated backend deployment endpoints that provision,
hydrate, and operate hosted agent runtimes.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
import asyncio
import copy
import inspect
import json
import mimetypes
import re
import secrets
import shlex
import socket
import time
from typing import (
    List,
    Awaitable,
    Callable,
    Literal,
    Optional,
    Sequence,
    Any,
    AsyncIterator,
    TypeVar,
    cast,
    get_args,
)
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit
from uuid import UUID, uuid4

import httpx
from pydantic import TypeAdapter
from typing_extensions import NotRequired, TypedDict
from .subagents import SubagentObserver

from .config import (
    get_agents_api_base_url,
    _normalize_agents_api_base as _normalize_config_agents_api_base,
    _default_agents_ws_url,
)
from .http import HTTPClient, APIError, _handle_response, request_with_retry
from .file_limits import (
    AGENT_FILE_MAX_BYTES, AGENT_FILE_WRITE_MAX_BYTES, RUNNER_FILE_MAX_BYTES, check_upload_size,
)
from .personas import PersonaResolution, _persona_resolution_from_data
from .room_prompt import _check_room_settings, _text as _room_text
from .room_access import RoomAccessRoster
from .room_commands import RoomCommands
from .runners import Runner
from .room_invitations import (
    RoomInvitation, RoomInvitationList, RoomInvitationSessionGrant, invitation_list, invitation_receipt, invitation_uuid,
)
from .artifacts import ArtifactResolutionRequest, ArtifactRevision, _positive, _resolution, _revision
from .sessions import (
    _room_brief_from_wire,
    RoomAttachment,
    RoomMessage,
    RoomParticipants,
    RoomReaction,
    RoomRecord,
    SessionMessagesWindow,
    SessionPage,
    SessionGoal,
    SessionRecord,
    SessionSetup,
    SessionMessagePage,
    SessionMessage,
    SessionMessageEvent,
    SessionReactionError,
    SessionReactionOperation,
    SessionTranscriptPage,
    parse_session_reaction_operation,
)


class AgentAvatarAudio(TypedDict):
    id: str
    avatar_audio_url: str | None
    s3_key: str | None


class SessionBudgets(TypedDict):
    token_limit: int | None
    agent_turn_limit: int | None
    effective_agent_turn_limit: int
    effective_token_limit: int | None


class SessionDeleted(TypedDict):
    id: str
    room_id: str | None
    status: Literal["deleted"]
    deleted_at: str


class SessionMessageResubmit(TypedDict):
    session_id: str
    seq: int
    message_id: str | None
    state: Literal["queued"]


class SessionPromptCapabilities(TypedDict):
    session_id: str
    agent_id: str
    status: Literal["unknown", "observed"]
    leg_id: str | None
    prompt_capabilities: dict[str, Any] | None


class RoomEvent(TypedDict):
    seq: int
    type: Literal["room_epoch", "room_kickoff", "room_turn_admitted", "room_turn_rejected",
                  "room_turn_completed", "room_participant_added", "room_attachment"]
    phase: Literal["admission", "publication"] | None
    attempt_id: str | None
    epoch_id: str | None
    agent_id: str | None
    trigger_message_id: str | None
    turn_ordinal: int | None
    code: str | None
    message: str | None
    usage_total: int | None
    actor_id: str | None
    user_id: str | None
    created_at: str


def _operation_id(value: str) -> str:
    if not isinstance(value, str) or not value.strip() or value in {".", ".."}:
        raise ValueError("Invalid ID")
    if re.fullmatch(r"(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})", value):
        return str(UUID(value))
    return value


class RoomParent(TypedDict):
    viewer_role: NotRequired[Literal["owner", "admin", "member"]]
    prompt: NotRequired[str]
    prompt_conflict: NotRequired[bool]
    token_limit: int | None
    agent_turn_limit: int | None
    id: str
    title: str | None
    purpose: str
    style: str
    rules: list[str]
    status: Literal["live", "archived", "deleted"]
    created_at: str


class RoomCreated(RoomParent):
    session_id: str | None


class _ChildIdentity(TypedDict):
    id: str
    room_id: str
    title: str | None


class RoomChild(_ChildIdentity):
    has_access: NotRequired[Literal[True]]
    token_limit: int | None
    agent_turn_limit: int | None


class UnjoinedChild(_ChildIdentity):
    has_access: Literal[False]


class RoomAgentReceipt(TypedDict):
    session_id: str
    agent_id: str
    member_grant_id: str
    grant_id: str


class RoomPage(TypedDict):
    items: list[RoomParent]
    next_cursor: str | None


class ChildPage(TypedDict):
    items: list[RoomChild | UnjoinedChild]
    next_cursor: str | None


class GrantPeriod(TypedDict):
    id: str
    room_id: str | None
    session_id: str | None
    subject_type: Literal["user", "agent"]
    subject_id: str
    role: Literal["owner", "admin", "member"]
    created_at: str
    created_by_type: Literal["user", "agent", "system"]
    created_by_id: str
    revoked_at: str | None
    revoked_by_type: Literal["user", "agent", "system"] | None
    revoked_by_id: str | None
    member_grant_id: str | None
    issued_under_room_grant_id: str | None
    revoked_under_room_grant_id: str | None
    removed_with_member_grant_id: str | None


AGENTS_API_PREFIX = "/deployments"
# Public production aliases for callers that explicitly choose a pin.
DEFAULT_OPENCLAW_IMAGE = "ghcr.io/hypercli/hypercli-openclaw:prod"
DEFAULT_HERMES_AGENT_IMAGE = "ghcr.io/hypercli/hypercli-hermes:prod"
DEFAULT_OPENCODE_IMAGE = "ghcr.io/hypercli/hypercli-opencode:prod"
DEFAULT_CODEX_IMAGE = "ghcr.io/hypercli/hypercli-codex:prod"
DEFAULT_CLAUDE_CODE_IMAGE = "ghcr.io/hypercli/hypercli-claude:prod"
DEFAULT_GOOSE_IMAGE = "ghcr.io/hypercli/hypercli-goose:prod"
DEFAULT_KIMI_CODE_IMAGE = "ghcr.io/hypercli/hypercli-kimi-code:prod"
DEFAULT_PI_IMAGE = "ghcr.io/hypercli/hypercli-pi:prod"
DEFAULT_BUZZ_AGENT_IMAGE = "ghcr.io/hypercli/hypercli-buzz-agent:prod"


DEFAULT_AGENT_RUNTIME_SCOPES = [
    "agents:none",
    "files:*",
    "flows:*",
    "models:*",
    "voice:*",
    "web:*",
]
OPENCLAW_MEMORY_SEARCH_ENV_DEFAULTS = {
    "OPENCLAW_MEMORY_SEARCH_ENABLED": "1",
    "OPENCLAW_MEMORY_SEARCH_SYNC_ON_SESSION_START": "0",
    "OPENCLAW_MEMORY_SEARCH_SYNC_ON_SEARCH": "0",
    "OPENCLAW_MEMORY_SEARCH_SYNC_WATCH": "0",
    "OPENCLAW_MEMORY_SEARCH_SYNC_WATCH_DEBOUNCE_MS": "30000",
    "OPENCLAW_MEMORY_SEARCH_SYNC_INTERVAL_MINUTES": "0",
}
OPENCLAW_CRON_ENV_DEFAULTS = {
    "OPENCLAW_CRON_ENABLED": "1",
}
OPENCLAW_TRUSTED_PROXIES_ENV = "OPENCLAW_TRUSTED_PROXIES"
OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN_ENV = "OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN"
HERMES_CRON_ENV_DEFAULTS = {
    "HERMES_CRON_ENABLED": "1",
}
# Model env (HYPER_MODELS / HYPER_EMBEDDING_MODELS) defaults are image-owned:
# CI (AGENT_HYPER_MODELS / AGENT_HYPER_EMBEDDING_MODELS) and
# pulumi/pulumi-docker bake them as image ENV via Dockerfile build args. The
# SDK does not inject them at create time; caller env remains the only
# per-launch override.
DEFAULT_OPENCLAW_SYNC_EXCLUDE = (
    ".openclaw/npm/**/node_modules/**",
    ".openclaw/agents/**/agent/*.sqlite.memory-reindex-*",
    ".openclaw/agents/**/agent/*.sqlite.reindex-lock.sqlite*",
    ".openclaw/browser/**/Code Cache/**",
    ".openclaw/browser/**/GPUCache/**",
    ".openclaw/browser/**/ShaderCache/**",
    ".openclaw/browser/**/GrShaderCache/**",
    ".openclaw/browser/**/optimization_guide_model_store/**",
)
DEFAULT_HERMES_AGENT_SYNC_EXCLUDE: tuple[str, ...] = ()
LAUNCH_CONFIG_KEYS = frozenset(
    {
        "image",
        "env",
        "secrets",
        "routes",
        "cors",
        "command",
        "entrypoint",
        "sync_root",
        "sync_include",
        "sync_exclude",
        "sync_uid",
        "sync_gid",
        "registry_url",
        "registry_auth",
        "restart",
        "runtime_scopes",
        "executor",
        "docker",
    }
)
DEFAULT_HERMES_AGENT_SYNC_ROOT = "/home/hermes"
DEFAULT_HERMES_AGENT_SYNC_UID = 10000
DEFAULT_HERMES_AGENT_SYNC_GID = 10000
DEFAULT_CODING_AGENT_SYNC_ROOT = "/home/node"
AGENT_FILE_TRANSFER_CHUNK_BYTES = 64 * 1024
AGENT_FILE_OPERATION_TIMEOUT_SECONDS = 300
AGENT_EXEC_OUTPUT_MAX_BYTES = 1_048_576
# Runner-docker bind-mount cap; matches the Backend wire model
# (AssignmentDockerOptions.volumes max_length).
MAX_DOCKER_VOLUMES = 64
# Every valid raw output byte can become a six-byte ``\u00xx`` JSON escape.
AGENT_EXEC_RESULT_MAX_MESSAGE_BYTES = (6 * AGENT_EXEC_OUTPUT_MAX_BYTES) + 4096
_UNSET = object()
_T = TypeVar("_T")
_SESSION_UUID = re.compile(r"(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})", re.IGNORECASE)


def _context_session_id(value: object) -> str:
    if not isinstance(value, str) or not _SESSION_UUID.fullmatch(value):
        raise ValueError("Invalid session UUID")
    return str(UUID(value))


def _room_goal(sid, data, expected=None):
    state = SessionGoal.from_dict(data)
    if (_context_session_id(state.session_id) != _context_session_id(sid) or state.private or state.stale
            or (state.goal is not None and not state.goal.strip())
            or expected is not None and (not state.can_edit or state.goal != expected["goal"]
                                         or state.goal_active is not expected["goal_active"])):
        raise ValueError("Invalid Room goal result")
    return state


def _room_parent(room_id, data, patch=None) -> RoomParent:
    from .session_subscription import _valid_timestamp

    parent = TypeAdapter(RoomParent).validate_python(_room_brief_from_wire(data), strict=True)
    if (_context_session_id(parent["id"]) != _context_session_id(room_id)
            or parent["status"] == "deleted" or not _valid_timestamp(parent["created_at"])
            or any(value is not None and value < 0 for value in (parent["token_limit"], parent["agent_turn_limit"]))
            or patch and "title" in patch and parent["title"] != ((patch["title"] or "").strip() or None)
            or patch and patch.get("status") is not None and parent["status"] != patch["status"]
            or patch and any(parent[k] != patch[k] for k in ("token_limit", "agent_turn_limit") if k in patch)):
        raise ValueError("Invalid Room parent result")
    return parent


def _valid_room_receipt(row):
    from .session_subscription import _valid_timestamp

    return (isinstance(row, dict) and row.get("role") in ("user", "assistant")
            and isinstance(row.get("message_id"), str) and bool(row["message_id"].strip())
            and (row.get("participant_id") is None or _context_session_id(row["participant_id"]))
            and _valid_timestamp(row.get("created_at"))
            and all(row.get(k) is None or _valid_timestamp(row[k]) for k in ("delivered_at", "completed_at")))


def _room_detail(sid, data, *, title=_UNSET, detail=False):
    from .session_subscription import _valid_timestamp

    if (not isinstance(data, dict) or _context_session_id(data.get("id")) != _context_session_id(sid)
            or data.get("private") is not False or not isinstance(data.get("meta"), dict)
            or not isinstance(data.get("participants"), list)
            or any(not isinstance(p, dict) or p.get("kind") not in ("agent", "user")
                   or not _context_session_id(p.get("participant_id")) for p in data["participants"])
            or not all(_valid_timestamp(data.get(k)) for k in ("created_at", "updated_at"))
            or "summary_text" not in data or not isinstance(data["summary_text"], (str, type(None)))
            or title is not _UNSET and data["summary_text"] != ((title or "").strip() or None)
            or detail and (any(type(data.get(k)) is not int or data[k] < 0 for k in ("head_seq", "message_count"))
                           or not isinstance(data.get("receipts"), list) or data.get("mode") is not None
                           or not all(_valid_room_receipt(row) for row in data["receipts"]))):
        raise ValueError("Invalid Room session result")
    return SessionRecord.from_dict(data)


def _room_grant(row, resource, resource_id, grant_id=None, issued=None) -> GrantPeriod:
    period = TypeAdapter(GrantPeriod).validate_python(row, strict=True)
    target, other = period["room_id"], period["session_id"]
    if resource == "room_sessions":
        target, other = other, target
    for field, value in period.items():
        if (field == "id" or field.endswith("_id")) and isinstance(value, str):
            _context_session_id(value)
    revoked_at = period["revoked_at"]
    revoked = revoked_at is not None
    for timestamp in (period["created_at"], revoked_at):
        if timestamp is not None and datetime.fromisoformat(timestamp.replace("Z", "+00:00")).tzinfo is None:
            raise ValueError("Invalid Room grant timestamp")
    if (other is not None or target != _context_session_id(resource_id)
            or revoked != (period["revoked_by_type"] is not None)
            or revoked != (period["revoked_by_id"] is not None)
            or grant_id is not None and (period["id"] != _context_session_id(grant_id)
                                         or issued is None and not revoked)
            or issued is not None and (
                period["subject_type"] != issued["subject_type"]
                or period["subject_id"] != _context_session_id(issued["subject_id"])
                or period["role"] != issued.get("role", "member")
                or issued["subject_type"] == "user" and period["member_grant_id"] is None
                or issued["subject_type"] == "agent" and period["member_grant_id"] != issued["member_grant_id"])):
        raise ValueError("Invalid Room grant result")
    return period


def _room_settings(*, patch: bool = False, **fields: Any) -> dict[str, Any]:
    body = {key: value for key, value in fields.items() if value is not _UNSET}
    _check_room_settings(body, patch=patch)
    if body.get("rules") is not None:
        body["rules"] = list(body["rules"])
    return body


# Public lifecycle values remain strings so newer server states continue to
# round-trip through older clients. These collections only classify the
# canonical states the SDK understands today; they are not a client-side FSM.
CANONICAL_AGENT_STATES: tuple[str, ...] = (
    "CREATING",
    "STARTING",
    "RESTORING",
    "RUNNING",
    "STOPPING",
    "STOPPED",
    "ARCHIVING",
    "ARCHIVED",
    "FAILED",
    "NO_NAMESPACE",
    "DELETED",
)
AGENT_TRANSITIONAL_STATES = frozenset(
    {
        "CREATING",
        "STARTING",
        "RESTORING",
        "STOPPING",
        "ARCHIVING",
    }
)
AGENT_RUNTIME_INACTIVE_STATES = frozenset(
    {"STOPPED", "ARCHIVING", "ARCHIVED", "FAILED", "NO_NAMESPACE", "DELETED"}
)
AGENT_WAIT_RUNNING_FAILURE_STATES = frozenset(
    {"STOPPED", "ARCHIVED", "DELETED", "FAILED", "NO_NAMESPACE"}
)


def is_agent_transitional_state(state: str) -> bool:
    """Return whether a known public state represents work in progress."""

    return str(state or "").upper() in AGENT_TRANSITIONAL_STATES


def is_agent_runtime_inactive_state(state: str) -> bool:
    """Return whether a known public state has no live runtime slot."""

    return str(state or "").upper() in AGENT_RUNTIME_INACTIVE_STATES


def _run_sync(
    operation: Callable[[], Awaitable[_T]],
    *,
    running_loop_error: str,
) -> _T:
    """Run an async operation from sync code without leaking loop probes."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        pass
    else:
        raise RuntimeError(running_loop_error)

    return asyncio.run(operation())


SessionImportPolicy = Literal["all", "none", "hypercli"]


def _session_import_policy(value: object) -> SessionImportPolicy:
    if value not in ("all", "none", "hypercli"):
        raise ValueError("Invalid session_import policy")
    return cast(SessionImportPolicy, value)


def _confirm_session_import(data: dict, requested: object) -> None:
    if requested is not _UNSET and data.get("session_import") != requested:
        raise ValueError("Deployment did not confirm the requested session_import policy")


# Canonical runtime labels only: the legacy wire spellings (``openclaw``,
# ``hermes-agent``) are folded to their *_acp successors by the Backend at
# create/patch (launch_contract.py LEGACY_RUNTIME_MIGRATIONS) and are
# deliberately not in this union (mirrors ts-sdk).
ManagedAgentRuntime = Literal[
    "generic",
    "openclaw_acp",
    "hermes_acp",
    "buzz-agent",
    "opencode",
    "codex",
    "claude-code",
    "goose",
    "kimi-code",
    "pi",
]
AgentSize = Literal["small", "medium", "large"]
DeploymentSize = AgentSize | Literal["atlas"]
_AGENT_SIZES = frozenset({"small", "medium", "large"})


def _parse_agent_size(value: object, *, field_name: str) -> AgentSize:
    if not isinstance(value, str) or value not in _AGENT_SIZES:
        raise ValueError(f"{field_name} must be one of: small, medium, large")
    return cast(AgentSize, value)


def _parse_deployment_size(value: object) -> DeploymentSize | None:
    if value is None:
        return None
    if value == "atlas":
        return "atlas"
    if not isinstance(value, str) or value not in _AGENT_SIZES:
        raise ValueError("Agent requested_size must be one of: small, medium, large, atlas")
    return cast(AgentSize, value)


def _reject_reserved_size(size: str | None, config: dict | None) -> None:
    config_size = config.get("size") if isinstance(config, dict) else None
    if any(isinstance(value, str) and value.strip().lower() == "atlas" for value in (size, config_size)):
        raise ValueError("The 'atlas' size is reserved")


CodingAgentRuntime = Literal["buzz-agent", "opencode", "codex", "claude-code", "goose", "kimi-code", "pi"]

DEFAULT_CODING_AGENT_IMAGES: dict[CodingAgentRuntime, str] = {
    "buzz-agent": DEFAULT_BUZZ_AGENT_IMAGE,
    "opencode": DEFAULT_OPENCODE_IMAGE,
    "codex": DEFAULT_CODEX_IMAGE,
    "claude-code": DEFAULT_CLAUDE_CODE_IMAGE,
    "goose": DEFAULT_GOOSE_IMAGE,
    "kimi-code": DEFAULT_KIMI_CODE_IMAGE,
    "pi": DEFAULT_PI_IMAGE,
}
DEFAULT_CODING_AGENT_SYNC_INCLUDES: dict[CodingAgentRuntime, tuple[str, ...] | None] = {
    "buzz-agent": None,
    "opencode": (
        ".config/opencode",
        ".local/share/opencode",
        ".local/state/opencode",
        ".cache/opencode",
    ),
    "codex": (".codex",),
    "claude-code": (".claude", ".claude.json"),
    "goose": (".goose",),
    "kimi-code": (".kimi-code",),
    "pi": (".pi",),
}

# Public file access uses backend discovery for Reef or native runner transport. S3 is reserved
# for archive/restore internals.
def resolve_sync_root_file_path(path: str) -> str:
    """Normalize one path relative to the Agent's configured Reef sync root."""
    normalized = path.replace("\\", "/")
    if normalized.startswith("/") or re.match(r"^[a-zA-Z]:", normalized) or "\0" in normalized:
        raise ValueError("agent file paths must be relative to the sync root")
    parts = normalized.split("/")
    if ".." in parts:
        raise ValueError("agent file paths must stay within the sync root")
    return "/".join(part for part in parts if part not in {"", "."})


def normalize_writable_backend_file_path(path: str) -> str:
    """Return a safe sync-root-relative path accepted by the public files API."""
    return resolve_sync_root_file_path(path)


def _native_file_path(path: str) -> str:
    if (not path or len(path.encode("utf-8")) > 4096
            or any(c in path for c in ("\\", ":", "\0"))
            or any(part in {"", ".", ".."} or part.endswith((" ", "."))
                   for part in path.split("/"))):
        raise ValueError("Runner file paths must be portable paths relative to the assignment root")
    return path


class AgentFiles:
    """Backend-discovered file access scoped to an agent's retained storage root."""

    def __init__(
        self,
        agent: "Agent",
        deployments: "Deployments",
    ):
        self._agent = agent
        self._deployments = deployments

    def list(self, path: str = "") -> list[dict]:
        return self._deployments.files_list(self._agent, path)

    def read_bytes(self, path: str) -> bytes:
        return self._deployments.file_read_bytes(self._agent, path)

    def read_bytes_with_metadata(self, path: str) -> dict[str, Any]:
        return self._deployments.file_read_bytes_with_metadata(self._agent, path)

    def read(self, path: str) -> str:
        return self._deployments.file_read(self._agent, path)

    def write_bytes(self, path: str, content: bytes) -> dict:
        return self._deployments.file_write_bytes(self._agent, path, content)

    def write(self, path: str, content: str) -> dict:
        return self._deployments.file_write(self._agent, path, content)

    def delete(self, path: str, recursive: bool = False) -> dict:
        return self._deployments.file_delete(self._agent, path, recursive=recursive)


def _is_directory_listing_payload(value: object) -> bool:
    return (
        isinstance(value, dict)
        and value.get("type") == "directory"
        and isinstance(value.get("directories"), list)
        and isinstance(value.get("files"), list)
    )


def build_openclaw_desktop_route(
    *,
    desktop_port: int = 3000,
    desktop_auth: bool = True,
    desktop_prefix: str = "desktop",
) -> dict[str, dict]:
    """Desktop leg route for OpenClaw.

    There is no public gateway route anymore: the OpenClaw gateway binds
    loopback in-pod with auth mode ``none`` as an ACP hop only.
    """
    return {
        "desktop": {
            "port": int(desktop_port),
            "auth": bool(desktop_auth),
            "prefix": str(desktop_prefix),
        }
    }


def build_openclaw_trusted_proxies_env(trusted_proxies: list[str] | tuple[str, ...] | None) -> dict[str, str]:
    """Build the OpenClaw env that replaces ``gateway.trustedProxies``.

    Values are comma-separated and replace the configured list in OpenClaw;
    pass ``None`` or an empty iterable to leave the launch env unset.
    """
    proxies = [str(proxy).strip() for proxy in (trusted_proxies or ()) if str(proxy).strip()]
    if not proxies:
        return {}
    return {OPENCLAW_TRUSTED_PROXIES_ENV: ",".join(proxies)}


def _route_config_body(route: dict) -> dict:
    body = dict(route)
    if not body.get("remove_headers"):
        body.pop("remove_headers", None)
    return body


def _build_runner_target(runner: dict) -> dict:
    """Normalize self-hosted runner placement for POST /deployments.

    Shape: ``{"tags": [...], "runner_id": "..."}`` — tags match runner tags
    for the same owner; ``runner_id`` pins one runner (monorepo acp/hyper-runner/RUNNER.md).
    """

    if not isinstance(runner, dict):
        raise TypeError("runner must be a dict like {'tags': [...], 'runner_id': '...'}")
    unknown = sorted(set(runner) - {"tags", "runner_id"})
    if unknown:
        raise ValueError("runner supports only tags and runner_id: " + ", ".join(unknown))
    tags = runner.get("tags")
    runner_id = runner.get("runner_id")
    body: dict[str, Any] = {}
    if tags is not None:
        body["tags"] = [str(tag) for tag in tags]
    if runner_id is not None:
        body["runner_id"] = str(runner_id)
    return body


def _routes_config_body(routes: dict | None) -> dict:
    return {str(name): _route_config_body(dict(route)) for name, route in (routes or {}).items()}


def _env_bool(value: object) -> str:
    return "1" if bool(value) else "0"


def _env_non_negative_int(name: str, value: object) -> str:
    integer = int(value)
    if integer < 0:
        raise ValueError(f"{name} must be non-negative")
    return str(integer)


def build_openclaw_memory_index_env(memory_index: dict | None = None) -> dict[str, str]:
    """Build OpenClaw memory-search indexing environment variables.

    No env vars are emitted unless memory_index is provided; the image config
    carries the no-auto-indexing defaults. Passing an empty dict explicitly
    emits the default env block.
    """
    if memory_index is None:
        return {}
    env = dict(OPENCLAW_MEMORY_SEARCH_ENV_DEFAULTS)
    if memory_index.get("enabled") is not None:
        env["OPENCLAW_MEMORY_SEARCH_ENABLED"] = _env_bool(memory_index["enabled"])
    if memory_index.get("on_session_start") is not None:
        env["OPENCLAW_MEMORY_SEARCH_SYNC_ON_SESSION_START"] = _env_bool(
            memory_index["on_session_start"]
        )
    if memory_index.get("on_search") is not None:
        env["OPENCLAW_MEMORY_SEARCH_SYNC_ON_SEARCH"] = _env_bool(memory_index["on_search"])
    if memory_index.get("watch") is not None:
        env["OPENCLAW_MEMORY_SEARCH_SYNC_WATCH"] = _env_bool(memory_index["watch"])
    if memory_index.get("watch_debounce_ms") is not None:
        env["OPENCLAW_MEMORY_SEARCH_SYNC_WATCH_DEBOUNCE_MS"] = _env_non_negative_int(
            "watch_debounce_ms",
            memory_index["watch_debounce_ms"],
        )
    if memory_index.get("interval_minutes") is not None:
        env["OPENCLAW_MEMORY_SEARCH_SYNC_INTERVAL_MINUTES"] = _env_non_negative_int(
            "interval_minutes",
            memory_index["interval_minutes"],
        )
    return env


def parse_control_ui_allowed_origins(value) -> list[str]:
    """Parse every stored shape of the OpenClaw control-UI allow-list.

    Stored values predate a single canonical writer, so values exist
    space-separated, comma-separated, as JSON arrays, and as raw string
    arrays; an embedded JSON array string decodes as well. Entries pass
    through as-is; only empties drop. ``'*'`` anywhere collapses the list
    to ``['*']`` (ts openclaw-control-ui-origin.ts:23).
    """
    if isinstance(value, list):
        values: list = list(value)
    elif isinstance(value, str):
        candidate = value.strip()
        if not candidate:
            return []
        if candidate.startswith("["):
            try:
                parsed = json.loads(candidate)
            except (ValueError, TypeError):
                return []
            return parse_control_ui_allowed_origins(parsed) if isinstance(parsed, list) else []
        values = re.split(r"[,\s]+", candidate)
    else:
        return []
    origins = [entry.strip() for entry in values
               if isinstance(entry, str) and entry.strip()]
    if "*" in origins:
        return ["*"]
    seen: list[str] = []
    for origin in origins:
        if origin not in seen:
            seen.append(origin)
    return seen


def build_openclaw_control_ui_allowed_origins_env(
    origins: Sequence[str] | tuple[str, ...] | list[str] | None,
) -> dict[str, str]:
    """Build the env that replaces OpenClaw ``gateway.controlUi.allowedOrigins``.

    With current OpenClaw the value is parsed comma-separated, and ``'*'``
    is a wildcard covering every origin. An empty input produces no env so
    the image owns its own default (rs openclaw.rs:36-58).
    """
    cleaned = [origin.strip() for origin in (origins or []) if str(origin).strip()]
    if not cleaned:
        return {}
    return {OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN_ENV: ",".join(cleaned)}


def build_openclaw_cron_env(enabled: bool | None = None) -> dict[str, str]:
    """Build OpenClaw cron environment variables.

    Hosted OpenClaw launch helpers default cron on. Pass False to disable it for
    the next boot, or override ``OPENCLAW_CRON_ENABLED`` directly in env.
    """
    env = dict(OPENCLAW_CRON_ENV_DEFAULTS)
    if enabled is not None:
        env["OPENCLAW_CRON_ENABLED"] = _env_bool(enabled)
    return env


def build_hermes_cron_env(enabled: bool | None = None) -> dict[str, str]:
    """Build Hermes cron environment variables.

    Hosted Hermes launch helpers default cron on. Pass False to disable it for
    the next boot, or override ``HERMES_CRON_ENABLED`` directly in env.
    """
    env = dict(HERMES_CRON_ENV_DEFAULTS)
    if enabled is not None:
        env["HERMES_CRON_ENABLED"] = _env_bool(enabled)
    return env


def _normalize_slack_relay_base_url(url: str) -> str:
    raw = (url or "").strip()
    if not raw:
        raise ValueError("relay_base_url is required")
    parsed = urlsplit(raw if "://" in raw else f"https://{raw}")
    if parsed.scheme not in {"http", "https"}:
        raise ValueError("relay_base_url must use http or https")
    host = parsed.netloc.lower()
    netloc = parsed.netloc
    if host == "api.agents.hypercli.com":
        netloc = "api.hypercli.com"
    elif host == "api.agents.dev.hypercli.com":
        netloc = "api.dev.hypercli.com"
    return urlunsplit((parsed.scheme or "https", netloc, "", "", "")).rstrip("/")


def _normalize_agents_api_base(url: str) -> str:
    return _normalize_config_agents_api_base(url, preserve_origin=True)


def agents_acp_proxy_ws_url(agents_ws_url: str) -> str:
    """Client-facing ACP session proxy (sessions/README §14) next to the
    agent-keyed ``/ws`` tunnel — the same host, with the path suffixed to
    ``/ws/acp``. Mirrors ts-sdk agent-urls.ts."""
    base = (agents_ws_url or "").strip()
    suffix = "/ws"
    if not base.endswith(suffix):
        raise ValueError(f"agents ws url must end with /ws: {agents_ws_url!r}")
    return f"{base[: -len(suffix)]}/ws/acp"


MAX_SYNC_OWNER_ID = 4_294_967_294
REQUIRED_START_LAUNCH_CONFIG_KEYS = frozenset(
    {
        "image",
        "env",
        "secrets",
        "routes",
        "command",
        "entrypoint",
        "restart",
        "sync_root",
        "sync_uid",
        "sync_gid",
        "registry_url",
        "registry_auth",
        "runtime_scopes",
    }
)


def _normalize_sync_owner(value: int | None, field: str) -> int | None:
    if value is None:
        return None
    if type(value) is not int or not 0 <= value <= MAX_SYNC_OWNER_ID:
        raise ValueError(f"{field} must be an integer between 0 and {MAX_SYNC_OWNER_ID}")
    return value


def _normalize_docker_launch(docker: dict | None) -> dict | None:
    """Validate optional runner-docker options (Compose-shape bind volumes)."""
    if docker is None:
        return None
    if not isinstance(docker, dict) or not set(docker) <= {"volumes"}:
        raise ValueError("docker accepts only a volumes list")
    volumes = docker.get("volumes") or []
    if not isinstance(volumes, list) or not all(isinstance(volume, str) for volume in volumes):
        raise ValueError("docker volumes must be a list of strings")
    if len(volumes) > MAX_DOCKER_VOLUMES:
        raise ValueError(f"docker volumes accept at most {MAX_DOCKER_VOLUMES} entries")
    for volume in volumes:
        segments = volume.split(":")
        if len(segments) not in (2, 3):
            raise ValueError(f"docker volume must be source:target[:ro]: {volume!r}")
        source, target = segments[0], segments[1]
        if not source or not target or "\0" in volume:
            raise ValueError(f"docker volume paths must be non-empty and NUL-free: {volume!r}")
        if not source.startswith("/") or not target.startswith("/"):
            raise ValueError(f"docker volume source and target must be absolute: {volume!r}")
        if len(segments) == 3 and segments[2] != "ro":
            raise ValueError(f"docker volume mode must be ro or omitted: {volume!r}")
    # An empty volumes list declares no extra mounts: normalization to None
    # clears stored options in a replacement contract (_build_agent_launch).
    if not volumes:
        return None
    return {"volumes": list(volumes)}


def _apply_process_defaults(launch: dict, agent_command: tuple[str, ...]) -> None:
    if launch["executor"] != "process":
        return
    if launch["image"] is not None:
        raise ValueError("image requires the docker executor")
    # Runner executes the stored argv directly, without the image's agent defaults.
    if launch["command"] is None:
        command = ["hyper-acp", "--agent-command", agent_command[0]]
        for arg in agent_command[1:]:
            command.extend(["--agent-arg", arg])
        launch["command"] = command


def _normalize_executor(executor: str | None) -> str | None:
    """Validate the optional runner executor; absent stays absent (the Backend
    treats pre-existing runner rows without one as docker)."""
    if executor is None:
        return None
    if executor not in ("process", "docker"):
        raise ValueError("executor must be 'process' or 'docker'")
    return executor


def _resolve_coding_agent_sync_policy(
    runtime: CodingAgentRuntime,
    *,
    sync_include: list[str] | None | object,
    sync_exclude: list[str] | None | object,
) -> tuple[list[str] | None | object, list[str] | None | object]:
    """Mirror TS createAgent: an explicit include wins, an explicit
    nullable policy opts out of the helper default into whole-root
    persistence, and an omitted policy selects the runtime's preset include
    (``[]`` exclude — exclude nothing — when the runtime retains the root)."""
    if sync_include is not _UNSET and sync_include is not None:
        return list(sync_include), _UNSET
    if sync_exclude is not _UNSET:
        if sync_exclude is None:
            return _UNSET, _UNSET
        return _UNSET, list(sync_exclude)
    if sync_include is None:
        return _UNSET, _UNSET
    default_include = DEFAULT_CODING_AGENT_SYNC_INCLUDES[runtime]
    if default_include:
        return list(default_include), _UNSET
    return _UNSET, []


def _build_agent_launch(
    config: dict | None = None,
    *,
    env: dict | None = None,
    secrets: dict | None = None,
    routes: dict | None = None,
    cors: AgentCorsConfig | dict | None | object = _UNSET,
    command: list[str] | None = None,
    entrypoint: list[str] | None = None,
    image: str | None = None,
    sync_root: str | None = None,
    sync_include: list[str] | None | object = _UNSET,
    sync_exclude: list[str] | None | object = _UNSET,
    sync_uid: int | None = None,
    sync_gid: int | None = None,
    registry_url: str | None = None,
    registry_auth: dict | None = None,
    restart: bool = False,
    runtime_scopes: list[str] | None = None,
    docker: dict | None | object = _UNSET,
    executor: str | None = None,
    _complete: bool = False,
) -> dict:
    prepared_config = copy.deepcopy(config or {})
    nested_launch_keys = sorted(LAUNCH_CONFIG_KEYS.intersection(prepared_config.keys()))
    if nested_launch_keys:
        raise ValueError(
            "Launch settings must be top-level fields, not nested under config: "
            + ", ".join(nested_launch_keys)
        )
    env_map = dict(env or {})
    secret_map = dict(secrets) if secrets is not None else None

    collisions = sorted(set(env_map).intersection(secret_map or {}))
    if collisions:
        raise ValueError(
            "Launch keys cannot appear in both env and secrets: " + ", ".join(collisions)
        )

    complete_launch: dict[str, Any] = {
        "image": image,
        "env": env_map,
        "secrets": secret_map or {},
        "routes": _routes_config_body(routes),
        "command": list(command or []),
        "entrypoint": list(entrypoint or []),
        "restart": restart,
        "sync_root": sync_root,
        "sync_uid": _normalize_sync_owner(sync_uid, "sync_uid"),
        "sync_gid": _normalize_sync_owner(sync_gid, "sync_gid"),
        "registry_url": registry_url,
        "registry_auth": copy.deepcopy(registry_auth or {}),
        "runtime_scopes": list(
            DEFAULT_AGENT_RUNTIME_SCOPES if runtime_scopes is None else runtime_scopes
        ),
    }
    if sync_include is not _UNSET:
        if sync_include == []:
            raise ValueError("sync_include must contain at least one path; omit it to sync all")
        complete_launch["sync_include"] = None if sync_include is None else list(sync_include)
    if sync_include is _UNSET and sync_exclude is not _UNSET:
        if sync_exclude is not None and {"*", "**"} & set(sync_exclude):
            raise ValueError("sync_exclude cannot exclude the entire sync root; omit it to sync all")
        complete_launch["sync_exclude"] = None if sync_exclude is None else list(sync_exclude)
    if cors is not _UNSET:
        complete_launch["cors"] = None if cors is None else copy.deepcopy(dict(cors))
    normalized_docker = None if docker is _UNSET else _normalize_docker_launch(docker)
    normalized_executor = _normalize_executor(executor)
    if normalized_executor == "process" and normalized_docker is not None:
        raise ValueError("docker launch options require the docker executor")
    if normalized_docker is not None:
        complete_launch["docker"] = copy.deepcopy(normalized_docker)
    elif docker is not _UNSET:
        # Explicit None (or an empty volumes list) clears stored runner docker
        # options in a replacement contract: the Backend treats provided-but-
        # empty docker as absent.
        complete_launch["docker"] = None
    if normalized_executor is not None:
        complete_launch["executor"] = normalized_executor
    if _complete:
        return complete_launch

    launch: dict[str, Any] = {}
    if prepared_config:
        launch["config"] = prepared_config
    if env_map:
        launch["env"] = env_map
    if secret_map:
        launch["secrets"] = secret_map
    if cors is not _UNSET and cors is not None:
        launch["cors"] = copy.deepcopy(dict(cors))
    for key, value, provided in (
        ("routes", complete_launch["routes"], routes is not None),
        ("command", command, command is not None),
        ("entrypoint", entrypoint, entrypoint is not None),
        ("image", image, image is not None),
        ("sync_root", sync_root, sync_root is not None),
        ("sync_uid", complete_launch["sync_uid"], sync_uid is not None),
        ("sync_gid", complete_launch["sync_gid"], sync_gid is not None),
        ("registry_url", registry_url, registry_url is not None),
        ("registry_auth", registry_auth, registry_auth is not None),
        ("restart", restart, restart is not None),
        ("runtime_scopes", complete_launch["runtime_scopes"], runtime_scopes is not None),
    ):
        if provided:
            launch[key] = copy.deepcopy(value)
    if "sync_include" in complete_launch:
        launch["sync_include"] = complete_launch["sync_include"]
    elif "sync_exclude" in complete_launch:
        launch["sync_exclude"] = complete_launch["sync_exclude"]
    if normalized_docker is not None:
        launch["docker"] = copy.deepcopy(normalized_docker)
    if normalized_executor is not None:
        launch["executor"] = normalized_executor
    return launch


def build_agent_config(
    config: dict | None = None,
    *,
    env: dict | None = None,
    secrets: dict | None = None,
    routes: dict | None = None,
    command: list[str] | None = None,
    entrypoint: list[str] | None = None,
    image: str | None = None,
    sync_root: str | None = None,
    sync_include: list[str] | None | object = _UNSET,
    sync_exclude: list[str] | None | object = _UNSET,
    sync_uid: int | None = None,
    sync_gid: int | None = None,
    registry_url: str | None = None,
    registry_auth: dict | None = None,
    restart: bool = False,
    runtime_scopes: list[str] | None = None,
    docker: dict | None | object = _UNSET,
    executor: str | None = None,
) -> dict:
    """Build an agent launch config payload (mirrors ts-sdk buildAgentConfig).

    A nonblank ``sync_root`` enables retained storage. In a create payload,
    leaving both policy arguments unset (or explicitly clearing one with
    ``None``) selects the whole root; ``sync_exclude=[]`` also excludes
    nothing, while ``sync_include=[]`` is invalid.
    Includes win when both modes are supplied. Paths are relative to
    ``sync_root``. START callers must send the resulting complete object;
    omitted fields are never inherited from the prior Agent snapshot.

    Reef steadily uploads allowed PVC changes without propagating ordinary
    filesystem deletions. Remote data is copied back only by explicit cold
    restore; public file operations mint a short-lived credential and call the
    retained Reef server directly.
    """
    return _build_agent_launch(
        config,
        env=env,
        secrets=secrets,
        routes=routes,
        command=command,
        entrypoint=entrypoint,
        image=image,
        sync_root=sync_root,
        sync_include=sync_include,
        sync_exclude=sync_exclude,
        sync_uid=sync_uid,
        sync_gid=sync_gid,
        registry_url=registry_url,
        registry_auth=registry_auth,
        restart=restart,
        runtime_scopes=runtime_scopes,
        docker=docker,
        executor=executor,
        _complete=True,
    )


def _truthy_env(value: object) -> bool:
    return str(value or "").strip().lower() in {"1", "true", "yes", "on", "enabled"}


def _falsey_env(value: object) -> bool:
    return str(value or "").strip().lower() in {"0", "false", "no", "off", "disabled"}


def _path_parts(path: str | list[str | int] | tuple[str | int, ...]) -> list[str | int]:
    if isinstance(path, (list, tuple)):
        return list(path)
    normalized = re.sub(r"\[(\d+)\]", r".\1", path)
    parts: list[str | int] = []
    for part in normalized.split("."):
        if not part:
            continue
        parts.append(int(part) if part.isdigit() else part)
    return parts


def get_launch_config_value(
    launch_config: object, path: str | list[str | int] | tuple[str | int, ...]
) -> Any:
    current: Any = launch_config
    for part in _path_parts(path):
        if isinstance(part, int):
            if not isinstance(current, list) or part >= len(current):
                return None
            current = current[part]
            continue
        if not isinstance(current, dict):
            return None
        current = current.get(part)
    return current


def routes_have_desktop(routes: object) -> bool:
    if not isinstance(routes, dict):
        return False
    if isinstance(routes.get("desktop"), dict):
        return True
    return any(
        isinstance(route, dict) and route.get("prefix") == "desktop" for route in routes.values()
    )


def launch_config_has_desktop(launch_config: object) -> bool:
    if not isinstance(launch_config, dict):
        return False
    desktop_enabled = get_launch_config_value(launch_config, "env.HYPER_DESKTOP_ENABLED")
    if _falsey_env(desktop_enabled):
        return False
    if _truthy_env(desktop_enabled):
        return True
    return routes_have_desktop(get_launch_config_value(launch_config, "routes"))


def agent_config_has_desktop(source: object) -> bool:
    if not isinstance(source, dict):
        return False
    return launch_config_has_desktop(
        source.get("launch_config") or source.get("launchConfig")
    ) or routes_have_desktop(source.get("routes"))


def _browser_desktop_redirect_path(
    redirect: str | None = None,
    *,
    resize: str | None = "scale",
) -> str:
    target = (redirect or "vnc.html").strip() or "vnc.html"
    if "\\" in target:
        raise ValueError("Desktop redirect must be a relative path")

    parsed = urlsplit(target)
    if parsed.scheme or parsed.netloc:
        raise ValueError("Desktop redirect must be a relative path")

    path = (parsed.path or "vnc.html").lstrip("/") or "vnc.html"
    query_items = [
        (key, value)
        for key, value in parse_qsl(parsed.query, keep_blank_values=True)
        if key != "resize"
    ]
    if resize is not None and resize.strip():
        query_items.append(("resize", resize))
    query = urlencode(query_items)
    return urlunsplit(("", "", path, query, parsed.fragment))


def build_browser_desktop_url(
    desktop_base_url: str,
    token: str,
    *,
    redirect: str | None = None,
    resize: str | None = "scale",
) -> str:
    jwt = token.strip()
    if not jwt:
        raise ValueError("Desktop token is required")

    query = urlencode(
        {
            "jwt": jwt,
            "redirect": _browser_desktop_redirect_path(redirect, resize=resize),
        }
    )
    return f"{desktop_base_url.rstrip('/')}/_jwt_auth?{query}"


def _parse_dt(val):
    if isinstance(val, str) and val:
        return datetime.fromisoformat(val.replace("Z", "+00:00"))
    return None


def _deep_merge_config(base: dict[str, Any], patch: dict[str, Any]) -> dict[str, Any]:
    merged = copy.deepcopy(base)
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _deep_merge_config(merged[key], value)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


def _placement_kind(kind, private: bool) -> str:
    if type(private) is not bool or kind not in ("host", "agent") or (kind == "agent" and not private):
        raise ValueError("Invalid deployment privacy or placement kind")
    return kind


def _agent_kwargs_from_dict(data: dict) -> dict[str, Any]:
    meta = data.get("meta") if isinstance(data.get("meta"), dict) else {}
    launch_config = (
        copy.deepcopy(data["launch_config"])
        if isinstance(data.get("launch_config"), dict)
        else None
    )
    if launch_config is not None:
        launch_config.pop("secrets", None)
    runner = data.get("runner")
    executor = (launch_config or {}).get("executor")
    if data.get("private") and (runner is not None or executor is not None):
        rid = runner.get("runner_id") if isinstance(runner, dict) else None
        # Only legacy rows predating placement kind may lack a Runner executor.
        valid_executor = (executor == "process" or (executor == "docker" and data.get("kind") == "agent")
                          or (executor is None and "kind" not in data))
        if not isinstance(rid, str) or str(UUID(rid)) != rid or not valid_executor:
            raise ValueError("Invalid private Runner placement")
    is_launchable = data.get("is_launchable")
    if is_launchable is None:
        is_launchable = data.get("managed", True) is not False
    return {
        "id": data.get("id", ""),
        "private": data.get("private", False),
        "session_import": _session_import_policy(data.get("session_import", "all")),
        "kind": _placement_kind(data.get("kind", "host"), data.get("private", False)),
        "user_id": data.get("user_id", ""),
        "state": data.get("state", "unknown"),
        "name": data.get("name"),
        "handle": data.get("handle"),
        "display_name": data.get("display_name") or data.get("name"),
        "avatar_url": data.get("avatar_url"),
        "avatar_audio_url": data.get("avatar_audio_url"),
        "display_identity": copy.deepcopy(data.get("display_identity"))
        if isinstance(data.get("display_identity"), dict)
        else None,
        "runtime": data.get("runtime"),
        "hyper_acp_version": data.get("hyper_acp_version"),
        "managed": data.get("managed"),
        "is_launchable": bool(is_launchable),
        "gateway_id": data.get("gateway_id"),
        "relay_key": data.get("relay_key") if isinstance(data.get("relay_key"), dict) else None,
        "cpu": data.get("cpu", 0),
        "memory": data.get("memory", 0),
        "requested_size": _parse_deployment_size(data.get("requested_size")),
        "slot_type": "atlas" if data.get("slot_type") == "atlas" else None,
        "hostname": data.get("hostname"),
        "tags": list(data.get("tags") or []),
        "jwt_token": data.get("jwt_token"),
        "jwt_expires_at": _parse_dt(data.get("jwt_expires_at")),
        "started_at": _parse_dt(data.get("started_at")),
        "stopped_at": _parse_dt(data.get("stopped_at")),
        "archived_at": _parse_dt(data.get("archived_at")),
        # Independently nullable from archived_at: SPEC has a new Agent with
        # neither, an ARCHIVED Agent with both, and a restored Agent with a
        # prefix but no archived_at. Dropping it made that tri-state unreadable.
        "archive_prefix": data.get("archive_prefix"),
        "deleted_at": _parse_dt(data.get("deleted_at")),
        "disconnected_at": _parse_dt(data.get("disconnected_at")),
        "agent_slot_id": data.get("agent_slot_id"),
        "cluster_id": data.get("cluster_id"),
        "runner": copy.deepcopy(data.get("runner"))
        if isinstance(data.get("runner"), dict)
        else None,
        "launch_epoch": int(data.get("launch_epoch", 0) or 0),
        "since_seconds": data.get("since_seconds")
        if isinstance(data.get("since_seconds"), int)
        else None,
        "created_at": _parse_dt(data.get("created_at")),
        "updated_at": _parse_dt(data.get("updated_at")),
        "launch_config": launch_config,
        "meta": copy.deepcopy(meta) if meta else None,
        "meta_ui": copy.deepcopy(meta.get("ui")) if isinstance(meta.get("ui"), dict) else None,
        "routes": data.get("routes") or (launch_config or {}).get("routes") or {},
        "command": data.get("command") or (launch_config or {}).get("command") or [],
        "entrypoint": data.get("entrypoint") or (launch_config or {}).get("entrypoint") or [],
        "dry_run": bool(data.get("dry_run")),
    }


def _is_direct_agent_id_ref(value: str) -> bool:
    raw = str(value or "").strip()
    if not raw:
        return False
    try:
        UUID(raw)
        return True
    except ValueError:
        pass
    return bool(
        re.fullmatch(r"[0-9a-fA-F]{6,}", raw) or re.match(r"^(agent|external)[-_:]", raw, re.I)
    )


def _is_self_agent_ref(value: str) -> bool:
    """Return whether *value* is the reserved authenticated-agent selector."""
    return str(value or "").strip().lower() == "self"


_ANSI_ESCAPE_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))")
_AUTH_URL_RE = re.compile(r"https?://[^\s<>\"']+(?=[\s<>\"'])")
_AUTH_CODE_RE = re.compile(
    r"(?i)\b(?:user|device|verification|one[- ]time)\s+code\b"
    r"\s*(?:is|:)?\s*(?:\([^\r\n)]*\)\s*)*"
    r"((?!authorization\b)[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?)"
    r"(?=[\s.,;:)\]])"
)


def _clean_terminal_output(value: str) -> str:
    return _ANSI_ESCAPE_RE.sub("", str(value or "")).replace("\r", "")


@dataclass(frozen=True)
class RuntimeAuthMethod:
    """Authentication method advertised by a hosted coding runtime."""

    id: str
    name: str
    description: str = ""
    kind: str = "native"
    command: tuple[str, ...] = ()
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class RuntimeAuthStatus:
    """Normalized authentication status for a hosted coding runtime."""

    authenticated: bool
    provider: str | None = None
    account: str | None = None
    method: str | None = None
    detail: dict[str, Any] = field(default_factory=dict)


class RuntimeLoginSession:
    """Live, token-authenticated PTY session for browser/device login."""

    def __init__(
        self,
        auth: "RuntimeAuthClient",
        websocket: Any,
        command: tuple[str, ...],
        *,
        requires_device_challenge: bool = False,
    ):
        self._auth = auth
        self._websocket = websocket
        self._requires_device_challenge = requires_device_challenge
        self.command = command
        self.verification_url: str | None = None
        self.user_code: str | None = None
        self.instructions: str = ""
        self.interactive_required = False
        self._raw_output = ""
        self.output = ""
        self.exit_code: int | None = None
        self._ready = asyncio.Event()
        self._completed = asyncio.Event()
        self._marker = f"__HYPERCLI_AUTH_EXIT_{secrets.token_hex(8)}__"
        self._reader_task: asyncio.Task | None = None

    @classmethod
    async def start(
        cls,
        auth: "RuntimeAuthClient",
        command: tuple[str, ...],
        *,
        challenge_timeout: float = 45.0,
        requires_device_challenge: bool = False,
    ) -> "RuntimeLoginSession":
        websocket = await auth.agent.shell_connect()
        session = cls(
            auth,
            websocket,
            command,
            requires_device_challenge=requires_device_challenge,
        )
        session._reader_task = asyncio.create_task(session._read_loop())
        shell_command = shlex.join(command)
        wrapped = (
            f"{shell_command}; _hypercli_auth_rc=$?; "
            f"printf '\\n{session._marker}=%s\\n' \"$_hypercli_auth_rc\"\n"
        )
        await websocket.send(wrapped)
        try:
            await asyncio.wait_for(session._ready.wait(), timeout=challenge_timeout)
        except asyncio.TimeoutError:
            await session.cancel()
            raise TimeoutError(f"Timed out waiting for {auth.runtime} login instructions") from None
        return session

    def _consume(self, value: str) -> None:
        self._raw_output += str(value)
        self.output = _clean_terminal_output(self._raw_output)
        marker_match = re.search(re.escape(self._marker) + r"=(\d+)", self.output)
        if marker_match:
            self.exit_code = int(marker_match.group(1))
            self._completed.set()
            self._ready.set()
        if self.verification_url is None:
            urls = _AUTH_URL_RE.findall(self.output)
            if urls:
                self.verification_url = urls[0].rstrip(".,);]")
        if self.user_code is None:
            code_match = _AUTH_CODE_RE.search(self.output)
            if code_match:
                self.user_code = code_match.group(1)
        lowered = self.output.lower()
        if any(token in lowered for token in ("select", "choose", "provider", "login method")):
            self.interactive_required = True
        challenge_ready = bool(self.verification_url and self.user_code)
        if not self._requires_device_challenge:
            challenge_ready = bool(self.verification_url or self.user_code)
        if challenge_ready or self.interactive_required:
            self.instructions = self.output.replace(self._marker, "").strip()
            self._ready.set()

    async def _read_loop(self) -> None:
        try:
            async for message in self._websocket:
                self._consume(str(message))
                if self._completed.is_set():
                    break
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.output += f"\n[login stream closed: {exc}]"
        finally:
            self._completed.set()
            self._ready.set()

    async def send(self, text: str) -> None:
        await self._websocket.send(text if text.endswith("\n") else f"{text}\n")

    async def wait(self, timeout: float = 600.0) -> RuntimeAuthStatus:
        try:
            await asyncio.wait_for(self._completed.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            await self.cancel()
            raise TimeoutError(f"Timed out waiting for {self._auth.runtime} login") from None
        if self.exit_code not in {None, 0}:
            raise RuntimeError(f"{self._auth.runtime} login exited with status {self.exit_code}")
        return await asyncio.to_thread(self._auth.status)

    async def cancel(self) -> None:
        try:
            await self._websocket.send("\x03")
        except Exception:
            pass
        if self._reader_task and not self._reader_task.done():
            self._reader_task.cancel()
        try:
            await self._websocket.close()
        except Exception:
            pass
        self._completed.set()
        self._ready.set()

    async def __aenter__(self) -> "RuntimeLoginSession":
        return self

    async def __aexit__(self, _exc_type, _exc, _tb) -> None:
        await self.cancel()


class RuntimeAuthClient:
    """Runtime-specific authentication over the existing protected exec/shell API.

    OpenClaw/hermes pods have no in-pod login flow and carry no ``_COMMANDS``
    entry; constructing one for an unlisted runtime raises ``ValueError`` —
    the gate mirrors ts-sdk ``RUNTIME_AUTH_CONFIG``.
    """

    _COMMANDS: dict[str, dict[str, Any]] = {
        "buzz-agent": {
            "agent": ("buzz-agent",),
            "status": None,
            "logout": None,
        },
        "opencode": {
            "agent": ("opencode", "acp"),
            "status": ("opencode", "auth", "list"),
            "logout": ("opencode", "auth", "logout"),
        },
        "codex": {
            "agent": ("codex",),
            "status": ("codex", "login", "status"),
            "logout": ("codex", "logout"),
            "native_methods": (
                RuntimeAuthMethod(
                    id="device",
                    name="ChatGPT device login",
                    description="Open a verification URL and enter the displayed device code.",
                    kind="native",
                    command=("codex", "login", "--device-auth"),
                ),
            ),
        },
        "claude-code": {
            "agent": ("claude",),
            "status": ("claude", "auth", "status", "--json"),
            "logout": ("claude", "auth", "logout"),
            "native_methods": (
                RuntimeAuthMethod(
                    id="claude-ai",
                    name="Claude subscription",
                    kind="native",
                    command=("claude", "auth", "login", "--claudeai"),
                ),
                RuntimeAuthMethod(
                    id="console",
                    name="Anthropic Console",
                    kind="native",
                    command=("claude", "auth", "login", "--console"),
                ),
                RuntimeAuthMethod(
                    id="sso",
                    name="Claude SSO",
                    kind="native",
                    command=("claude", "auth", "login", "--sso"),
                ),
            ),
        },
        "goose": {
            "agent": ("goose", "acp"),
            "status": None,
            "logout": None,
        },
        "kimi-code": {
            "agent": ("kimi", "acp"),
            "status": None,
            "logout": None,
        },
        "pi": {
            "agent": ("pi-acp",),
            "status": None,
            "logout": None,
        },
    }

    def __init__(self, agent: "Agent"):
        self.agent = agent
        self.runtime = str(agent.runtime or "")
        if self.runtime not in self._COMMANDS:
            raise ValueError(
                "Runtime authentication is not available for runtime "
                f"'{self.runtime or 'generic'}'"
            )

    @property
    def _config(self) -> dict[str, Any]:
        return self._COMMANDS[self.runtime]

    def _exec(self, command: tuple[str, ...], *, timeout: int = 30) -> "ExecResult":
        return self.agent.exec(list(command), timeout=timeout)

    def methods(self) -> list[RuntimeAuthMethod]:
        by_id: dict[str, RuntimeAuthMethod] = {}
        for method in self._config.get("native_methods", ()):
            by_id.setdefault(method.id, method)
        if self.runtime == "opencode":
            by_id.setdefault(
                "provider",
                RuntimeAuthMethod(
                    id="provider",
                    name="Provider login",
                    description="Choose an OpenCode provider and login method interactively.",
                    kind="interactive",
                    command=("opencode", "auth", "login"),
                ),
            )
        return list(by_id.values())

    def status(self) -> RuntimeAuthStatus:
        if self._config["status"] is None:
            raise ValueError(
                f"Runtime authentication status is unsupported for '{self.runtime}'; "
                "use the runtime's native authentication interface"
            )
        result = self._exec(tuple(self._config["status"]))
        raw = _clean_terminal_output((result.stdout or "") + (result.stderr or "")).strip()
        detail: dict[str, Any] = {"exit_code": result.exit_code, "output": raw}
        if self.runtime == "claude-code":
            try:
                parsed = json.loads(result.stdout or "{}")
            except json.JSONDecodeError:
                parsed = {}
            if isinstance(parsed, dict):
                detail.update(parsed)
                auth_method = parsed.get("loginMethod") or parsed.get("authMethod")
                authenticated = bool(
                    parsed.get("loggedIn")
                    or parsed.get("authenticated")
                    or (auth_method and str(auth_method).lower() != "none")
                )
                return RuntimeAuthStatus(
                    authenticated=authenticated,
                    provider=(
                        parsed.get("subscriptionType")
                        or parsed.get("provider")
                        or parsed.get("apiProvider")
                    ),
                    account=parsed.get("email"),
                    method=auth_method,
                    detail=detail,
                )
        lowered = raw.lower()
        authenticated = result.exit_code == 0 and not any(
            token in lowered
            for token in (
                "not logged",
                "not authenticated",
                "unauthenticated",
                "no credentials",
                "0 credentials",
            )
        )
        return RuntimeAuthStatus(authenticated=authenticated, detail=detail)

    async def login(
        self,
        method: str | None = None,
        *,
        provider: str | None = None,
        provider_method: str | None = None,
        email: str | None = None,
        challenge_timeout: float = 45.0,
    ) -> RuntimeLoginSession:
        methods = self.methods()
        selected = next((candidate for candidate in methods if candidate.id == method), None)
        if selected is None:
            if method is not None:
                raise ValueError(f"Unsupported {self.runtime} auth method: {method}")
            selected = next((candidate for candidate in methods if candidate.command), None)
            if selected is None:
                selected = next(iter(methods), None)
        if selected is None:
            raise ValueError(f"{self.runtime} did not advertise a runnable login method")
        if selected.command:
            command = list(selected.command)
        else:
            raise ValueError(f"Authentication method '{selected.id}' has no native login command")
        if self.runtime == "opencode":
            if provider:
                command.extend(["--provider", provider])
            if provider_method:
                command.extend(["--method", provider_method])
        elif self.runtime == "claude-code" and email:
            command.extend(["--email", email])
        return await RuntimeLoginSession.start(
            self,
            tuple(command),
            challenge_timeout=challenge_timeout,
            requires_device_challenge=(
                selected.kind == "device"
                or selected.id == "device"
                or any("device-auth" in part.lower() for part in command)
            ),
        )

    def logout(self, provider: str | None = None) -> RuntimeAuthStatus:
        logout_command = self._config["logout"]
        if logout_command is None:
            if self.runtime == "goose":
                reason = "uses its injected deployment credential"
            else:
                reason = "does not expose a noninteractive logout command"
            raise RuntimeError(f"{self.runtime} {reason} and cannot log out")
        command = list(logout_command)
        if self.runtime == "opencode" and provider:
            command.append(provider)
        result = self._exec(tuple(command))
        if result.exit_code != 0:
            raise RuntimeError(
                f"{self.runtime} logout failed: "
                f"{_clean_terminal_output(result.stderr or result.stdout).strip()}"
            )
        return self.status()


class AgentRouteConfig(TypedDict):
    """Reusable desired configuration for one HTTPS route."""

    port: int
    auth: NotRequired[bool]
    prefix: NotRequired[str]
    remove_headers: NotRequired[list[str]]


class AgentCorsConfig(TypedDict):
    """Product-level browser CORS policy for runtime routes."""

    allowed_origins: list[str]
    allow_credentials: NotRequired[bool]
    allowed_headers: NotRequired[list[str]]
    allowed_methods: NotRequired[list[str]]
    max_age: NotRequired[int]


class AgentMeta(TypedDict, total=False):
    soul: str | None
    persona: str | None
    role: str | None
    ui: dict | None
    status: dict | None
    integrations: dict[str, dict] | None


@dataclass(frozen=True)
class AgentRoutes:
    """Declarative routes and their live status for one agent."""

    agent_id: str
    routes: dict[str, AgentRouteConfig] = field(default_factory=dict)
    cors: AgentCorsConfig | None = None
    route_statuses: dict[str, dict] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: dict) -> "AgentRoutes":
        raw_cors = data.get("cors")
        return cls(
            agent_id=str(data.get("agent_id") or ""),
            routes={str(name): dict(config) for name, config in (data.get("routes") or {}).items()},
            cors=dict(raw_cors) if isinstance(raw_cors, dict) else None,
            route_statuses={
                str(name): dict(status)
                for name, status in (data.get("route_statuses") or {}).items()
            },
        )


@dataclass(frozen=True)
class AgentAccessIdentity:
    """What the presented credential is, as the Backend resolves it.

    ``agent_id`` is set only for an Agent runtime key, which speaks for exactly
    one Agent; it is ``None`` for an owner user credential or any other key.
    """

    user_id: str
    auth_type: str
    agent_id: str | None = None
    tags: list[str] = field(default_factory=list)
    capabilities: list[str] = field(default_factory=list)
    key_id: str | None = None
    key_name: str | None = None
    team_id: str | None = None
    plan_id: str | None = None

    @property
    def is_agent_runtime_key(self) -> bool:
        """True when this credential is one Agent's own runtime key."""
        return bool(self.agent_id)

    @classmethod
    def from_dict(cls, data: dict) -> "AgentAccessIdentity":
        payload = data or {}
        return cls(
            user_id=str(payload.get("user_id") or ""),
            auth_type=str(payload.get("auth_type") or ""),
            agent_id=str(payload["agent_id"]) if payload.get("agent_id") else None,
            tags=[str(tag) for tag in (payload.get("tags") or [])],
            capabilities=[str(item) for item in (payload.get("capabilities") or [])],
            key_id=str(payload["key_id"]) if payload.get("key_id") else None,
            key_name=str(payload["key_name"]) if payload.get("key_name") else None,
            team_id=str(payload["team_id"]) if payload.get("team_id") else None,
            plan_id=str(payload["plan_id"]) if payload.get("plan_id") else None,
        )


@dataclass(frozen=True)
class AgentSlotInventory:
    """Aggregate capacity for one agent size."""

    granted: int = 0
    used: int = 0
    available: int = 0

    @classmethod
    def from_dict(cls, data: dict | None) -> "AgentSlotInventory":
        payload = data or {}
        return cls(
            granted=int(payload.get("granted", 0) or 0),
            used=int(payload.get("used", payload.get("occupied", 0)) or 0),
            available=int(payload.get("available", 0) or 0),
        )


@dataclass(frozen=True)
class AgentSlot:
    """One concrete launch slot granted by a main plan entitlement."""

    id: str
    entitlement_id: str | None
    plan_id: str
    size: AgentSize
    agent_id: str | None
    occupied: bool
    expires_at: datetime | None = None

    @classmethod
    def from_dict(cls, data: dict) -> "AgentSlot":
        agent_id = data.get("agent_id")
        return cls(
            id=str(data.get("id") or ""),
            entitlement_id=str(data["entitlement_id"]) if data.get("entitlement_id") else None,
            plan_id=str(data.get("plan_id") or ""),
            size=_parse_agent_size(data.get("size"), field_name="Agent slot size"),
            agent_id=str(agent_id) if agent_id else None,
            occupied=bool(data.get("occupied", agent_id is not None)),
            expires_at=_parse_dt(data.get("expires_at")),
        )


@dataclass(frozen=True)
class RunnerPresenceEvent:
    """Runner presence edge on the deployment event stream (product frame)."""

    type: str
    runner_id: str
    presence: Any
    at: Any = None

    @property
    def agent_id(self) -> None:
        return None


@dataclass(frozen=True)
class RoomCreatedEvent:
    """Room creation fanout on the deployment event stream (product frame)."""

    type: str
    room_id: str
    session_id: str | None = None
    title: str | None = None

    @property
    def agent_id(self) -> None:
        # Room fanout is addressed by room identity, not the deployment.
        return None


@dataclass(frozen=True)
class RoomInvitationsChangedEvent:
    """Payload-free hint to refresh Room invitations."""

    type: Literal["roomInvitationsChanged"] = "roomInvitationsChanged"

    @property
    def agent_id(self) -> None:
        return None


@dataclass(frozen=True)
class RoomAccessChangedEvent:
    """Payload-free hint to refresh Room access."""

    type: Literal["roomAccessChanged"] = "roomAccessChanged"

    @property
    def agent_id(self) -> None:
        return None


@dataclass(frozen=True)
class RoomCatalogChangedEvent:
    """Refresh the visible catalog without inferring which Room changed."""

    type: Literal["roomCatalogChanged"] = "roomCatalogChanged"

    @property
    def agent_id(self) -> None:
        return None


@dataclass(frozen=True)
class RoomMessageCommittedEvent:
    room_id: str
    session_id: str
    message_id: str
    seq: int
    type: Literal["roomMessageCommitted"] = "roomMessageCommitted"

    @property
    def agent_id(self) -> None:
        return None


@dataclass(frozen=True)
class RoomTitleChangedEvent:
    room_id: str
    type: Literal["roomTitleChanged"] = "roomTitleChanged"

    @property
    def agent_id(self) -> None:
        return None


@dataclass(frozen=True)
class RoomSnapshot:
    """Ordered durable rows for one child. Treat the contained DTOs as read-only.

    ``incomplete`` marks bounded history or unresolved visible links.
    """

    session_id: str
    messages: tuple[SessionMessage, ...]
    events: tuple[RoomEvent, ...]
    detail: SessionRecord | None
    participants: RoomParticipants | None
    incomplete: bool = False
    room: RoomRecord | None = None
    change: Literal["title", "meta", "settings", "permission", "roster", "access", "created"] | None = None


@dataclass(frozen=True)
class RoomSessionTitleChangedEvent:
    """Committed child-title fill; refresh the exact child catalog."""

    type: Literal["roomSessionTitleChanged"] = "roomSessionTitleChanged"
    room_id: str = ""
    session_id: str = ""

    @property
    def agent_id(self) -> None:
        return None


class DeploymentEventStreamError(ValueError):
    """A known product frame failed validation on the deployment event stream."""


class AgentCapturedLogsError(APIError):
    """A runner captured-logs read where every capture came back unavailable.

    Retains the backend's snapshot (captures with their unavailable reasons)
    so callers can render it instead of a bare status.
    """

    def __init__(self, status_code, detail, *, snapshot=None, method=None, url=None,
                 response_text=None):
        super().__init__(status_code, detail, method=method, url=url, response_text=response_text)
        self.snapshot = snapshot


@dataclass(frozen=True)
class DeploymentEvent:
    """One user-facing deployment event received from Backend."""

    type: str
    agent_id: str
    state: str | None = None
    status: str | None = None
    namespace: str | None = None
    observed_state: str | None = None
    reason: str | None = None
    error: str | None = None
    message: str | None = None
    observed_at: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "DeploymentEvent":
        return cls(
            type=str(data.get("type") or ""),
            agent_id=str(data.get("agent_id") or ""),
            state=str(data["state"]) if data.get("state") else None,
            status=str(data["status"]) if data.get("status") else None,
            namespace=str(data["namespace"]) if data.get("namespace") else None,
            observed_state=(
                str(data["observed_state"]) if data.get("observed_state") else None
            ),
            reason=str(data["reason"]) if data.get("reason") else None,
            error=str(data["error"]) if data.get("error") else None,
            message=str(data["message"]) if data.get("message") else None,
            observed_at=str(data["observed_at"]) if data.get("observed_at") else None,
        )


@dataclass(frozen=True)
class AgentLaunchValueMutation:
    """Result of setting or deleting one persisted launch environment value."""

    agent_id: str
    key: str
    present: bool
    launch_epoch: int

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "AgentLaunchValueMutation":
        return cls(
            agent_id=str(data.get("agent_id") or ""),
            key=str(data.get("key") or ""),
            present=bool(data.get("present", False)),
            launch_epoch=int(data.get("launch_epoch") or 0),
        )


@dataclass(frozen=True)
class AgentInferenceTarget:
    """One per-agent inference target: a loopback lane retarget whose key
    material stays in launch secrets and is never returned."""

    name: str
    base_url: str
    model: str | None = None
    has_key: bool = False

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "AgentInferenceTarget":
        model = data.get("model")
        return cls(
            name=str(data.get("name") or ""),
            base_url=str(data.get("base_url") or ""),
            model=str(model) if model else None,
            has_key=bool(data.get("has_key", False)),
        )


@dataclass(frozen=True)
class AgentInferenceTargetList:
    """Listing response for a deployment's inference targets."""

    agent_id: str
    targets: list[AgentInferenceTarget]
    launch_epoch: int

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "AgentInferenceTargetList":
        return cls(
            agent_id=str(data.get("agent_id") or ""),
            targets=[
                AgentInferenceTarget.from_dict(target)
                for target in data.get("targets") or []
                if isinstance(target, dict)
            ],
            launch_epoch=int(data.get("launch_epoch") or 0),
        )


@dataclass(frozen=True)
class AgentInferenceTargetMutation:
    """Receipt of setting or removing one per-agent inference target."""

    agent_id: str
    name: str
    present: bool
    key_present: bool
    launch_epoch: int

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "AgentInferenceTargetMutation":
        return cls(
            agent_id=str(data.get("agent_id") or ""),
            name=str(data.get("name") or ""),
            present=bool(data.get("present", False)),
            key_present=bool(data.get("key_present", False)),
            launch_epoch=int(data.get("launch_epoch") or 0),
        )


@dataclass
class AgentCapacity:
    """Typed deployment-list envelope including stored and running capacity."""

    items: list["Agent"]
    total_agents: int
    max_agents_per_account: int
    running_agents: int
    slots: dict[str, AgentSlotInventory] = field(default_factory=dict)
    agent_slots: list[AgentSlot] = field(default_factory=list)
    pooled_tpd: int = 0


@dataclass
class Agent:
    """Generic agent returned by the HyperClaw backend."""

    id: str  # Agent UUID from backend
    user_id: str
    state: str
    name: Optional[str] = None
    handle: Optional[str] = None
    display_name: Optional[str] = None
    avatar_url: Optional[str] = None
    avatar_audio_url: Optional[str] = None
    display_identity: Optional[dict] = None
    runtime: Optional[str] = None
    # Observed product hello version, independent of the package release version.
    hyper_acp_version: int | None = None
    managed: Optional[bool] = None
    is_launchable: bool = True
    gateway_id: Optional[str] = None
    relay_key: Optional[dict] = None
    cpu: int = 0  # cores
    memory: int = 0  # GB
    requested_size: DeploymentSize | None = None
    slot_type: Literal["atlas"] | None = field(default=None, kw_only=True)
    hostname: Optional[str] = None
    tags: list[str] = field(default_factory=list)
    jwt_token: Optional[str] = None
    jwt_expires_at: Optional[datetime] = None
    started_at: Optional[datetime] = None
    stopped_at: Optional[datetime] = None
    archived_at: Optional[datetime] = None
    archive_prefix: Optional[str] = None
    deleted_at: Optional[datetime] = None
    disconnected_at: Optional[datetime] = None
    agent_slot_id: Optional[str] = None
    cluster_id: Optional[str] = None
    runner: Optional[dict] = None
    private: bool = False
    kind: str = "host"
    launch_epoch: int = 0
    # Whole seconds since the Backend last accepted a write of this row. Not
    # a state-entry age: an ordinary edit moves it too, and a re-projected
    # state does not. The Backend computed it when it serialized the response.
    since_seconds: Optional[int] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    launch_config: Optional[dict] = None
    meta: Optional[AgentMeta] = None
    meta_ui: Optional[dict] = None
    routes: dict[str, dict] = field(default_factory=dict)
    command: list[str] = field(default_factory=list)
    entrypoint: list[str] = field(default_factory=list)
    dry_run: bool = False
    _deployments: Any = field(default=None, repr=False, compare=False)
    session_import: SessionImportPolicy = "all"

    @classmethod
    def from_dict(cls, data: dict) -> "Agent":
        return cls(**_agent_kwargs_from_dict(data))

    @property
    def public_url(self) -> Optional[str]:
        if self.hostname:
            return f"https://{self.hostname}"
        return None

    def _route_prefix(self, route_name: str, default_prefix: str | None = None) -> str | None:
        route = self.routes.get(route_name) or {}
        prefix = route.get("prefix")
        if prefix is None:
            return default_prefix
        return str(prefix)

    def route_url(self, route_name: str, default_prefix: str | None = None) -> Optional[str]:
        if not self.hostname:
            return None
        prefix = self._route_prefix(route_name, default_prefix)
        if prefix is None:
            return None
        if prefix == "":
            return f"https://{self.hostname}"
        return f"https://{prefix}-{self.hostname}"

    @property
    def desktop_url(self) -> Optional[str]:
        return self.route_url("desktop", default_prefix="desktop")

    @property
    def vnc_url(self) -> Optional[str]:
        return self.desktop_url

    def browser_desktop_url(
        self,
        token: str,
        *,
        redirect: str | None = None,
        resize: str | None = "scale",
    ) -> Optional[str]:
        if not self.desktop_url:
            return None
        return build_browser_desktop_url(self.desktop_url, token, redirect=redirect, resize=resize)

    @property
    def shell_url(self) -> Optional[str]:
        return self.route_url("shell")

    @property
    def is_running(self) -> bool:
        return str(self.state or "").lower() == "running"

    @property
    def is_transitioning(self) -> bool:
        return is_agent_transitional_state(self.state)

    @property
    def is_archived(self) -> bool:
        """Whether this agent is cold-restorable from its verified archive."""

        return str(self.state or "").upper() == "ARCHIVED"

    @property
    def is_deleted(self) -> bool:
        """Whether an explicitly included tombstone reports deletion."""

        return str(self.state or "").upper() == "DELETED"

    @property
    def has_desktop(self) -> bool:
        return agent_config_has_desktop(
            {
                "launch_config": self.launch_config,
                "routes": self.routes,
            }
        )

    def _require_deployments(self) -> "Deployments":
        if self._deployments is None:
            raise ValueError("Agent is not bound to a Deployments client")
        return self._deployments

    @property
    def auth(self) -> RuntimeAuthClient:
        """Runtime auth flows for this agent's pod (coding runtimes only).

        Raises ``ValueError`` when the runtime carries no auth config entry,
        mirroring the ts-sdk ``RuntimeAuthClient`` construction gate.
        """
        return RuntimeAuthClient(self)

    def route_requires_auth(self, route_name: str, default: bool = True) -> bool:
        route = self.routes.get(route_name) or {}
        if "auth" not in route:
            return default
        return bool(route.get("auth", default))

    def refresh_token(self) -> dict:
        data = self._require_deployments().refresh_token(self.id)
        self.jwt_token = data.get("token")
        self.jwt_expires_at = _parse_dt(data.get("expires_at"))
        return data

    def env(self) -> dict[str, str]:
        """Return the deployment's persisted non-secret environment."""
        data = self._require_deployments().env(self.id)
        if int(data.get("launch_epoch") or 0) < self.launch_epoch:
            raise RuntimeError("agent env belongs to an older launch epoch")
        return dict(data.get("env") or {})

    def set_env(self, key: str, value: str) -> AgentLaunchValueMutation:
        """Set one persisted non-secret launch environment value while stopped."""
        return self._require_deployments().set_env(self.id, key, value)

    def delete_env(self, key: str) -> AgentLaunchValueMutation:
        """Delete one persisted non-secret launch environment value while stopped."""
        return self._require_deployments().delete_env(self.id, key)

    def secret_names(self) -> list[str]:
        """Return names of deployment secrets without revealing their values."""
        data = self._require_deployments().secret_names(self.id)
        if int(data.get("launch_epoch") or 0) < self.launch_epoch:
            raise RuntimeError("agent secret names belong to an older launch epoch")
        return [str(name) for name in data.get("names") or []]

    def secret(self, key: str) -> str:
        """Reveal one deployment secret by exact key."""
        data = self._require_deployments().secret(self.id, key)
        if int(data.get("launch_epoch") or 0) < self.launch_epoch:
            raise RuntimeError("agent secret belongs to an older launch epoch")
        return str(data.get("value") or "")

    def set_secret(self, key: str, value: str) -> AgentLaunchValueMutation:
        """Set one persisted launch secret while stopped without echoing its value."""
        return self._require_deployments().set_secret(self.id, key, value)

    def delete_secret(self, key: str) -> AgentLaunchValueMutation:
        """Delete one persisted launch secret while stopped."""
        return self._require_deployments().delete_secret(self.id, key)

    def inference_targets(self) -> AgentInferenceTargetList:
        """List the deployment's per-agent inference targets (metadata only)."""
        data = self._require_deployments().inference_targets(self.id)
        if int(data.launch_epoch or 0) < self.launch_epoch:
            raise RuntimeError("agent inference targets belong to an older launch epoch")
        return data

    def set_inference_target(
        self,
        slot: str,
        base_url: str,
        model: str | None = None,
        key: str | None = None,
    ) -> AgentInferenceTargetMutation:
        """Set one per-agent inference target while stopped.

        Key material goes to launch secrets and is never returned.
        """
        return self._require_deployments().set_inference_target(
            self.id, slot, base_url, model=model, key=key
        )

    def remove_inference_target(self, slot: str) -> AgentInferenceTargetMutation:
        """Remove one per-agent inference target while the agent is stopped."""
        return self._require_deployments().remove_inference_target(self.id, slot)

    def wait_running(self, timeout: float = 300.0, poll_interval: float = 5.0) -> "Agent":
        wait_kwargs: dict[str, int] = {}
        if self.launch_epoch > 0:
            wait_kwargs["minimum_launch_epoch"] = self.launch_epoch
        agent = self._require_deployments().wait_running(
            self.id,
            timeout=timeout,
            poll_interval=poll_interval,
            **wait_kwargs,
        )
        self.__dict__.update(agent.__dict__)
        self._deployments = agent._deployments
        return self

    def update(
        self,
        *,
        name: str | None = None,
        size: str | None = None,
        launch_config: dict | None = None,
        handle: str | None = None,
        runtime: ManagedAgentRuntime | None = None,
        reset_image: bool | None = None,
        soul: str | None | object = _UNSET,
        persona: str | None | object = _UNSET,
        role: str | None | object = _UNSET,
        ui: dict | None = None,
        session_import: SessionImportPolicy = cast(SessionImportPolicy, _UNSET),
    ) -> "Agent":
        agent = self._require_deployments().update(
            self.id,
            session_import=session_import,
            name=name,
            size=size,
            launch_config=launch_config,
            handle=handle,
            runtime=runtime,
            reset_image=reset_image,
            soul=soul,
            persona=persona,
            role=role,
            ui=ui,
        )
        self.__dict__.update(agent.__dict__)
        self._deployments = agent._deployments
        return self

    def resize(self, *, size: str | None = None) -> "Agent":
        return self.update(size=size)

    def is_delete_offerable(self, *, observed_runner: Runner | None = None) -> bool:
        """Check the delete offer using an optional current Runner inventory row."""
        return is_agent_delete_offerable(self, observed_runner=observed_runner)

    def reset_runtime_defaults(self, *, reset_env: bool = False) -> "Agent":
        """Reset this runtime, optionally clearing saved environment and secrets."""
        runtime = self.runtime
        if not runtime:
            raise ValueError("Agent does not identify a managed runtime")
        agent = self._require_deployments().reset_runtime_defaults(
            self.id, runtime, reset_env=reset_env,
        )["agent"]
        self.__dict__.update(agent.__dict__)
        self._deployments = agent._deployments
        return self

    def archive(self) -> "Agent":
        """Accept background archival and return its transitional snapshot."""
        agent = self._require_deployments().archive(self.id)
        self.__dict__.update(agent.__dict__)
        self._deployments = agent._deployments
        return self

    def exec(
        self, command: list[str], timeout: int = 30, dry_run: bool = False
    ) -> "ExecResult":
        return self._require_deployments().exec(self, command, timeout=timeout, dry_run=dry_run)

    @property
    def files(self) -> AgentFiles:
        """Reef-backed files scoped to this agent's configured sync root."""
        return AgentFiles(self, self._require_deployments())

    async def acp_connect(self, **options):
        """Connect to the product ACP proxy with runtime-owned path discovery."""
        return await self._require_deployments().acp_connect(self.id, **options)

    def files_list(self, path: str = "") -> list[dict]:
        return self.files.list(path)

    def file_read_bytes(self, path: str) -> bytes:
        return self.files.read_bytes(path)

    def file_read_bytes_with_metadata(self, path: str) -> dict[str, Any]:
        return self.files.read_bytes_with_metadata(path)

    def file_read(self, path: str) -> str:
        return self.files.read(path)

    def file_write_bytes(self, path: str, content: bytes) -> dict:
        return self.files.write_bytes(path, content)

    def file_write(self, path: str, content: str) -> dict:
        return self.files.write(path, content)

    def file_delete(self, path: str, recursive: bool = False) -> dict:
        return self.files.delete(path, recursive)

    def cp_to(self, local_path: str | Path, remote_path: str) -> dict:
        return self._require_deployments().cp_to(self, local_path, remote_path)

    def cp_from(self, remote_path: str, local_path: str | Path) -> Path:
        return self._require_deployments().cp_from(self, remote_path, local_path)

    async def logs_stream_ws(
        self,
        tail_lines: int = 100,
        container: str = "reef",
        follow: bool = True,
    ) -> AsyncIterator[str]:
        async for line in self._require_deployments().logs_stream_ws(
            self.id,
            tail_lines=tail_lines,
            container=container,
            follow=follow,
        ):
            yield line

    async def shell_connect(self, shell: str | None = None):
        return await self._require_deployments().shell_connect(self.id, shell=shell)


def _deployment_event_frame(frame: Any, *, room_changes: bool = False):
    """Match, validate and project one deployment event-stream frame.

    Follows the product event wire: ``deployment.transition``/``import_status``
    and the product frames (``roomCreated``, ``roomSessionTitleChanged``,
    ``roomInvitationsChanged``, ``roomAccessChanged``, ``roomReaction``,
    ``addReaction``, ``removeReaction``, ``runner.presence``) validate and
    deliver; anything unknown is ignored without teardown. A matched reaction
    frame must carry a fully valid current metadata snapshot, so a malformed
    known product frame fails the stream instead of the handler.
    """
    if not isinstance(frame, dict):
        return None
    frame_type = frame.get("type")
    if frame_type in ("deployment.transition", "deployment.import_status"):
        event = DeploymentEvent.from_dict(frame)
        return event if event.agent_id else None
    if frame_type == "runner.presence":
        runner_id = frame.get("runner_id")
        if not isinstance(runner_id, str) or not runner_id:
            return None
        # ts dispatches the raw record; never fabricate a value for a
        # degenerate presence or timestamp (ts agents.ts inside the register
        # gate, no coercion either).
        presence = frame.get("presence")
        at = frame.get("at")
        return RunnerPresenceEvent(
            type="runner.presence",
            runner_id=runner_id,
            presence=presence,
            at=at,
        )
    if frame_type == "roomInvitationsChanged":
        return RoomInvitationsChangedEvent() if len(frame) == 1 else None
    if frame_type == "roomAccessChanged":
        return RoomAccessChangedEvent() if len(frame) == 1 else None
    if frame_type == "roomCatalogChanged":
        return RoomCatalogChangedEvent() if len(frame) == 1 else None
    if room_changes and frame_type in ("roomTitleChanged", "roomMessageCommitted"):
        try:
            rid = _context_session_id(frame.get("room_id"))
            if frame_type == "roomTitleChanged":
                return RoomTitleChangedEvent(rid) if len(frame) == 2 else None
            sid = _context_session_id(frame.get("session_id"))
        except ValueError:
            return None
        mid, seq = frame.get("message_id"), frame.get("seq")
        if (len(frame) == 5 and isinstance(mid, str) and mid.strip() and len(mid) <= 256
                and type(seq) is int and seq > 0):
            return RoomMessageCommittedEvent(rid, sid, mid, seq)
        return None
    if frame_type == "roomSessionTitleChanged":
        room_id, session_id = frame.get("room_id"), frame.get("session_id")
        if (len(frame) != 3 or not isinstance(room_id, str) or not room_id
                or not isinstance(session_id, str) or not session_id):
            return None
        return RoomSessionTitleChangedEvent(room_id=room_id, session_id=session_id)
    if frame_type == "roomCreated":
        room_id = frame.get("room_id")
        session_id = frame.get("session_id")
        title = frame.get("title")
        if (not isinstance(room_id, str) or not room_id
                or not (session_id is None or (isinstance(session_id, str) and session_id))
                or not (title is None or isinstance(title, str))):
            return None
        return RoomCreatedEvent(type="roomCreated", room_id=room_id,
                                session_id=session_id, title=title)
    if frame_type == "roomReaction":
        session_id, message_id = frame.get("session_id"), frame.get("message_id")
        if not (isinstance(session_id, str) and session_id
                and isinstance(message_id, str) and message_id):
            return None
        return parse_session_reaction_operation(frame)
    if frame_type in ("addReaction", "removeReaction"):
        seq = frame.get("seq")
        if not all(isinstance(frame.get(name), str) and frame[name]
                   for name in ("agent_id", "session_id", "message_id")):
            return None
        if type(seq) is not int or isinstance(seq, bool) or not 0 < seq < 2 ** 53:
            return None
        return parse_session_reaction_operation(frame)
    return None


@dataclass
class ExecResult:
    """Result of a one-shot command execution."""

    exit_code: int
    stdout: str
    stderr: str

    @classmethod
    def from_dict(cls, data: dict) -> ExecResult:
        return cls(
            exit_code=data.get("exit_code", -1),
            stdout=data.get("stdout", ""),
            stderr=data.get("stderr", ""),
        )


_one_shot_ws_connection_class: type | None = None


def _one_shot_ws_connection_factory() -> type:
    """Subclass of the websockets sync client connection for one-shot calls.

    ``websockets.sync`` terminates connections by closing the socket and then
    joining its recv thread, which works only while that thread is parked in
    its selector. A TLS 1.3 server's post-handshake records (e.g.
    NewSessionTickets) can instead leave the thread blocked inside
    ``SSL_read``; closing the socket does not interrupt that in-progress read
    on Linux, so ``recv_events_thread.join()`` blocked for minutes past
    ``open_timeout`` when a dev server accepted TCP and TLS but never answered
    the upgrade (CI hang of 2026-12-03). ``shutdown()`` interrupts the read,
    so every teardown path (opening-handshake failure, closing handshake,
    error teardown) terminates promptly. Passed to ``connect`` through the
    library's documented ``create_connection`` factory hook.
    """
    global _one_shot_ws_connection_class
    if _one_shot_ws_connection_class is None:
        from websockets.sync.client import ClientConnection

        class OneShotClientConnection(ClientConnection):
            def close_socket(self) -> None:
                try:
                    self.socket.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                super().close_socket()

        _one_shot_ws_connection_class = OneShotClientConnection
    return _one_shot_ws_connection_class


def _validate_agent_ws_token(
    data: object,
    *,
    agent_id: str,
    purpose: Literal["metrics", "exec", "shell"],
    shell: str | None = None,
) -> tuple[str, str, str | None]:
    base_keys = {"agent_id", "expires_at", "ws_url"}
    if purpose == "shell":
        base_keys.add("shell")
    if (
        not isinstance(data, dict)
        or set(data) != {*base_keys, "token"}
    ):
        raise ValueError(f"Backend returned an invalid Agent {purpose} token response")

    token_agent_id = data.get("agent_id")
    token = data.get("token")
    expires_at = data.get("expires_at")
    ws_url = data.get("ws_url")
    resolved_shell = data.get("shell") if purpose == "shell" else None
    if (
        token_agent_id != agent_id
        or not isinstance(token, str)
        or not token
        or not isinstance(expires_at, str)
        or not expires_at
        or not isinstance(ws_url, str)
        or not ws_url
        or (purpose == "shell" and resolved_shell != shell)
    ):
        raise ValueError(f"Backend returned an invalid Agent {purpose} token response")

    parsed = urlsplit(ws_url)
    expected_suffix = f"/ws/{purpose}/{agent_id}"
    if (
        parsed.scheme not in {"ws", "wss"}
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or not parsed.path.endswith(expected_suffix)
    ):
        raise ValueError(f"Backend returned an invalid Agent {purpose} token response")
    return ws_url, token, cast(str | None, resolved_shell)


def _validate_metrics_result(data: object) -> dict[str, Any]:
    if not isinstance(data, dict) or data.get("event") != "agent_metrics_result":
        raise RuntimeError("Agent metrics WebSocket returned an invalid result frame")
    if data.get("ok") is True:
        if (
            set(data) != {"event", "ok", "cpu", "memory", "timestamp"}
            or not isinstance(data.get("cpu"), str)
            or not isinstance(data.get("memory"), str)
            or isinstance(data.get("timestamp"), bool)
            or not isinstance(data.get("timestamp"), int)
        ):
            raise RuntimeError("Agent metrics WebSocket returned an invalid result frame")
        return data
    if (
        data.get("ok") is False
        and set(data) == {"event", "ok", "error"}
        and isinstance(data.get("error"), str)
        and data.get("error")
    ):
        raise RuntimeError(str(data["error"]))
    raise RuntimeError("Agent metrics WebSocket returned an invalid result frame")


def _validate_exec_result(data: object) -> ExecResult:
    if not isinstance(data, dict) or data.get("event") != "agent_exec_result":
        raise RuntimeError("Agent exec WebSocket returned an invalid result frame")
    if data.get("ok") is True:
        if (
            set(data) != {"event", "ok", "exit_code", "stdout", "stderr"}
            or isinstance(data.get("exit_code"), bool)
            or not isinstance(data.get("exit_code"), int)
            or not isinstance(data.get("stdout"), str)
            or not isinstance(data.get("stderr"), str)
        ):
            raise RuntimeError("Agent exec WebSocket returned an invalid result frame")
        return ExecResult.from_dict(data)
    if (
        data.get("ok") is False
        and set(data) == {"event", "ok", "error"}
        and isinstance(data.get("error"), str)
        and data.get("error")
    ):
        raise RuntimeError(str(data["error"]))
    raise RuntimeError("Agent exec WebSocket returned an invalid result frame")


def is_agent_delete_offerable(agent: object, *, observed_runner: Runner | None = None) -> bool:
    """Whether an owner DELETE is worth offering for this Agent.

    Backend decides admission. For a pinned Agent, the matching Runner's
    connectivity takes precedence over the Agent's disconnected_at marker.
    Disconnected Runners allow any live state. Other Runners require STOPPED.
    Hosted STOPPING needs a known age of at least AGENT_STOPPING_DELETE_OFFER_SECONDS.
    """
    state = str(getattr(agent, "state", "") or "").upper()
    if not state or state == "DELETED" or getattr(agent, "deleted_at", None) is not None:
        return False
    if state == "STOPPED":
        return True
    runner = getattr(agent, "runner", None)
    if runner is not None:
        pin = runner.get("runner_id") if isinstance(runner, dict) else None
        if not isinstance(pin, str) or not pin.strip():
            return False
        if (observed_runner is not None and observed_runner.runner_id == pin
                and observed_runner.connected is not None):
            return observed_runner.connected is False
        return getattr(agent, "disconnected_at", None) is not None
    if state != "STOPPING":
        return state in _AGENT_DELETE_OFFERED_STATES
    since_seconds = getattr(agent, "since_seconds", None)
    return since_seconds is not None and since_seconds >= AGENT_STOPPING_DELETE_OFFER_SECONDS


def _canonical_reset_runtime(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    if value == "openclaw":
        return "openclaw_acp"
    if value == "hermes-agent":
        return "hermes_acp"
    return value if value in get_args(ManagedAgentRuntime) else None


def _confirm_runtime_reset(data: object, agent_id: str, requested: str | None) -> None:
    receipt = data if isinstance(data, dict) else {}
    received_id = receipt.get("id")
    runtime = _canonical_reset_runtime(receipt.get("runtime"))
    if (
        receipt.get("dry_run", False) is not False
        or not isinstance(received_id, str)
        or not received_id.strip()
        or received_id.lower() != agent_id.lower()
        or runtime is None
        or (requested is not None and runtime != _canonical_reset_runtime(requested))
    ):
        raise ValueError("Deployment did not confirm the runtime reset")


def _dropped_launch_config_keys(data: object) -> list[str]:
    """Unsupplied launch keys the backend reported as dropped (ts agent tables)."""
    warnings = data.get("warnings") if isinstance(data, dict) else None
    if not isinstance(warnings, list):
        return []
    dropped: list[str] = []
    for warning in warnings:
        if not isinstance(warning, dict):
            continue
        if warning.get("code") != "unsupported_launch_config_keys_dropped":
            continue
        keys = warning.get("dropped_keys")
        if isinstance(keys, list):
            dropped.extend(str(key) for key in keys)
    return dropped


# Seconds a hosted Agent must have been in STOPPING before an owner DELETE is
# worth offering (ts agents.ts:1709).
AGENT_STOPPING_DELETE_OFFER_SECONDS = 300
_AGENT_DELETE_OFFERED_STATES = frozenset({"STOPPED", "FAILED", "ARCHIVED", "NO_NAMESPACE"})


@dataclass(frozen=True)
class AtlasCreateResult:
    created: bool
    deployment: Agent


class Deployments:
    """
    HyperClaw deployments API — manage agent runtimes.

    Usage:
        from hypercli import HyperCLI
        client = HyperCLI(api_key="...", agent_api_key="sk-...")

        # Launch
        pod = client.deployments.create()
        print(f"Desktop: {pod.vnc_url}")

        # Execute a command
        result = client.deployments.exec(pod, ["echo", "hello"])

        # List
        pods = client.deployments.list()

        # Stop
        client.deployments.stop(pod.id)
    """

    def __init__(
        self,
        http: HTTPClient,
        api_key: str = None,
        api_base: str = None,
        agents_ws_url: str = None,
        timeout: float = None,
    ):
        self._api_key = api_key or http.api_key
        self._timeout = timeout if timeout is not None else getattr(http, "timeout", 30.0)
        self._api_base = _normalize_agents_api_base(api_base or get_agents_api_base_url()).rstrip(
            "/"
        )
        self._agents_ws_url = (
            agents_ws_url
            if agents_ws_url
            else _default_agents_ws_url(self._api_base)
        )
        self._room_commands = RoomCommands(self._agents_ws_url, self._api_key, self._timeout)

    def close_room_commands(self) -> None:
        """Release the shared command connection. The next explicit call opens a new one."""
        self._room_commands.close()

    def _hydrate_agent(self, data: dict) -> Agent:
        # One flat Agent for every runtime: capability gates at call time
        # (Agent.auth and the RuntimeAuthClient table), not by hydration class.
        agent = Agent.from_dict(data)
        agent._deployments = self
        return agent

    @property
    def _headers(self) -> dict:
        return {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }

    def _get(self, path: str, params: dict = None) -> Any:
        with httpx.Client(timeout=self._timeout) as client:
            resp = client.get(f"{self._api_base}{path}", headers=self._headers, params=params)
        if not 200 <= resp.status_code < 300:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        return resp.json()

    def _post(self, path: str, json: dict = None, *, headers: dict | None = None) -> Any:
        with httpx.Client(timeout=self._timeout) as client:
            resp = client.post(f"{self._api_base}{path}", headers={**self._headers, **(headers or {})}, json=json)
        if resp.status_code < 200 or 300 <= resp.status_code < 400:
            raise APIError(resp.status_code, "Outcome unknown: expected a successful write receipt")
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail, response_text=resp.text)
        return resp.json()

    def _patch(self, path: str, json: dict = None) -> Any:
        with httpx.Client(timeout=self._timeout) as client:
            resp = client.patch(f"{self._api_base}{path}", headers=self._headers, json=json)
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        return resp.json()

    def _put(self, path: str, json: dict = None) -> Any:
        with httpx.Client(timeout=self._timeout) as client:
            resp = client.put(f"{self._api_base}{path}", headers=self._headers, json=json)
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        return resp.json()

    def _delete(self, path: str, json: dict = None) -> Any:
        with httpx.Client(timeout=self._timeout) as client:
            if json is None:
                resp = client.delete(f"{self._api_base}{path}", headers=self._headers)
            else:
                resp = client.request(
                    "DELETE",
                    f"{self._api_base}{path}",
                    headers=self._headers,
                    json=json,
                )
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        return resp.json()

    def _agent_id_for_target(self, target: Agent | str) -> str:
        if isinstance(target, Agent):
            return target.id
        return self.resolve_agent_id(str(target))

    def _get_by_id(self, agent_id: str) -> Agent:
        data = self._get(f"{AGENTS_API_PREFIX}/{agent_id}")
        return self._hydrate_agent(data)

    def resolve_agent(self, agent_id_or_name: str) -> Agent:
        """Resolve an agent UUID, unique name, handle, or hostname to an Agent."""
        raw = str(agent_id_or_name or "").strip()
        if not raw:
            raise ValueError("agent_id_or_name is required")
        try:
            return self._get_by_id(str(UUID(raw)))
        except ValueError:
            pass
        return self._get_by_id(self._match_agent_id(raw))

    def _match_agent_id(self, raw: str) -> str:
        matches: list[Agent] = []
        for agent in self.list():
            values = [agent.id, agent.name, agent.handle, agent.hostname]
            if any(str(value or "") == raw for value in values):
                matches.append(agent)
                continue
            if any(str(value or "").startswith(raw) for value in values):
                matches.append(agent)

        if not matches:
            raise ValueError(f"Agent not found: {raw}")
        if len(matches) > 1:
            refs = ", ".join(agent.id for agent in matches[:5])
            raise ValueError(f"Agent reference is ambiguous: {raw} ({refs})")
        return matches[0].id

    def _resolve_reset_agent_id(self, agent_id_or_name: str) -> str:
        raw = str(agent_id_or_name or "").strip()
        if not raw or _is_self_agent_ref(raw) or _is_direct_agent_id_ref(raw):
            return self.resolve_agent_id(raw)

        agent_id = self._match_agent_id(raw)
        if not isinstance(agent_id, str) or not agent_id.strip():
            raise ValueError("Missing deployment identity")
        agent = self._get_by_id(agent_id)
        if not isinstance(agent.id, str) or agent.id.lower() != agent_id.lower():
            raise ValueError("Deployment identity did not match")
        return agent_id

    def resolve_agent_id(self, agent_id_or_name: str) -> str:
        raw = str(agent_id_or_name or "").strip()
        if not raw:
            raise ValueError("agent_id_or_name is required")
        if _is_self_agent_ref(raw):
            # An Agent reads its own status and manages its own routes -- it
            # is the only party that knows the port it just bound. It does not
            # start or stop itself; that is the owner's. Both self operations
            # are served by dedicated /self endpoints, so nothing resolves a
            # self reference to an id here.
            raise ValueError("self is only supported for status and routes")
        if _is_direct_agent_id_ref(raw):
            return raw
        return self.resolve_agent(raw).id

    def _file_headers(self, *, content_type: str | None = None) -> dict[str, str]:
        headers = {"Authorization": f"Bearer {self._api_key}"}
        if content_type:
            headers["Content-Type"] = content_type
        return headers

    def _encode_file_path(self, path: str) -> str:
        return quote(path.lstrip("/"), safe="/")

    def wait_for_file_api_ready(
        self,
        agent_id: str,
        *,
        timeout: float = 90.0,
        consecutive: int = 2,
        poll_seconds: float = 1.0,
    ) -> None:
        """Wait until an Agent's Reef file API is actually serving.

        Probing the Agent hostname alone cannot answer this. The Agent domain is
        a wildcard, so a host with no route still resolves and the edge answers a
        plain-text ``404 page not found`` -- byte for byte what a route that has
        not converged yet returns. A caller polling the hostname therefore cannot
        tell "not ready" from "never will be", and will happily retry until its
        deadline against a host that was never going to work.

        So ask the API for the authoritative Agent state first: a deleted or
        failed Agent fails immediately with that state rather than timing out.
        Then require consecutive successful reads, because one success only
        proves the route answered once -- the next request can still 404 while
        the edge settles.
        """

        deadline = time.monotonic() + timeout
        streak = 0
        last_error: Exception | None = None
        last_state = ""
        while True:
            agent = self.get(agent_id)
            last_state = str(getattr(agent, "state", "") or "").upper()
            if last_state in {"DELETED", "FAILED"}:
                raise RuntimeError(
                    f"Agent {agent_id} is {last_state}; its Reef file API will "
                    "not serve. Waiting longer cannot help."
                )
            try:
                self.files_list(agent_id, "")
            except APIError as exc:
                if exc.status_code == 501:
                    raise
                last_error = exc
                streak = 0
            except Exception as exc:  # noqa: BLE001 - any read failure resets the streak
                last_error = exc
                streak = 0
            else:
                streak += 1
                if streak >= consecutive:
                    return
            if time.monotonic() >= deadline:
                raise TimeoutError(
                    f"Agent {agent_id} Reef file API did not serve {consecutive} "
                    f"consecutive reads within {timeout:.0f}s "
                    f"(agent state={last_state or 'unknown'}, "
                    f"last error={last_error})"
                )
            time.sleep(poll_seconds)

    def _file_access(self, agent_id: str) -> tuple[str, str] | dict[str, Any]:
        """Resolve the authoritative transport; never infer it from placement or DNS."""
        payload = self._post(f"{AGENTS_API_PREFIX}/{agent_id}/files/token")
        if not isinstance(payload, dict):
            raise ValueError("Backend returned an invalid Agent file token response")
        fields = {"transport", "executor", "max_bytes", "chunk_bytes"} if "transport" in payload else {"url", "token", "expires_at"}
        if set(payload) != fields:
            raise ValueError("Backend returned an invalid Agent file token response")
        if "transport" in payload:
            if (payload.get("transport") != "runner" or payload.get("executor") not in (None, "process", "docker")
                    or type(payload.get("max_bytes")) is not int
                    or payload["max_bytes"] <= 0):
                raise ValueError("Backend returned an invalid runner file transport")
            chunk = payload["chunk_bytes"]
            if type(chunk) is not int or chunk <= 0 or chunk > payload["max_bytes"]:
                raise ValueError("Backend returned an invalid runner chunk size")
            payload["max_bytes"] = min(payload["max_bytes"], RUNNER_FILE_MAX_BYTES)
            return payload
        if any(not isinstance(payload.get(key), str) for key in ("url", "token", "expires_at")):
            raise ValueError("Backend returned an invalid Agent file token response")
        url = str(payload.get("url") or "").rstrip("/")
        token = str(payload.get("token") or "").strip()
        expires_at = str(payload.get("expires_at") or "").strip()
        parsed = urlsplit(url)
        if (
            parsed.scheme != "https"
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
            or parsed.path != "/_reef"
            or not token
            or not expires_at
        ):
            raise ValueError("Backend returned an invalid Agent file token response")
        return url, token

    @staticmethod
    def _reef_headers(token: str, *, content_type: str | None = None) -> dict[str, str]:
        headers = {"Authorization": f"Bearer {token}"}
        if content_type:
            headers["Content-Type"] = content_type
        return headers

    @staticmethod
    def _raise_reef_error(response: httpx.Response) -> None:
        try:
            payload = response.json()
            detail = payload.get("detail", response.text) if isinstance(payload, dict) else response.text
        except Exception:
            detail = response.text
        raise APIError(response.status_code, str(detail))

    def _one_shot_ws_result(
        self,
        *,
        agent_id: str,
        purpose: Literal["metrics", "exec"],
        request: dict[str, Any] | None = None,
        timeout: float,
    ) -> object:
        from websockets.exceptions import ConnectionClosed, WebSocketException
        from websockets.sync.client import connect

        token_data = self._post(f"{AGENTS_API_PREFIX}/{agent_id}/{purpose}/token")
        ws_url, token, _ = _validate_agent_ws_token(
            token_data,
            agent_id=agent_id,
            purpose=purpose,
        )
        separator = "&" if "?" in ws_url else "?"
        url = f"{ws_url}{separator}token={quote(token, safe='')}"

        try:
            with connect(
                url,
                open_timeout=min(timeout, 10),
                close_timeout=10,
                max_size=AGENT_EXEC_RESULT_MAX_MESSAGE_BYTES,
                create_connection=_one_shot_ws_connection_factory(),
            ) as ws:
                if request is not None:
                    ws.send(json.dumps(request, separators=(",", ":")))
                message = ws.recv(timeout=timeout)
                if not isinstance(message, str):
                    raise RuntimeError(
                        f"Agent {purpose} WebSocket returned a non-text result frame"
                    )
                try:
                    result = json.loads(message)
                except json.JSONDecodeError as exc:
                    raise RuntimeError(
                        f"Agent {purpose} WebSocket returned invalid JSON"
                    ) from exc
                try:
                    ws.recv(timeout=10)
                except ConnectionClosed as exc:
                    code = exc.rcvd.code if exc.rcvd is not None else None
                    if code != 1000:
                        reason = exc.rcvd.reason if exc.rcvd is not None else ""
                        suffix = f": {reason}" if reason else ""
                        raise RuntimeError(
                            f"Agent {purpose} WebSocket closed with code {code}{suffix}"
                        ) from exc
                else:
                    raise RuntimeError(
                        f"Agent {purpose} WebSocket returned more than one result frame"
                    )
                return result
        except ConnectionClosed as exc:
            code = exc.rcvd.code if exc.rcvd is not None else None
            reason = exc.rcvd.reason if exc.rcvd is not None else ""
            suffix = f": {reason}" if reason else ""
            raise RuntimeError(
                f"Agent {purpose} WebSocket closed before its result with code {code}{suffix}"
            ) from exc
        except (TimeoutError, OSError, WebSocketException) as exc:
            raise RuntimeError(
                f"Agent {purpose} WebSocket connection failed: {exc}"
            ) from exc

    # -----------------------------------------------------------------------
    # Agent lifecycle (HyperClaw backend → Lagoon)
    # -----------------------------------------------------------------------

    def is_atlas_slot_used(self) -> bool:
        """Whether this owner's Atlas slot is designated, independent of runtime state."""
        status = self._get(f"{AGENTS_API_PREFIX}/atlas/slot")
        if isinstance(status, dict) and "deployment_id" in status:
            used = status.get("used")
            deployment_id = status["deployment_id"]
            if used is False and deployment_id is None:
                return False
            if used is True and isinstance(deployment_id, str) and re.fullmatch(
                r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
                deployment_id,
            ):
                return True
        raise ValueError("Invalid Atlas slot response: expected a boolean used flag and matching deployment_id")

    def create_atlas(self) -> AtlasCreateResult:
        """Create or retrieve Atlas. Requires Backend support for POST /deployments/atlas."""
        result = self._post(f"{AGENTS_API_PREFIX}/atlas")
        deployment = result.get("deployment") if isinstance(result, dict) else None
        if (
            not isinstance(deployment, dict)
            or not isinstance(result.get("created"), bool)
            or not all(isinstance(deployment.get(key), str) and deployment[key].strip() for key in ("id", "state"))
        ):
            raise ValueError("Invalid Atlas create response: expected created and a deployment with id and state")
        return AtlasCreateResult(result["created"], self._hydrate_agent(deployment))

    def create(
        self,
        name: str = None,
        handle: str = None,
        size: str = None,
        runtime: ManagedAgentRuntime | None = None,
        config: dict = None,
        tags: list[str] = None,
        env: dict = None,
        secrets: dict = None,
        routes: dict = None,
        cors: AgentCorsConfig | dict | None | object = _UNSET,
        command: list[str] = None,
        entrypoint: list[str] = None,
        image: str = None,
        sync_root: str = None,
        sync_include: list[str] | None | object = _UNSET,
        sync_exclude: list[str] | None | object = _UNSET,
        sync_uid: int = None,
        sync_gid: int = None,
        registry_url: str = None,
        registry_auth: dict = None,
        restart: bool = False,
        runtime_scopes: list[str] | None = None,
        docker: dict | None | object = _UNSET,
        executor: str | None = None,
        meta: AgentMeta | None = None,
        meta_ui: dict = None,
        runner: dict = None,
        dry_run: bool = False,
        private: bool = False,
        kind: str | object = _UNSET,
        session_import: SessionImportPolicy = cast(SessionImportPolicy, _UNSET),
    ) -> Agent:
        """Submit provisioning for a new agent and return its admission snapshot.

        Args:
            name: Agent name.
            size: Size preset (small/medium/large). When omitted, the backend defaults to small.
            config: Optional config overrides.
            meta: Optional Agent metadata.
            env: Optional environment variables to pass through to the pod.
            secrets: Optional secret environment variables to pass through to the pod.
            sync_root: Absolute runtime mount path for retained PVC storage.
            sync_include: Relative paths to upload/restore. Must contain at
                least one path when supplied; ``None`` selects the whole root.
            sync_exclude: Relative patterns omitted from whole-root mode. An
                empty list excludes nothing. Ignored when an include is active.
        Returns:
            Agent, normally in ``CREATING``. Wait for ``STOPPED`` before file
            access or calling :meth:`start`.

        Steady Reef synchronization is PVC-to-object-storage upload/overwrite,
        not a continuous two-way mirror. Ordinary filesystem deletes are not
        propagated; Files API deletes are. Remote-to-PVC copying occurs only
        during explicit cold restore.
        """
        _reject_reserved_size(size, config)
        body = _build_agent_launch(
            config,
            env=env,
            secrets=secrets,
            routes=routes,
            cors=cors,
            command=command,
            entrypoint=entrypoint,
            image=image,
            sync_root=sync_root,
            sync_include=sync_include,
            sync_exclude=sync_exclude,
            sync_uid=sync_uid,
            sync_gid=sync_gid,
            registry_url=registry_url,
            registry_auth=registry_auth,
            restart=restart,
            runtime_scopes=runtime_scopes,
            docker=docker,
            executor=executor,
        )
        if dry_run:
            body["dry_run"] = True
        if name:
            body["name"] = name
        if handle is not None:
            body["handle"] = handle
        if size:
            body["size"] = size
        if runtime is not None:
            body["runtime"] = runtime
        if meta is not None:
            body["meta"] = copy.deepcopy(meta)
        if meta_ui:
            body.setdefault("meta", {})["ui"] = copy.deepcopy(meta_ui)
        if tags:
            body["tags"] = list(tags)
        expected_runner_id = None
        if runner is not None:
            body["runner"] = _build_runner_target(runner)
            expected_runner_id = body["runner"].get("runner_id")
        expected = _placement_kind("host" if kind is _UNSET else kind, private)
        if kind is not _UNSET:
            body["kind"] = expected
        if session_import is not _UNSET:
            body["session_import"] = _session_import_policy(session_import)
        if private:
            body["private"] = True
            if (runner is None) != (executor is None):
                raise ValueError("Private Runner and executor must be specified together")
            if runner is not None and expected == "host" and executor != "process":
                raise ValueError("Private host placement requires a process Runner")
        data = self._post(AGENTS_API_PREFIX, json=body)
        agent = self._hydrate_agent(data)
        _confirm_session_import(data, session_import)
        if (agent.kind != expected or agent.private != private
                or (private and ("kind" not in data or (runner is None) != (agent.runner is None)
                                 or (agent.launch_config or {}).get("executor") != executor))
                or (private and expected_runner_id is not None and agent.runner is not None
                    and expected_runner_id != agent.runner["runner_id"])):
            raise ValueError("Deployment response does not match requested placement")
        return agent

    def create_agent(
        self,
        runtime: ManagedAgentRuntime,
        *,
        name: str = None,
        handle: str = None,
        size: str = None,
        config: dict = None,
        tags: list[str] = None,
        env: dict = None,
        secrets: dict = None,
        routes: dict = None,
        cors: AgentCorsConfig | dict | None | object = _UNSET,
        command: list[str] = None,
        entrypoint: list[str] = None,
        image: str = None,
        sync_root: str = None,
        sync_include: list[str] | None | object = _UNSET,
        sync_exclude: list[str] | None | object = _UNSET,
        sync_uid: int = None,
        sync_gid: int = None,
        registry_url: str = None,
        registry_auth: dict = None,
        restart: bool = False,
        runtime_scopes: list[str] | None = None,
        docker: dict | None | object = _UNSET,
        executor: str | None = None,
        meta: AgentMeta | None = None,
        meta_ui: dict = None,
        runner: dict = None,
        dry_run: bool = False,
        permission_mode: str | None = None,
        cron_enabled: bool | None = None,
        memory_index: dict | None = None,
        trusted_proxies: list[str] | tuple[str, ...] | None = None,
        private: bool = False,
        kind: str | object = _UNSET,
        session_import: SessionImportPolicy = cast(SessionImportPolicy, _UNSET),
    ) -> Agent:
        """Create a managed agent for a runtime in one call.

        Backend selects the managed container image unless ``image`` is supplied.
        ``runtime`` selects the remaining launch defaults (sync root
        and include/exclude presets, uid/gid, env presets, routes, boot
        command) from the SDK's data tables; the folded options read the knobs
        each runtime family understands and ignore the rest. ``create()``
        stays the raw generic entry; ``create_agent`` is the typed one
        (mirrors ts-sdk ``Deployments.createAgent``).

        For non-generic runtimes, ``executor="process"`` rejects an image
        and defaults to host ``hyper-acp`` argv unless a command is supplied.

        - ``openclaw_acp``: OpenClaw ACP launch
          with cron and memory defaults.
        - ``hermes_acp``: Hermes ACP launch with sync-root and cron defaults.
        - ``buzz-agent``/``opencode``/``codex``/``claude-code``/``goose``/
          ``kimi-code``/``pi``: the shared ACP coding-agent launch contract.

        The typed Buzz launch contract (``BuzzLaunchConfig``) is ts-sdk-only:
        this surface does not accept the keyword, so passing it raises
        ``TypeError``. Hosted Slack has no launch knob to set: the relay
        attaches and routes outside the pod.
        """
        _reject_reserved_size(size, config)
        launch = {
            "name": name,
            "handle": handle,
            "size": size,
            "config": config,
            "tags": tags,
            "env": env,
            "secrets": secrets,
            "routes": routes,
            "cors": cors,
            "command": command,
            "entrypoint": entrypoint,
            "image": image,
            "sync_root": sync_root,
            "sync_include": sync_include,
            "sync_exclude": sync_exclude,
            "sync_uid": sync_uid,
            "sync_gid": sync_gid,
            "registry_url": registry_url,
            "registry_auth": registry_auth,
            "restart": restart,
            "runtime_scopes": runtime_scopes,
            "docker": docker,
            "executor": executor,
            "meta": meta,
            "meta_ui": meta_ui,
            "runner": runner,
            "dry_run": dry_run,
            "private": private,
            "kind": kind,
            "session_import": session_import,
        }
        if runtime == "generic":
            return self.create(**launch)
        if runtime == "openclaw_acp":
            return self._create_openclaw_agent(
                runtime,
                cron_enabled=cron_enabled,
                memory_index=memory_index,
                trusted_proxies=trusted_proxies,
                launch=launch,
            )
        if runtime == "hermes_acp":
            return self._create_hermes_agent_deployment(
                runtime,
                cron_enabled=cron_enabled,
                launch=launch,
            )
        return self._create_coding_agent_deployment(
            runtime,
            permission_mode=permission_mode,
            launch=launch,
        )

    def _create_openclaw_agent(self, runtime: str, *, launch: dict, **knobs: Any) -> Agent:
        # The openclaw launch family rejects nested config: launch settings are
        # top-level fields only.
        launch.pop("config")
        launch["env"] = {
            **build_openclaw_cron_env(knobs["cron_enabled"]),
            **build_openclaw_memory_index_env(knobs["memory_index"]),
            # No model env defaults here: HYPER_MODELS / HYPER_EMBEDDING_MODELS
            # are image-owned; caller env is the only per-launch override.
            **dict(launch["env"] or {}),
            # OpenClaw treats this env as a full replace for
            # gateway.controlUi.allowedOrigins, and every HyperCLI surface
            # (desktop, console) drives the control UI from dynamic origins.
            # The only value that lands reliably is the wildcard — always
            # write it.
            "OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN": "*",
            **build_openclaw_trusted_proxies_env(knobs["trusted_proxies"]),
        }
        if launch["routes"] is None:
            launch["routes"] = {}
        _apply_process_defaults(launch, ("openclaw", "acp"))
        if launch["sync_root"] is None:
            launch["sync_root"] = DEFAULT_CODING_AGENT_SYNC_ROOT
        # An explicit None include/exclude opts out of the default into
        # whole-root persistence, the same as ts's explicit null.
        if launch["sync_include"] is _UNSET and launch["sync_exclude"] is _UNSET:
            launch["sync_exclude"] = list(DEFAULT_OPENCLAW_SYNC_EXCLUDE)
        return self.create(runtime=runtime, **launch)

    def _create_hermes_agent_deployment(self, runtime: str, *, launch: dict, **knobs: Any) -> Agent:
        launch["env"] = {
            **build_hermes_cron_env(knobs["cron_enabled"]),
            # No model env defaults here: HYPER_MODELS / HYPER_EMBEDDING_MODELS
            # are image-owned; caller env is the only per-launch override.
            **dict(launch["env"] or {}),
        }
        _apply_process_defaults(launch, ("hermes-acp",))
        if launch["sync_root"] is None:
            launch["sync_root"] = DEFAULT_HERMES_AGENT_SYNC_ROOT
        if launch["sync_include"] is _UNSET and launch["sync_exclude"] is _UNSET and DEFAULT_HERMES_AGENT_SYNC_EXCLUDE:
            launch["sync_exclude"] = list(DEFAULT_HERMES_AGENT_SYNC_EXCLUDE)
        if launch["sync_uid"] is None:
            launch["sync_uid"] = DEFAULT_HERMES_AGENT_SYNC_UID
        if launch["sync_gid"] is None:
            launch["sync_gid"] = DEFAULT_HERMES_AGENT_SYNC_GID
        if launch["runtime_scopes"] is None:
            launch["runtime_scopes"] = list(DEFAULT_AGENT_RUNTIME_SCOPES)
        agent = self.create(runtime=runtime, **launch)
        if agent.runtime != "hermes_acp":
            raise TypeError("Hermes deployment response did not identify runtime 'hermes_acp'")
        return agent

    def _create_coding_agent_deployment(self, runtime: str, *, launch: dict, **knobs: Any) -> Agent:
        """Launch a coding agent.

        Native sessions own permission configuration, and
        ``BUZZ_PRIVATE_KEY`` / ``NOSTR_PRIVATE_KEY`` in ``env`` are promoted
        to launch secrets."""
        if runtime not in DEFAULT_CODING_AGENT_IMAGES:
            raise ValueError(
                "runtime must be one of: " + ", ".join(DEFAULT_CODING_AGENT_IMAGES)
            )
        effective_env = {
            **dict(launch["env"] or {}),
        }
        if knobs["permission_mode"] is not None:
            raise ValueError("permission_mode launch presets are retired; select an advertised native session mode")
        effective_secrets = dict(launch["secrets"] or {})
        for key in ("BUZZ_PRIVATE_KEY", "NOSTR_PRIVATE_KEY"):
            value = effective_env.pop(key, None)
            if value is None:
                continue
            existing = effective_secrets.get(key)
            if existing is not None and existing != value:
                raise ValueError(f"{key} conflicts between env and secrets")
            effective_secrets[key] = value
        launch["sync_include"], launch["sync_exclude"] = _resolve_coding_agent_sync_policy(
            runtime,
            sync_include=launch["sync_include"],
            sync_exclude=launch["sync_exclude"],
        )
        launch["env"] = effective_env
        launch["secrets"] = effective_secrets
        launch["routes"] = {} if launch["routes"] is None else launch["routes"]
        _apply_process_defaults(launch, RuntimeAuthClient._COMMANDS[runtime]["agent"])
        launch["command"] = (
            list(launch["command"])
            if launch["command"] is not None
            else ["/usr/local/bin/hyper-acp"]
        )
        if launch["sync_root"] is None:
            launch["sync_root"] = DEFAULT_CODING_AGENT_SYNC_ROOT
        if launch["sync_uid"] is None:
            launch["sync_uid"] = 1000
        if launch["sync_gid"] is None:
            launch["sync_gid"] = 1000
        if launch["runtime_scopes"] is None:
            launch["runtime_scopes"] = list(DEFAULT_AGENT_RUNTIME_SCOPES)
        agent = self.create(runtime=runtime, **launch)
        if agent.runtime != runtime:
            raise TypeError(f"Deployment response did not identify runtime {runtime!r}")
        return agent

    def budget(self) -> dict:
        """Get the user's current agent resource budget and usage.

        Returns:
            Dict with budget, used, available (all in cores/GB).
        """
        return self._get(f"{AGENTS_API_PREFIX}/budget")

    def metrics(self, agent_id_or_name: str) -> dict:
        """Get one live CPU/memory sample through the Backend WebSocket facade.

        Args:
            agent_id: Agent UUID.

        Returns:
            Exact successful ``agent_metrics_result`` frame for the Reef runtime.
        """
        agent_id = self.resolve_agent_id(agent_id_or_name)
        result = self._one_shot_ws_result(
            agent_id=agent_id,
            purpose="metrics",
            timeout=max(self._timeout, 35),
        )
        return _validate_metrics_result(result)

    def list(
        self,
        *,
        state: str | None = None,
        handle: str | None = None,
        name: str | None = None,
        query: str | None = None,
        include_deleted: bool | None = None,
    ) -> list[Agent]:
        """List all agents for the authenticated user.

        Returns:
            List of Agent objects.
        """
        return self.list_with_capacity(
            state=state,
            handle=handle,
            name=name,
            query=query,
            include_deleted=include_deleted,
        ).items

    def list_with_capacity(
        self,
        *,
        state: str | None = None,
        handle: str | None = None,
        name: str | None = None,
        query: str | None = None,
        include_deleted: bool | None = None,
    ) -> AgentCapacity:
        """List agents without discarding the account capacity envelope."""
        params = {
            "state": state,
            "handle": handle,
            "name": name,
            "q": query,
            "include_deleted": include_deleted,
        }
        data = self._get(
            AGENTS_API_PREFIX,
            params={key: value for key, value in params.items() if value is not None},
        )
        payload = data if isinstance(data, dict) else {"items": data}
        items = [self._hydrate_agent(item) for item in payload.get("items", [])]
        running_fallback = sum(not is_agent_runtime_inactive_state(agent.state) for agent in items)
        return AgentCapacity(
            items=items,
            total_agents=int(payload.get("total_agents", len(items)) or 0),
            max_agents_per_account=int(payload.get("max_agents_per_account", 0) or 0),
            running_agents=int(payload.get("running_agents", running_fallback) or 0),
            slots={
                str(size): AgentSlotInventory.from_dict(inventory)
                for size, inventory in (payload.get("slots") or {}).items()
            },
            agent_slots=[AgentSlot.from_dict(slot) for slot in payload.get("agent_slots", [])],
            pooled_tpd=int(payload.get("pooled_tpd", 0) or 0),
        )

    def get(self, agent_id_or_name: str) -> Agent:
        """Get agent details by UUID or unique name.

        Args:
            agent_id_or_name: Agent UUID, unique name, handle, or hostname.

        Returns:
            Agent with current status.
        """
        raw = str(agent_id_or_name or "").strip()
        if not raw:
            raise ValueError("agent_id_or_name is required")
        if _is_self_agent_ref(raw):
            return self._get_by_id("self")
        if not _is_direct_agent_id_ref(raw):
            return self.resolve_agent(raw)
        try:
            return self._get_by_id(raw)
        except APIError as exc:
            if exc.status_code not in {404, 422}:
                raise
            try:
                UUID(raw)
            except ValueError:
                return self.resolve_agent(raw)
            raise

    def access_identity(self) -> AgentAccessIdentity:
        """Resolve who the presented credential is, per the Backend.

        Answers the three questions a credential should be able to ask about
        itself: which Agent it is (``agent_id``, set only for an Agent runtime
        key), which account owns it (``user_id``, ``team_id``, ``plan_id``), and
        what it may do (``tags``, ``capabilities``). It returns only what the
        credential already carries, so it is unscoped and safe for any caller.

        Returns:
            AgentAccessIdentity for the credential this client authenticates
            with. ``is_agent_runtime_key`` is True when it belongs to one Agent.
        """
        return AgentAccessIdentity.from_dict(self._get(f"{AGENTS_API_PREFIX}/auth/me"))

    def attach_slack_relay_agent(
        self,
        agent_id_or_name: str,
        *,
        relay_base_url: str,
        token: str | None = None,
        allowed_channel_id: str | None = None,
        allowed_user_id: str | None = None,
    ) -> dict:
        """Attach an agent to the hosted HyperCLI Slack relay.

        The relay verifies the caller's Slack install and persists the
        optional channel/user allowlist in the agent's stored launch config;
        the enable toggle lives in ``meta.integrations.slack.enabled``.
        Nothing pod-side reads them: the relay enforces the scope and submits
        turns through the Backend ACP proxy, so a running agent needs no
        restart.
        """
        resolved_agent_id = self.resolve_agent_id(agent_id_or_name)
        relay_base = _normalize_slack_relay_base_url(relay_base_url)
        auth_token = token or self._api_key
        headers = {"Authorization": f"Bearer {auth_token}", "Content-Type": "application/json"}
        body: dict[str, str] = {}
        if allowed_channel_id:
            body["allowed_channel_id"] = allowed_channel_id
        if allowed_user_id:
            body["allowed_user_id"] = allowed_user_id
        with httpx.Client(timeout=30) as client:
            resp = client.post(
                f"{relay_base}/slack/agents/{resolved_agent_id}/relay", headers=headers, json=body
            )
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        result = resp.json()
        if isinstance(result, dict):
            result.pop("config", None)
        return result

    def list_slack_directory_conversations(
        self,
        *,
        relay_base_url: str,
        token: str | None = None,
        cursor: str | None = None,
        limit: int | None = None,
        types: str | None = None,
    ) -> dict:
        """List sanitized Slack conversations visible to the hosted relay install."""
        relay_base = _normalize_slack_relay_base_url(relay_base_url)
        auth_token = token or self._api_key
        headers = {"Authorization": f"Bearer {auth_token}"}
        params: dict[str, Any] = {}
        if cursor:
            params["cursor"] = cursor
        if limit is not None:
            params["limit"] = int(limit)
        if types:
            params["types"] = types
        with httpx.Client(timeout=30) as client:
            resp = client.get(
                f"{relay_base}/slack/directory/conversations", headers=headers, params=params
            )
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        return resp.json()

    def list_slack_directory_users(
        self,
        *,
        relay_base_url: str,
        token: str | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> dict:
        """List sanitized Slack users visible to the hosted relay install."""
        relay_base = _normalize_slack_relay_base_url(relay_base_url)
        auth_token = token or self._api_key
        headers = {"Authorization": f"Bearer {auth_token}"}
        params: dict[str, Any] = {}
        if cursor:
            params["cursor"] = cursor
        if limit is not None:
            params["limit"] = int(limit)
        with httpx.Client(timeout=30) as client:
            resp = client.get(f"{relay_base}/slack/directory/users", headers=headers, params=params)
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        return resp.json()

    async def subscribe(
        self,
        handler: Callable[[DeploymentEvent | RoomCreatedEvent | RoomInvitationsChangedEvent | RoomAccessChangedEvent
                           | RoomCatalogChangedEvent | RoomSessionTitleChangedEvent | RoomMessageCommittedEvent
                           | RoomTitleChangedEvent | RunnerPresenceEvent | SessionReactionOperation], Any],
        *,
        room_changes: bool = False,
        stop_event: asyncio.Event | None = None,
        on_ready: Callable[[], Any] | None = None,
    ) -> None:
        """Subscribe to deployment transitions and product updates until cancelled."""
        import websockets

        seen: dict[RoomMessageCommittedEvent, None] = {}
        retry_delay = 0.25
        while stop_event is None or not stop_event.is_set():
            try:
                token_data = await asyncio.to_thread(
                    self._post, f"{AGENTS_API_PREFIX}/events/token"
                )
                if not isinstance(token_data, dict) or set(token_data) != {"token", "ws_url"}:
                    raise RuntimeError("Deployment event token response is incomplete")
                ws_url = str(token_data.get("ws_url") or "").strip()
                token = str(token_data.get("token") or "").strip()
                if not ws_url or not token:
                    raise RuntimeError("Deployment event token response is incomplete")
                parsed = urlsplit(ws_url)
                if parsed.scheme not in {"ws", "wss"} or not parsed.hostname or parsed.query or parsed.fragment:
                    raise RuntimeError("Deployment event token response is incomplete")
                query = urlencode({"token": token, **({"roomChanges": 1} if room_changes else {})})
                authed_ws_url = urlunsplit((parsed.scheme, parsed.netloc, parsed.path, query, ""))
                async with websockets.connect(
                    authed_ws_url, ping_interval=20, ping_timeout=20
                ) as websocket:
                    ready = json.loads(await asyncio.wait_for(websocket.recv(), timeout=10))
                    if room_changes and (ready != {"type": "ready", "roomChanges": 1}
                                         or type(ready["roomChanges"]) is not int):
                        raise DeploymentEventStreamError("Server did not negotiate roomChanges:1")
                    if not room_changes and ready != {"type": "ready"}:
                        raise RuntimeError("Deployment event socket did not send ready")
                    if on_ready is not None:
                        result = on_ready()
                        if inspect.isawaitable(result):
                            await result
                    retry_delay = 0.25
                    while stop_event is None or not stop_event.is_set():
                        try:
                            raw = await asyncio.wait_for(
                                websocket.recv(), timeout=0.5 if stop_event is not None else None
                            )
                        except asyncio.TimeoutError:
                            continue
                        frame = json.loads(raw)
                        if not isinstance(frame, dict):
                            # ts ignores shape-gate failures after ready
                            # (agents.ts:4551-4580): kill the frame, not the
                            # stream. Malformed KNOWN reaction frames stay
                            # fatal in the dispatch below.
                            continue
                        event = _deployment_event_frame(frame, room_changes=room_changes)
                        if isinstance(event, RoomMessageCommittedEvent):
                            if event in seen:
                                continue
                            if len(seen) == 256:
                                del seen[next(iter(seen))]
                            seen[event] = None
                        if event is None:
                            # An unknown product frame is ignored, never teardown.
                            continue
                        result = handler(event)
                        if inspect.isawaitable(result):
                            await result
            except asyncio.CancelledError:
                raise
            except (DeploymentEventStreamError, SessionReactionError) as exc:
                # A malformed KNOWN product frame fails the stream; retrying it
                # would silently drop a product projection session.
                raise DeploymentEventStreamError(str(exc)) from exc
            except APIError as exc:
                if exc.status_code in {401, 403}:
                    raise
                if stop_event is None:
                    await asyncio.sleep(retry_delay)
                else:
                    try:
                        await asyncio.wait_for(stop_event.wait(), timeout=retry_delay)
                    except asyncio.TimeoutError:
                        pass
                retry_delay = min(retry_delay * 2, 5.0)
            except RuntimeError as exc:
                if str(exc) == "Deployment event token response is incomplete":
                    raise
                if stop_event is None:
                    await asyncio.sleep(retry_delay)
                else:
                    try:
                        await asyncio.wait_for(stop_event.wait(), timeout=retry_delay)
                    except asyncio.TimeoutError:
                        pass
                retry_delay = min(retry_delay * 2, 5.0)
            except Exception:
                if stop_event is None:
                    await asyncio.sleep(retry_delay)
                else:
                    try:
                        await asyncio.wait_for(stop_event.wait(), timeout=retry_delay)
                    except asyncio.TimeoutError:
                        pass
                retry_delay = min(retry_delay * 2, 5.0)

    async def wait_for_state_async(
        self,
        agent_id_or_name: str,
        states: set[str],
        *,
        timeout: float = 300.0,
        poll_interval: float = 5.0,
        failure_states: set[str] | None = None,
        minimum_launch_epoch: int | None = None,
    ) -> Agent:
        """Wait for one state in the requested runtime incarnation."""
        agent_id = await asyncio.to_thread(self.resolve_agent_id, agent_id_or_name)
        deadline = asyncio.get_running_loop().time() + timeout
        wake = asyncio.Event()
        last_agent: Agent | None = None
        desired = {state.lower() for state in states}
        failures = {state.lower() for state in (failure_states or set())}
        effective_poll_interval = max(float(poll_interval), 0.001)
        if not desired:
            raise ValueError("states must not be empty")
        if minimum_launch_epoch is not None and minimum_launch_epoch < 0:
            raise ValueError("minimum_launch_epoch must be non-negative")

        def check(agent: Agent) -> Agent | None:
            nonlocal last_agent
            last_agent = agent
            if (
                minimum_launch_epoch is not None
                and int(agent.launch_epoch or 0) < minimum_launch_epoch
            ):
                return None
            state = str(agent.state or "")
            if state.lower() in desired:
                return agent
            if state.lower() in failures:
                raise RuntimeError(
                    f"Agent entered {state} while waiting for {', '.join(sorted(states))}"
                )
            return None

        def on_event(event: DeploymentEvent | RoomCreatedEvent | RoomInvitationsChangedEvent | RoomAccessChangedEvent
                     | RoomCatalogChangedEvent | RoomSessionTitleChangedEvent | RoomMessageCommittedEvent
                     | RoomTitleChangedEvent | RunnerPresenceEvent | SessionReactionOperation) -> None:
            if event.agent_id == agent_id:
                wake.set()

        subscription = asyncio.create_task(self.subscribe(on_event))
        try:
            while (remaining := deadline - asyncio.get_running_loop().time()) > 0:
                current = check(await asyncio.to_thread(self.get, agent_id))
                if current is not None:
                    return current
                waiter = asyncio.create_task(wake.wait())
                waiters = {waiter}
                if not subscription.done():
                    waiters.add(subscription)
                done, _ = await asyncio.wait(
                    waiters,
                    timeout=min(remaining, effective_poll_interval),
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if waiter not in done:
                    waiter.cancel()
                    await asyncio.gather(waiter, return_exceptions=True)
                    if asyncio.get_running_loop().time() >= deadline:
                        break
                else:
                    wake.clear()
        finally:
            subscription.cancel()
            await asyncio.gather(subscription, return_exceptions=True)

        final = check(await asyncio.to_thread(self.get, agent_id))
        if final is not None:
            return final
        last_state = str(last_agent.state or "") if last_agent is not None else "unknown"
        raise TimeoutError(
            f"Timed out waiting for agent {agent_id} to reach "
            f"{', '.join(sorted(states))} (last={last_state})"
        )

    async def wait_running_async(
        self,
        agent_id_or_name: str,
        timeout: float = 300.0,
        *,
        poll_interval: float = 5.0,
        minimum_launch_epoch: int | None = None,
    ) -> Agent:
        """Wait for RUNNING using WebSocket wakeups and REST confirmation."""
        return await self.wait_for_state_async(
            agent_id_or_name,
            {"running"},
            timeout=timeout,
            poll_interval=poll_interval,
            # Stable runtime-free states cannot satisfy this invocation's goal.
            failure_states=set(AGENT_WAIT_RUNNING_FAILURE_STATES),
            minimum_launch_epoch=minimum_launch_epoch,
        )

    def wait_for_state(
        self,
        agent_id_or_name: str,
        states: set[str],
        *,
        timeout: float = 300.0,
        poll_interval: float = 5.0,
        failure_states: set[str] | None = None,
        minimum_launch_epoch: int | None = None,
    ) -> Agent:
        """Synchronous event-assisted state wait; use the async variant in an event loop."""
        return _run_sync(
            lambda: self.wait_for_state_async(
                agent_id_or_name,
                states,
                timeout=timeout,
                poll_interval=poll_interval,
                failure_states=failure_states,
                minimum_launch_epoch=minimum_launch_epoch,
            ),
            running_loop_error=(
                "wait_for_state() cannot run inside an event loop; use wait_for_state_async()"
            ),
        )

    def wait_running(
        self,
        agent_id_or_name: str,
        timeout: float = 300.0,
        poll_interval: float = 5.0,
        *,
        minimum_launch_epoch: int | None = None,
    ) -> Agent:
        """Wait for RUNNING via deployment events and REST reconciliation."""
        return _run_sync(
            lambda: self.wait_running_async(
                agent_id_or_name,
                timeout=timeout,
                poll_interval=poll_interval,
                minimum_launch_epoch=minimum_launch_epoch,
            ),
            running_loop_error=(
                "wait_running() cannot run inside an event loop; use wait_running_async()"
            ),
        )

    def _recover_redacted_secrets(self, agent_id: str, launch_epoch: int) -> dict[str, str]:
        """Read back every launch secret value the projection refuses to return.

        Agent projections list secret *names* and expose values only through
        the per-secret retrieval endpoint, so a complete ``secrets`` mapping
        has to be reassembled one key at a time. Every response is checked
        against *launch_epoch* so a rebuild never silently mixes values from
        an older launch generation into a new one.
        """
        names_data = self.secret_names(agent_id)
        if int(names_data.get("launch_epoch") or 0) < launch_epoch:
            raise RuntimeError("agent secret names belong to an older launch epoch")
        secrets: dict[str, str] = {}
        for name in names_data.get("names") or []:
            secret_data = self.secret(agent_id, str(name))
            if int(secret_data.get("launch_epoch") or 0) < launch_epoch:
                raise RuntimeError("agent secret belongs to an older launch epoch")
            secrets[str(name)] = str(secret_data.get("value") or "")
        return secrets

    def _rehydrate_redacted_launch_config(
        self,
        resolved_agent_id: str,
        launch_config: dict,
    ) -> dict:
        """Restore the two launch_config keys an Agent projection redacts.

        WHY THIS EXISTS -- do not delete it as redundant validation sugar.
        The Backend's owner-facing Agent projection deliberately strips
        ``secrets`` and ``registry_auth`` before returning an Agent to a
        user-scoped caller (``hydrate_managed_agent`` in the Backend's
        ``unified_agents`` module pops both). Updating a complete launch config
        is a *full replacement* and demands every key in
        ``REQUIRED_START_LAUNCH_CONFIG_KEYS``. Without this step the obvious
        round-trip can never succeed, because the read side is structurally
        incapable of returning what the write side requires::

            agent = client.deployments.get(agent_id)
            client.deployments.update(agent_id, launch_config=agent.launch_config)
            # ValueError: launch_config is incomplete; missing:
            #             registry_auth, secrets

        The fix is to complete the object honestly before update, never to weaken the
        completeness contract -- the persisted launch_config update remains a
        replacement, not a merge.

        Only keys that are genuinely ABSENT are rebuilt. A caller-supplied
        ``secrets`` or ``registry_auth`` is honoured verbatim, including an
        explicit empty dict, so "redacted by the projection" and "deliberately
        empty" remain distinguishable.

        ``secrets`` is recoverable because values can be read back one name at
        a time. ``registry_auth`` is NOT: it is caller-held, write-only, and
        never stored server-side. It therefore defaults to ``{}`` only when
        the configuration pulls from no ``registry_url``; when a registry is
        configured an empty credential would silently break the image pull, so
        the caller is told to supply it instead.
        """
        if not isinstance(launch_config, dict):
            raise TypeError("launch_config must be a complete object")
        absent = REQUIRED_START_LAUNCH_CONFIG_KEYS - launch_config.keys()
        # Nothing missing, or missing more than the projection ever redacts:
        # in both cases hand the object straight to the validator. Only a
        # config whose *sole* gaps are the two redacted keys is a projection
        # round-trip worth spending API calls to repair.
        if not absent or absent - {"secrets", "registry_auth"}:
            return launch_config

        prepared = copy.deepcopy(launch_config)
        if "secrets" in absent:
            agent = self._get_by_id(resolved_agent_id)
            prepared["secrets"] = self._recover_redacted_secrets(
                resolved_agent_id, agent.launch_epoch
            )
        if "registry_auth" in absent:
            registry_url = str(prepared.get("registry_url") or "").strip()
            if registry_url:
                raise ValueError(
                    f"Agent {resolved_agent_id} pulls from registry_url "
                    f"{registry_url!r} but launch_config carries no registry_auth; "
                    "registry_auth is caller-held and write-only, so the owner-facing "
                    "projection can never return it and the SDK will not substitute an "
                    "empty credential that would break the private-registry pull -- "
                    "pass registry_auth explicitly before updating launch_config"
                )
            prepared["registry_auth"] = {}
        return prepared

    def stored_launch_config(
        self,
        agent_id: str,
    ) -> dict:
        """Return the server-stored launch configuration, rehydrated for update.

        Reads the owner-facing Agent projection and rehydrates the two keys
        the projection redacts (secrets, registry_auth). Unlike the CLI's
        protected local cache, this reflects every mutation other clients
        made since the last local save (routes API, Desktop toggle, Claw
        settings), so a no-override relaunch cannot clobber them.
        """
        resolved_agent_id = self.resolve_agent_id(agent_id)
        agent = self._get_by_id(resolved_agent_id)
        launch_config = agent.launch_config
        if not isinstance(launch_config, dict):
            raise ValueError(
                f"Agent {resolved_agent_id} has no stored launch configuration"
            )
        return self._rehydrate_redacted_launch_config(
            resolved_agent_id, copy.deepcopy(launch_config)
        )

    def start(
        self,
        agent_id: str,
        *,
        dry_run: bool = False,
    ) -> Agent:
        """Start the server-stored launch configuration."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        body: dict[str, Any] = {}
        if dry_run:
            body["dry_run"] = True
        path = f"{AGENTS_API_PREFIX}/{resolved_agent_id}/start"
        data = self._post(path, json=body) if body else self._post(path)
        return self._hydrate_agent(data)


    def update(
        self,
        agent_id: str,
        *,
        name: str | None = None,
        size: str | None = None,
        launch_config: dict | None = None,
        handle: str | None = None,
        runtime: ManagedAgentRuntime | None = None,
        reset_image: bool | None = None,
        soul: str | None | object = _UNSET,
        persona: str | None | object = _UNSET,
        role: str | None | object = _UNSET,
        ui: dict | None = None,
        session_import: SessionImportPolicy = cast(SessionImportPolicy, _UNSET),
    ) -> Agent:
        """Update agent fields. SOUL, persona and session_import require owner access.

        Omit a field to preserve it. None clears SOUL or persona. Native import
        accepts only "all", "none" or "hypercli".
        """
        # Name lookup can block. Keep reset detection and the PATCH body in sync.
        launch_config = copy.deepcopy(launch_config)
        _reject_reserved_size(size, launch_config)
        body: dict[str, Any] = {}
        if session_import is not _UNSET:
            body["session_import"] = _session_import_policy(session_import)
        if persona is not _UNSET:
            body["persona"] = persona
        if soul is not _UNSET:
            body["soul"] = soul
        if role is not _UNSET:
            body["role"] = role
        if ui is not None:
            body["ui"] = copy.deepcopy(ui)
        if name is not None:
            body["name"] = name
        if handle is not None:
            body["handle"] = handle
        if size is not None:
            body["size"] = size
        if launch_config is not None:
            body["launch_config"] = launch_config
            if launch_config == {}:
                body["reset_env"] = False
        if runtime is not None:
            body["runtime"] = runtime
        if reset_image is not None:
            body["reset_image"] = bool(reset_image)
        is_reset = "reset_env" in body
        resolved_agent_id = (
            self._resolve_reset_agent_id(agent_id) if is_reset else self.resolve_agent_id(agent_id)
        )
        data = self._patch(f"{AGENTS_API_PREFIX}/{resolved_agent_id}", json=body)
        if is_reset:
            _confirm_runtime_reset(data, resolved_agent_id, runtime)
        _confirm_session_import(data, session_import)
        return self._hydrate_agent(data)

    def resize(
        self,
        agent_id: str,
        *,
        size: str | None = None,
    ) -> Agent:
        return self.update(agent_id, size=size)

    def stop(self, agent_id: str, *, dry_run: bool = False) -> Agent:
        """Stop an agent (tears down pod, keeps DB record).

        Args:
            agent_id: Agent UUID.
            dry_run: When True, returns the current agent dict with no mutation.

        Returns:
            Agent in ``stopping`` state while runtime cleanup is in progress.
            Use ``wait_for_state(agent_id, {"stopped"})`` to wait through the
            deployment event stream before treating the slot as released.
        """
        resolved_agent_id = self.resolve_agent_id(agent_id)
        path = f"{AGENTS_API_PREFIX}/{resolved_agent_id}/stop"
        data = self._post(path, json={"dry_run": True}) if dry_run else self._post(path)
        return self._hydrate_agent(data)

    def archive(self, agent_id: str, *, dry_run: bool = False) -> Agent:
        """Archive durable storage for a stopped agent without launching it.

        When ``dry_run`` is True, returns the current agent dict with no
        mutation.
        """
        resolved_agent_id = self.resolve_agent_id(agent_id)
        path = f"{AGENTS_API_PREFIX}/{resolved_agent_id}/archive"
        data = self._post(path, json={"dry_run": True}) if dry_run else self._post(path)
        return self._hydrate_agent(data)

    def restore(self, agent_id: str, *, dry_run: bool = False) -> Agent:
        """Restore durable storage for a stopped or archived agent.

        When ``dry_run`` is True, returns the current agent dict with no
        mutation.
        """
        resolved_agent_id = self.resolve_agent_id(agent_id)
        path = f"{AGENTS_API_PREFIX}/{resolved_agent_id}/restore"
        data = self._post(path, json={"dry_run": True}) if dry_run else self._post(path)
        return self._hydrate_agent(data)

    def _routes_target(self, agent_id: str) -> str:
        """Return the path segment for route calls, honouring ``self``.

        An Agent manages its own routes -- it is the only party that knows the
        port it just bound. A runtime key is authorised on the parameterised
        path for its own agent, so ``self`` is passed through to the
        /deployments/self/routes alias, which resolves the caller's id server
        side. Resolving it here via access_identity() would reach the same
        handler at the cost of an extra round trip.
        """

        if _is_self_agent_ref(agent_id):
            return "self"
        return self.resolve_agent_id(agent_id)

    def reset_runtime_defaults(
        self, agent_id_or_name: str, runtime: str, *, reset_env: bool = False,
    ) -> dict:
        """Reset a deployment back to this runtime's platform defaults.

        Preserve saved environment and secrets unless reset_env is true.
        Atlas rotates its managed key either way. Sending false explicitly
        prevents older servers from silently clearing the saved values.
        """
        agent_id = self._resolve_reset_agent_id(agent_id_or_name)
        reset_data = self._patch(f"{AGENTS_API_PREFIX}/{agent_id}", json={
            "runtime": runtime,
            "launch_config": {},
            "reset_env": reset_env,
        })
        _confirm_runtime_reset(reset_data, agent_id, runtime)
        return {
            "agent": self._hydrate_agent(reset_data),
            "dropped_launch_keys": _dropped_launch_config_keys(reset_data),
        }

    def desktop_url(self, agent_id_or_name: str, *, redirect: str | None = None,
                    resize: str | None = None) -> dict:
        """One-call signed VNC desktop URL for a running agent.

        Requires a running agent with the ``desktop`` route enabled; returns
        ``{"url", "expires_at", "viewport"}`` where ``viewport`` mirrors the
        backend's fixed desktop geometry.
        """
        agent_id = self.resolve_agent_id(agent_id_or_name)
        token = self.refresh_token(agent_id)
        agent = self._get_by_id(agent_id)
        jwt = str(token.get("token") or "").strip()
        if not jwt:
            raise ValueError("Desktop token is missing")
        if not agent.is_running:
            raise RuntimeError("Start the agent to open its desktop")
        base = agent.desktop_url
        if not base:
            raise RuntimeError("Desktop route is not enabled for this agent")
        url = build_browser_desktop_url(base, jwt, **{
            "redirect": redirect if redirect is not None else "vnc_lite.html",
            "resize": resize if resize is not None else "scale",
        })
        viewport = token.get("desktop_viewport")
        return {
            "url": url,
            "expires_at": _parse_dt(token.get("expires_at")),
            "viewport": viewport if isinstance(viewport, dict) else None,
        }

    def get_logs(self, agent_id_or_name: str, *, source: str | None = None,
                 generation: str | None = None, max_bytes: int | None = None,
                 max_lines: int | None = None) -> dict:
        """One bounded display/capture read.

        All-unavailable capture errors retain their metadata: a runner
        snapshot returned inside the error detail raises
        ``AgentCapturedLogsError`` carrying it.
        """
        agent_id = self.resolve_agent_id(agent_id_or_name)
        params: dict[str, Any] = {}
        if source is not None:
            params["source"] = source
        if generation is not None:
            params["generation"] = generation
        if max_bytes is not None:
            params["max_bytes"] = max_bytes
        if max_lines is not None:
            params["max_lines"] = max_lines
        try:
            return self._get(f"{AGENTS_API_PREFIX}/{agent_id}/logs", params=params)
        except APIError as error:
            snapshot = None
            try:
                candidate = json.loads(error.detail) if isinstance(error.detail, str) else None
                if (isinstance(candidate, dict) and candidate.get("transport") == "runner"
                        and isinstance(candidate.get("agent_id"), str)
                        and (candidate.get("logs") is None or isinstance(candidate.get("logs"), str))
                        and (candidate.get("unavailable") is None
                             or isinstance(candidate.get("unavailable"), str))
                        and isinstance(candidate.get("captures"), list)):
                    snapshot = candidate
            except (ValueError, TypeError):
                snapshot = None
            if snapshot is not None:
                raise AgentCapturedLogsError(
                    error.status_code, error.detail, snapshot=snapshot) from error
            raise

    def is_delete_offerable(
        self, agent_id_or_name: str, *, observed_runner: Runner | None = None,
    ) -> bool:
        """Whether an owner DELETE is worth offering for one deployment."""
        return is_agent_delete_offerable(self.get(agent_id_or_name), observed_runner=observed_runner)

    def start_slack_oauth(self, *, relay_base_url: str, token: str | None = None) -> dict:
        """Start the hosted Slack relay's OAuth install flow.

        Returns ``{"authorize_url", "expires_at"}``; the authorization URL is
        empty only when the relay misbehaves, which raises.
        """
        relay_base = _normalize_slack_relay_base_url(relay_base_url)
        auth_token = token or self._api_key
        if not auth_token:
            raise ValueError("Slack OAuth requires an app token")
        with httpx.Client(timeout=30) as client:
            resp = client.get(f"{relay_base}/slack/oauth/start",
                              headers={"Authorization": f"Bearer {auth_token}"})
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        payload = resp.json()
        authorize_url = payload.get("authorize_url")
        if not isinstance(authorize_url, str) or not authorize_url:
            raise ValueError("Slack OAuth start did not return an authorization URL")
        return {"authorize_url": authorize_url,
                "expires_at": payload.get("expires_at")
                if isinstance(payload.get("expires_at"), str) else None}

    def get_slack_install_status(self, *, relay_base_url: str, token: str | None = None) -> dict:
        """Read the hosted Slack relay install state for the caller."""
        relay_base = _normalize_slack_relay_base_url(relay_base_url)
        auth_token = token or self._api_key
        if not auth_token:
            raise ValueError("Slack install status requires an app token")
        with httpx.Client(timeout=30) as client:
            resp = client.get(f"{relay_base}/slack/install",
                              headers={"Authorization": f"Bearer {auth_token}"})
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        payload = resp.json()

        def string_or_none(key: str) -> str | None:
            value = payload.get(key)
            return value if isinstance(value, str) else None

        return {
            "connected": payload.get("connected") is True,
            "team_id": string_or_none("team_id"),
            "team_name": string_or_none("team_name"),
            "bot_user_id": string_or_none("bot_user_id"),
            "installer_user_id": string_or_none("installer_user_id"),
            "updated_at": string_or_none("updated_at"),
        }

    def get_routes(self, agent_id: str) -> AgentRoutes:
        """Return the desired routes and live reconciliation state for an agent."""
        resolved_agent_id = self._routes_target(agent_id)
        data = self._get(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/routes")
        return AgentRoutes.from_dict(data)

    def set_routes(
        self,
        agent_id: str,
        routes: dict[str, AgentRouteConfig],
        *,
        cors: AgentCorsConfig | dict | None | object = _UNSET,
    ) -> AgentRoutes:
        """Atomically replace the complete declarative route map."""
        resolved_agent_id = self._routes_target(agent_id)
        body: dict[str, Any] = {
            "routes": {str(name): _route_config_body(config) for name, config in routes.items()},
        }
        if cors is not _UNSET:
            body["cors"] = None if cors is None else dict(cors)
        data = self._put(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/routes", body)
        return AgentRoutes.from_dict(data)

    def set_route(
        self,
        agent_id: str,
        name: str,
        route: AgentRouteConfig,
    ) -> AgentRoutes:
        """Atomically create or replace one named route."""
        resolved_agent_id = self._routes_target(agent_id)
        body = _route_config_body(route)
        encoded_name = quote(str(name), safe="")
        data = self._put(
            f"{AGENTS_API_PREFIX}/{resolved_agent_id}/routes/{encoded_name}",
            body,
        )
        return AgentRoutes.from_dict(data)

    def remove_route(
        self,
        agent_id: str,
        name: str,
    ) -> AgentRoutes:
        """Atomically remove one named route."""
        resolved_agent_id = self._routes_target(agent_id)
        encoded_name = quote(str(name), safe="")
        path = f"{AGENTS_API_PREFIX}/{resolved_agent_id}/routes/{encoded_name}"
        return AgentRoutes.from_dict(self._delete(path))

    def delete(self, agent_id: str, *, dry_run: bool = False) -> dict:
        """Request durable deletion. A disconnected Runner may keep executing.

        Args:
            agent_id: Agent UUID.
            dry_run: When True, returns the current agent dict with no mutation.

        Returns:
            The Backend's HTTP 200 accepted projection. Local cleanup can
            wait for reconnection and is abandoned if the Runner is removed.
        """
        resolved_agent_id = self.resolve_agent_id(agent_id)
        path = f"{AGENTS_API_PREFIX}/{resolved_agent_id}"
        if dry_run:
            return self._delete(path, json={"dry_run": True})
        return self._delete(path)

    def refresh_token(self, agent_id: str) -> dict:
        """Refresh the access token for an agent.

        Args:
            agent_id: Agent UUID.

        Returns:
            Dict with agent_id, token, expires_at, and launch epoch.
        """
        resolved_agent_id = self.resolve_agent_id(agent_id)
        return self._get(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/token")

    def create_scoped_key(self, agent_id: str, name: str | None = None) -> dict:
        payload = {"name": name} if name is not None else {}
        resolved_agent_id = self.resolve_agent_id(agent_id)
        return self._post(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/keys", json=payload or None)

    def _avatar_audio(self, method: str, agent_id: str, content: bytes | None = None,
                      content_type: str | None = None) -> AgentAvatarAudio:
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", agent_id):
            raise ValueError("Expected a deployment ID")
        response = request_with_retry(
            method, f"{self._api_base}{AGENTS_API_PREFIX}/{agent_id}/avatar-audio",
            headers=self._file_headers(content_type=content_type), timeout=self._timeout,
            follow_redirects=False, **({"content": content} if content is not None else {}),
        )
        data = _handle_response(response, log_details=False)
        if (not isinstance(data, dict) or data.get("id") != agent_id
                or any(k not in data or (data[k] is not None and not isinstance(data[k], str))
                       for k in ("avatar_audio_url", "s3_key"))):
            raise ValueError("Invalid deployment avatar audio response")
        return cast(AgentAvatarAudio, data)

    def get_avatar_audio(self, agent_id: str) -> AgentAvatarAudio:
        """Read metadata without downloading the reference clip."""
        return self._avatar_audio("get", agent_id)

    def upload_avatar_audio(self, agent_id: str, content: bytes, *, content_type: str) -> AgentAvatarAudio:
        """Send the original audio bytes with their explicit media type."""
        return self._avatar_audio("post", agent_id, content, content_type)

    def delete_avatar_audio(self, agent_id: str) -> AgentAvatarAudio:
        return self._avatar_audio("delete", agent_id)

    def upload_profile_image(
        self,
        agent_id: str,
        content: bytes | bytearray | memoryview | str | Path,
        *,
        content_type: str | None = None,
    ) -> dict:
        """Upload an agent avatar/profile image through the deployments API."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        guessed_content_type = content_type
        if isinstance(content, (str, Path)):
            path = Path(content)
            payload = path.read_bytes()
            guessed_content_type = guessed_content_type or mimetypes.guess_type(path.name)[0]
        else:
            payload = bytes(content)

        with httpx.Client(timeout=AGENT_FILE_OPERATION_TIMEOUT_SECONDS) as client:
            resp = client.post(
                f"{self._api_base}{AGENTS_API_PREFIX}/{resolved_agent_id}/profile-image",
                headers=self._file_headers(content_type=guessed_content_type or "image/png"),
                content=payload,
            )
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        return resp.json()

    def delete_profile_image(self, agent_id: str) -> dict:
        """Remove an agent's avatar/profile image through the deployments API."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        return self._delete(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/profile-image")

    def get_account_profile_image(self) -> dict:
        """Return the authenticated account's profile image projection."""
        return self._get("/users/profile-image")

    def upload_account_profile_image(
        self,
        content: bytes | bytearray | memoryview | str | Path,
        *,
        content_type: str | None = None,
    ) -> dict:
        """Upload the authenticated account's profile image."""
        guessed_content_type = content_type
        if isinstance(content, (str, Path)):
            path = Path(content)
            payload = path.read_bytes()
            guessed_content_type = guessed_content_type or mimetypes.guess_type(path.name)[0]
        else:
            payload = bytes(content)

        with httpx.Client(timeout=AGENT_FILE_OPERATION_TIMEOUT_SECONDS) as client:
            resp = client.post(
                f"{self._api_base}/users/profile-image",
                headers=self._file_headers(content_type=guessed_content_type or "image/png"),
                content=payload,
            )
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        return resp.json()

    def delete_account_profile_image(self) -> dict:
        """Remove the authenticated account's profile image."""
        return self._delete("/users/profile-image")

    def web_search(self, query: str, *, count: int = 5, **params: Any) -> dict:
        """Run Brave web search through the HyperClaw agents API proxy.

        Returns the raw Brave-compatible JSON payload. The request uses the
        agent API key as `X-Subscription-Token`; the backend substitutes its
        configured Brave API key upstream.
        """
        search_params: dict[str, Any] = {"q": query, "count": int(count)}
        for key, value in params.items():
            if value is not None:
                search_params[key] = value
        with httpx.Client(timeout=30) as client:
            resp = client.get(
                f"{self._api_base}/brave/res/v1/web/search",
                headers={
                    "Accept": "application/json",
                    "X-Subscription-Token": self._api_key,
                },
                params=search_params,
            )
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        return resp.json()


    @property
    def acp_ws_url(self) -> str:
        """Client-facing ACP session proxy URL derived from the agents WS tunnel URL."""
        return agents_acp_proxy_ws_url(self._agents_ws_url)

    def runtime_paths(self, agent_id: str) -> dict[str, str]:
        """Read authoritative runtime paths without consulting the SDK host."""
        return self._get(f"{AGENTS_API_PREFIX}/{quote(agent_id, safe='')}/runtime-paths")

    async def acp_connect(self, agent_id: str, *, artifact_notices: asyncio.Queue[str] | None = None,
                          **options):
        """Connect through the product proxy. Optional notices are best-effort session IDs."""
        from .acp import ACPClient

        async def default_cwd():
            return (await asyncio.to_thread(self.runtime_paths, agent_id))["cwd"]

        async def session_setup(session_id):
            return (await asyncio.to_thread(
                self.get_session_setup, session_id, agent_id=agent_id,
            )).setup

        parts = urlsplit(self.acp_ws_url)
        query = dict(parse_qsl(parts.query, keep_blank_values=True))
        query["agent_id"] = agent_id
        if artifact_notices is not None:
            query["artifact_notices"] = "1"
            options["artifact_notices"] = artifact_notices
        options.setdefault("token", self._api_key)
        options.setdefault("resolve_default_cwd", default_cwd)
        options.setdefault("resolve_session_setup", session_setup)
        return await ACPClient.connect(urlunsplit(parts._replace(query=urlencode(query))), **options)

    def get_session_setup(self, session_id: str, *, agent_id: str, room: bool = False) -> SessionSetup:
        """Read retained setup for the exact session/agent pair; null means unknown."""
        result = SessionSetup.from_dict(self._room_commands.call(
            "getRoomSetup", sessionId=session_id, query={"agent_id": agent_id},
        ) if room else self._get(
            f"/sessions/{quote(session_id, safe='')}/setup", params={"agent_id": agent_id},
        ))
        if result.session_id != session_id or result.agent_id != agent_id:
            raise ValueError("Session setup response does not match the requested session/agent")
        return result

    def get_room_prompt(self, session_id: str) -> str:
        """Current parent Markdown for the exact child session, including empty text."""
        data = self._room_commands.call("getRoomPrompt", sessionId=_context_session_id(session_id))
        return _room_text(data.get("prompt") if isinstance(data, dict) else None, "prompt")

    def get_room_participants(self, session_id: str) -> RoomParticipants:
        """Current child roster, with the Backend's handles and Room address."""
        return RoomParticipants.from_dict(self._room_commands.call(
            "getRoomParticipants", sessionId=_context_session_id(session_id)))

    def get_session_persona(self, session_id: str) -> PersonaResolution:
        """Resolve the authenticated session participant's current USER and effective SOUL."""
        data = self._get(f"/sessions/{_context_session_id(session_id)}/persona")
        if not isinstance(data, dict) or "persona" not in data:
            raise ValueError("Invalid session persona resolution")
        return _persona_resolution_from_data(data, requested_agent_id=None)

    @staticmethod
    def _artifact_path(session_id: str, artifact_id: str) -> str:
        if any(not value or value in (".", "..") for value in (session_id, artifact_id)):
            raise ValueError("Invalid artifact path segment")
        return f"/sessions/{quote(session_id, safe='')}/artifacts/{quote(artifact_id, safe='')}"

    def get_artifact_revision(self, session_id: str, artifact_id: str,
                              rev: int | None = None) -> ArtifactRevision:
        """Read revision 1 by default, or the exact snapshot when rev is supplied."""
        path = self._artifact_path(session_id, artifact_id)
        if rev is not None:
            if not _positive(rev):
                raise ValueError("Invalid artifact revision")
            path += f"/revisions/{rev}"
        return _revision(self._get(path), session_id, artifact_id, 1 if rev is None else rev)

    def read_artifact_reference(self, session_id: str, text: str) -> ArtifactRevision | None:
        """Recognize only a final-line permalink to this client's session; never fetch input URLs."""
        uri = text.rsplit("\n", 1)[-1]
        prefix = f"{self._api_base}/sessions/{quote(session_id, safe='')}/artifacts/"
        if not self._api_base.startswith("https://") or not uri.startswith(prefix):
            return None
        aid, _, suffix = uri[len(prefix):].partition("/")
        if (suffix != "revisions/1" or not _SESSION_UUID.fullmatch(aid)
                or str(UUID(aid)) != aid):
            return None
        wire = self._get(f"{self._artifact_path(session_id, aid)}/revisions/1")
        try:
            result = _revision(wire, session_id, aid, 1)
        except ValueError:
            return None
        return result if result["uri"] == uri else None

    def resolve_artifact(self, session_id: str, artifact_id: str,
                         request: ArtifactResolutionRequest) -> ArtifactRevision:
        """Submit once. Retain the same request ID and body for an uncertain retry."""
        path = self._artifact_path(session_id, artifact_id)
        body = _resolution(request)
        try:
            wire = self._post(f"{path}/resolutions", json=body)
        except APIError as error:
            # Validation details can echo the answer. Leave the handler before
            # raising so the original response is not kept as exception context.
            status = error.status_code
        else:
            return _revision(wire, session_id, artifact_id, body["rev"], evidence=True)
        raise APIError(status, "Artifact resolution failed")

    def get_room_messages(self, session_id: str, *, cursor: str | None = None, limit: int = 20) -> SessionMessagePage:
        """Read one canonical child history page over product WS."""
        sid = _operation_id(session_id)
        query = {"limit": limit, **({"cursor": cursor} if cursor is not None else {})}
        page = SessionMessagePage.from_dict(self._room_commands.call("getMessages", sessionId=sid, query=query))
        if any(row.session_id != sid for row in page.items):
            raise ValueError("Room message page belongs to another session")
        return page

    def get_session_messages(self, session_id: str, *, cursor: str | None = None, limit: int = 20) -> SessionMessagePage:
        """Canonical history, newest first. Feed next_cursor back unchanged for older rows.

        The target limit may extend chunk/tool dependencies. This is not a
        transaction or gap-free boundary with a live subscription.
        """
        params: dict[str, Any] = {"limit": limit}
        if cursor is not None:
            params["cursor"] = cursor
        return SessionMessagePage.from_dict(self._get(
            f"/sessions/{quote(session_id, safe='')}/messages", params=params,
        ))

    async def open_subagent_observer(
        self, session_id: str, *, login_token: str | None = None,
    ) -> SubagentObserver:
        """Observe one DM with its session credential or an explicit API key or JWT."""
        credential = self._api_key if login_token is None else login_token
        return await SubagentObserver.connect(self._agents_ws_url, session_id, login_token=credential)

    async def subscribe_room_session(
        self, session_id: str, handler: Callable[[RoomSnapshot | None], Any], *,
        refresh_event: asyncio.Event | None = None, stop_event: asyncio.Event | None = None,
        on_ready: Callable[[], Any] | None = None,
        on_room_activity: Callable[[List[dict[str, str]]], Any] | None = None,
        on_goal: Callable[[SessionGoal], Any] | None = None,
        on_room_recent_activity: Callable[[dict[str, Any] | None], Any] | None = None,
        on_room_permission: Callable[[dict[str, Any] | None, Callable[[str | None], Awaitable[None]] | None], Any] | None = None,
        on_typing_channel: Callable[[Callable[[bool], Awaitable[None]] | None], Any] | None = None,
    ) -> None:
        """Observe one Room child. Replace state on each snapshot; clear it on None.

        Set refresh_event on focus or manual refresh. History reconciliation
        has normal read-cursor effects and is bounded: it pages only until it
        meets rows the snapshot already holds, or a fixed page cap. While the
        cap keeps older history unread, snapshots carry incomplete=True. DM
        observation uses subscribe_session.
        """
        from .session_subscription import RoomSync, subscribe_session
        sid = _context_session_id(session_id)
        sync = RoomSync(self, sid, handler, refresh_event)
        await subscribe_session(self._agents_ws_url, self._api_key, sid, None, room_sync=sync,
                                stop_event=stop_event, on_ready=on_ready,
                                on_room_activity=on_room_activity, on_typing_channel=on_typing_channel,
                                on_goal=on_goal, on_room_recent_activity=on_room_recent_activity,
                                on_room_permission=on_room_permission)

    async def subscribe_session(
        self, session_id: str, handler: Callable[[SessionMessageEvent], Any], *,
        stop_event: asyncio.Event | None = None, on_ready: Callable[[], Any] | None = None,
        on_room_activity: Callable[[list[dict[str, str]]], Any] | None = None,
        on_goal: Callable[[SessionGoal], Any] | None = None,
        on_room_recent_activity: Callable[[dict[str, Any] | None], Any] | None = None,
        on_room_permission: Callable[[dict[str, Any] | None, Callable[[str | None], Awaitable[None]] | None], Any] | None = None,
        on_typing_channel: Callable[[Callable[[bool], Awaitable[None]] | None], Any] | None = None,
    ) -> None:
        """Observe canonical messages until stopped/cancelled. Reconnects resubscribe.

        on_ready runs after each subscribe ACK; no replay/gap-free guarantee.
        on_room_recent_activity receives decisions and turn completions, or None on loss.
        on_room_activity replaces transient actors; on_typing_channel receives
        an async send(active) function for this registration, or None on loss.
        on_room_permission receives a private offer and async reply(option_id),
        a withdrawal with no reply, or (None, None) on registration loss.
        Protocol, subscription and callback failures propagate to the caller.
        """
        from .session_subscription import subscribe_session
        # Match the canonical UUID identity used in backend observer events.
        # Opaque references retain their existing server-validation behavior.
        if _SESSION_UUID.fullmatch(session_id):
            session_id = str(UUID(session_id))
        await subscribe_session(self._agents_ws_url, self._api_key, session_id, handler,
                                stop_event=stop_event, on_ready=on_ready,
                                on_room_activity=on_room_activity, on_typing_channel=on_typing_channel,
                                on_goal=on_goal, on_room_recent_activity=on_room_recent_activity,
                                on_room_permission=on_room_permission)

    def get_room_session_goal(self, session_id: str) -> SessionGoal:
        return _room_goal(session_id, self._room_commands.call("getSessionGoal", sessionId=session_id))

    def get_session_goal(self, session_id: str) -> SessionGoal:
        """Read on selection and on each subscription acknowledgement."""
        return SessionGoal.from_dict(self._get(f"/sessions/{quote(session_id, safe='')}/goal"))

    @staticmethod
    def _goal_body(session_id, goal, active, expected):
        body = {"goal": goal, "goal_active": goal is not None if active is None else active}
        if expected is not None:
            if expected.session_id != session_id:
                raise ValueError("Goal belongs to another conversation")
            body["expected"] = {"goal": expected.goal, "goal_active": expected.goal_active}
        return body

    def set_room_session_goal(self, session_id: str, goal: str | dict[str, Any] | None,
                              *, active: bool | None = None, expected: SessionGoal | None = None) -> SessionGoal:
        body = self._goal_body(session_id, goal, active, expected)
        return _room_goal(session_id, self._room_commands.call(
            "setSessionGoal", sessionId=session_id, body=body), body)

    def set_session_goal(self, session_id: str, goal: str | dict[str, Any] | None,
                         *, active: bool | None = None, expected: SessionGoal | None = None) -> SessionGoal:
        """Pass the last read state as expected for conditional pause, resume or clear."""
        body = self._goal_body(session_id, goal, active, expected)
        return SessionGoal.from_dict(self._put(f"/sessions/{quote(session_id, safe='')}/goal", body))

    def get_room_session_detail(self, session_id: str) -> SessionRecord:
        return _room_detail(session_id, self._room_commands.call("getSession", sessionId=session_id), detail=True)

    def rename_room_session(self, session_id: str, title: str | None) -> SessionRecord:
        return _room_detail(session_id, self._room_commands.call(
            "renameSession", sessionId=session_id, body={"title": title}), title=title)

    def get_session(self, platform_session_id: str) -> SessionRecord:
        """Read stored metadata by platform session ID, never a runtime/leg ID.

        Uses the existing user/runtime-key participation scope. Does not connect
        to the runtime or bind participants. The backend advances the caller's
        user read receipt to the session head on a best-effort basis.
        """
        return SessionRecord.from_dict(
            self._get(f"/sessions/{quote(platform_session_id, safe='')}")
        )

    def rename_session(self, platform_session_id: str, title: str | None) -> SessionRecord:
        """Rename one conversation by platform session ID. None clears its label."""
        return self.update_session(platform_session_id, title=title)

    def update_session(
        self, platform_session_id: str, *, title: str | None | object = _UNSET,
        mode: str | object = _UNSET, meta: dict[str, Any] | object = _UNSET,
    ) -> SessionRecord:
        """Update stored fields. Omission preserves; meta merges top-level keys.

        Null meta values delete keys, nested values replace. Whole-meta null is
        rejected by the server; stored compact UTF-8 JSON is limited to 16 KiB.
        """
        body = {key: value for key, value in {"title": title, "mode": mode, "meta": meta}.items()
                if value is not _UNSET}
        return SessionRecord.from_dict(
            self._patch(f"/sessions/{quote(platform_session_id, safe='')}", json=body)
        )

    def list_sessions(
        self, *, agent_id: str | None = None, cursor: str | None = None, limit: int = 50,
    ) -> SessionPage:
        """Caller-scoped REST catalog, including nullable creation source.

        Feed next_cursor back unchanged. Service-key auth is not a user reader;
        this endpoint requires the existing user/runtime-key read scope.
        """
        params: dict[str, Any] = {"limit": limit}
        if agent_id is not None:
            params["agent_id"] = agent_id
        if cursor is not None:
            params["cursor"] = cursor
        return SessionPage.from_dict(self._get("/sessions", params=params))

    def list_room_participants(self, room_id: str) -> RoomAccessRoster:
        """List current parent membership as a Room owner or admin."""
        rid = _context_session_id(room_id)
        return RoomAccessRoster.from_wire(self._room_commands.call("listRoomParticipants", roomId=rid), room_id=rid)

    def list_room_session_participants(self, session_id: str) -> RoomAccessRoster:
        """List current access to one conversation, including observation-only grants."""
        sid = _context_session_id(session_id)
        return RoomAccessRoster.from_wire(self._room_commands.call(
            "listRoomSessionParticipants", sessionId=sid), session_id=sid)

    def list_grants(self, resource: Literal["rooms", "room_sessions", "sessions"], resource_id: str,
                    cursor: str | None = None) -> list[GrantPeriod]:
        query = {"cursor": cursor} if cursor else {}
        if resource == "rooms":
            return [_room_grant(row, resource, resource_id) for row in
                    self._room_commands.call("listRoomGrants", roomId=resource_id, query=query)]
        if resource == "room_sessions":
            return [_room_grant(row, resource, resource_id) for row in
                    self._room_commands.call("listSessionGrants", sessionId=resource_id, query=query)]
        if resource != "sessions":
            raise ValueError("Unknown grant resource")
        return self._get(f"/sessions/{quote(resource_id, safe='')}/grants", params=query)

    def issue_member(self, resource: Literal["rooms", "room_sessions", "sessions"], resource_id: str, grant_id: str,
                     *, subject_type: Literal["user", "agent"], subject_id: str,
                     member_grant_id: str | None = None,
                     role: Literal["member", "admin"] | None = None) -> GrantPeriod:
        """Reuse grant_id on retry. Pass the current Room grant ID for role changes and child
        access. The returned member_grant_id can refer to the original admission.
        """
        if resource not in ("rooms", "room_sessions", "sessions"):
            raise ValueError("Unknown grant resource")
        if role not in (None, "member", "admin"):
            raise ValueError("Grant role must be member or admin")
        if resource == "rooms" and subject_type == "user":
            if role is None:
                raise ValueError("Use invite_room_member for people")
            if not (member_grant_id or "").strip():
                raise ValueError("Room role changes require the current member grant ID")
        elif role == "admin":
            raise ValueError("A room admin appointment requires a human room member")
        body = {"subject_type": subject_type, "subject_id": subject_id,
                "member_grant_id": member_grant_id, **({"role": role} if role else {})}
        if resource == "rooms":
            return _room_grant(self._room_commands.call("issueRoomMember", roomId=resource_id,
                               grantId=grant_id, body=body), resource, resource_id, grant_id, body)
        if resource == "room_sessions":
            return _room_grant(self._room_commands.call("issueSessionMember", sessionId=resource_id,
                               grantId=grant_id, body=body), resource, resource_id, grant_id, body)
        return self._post(f"/sessions/{quote(resource_id, safe='')}/grants/{quote(grant_id, safe='')}", json=body)

    def revoke_member(self, resource: Literal["rooms", "room_sessions", "sessions"], resource_id: str,
                      grant_id: str) -> GrantPeriod:
        if resource == "rooms":
            return _room_grant(self._room_commands.call("revokeRoomMember", roomId=resource_id,
                               grantId=grant_id), resource, resource_id, grant_id)
        if resource == "room_sessions":
            return _room_grant(self._room_commands.call("revokeSessionMember", sessionId=resource_id,
                               grantId=grant_id), resource, resource_id, grant_id)
        if resource != "sessions":
            raise ValueError("Unknown grant resource")
        return self._post(f"/sessions/{quote(resource_id, safe='')}/grants/{quote(grant_id, safe='')}/revoke")

    def create_room(
        self,
        agents: Sequence[str] = (),
        *,
        title: str | None = None,
        prompt: str = cast(str, _UNSET),
        purpose: str = cast(str, _UNSET),
        style: str = cast(str, _UNSET),
        rules: Sequence[str] | None = cast(Sequence[str], _UNSET),
        token_limit: int | None = None,
        agent_turn_limit: int | None = None,
        first_message: str | None = None,
    ) -> RoomCreated:
        """Create an explicit multiparty room (docs/MULTIPARTY.md).

        ``agents`` are agent UUID strings the authenticated owner is authorized
        to use; the backend validates the roster, brief, and both policy knobs.
        The receipt reports configured parent limits (None when omitted). If
        ``session_id`` is not None, ``get_room_session_budgets(session_id)`` reports
        effective limits: session override, then parent, then platform default.
        Supply ``prompt`` for exact parent Markdown instead of purpose/style/rules.
        """
        extra = {"firstMessage": first_message} if first_message is not None else {}
        body = _room_settings(title=title, agents=[str(agent) for agent in agents], prompt=prompt,
                              purpose=purpose, style=style, rules=[] if rules is None else rules,
                              token_limit=token_limit, agent_turn_limit=agent_turn_limit, **extra)
        if prompt is _UNSET:
            body.setdefault("purpose", "")
            body.setdefault("style", "")
            body.setdefault("rules", [])
        return cast(RoomCreated, _room_brief_from_wire(self._room_commands.call("createRoom", body=body)))

    def get_room(self, room_id: str) -> RoomParent:
        return _room_parent(room_id, self._room_commands.call("getRoom", roomId=room_id))

    def get_room_session_budgets(self, session_id: str) -> SessionBudgets:
        return self._room_commands.call("getSessionBudgets", sessionId=session_id)

    def update_room_session_budgets(self, session_id: str, *, agent_turn_limit: int | None | object = _UNSET,
                                    token_limit: int | None | object = _UNSET) -> SessionBudgets:
        fields = {"agent_turn_limit": agent_turn_limit, "token_limit": token_limit}
        return self._room_commands.call("updateSessionBudgets", sessionId=session_id,
                                        body={k: v for k, v in fields.items() if v is not _UNSET})

    def get_session_budgets(self, session_id: str) -> SessionBudgets:
        return self._get(f"/sessions/{quote(session_id, safe='')}/budgets")

    def update_session_budgets(self, session_id: str, *, agent_turn_limit: int | None | object = _UNSET,
                               token_limit: int | None | object = _UNSET) -> SessionBudgets:
        return self._patch(f"/sessions/{quote(session_id, safe='')}/budgets", json={k:v for k,v in
            {"agent_turn_limit":agent_turn_limit,"token_limit":token_limit}.items() if v is not _UNSET})

    def list_rooms(self, cursor: str | None = None) -> RoomPage:
        page = self._room_commands.call("listRooms", query={"cursor": cursor} if cursor else {})
        return {**page, "items": [cast(RoomParent, _room_brief_from_wire(row)) for row in page["items"]]}

    def list_room_sessions(self, room_id: str, cursor: str | None = None) -> ChildPage:
        return self._room_commands.call("listRoomSessions", roomId=room_id, query={"cursor": cursor} if cursor else {})

    def create_room_session(self, room_id: str, agents: Sequence[str], *, title: str | None = None,
                            purpose: str = cast(str, _UNSET), style: str = cast(str, _UNSET),
                            rules: Sequence[str] = cast(Sequence[str], _UNSET),
                            token_limit: int | None = None, agent_turn_limit: int | None = None,
                            first_message: str | None = None) -> RoomChild:
        extra = {"firstMessage": first_message} if first_message is not None else {}
        body = _room_settings(agents=list(agents), title=title, purpose=purpose, style=style,
                              rules=rules, token_limit=token_limit, agent_turn_limit=agent_turn_limit, **extra)
        row = self._room_commands.call("createRoomSession", roomId=room_id, body=body)
        child = TypeAdapter(RoomChild).validate_python(row, strict=True)
        if (_context_session_id(child["room_id"]) != _context_session_id(room_id)
                or _context_session_id(child["id"]) == _context_session_id(room_id)
                or row.get("has_access") is not True or child["title"] != ((title or "").strip() or None)
                or child["token_limit"] != token_limit or child["agent_turn_limit"] != agent_turn_limit):
            raise ValueError("Invalid Room child result")
        return child

    def get_room_session(self, session_id: str) -> RoomRecord:
        record = RoomRecord.from_dict(self._room_commands.call("getRoomSession", sessionId=session_id))
        if record.id != record.session_id or record.session_id != _context_session_id(session_id):
            raise ValueError("Invalid Room session identity")
        return record

    def _resolve_room_child_agent(self, room_session_id: str, agent_id: str | None) -> str:
        """Pick the bound agent leg of a room child that owns the managed lane.

        The room view's roster lists exactly the legs with native bindings; the
        managed ACP lane is per-agent, so ``acp_connect`` needs one of them.
        A single-leg child resolves implicitly; a multi-agent child must name
        its leg, never a silent first-agent policy.
        """
        legs = [leg.agent_id for leg in self.get_room_session(room_session_id).agents]
        if agent_id is not None:
            if agent_id not in legs:
                raise ValueError(f"Agent {agent_id!r} is not a bound leg of room session {room_session_id!r}")
            return agent_id
        if len(legs) == 1:
            return legs[0]
        if not legs:
            raise ValueError(f"Room session {room_session_id!r} has no bound agent legs")
        raise ValueError(f"Room session {room_session_id!r} has {len(legs)} agent legs; pass agent_id to pick one")

    async def _room_acp(self, leg: str):
        async def resolve(session_id):
            return (await asyncio.to_thread(self.get_session_setup, session_id, agent_id=leg, room=True)).setup

        return await self.acp_connect(leg, resolve_session_setup=resolve)

    async def resume_room_session(self, room_session_id: str, *, agent_id: str | None = None) -> dict:
        """Resume a room child's session to hydrate its live config catalog.

        Composes the existing primitives: resolve the child's bound agent leg
        over the Room command connection, connect the managed lane with
        :meth:`acp_connect`, and resume the child's platform session id —
        the model selector's connect+resume. Returns the native
        ``session/resume`` response, whose ``configOptions`` is the live
        catalog. A room child's turns belong to the room path alone, so this
        never issues ``session/prompt``, ``session/close`` or
        ``session/cancel``.
        """
        leg = await asyncio.to_thread(self._resolve_room_child_agent, room_session_id, agent_id)
        async with await self._room_acp(leg) as client:
            return await client.resume_session(room_session_id)

    async def set_room_model(self, room_session_id: str, model_id: str,
                             *, agent_id: str | None = None) -> list[dict]:
        """Set a model config option on a room child's session. Returns the full current catalog.

        The lane requires an attached session, so the child is resumed first
        to hydrate the live catalog; the model option is the catalog entry
        with ``category == "model"`` and its advertised ``id`` is the
        ``configId`` sent to ``session/set_config_option``. The return value
        is the native response's full ``configOptions``, not just the model
        slice. Wire refusals — including the backend's ``-32602`` room
        guards — propagate as :class:`~hypercli.acp.ACPRequestError`.
        """
        leg = await asyncio.to_thread(self._resolve_room_child_agent, room_session_id, agent_id)
        from .acp import ACPUnavailableError
        async with await self._room_acp(leg) as client:
            await client.resume_session(room_session_id)
            option = next((entry for entry in client.session_config_options(room_session_id)
                           if isinstance(entry, dict) and entry.get("category") == "model"), None)
            if option is None:
                raise ACPUnavailableError("session/set_config_option",
                                          "The room child's live config catalog has no model option")
            result = await client.set_config_option(room_session_id, option["id"], model_id)
            return list(result["configOptions"])

    async def get_room_model(self, room_session_id: str, *, agent_id: str | None = None) -> str | None:
        """Get the current native-confirmed model for a room child (from native_config).

        Reads the session detail over product WS — the platform's record of what
        the native runtime has confirmed — and returns the model option's
        current value for the child's bound leg. ``None`` means no native
        model confirmation exists yet (no binding, no catalog, or no model
        entry); it is never a guess from the live catalog. A malformed
        ``native_config`` envelope raises :class:`TypeError` — a platform
        contract change cannot masquerade as "no native confirmation"
        (the same loud failure as the ts SDK's nativeConfigFromWire).
        """
        leg = await asyncio.to_thread(self._resolve_room_child_agent, room_session_id, agent_id)
        record = await asyncio.to_thread(self.get_room_session_detail, room_session_id)
        for participant in record.participants:
            if participant.get("kind") != "agent" or participant.get("participant_id") != leg:
                continue
            config = participant.get("native_config")
            if config is None:
                return None
            if not isinstance(config, dict):
                raise TypeError("Invalid native session config")
            options = config.get("configOptions")
            if options is not None and not isinstance(options, list):
                raise TypeError("Invalid native session config")
            modes = config.get("modes")
            if modes is not None and not isinstance(modes, dict):
                raise TypeError("Invalid native session config")
            for option in options or []:
                if isinstance(option, dict) and option.get("category") == "model":
                    value = option.get("currentValue")
                    return value if isinstance(value, str) else None
            return None
        return None

    def rename_room(self, room_id: str, title: str | None) -> RoomParent:
        """Rename the parent room. None clears its label."""
        return self.update_room(room_id, title=title)

    def update_room(
        self, room_id: str, *, title: str | object = _UNSET, purpose: str | object = _UNSET,
        style: str | object = _UNSET, rules: Sequence[str] | object = _UNSET,
        token_limit: int | object = _UNSET, agent_turn_limit: int | object = _UNSET,
        status: str | object = _UNSET, prompt: str = cast(str, _UNSET),
    ) -> RoomParent:
        """Owner-edit a room brief, policy knobs, or status.

        Omit ``prompt`` to preserve Markdown or pass ``""`` to clear it.
        Supplied ``None`` clears legacy brief text,
        and restores a policy knob's product default; ``status`` accepts
        ``live`` or ``archived``. Policy changes take effect at the next
        authenticated-human-message epoch.
        """
        body = _room_settings(patch=True, prompt=prompt, title=title, purpose=purpose, style=style,
                              rules=rules, token_limit=token_limit, agent_turn_limit=agent_turn_limit, status=status)
        row = self._room_commands.call("updateRoom", roomId=room_id, body=body)
        return _room_parent(room_id, row, body)

    def delete_room(self, room_id: str) -> RoomParent:
        """Owner-delete a room: a terminal tombstone with retained history.

        The room becomes status ``deleted`` (never removed); retained child
        history stays readable while new admission, edits and budget writes
        refuse. Idempotent: a repeat call returns the same receipt.
        """
        room_id = _operation_id(room_id)
        row = TypeAdapter(RoomParent).validate_python(
            self._room_commands.call("deleteRoom", roomId=room_id), strict=True)
        if (row["id"] != room_id or row["status"] != "deleted" or row.get("viewer_role", "owner") != "owner"
                or not row["created_at"].strip() or any(limit is not None and limit < 0 for limit in
                                                       (row["token_limit"], row["agent_turn_limit"]))):
            raise ValueError("Invalid room deletion receipt")
        return cast(RoomParent, _room_brief_from_wire(row))

    def create_room_message(
        self, session_id: str, body: str, *, reply_to: str | None = None, message_id: str | None = None,
        mentions: Sequence[str] | None = None, attachment_ids: Sequence[str] | None = None,
    ) -> RoomMessage:
        """Commit one authenticated human message; fanout stays backend-owned.

        The response carries the canonical message identity, its epoch, and
        the backend's per-agent delivery map. Automatic agent turns are not
        awaited or relayed here. ``mentions`` name agent ids and
        ``attachment_ids`` reference room attachments; neither is sent unless
        non-empty.
        """
        if message_id is None:
            message_id = str(uuid4())
        if not isinstance(message_id, str) or not _SESSION_UUID.fullmatch(message_id):
            raise ValueError("Expected a message UUID")
        payload: dict[str, Any] = {"body": body, "message_id": message_id}
        if reply_to is not None:
            payload["reply_to"] = reply_to
        if mentions:
            payload["mentions"] = [str(agent) for agent in mentions]
        if attachment_ids:
            payload["attachment_ids"] = [str(attachment) for attachment in attachment_ids]
        try:
            receipt = self._room_commands.call("createRoomMessage", sessionId=session_id, body=payload)
        except APIError as exc:
            if exc.status_code >= 500 or exc.status_code < 400:
                # Preserve status and detail while making an explicit retry possible.
                exc.method = f"createRoomMessage {message_id}"
            raise
        except ConnectionError as exc:
            raise ConnectionError(f"Outcome unknown for Room message {message_id}") from exc
        try:
            message = RoomMessage.from_dict(receipt)
            if (not message.message_id.strip()
                    or (message.session_id != session_id and UUID(message.session_id) != UUID(session_id))
                    or UUID(message.message_id) != UUID(message_id)):
                raise ValueError("Receipt identity mismatch")
        except ValueError as exc:
            raise ValueError(f"Outcome unknown: invalid room message receipt for {message_id}") from exc
        return message

    def add_room_reaction(self, session_id: str, message_id: str, emoji: str) -> RoomReaction:
        """Add the caller's reaction over product WS.

        The reply carries the message's refreshed session-style reaction
        metadata snapshot.
        """
        receipt = self._room_commands.call("addRoomReaction", sessionId=session_id, messageId=message_id,
                                           body={"emoji": emoji})
        return self._reaction_receipt(receipt, message_id)

    def remove_room_reaction(self, session_id: str, message_id: str, emoji: str) -> RoomReaction:
        """Remove the caller's reaction over product WS."""
        receipt = self._room_commands.call("removeRoomReaction", sessionId=session_id, messageId=message_id,
                                           query={"emoji": emoji})
        return self._reaction_receipt(receipt, message_id)

    @staticmethod
    def _reaction_receipt(receipt, message_id):
        reaction = RoomReaction.from_dict(receipt)
        if reaction.message_id != message_id:
            raise ValueError("Invalid Room reaction message identity")
        return reaction

    def enroll_room_member(self, room_id: str, *, email: str | None = None,
                           user_id: str | None = None) -> dict[str, Any]:
        """Look up an existing effective membership. Does not grant access."""
        rid = invitation_uuid(room_id)
        if (email is None) == (user_id is None):
            raise ValueError("Provide exactly one of email or user_id")
        body = {"email": email.strip()} if email is not None else {"user_id": invitation_uuid(user_id)}
        row = self._room_commands.call("enrollRoomMember", roomId=rid, body=body)
        if (row.get("room_id") != rid or type(row.get("email_sent")) is not bool
                or (user_id is not None and row.get("subject_id") != body["user_id"])):
            raise ValueError("Invalid Room membership receipt")
        return {"room_id": rid, "subject_id": invitation_uuid(row.get("subject_id")),
                "member_grant_id": invitation_uuid(row.get("member_grant_id")), "email_sent": row["email_sent"]}

    def invite_room_member(self, room_id: str, *, email: str | None = None, user_id: str | None = None,
                           session_ids: Sequence[str] = ()) -> RoomInvitation:
        """Create a pending invitation for one existing account, without granting access."""
        room_id = invitation_uuid(room_id)
        if (email is None) == (user_id is None):
            raise ValueError("Provide exactly one of email or user_id")
        if email is not None and (not isinstance(email, str) or not email.strip()):
            raise ValueError("Expected a nonblank email")
        if not isinstance(session_ids, Sequence) or isinstance(session_ids, (str, bytes)):
            raise ValueError("Expected a sequence of session UUIDs")
        target = {"email": email.strip()} if email is not None else {"user_id": invitation_uuid(user_id)}
        selected = [invitation_uuid(sid) for sid in session_ids]
        if len(set(selected)) != len(selected):
            raise ValueError("Duplicate room invitation session")
        body = {**target, "session_ids": selected}
        return invitation_receipt(self._room_commands.call("inviteRoomMember", roomId=room_id, body=body),
                                  room_id=room_id, status="pending", selected=selected)

    def list_room_invitations(self, room_id: str) -> RoomInvitationList:
        room_id = invitation_uuid(room_id)
        return invitation_list(self._room_commands.call("listRoomInvitations", roomId=room_id), room_id)

    def list_my_room_invitations(self) -> RoomInvitationList:
        return invitation_list(self._room_commands.call("listMyRoomInvitations"))

    def get_room_invitation(self, invitation_id: str) -> RoomInvitation:
        invitation_id = invitation_uuid(invitation_id)
        return invitation_receipt(self._room_commands.call("getRoomInvitation", invitationId=invitation_id),
                                  invitation_id=invitation_id)

    def accept_room_invitation(self, invitation_id: str) -> RoomInvitation:
        """Explicitly accept as the invited account: its login, or its own non-runtime
        key with ``agents:*`` or ``*:*`` access."""
        invitation_id = invitation_uuid(invitation_id)
        return invitation_receipt(self._room_commands.call("acceptRoomInvitation", invitationId=invitation_id),
                                  invitation_id=invitation_id, status="accepted")

    def decline_room_invitation(self, invitation_id: str) -> RoomInvitation:
        """Explicitly decline as the invited account; the same caller rule as accept."""
        invitation_id = invitation_uuid(invitation_id)
        return invitation_receipt(self._room_commands.call("declineRoomInvitation", invitationId=invitation_id),
                                  invitation_id=invitation_id, status="declined")

    def cancel_room_invitation(self, room_id: str, invitation_id: str) -> RoomInvitation:
        room_id, invitation_id = invitation_uuid(room_id), invitation_uuid(invitation_id)
        return invitation_receipt(self._room_commands.call("cancelRoomInvitation", roomId=room_id, invitationId=invitation_id),
                                  room_id=room_id, invitation_id=invitation_id, status="cancelled")

    def resend_room_invitation(self, room_id: str, invitation_id: str) -> RoomInvitation:
        room_id, invitation_id = invitation_uuid(room_id), invitation_uuid(invitation_id)
        return invitation_receipt(self._room_commands.call("resendRoomInvitation", roomId=room_id, invitationId=invitation_id),
                                  room_id=room_id, invitation_id=invitation_id, status="pending")

    def add_room_agent(self, session_id: str, agent_id: str) -> RoomAgentReceipt:
        """Add your agent to a child as a chat participant."""
        session_id = _context_session_id(session_id)
        if not isinstance(agent_id, str) or not _SESSION_UUID.fullmatch(agent_id):
            raise ValueError("Invalid agent UUID")
        agent_id = str(UUID(agent_id))
        row = self._room_commands.call("addRoomAgent", sessionId=session_id, body={"agent_id": agent_id})
        if (not isinstance(row, dict) or row.get("session_id") != session_id or row.get("agent_id") != agent_id
                or any(not isinstance(row.get(key), str) or not _SESSION_UUID.fullmatch(row[key])
                       for key in ("member_grant_id", "grant_id"))):
            raise ValueError("Invalid room agent receipt")
        return cast(RoomAgentReceipt, row)

    def _add_room_participant(self, session_id: str, payload: dict[str, str],
                              member_grant_id: str | None) -> RoomRecord | UnjoinedChild:
        if member_grant_id is not None:
            if not member_grant_id.strip():
                raise ValueError("Expected a member grant ID")
            payload["member_grant_id"] = member_grant_id
        row = self._room_commands.call("addRoomParticipant", sessionId=session_id, body=payload)
        if isinstance(row, dict) and row.get("has_access") is False:
            def identity(value: str) -> str:
                return str(UUID(value)) if _SESSION_UUID.fullmatch(value) else value

            child = identity(session_id)
            if (not isinstance(row.get("id"), str) or identity(row["id"]) != child
                    or not isinstance(row.get("room_id"), str) or not row["room_id"].strip()
                    or identity(row["room_id"]) == child
                    or "title" not in row or not isinstance(row["title"], (str, type(None)))):
                raise ValueError("Invalid participant receipt")
            return {"id": child, "room_id": row["room_id"], "title": row["title"], "has_access": False}
        return RoomRecord.from_dict(row)

    def add_participant(self, session_id: str, user_id: str, *,
                        member_grant_id: str | None = None) -> RoomRecord | UnjoinedChild:
        """Grant one current parent member access to this child session only.

        Pass the current ``member_grant_id`` to require that
        exact membership period.
        """
        return self._add_room_participant(session_id, {"user_id": user_id}, member_grant_id)

    def add_participant_by_email(self, session_id: str, email: str, *,
                                 member_grant_id: str | None = None) -> RoomRecord | UnjoinedChild:
        """Add one parent member to this child session by account email.

        The address must resolve to exactly one existing account; anything
        else gets the backend's 404 ``room_person_not_added`` and no
        invitation is sent. The caller must be the room owner or an admin; agent runtime
        keys are refused.
        """
        return self._add_room_participant(session_id, {"email": email.strip()}, member_grant_id)

    def upload_room_attachment(self, session_id: str, data: bytes, name: str, mime_type: str) -> RoomAttachment:
        """Upload one room attachment: raw octet-stream bytes in, identity and
        the backend-owned per-agent delivery report out. Delivery is not awaited."""
        check_upload_size(len(data), RUNNER_FILE_MAX_BYTES, "Room")
        path = (f"/sessions/{quote(session_id, safe='')}/room/attachments"
                f"?name={quote(name, safe='')}&mime_type={quote(mime_type, safe='')}")
        headers = {"Authorization": f"Bearer {self._api_key}", "Content-Type": "application/octet-stream"}
        with httpx.Client(timeout=self._timeout) as client:
            resp = client.post(f"{self._api_base}{path}", headers=headers, content=data)
        if resp.status_code >= 400:
            try:
                detail = resp.json().get("detail", resp.text)
            except Exception:
                detail = resp.text
            raise APIError(resp.status_code, detail)
        return RoomAttachment.from_dict(resp.json())

    def get_messages_around(self, session_id: str, seq: int, *, radius: int | None = None) -> SessionMessagesWindow:
        """One ascending window of durable messages around ``seq``.

        For landing a search jump on history the caller has not loaded.
        Never advances the read receipt.
        """
        params: dict[str, Any] = {"seq": seq}
        if radius is not None:
            params["radius"] = radius
        return SessionMessagesWindow.from_dict(
            self._get(f"/sessions/{quote(session_id, safe='')}/messages/around", params=params),
            requested_session_id=session_id, requested_seq=seq,
        )

    def search_transcript(self, query: str, *, session_id: str | None = None,
                          cursor: str | None = None, limit: int | None = None) -> SessionTranscriptPage:
        """Full-text search over durable transcript payloads.

        Read-only; no read-receipt effect. Feed ``next_cursor`` back to walk
        further results.
        """
        params: dict[str, Any] = {"q": query}
        if session_id is not None:
            params["session_id"] = session_id
        if cursor is not None:
            params["cursor"] = cursor
        if limit is not None:
            params["limit"] = limit
        return SessionTranscriptPage.from_dict(self._get("/sessions/search", params=params))

    def _session_operation(self, method: str, path: str, *, params=None, accepted=False) -> Any:
        headers = self._headers.copy()
        if method == "GET":
            headers["Cache-Control"] = "no-store"
        with httpx.Client(timeout=self._timeout, follow_redirects=False) as client:
            response = client.request(method, f"{self._api_base}{path}", headers=headers, params=params)
        if not response.is_success:
            try:
                detail = response.json().get("detail", response.text)
            except (ValueError, AttributeError):
                detail = response.text
            raise APIError(response.status_code, detail, response_text=response.text)
        if accepted:
            if response.status_code != 202 or response.content:
                raise ValueError("Expected empty HTTP 202")
            return None
        if response.status_code != 200:
            raise ValueError("Expected HTTP 200")
        return response.json()

    def resubmit_session_message(self, session_id: str, seq: int, *, agent_id: str | None = None) -> SessionMessageResubmit:
        """Explicitly requeue a stored user input on the selected leg."""
        session_id = _operation_id(session_id)
        if not _positive(seq):
            raise ValueError("Invalid message sequence")
        params = None if agent_id is None else {"agent_id": _operation_id(agent_id)}
        data = self._session_operation("POST", f"/sessions/{quote(session_id, safe='')}/messages/{seq}/resubmit",
                                       params=params)
        row = TypeAdapter(SessionMessageResubmit).validate_python(data, strict=True)
        if row["session_id"] != session_id or row["seq"] != seq:
            raise ValueError("Invalid resubmit receipt")
        return row

    def delete_room_session(self, session_id: str) -> SessionDeleted:
        sid = _context_session_id(session_id)
        return self._deleted_session(sid, self._room_commands.call("deleteSession", sessionId=sid))

    def delete_session(self, session_id: str) -> SessionDeleted:
        """Delete one platform conversation, leaving its parent and siblings intact."""
        sid = _context_session_id(session_id)
        data = self._session_operation("DELETE", f"/sessions/{sid}")
        return self._deleted_session(sid, data)

    @staticmethod
    def _deleted_session(sid, data) -> SessionDeleted:
        row = TypeAdapter(SessionDeleted).validate_python(data, strict=True)
        room = row["room_id"]
        if (len(data) != 4 or row["id"] != sid or room == sid
                or (room is not None and _context_session_id(room) != room)
                or not re.fullmatch(
                    r"\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?"
                    r"(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)",
                    row["deleted_at"], re.ASCII,
                )):
            raise ValueError("Invalid session deletion receipt")
        # Check calendar and clock independently of Python 3.10's fractional precision limits.
        datetime.fromisoformat(row["deleted_at"][:19])
        return row

    def request_session_import(self, session_id: str) -> None:
        """Request background reconciliation. Acceptance does not imply completion."""
        self._session_operation("POST", f"/sessions/{quote(_operation_id(session_id), safe='')}/import", accepted=True)

    def get_room_events(self, session_id: str) -> list[RoomEvent]:
        """Read the selected child session's ordered room evidence."""
        data = self._room_commands.call("getRoomEvents", sessionId=_operation_id(session_id))
        return self._room_events(data)

    @staticmethod
    def _room_events(data) -> List[RoomEvent]:
        from .session_subscription import _valid_timestamp

        events = TypeAdapter(list[RoomEvent]).validate_python(data, strict=True)
        if (any(event["seq"] < 1 or not _valid_timestamp(event["created_at"]) for event in events)
                or any(a["seq"] >= b["seq"] for a, b in zip(events, events[1:]))):
            raise ValueError("Invalid room event")
        return events

    def get_session_prompt_capabilities(self, session_id: str, agent_id: str) -> SessionPromptCapabilities:
        """Return current selected-leg evidence, preserving absent and false native flags."""
        session_id, agent_id = _operation_id(session_id), _operation_id(agent_id)
        data = self._session_operation("GET", f"/sessions/{quote(session_id, safe='')}/capabilities",
                                       params={"agent_id": agent_id})
        row = TypeAdapter(SessionPromptCapabilities).validate_python(data, strict=True)
        caps = row["prompt_capabilities"]
        if (row["session_id"] != session_id or row["agent_id"] != agent_id or
                (caps is not None and (row["status"] == "unknown" or any(
                    key in caps and not isinstance(caps[key], bool) for key in ("image", "audio", "embeddedContext"))))):
            raise ValueError("Invalid session prompt capabilities")
        return row

    def get_discovery_status(self, agent_id: str) -> dict:
        """Read native catalog discovery evidence for one agent."""
        return self._get("/sessions/discovery", params={"agent_id": agent_id})

    def request_discovery(self, agent_id: str) -> dict:
        """Explicitly request native catalog discovery for one agent.

        Unsupported runtimes remain unsupported.
        """
        return self._post(f"/sessions/discovery?agent_id={quote(agent_id, safe='')}")

    def set_room_permission(
        self, platform_session_id: str, *, agent_id: str, native_session_id: str,
        grant_id: str, expected_revision: int, mode: str,
    ) -> SessionRecord:
        """Change one owned Room agent using its current binding and revision.

        A 503 may follow persistence. Read get_room_session_detail before acting again.
        """
        if mode not in ("ask", "auto", "none"):
            raise ValueError("mode must be one of ask, auto, none")
        record = _room_detail(platform_session_id,
            self._room_commands.call("setRoomPermission", sessionId=platform_session_id, body={
                "agent_id": agent_id, "native_session_id": native_session_id,
                "grant_id": grant_id, "expected_revision": expected_revision, "mode": mode,
            })
        )
        matches = [p.get("room_permission") for p in record.participants
                   if p["kind"] == "agent" and p["participant_id"] == _context_session_id(agent_id)
                   and p.get("internal_session_id") == native_session_id]
        if (len(matches) != 1 or not isinstance(matches[0], dict) or matches[0].get("mode") != mode
                or matches[0].get("grant_id") != _context_session_id(grant_id)
                or type(matches[0].get("revision")) is not int
                or matches[0]["revision"] not in (expected_revision, expected_revision + 1)):
            raise ValueError("Invalid Room permission result")
        return record

    def set_mode(self, platform_session_id: str, mode: str) -> SessionRecord:
        """Persist one product permission mode on a session.

        A 503 can follow persistence; :meth:`get_session` reads it back.
        """
        if mode not in ("ask", "auto", "none"):
            raise ValueError("mode must be one of ask, auto, none")
        return self.update_session(platform_session_id, mode=mode)

    def logs_token(self, agent_id: str) -> dict:
        """Mint a short-lived token for backend log streaming."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        return self._post(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/logs/token")


    def env(self, agent_id: str) -> dict[str, Any]:
        """Fetch the deployment's non-secret environment."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        return self._get(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/env")

    def set_env(self, agent_id: str, key: str, value: str) -> AgentLaunchValueMutation:
        """Set one non-secret launch environment value while the agent is stopped."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        resolved_key = quote(str(key), safe="")
        data = self._patch(
            f"{AGENTS_API_PREFIX}/{resolved_agent_id}/env/{resolved_key}",
            json={"value": str(value)},
        )
        return AgentLaunchValueMutation.from_dict(data)

    def delete_env(self, agent_id: str, key: str) -> AgentLaunchValueMutation:
        """Delete one non-secret launch environment value while the agent is stopped."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        resolved_key = quote(str(key), safe="")
        data = self._delete(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/env/{resolved_key}")
        return AgentLaunchValueMutation.from_dict(data)

    def secret_names(self, agent_id: str) -> dict[str, Any]:
        """List the deployment's secret names without exposing their values."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        return self._get(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/secrets")

    def secret(self, agent_id: str, key: str) -> dict[str, Any]:
        """Fetch one deployment secret by its exact environment key."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        resolved_key = quote(str(key), safe="")
        return self._get(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/secrets/{resolved_key}")

    def set_secret(self, agent_id: str, key: str, value: str) -> AgentLaunchValueMutation:
        """Set one launch secret while stopped without expecting its value back."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        resolved_key = quote(str(key), safe="")
        data = self._patch(
            f"{AGENTS_API_PREFIX}/{resolved_agent_id}/secrets/{resolved_key}",
            json={"value": str(value)},
        )
        return AgentLaunchValueMutation.from_dict(data)

    def inference_targets(self, agent_id: str) -> AgentInferenceTargetList:
        """List the deployment's per-agent inference targets (metadata only)."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        data = self._get(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/inference-targets")
        return AgentInferenceTargetList.from_dict(data)

    def set_inference_target(
        self,
        agent_id: str,
        slot: str,
        base_url: str,
        model: str | None = None,
        key: str | None = None,
    ) -> AgentInferenceTargetMutation:
        """Set one per-agent inference target while stopped.

        The slot is one of the three hardcoded loopback lanes (coding,
        default, decision). Key material rides the request body to launch
        secrets and is never returned.
        """
        resolved_agent_id = self.resolve_agent_id(agent_id)
        resolved_slot = quote(str(slot), safe="")
        payload: dict[str, Any] = {"base_url": str(base_url)}
        if model is not None:
            payload["model"] = str(model)
        if key is not None:
            payload["key"] = str(key)
        data = self._put(
            f"{AGENTS_API_PREFIX}/{resolved_agent_id}/inference-targets/{resolved_slot}",
            json=payload,
        )
        return AgentInferenceTargetMutation.from_dict(data)

    def remove_inference_target(self, agent_id: str, slot: str) -> AgentInferenceTargetMutation:
        """Remove one per-agent inference target while the agent is stopped."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        resolved_slot = quote(str(slot), safe="")
        data = self._delete(
            f"{AGENTS_API_PREFIX}/{resolved_agent_id}/inference-targets/{resolved_slot}"
        )
        return AgentInferenceTargetMutation.from_dict(data)

    def delete_secret(self, agent_id: str, key: str) -> AgentLaunchValueMutation:
        """Delete one launch secret while the agent is stopped."""
        resolved_agent_id = self.resolve_agent_id(agent_id)
        resolved_key = quote(str(key), safe="")
        data = self._delete(f"{AGENTS_API_PREFIX}/{resolved_agent_id}/secrets/{resolved_key}")
        return AgentLaunchValueMutation.from_dict(data)

    def exec(
        self,
        pod: Agent | str,
        command: list[str],
        timeout: int = 30,
        dry_run: bool = False,
    ) -> ExecResult:
        """Execute a one-shot command through the Backend WebSocket facade.

        Args:
            pod: Agent to execute on.
            command: Exact executable and argument vector to run.
            timeout: Command timeout in seconds.

        Returns:
            ExecResult with exit_code, stdout, stderr.
        """
        if (
            not isinstance(command, list)
            or not command
            or any(not isinstance(argument, str) for argument in command)
            or not command[0]
            or any("\x00" in argument for argument in command)
            or sum(len(argument.encode("utf-8")) for argument in command) > 65_536
        ):
            raise ValueError(
                "command must be a nonempty argv list of strings with a nonempty "
                "executable, at most 65536 UTF-8 bytes, and no NUL"
            )
        command = list(command)
        if isinstance(timeout, bool) or not isinstance(timeout, int) or not 1 <= timeout <= 300:
            raise ValueError("timeout must be an integer from 1 through 300")

        agent_id = self._agent_id_for_target(pod)
        result = self._one_shot_ws_result(
            agent_id=agent_id,
            purpose="exec",
            request={"command": command, "timeout": timeout, "dry_run": bool(dry_run)},
            timeout=timeout + 10,
        )
        return _validate_exec_result(result)

    def files_list(self, pod: Agent | str, path: str = "") -> list[dict]:
        """List one directory level through the backend-discovered file transport."""
        agent_id = self._agent_id_for_target(pod)
        resolved_path = resolve_sync_root_file_path(path)
        access = self._file_access(agent_id)
        if isinstance(access, dict):
            payload = self._post(f"{AGENTS_API_PREFIX}/{agent_id}/files/list", json={
                # The empty path names the assignment root itself.
                "path": _native_file_path(resolved_path) if resolved_path else "",
            })
        else:
            reef_url, token = access
            suffix = f"/{self._encode_file_path(resolved_path)}" if resolved_path else ""
            with httpx.Client(timeout=AGENT_FILE_OPERATION_TIMEOUT_SECONDS) as client:
                resp = client.get(
                    f"{reef_url}/directories{suffix}",
                    headers=self._reef_headers(token),
                    follow_redirects=False,
                )
            if not 200 <= resp.status_code < 300:
                self._raise_reef_error(resp)
            payload = resp.json()
        if not _is_directory_listing_payload(payload):
            raise ValueError("Reef returned an invalid directory listing")
        return [
            *(payload.get("directories") or []),
            *(payload.get("files") or []),
        ]

    def file_read_bytes_with_metadata(self, pod: Agent | str, path: str) -> dict[str, Any]:
        """Read a root-relative file through the backend-selected transport."""
        agent_id = self._agent_id_for_target(pod)
        resolved_path = resolve_sync_root_file_path(path)
        if not resolved_path:
            raise ValueError("agent file path is required")
        access = self._file_access(agent_id)
        if isinstance(access, dict):
            max_bytes = access["max_bytes"]
            content = bytearray()
            with httpx.Client(timeout=AGENT_FILE_OPERATION_TIMEOUT_SECONDS) as client:
                with client.stream("GET", f"{self._api_base}{AGENTS_API_PREFIX}/{agent_id}/files/stream",
                                   params={"path": _native_file_path(resolved_path), "max_bytes": max_bytes},
                                   headers={"Authorization": f"Bearer {self._api_key}"}, follow_redirects=False) as resp:
                    if resp.status_code != 200:
                        resp.read()
                        self._raise_reef_error(resp)
                    length = resp.headers.get("content-length")
                    if length is None or not length.isdigit() or int(length) > max_bytes:
                        raise ValueError("Invalid runner file length")
                    for chunk in resp.iter_bytes(chunk_size=access["chunk_bytes"]):
                        if len(content) + len(chunk) > int(length):
                            raise ValueError("Invalid runner file length")
                        content.extend(chunk)
                    if len(content) != int(length):
                        raise ValueError("Incomplete runner file stream")
            return {"content": bytes(content), "mime_type": None}
        reef_url, token = access
        content = bytearray()
        with httpx.Client(timeout=AGENT_FILE_OPERATION_TIMEOUT_SECONDS) as client:
            with client.stream(
                "GET",
                f"{reef_url}/files/{self._encode_file_path(resolved_path)}",
                headers=self._reef_headers(token),
                follow_redirects=False,
            ) as resp:
                if not 200 <= resp.status_code < 300:
                    resp.read()
                    self._raise_reef_error(resp)
                content_type = resp.headers.get("content-type", "")
                for chunk in resp.iter_bytes(chunk_size=AGENT_FILE_TRANSFER_CHUNK_BYTES):
                    remaining = (AGENT_FILE_MAX_BYTES + 1) - len(content)
                    content.extend(chunk[:remaining])
                    if len(content) > AGENT_FILE_MAX_BYTES:
                        raise ValueError(
                            "Agent file reads are limited to "
                            f"{AGENT_FILE_MAX_BYTES // 1024 // 1024} MiB"
                        )
        content_bytes = bytes(content)
        return {"content": content_bytes, "mime_type": content_type or None}

    def file_read_bytes(self, pod: Agent | str, path: str) -> bytes:
        """Read exact bytes through the backend-selected retained-storage transport."""
        return self.file_read_bytes_with_metadata(pod, path).get("content", b"")

    def file_read(self, pod: Agent | str, path: str) -> str:
        """Read a UTF-8 text file from an agent."""
        return self.file_read_bytes(pod, path).decode(errors="replace")

    def file_write_bytes(self, pod: Agent | str, path: str, content: bytes) -> dict:
        """Write bytes to a root-relative path through the discovered transport.

        Hosted writes use ``AGENT_FILE_WRITE_MAX_BYTES``. Runner writes use
        the smaller of ``RUNNER_FILE_MAX_BYTES`` and the advertised limit.
        """
        path = normalize_writable_backend_file_path(path)
        if not path:
            raise ValueError("agent file path is required")
        if len(content) > AGENT_FILE_WRITE_MAX_BYTES:
            raise ValueError(
                "Agent file writes are limited to "
                f"{AGENT_FILE_WRITE_MAX_BYTES // 1024 // 1024} MiB "
                f"hosted or up to {RUNNER_FILE_MAX_BYTES // 1024 // 1024} MiB on a Runner"
            )
        agent_id = self._agent_id_for_target(pod)
        access = self._file_access(agent_id)
        if isinstance(access, dict):
            if len(content) > access["max_bytes"]:
                raise ValueError(f"Runner files are limited to {access['max_bytes']} bytes by this backend")
            with httpx.Client(timeout=AGENT_FILE_OPERATION_TIMEOUT_SECONDS) as client:
                resp = client.put(f"{self._api_base}{AGENTS_API_PREFIX}/{agent_id}/files/stream",
                                  params={"path": _native_file_path(path)},
                                  headers={"Authorization": f"Bearer {self._api_key}", "Content-Type": "application/octet-stream", "Content-Length": str(len(content))},
                                  content=(content[i:i + access["chunk_bytes"]]
                                           for i in range(0, len(content), access["chunk_bytes"])),
                                  follow_redirects=False)
            if resp.status_code != 200:
                self._raise_reef_error(resp)
            receipt = resp.json()
            if not isinstance(receipt, dict) or receipt.get("ok") is not True:
                raise ValueError("Invalid runner file receipt")
            return receipt
        reef_url, token = access
        with httpx.Client(timeout=AGENT_FILE_OPERATION_TIMEOUT_SECONDS) as client:
            resp = client.put(
                f"{reef_url}/files/{self._encode_file_path(path)}",
                headers=self._reef_headers(token, content_type="application/octet-stream"),
                content=content,
                follow_redirects=False,
            )
        if not 200 <= resp.status_code < 300:
            self._raise_reef_error(resp)
        return resp.json()

    def file_write(self, pod: Agent | str, path: str, content: str) -> dict:
        """Write a UTF-8 text file to an agent.

        Subject to the destination's file limit; see ``file_write_bytes``.
        """
        return self.file_write_bytes(pod, path, content.encode())

    def file_delete(
        self,
        pod: Agent | str,
        path: str,
        recursive: bool = False,
    ) -> dict:
        """Delete a sync-root-relative file or directory.

        Hosted agents delete directly through their retained Reef server;
        native runner assignments delete regular files through the backend.
        """
        path = normalize_writable_backend_file_path(path)
        if not path:
            raise ValueError("agent file path is required")
        agent_id = self._agent_id_for_target(pod)
        access = self._file_access(agent_id)
        if isinstance(access, dict):
            if recursive:
                raise ValueError("Runner file deletion is never recursive")
            # _post performs exactly one HTTP attempt; an uncertain delete is never replayed.
            payload = self._post(f"{AGENTS_API_PREFIX}/{agent_id}/files/delete", json={
                "path": _native_file_path(path),
            })
            if not isinstance(payload, dict) or payload.get("status") != "deleted" or payload.get("path") != path:
                raise ValueError("Invalid runner file receipt")
            return payload
        reef_url, token = access
        with httpx.Client(timeout=10) as client:
            resp = client.delete(
                f"{reef_url}/files/{self._encode_file_path(path)}",
                headers=self._reef_headers(token),
                params={"recursive": "true"} if recursive else None,
                follow_redirects=False,
            )
        if not 200 <= resp.status_code < 300:
            self._raise_reef_error(resp)
        return resp.json()

    def cp_to(self, pod: Agent | str, local_path: str | Path, remote_path: str) -> dict:
        """Copy a local file to an agent.

        Subject to the destination's file limit; see ``file_write_bytes``.
        """
        source = Path(local_path)
        return self.file_write_bytes(pod, remote_path, source.read_bytes())

    def cp_from(self, pod: Agent | str, remote_path: str, local_path: str | Path) -> Path:
        """Copy a file from an agent to the local filesystem."""
        dest = Path(local_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(self.file_read_bytes(pod, remote_path))
        return dest

    # -----------------------------------------------------------------------
    # WebSocket API (via HyperClaw backend)
    # -----------------------------------------------------------------------

    async def logs_stream_ws(
        self,
        agent_id: str,
        tail_lines: int = 100,
        container: str = "reef",
        follow: bool = True,
    ) -> AsyncIterator[str]:
        """Stream logs via backend WebSocket.

        Connects to the HyperClaw backend WebSocket endpoint which proxies
        to the lagoon log buffer.

        Args:
            agent_id: Agent UUID.
            tail_lines: Number of historical lines to fetch first.
            container: Container name (default: reef).
            follow: Keep streaming after buffered history.

        Yields:
            Log lines as they arrive.
        """
        import websockets

        # Get stream token
        resolved_agent_id = self.resolve_agent_id(agent_id)
        token_data = self.logs_token(resolved_agent_id)
        if not isinstance(token_data, dict):
            raise ValueError("Backend returned an invalid Agent logs token response")
        token = token_data.get("token")
        if set(token_data) != {"agent_id", "token", "expires_at", "ws_url"} or not isinstance(token, str) or not token:
            raise ValueError("Backend returned an invalid Agent logs token response")

        url = (
            f"{self._agents_ws_url}/logs/{resolved_agent_id}"
            f"?token={quote(token, safe='')}"
            f"&container={quote(container, safe='')}"
            f"&tail_lines={tail_lines}"
        )

        async with websockets.connect(url) as ws:
            async for msg in ws:
                try:
                    payload = json.loads(msg)
                except (TypeError, json.JSONDecodeError):
                    yield str(msg)
                    continue
                if not isinstance(payload, dict):
                    continue
                event = payload.get("event")
                if event == "log":
                    yield str(payload.get("log") or "")
                elif event == "history_end" and not follow:
                    return
                elif event == "error":
                    raise RuntimeError(str(payload.get("detail") or "Log stream failed"))

    async def subscribe_logs(
        self,
        agent_id: str,
        handler: Callable[[str], Any],
        *,
        follow: bool = True,
        on_captured_logs: Callable[[dict], Any] | None = None,
        tail_lines: int = 100,
        container: str = "reef",
    ) -> None:
        """Cluster logs replay history then stream lines to ``handler``.

        Runner logs instead deliver bounded replacement snapshots to
        ``on_captured_logs``, without ``history_end``. One mechanism rather
        than a REST read plus a separate subscribe; the backend takes the
        history snapshot and registers the subscriber under a single lock.

        With ``follow=False`` (the default is True) the subscription settles
        after history replay or after the first captured snapshot. A runner
        snapshot without a replacement callback is an error, never silent
        truncation. Deliberately does not reconnect: replaying history again
        would duplicate already-rendered lines; reconnect policy belongs to
        the caller.
        """
        import websockets

        resolved_agent_id = self.resolve_agent_id(agent_id)
        token_data = self.logs_token(resolved_agent_id)
        if not isinstance(token_data, dict):
            raise ValueError("Backend returned an invalid Agent logs token response")
        token = token_data.get("token")
        if set(token_data) != {"agent_id", "token", "expires_at", "ws_url"} or not isinstance(token, str) or not token:
            raise ValueError("Backend returned an invalid Agent logs token response")

        url = (
            f"{self._agents_ws_url}/logs/{resolved_agent_id}"
            f"?token={quote(token, safe='')}"
            f"&container={quote(container, safe='')}"
            f"&tail_lines={tail_lines}"
        )

        async with websockets.connect(url) as ws:
            async for msg in ws:
                try:
                    payload = json.loads(msg)
                except (TypeError, json.JSONDecodeError):
                    # A pre-envelope or plain-text server stays readable
                    # (ts parseAgentLogFrame, agents.ts:561-569): the raw
                    # frame is the line.
                    result = handler(str(msg or ""))
                    if inspect.isawaitable(result):
                        await result
                    continue
                if not isinstance(payload, dict) or not isinstance(payload.get("event"), str):
                    result = handler(str(msg or ""))
                    if inspect.isawaitable(result):
                        await result
                    continue
                event = payload["event"]
                if event == "log":
                    log = payload.get("log")
                    result = handler(log if isinstance(log, str) else str(log or ""))
                    if inspect.isawaitable(result):
                        await result
                elif event == "captured_logs":
                    if (payload.get("transport") != "runner"
                            or not isinstance(payload.get("agent_id"), str)
                            or not (payload.get("logs") is None or isinstance(payload.get("logs"), str))
                            or not (payload.get("unavailable") is None
                                    or isinstance(payload.get("unavailable"), str))
                            or not isinstance(payload.get("captures"), list)):
                        raise RuntimeError("Invalid captured logs snapshot")
                    if on_captured_logs is None:
                        raise RuntimeError(
                            "Runner log snapshots require an on_captured_logs replacement handler")
                    result = on_captured_logs(payload)
                    if inspect.isawaitable(result):
                        await result
                    if not follow:
                        return
                elif event == "history_end":
                    if not follow:
                        return
                elif event == "error":
                    raise RuntimeError(str(payload.get("detail") or "Log stream failed"))

    async def shell_connect(self, agent_id: str, shell: str | None = None):
        """Connect to agent shell via backend WebSocket proxy.

        Connects to the HyperClaw backend shell WebSocket which proxies
        to lagoon → k8s exec for bidirectional PTY access.

        Args:
            agent_id: Agent UUID.

        Returns:
            WebSocket connection for bidirectional shell I/O.
        """
        import websockets

        resolved_agent_id = self.resolve_agent_id(agent_id)
        selected_shell = shell or "/bin/bash"

        token_data = self._post(
            f"{AGENTS_API_PREFIX}/{resolved_agent_id}/shell/token",
            json={"shell": selected_shell},
        )
        ws_url, token, resolved_shell = _validate_agent_ws_token(
            token_data,
            agent_id=resolved_agent_id,
            purpose="shell",
            shell=selected_shell,
        )
        separator = "&" if "?" in ws_url else "?"
        url = (
            f"{ws_url}{separator}token={quote(token, safe='')}"
            f"&shell={quote(resolved_shell, safe='')}"
        )

        return await websockets.connect(url, ping_interval=20, ping_timeout=20)
