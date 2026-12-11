"""Durable session memory, relative to the agents API base.

Wire contract: agents/backend/agents/memory_routes.py.
"""
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .http import HTTPClient


@dataclass
class MemorySummary:
    session_id: str
    title: str | None
    summary_text: str | None
    # Last sequence covered by indexed chunks; zero is a valid cursor.
    summary_cursor: int | None
    summarized_at: str | None
    imported_at: str | None
    summary_state: str | None
    summary_failure_reason: str | None
    pending: bool

    @classmethod
    def from_dict(cls, row: dict[str, Any]) -> "MemorySummary":
        return cls(
            session_id=row.get("session_id", ""),
            title=row.get("title"),
            summary_text=row.get("summary_text"),
            summary_cursor=row.get("summary_cursor"),
            summarized_at=row.get("summarized_at"),
            imported_at=row.get("imported_at"),
            summary_state=row.get("summary_state"),
            summary_failure_reason=row.get("summary_failure_reason"),
            pending=bool(row.get("pending")),
        )


@dataclass
class MemoryChunk:
    id: str
    session_id: str
    seq_start: int
    seq_end: int
    text: str

    @classmethod
    def from_dict(cls, row: dict[str, Any]) -> "MemoryChunk":
        return cls(
            id=row.get("id", ""),
            session_id=row.get("session_id", ""),
            seq_start=row.get("seq_start", 0),
            seq_end=row.get("seq_end", 0),
            text=row.get("text", ""),
        )


@dataclass
class MemorySearchResult(MemoryChunk):
    agent_id: str | None = None
    score: float = 0.0
    # Joined from the owning session; None when unset or on pre-envelope deployments.
    title: str | None = None
    summary_text: str | None = None
    # Owning session's summary keywords; empty on pre-envelope deployments.
    summary_keywords: list[str] = field(default_factory=list)

    @classmethod
    def from_dict(cls, row: dict[str, Any]) -> "MemorySearchResult":
        keywords = row.get("summary_keywords")
        return cls(
            id=row.get("id", ""),
            session_id=row.get("session_id", ""),
            seq_start=row.get("seq_start", 0),
            seq_end=row.get("seq_end", 0),
            text=row.get("text", ""),
            agent_id=row.get("agent_id"),
            score=row.get("score") or 0.0,
            title=row.get("title"),
            summary_text=row.get("summary_text"),
            summary_keywords=[str(k) for k in keywords] if isinstance(keywords, list) else [],
        )


@dataclass
class MemorySearchResponse:
    items: list[MemorySearchResult]
    # Opaque keyset cursor over {distance, id} pairs; None when the page is exhausted.
    next_cursor: str | None
    # LIMIT N+1 sentinel; False on pre-envelope deployments (single terminal page).
    has_more: bool

    @classmethod
    def from_wire(cls, payload: Any) -> "MemorySearchResponse":
        # Rollout tolerance: pre-envelope deployments answer a bare array or
        # {items} without pagination keys; both decode to a single terminal page.
        if isinstance(payload, list):
            payload = {"items": payload}
        if not isinstance(payload, dict):
            payload = {}
        items = payload.get("items")
        return cls(
            items=[MemorySearchResult.from_dict(row) for row in items]
                if isinstance(items, list) else [],
            next_cursor=payload.get("next_cursor"),
            has_more=payload.get("has_more") is True,
        )


@dataclass
class MemoryChunkPage:
    items: list[MemoryChunk]
    next_cursor: str | None
    has_more: bool


@dataclass
class MemoryTailMessage:
    seq_start: int
    seq_end: int
    role: str
    text: str
    participant_id: str | None


@dataclass
class MemoryTail:
    session_id: str
    items: list[MemoryTailMessage]


@dataclass
class MemoryRebuildResponse:
    session_id: str
    # The server currently returns "pending" (HTTP 202), not a completed summary.
    status: str


def _memory_session_path(session_id: str) -> str:
    from urllib.parse import quote
    return f"/sessions/{quote(session_id, safe='')}"


class MemoryAPI:
    def __init__(self, http: "HTTPClient"):
        self._http = http

    def search(self, query: str, *, session_id: str | None = None, agent_id: str | None = None,
               cursor: str | None = None, limit: int | None = None) -> MemorySearchResponse:
        """Best-first page over indexed chunks; feed next_cursor back via cursor."""
        params: dict[str, Any] = {"q": query}
        if session_id is not None:
            params["session_id"] = session_id
        if agent_id is not None:
            params["agent_id"] = agent_id
        if cursor:
            params["cursor"] = cursor
        if limit is not None:
            params["limit"] = limit
        return MemorySearchResponse.from_wire(self._http.get("/memory/search", params=params))

    def get_summary(self, session_id: str) -> MemorySummary:
        return MemorySummary.from_dict(
            self._http.get(f"{_memory_session_path(session_id)}/summary"))

    def get_chunks(self, session_id: str, *, cursor: str | None = None,
                   limit: int | None = None) -> MemoryChunkPage:
        """Indexed chunks in ascending sequence order."""
        params: dict[str, Any] = {}
        if cursor is not None:
            params["cursor"] = cursor
        if limit is not None:
            params["limit"] = limit
        payload = self._http.get(f"{_memory_session_path(session_id)}/chunks", params=params)
        items = payload.get("items") if isinstance(payload, dict) else []
        return MemoryChunkPage(
            items=[MemoryChunk.from_dict(row) for row in items] if isinstance(items, list) else [],
            next_cursor=payload.get("next_cursor") if isinstance(payload, dict) else None,
            has_more=(payload.get("has_more") is True) if isinstance(payload, dict) else False,
        )

    def get_tail(self, session_id: str, n: int = 20) -> MemoryTail:
        """Latest logical text messages in chronological order, not raw event frames."""
        payload = self._http.get(f"{_memory_session_path(session_id)}/tail", params={"n": n})
        rows = payload.get("items") if isinstance(payload, dict) else []
        return MemoryTail(
            session_id=payload.get("session_id", "") if isinstance(payload, dict) else "",
            items=[
                MemoryTailMessage(row.get("seq_start", 0), row.get("seq_end", 0),
                                  row.get("role", ""), row.get("text", ""),
                                  row.get("participant_id"))
                for row in rows] if isinstance(rows, list) else [],
        )

    def rebuild(self, session_id: str) -> MemoryRebuildResponse:
        """User rebuild; the server enforces the once-per-24-hours limit. Never retry an uncertain write."""
        payload = self._http.post(
            f"{_memory_session_path(session_id)}/summary/rebuild", json=None, retries=1)
        return MemoryRebuildResponse(
            session_id=payload.get("session_id", "") if isinstance(payload, dict) else "",
            status=payload.get("status", "") if isinstance(payload, dict) else "",
        )
