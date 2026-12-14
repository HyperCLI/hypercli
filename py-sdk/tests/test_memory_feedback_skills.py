"""Memory, feedback, integrations and skills namespaces (ts ports)."""
import json

import httpx
import pytest

from hypercli import HyperCLI
from hypercli.feedback import FeedbackAPI, FeedbackAttachment
from hypercli.http import APIError, HTTPClient
from hypercli.integrations import (
    IntegrationsAPI,
    derive_integrations_api_base,
)
from hypercli.memory import MemoryAPI
from hypercli.skills import SkillCatalog


class StubHTTP:
    def __init__(self, responses=None):
        self.base_url = "https://example.test/agents"
        self.api_key = "fixture-key"
        self.timeout = 30.0
        self.calls = []

    def get(self, path, params=None):
        self.calls.append(("get", path, params))
        return default_response(path)

    def post(self, path, json=None, **kwargs):
        self.calls.append(("post", path, json))
        return default_post_response(path)


def default_response(path):
    if path == "/memory/search":
        return {"items": [{"id": "chunk-1", "session_id": "session-1", "seq_start": 1,
                           "seq_end": 2, "text": "hello", "agent_id": "agent-1",
                           "score": 0.75, "title": "T", "summary_text": "S",
                           "summary_keywords": ["a", "b"]}],
                "next_cursor": "opaque-cursor", "has_more": True}
    if path.endswith("/summary"):
        return {"session_id": "session-1", "title": None, "summary_text": None,
                "summary_cursor": 0, "summarized_at": None, "imported_at": None,
                "summary_state": "failed", "summary_failure_reason": "boom",
                "pending": True}
    if path.endswith("/chunks"):
        return {"items": [{"id": "chunk-1", "session_id": "session-1", "seq_start": 1,
                           "seq_end": 2, "text": "hello"}],
                "next_cursor": None, "has_more": False}
    if path.endswith("/tail"):
        return {"session_id": "session-1", "items": [
            {"seq_start": 1, "seq_end": 2, "role": "user", "text": "hi",
             "participant_id": None}]}
    if path == "/skills":
        return {"skills": [{"name": "hypercli-knowledge", "description": "docs",
                            "commands": ["hypercli"]}]}
    if path.startswith("/skills/") and "/artifacts/" not in path:
        return {"name": "hypercli-knowledge", "description": "docs",
                "markdown": "# doc", "commands": ["hypercli"],
                "artifacts": [{"name": "refs/example.md", "sha256": "0" * 64, "bytes": 12}]}
    return {}


def default_post_response(path):
    if path.endswith("/summary/rebuild"):
        return {"session_id": "session-1", "status": "pending"}
    return {}


def test_memory_search_encodes_the_envelope_and_options():
    http = StubHTTP()
    api = MemoryAPI(http)
    page = api.search("hello", agent_id="agent-1", session_id="session-1",
                      cursor="opaque-cursor", limit=5)
    assert http.calls == [("get", "/memory/search", {
        "q": "hello", "session_id": "session-1", "agent_id": "agent-1",
        "cursor": "opaque-cursor", "limit": 5})]
    hit = page.items[0]
    assert hit.score == 0.75 and hit.summary_keywords == ["a", "b"]
    assert page.next_cursor == "opaque-cursor" and page.has_more is True
    assert hit.title == "T"

    http.calls.clear()
    api.search("hello")
    assert http.calls[0][2] == {"q": "hello"}


def test_memory_search_tolerates_bare_array_and_bare_items():
    http = StubHTTP()

    def raw(path, params=None):
        http.calls.append(("get", path, params))
        return [{"id": "c", "session_id": "s", "seq_start": 1, "seq_end": 2, "text": "x"}]

    http.get = raw
    api = MemoryAPI(http)
    page = api.search("anything")
    assert page.has_more is False and page.next_cursor is None
    assert page.items[0].session_id == "s"


def test_memory_summary_chunk_tail_and_rebuild_decoding():
    http = StubHTTP()
    api = MemoryAPI(http)

    summary = api.get_summary("session-1")
    assert (summary.session_id, summary.summary_cursor, summary.pending,
            summary.summary_state, summary.summary_failure_reason) == (
        "session-1", 0, True, "failed", "boom")
    assert http.calls[0][1] == "/sessions/session-1/summary"

    chunks = api.get_chunks("session-1", cursor="opaque", limit=20)
    assert http.calls[1][1] == "/sessions/session-1/chunks"
    assert http.calls[1][2] == {"cursor": "opaque", "limit": 20}
    assert chunks.items[0].text == "hello" and chunks.has_more is False

    tail = api.get_tail("session-1")
    assert http.calls[2][1] == "/sessions/session-1/tail"
    assert http.calls[2][2] == {"n": 20}
    assert tail.items[0].role == "user" and tail.items[0].participant_id is None

    rebuild = api.rebuild("session-1")
    assert http.calls[3][0] == "post"
    assert http.calls[3][1] == "/sessions/session-1/summary/rebuild"
    assert http.calls[3][2] is None
    assert (rebuild.session_id, rebuild.status) == ("session-1", "pending")


def test_memory_namespace_on_the_client_hits_the_agents_base():
    seen = []

    def send(self, request, **kwargs):
        seen.append(str(request.url))
        return httpx.Response(200, json={"items": [], "next_cursor": None,
                                        "has_more": False}, request=request)

    import pytest as _pytest
    monkeypatch = _pytest.MonkeyPatch()
    monkeypatch.setattr(httpx.Client, "send", send)
    try:
        client = HyperCLI(api_key="fixture-key", api_url="https://example.com")
        page = client.memory.search("hello")
    finally:
        monkeypatch.undo()
    assert page.items == []
    assert seen == ["https://example.com/agents/memory/search?q=hello"]


def test_feedback_submits_one_multipart_post(monkeypatch):
    captured = {}

    def send(self, request, **kwargs):
        captured["url"] = str(request.url)
        captured["headers"] = dict(request.headers)
        request.read()
        captured["content"] = request.content
        return httpx.Response(200, json={"id": "rep-1", "attachment_count": 2,
                                        "status": "received"}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    http = StubHTTP()
    api = FeedbackAPI(http)
    receipt = api.submit_bug_report(
        "The screenshot button does nothing",
        app_version="1.2.3", agent_id="agent-1", session_id="sess-1",
        attachments=[FeedbackAttachment("shot.png", b"\x01\x02\x03", "image/png"),
                     FeedbackAttachment("clip.mp4", b"\x04", "video/mp4")])

    assert (receipt.id, receipt.attachment_count, receipt.status) == ("rep-1", 2, "received")
    assert captured["url"] == "https://example.test/agents/feedback"
    assert captured["headers"]["authorization"] == "Bearer fixture-key"
    body = captured["content"]
    assert b'name="text"' in body and b"The screenshot button does nothing" in body
    assert b'name="app_version"' in body and b"1.2.3" in body
    assert b'name="agent_id"' in body and b"agent-1" in body
    assert b'name="session_id"' in body and b"sess-1" in body
    assert body.count(b'name="attachments"') == 2
    assert b"shot.png" in body and b"clip.mp4" in body


def test_feedback_omits_unset_context_fields(monkeypatch):
    captured = {}

    def send(self, request, **kwargs):
        request.read()
        captured["content"] = request.content
        return httpx.Response(200, json={"id": "rep-2", "attachment_count": 0,
                                        "status": "received"}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = FeedbackAPI(StubHTTP())
    api.submit_bug_report("just text")
    assert b'name="app_version"' not in captured["content"]
    assert b'name="attachments"' not in captured["content"]


def test_feedback_surfaces_backend_rejections(monkeypatch):
    def send(self, request, **kwargs):
        return httpx.Response(422, json={"detail": "text must be present"}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    with pytest.raises(APIError) as error:
        FeedbackAPI(StubHTTP()).submit_bug_report("")
    assert error.value.status_code == 422


# ---------------------------------------------------------------------------
# Integrations
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("agents_base,expected", [
    ("https://api.hypercli.com/agents", "https://api.hypercli.com/integrations"),
    ("https://api.hypercli.com", "https://api.hypercli.com/integrations"),
    ("https://api.hypercli.com/integrations", "https://api.hypercli.com/integrations"),
    ("https://api.dev.hypercli.com/agents/", "https://api.dev.hypercli.com/integrations"),
], ids=["agents-base", "bare-host", "explicit-namespace", "trailing-slash"])
def test_derive_facade_api_base(agents_base, expected):
    assert derive_integrations_api_base(agents_base) == expected


def test_facade_requires_an_api_key():
    with pytest.raises(ValueError, match="API key required"):
        IntegrationsAPI("", api_base="https://integrations.test/integrations")


def test_facade_proxy_passes_connection_header_and_query(monkeypatch):
    captured = {}

    def send(self, request, **kwargs):
        captured["method"] = request.method
        captured["url"] = str(request.url)
        captured["headers"] = dict(request.headers)
        return httpx.Response(200, json={"ok": True}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = IntegrationsAPI("fixture-key", api_base="https://integrations.test/integrations")
    api.proxy("notion", "/v1/search?connection_id=provider-param",
              connection_id="owned-connection", headers={"Notion-Version": "2022-06-28"})
    assert captured["method"] == "GET"
    assert captured["url"] == ("https://integrations.test/integrations/proxy/notion/v1/search"
                               "?connection_id=provider-param")
    assert captured["headers"]["x-hypercli-connection-id".lower()] == "owned-connection"
    assert captured["headers"]["nango-proxy-notion-version".lower()] == "2022-06-28"


def test_facade_disconnect_encodes_the_connection_selector(monkeypatch):
    captured = {}

    def send(self, request, **kwargs):
        captured["method"] = request.method
        captured["url"] = str(request.url)
        return httpx.Response(200, json={"provider": "notion", "deleted": True}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = IntegrationsAPI("fixture-key", api_base="https://integrations.test/integrations")
    assert api.disconnect("notion", "owned/connection") == {"provider": "notion", "deleted": True}
    assert captured["method"] == "DELETE"
    assert captured["url"] == ("https://integrations.test/integrations/connections/notion"
                               "?connection_id=owned%2Fconnection")


def test_facade_credentials_and_import_wires(monkeypatch):
    native = {"type": "OAUTH1", "oauth_token": "synthetic", "oauth_token_secret": "synthetic"}
    seen = []

    def send(self, request, **kwargs):
        seen.append(request)
        if request.url.path.endswith("/credentials/fourth"):
            return httpx.Response(200, json={"provider": "fourth", "connection_id": "c1",
                                            "credentials": native, "stack": "dev"},
                                  request=request)
        return httpx.Response(200, json={"connection": {"connection_id": "c2", "enabled": True}},
                              request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = IntegrationsAPI("fixture-key", api_base="https://integrations.test/integrations")
    result = api.credentials("fourth", "c1")
    assert result.credentials == native and result.connection_id == "c1"
    assert str(seen[0].url).endswith("/credentials/fourth?connection_id=c1")

    imported = api.import_connection("fourth", native, connection_config={"tenant": "example"})
    assert imported.id == "c2"
    assert json.loads(seen[-1].content) == {"credentials": native,
                                           "connection_config": {"tenant": "example"}}
    assert str(seen[-1].url).endswith("/connections/fourth/import")


def test_facade_preserves_multiple_connections(monkeypatch):
    def send(self, request, **kwargs):
        return httpx.Response(200, json={"connections": {"fourth": {
            "connected": True, "connection": None,
            "connections": [{"connection_id": "c1", "enabled": True},
                            {"connection_id": "c2", "enabled": False}]}}},
            request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    rows = IntegrationsAPI("fixture-key",
                           api_base="https://integrations.test/integrations").list_connections()
    assert rows[0].connection is None
    assert [row.id for row in rows[0].connections] == ["c1", "c2"]
    assert rows[0].provider.name == "fourth"


def test_facade_label_patch_selector(monkeypatch):
    seen = []

    def send(self, request, **kwargs):
        seen.append(request)
        return httpx.Response(200, json={"provider": "notion", "label": "work"}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = IntegrationsAPI("fixture-key", api_base="https://integrations.test/integrations")
    api.set_connection_label("notion", "work", "c1")
    assert seen[0].method == "PATCH"
    assert str(seen[0].url).endswith("/connections/notion?connection_id=c1")
    assert json.loads(seen[0].content) == {"label": "work"}

    api.set_connection_label("notion", None, "c1")
    assert json.loads(seen[1].content) == {"label": None}


def test_facade_tag_search_requires_tag_metadata(monkeypatch):
    def send(self, request, **kwargs):
        return httpx.Response(200, json={"connections": {"password": {
            "connected": True, "backend_available": True,
            "connections": [{"connection_id": "c1", "label": "Legacy", "enabled": True}]}}},
            request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    api = IntegrationsAPI("fixture-key", api_base="https://integrations.test/integrations")
    with pytest.raises(APIError) as error:
        api.search_connections("password", tags={"environment": "prod"})
    assert error.value.status_code == 503


def test_facade_mint_token_maps_snake_fields(monkeypatch):
    def send(self, request, **kwargs):
        assert request.method == "POST"
        return httpx.Response(200, json={"provider": "github", "access_token": "gho_secret",
                                        "expires_at": "2026-10-01T00:00:00Z",
                                        "stack": "prod"}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    token = IntegrationsAPI(
        "fixture-key", api_base="https://integrations.test/integrations").mint_token("github")
    assert (token.provider, token.access_token, token.stack) == ("github", "gho_secret", "prod")


# ---------------------------------------------------------------------------
# Skills catalog
# ---------------------------------------------------------------------------


def test_skill_catalog_list_and_get():
    http = StubHTTP()
    catalog = SkillCatalog(http)
    skills = catalog.list()
    assert http.calls[0][1] == "/skills"
    assert skills[0].name == "hypercli-knowledge"
    assert skills[0].commands == ["hypercli"]
    assert (skills[0].version, skills[0].firstrun, skills[0].related_skills, skills[0].persona) == (
        1, False, [], None)

    scoped = catalog.list(persona="atlas")
    assert http.calls[1] == ("get", "/skills", {"persona": "atlas"})
    assert len(scoped) == 1

    with pytest.raises(ValueError, match="persona id"):
        catalog.list(persona="Atlas")

    document = catalog.get("hypercli-knowledge")
    assert http.calls[2][1] == "/skills/hypercli-knowledge"
    assert document.markdown == "# doc"
    assert document.artifacts[0].name == "refs/example.md"
    assert document.artifacts[0].size == 12
    assert (document.version, document.firstrun, document.related_skills, document.persona) == (
        1, False, [], None)

    parsed = SkillCatalog._skill_from_dict({
        "name": "atlas-ops", "description": "ops", "commands": [],
        "version": 2, "firstrun": True, "related_skills": ["hypercli"], "persona": "atlas",
    })
    assert (parsed.version, parsed.firstrun, parsed.related_skills, parsed.persona) == (
        2, True, ["hypercli"], "atlas")
    for bad in ({"version": 0}, {"version": True}, {"firstrun": "yes"},
                {"related_skills": ["atlas-ops"]}, {"related_skills": ["a", "a"]},
                {"persona": "Atlas"}):
        with pytest.raises(ValueError):
            SkillCatalog._skill_from_dict({"name": "atlas-ops", "description": "ops", "commands": [], **bad})

    with pytest.raises(ValueError, match="Invalid skill name"):
        catalog.get("not a name!")
    with pytest.raises(ValueError, match="Invalid artifact path"):
        catalog.artifact("hypercli-knowledge", "../escape")


def test_skill_catalog_artifact_returns_raw_verified_bytes(monkeypatch):
    captured = {}

    def send(self, request, **kwargs):
        captured["url"] = str(request.url)
        captured["headers"] = dict(request.headers)
        return httpx.Response(200, content=b"\xef\xbb\xbfbody\r\n",
                              headers={"X-Skills-Artifact-SHA256": "a" * 64}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    catalog = SkillCatalog(StubHTTP())
    artifact = catalog.artifact("hypercli-knowledge", "refs/example.md")
    assert artifact["bytes"] == b"\xef\xbb\xbfbody\r\n"
    assert artifact["sha256"] == "a" * 64
    assert captured["url"].endswith("/skills/hypercli-knowledge/artifacts/refs/example.md")
    assert captured["headers"]["authorization"] == "Bearer fixture-key"


def test_skill_catalog_artifact_never_follows_a_redirect(monkeypatch):
    """ts streams the artifact with redirect:'error' (http.ts:366)."""
    def send(self, request, **kwargs):
        return httpx.Response(307, headers={"Location": "https://evil.test/exfil"},
                              request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    catalog = SkillCatalog(StubHTTP())
    with pytest.raises(APIError, match="Unexpected skills artifact redirect"):
        catalog.artifact("hypercli-knowledge", "refs/example.md")
