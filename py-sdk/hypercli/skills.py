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


class SkillCatalog:
    def __init__(self, http: "HTTPClient"):
        self._http = http

    def list(self) -> list[CatalogSkill]:
        """List the authenticated catalog."""
        data = self._http.get("/skills")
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
        )
