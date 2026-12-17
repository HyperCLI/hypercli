"""Authenticated product skill catalog (`/skills`), independent of an Agent's
native skill registry (agents/backend/agents/skills_routes.py)."""
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

import httpx

if TYPE_CHECKING:
    from .http import HTTPClient

# A skill name: one safe token.
SKILL_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
# An artifact rel-path: `/`-separated segments, each dot-joined safe names;
# no empty segment or leading, trailing or doubled dot, so a path can never
# spell a traversal.
ARTIFACT_PATH_RE = re.compile(
    r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})*"
    r"(?:/[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})*)*")


@dataclass
class CatalogSkill:
    """One catalog skill record: name, description and declared commands."""

    name: str
    description: str
    commands: list[str] = field(default_factory=list)
    # Authored catalog revision; a legacy catalog without one reads as 1.
    version: int = 1
    # Whether the skill runs at first-run bootstrap; a legacy catalog reads as False.
    firstrun: bool = False
    # Unique safe skill names; a legacy catalog reads as [].
    related_skills: list[str] = field(default_factory=list)
    # The one persona this skill belongs to; None on general skills.
    persona: str | None = None
    # The product MCP tool names this skill teaches; None on un-adopted skills.
    tools: list[str] | None = None
    # The first-run marker path (authored or default-derived); None on a legacy catalog.
    firstrun_path: str | None = None
    # sha256 of the exact served markdown bytes; None on a legacy catalog.
    sha256: str | None = None
    # Byte length of the served markdown; None on a legacy catalog.
    bytes: int | None = None


@dataclass
class CatalogSkillArtifact:
    """One declared artifact: rel-path name, sha256 and verified size."""

    name: str
    sha256: str
    size: int


@dataclass
class CatalogSkillDocument:
    """One downloaded skill document: the catalog record plus its raw Markdown."""

    name: str
    description: str
    markdown: str
    commands: list[str] = field(default_factory=list)
    # Declared artifacts (name=rel-path, sha256, size); absent when the
    # skill declares none.
    artifacts: list[CatalogSkillArtifact] = field(default_factory=list)
    version: int = 1
    firstrun: bool = False
    related_skills: list[str] = field(default_factory=list)
    persona: str | None = None
    tools: list[str] | None = None
    firstrun_path: str | None = None
    sha256: str | None = None
    bytes: int | None = None


def _valid_skill_name(value: str) -> bool:
    """One safe token: the SKILL_NAME grammar, plain string operations."""
    return (
        0 < len(value) <= 64
        and value[0].isascii()
        and value[0].isalnum()
        and all(char.isascii() and (char.isalnum() or char in "_-") for char in value)
    )


# One segment of a first-run marker path; the whole path is validated
# segment-wise below (skill-catalog.ts keeps the twin grammar).
_FIRSTRUN_PATH_CHARS = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-"
)
_FIRSTRUN_PATH_SEGMENT_MAX_CHARS = 128
_FIRSTRUN_PATH_MAX_CHARS = 256


def _valid_firstrun_path(value: str) -> bool:
    """A clean relative marker path: no leading slash, no '.'/'..'/'empty segment."""
    if len(value) > _FIRSTRUN_PATH_MAX_CHARS:
        return False
    for segment in value.split("/"):
        if (
            not segment
            or segment in (".", "..")
            or len(segment) > _FIRSTRUN_PATH_SEGMENT_MAX_CHARS
            or any(char not in _FIRSTRUN_PATH_CHARS for char in segment)
        ):
            return False
    return True


def _metadata_from_dict(row: dict[str, Any]) -> dict[str, Any]:
    """Read ``version``/``firstrun``/``related_skills``/``persona`` with the
    legacy-catalog defaults; a present but malformed value is refused."""
    name = str(row.get("name") or "")
    version = row.get("version", 1)
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        raise ValueError("Invalid skill version")
    firstrun = row.get("firstrun", False)
    if not isinstance(firstrun, bool):
        raise ValueError("Invalid skill firstrun")
    raw_related = row.get("related_skills", [])
    if not isinstance(raw_related, list):
        raise ValueError("Invalid skill related_skills")
    related: list[str] = []
    for item in raw_related:
        if not isinstance(item, str) or not SKILL_NAME_RE.fullmatch(item) or item == name or item in related:
            raise ValueError("Invalid skill related_skills")
        related.append(item)
    persona = row.get("persona")
    if persona is not None and (
        not isinstance(persona, str) or len(persona) > 64 or not _PERSONA_ID_RE.fullmatch(persona)
    ):
        raise ValueError("Invalid skill persona")
    raw_tools = row.get("tools")
    if raw_tools is not None:
        if (
            not isinstance(raw_tools, list)
            or not all(isinstance(item, str) and _valid_skill_name(item) for item in raw_tools)
            or len(set(raw_tools)) != len(raw_tools)
        ):
            raise ValueError("Invalid skill tools")
    firstrun_path = row.get("firstrun_path")
    if firstrun_path is not None and (
        not isinstance(firstrun_path, str) or not _valid_firstrun_path(firstrun_path)
    ):
        raise ValueError("Invalid skill firstrun_path")
    sha256 = row.get("sha256")
    if sha256 is not None and (
        not isinstance(sha256, str) or len(sha256) != 64
        or any(char not in "0123456789abcdef" for char in sha256)
    ):
        raise ValueError("Invalid skill sha256")
    bytes_value = row.get("bytes")
    if bytes_value is not None and (
        isinstance(bytes_value, bool) or not isinstance(bytes_value, int) or bytes_value < 0
    ):
        raise ValueError("Invalid skill bytes")
    return {
        "version": version, "firstrun": firstrun, "related_skills": related, "persona": persona,
        "tools": raw_tools, "firstrun_path": firstrun_path, "sha256": sha256, "bytes": bytes_value,
    }


# A persona ID: lowercase alphanumerics joined by single hyphens (personas.py).
_PERSONA_ID_RE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


class SkillCatalog:
    def __init__(self, http: "HTTPClient"):
        self._http = http

    def list(self, *, persona: str | None = None) -> list[CatalogSkill]:
        """List the authenticated catalog, optionally scoped to one persona."""
        if persona is not None:
            from .personas import assert_persona_id
            assert_persona_id(persona)
        data = self._http.get("/skills", params=None if persona is None else {"persona": persona})
        skills = data.get("skills") if isinstance(data, dict) else None
        return [self._skill_from_dict(row)
                for row in skills] if isinstance(skills, list) else []

    def get(self, name: str) -> CatalogSkillDocument:
        """Read one exact skill document and its raw assembled Markdown."""
        if not isinstance(name, str) or SKILL_NAME_RE.fullmatch(name) is None:
            raise ValueError("Invalid skill name")
        return self._document_from_dict(self._http.get(f"/skills/{name}"))

    def artifact(self, name: str, artifact: str) -> dict[str, Any]:
        """Fetch one declared artifact's verified raw body.

        The bytes come back exactly as served — a byte-order mark or CRLF
        line endings are preserved — so they match the digest metadata
        (``sha256``, ``size``) the skill document declares. ``sha256`` is the
        digest the backend repeats in its response headers, absent when the
        backend sent none.
        """
        if not isinstance(name, str) or SKILL_NAME_RE.fullmatch(name) is None:
            raise ValueError("Invalid skill name")
        if not isinstance(artifact, str) or ARTIFACT_PATH_RE.fullmatch(artifact) is None:
            raise ValueError("Invalid artifact path")
        with httpx.Client(timeout=self._http.timeout) as client:
            response = client.get(
                f"{self._http.base_url}/skills/{name}/artifacts/{artifact}",
                headers={"Authorization": f"Bearer {self._http.api_key}"},
                follow_redirects=False,
            )
        if 300 <= response.status_code < 400:
            # ts fetches the artifact stream with redirect:'error' (ts
            # http.ts:366): a redirect here is a catalog integrity failure,
            # never followed with product credentials attached.
            from .http import APIError
            raise APIError(response.status_code, "Unexpected skills artifact redirect")
        if response.status_code >= 400:
            from .http import APIError
            try:
                detail = response.json().get("detail", response.text)
            except Exception:
                detail = response.text
            raise APIError(response.status_code, detail)
        digest = response.headers.get("x-skills-artifact-sha256")
        return {"bytes": response.content, **({"sha256": digest} if digest else {})}

    @staticmethod
    def _skill_from_dict(row: Any) -> CatalogSkill:
        if not isinstance(row, dict):
            row = {}
        return CatalogSkill(
            name=str(row.get("name") or ""),
            description=str(row.get("description") or ""),
            commands=[str(command) for command in row.get("commands")]
                if isinstance(row.get("commands"), list) else [],
            **_metadata_from_dict(row),
        )

    @classmethod
    def _document_from_dict(cls, row: Any) -> CatalogSkillDocument:
        if not isinstance(row, dict):
            row = {}
        artifacts = row.get("artifacts") if isinstance(row.get("artifacts"), list) else []
        return CatalogSkillDocument(
            name=str(row.get("name") or ""),
            description=str(row.get("description") or ""),
            markdown=str(row.get("markdown") or ""),
            commands=[str(command) for command in row.get("commands")]
                if isinstance(row.get("commands"), list) else [],
            artifacts=[
                CatalogSkillArtifact(str(item.get("name") or ""), str(item.get("sha256") or ""),
                                     int(item.get("bytes") or 0))
                for item in artifacts if isinstance(item, dict)
            ],
            **_metadata_from_dict(row),
        )
