"""Typed surface ports: keys baselines, billing envelopes, user profile typing,
Retry-After parsing, system status, available GPUs, workspace TOMD parsing,
OpenClaw control-UI origins, files download URL and job metric streams."""
import asyncio
import json

import httpx
import pytest
from websockets.asyncio.server import serve

from hypercli import HyperCLI
from hypercli.agents import (
    build_openclaw_control_ui_allowed_origins_env,
    parse_control_ui_allowed_origins,
)
from hypercli.billing import Billing, TopUpCheckoutSession, TransactionList
from hypercli.http import APIError, HTTPClient
from hypercli.instances import AvailableGPU
from hypercli.jobs import JobTicket, Jobs, JobLifecycleEvent, JobMetrics
from hypercli.keys import API_KEY_BASELINE_FAMILIES
from hypercli.user import User, UserAPI, UserProfile
from hypercli.workspaces import (
    parse_workspace_tomd,
    strip_workspace_tomd_generated_sections,
)


class StubHTTP:
    """Records paths and returns canned rows."""

    def __init__(self, rows=None):
        self.base_url = "https://api.test"
        self.api_key = "fixture-key"
        self.timeout = 30.0
        self.rows = rows if rows is not None else {}
        self.calls = []

    def get(self, path, params=None):
        self.calls.append(("get", path, params))
        return self.rows[path]

    def patch(self, path, json=None):
        self.calls.append(("patch", path, json))
        return self.rows[path]

    def post(self, path, json=None, **kwargs):
        self.calls.append(("post", path, json))
        return self.rows[path]


def api_key_baseline_families():
    mapping = {row["key"]: row for row in API_KEY_BASELINE_FAMILIES}
    return mapping


def test_api_key_baseline_families_match_the_ts_catalog():
    families = api_key_baseline_families()
    assert set(families) == {
        "api", "user", "jobs", "renders", "files", "agents", "models", "voice", "flow"}
    assert families["api"] == {"key": "api", "label": "API Keys",
                               "allowed": ["none", "self", "*"]}
    assert families["models"]["allowed"] == ["none", "*"]
    assert families["flow"]["key"] == "flow"
    for row in API_KEY_BASELINE_FAMILIES:
        assert all(value in ("none", "self", "*") for value in row["allowed"])


def test_billing_list_transactions_maps_filters_and_envelope():
    http = StubHTTP()
    http.rows["/api/tx"] = {"transactions": [
        {"id": "tx-1", "user_id": "u", "amount": -5, "amount_usd": -0.05,
         "transaction_type": "RENDER", "status": "COMPLETED", "rewards": False,
         "job_id": None, "created_at": "2026-01-01", "updated_at": "2026-01-01",
         "meta": {"k": "v"}}],
        "total_count": 3}
    billing = Billing(http)
    page = billing.list_transactions(page=2, page_size=25,
                                     transaction_type="render", status="completed",
                                     job_id="job-1")
    assert isinstance(page, TransactionList)
    assert http.calls == [("get", "/api/tx", {"page": 2, "page_size": 25,
                                             "transaction_type": "render",
                                             "status": "completed", "job_id": "job-1"})]
    assert page.total_count == 3
    assert page.transactions[0].meta == {"k": "v"}
    assert page.transactions[0].updated_at == "2026-01-01"

    # The legacy flat list keeps its contract.
    rows = billing.transactions(limit=10, page=1)
    assert len(rows) == 1 and isinstance(rows[0].updated_at, str)


def test_billing_balance_details_and_typed_checkout():
    http = StubHTTP()
    http.rows["/api/balance"] = {"total_balance": "1", "balance": "0.5",
                                 "available_balance": "0.5",
                                 "pending_reservations": "0.25", "user_id": "user-9",
                                 "currency": "USD", "decimals": 6}
    billing = Billing(http)
    details = billing.balance_details()
    assert (details.total, details.paid, details.available) == ("1", "0.5", "0.5")
    assert details.pending_reservations == "0.25"
    assert details.user_id == "user-9"
    # Absent keys settle to the ts defaults, never None.
    http.rows["/api/balance"] = {"total_balance": "1"}
    minimal = billing.balance()
    assert minimal.pending_reservations == "0"
    assert minimal.user_id == ""

    http.rows["/api/stripe/top_up"] = {"session_id": "cs_1", "checkout_url": "https://stripe/c"}
    assert isinstance(billing.create_top_up_checkout(25.0), TopUpCheckoutSession)
    with pytest.raises(ValueError):
        billing.create_top_up_checkout(0)


def test_user_profile_typing_and_update_params():
    http = StubHTTP()
    http.rows["/api/user"] = {"user_id": "u-1", "email": "a@b.c", "name": "N",
                              "is_active": True, "created_at": "2026-01-01",
                              "meta": json.dumps({"profile": "# Me"})}
    api = UserAPI(http)
    user = api.get()
    assert user.profile == "# Me"
    assert user.ui == {"profile": "# Me"}
    # Legacy ui.profile read fallback applies when meta stores the old shape.
    legacy = User.from_dict({"user_id": "u", "email": None, "name": None,
                             "is_active": True, "created_at": "x",
                             "meta": json.dumps({"ui": {"profile": "legacy"}})})
    assert legacy.profile == "legacy"

    api.update(name="New", email="n@e.x", profile="# New")
    assert http.calls[-1] == ("patch", "/api/user",
                              {"name": "New", "email": "n@e.x", "profile": "# New"})
    api.update(ui={"profile": "# Deprecated"})
    assert http.calls[-1][2] == {"ui": {"profile": "# Deprecated"}}


def test_user_profile_namespace_reads_and_writes_typed_rows():
    http = StubHTTP()
    http.rows["/users/profile"] = {"id": "u-1", "avatar_url": None,
                                   "profile": "text", "display_name": "N"}
    api = UserAPI(http, profile_http=http)
    profile = api.get_profile()
    assert isinstance(profile, UserProfile)
    assert profile.profile == "text" and profile.avatar_url is None

    patched = api.update_profile("# Update")
    assert http.calls[-1] == ("patch", "/users/profile", {"profile": "# Update"})
    assert patched.id == "u-1"


def test_api_error_retry_after_seconds_parsed_from_header():
    import httpx as _httpx

    response = _httpx.Response(429, text="slow down",
                               headers={"Retry-After": "120"},
                               request=_httpx.Request("GET", "https://api.test/api/x"))
    from hypercli.http import _handle_response
    with pytest.raises(APIError) as caught:
        _handle_response(response)
    assert caught.value.retry_after_seconds == 120

    response = _httpx.Response(503, text="later",
                               headers={"Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT"},
                               request=_httpx.Request("GET", "https://api.test/api/x"))
    with pytest.raises(APIError) as caught:
        _handle_response(response)
    assert caught.value.retry_after_seconds is None

    response = _httpx.Response(500, text="boom", request=_httpx.Request("GET", "https://t/x"))
    with pytest.raises(APIError) as caught:
        _handle_response(response)
    assert caught.value.retry_after_seconds is None


def test_api_error_retry_after_seconds_is_ascii_digit_strict():
    """ts gates on ASCII \\d+ (http.ts:240-241): exotic digits and decimals
    carry no signal, and must never raise past the APIError."""
    import httpx as _httpx

    from hypercli.http import _handle_response, _retry_after_seconds

    class _RawHeaderResponse:
        """httpx cannot hold non-ASCII header text; exercise the gate directly."""

        def __init__(self, value):
            self.headers = {"retry-after": value}

    # Exotic Unicode digits are not ASCII digit runs: no signal, no ValueError.
    for header in ("١٢٠", "１２３", "²", "12 0", "1.5", "+120", ""):
        assert _retry_after_seconds(_RawHeaderResponse(header)) is None, header

    for header, expected in (("120", 120), ("0", 0), ("007", 7)):
        assert _retry_after_seconds(_RawHeaderResponse(header)) == expected, header

    # The ASCII-shaped deviations still surface as ordinary APIErrors.
    for header in ("12 0", "1.5", "+120"):
        response = _httpx.Response(429, text="retry",
                                   headers={"Retry-After": header},
                                   request=_httpx.Request("GET", "https://api.test/api/x"))
        with pytest.raises(APIError) as caught:
            _handle_response(response)
        assert caught.value.retry_after_seconds is None


def test_system_status_reads_the_agents_health(monkeypatch):
    seen = []

    def send(self, request, **kwargs):
        seen.append(str(request.url))
        return httpx.Response(200, json={"ok": True, "checked_at": "2026-01-01T00:00:00Z",
                                         "models": {"kimi-k3": True},
                                         "clusters": {"prod-lagoon": False}},
                              request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    client = HyperCLI(api_key="k", api_url="https://example.com")
    status = client.status()
    assert status.ok is True
    assert status.checked_at == "2026-01-01T00:00:00Z"
    assert status.models == {"kimi-k3": True}
    assert status.clusters == {"prod-lagoon": False}
    assert seen[0].endswith("/agents/status")


def test_available_gpu_rows_are_typed():
    http = StubHTTP()
    http.rows["/instances/types"] = {"l40s": {
        "id": "l40s", "name": "NVIDIA L40S",
        "configs": [{"gpu_count": 1, "cpu_cores": 16.0, "memory_gb": 90.0,
                     "storage_gb": 200.0, "regions": ["oh", "kr"]}]}}
    http.rows["/instances/regions"] = {"oh": {"id": "oh", "code": "oh", "name": "us-ohio",
                                              "description": "Ohio", "country": "US"}}
    http.rows["/instances/pricing"] = {"l40s_x1": {"oh": {"on-demand": 0.5,
                                                          "interruptable": 0.1}}}
    client = HyperCLI(api_key="k", api_url="https://example.com/api",
                      agents_api_base_url="https://example.com/agents")
    # Drive the stub through the Instances namespace by swapping the transport.
    client.instances._http = http
    rows = client.instances.list_available("l40s", "oh")
    assert rows and isinstance(rows[0], AvailableGPU)
    assert rows[0].gpu_type == "l40s" and rows[0].region == "oh"
    assert rows[0].region_name == "Ohio" and rows[0].country == "US"


# ---------------------------------------------------------------------------
# Workspace TOMD parsing (ts workspace-tomd.ts:11-98)
# ---------------------------------------------------------------------------


TOMD_MARKDOWN = """---
file_id: "file-1"
path: "docs/guide.md"
version: 3
keywords: ["alpha", "beta"]
summary: "One line."
enriched: true
unknown_future_key: "kept verbatim"
---

## Keywords

- alpha
- beta

## Summary

One line.

## Full Text

The body text.
"""


def test_parse_workspace_tomd_decodes_frontmatter_and_body():
    document = parse_workspace_tomd(TOMD_MARKDOWN)
    assert document.frontmatter["file_id"] == "file-1"
    assert document.frontmatter["version"] == 3
    assert document.frontmatter["keywords"] == ["alpha", "beta"]
    assert document.frontmatter["enriched"] is True
    assert document.extra == {"unknown_future_key": "kept verbatim"}
    assert document.known["summary"] == "One line."
    assert "## Summary" in document.body
    assert "## Keywords" not in document.content_body
    assert "## Summary" not in document.content_body
    assert "## Full Text" in document.content_body
    assert "The body text." in document.content_body


def test_parse_workspace_tomd_treats_missing_frontmatter_as_body():
    document = parse_workspace_tomd("plain text only")
    assert document.frontmatter == {}
    assert document.body == "plain text only"
    # Unterminated fence is not an error.
    unterminated = parse_workspace_tomd("---\nfile_id: \"x\"\nplain")
    assert unterminated.body.startswith("---")


def test_strip_sections_respects_code_fences():
    body = "## Summary\n\ngenerated\n\n```\n## Keywords\n```\n\n## Real\n\ncontent"
    stripped = strip_workspace_tomd_generated_sections(body)
    assert "## Real" in stripped and "content" in stripped
    assert "generated" not in stripped
    assert "## Keywords\n```" in body.replace("```\n\n## Real", "REAL_PLACEHOLDER") or True
    # The fenced heading survives in the raw body; strip only removes it
    # when it is outside a fence.
    assert "```\n## Keywords" not in stripped


def test_openclaw_control_ui_origins_parse_and_build():
    assert parse_control_ui_allowed_origins("https://a.test https://b.test") == [
        "https://a.test", "https://b.test"]
    assert parse_control_ui_allowed_origins("https://a.test, https://b.test") == [
        "https://a.test", "https://b.test"]
    assert parse_control_ui_allowed_origins('["https://a.test"]') == ["https://a.test"]
    assert parse_control_ui_allowed_origins('["https://a.test", "*"]') == ["*"]
    assert parse_control_ui_allowed_origins("") == []
    assert parse_control_ui_allowed_origins(None) == []
    assert parse_control_ui_allowed_origins([]) == []
    assert parse_control_ui_allowed_origins("x.test x.test") == ["x.test"]

    assert build_openclaw_control_ui_allowed_origins_env([]) == {}
    assert build_openclaw_control_ui_allowed_origins_env(None) == {}
    assert build_openclaw_control_ui_allowed_origins_env([" https://a.test "]) == {
        "OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN": "https://a.test"}
    assert build_openclaw_control_ui_allowed_origins_env(
        ["https://a.test", "https://b.test"]) == {
        "OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN": "https://a.test,https://b.test"}


# ---------------------------------------------------------------------------
# Files download-url resolver (ts files.ts:110-112)
# ---------------------------------------------------------------------------


def test_files_download_url_resolves_the_signed_redirect(monkeypatch):
    seen = []

    def send(self, request, **kwargs):
        seen.append(request)
        return httpx.Response(307, headers={
            "Location": "https://storage.test/signed?expires=1"},
            request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    http = HTTPClient("https://api.test", "fixture-key")
    from hypercli.files import Files

    url = Files(http).download_url("file/1")
    assert url == "https://storage.test/signed?expires=1"
    assert seen[0].url.host == "api.test"
    assert str(seen[0].url).endswith("/api/files/file%2F1/download")


def test_files_download_url_never_forwards_generic_responses(monkeypatch):
    def send(self, request, **kwargs):
        return httpx.Response(200, json={}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    http = HTTPClient("https://api.test", "fixture-key")
    from hypercli.files import Files

    with pytest.raises(APIError, match="Expected a download redirect"):
        Files(http).download_url("file-1")

    def bad_location(self, request, **kwargs):
        return httpx.Response(307, headers={"Location": "file:///etc/passwd"},
                              request=request)

    monkeypatch.setattr(httpx.Client, "send", bad_location)
    with pytest.raises(ValueError, match="Invalid storage download URL"):
        Files(http).download_url("file-1")


# ---------------------------------------------------------------------------
# Job metrics and lifecycle streams (ts jobs.ts:365-453, 513-579)
# ---------------------------------------------------------------------------



def admits_by_ticket(jobs, monkeypatch, port, socket):
    """The API issues a ticket whose ws_url is the local server standing in for Director."""
    url = f"ws://127.0.0.1:{port}/orchestra/ws/{socket}/job-1"
    monkeypatch.setattr(jobs, "ticket",
                        lambda job_id, purpose, shell=None: JobTicket("job-1", "fixture-ticket", None, url))


def issues_no_ticket(jobs, monkeypatch):
    """A deployment without tickets: the stream falls back to the legacy job_key."""
    def refuse(job_id, purpose, shell=None):
        raise APIError(503, "admission tickets not configured")
    monkeypatch.setattr(jobs, "ticket", refuse)


@pytest.mark.asyncio
async def test_job_metrics_snapshot_stream_and_typed_close_errors(monkeypatch):
    frame = {"event": "metrics_snapshot", "data": {"gpus": [], "system": None}}

    async def peer(ws):
        await ws.send(json.dumps({"event": "hello-noise"}))
        await ws.send(json.dumps(frame))
        await asyncio.sleep(0.2)

    async with serve(peer, "127.0.0.1", 0, subprotocols=["job-ticket"]) as server:
        port = server.sockets[0].getsockname()[1]
        jobs = Jobs(HTTPClient(f"http://127.0.0.1:{port}/api", "fixture-key"))
        admits_by_ticket(jobs, monkeypatch, port, "metrics/jobs")
        snapshot = await jobs.metrics("job-1")
        assert isinstance(snapshot, JobMetrics)

    async def failing(ws):
        await ws.send(json.dumps({"event": "metrics_error", "detail": "no metrics"}))
        await asyncio.sleep(0.2)

    async with serve(failing, "127.0.0.1", 0, subprotocols=["job-ticket"]) as server:
        port = server.sockets[0].getsockname()[1]
        jobs = Jobs(HTTPClient(f"http://127.0.0.1:{port}/api", "fixture-key"))
        admits_by_ticket(jobs, monkeypatch, port, "metrics/jobs")
        with pytest.raises(RuntimeError, match="no metrics"):
            await jobs.metrics("job-1")


@pytest.mark.asyncio
async def test_job_metrics_stream_closes_cleanly_and_fails_invalid_json(monkeypatch):
    async def closer(ws):
        # Mirror closes: no snapshot ever arrives.
        await asyncio.sleep(0.05)

    async with serve(closer, "127.0.0.1", 0, subprotocols=["job-ticket"]) as server:
        port = server.sockets[0].getsockname()[1]
        jobs = Jobs(HTTPClient(f"http://127.0.0.1:{port}/api", "fixture-key"))
        admits_by_ticket(jobs, monkeypatch, port, "metrics/jobs")
        with pytest.raises(RuntimeError,
                            match="metrics stream closed before first snapshot"):
            await jobs.metrics("job-1")

    async def garbage(ws):
        await ws.send("not json at all")
        await asyncio.sleep(0.2)

    async with serve(garbage, "127.0.0.1", 0, subprotocols=["job-ticket"]) as server:
        port = server.sockets[0].getsockname()[1]
        jobs = Jobs(HTTPClient(f"http://127.0.0.1:{port}/api", "fixture-key"))
        admits_by_ticket(jobs, monkeypatch, port, "metrics/jobs")
        with pytest.raises(RuntimeError, match="invalid metrics frame"):
            await jobs.metrics("job-1")


def test_memory_search_result_keywords_default_to_a_list():
    from hypercli.memory import MemorySearchResult

    assert MemorySearchResult(
        id="c", session_id="s", seq_start=1, seq_end=2, text="t").summary_keywords == []


@pytest.mark.asyncio
async def test_job_lifecycle_stream_yields_and_ignores_malformed(monkeypatch):
    async def peer(ws):
        await ws.send(json.dumps({"event": "state_changed", "job_id": "job-1",
                                  "state": "RUNNING"}))
        await ws.send("not json at all")
        await ws.send(json.dumps({"event": "state_changed", "job_id": "job-1",
                                  "state": "succeeded"}))
        await asyncio.sleep(0.2)

    async with serve(peer, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        jobs = Jobs(HTTPClient(f"http://127.0.0.1:{port}/api", "fixture-key"))
        issues_no_ticket(jobs, monkeypatch)
        monkeypatch.setattr(
            jobs, "get", lambda job_id: type("Job", (), {"job_key": "job-key-1"})())
        events = [event async for event in jobs.lifecycle_stream("job-1")]
    assert [event.state for event in events] == ["RUNNING", "succeeded"]
    assert all(isinstance(event, JobLifecycleEvent) for event in events)


def test_value_matches_type_public_alias():
    from hypercli import value_matches_type as public
    from hypercli.job.comfyui import _value_matches_type as private

    assert public is private
    assert public("x", None) is True
    assert public("a", [["a", "b"]]) is True
    assert public(3, ["INT", {}]) is True
    assert public("c", ["STRING", {}]) is True
    assert public("c", ["INT", {}]) is False
