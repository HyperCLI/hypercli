from unittest.mock import Mock

import httpx
import pytest

from hypercli import HyperCLI
from hypercli.agents import Deployments
from hypercli.personas import (
    PersonasAPI,
    PersonaArtifact,
    PersonaCatalog,
    PersonaError,
    PersonaResolution,
    assert_persona_id,
    canonical_soul,
    persona_artifact_from_data,
    persona_catalog_from_data,
)
from hypercli.user import UserAPI

DIGEST = "0" * 64
REVISION = f"persona-catalog-v1-{DIGEST}"
UUID = "3f6c9a20-1b4d-4e5f-8a7c-2d0e9f1b3a45"


def catalog_payload(personas=None, **catalog_overrides):
    catalog = {"schema": 1, "revision": REVISION, "digest": DIGEST}
    catalog.update(catalog_overrides)
    return {"personas": personas if personas is not None else [], "catalog": catalog}


def entry_payload(name="researcher", **overrides):
    row = {
        "name": name, "id": name, "description": "A research persona",
        "artifact": f"/personas/{name}/INDEX.md", "schema": 1,
        "sources": {"PERSONA.md": {"sha256": DIGEST}, "GUARDRAIL.md": {"sha256": DIGEST}},
        "digest": DIGEST, "revision": REVISION,
    }
    row.update(overrides)
    return row


def artifact_payload(name="researcher", markdown="# INDEX"):
    return {**entry_payload(name), "markdown": markdown}


def resolve_payload(soul="bound", persona=None, agent_id=UUID):
    return {"agent_id": agent_id, "user": {"id": "user-1", "profile": ""},
            "soul": soul, "persona": persona}


@pytest.mark.parametrize(("method", "args", "path", "params", "payload"), [
    ("list", (), "/agents/personas", {}, catalog_payload()),
    ("get", ("researcher",), "/agents/personas/researcher", {}, artifact_payload()),
    ("resolve", (), "/agents/personas/resolve", {}, resolve_payload(soul="bound")),
    ("resolve", (), "/agents/personas/resolve", {}, resolve_payload(soul=None)),
    ("resolve", (UUID,), "/agents/personas/resolve",
     {"agent_id": UUID}, resolve_payload(soul="explicit")),
])
def test_client_personas_use_authenticated_backend_http(monkeypatch, method, args, path, params, payload):
    """Retain the API contract independently of the retired Python CLI."""
    requests = []

    def send(_client, request, **kwargs):
        requests.append(request)
        return httpx.Response(200, json=payload, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    client = HyperCLI(api_key="test", agents_api_base_url="https://backend.invalid/agents")
    result = getattr(client.personas, method)(*args)
    assert len(requests) == 1
    request = requests[0]
    assert request.method == "GET"
    assert request.url.host == "backend.invalid"
    assert request.url.path == path
    assert dict(request.url.params) == params
    assert request.headers["Authorization"] == "Bearer test"
    if method == "resolve":
        assert result.soul == payload["soul"]


def test_live_reads_no_cache_and_no_failure_fallback():
    http = Mock()
    api = PersonasAPI(http)
    http.get.side_effect = [resolve_payload(soul="first"), resolve_payload(soul="second"),
                            RuntimeError("unavailable")]
    assert api.resolve(UUID).soul == "first"
    assert api.resolve(UUID).soul == "second"
    with pytest.raises(RuntimeError, match="unavailable"):
        api.resolve(UUID)
    http.get.assert_called_with("/personas/resolve", params={"agent_id": UUID})


def test_catalog_and_exact_artifact_paths():
    http = Mock()
    http.get.side_effect = [catalog_payload(), artifact_payload()]
    api = PersonasAPI(http)
    api.list()
    http.get.assert_called_with("/personas")
    api.get("researcher")
    http.get.assert_called_with("/personas/researcher")
    for value in ["", "../x", "UPPER", "a" * 65]:
        with pytest.raises(ValueError):
            api.get(value)
    with pytest.raises(ValueError):
        api.resolve(" ")


def test_catalog_is_validated_including_order_duplicates_and_revisions():
    first = entry_payload("archivist")
    second = entry_payload("researcher")
    catalog = persona_catalog_from_data(catalog_payload([first, second]))
    assert [persona.id for persona in catalog.personas] == ["archivist", "researcher"]
    assert catalog.catalog.revision == REVISION

    # Out-of-order rows, duplicates, and foreign revisions are refused.
    with pytest.raises(PersonaError, match="deterministically ordered"):
        persona_catalog_from_data(catalog_payload([second, first]))
    with pytest.raises(PersonaError, match="duplicate id"):
        persona_catalog_from_data(catalog_payload([first, first]))
    with pytest.raises(PersonaError, match="revision does not match"):
        persona_catalog_from_data(catalog_payload(
            [{**first, "revision": "persona-catalog-v1-" + "1" * 64}]))
    with pytest.raises(PersonaError, match="revision/digest mismatch"):
        persona_catalog_from_data(catalog_payload(
            [], revision="persona-catalog-v1-" + "1" * 64))
    with pytest.raises(PersonaError, match="personas array"):
        persona_catalog_from_data({"catalog": {"schema": 1, "revision": REVISION, "digest": DIGEST}})
    with pytest.raises(PersonaError):
        persona_catalog_from_data(None)


def test_artifact_entry_validation_rejects_malformed_shapes():
    artifact = persona_artifact_from_data(artifact_payload())
    assert artifact.entry.artifact == "/personas/researcher/INDEX.md"
    assert artifact.entry.version == 1
    assert artifact.entry.firstrun is False
    assert artifact.entry.related_skills == []
    assert artifact.markdown == "# INDEX"

    canonical = persona_artifact_from_data({
        **artifact_payload(),
        "sources": {"SKILL.md": {"sha256": DIGEST}, "GUARDRAILS.md": {"sha256": DIGEST}},
        "version": 2, "firstrun": True, "related_skills": ["hypercli", "hypercli-agents"],
    })
    assert sorted(canonical.entry.sources) == ["GUARDRAILS.md", "SKILL.md"]
    assert (canonical.entry.version, canonical.entry.firstrun, canonical.entry.related_skills) == (
        2, True, ["hypercli", "hypercli-agents"])

    with pytest.raises(PersonaError, match="missing assembled Markdown"):
        persona_artifact_from_data(entry_payload())
    with pytest.raises(PersonaError, match="invalid artifact path"):
        persona_artifact_from_data({**artifact_payload(), "artifact": "/personas/other/INDEX.md"})
    for bad_sources in (
        {"PERSONA.md": {"sha256": DIGEST}},
        {"SKILL.md": {"sha256": DIGEST}, "GUARDRAIL.md": {"sha256": DIGEST}},
        {"PERSONA.md": {"sha256": DIGEST}, "GUARDRAILS.md": {"sha256": DIGEST}},
    ):
        with pytest.raises(PersonaError, match="invalid source digests"):
            persona_artifact_from_data({**artifact_payload(), "sources": bad_sources})
    for bad_meta in (
        {"version": 0}, {"version": True}, {"version": "2"},
        {"firstrun": "true"}, {"firstrun": 1},
        {"related_skills": ["bad/skill"]}, {"related_skills": ["dup", "dup"]},
    ):
        with pytest.raises(PersonaError):
            persona_artifact_from_data({**artifact_payload(), **bad_meta})


def test_empty_string_name_fails_instead_of_falling_back_to_id():
    """ts reads name with ?? (personas.ts:120): the empty string is invalid,
    never silently replaced by the id."""
    with pytest.raises(PersonaError):
        persona_artifact_from_data({**artifact_payload(), "name": ""})


def test_resolve_rejects_non_string_agent_ids_with_the_typed_error(monkeypatch):
    http = Mock()
    api = PersonasAPI(http)
    for bad in (5, True, [], object()):
        with pytest.raises(PersonaError) as error:
            api.resolve(bad)
        assert error.value.code == "agent_id_required"
    http.get.assert_not_called()


def test_resolution_decodes_canonical_and_selected_personas():
    from hypercli.personas import _persona_resolution_from_data

    canonical = _persona_resolution_from_data(resolve_payload(soul="SOUL"), None)
    assert (canonical.source, canonical.persona_id, canonical.revision) == ("canonical", None, None)
    assert (canonical.version, canonical.firstrun, canonical.related_skills) == (None, None, None)
    assert canonical.user == "" and canonical.soul == "SOUL"

    selected = _persona_resolution_from_data(resolve_payload(persona={
        "name": "researcher", "revision": REVISION, "digest": DIGEST,
        "version": 3, "firstrun": True, "related_skills": ["hypercli"]}), None)
    assert (selected.source, selected.persona_id) == ("persona", "researcher")
    assert selected.revision == REVISION and selected.digest == DIGEST
    assert (selected.version, selected.firstrun, selected.related_skills) == (3, True, ["hypercli"])

    with pytest.raises(PersonaError, match="invalid agent_id"):
        _persona_resolution_from_data(resolve_payload(agent_id="not-a-uuid"), None)
    with pytest.raises(PersonaError, match="for exact request"):
        _persona_resolution_from_data(resolve_payload(), "other-agent-id")
    with pytest.raises(PersonaError, match="string or null SOUL and string USER"):
        _persona_resolution_from_data({"agent_id": UUID, "user": {"id": "u", "profile": 5},
                                       "soul": "SOUL", "persona": None}, None)


def test_assert_persona_id_used_by_get():
    assert assert_persona_id("researcher") == "researcher"
    with pytest.raises(PersonaError) as error:
        assert_persona_id("Personalité")
    assert error.value.code == "persona_invalid_id"


def test_canonical_soul_does_not_resolve_persona_or_override_clear():
    assert canonical_soul({"soul": "stored", "persona": "researcher"}) == "stored"
    # A present canonical value wins over the legacy alias whatever it is:
    # null is never-authored/cleared and "" is authored-empty, and the two
    # never collapse. Absent canonical and legacy keys read as None.
    assert canonical_soul({"soul": None, "ui": {"soul": "legacy"}}) is None
    assert canonical_soul({"soul": "", "ui": {"soul": "legacy"}}) == ""
    assert canonical_soul({"ui": {"soul": "legacy"}}) == "legacy"
    assert canonical_soul({"ui": {"soul": None}}) is None
    assert canonical_soul({}) is None
    assert canonical_soul(None) is None
    with pytest.raises(ValueError):
        canonical_soul({"soul": 4})


def test_profile_uses_agents_endpoint_not_product_or_files():
    product, backend = Mock(), Mock()
    api = UserAPI(product, profile_http=backend)
    api.get_profile()
    backend.get.assert_called_once_with("/users/profile")
    api.update_profile(None)
    backend.patch.assert_called_once_with("/users/profile", json={"profile": None})
    assert not product.mock_calls


def test_selector_update_preserves_omission_and_explicit_clear(monkeypatch):
    api = Deployments(Mock(), api_key="test", api_base="https://example.test/agents")
    patch = Mock(return_value={"id": "agent", "meta": {"soul": "stored"}})
    monkeypatch.setattr(api, "_patch", patch)
    monkeypatch.setattr(api, "resolve_agent_id", lambda value: value)
    for value in ["researcher", None]:
        agent = api.update("agent", persona=value)
        patch.assert_called_with("/deployments/agent", json={"persona": value})
        assert canonical_soul(agent.meta) == "stored"
    api.update("agent", soul="new")
    patch.assert_called_with("/deployments/agent", json={"soul": "new"})
