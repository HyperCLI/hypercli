"""Deployment extras: desktop URL, captured agent logs, runtime default reset,
delete offerability, Slack install OAuth and the agents-me account reads."""
import asyncio
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import Mock

import httpx
import pytest
from websockets.asyncio.server import serve

from hypercli import HyperCLI
from hypercli.agents import (
    AGENT_STOPPING_DELETE_OFFER_SECONDS,
    Agent,
    AgentCapturedLogsError,
    Deployments,
    is_agent_delete_offerable,
)
from hypercli.http import APIError
from hypercli.runners import Runner


def make_deployments() -> Deployments:
    return HyperCLI(api_key="fixture-key", api_url="https://example.com").deployments


def agent_row(**overrides):
    row = {
        "id": "agent-1", "user_id": "user-1", "state": "RUNNING",
        "hostname": "agent-1.example.test", "routes": {"desktop": {"prefix": "desktop"}},
        "since_seconds": 10, "avatar_audio_url": "https://audio/agent-1.wav",
        "managed": True,
    }
    row.update(overrides)
    return row


# ---------------------------------------------------------------------------
# One-call desktop URL (ts agents.ts:5100-5120)
# ---------------------------------------------------------------------------


def test_desktop_url_returns_signed_url_viewport_and_expiry(monkeypatch):
    calls = []

    def patch(self, path, json=None):
        calls.append(("patch", path, json))
        return agent_row()

    def get(self, path, params=None):
        calls.append(("get", path, params))
        if path.endswith("/token"):
            return {"agent_id": "agent-1", "token": "jwt-token",
                    "expires_at": "2026-10-17T13:00:00+00:00",
                    "desktop_viewport": {"width": 1280, "height": 800}}
        return agent_row()

    monkeypatch.setattr(Deployments, "_patch", patch)
    monkeypatch.setattr(Deployments, "_get", get)
    result = make_deployments().desktop_url("agent-1")
    # py's browser desktop URL keeps the agent-core/_jwt_auth form.
    assert result["url"] == ("https://desktop-agent-1.example.test/_jwt_auth"
                             "?jwt=jwt-token&redirect=vnc_lite.html%3Fresize%3Dscale")
    assert result["viewport"] == {"width": 1280, "height": 800}
    assert result["expires_at"] is not None
    assert [method for method, _, _ in calls] == ["get", "get"]


def test_desktop_url_guards(monkeypatch):
    def get(self, path, params=None):
        if path.endswith("/token"):
            return {"agent_id": "agent-1", "token": "", "expires_at": None}
        return agent_row()

    monkeypatch.setattr(Deployments, "_get", get)
    with pytest.raises(ValueError, match="Desktop token is missing"):
        make_deployments().desktop_url("agent-1")

    def stopped(self, path, params=None):
        if path.endswith("/token"):
            return {"agent_id": "agent-1", "token": "jwt", "expires_at": None}
        return agent_row(state="STOPPED")

    monkeypatch.setattr(Deployments, "_get", stopped)
    with pytest.raises(RuntimeError, match="Start the agent"):
        make_deployments().desktop_url("agent-1")

    def routeless(self, path, params=None):
        if path.endswith("/token"):
            return {"agent_id": "agent-1", "token": "jwt", "expires_at": None}
        # No hostname: the route URL cannot be derived at all.
        return agent_row(routes={}, hostname=None)

    monkeypatch.setattr(Deployments, "_get", routeless)
    with pytest.raises(RuntimeError, match="Desktop route is not enabled"):
        make_deployments().desktop_url("agent-1")


# ---------------------------------------------------------------------------
# Captured logs (ts agents.ts:498-546, 5571-5700)
# ---------------------------------------------------------------------------


SNAPSHOT = {
    "agent_id": "agent-1", "transport": "runner", "logs": None, "unavailable": "offline",
    "captures": [],
}


def test_get_logs_sends_read_options(monkeypatch):
    calls = []

    def get(self, path, params=None):
        calls.append((path, params))
        return {"agent_id": "agent-1", "logs": "hello", "transport": "reef"}

    monkeypatch.setattr(Deployments, "_get", get)
    deployments = make_deployments()
    result = deployments.get_logs("agent-1", source="stdout", generation="previous",
                                  max_bytes=4096, max_lines=100)
    assert result == {"agent_id": "agent-1", "logs": "hello", "transport": "reef"}
    assert calls == [("/deployments/agent-1/logs", {
        "source": "stdout", "generation": "previous", "max_bytes": 4096, "max_lines": 100})]


def test_get_logs_keeps_unavailable_capture_snapshots(monkeypatch):
    error = APIError(409, json.dumps(SNAPSHOT))

    def get(self, path, params=None):
        raise error

    monkeypatch.setattr(Deployments, "_get", get)
    with pytest.raises(AgentCapturedLogsError) as caught:
        make_deployments().get_logs("agent-1")
    assert caught.value.snapshot == SNAPSHOT
    assert caught.value.status_code == 409
    assert isinstance(caught.value, APIError)


def test_get_logs_ordinary_errors_stay_ordinary(monkeypatch):
    def get(self, path, params=None):
        raise APIError(500, "backend hiccup")

    monkeypatch.setattr(Deployments, "_get", get)
    with pytest.raises(APIError) as caught:
        make_deployments().get_logs("agent-1")
    assert type(caught.value) is APIError


def test_get_logs_with_malformed_snapshot_detail_is_not_a_capture_error(monkeypatch):
    def get(self, path, params=None):
        raise APIError(409, "{\"transport\": \"docker\"}")

    monkeypatch.setattr(Deployments, "_get", get)
    with pytest.raises(APIError) as caught:
        make_deployments().get_logs("agent-1")
    assert type(caught.value) is APIError


@pytest.mark.asyncio
async def test_subscribe_logs_replays_history_and_streams(monkeypatch):
    frames = [
        {"event": "log", "log": "first"},
        {"event": "log", "log": "second"},
        {"event": "history_end"},
        {"event": "log", "log": "live"},
    ]

    async def peer(ws):
        for frame in frames:
            await ws.send(json.dumps(frame))
        await asyncio.sleep(0.2)
        await ws.close()

    lines = []
    async with serve(peer, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        deployments = make_deployments()
        deployments._agents_ws_url = f"ws://127.0.0.1:{port}"
        deployments.logs_token = lambda agent_id: {
            "agent_id": agent_id, "token": "fixture-token",
            "expires_at": "2026-01-01", "ws_url": "ignored"}
        deployments.resolve_agent_id = lambda value: "agent-1"

        task = asyncio.create_task(deployments.subscribe_logs("agent-1", lines.append))
        # Follow=True keeps the stream open until the peer closes the socket.
        await asyncio.wait_for(task, 10)

    assert lines == ["first", "second", "live"]


@pytest.mark.asyncio
async def test_subscribe_logs_reads_plain_text_lines(monkeypatch):
    """A pre-envelope or plain-text server stays readable (ts agents.ts:561-569)."""

    async def peer(ws):
        await ws.send("plain line one\n")
        await ws.send(json.dumps("a bare JSON string"))
        await ws.send(json.dumps({"log": "wrong event shape", "event": ["log"]}))
        await ws.send(json.dumps({"event": "log", "log": "structured"}))
        await asyncio.sleep(0.2)
        await ws.close()

    lines = []
    async with serve(peer, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        deployments = make_deployments()
        deployments._agents_ws_url = f"ws://127.0.0.1:{port}"
        deployments.logs_token = lambda agent_id: {
            "agent_id": agent_id, "token": "t", "expires_at": "x", "ws_url": "x"}
        deployments.resolve_agent_id = lambda value: "agent-1"
        await asyncio.wait_for(deployments.subscribe_logs("agent-1", lines.append), 10)
    # Non-JSON and non-event frames degrade to readable lines: the delivered
    # line is the raw frame text, JSON quotes included.
    assert lines == ["plain line one\n", "\"a bare JSON string\"",
                     '{"log": "wrong event shape", "event": ["log"]}', "structured"]


@pytest.mark.asyncio
async def test_subscribe_logs_runner_snapshot_requires_runner_transport(monkeypatch):
    """The STREAM mirror of the REST rule: snapshots must be runner
    captures (ts agents.ts:536-543)."""

    async def peer(ws):
        await ws.send(json.dumps({
            "event": "captured_logs", "agent_id": "agent-1", "logs": "blob",
            "unavailable": None, "captures": [], "transport": "docker"}))
        await asyncio.sleep(0.2)

    async with serve(peer, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        deployments = make_deployments()
        deployments._agents_ws_url = f"ws://127.0.0.1:{port}"
        deployments.logs_token = lambda agent_id: {
            "agent_id": agent_id, "token": "t", "expires_at": "x", "ws_url": "x"}
        deployments.resolve_agent_id = lambda value: "agent-1"
        with pytest.raises(RuntimeError, match="Invalid captured logs snapshot"):
            await asyncio.wait_for(
                deployments.subscribe_logs("agent-1", lambda line: None,
                                           on_captured_logs=lambda snapshot: None), 10)


@pytest.mark.asyncio
async def test_subscribe_logs_history_only_and_runner_snapshots(monkeypatch):
    async def history_peer(ws):
        await ws.send(json.dumps({"event": "log", "log": "replayed"}))
        await ws.send(json.dumps({"event": "history_end"}))
        await asyncio.sleep(0.2)
        await ws.close()

    lines = []
    async with serve(history_peer, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        deployments = make_deployments()
        deployments._agents_ws_url = f"ws://127.0.0.1:{port}"
        deployments.logs_token = lambda agent_id: {
            "agent_id": agent_id, "token": "t", "expires_at": "x", "ws_url": "x"}
        deployments.resolve_agent_id = lambda value: "agent-1"
        await asyncio.wait_for(
            deployments.subscribe_logs("agent-1", lines.append, follow=False), 10)
    assert lines == ["replayed"]

    snapshots = []

    async def runner_peer(ws):
        await ws.send(json.dumps({"event": "captured_logs", **SNAPSHOT}))
        await asyncio.sleep(0.2)

    async with serve(runner_peer, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        deployments = make_deployments()
        deployments._agents_ws_url = f"ws://127.0.0.1:{port}"
        deployments.logs_token = lambda agent_id: {
            "agent_id": agent_id, "token": "t", "expires_at": "x", "ws_url": "x"}
        deployments.resolve_agent_id = lambda value: "agent-1"
        await asyncio.wait_for(
            deployments.subscribe_logs("agent-1", lambda line: None,
                                      on_captured_logs=snapshots.append, follow=False), 10)
    assert snapshots == [{"event": "captured_logs", **SNAPSHOT}]

    async with serve(runner_peer, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        deployments = make_deployments()
        deployments._agents_ws_url = f"ws://127.0.0.1:{port}"
        deployments.logs_token = lambda agent_id: {
            "agent_id": agent_id, "token": "t", "expires_at": "x", "ws_url": "x"}
        deployments.resolve_agent_id = lambda value: "agent-1"
        with pytest.raises(RuntimeError, match="require an on_captured_logs replacement handler"):
            await asyncio.wait_for(
                deployments.subscribe_logs("agent-1", lambda line: None), 10)


# ---------------------------------------------------------------------------
# Runtime default resets and the delete offer (ts agents.ts:1709-1730, 4882-4920)
# ---------------------------------------------------------------------------


def test_is_agent_delete_offerable_matrix():
    assert AGENT_STOPPING_DELETE_OFFER_SECONDS == 300
    hosted = dict(runner=None)
    assert is_agent_delete_offerable(type("A", (), {"state": "STOPPED", "runner": None, "since_seconds": None})())
    for state in ("FAILED", "ARCHIVED", "NO_NAMESPACE"):
        assert is_agent_delete_offerable(type("A", (), {"state": state, "runner": None, "since_seconds": None})())
    assert is_agent_delete_offerable(type("A", (), {
        "state": "STOPPING", "runner": None, "since_seconds": AGENT_STOPPING_DELETE_OFFER_SECONDS})())
    assert not is_agent_delete_offerable(type("A", (), {
        "state": "STOPPING", "runner": None, "since_seconds": AGENT_STOPPING_DELETE_OFFER_SECONDS - 1})())
    assert not is_agent_delete_offerable(type("A", (), {
        "state": "STOPPING", "runner": None, "since_seconds": None})())
    # Without evidence of disconnection, Runner placement requires STOPPED.
    assert is_agent_delete_offerable(type("A", (), {
        "state": "STOPPED", "runner": {"runnerId": "r"}, "since_seconds": None})())
    assert not is_agent_delete_offerable(type("A", (), {
        "state": "STOPPING", "runner": {"runnerId": "r"},
        "since_seconds": 10_000})())
    # A running hosted Agent cannot be deleted.
    assert not is_agent_delete_offerable(type("A", (), {"state": "RUNNING", "runner": None, "since_seconds": None})())


def test_offline_runner_delete_offer_uses_matching_presence(monkeypatch):
    runner_id = "00000000-0000-4000-8000-000000000001"
    runner = Runner.from_dict({
        "runner_id": runner_id, "owner_user_id": "00000000-0000-4000-8000-000000000002",
        "kind": "host", "name": "local", "tags": [], "version": "1.0.0",
        "platform": {"os": "linux", "arch": "amd64"}, "meta": {},
        "created_at": None, "last_seen_at": None, "disconnected_at": None,
        "connected": False, "ready": False,
    })
    pin = {"runner_id": runner_id}
    for state in ("CREATING", "STARTING", "RESTORING", "RUNNING", "STOPPING",
                  "ARCHIVING", "ARCHIVED", "FAILED", "NO_NAMESPACE"):
        agent = Agent.from_dict(agent_row(state=state, runner=pin, since_seconds=None))
        assert not agent.is_delete_offerable()
        assert agent.is_delete_offerable(observed_runner=runner)
        assert not agent.is_delete_offerable(observed_runner=runner.model_copy(
            update={"runner_id": runner.owner_user_id}))
        stale = Agent.from_dict(agent_row(state=state, runner=pin, disconnected_at="2026-10-17T13:00:00Z"))
        assert is_agent_delete_offerable(stale)
        assert not stale.is_delete_offerable(observed_runner=runner.model_copy(update={"connected": True}))
    for row in (agent_row(runner={}), agent_row(), agent_row(state="DELETED", runner=pin),
                agent_row(state="STOPPED", runner=pin, deleted_at="2026-10-17T13:00:00Z")):
        assert not Agent.from_dict(row).is_delete_offerable(observed_runner=runner)
    monkeypatch.setattr(Deployments, "get", lambda self, key: agent)
    assert make_deployments().is_delete_offerable("agent-1", observed_runner=runner)


def test_agent_hydration_carries_since_seconds_and_avatar_audio_url():
    agent = Agent.from_dict(agent_row())
    assert agent.since_seconds == 10
    assert agent.avatar_audio_url == "https://audio/agent-1.wav"
    assert agent.is_delete_offerable() is False  # hosted RUNNING


def test_reset_runtime_defaults_is_a_thin_backend_trigger(monkeypatch):
    # Backend owns reset semantics per agent class (normal, atlas,
    # runner-agent); the client only sends the {} reset marker and never
    # constructs image, routes, credentials, env repairs, or file deletes.
    seen = {"patch": [], "env": [], "deleted": []}

    def patch(self, path, json=None):
        seen["patch"].append((path, json))
        return {
            "id": "agent-1", "user_id": "user-1", "state": "STOPPED",
            "warnings": [{"code": "unsupported_launch_config_keys_dropped",
                           "dropped_keys": ["env.FUN", "docker"]}],
            "runtime": "openclaw_acp",
        }

    def get(self, path, params=None):
        raise AssertionError("Atlas may have invalidated the caller's key")

    def env_call(self, agent_id, key, value):
        seen["env"].append((agent_id, key, value))
        return {"key": key, "value": value, "launch_epoch": 2, "agent_id": agent_id}

    monkeypatch.setattr(Deployments, "_patch", patch)
    monkeypatch.setattr(Deployments, "_get", get)
    monkeypatch.setattr(Deployments, "set_env", env_call)

    deployments = make_deployments()

    def file_delete(agent_id, path, recursive=False):
        seen["deleted"].append((path, recursive))
        return {"status": "deleted"}

    monkeypatch.setattr(deployments, "file_delete", file_delete)
    monkeypatch.setattr(deployments, "resolve_agent_id", lambda value: "agent-1")

    result = deployments.reset_runtime_defaults("agent-1", "openclaw_acp")
    assert seen["patch"] == (
        [("/deployments/agent-1",
          {"runtime": "openclaw_acp", "launch_config": {}, "reset_env": False})]
    )
    assert result["dropped_launch_keys"] == ["env.FUN", "docker"]
    assert result["agent"].id == "agent-1"
    # No client-side reset construction: no env repair, no file deletes.
    assert seen["env"] == []
    assert seen["deleted"] == []


def test_reset_runtime_defaults_hermes_uses_the_same_thin_trigger(monkeypatch):
    def patch(self, path, json=None):
        assert json == {"runtime": "hermes_acp", "launch_config": {}, "reset_env": True}
        return {"id": "agent-1", "user_id": "user-1", "state": "STOPPED",
                "runtime": "hermes_acp"}

    def get(self, path, params=None):
        return agent_row(state="STOPPED")

    monkeypatch.setattr(Deployments, "_patch", patch)
    monkeypatch.setattr(Deployments, "_get", get)

    deployments = make_deployments()
    monkeypatch.setattr(deployments, "file_delete", lambda *args, **kwargs: (_ for _ in ()).throw(
        AssertionError("the thin trigger never deletes files")))
    monkeypatch.setattr(deployments, "resolve_agent_id", lambda value: "agent-1")
    result = deployments.reset_runtime_defaults("agent-1", "hermes_acp", reset_env=True)
    assert result["dropped_launch_keys"] == []


@pytest.mark.parametrize(
    "config, mutate, expected",
    [
        ({"size": "small"}, dict.clear, {"launch_config": {"size": "small"}}),
        ({}, lambda cfg: cfg.update(size="small"), {"launch_config": {}, "reset_env": False}),
        ({"env": {"MODE": "test"}}, lambda cfg: cfg["env"].clear(),
         {"launch_config": {"env": {"MODE": "test"}}}),
    ],
    ids=["clear-update", "populate-reset", "clear-nested-env"],
)
def test_update_snapshots_launch_config_before_name_lookup(monkeypatch, config, mutate, expected):
    row = agent_row(name="example", state="STOPPED", runtime="generic")
    patches = []

    def send(self, request, **kwargs):
        if request.method == "GET" and request.url.path.endswith("/deployments"):
            mutate(config)
            return httpx.Response(200, json=[row], request=request)
        if request.method == "PATCH":
            patches.append(json.loads(request.content))
        return httpx.Response(200, json=row, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    make_deployments().update("example", launch_config=config)
    assert patches == [expected]


@pytest.mark.parametrize("operation", ["reset", "update"])
@pytest.mark.parametrize("detail, valid", [
    ({"id": "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb"}, False),
    ({}, False),
    ({"id": "AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA"}, True),
])
def test_named_runtime_reset_checks_listed_id_before_patch(monkeypatch, operation, detail, valid):
    agent_id = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"
    row = agent_row(id=agent_id, name="demo", state="STOPPED", runtime="openclaw_acp")
    deployments = make_deployments()
    get = Mock(side_effect=[{"items": [row]}, detail])
    patch = Mock(return_value={**row, **detail})
    monkeypatch.setattr(deployments, "_get", get)
    monkeypatch.setattr(deployments, "_patch", patch)

    def reset():
        if operation == "reset":
            return deployments.reset_runtime_defaults("demo", "openclaw_acp", reset_env=True)
        return deployments.update("demo", launch_config={})

    if valid:
        reset()
        assert [c.args[0] for c in patch.call_args_list] == [f"/deployments/{agent_id}"]
    else:
        with pytest.raises(ValueError, match="identity"):
            reset()
        patch.assert_not_called()
    assert [c.args[0] for c in get.call_args_list] == ["/deployments", f"/deployments/{agent_id}"]


def test_runtime_reset_confirms_patch_receipts_before_mutating_agent():
    fixtures = Path(__file__).parents[2] / "rs-sdk/tests/fixtures"
    cases = json.loads((fixtures / "runtime-reset-receipts.json").read_text())
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def do_PATCH(self):
            calls.append(self.path)
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(case["reply"]).encode())

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        base = f"http://127.0.0.1:{server.server_port}"
        deployments = HyperCLI(
            api_key="fixture", api_url=base, agents_api_base_url=f"{base}/agents",
        ).deployments
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            for case in cases:
                runtime = case.get("requested")
                for helper in ([True, False] if runtime else [False]):
                    agent = deployments._hydrate_agent(agent_row(
                        name="original", state="STOPPED", runtime=runtime or "generic",
                    ))
                    before = vars(agent).copy()

                    def reset():
                        if helper:
                            return agent.reset_runtime_defaults(reset_env=True)
                        return agent.update(launch_config={}, runtime=runtime)

                    if case["valid"]:
                        assert reset().id == "agent-1"
                    else:
                        with pytest.raises(ValueError, match="did not confirm"):
                            reset()
                        assert vars(agent) == before
                    assert calls == ["/agents/deployments/agent-1"]
                    calls.clear()
        finally:
            server.shutdown()
            thread.join()


def test_reset_does_not_fall_back_to_legacy_wipe(monkeypatch):
    deployments = make_deployments()
    monkeypatch.setattr(deployments, "resolve_agent_id", lambda value: "agent-1")
    calls = []

    def reject(path, json):
        calls.append(json)
        raise ValueError("422 extra_forbidden")

    monkeypatch.setattr(deployments, "_patch", reject)
    with pytest.raises(ValueError, match="422"):
        deployments.reset_runtime_defaults("agent-1", "hermes_acp")
    with pytest.raises(ValueError, match="422"):
        deployments.update("agent-1", launch_config={})
    assert [body["reset_env"] for body in calls] == [False, False]


# ---------------------------------------------------------------------------
# Slack install OAuth (ts agents.ts:2552-2581)
# ---------------------------------------------------------------------------


def test_start_slack_oauth_and_install_status(monkeypatch):
    calls = []

    def send(self, request, **kwargs):
        calls.append((request.method, str(request.url)))
        if request.url.path.endswith("/slack/oauth/start"):
            return httpx.Response(200, json={
                "authorize_url": "https://slack.test/oauth/authorize",
                "expires_at": "2026-10-01T00:00:00Z"}, request=request)
        return httpx.Response(200, json={
            "connected": True, "team_id": "T1", "team_name": "Team",
            "bot_user_id": "U1", "installer_user_id": "U2",
            "updated_at": "2026-10-01T01:00:00Z"}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    deployments = make_deployments()
    started = deployments.start_slack_oauth(
        relay_base_url="https://relay.hypercli.com/", token="slack-app-token")
    assert started["authorize_url"] == "https://slack.test/oauth/authorize"
    assert calls[0] == ("GET", "https://relay.hypercli.com/slack/oauth/start")

    # Deployment context can also fall back to the caller's product key.
    status = deployments.get_slack_install_status(
        relay_base_url="https://relay.hypercli.com")
    assert status == {
        "connected": True, "team_id": "T1", "team_name": "Team", "bot_user_id": "U1",
        "installer_user_id": "U2", "updated_at": "2026-10-01T01:00:00Z"}


def test_slack_oauth_rejects_a_relay_without_authorize_url(monkeypatch):
    def send(self, request, **kwargs):
        return httpx.Response(200, json={}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    with pytest.raises(ValueError, match="authorization URL"):
        make_deployments().start_slack_oauth(relay_base_url="https://relay.test", token="t")


# ---------------------------------------------------------------------------
# agents-me and entitlement instances (rs client.rs:1194-1198, types.rs:914-930)
# ---------------------------------------------------------------------------


def _hyper_agent():
    from unittest.mock import Mock

    from hypercli.agent import HyperAgent

    http = Mock()
    http._session = Mock()
    return HyperAgent(http, agent_api_key="sk-hyper-test",
                      agents_api_base_url="https://api.hypercli.com/agents"), http


def test_agents_me_reads_the_account_view():
    from hypercli.agent import AgentsMe

    agent, http = _hyper_agent()
    http._session.get.return_value.raise_for_status = lambda: None
    http._session.get.return_value.json.return_value = {
        "user_id": "u-1", "orchestra_user_id": "u-1", "team_id": "t-1",
        "plan_id": "pro", "auth_type": "user",
        "capabilities": ["render"], "auth_capabilities": ["self:agents"],
        "has_active_subscription": True, "key_id": "k-1", "key_name": "primary",
        "tags": ["a"],
    }
    me = agent.agents_me()
    assert isinstance(me, AgentsMe)
    assert me.user_id == "u-1" and me.plan_id == "pro"
    assert me.auth_capabilities == ["self:agents"]
    assert me.has_active_subscription is True
    assert http._session.get.call_args.args[0] == "https://api.hypercli.com/agents/me"
    assert http._session.get.call_args.kwargs["headers"]["Authorization"] == \
        "Bearer sk-hyper-test"


def test_entitlement_instances_parses_envelope_and_rows():
    agent, http = _hyper_agent()
    http._session.get.return_value.raise_for_status = lambda: None
    http._session.get.return_value.json.return_value = {"items": [{
        "id": "ent-1", "user_id": "u-1", "subscription_id": None, "plan_id": "team",
        "plan_name": "Team", "provider": "STRIPE", "status": "ACTIVE",
        "tpm_limit": 100, "rpm_limit": 20, "tpd_limit": 2000,
    }]}
    instances = agent.entitlement_instances()
    assert len(instances) == 1
    assert instances[0].id == "ent-1" and instances[0].provider == "STRIPE"
    assert http._session.get.call_args.args[0] == \
        "https://api.hypercli.com/agents/entitlements/instances"

    # rs parity: a bare list response decodes too.
    http._session.get.return_value.json.return_value = []
    assert agent.entitlement_instances() == []
