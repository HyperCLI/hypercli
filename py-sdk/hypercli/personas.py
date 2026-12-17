"""Live Backend persona discovery and resolution. No artifacts or disk cache.

Every method calls the authenticated Agents Backend at request time. The
service assembles and verifies INDEX.md; this module never reads, writes, or
caches a local prompt projection. Validation mirrors the service's own closed
shapes: a malformed catalog or resolution is refused, never coerced.
"""
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .http import HTTPClient

PERSONA_ID_PATTERN = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
PERSONA_DIGEST_PATTERN = re.compile(r"[0-9a-f]{64}")
PERSONA_REVISION_PATTERN = re.compile(r"persona-catalog-v1-[0-9a-f]{64}")
_SKILL_NAME_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
_AGENT_UUID_PATTERN = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)
_CANONICAL_PERSONA_SOURCES = ("SKILL.md", "GUARDRAILS.md")
_LEGACY_PERSONA_SOURCES = ("PERSONA.md", "GUARDRAIL.md")


class PersonaError(ValueError):
    """A client-side selection/response failure; Backend HTTP failures stay APIError."""

    def __init__(self, code: str, message: str):
        self.code = code
        super().__init__(message)


def _record(value: Any) -> dict[str, Any] | None:
    if isinstance(value, dict):
        return value
    return None


def _required_string(value: Any, code: str, what: str) -> str:
    if not isinstance(value, str) or not value:
        raise PersonaError(code, f"Backend persona response has an invalid {what}")
    return value


def _required_digest(value: Any, what: str) -> str:
    digest = _required_string(value, "persona_invalid", what)
    if PERSONA_DIGEST_PATTERN.fullmatch(digest) is None:
        raise PersonaError("persona_invalid", f"Backend persona response has an invalid {what}")
    return digest


def _required_revision(value: Any, what: str) -> str:
    revision = _required_string(value, "persona_invalid", what)
    if PERSONA_REVISION_PATTERN.fullmatch(revision) is None:
        raise PersonaError("persona_invalid", f"Backend persona response has an invalid {what}")
    return revision


def assert_persona_id(value: Any) -> str:
    """Reject anything that is not an exact lowercase hyphenated identifier."""
    if (not isinstance(value, str) or len(value) > 64
            or PERSONA_ID_PATTERN.fullmatch(value) is None):
        raise PersonaError(
            "persona_invalid_id",
            "persona id must be an exact lowercase hyphenated identifier")
    return value


@dataclass(frozen=True)
class PersonaCatalogEntry:
    """One catalog row."""

    id: str
    name: str
    description: str
    artifact: str
    schema: int
    sources: dict[str, dict[str, str]]
    digest: str
    revision: str
    version: int = 1
    firstrun: bool = False
    related_skills: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class PersonaCatalogMetadata:
    schema: int
    revision: str
    digest: str


@dataclass(frozen=True)
class PersonaCatalog:
    personas: list[PersonaCatalogEntry]
    catalog: PersonaCatalogMetadata


@dataclass(frozen=True)
class PersonaArtifact:
    """One exact persona plus its service-assembled INDEX.md Markdown."""

    entry: PersonaCatalogEntry
    markdown: str


@dataclass(frozen=True)
class PersonaResolution:
    agent_id: str
    user_id: str
    # Canonical User.meta.profile Markdown, including an intentional empty string.
    user: str
    # Selected assembled INDEX.md, or canonical Agent SOUL when selection is
    # absent: None when no SOUL was ever authored, "" when one was authored empty.
    soul: str | None
    persona_id: str | None
    # Current catalog revision for a selected persona; None for canonical SOUL.
    revision: str | None
    # Effective INDEX.md SHA-256 for a selected persona; None for canonical SOUL.
    digest: str | None
    source: str
    version: int | None = None
    firstrun: bool | None = None
    related_skills: list[str] | None = None


def canonical_soul(meta: dict | None) -> str | None:
    """Read stored canonical SOUL, never the effective selected persona.

    ``meta.soul`` present wins (None = never authored or cleared); else the
    legacy ``meta.ui.soul`` when present; else None. A present value that is
    neither a string nor None is malformed.
    """
    meta = meta or {}
    if "soul" in meta:
        value = meta["soul"]
    else:
        ui = meta.get("ui")
        value = ui["soul"] if isinstance(ui, dict) and "soul" in ui else None
    if value is not None and not isinstance(value, str):
        raise ValueError("Invalid stored SOUL value")
    return value


def _persona_metadata(data: dict[str, Any], label: str) -> tuple[int, bool, list[str]]:
    version = data.get("version", 1)
    if type(version) is not int or version < 1:
        raise PersonaError("persona_invalid", f"Backend persona {label} has an invalid version")
    firstrun = data.get("firstrun", False)
    if type(firstrun) is not bool:
        raise PersonaError("persona_invalid", f"Backend persona {label} has an invalid firstrun")
    raw_related = data.get("related_skills", [])
    if not isinstance(raw_related, list):
        raise PersonaError("persona_invalid", f"Backend persona {label} has invalid related_skills")
    related_skills: list[str] = []
    seen: set[str] = set()
    for item in raw_related:
        if not isinstance(item, str) or _SKILL_NAME_PATTERN.fullmatch(item) is None or item in seen:
            raise PersonaError("persona_invalid", f"Backend persona {label} has invalid related_skills")
        seen.add(item)
        related_skills.append(item)
    return version, firstrun, related_skills


def _persona_catalog_entry_from_data(value: Any) -> PersonaCatalogEntry:
    data = _record(value)
    if data is None:
        raise PersonaError("persona_invalid", "Backend persona entry must be an object")
    # ts reads name with ?? (not ||): an empty-string name is invalid, never
    # silently replaced by the id (personas.ts:120).
    raw_name = data.get("name")
    if raw_name is None:
        raw_name = data.get("id")
    name = assert_persona_id(raw_name)
    if "id" in data and data["id"] != name:
        raise PersonaError("persona_invalid", f"Backend persona id/name mismatch for '{name}'")
    description = _required_string(
        data.get("description"), "persona_invalid", f"description for '{name}'")
    if not description.strip() or len(description) > 4096:
        raise PersonaError("persona_invalid", f"Backend persona '{name}' has an invalid description")
    artifact = _required_string(data.get("artifact"), "persona_invalid", f"artifact for '{name}'")
    if artifact != f"/personas/{name}/INDEX.md":
        raise PersonaError("persona_invalid", f"Backend persona '{name}' has an invalid artifact path")
    if data.get("schema") != 1:
        raise PersonaError("persona_invalid", f"Backend persona '{name}' has an unsupported schema")
    raw_sources = _record(data.get("sources"))
    sorted_keys = sorted(raw_sources) if raw_sources is not None else []
    if sorted_keys == ["GUARDRAILS.md", "SKILL.md"]:
        source_paths = _CANONICAL_PERSONA_SOURCES
    elif sorted_keys == ["GUARDRAIL.md", "PERSONA.md"]:
        source_paths = _LEGACY_PERSONA_SOURCES
    else:
        raise PersonaError("persona_invalid", f"Backend persona '{name}' has invalid source digests")
    sources: dict[str, dict[str, str]] = {}
    for path in source_paths:
        source = _record(raw_sources.get(path))
        if source is None:
            raise PersonaError("persona_invalid", f"Backend persona '{name}' has invalid source '{path}'")
        sources[path] = {"sha256": _required_digest(
            source.get("sha256"), f"sources.{path}.sha256")}
    version, firstrun, related_skills = _persona_metadata(data, f"'{name}'")
    return PersonaCatalogEntry(
        id=name, name=name, description=description, artifact=artifact, schema=1,
        sources=sources,
        digest=_required_digest(data.get("digest"), f"digest for '{name}'"),
        revision=_required_revision(data.get("revision"), f"revision for '{name}'"),
        version=version, firstrun=firstrun, related_skills=related_skills,
    )


def persona_catalog_from_data(value: Any) -> PersonaCatalog:
    """Decode and fully validate a catalog payload, deterministic order included."""
    data = _record(value)
    raw_entries = data.get("personas") if data else None
    if not isinstance(raw_entries, list):
        raise PersonaError("persona_invalid", "Backend persona catalog must contain a personas array")
    raw_catalog = _record(data.get("catalog")) if data else None
    if raw_catalog is None or raw_catalog.get("schema") != 1:
        raise PersonaError("persona_invalid",
                           "Backend persona catalog is missing valid catalog metadata")
    catalog = PersonaCatalogMetadata(
        schema=1,
        revision=_required_revision(raw_catalog.get("revision"), "catalog.revision"),
        digest=_required_digest(raw_catalog.get("digest"), "catalog.digest"),
    )
    if catalog.revision != f"persona-catalog-v1-{catalog.digest}":
        raise PersonaError("persona_invalid",
                           "Backend persona catalog revision/digest mismatch")
    personas = [_persona_catalog_entry_from_data(row) for row in raw_entries]
    ids: set[str] = set()
    previous = ""
    for persona in personas:
        if persona.id in ids:
            raise PersonaError("persona_invalid",
                               f"Backend persona catalog contains duplicate id '{persona.id}'")
        if previous and persona.id <= previous:
            raise PersonaError("persona_invalid",
                               "Backend persona catalog is not deterministically ordered")
        if persona.revision != catalog.revision:
            raise PersonaError("persona_invalid",
                               f"Backend persona '{persona.id}' revision does not match its catalog")
        ids.add(persona.id)
        previous = persona.id
    return PersonaCatalog(personas=personas, catalog=catalog)


def persona_artifact_from_data(value: Any) -> PersonaArtifact:
    """Decode the flat ``{...entry, markdown}`` artifact shape."""
    data = _record(value)
    if data is None:
        raise PersonaError("persona_invalid", "Backend persona artifact must be an object")
    entry = _persona_catalog_entry_from_data(data)
    markdown = data.get("markdown")
    if not isinstance(markdown, str):
        raise PersonaError("persona_invalid",
                           f"Backend persona '{entry.id}' is missing assembled Markdown")
    return PersonaArtifact(entry=entry, markdown=markdown)


def _persona_resolution_from_data(value: Any, requested_agent_id: str | None) -> PersonaResolution:
    data = _record(value)
    if data is None:
        raise PersonaError("persona_invalid", "Backend persona resolution must be an object")
    agent_id = _required_string(data.get("agent_id") or data.get("agentId"),
                                 "persona_invalid", "resolution.agent_id")
    if _AGENT_UUID_PATTERN.fullmatch(agent_id) is None:
        raise PersonaError("persona_invalid", "Backend persona resolution has an invalid agent_id")
    same_requested_agent = requested_agent_id is None or agent_id == requested_agent_id or (
        _AGENT_UUID_PATTERN.fullmatch(requested_agent_id) is not None
        and agent_id.lower() == requested_agent_id.lower())
    if not same_requested_agent:
        raise PersonaError(
            "persona_invalid",
            f"Backend resolved Agent '{agent_id}' for exact request '{requested_agent_id}'")
    # The Backend owns the same canonical profile/null/legacy precedence as
    # GET /users/profile. Do not reconstruct USER from persona or Agent metadata.
    raw_user = _record(data.get("user"))
    user_id = _required_string((raw_user or {}).get("id"), "persona_invalid", "resolution.user.id")
    profile = (raw_user or {}).get("profile")
    soul = data.get("soul")
    if not isinstance(profile, str) or not (soul is None or isinstance(soul, str)):
        raise PersonaError("persona_invalid",
                           "Backend persona resolution must contain string or null SOUL and string USER")
    raw_persona = data.get("persona")
    if raw_persona is None:
        return PersonaResolution(agent_id=agent_id, user_id=user_id, user=profile,
                                 soul=soul, persona_id=None, revision=None, digest=None,
                                 source="canonical", version=None, firstrun=None,
                                 related_skills=None)
    receipt = _record(raw_persona)
    if receipt is None:
        raise PersonaError("persona_invalid",
                           "Backend selected-persona receipt must be an object")
    persona_id = assert_persona_id(receipt.get("name"))
    version, firstrun, related_skills = _persona_metadata(receipt, f"receipt '{persona_id}'")
    return PersonaResolution(
        agent_id=agent_id, user_id=user_id, user=profile, soul=soul, persona_id=persona_id,
        revision=_required_revision(receipt.get("revision"), "resolution.persona.revision"),
        digest=_required_digest(receipt.get("digest"), "resolution.persona.digest"),
        source="persona",
        version=version, firstrun=firstrun, related_skills=related_skills,
    )


class PersonasAPI:
    def __init__(self, http: "HTTPClient"):
        self._http = http

    def list(self) -> PersonaCatalog:
        """Read the current authorized discovery catalog through the Backend."""
        return persona_catalog_from_data(self._http.get("/personas"))

    def get(self, persona_id: str) -> PersonaArtifact:
        """Read one exact ID and its current service-assembled INDEX.md."""
        exact_id = assert_persona_id(persona_id)
        artifact = persona_artifact_from_data(
            self._http.get(f"/personas/{_encode_ref(exact_id)}"))
        if artifact.entry.id != exact_id:
            raise PersonaError(
                "persona_invalid",
                f"Backend returned persona '{artifact.entry.id}' for exact request '{exact_id}'")
        return artifact

    def resolve(self, agent_id: str | None = None) -> PersonaResolution:
        """Resolve current USER + effective SOUL through the single Backend resolver.

        It owns exact bound-Agent inference, owner authorization, metadata
        rereads, canonical USER/SOUL precedence, and no-fallback error
        behavior. Failures never fall back.
        """
        if agent_id is not None and (not isinstance(agent_id, str) or not agent_id.strip()):
            # ts raises the typed agent_id_required response for anything that
            # is not a non-blank string (personas.ts:293-295).
            raise PersonaError("agent_id_required", "agent_id must not be blank")
        data = self._http.get("/personas/resolve",
                              params=None if agent_id is None else {"agent_id": agent_id})
        return _persona_resolution_from_data(data, agent_id)


def _encode_ref(value: str) -> str:
    from urllib.parse import quote
    return quote(value, safe="")
