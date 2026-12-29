"""Session files — durable, published conversation file metadata and transfers.

Mirror of the ts-sdk ``session-files.ts`` contract (PLAN.files.md): every
published file of a platform session is visible to every current member
through the agents gateway under ``/sessions/{id}/files``. ``stat`` and
``list`` read the same committed metadata; ``upload`` returns only after the
Backend commits the publication; ``tomd``/``summarize`` are the only
operations that queue processing; ``share`` mints an expiring public link as
a deliberate user action.

Parsing is strict — a malformed payload is a contract change and raises
``TypeError``. Wire names stay snake_case. The share link never appears in
``repr`` output.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import time
import uuid as uuid_module
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

from .http import APIError, HTTPClient, request_with_retry
from .file_limits import SESSION_FILE_MAX_BYTES, check_upload_size

PROCESSING_STATES = ("notrun", "queued", "running", "errored", "done")
_RFC3339 = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$")
_DURATION = re.compile(r"^(\d{1,10})([dhms])$")
_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_DURATION_MS = {"d": 86_400_000, "h": 3_600_000, "m": 60_000, "s": 1_000}
MANIFEST_VERSION = 1


def _require_text(value: Any, what: str) -> str:
    if not isinstance(value, str) or not value:
        raise TypeError(f"Invalid session file {what}")
    return value


def _nullable_timestamp(value: Any, what: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not _RFC3339.match(value):
        raise TypeError(f"Invalid session file {what}")
    return value


def _processing_state(value: Any, what: str) -> str:
    if not isinstance(value, str) or value not in PROCESSING_STATES:
        raise TypeError(f"Invalid session file {what}")
    return value


def _sha256_hex(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


@dataclass(frozen=True)
class SessionFileUploader:
    """Exactly one verified uploader identity — never both, never neither."""

    user_id: str | None = None
    agent_id: str | None = None

    @classmethod
    def from_wire(cls, value: Any) -> "SessionFileUploader":
        if not isinstance(value, dict) or len(value) != 1:
            raise TypeError("Invalid session file uploaded_by")
        (key, identity), = value.items()
        if key not in ("user_id", "agent_id") or not isinstance(identity, str) or not identity:
            raise TypeError("Invalid session file uploaded_by")
        return cls(**{key: identity})


@dataclass(frozen=True)
class SessionFileTombstone:
    session_id: str
    file_id: str
    path: str
    created_at: str
    modified_at: str
    deleted_at: str

    @classmethod
    def from_dict(cls, data, session_id, file_id=None, path=None):
        if (not isinstance(data, dict) or set(data) != set(cls.__annotations__)
                or data["session_id"] != session_id or (file_id is not None and data["file_id"] != file_id)
                or (path is not None and data["path"] != path)
                or str(uuid_module.UUID(_require_text(data["file_id"], "file_id"))) != data["file_id"]):
            raise TypeError("Invalid session file tombstone")
        _checked_relative_path(_require_text(data["path"], "path"))
        for key in ("created_at", "modified_at", "deleted_at"):
            _require_text(_nullable_timestamp(data[key], key), key)
        return cls(**data)


@dataclass
class SessionFileStat:
    """Metadata for one immutable revision of a session file."""

    session_id: str
    file_id: str
    revision_id: str
    path: str
    filename: str
    content_type: str | None
    size_bytes: int
    sha256: str
    uploaded_by: SessionFileUploader
    created_at: str | None
    uploaded_at: str | None
    published_at: str | None
    deleted_at: str | None
    modified_at: str | None
    summary: str | None
    keywords: list[str] = field(default_factory=list)
    summary_md: str | None = None
    keywords_md: str | None = None
    summary_status: str = "notrun"
    summarized_at: str | None = None
    tomd_status: str = "notrun"
    part_count: int | None = None
    member_url: str | None = field(default=None, repr=False)

    @classmethod
    def from_dict(cls, data: dict) -> "SessionFileStat":
        if not isinstance(data, dict) or data.get("deleted_at") is not None:
            raise TypeError("Invalid session file stat")
        member = data.get("member_url")
        if member is not None:
            name = quote(_require_text(data.get("filename"), "filename").strip(" .") or "file", safe="")
            if not isinstance(member, str) or not re.fullmatch(
                    r"https://files(?:\.dev)?\.hypercli\.com/file-content/member/"
                    r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/" + re.escape(name)
                    + r"\?session_id=" + re.escape(_require_text(data.get("session_id"), "session_id")), member):
                raise TypeError("Invalid session file member URL")
        keywords = data.get("keywords")
        if keywords is None:
            keywords = []
        if not isinstance(keywords, list) or not all(isinstance(k, str) and k for k in keywords):
            raise TypeError("Invalid session file keywords")
        part_count = data.get("part_count")
        if part_count is not None and (not isinstance(part_count, int) or isinstance(part_count, bool) or part_count < 0):
            raise TypeError("Invalid session file part_count")
        size_bytes = data.get("size_bytes")
        if not isinstance(size_bytes, int) or isinstance(size_bytes, bool) or size_bytes < 0:
            raise TypeError("Invalid session file size_bytes")
        sha = data.get("sha256")
        if not isinstance(sha, str) or not _HEX64.match(sha):
            raise TypeError("Invalid session file sha256")
        return cls(
            session_id=_require_text(data.get("session_id"), "session_id"),
            file_id=_require_text(data.get("file_id"), "file_id"),
            revision_id=_require_text(data.get("revision_id"), "revision_id"),
            path=_require_text(data.get("path"), "path"),
            filename=_require_text(data.get("filename"), "filename"),
            content_type=data.get("content_type") if data.get("content_type") is not None else None,
            size_bytes=size_bytes,
            sha256=sha,
            uploaded_by=SessionFileUploader.from_wire(data.get("uploaded_by")),
            created_at=_nullable_timestamp(data.get("created_at"), "created_at"),
            uploaded_at=_nullable_timestamp(data.get("uploaded_at"), "uploaded_at"),
            published_at=_nullable_timestamp(data.get("published_at"), "published_at"),
            deleted_at=_nullable_timestamp(data.get("deleted_at"), "deleted_at"),
            modified_at=_nullable_timestamp(data.get("modified_at"), "modified_at"),
            summary=data.get("summary") if data.get("summary") is not None else None,
            keywords=list(keywords),
            summary_md=data.get("summary_md") if data.get("summary_md") is not None else None,
            keywords_md=data.get("keywords_md") if data.get("keywords_md") is not None else None,
            summary_status=_processing_state(data.get("summary_status"), "summary_status"),
            summarized_at=_nullable_timestamp(data.get("summarized_at"), "summarized_at"),
            tomd_status=_processing_state(data.get("tomd_status"), "tomd_status"),
            part_count=part_count,
            member_url=member,
        )

    @property
    def is_summarized(self) -> bool:
        """Derived from ``summary_status`` — there is no second stored flag."""
        return self.summary_status == "done"


@dataclass
class SessionFilePage:
    items: list[SessionFileStat]
    next_cursor: str | None
    has_more: bool
    generation: str

    @classmethod
    def from_dict(cls, data: dict) -> "SessionFilePage":
        if not isinstance(data, dict) or not isinstance(data.get("items"), list):
            raise TypeError("Invalid session file page")
        cursor = data.get("next_cursor")
        more = data.get("has_more")
        if "next_cursor" not in data or type(more) is not bool or not (cursor is None or isinstance(cursor, str) and cursor):
            raise TypeError("Invalid session file page")
        if more != bool(cursor) or (more and not data["items"]):
            raise TypeError("Invalid session file page")
        return cls(
            items=[SessionFileStat.from_dict(item) for item in data["items"]],
            next_cursor=cursor,
            has_more=bool(more),
            generation=_require_text(data.get("generation"), "generation"),
        )


@dataclass
class SessionFileShare:
    """A minted public link. The URL is hidden from repr by default."""

    url: str = field(repr=False)
    expires_at: str
    share_id: str
    revision_id: str
    part_number: int | None

    @classmethod
    def from_dict(cls, data: dict) -> "SessionFileShare":
        if not isinstance(data, dict):
            raise TypeError("Invalid session file share receipt")
        url = data.get("url")
        if not isinstance(url, str) or not url.startswith("https://"):
            raise TypeError("Invalid session file share receipt")
        expires_at = _nullable_timestamp(data.get("expires_at"), "share expires_at")
        part = data.get("part_number")
        if "part_number" not in data or (part is not None and (type(part) is not int or part < 1)):
            raise TypeError("Invalid session file share part")
        return cls(url, _require_text(expires_at, "expiry"), _require_text(data.get("share_id"), "share_id"),
                   _require_text(data.get("revision_id"), "revision_id"), part)


@dataclass(frozen=True)
class SessionFileWithdrawal:
    share_id: str
    withdrawn: bool
    withdrawn_at: str


@dataclass(frozen=True)
class SessionFileTask:
    session_id: str
    request_id: str
    revision_id: str
    kind: str
    status: str
    replay: bool


def _request_id(value: str | None) -> str:
    if value is None:
        return str(uuid_module.uuid4())
    if not isinstance(value, str) or not re.fullmatch(r"[ -~]{1,128}", value):
        raise TypeError("Invalid session file request_id")
    return value


def _check_receipt(row: dict, session_id: str, request_id: str) -> None:
    if (not isinstance(row, dict) or row.get("session_id") != session_id
            or row.get("request_id") != request_id or type(row.get("replay")) is not bool):
        raise TypeError("Invalid session file request receipt")


@dataclass
class SessionFileSyncReport:
    """The five-bucket local sync report (paths relative to the root)."""

    written: list[str] = field(default_factory=list)
    unchanged: list[str] = field(default_factory=list)
    conflicting: list[str] = field(default_factory=list)
    removed: list[str] = field(default_factory=list)
    failed: list[dict] = field(default_factory=list)
    prune_blocked_reason: str | None = None


def resolve_modified_since(value: str | None) -> str | None:
    """Resolve the cutoff once per listing: RFC 3339 passes through, durations become a cutoff."""
    if value is None:
        return None
    if isinstance(value, str) and _RFC3339.match(value):
        return value
    match = _DURATION.match(value) if isinstance(value, str) else None
    if not match:
        raise TypeError("Invalid modified_since: pass a UTC RFC 3339 timestamp or a duration like '24h'")
    amount = int(match.group(1))
    cutoff_ms = time.time() * 1000 - amount * _DURATION_MS[match.group(2)]
    seconds, remainder = divmod(int(cutoff_ms), 1000)
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(seconds)) + f".{remainder:03d}Z"


def _checked_relative_path(value: str) -> list[str]:
    if not value or re.match(r"^[A-Za-z]:", value) or "\\" in value or "\0" in value or value.startswith("/"):
        raise TypeError(f"unsafe session file path: {value}")
    segments = value.split("/")
    if segments[0] == ".tomd" or any(segment in ("", ".", "..") for segment in segments):
        raise TypeError(f"unsafe session file path: {value}")
    return segments


def _within_prefix(rel_path: str, prefix: str | None) -> bool:
    if not prefix:
        return True
    boundary = prefix if prefix.endswith("/") else prefix + "/"
    return rel_path.startswith(boundary)


def _hyper_home() -> Path:
    override = os.environ.get("HYPER_HOME", "").strip()
    return Path(override) if override else Path.home() / ".hypercli"


def _selector_params(path: str | None, file_id: str | None, revision_id: str | None) -> dict:
    if (path is None) == (file_id is None):
        raise TypeError("pass exactly one of path or file_id")
    params: dict[str, str] = {}
    if path is not None:
        _checked_relative_path(path)
        params["path"] = path
    else:
        if not file_id:
            raise TypeError("Invalid session file id")
        params["file_id"] = file_id
    if revision_id is not None:
        if not revision_id:
            raise TypeError("Invalid session file revision")
        params["revision_id"] = revision_id
    return params


class SessionFiles:
    """Session file metadata and transfers on the agents gateway base."""

    def __init__(self, http: HTTPClient):
        self._http = http

    def _response(self, method, path, expected, **kwargs):
        try:
            response = request_with_retry(method, self._http.base_url + path, headers=self._http.headers,
                                          timeout=self._http.timeout, **kwargs)
        except httpx.HTTPError:
            raise RuntimeError("Session file request failed") from None
        if response.status_code != expected or "content-range" in response.headers:
            if response.is_error:
                raise APIError(response.status_code, "Session file request failed")
            raise TypeError("Incomplete session file response")
        return response

    def _json(self, method, path, expected, **kwargs):
        return self._response(method, path, expected, **kwargs).json()

    def delete(self, session_id: str, file_id: str) -> SessionFileTombstone:
        """Tombstone this UUID only. Retry the same UUID after uncertain cleanup."""
        sid, fid = str(uuid_module.UUID(session_id)), str(uuid_module.UUID(file_id))
        return SessionFileTombstone.from_dict(self._json("delete", f"/sessions/{sid}/files/{fid}", 200), sid, fid)

    # ---------- metadata ----------

    def stat(
        self,
        session_id: str,
        *,
        path: str | None = None,
        file_id: str | None = None,
        revision_id: str | None = None,
    ) -> SessionFileStat:
        """Resolve one file's committed metadata by current path or file id."""
        result = self.metadata(session_id, path=path, file_id=file_id, revision_id=revision_id)
        if isinstance(result, SessionFileTombstone):
            raise LookupError("Session file deleted")
        return result

    def metadata(self, session_id: str, *, path: str | None = None, file_id: str | None = None,
                 revision_id: str | None = None) -> SessionFileStat | SessionFileTombstone:
        data = self._json(
            "get", f"/sessions/{session_id}/files/stat", 200,
            params=_selector_params(path, file_id, revision_id),
        )
        if isinstance(data, dict) and data.get("deleted_at") is not None and revision_id is None:
            return SessionFileTombstone.from_dict(data, session_id, file_id, path)
        stat = SessionFileStat.from_dict(data)
        if (stat.session_id != session_id or (path is not None and stat.path != path)
                or (file_id is not None and stat.file_id != file_id)
                or (revision_id is not None and stat.revision_id != revision_id)):
            raise TypeError("Mismatched session file stat")
        return stat

    def list(
        self,
        session_id: str,
        *,
        prefix: str | None = None,
        summarized: bool | None = None,
        modified_since: str | None = None,
        sort: str | None = None,
        desc: bool | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> SessionFilePage:
        """One authorized listing page. Filters apply across the whole listing before pagination."""
        if sort is not None and sort != "modified":
            raise TypeError("sort must be 'modified'")
        if limit is not None and (not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 1000):
            raise TypeError("Invalid session file limit")
        params: dict[str, Any] = {}
        if prefix is not None:
            if not prefix:
                raise TypeError("Invalid session file prefix")
            prefix = prefix.removesuffix("/")
            _checked_relative_path(prefix)
            params["prefix"] = prefix
        if summarized is True:
            params["summarized"] = "true"
        resolved_since = resolve_modified_since(modified_since)
        if resolved_since is not None:
            params["modified_since"] = resolved_since
        if sort is not None:
            params["sort"] = sort
        if desc is True:
            params["descending"] = "true"
        if limit is not None:
            params["limit"] = limit
        if cursor:
            params["cursor"] = cursor
        page = SessionFilePage.from_dict(self._json("get", f"/sessions/{session_id}/files", 200, params=params))
        if any(item.session_id != session_id or not _within_prefix(item.path, prefix) for item in page.items):
            raise TypeError("Invalid session file listing: foreign session or prefix")
        return page

    # ---------- transfers ----------

    def upload(
        self,
        session_id: str,
        local_path: str,
        dest_path: str,
        *,
        request_id: str | None = None,
        content_type: str | None = None,
    ) -> SessionFileStat:
        """Publish a local file at a session-relative destination."""
        with open(local_path, "rb") as handle:
            check_upload_size(os.fstat(handle.fileno()).st_size, SESSION_FILE_MAX_BYTES, "Session")
            content = handle.read(SESSION_FILE_MAX_BYTES + 1)
        return self.upload_bytes(
            session_id, content, dest_path,
            request_id=request_id,
            filename=os.path.basename(local_path),
            content_type=content_type or "application/octet-stream",
        )

    def upload_bytes(
        self,
        session_id: str,
        content: bytes,
        dest_path: str,
        *,
        request_id: str | None = None,
        filename: str | None = None,
        content_type: str | None = None,
    ) -> SessionFileStat:
        """Publish in-memory bytes; returns only the publication-committed stat."""
        check_upload_size(len(content), SESSION_FILE_MAX_BYTES, "Session")
        _checked_relative_path(dest_path)
        request_id = _request_id(request_id)
        filename = filename or dest_path.split("/")[-1]
        content_type = content_type or "application/octet-stream"
        params = dict(path=dest_path, request_id=request_id, filename=filename, content_type=content_type)
        digest = _sha256_hex(content)
        try:
            with httpx.Client(timeout=self._http.timeout) as client:
                response = client.post(
                    f"{self._http.base_url}/sessions/{session_id}/files/upload",
                    headers={**self._http.headers, "Content-Type": "application/octet-stream"},
                    params=params, content=content,
                )
        except httpx.HTTPError:
            raise RuntimeError("Session file upload failed") from None
        if response.is_error:
            raise APIError(response.status_code, "Session file upload failed")
        draft = response.json()
        _check_receipt(draft, session_id, request_id)
        if (response.status_code != 202 or type(draft.get("published")) is not bool
                or (draft["published"] and draft["replay"] is not True)
                or any(draft.get(key) != value for key, value in params.items())
                or draft.get("sha256") != digest or type(draft.get("size_bytes")) is not int
                or draft["size_bytes"] != len(content) or not _nullable_timestamp(draft.get("expires_at"), "expiry")):
            raise TypeError("Invalid session file draft")
        stat = self.publish(session_id, request_id, expected_path=dest_path)
        if (stat.sha256 != digest or stat.size_bytes != len(content) or stat.filename != filename
                or stat.content_type != content_type):
            raise TypeError("Mismatched session file publication")
        return stat

    def publish(self, session_id: str, request_id: str, *, expected_path: str | None = None) -> SessionFileStat:
        """Publish or retry a staged request without uploading its bytes again."""
        request_id = _request_id(_require_text(request_id, "request_id"))
        row = self._json("post", f"/sessions/{session_id}/files/publish", 201, json={"request_id": request_id})
        _check_receipt(row, session_id, request_id)
        path = _require_text(row.get("path"), "path")
        if (row.get("published") is not True or (expected_path is not None and path != expected_path)
                or not _nullable_timestamp(row.get("published_at"), "published_at")):
            raise TypeError("Invalid session file publication")
        stat = self.stat(session_id, file_id=_require_text(row.get("file_id"), "file_id"),
                         revision_id=_require_text(row.get("revision_id"), "revision_id"))
        if stat.path != path or stat.published_at != row["published_at"] or row.get("member_url") != stat.member_url:
            raise TypeError("Mismatched session file publication")
        return stat

    def get_original(
        self,
        session_id: str,
        *,
        path: str | None = None,
        file_id: str | None = None,
        revision_id: str | None = None,
    ) -> bytes:
        """Fetch one immutable original's bytes over the authenticated member transport."""
        return self._get_bytes(
            f"/sessions/{session_id}/files/original",
            _selector_params(path, file_id, revision_id),
        )

    def get_markdown_part(
        self,
        session_id: str,
        part: int,
        *,
        path: str | None = None,
        file_id: str | None = None,
        revision_id: str | None = None,
    ) -> bytes:
        """Fetch one committed, ordered Markdown part (one-based)."""
        if not isinstance(part, int) or isinstance(part, bool) or part < 1:
            raise TypeError("Invalid Markdown part")
        params = _selector_params(path, file_id, revision_id)
        params["part"] = str(part)
        return self._get_bytes(f"/sessions/{session_id}/files/markdown", params)

    # ---------- explicit processing ----------

    def request_tomd(self, session_id: str, *, path: str | None = None, file_id: str | None = None,
                     revision_id: str | None = None, request_id: str | None = None) -> SessionFileTask:
        return self._task(session_id, "tomd", _selector_params(path, file_id, revision_id), request_id)

    def request_summarize(self, session_id: str, *, path: str | None = None, file_id: str | None = None,
                          revision_id: str | None = None, request_id: str | None = None) -> SessionFileTask:
        return self._task(session_id, "summary", _selector_params(path, file_id, revision_id), request_id)

    def _task(self, session_id: str, kind: str, selector: dict, request_id: str | None) -> SessionFileTask:
        request_id = _request_id(request_id)
        action = "summarize" if kind == "summary" else "tomd"
        row = self._json("post", f"/sessions/{session_id}/files/{action}", 202, json={**selector, "request_id": request_id})
        _check_receipt(row, session_id, request_id)
        revision = _require_text(row.get("revision_id"), "revision_id")
        if (row.get("kind") != kind or row.get("status") not in PROCESSING_STATES[1:]
                or revision != selector.get("revision_id", revision)):
            raise TypeError("Invalid session file task receipt")
        return SessionFileTask(session_id, request_id, revision, kind, row["status"], row["replay"])

    def share(
        self,
        session_id: str,
        *,
        path: str | None = None,
        file_id: str | None = None,
        revision_id: str | None = None,
        ttl_seconds: int | None = None,
        part_number: int | None = None,
    ) -> SessionFileShare:
        """Mint one expiring public link for an immutable original or part."""
        if ttl_seconds is not None and (not isinstance(ttl_seconds, int) or isinstance(ttl_seconds, bool) or not 1 <= ttl_seconds <= 604800):
            raise TypeError("Invalid share ttl_seconds")
        body: dict[str, Any] = _selector_params(path, file_id, revision_id)
        if ttl_seconds is not None:
            body["ttl_seconds"] = ttl_seconds
        if part_number is not None:
            if type(part_number) is not int or part_number < 1:
                raise TypeError("Invalid share part_number")
            body["part_number"] = part_number
        share = SessionFileShare.from_dict(self._json("post", f"/sessions/{session_id}/files/share", 201, json=body))
        if share.part_number != part_number or (revision_id is not None and share.revision_id != revision_id):
            raise TypeError("Mismatched session file share")
        return share

    def withdraw_share(self, session_id: str, share_id: str) -> SessionFileWithdrawal:
        share_id = str(uuid_module.UUID(share_id))
        row = self._json("delete", f"/sessions/{session_id}/files/shares/{share_id}", 200)
        if not isinstance(row, dict) or row.get("share_id") != share_id or row.get("withdrawn") is not True:
            raise TypeError("Invalid session file withdrawal")
        stamp = _nullable_timestamp(row.get("withdrawn_at"), "withdrawn_at")
        return SessionFileWithdrawal(share_id, True, _require_text(stamp, "withdrawn_at"))

    # ---------- sync ----------

    def sync_to_dir(
        self,
        session_id: str,
        dest_dir: str,
        *,
        prefix: str | None = None,
        overwrite: bool = False,
        remove: bool = False,
        lock_wait_seconds: float = 10.0,
    ) -> SessionFileSyncReport:
        """One explicit run pulling the session's published originals into ``dest_dir``.

        Each complete listing is generation-locked. Pruning requires a
        matching authorized listing after transfers. Writes are
        temp-plus-atomic-rename, never through symlinks, and every fetched
        body is verified against the stat digest. Pruning touches only
        unchanged, previously synced paths absent from the complete listing
        and is blocked by an invalid or missing manifest, partial
        pagination, a changed listing, or any transfer failure.
        """
        root = Path(os.path.normpath(os.path.abspath(dest_dir)))
        root.mkdir(parents=True, exist_ok=True)
        if root.is_symlink() or not root.is_dir():
            raise RuntimeError(f"session file sync destination is not a directory: {dest_dir}")
        state = self._state_paths(session_id, root)
        self._acquire_lock(state["lock"], lock_wait_seconds)
        try:
            return self._sync_locked(session_id, root, prefix, overwrite, remove, state)
        finally:
            state["lock"].unlink(missing_ok=True)

    # ---------- internals ----------

    def _get_bytes(self, path: str, params: dict) -> bytes:
        return self._response("get", path, 200, params=params).content

    def _state_paths(self, session_id: str, root: Path) -> dict:
        state_dir = _hyper_home() / "session-file-sync"
        state_dir.mkdir(parents=True, exist_ok=True)
        key = hashlib.sha256(
            f"{self._http.base_url}\n{self._http.api_key}\n{session_id}\n{root}".encode()
        ).hexdigest()
        return {
            "manifest": state_dir / f"{key}.json",
            "lock": state_dir / f"{key}.lock",
        }

    @staticmethod
    def _acquire_lock(lock_path: Path, wait_seconds: float) -> None:
        deadline = time.monotonic() + wait_seconds
        while True:
            try:
                lock_path.touch(exist_ok=False)
                return
            except FileExistsError:
                pass
            if time.monotonic() >= deadline:
                raise RuntimeError("another session file sync holds the lock for this destination")
            time.sleep(0.25)

    @staticmethod
    def _read_manifest(manifest_path: Path, session_id: str) -> dict | None:
        try:
            data = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if (
            not isinstance(data, dict)
            or data.get("version") != MANIFEST_VERSION
            or data.get("session_id") != session_id
            or not isinstance(data.get("generation"), str)
            or not data.get("generation")
            or not isinstance(data.get("entries"), dict)
        ):
            return None
        for path, entry in data["entries"].items():
            try:
                _checked_relative_path(path)
            except TypeError:
                return None
            if (not isinstance(entry, dict) or not isinstance(entry.get("revision_id"), str)
                    or not entry["revision_id"] or not isinstance(entry.get("sha256"), str)
                    or not _HEX64.fullmatch(entry["sha256"])):
                return None
        return data

    @staticmethod
    def _symlink_on_path(root: Path, target: Path) -> bool:
        current = root
        for segment in target.relative_to(root).parts:
            current = current / segment
            if current.is_symlink():
                return True
        return False

    @staticmethod
    def _read_local_file(target: Path) -> bytes | None:
        try:
            if target.is_symlink() or not target.is_file():
                return None
            return target.read_bytes()
        except OSError:
            return None

    def _snapshot(self, session_id: str, prefix: str | None) -> tuple[str, list[SessionFileStat]]:
        listing: list[SessionFileStat] = []
        generation = ""
        cursor: str | None = None
        seen: set[str] = set()
        while True:
            page = self.list(session_id, prefix=prefix, **({"cursor": cursor} if cursor else {}))
            if not generation:
                generation = page.generation
            if page.generation != generation:
                raise RuntimeError("session file listing changed during sync; nothing was pruned")
            if cursor and not page.items:
                raise TypeError("Empty session file continuation")
            listing.extend(page.items)
            cursor = page.next_cursor
            if not cursor:
                break
            if cursor in seen:
                raise TypeError("Repeated session file cursor")
            seen.add(cursor)
        if len({item.path for item in listing}) != len(listing):
            raise TypeError("Duplicate session file path")
        return generation, listing

    def _sync_locked(
        self,
        session_id: str,
        root: Path,
        prefix: str | None,
        overwrite: bool,
        remove: bool,
        state: dict,
    ) -> SessionFileSyncReport:
        report = SessionFileSyncReport()
        manifest = self._read_manifest(state["manifest"], session_id)
        if manifest is None:
            report.prune_blocked_reason = "missing or invalid local sync manifest"

        generation, listing = self._snapshot(session_id, prefix)
        if manifest is not None and generation != manifest["generation"]:
            previous = manifest["generation"]
            if (not all(re.fullmatch(r"0|[1-9][0-9]{0,19}", g) for g in (generation, previous))
                    or int(generation) < int(previous)):
                raise RuntimeError("Session file generation regressed or cannot be compared")
        listed_paths = {item.path for item in listing}

        transfer_failure = False
        for stat in listing:
            try:
                segments = _checked_relative_path(stat.path)
                target = root.joinpath(*segments)
                if root not in target.parents and target != root:
                    raise TypeError(f"unsafe session file path: {stat.path}")
                if self._symlink_on_path(root, target):
                    raise RuntimeError("refusing to write through a symlink")
                existing = self._read_local_file(target)
                if existing is not None and len(existing) == stat.size_bytes and _sha256_hex(existing) == stat.sha256:
                    report.unchanged.append(stat.path)
                    continue
                if existing is not None and not overwrite:
                    report.conflicting.append(stat.path)
                    continue
                body = self.get_original(session_id, file_id=stat.file_id, revision_id=stat.revision_id)
                if len(body) != stat.size_bytes or _sha256_hex(body) != stat.sha256:
                    report.failed.append({"path": stat.path, "reason": "downloaded body failed digest verification"})
                    transfer_failure = True
                    continue
                self._atomic_write(root, target, body)
                report.written.append(stat.path)
            except Exception:  # noqa: BLE001 - one file never aborts the run
                report.failed.append({"path": stat.path, "reason": "session file transfer failed"})
                transfer_failure = True
        if transfer_failure and report.prune_blocked_reason is None:
            report.prune_blocked_reason = "a transfer failed during this run"

        entries: dict[str, dict[str, str]] = {}
        for stat in listing:
            if stat.path in report.written or stat.path in report.unchanged:
                entries[stat.path] = {"revision_id": stat.revision_id, "sha256": stat.sha256}
        if manifest is not None:
            for entry_path, entry in manifest["entries"].items():
                entries.setdefault(entry_path, entry)

        if remove and manifest is not None and report.prune_blocked_reason is None:
            absent = [p for p in manifest["entries"] if _within_prefix(p, prefix) and p not in listed_paths]
            if absent and self._snapshot(session_id, prefix) != (generation, listing):
                raise RuntimeError("Session file listing changed before prune")
            for entry_path in absent:
                try:
                    segments = _checked_relative_path(entry_path)
                    target = root.joinpath(*segments)
                    if self._symlink_on_path(root, target):
                        report.failed.append({"path": entry_path, "reason": "refusing to prune a symlink"})
                        continue
                    existing = self._read_local_file(target)
                    if existing is None:
                        entries.pop(entry_path, None)
                        continue
                    if _sha256_hex(existing) != manifest["entries"][entry_path]["sha256"]:
                        report.conflicting.append(entry_path)
                        continue
                    target.unlink()
                    report.removed.append(entry_path)
                    entries.pop(entry_path, None)
                except Exception as error:  # noqa: BLE001
                    report.failed.append({"path": entry_path, "reason": str(error)})

        state["manifest"].write_text(
            json.dumps(
                {"version": MANIFEST_VERSION, "session_id": session_id, "generation": generation, "entries": entries},
                indent=2,
            ),
            encoding="utf-8",
        )
        return report

    @staticmethod
    def _atomic_write(root: Path, target: Path, body: bytes) -> None:
        target.parent.mkdir(parents=True, exist_ok=True)
        if SessionFiles._symlink_on_path(root, target):
            raise RuntimeError(f"refusing to write through a symlink: {target}")
        temp = target.parent / f".{target.name}.{uuid_module.uuid4()}.hyper-sync-tmp"
        try:
            temp.write_bytes(body)
            os.replace(temp, target)
        finally:
            temp.unlink(missing_ok=True)
