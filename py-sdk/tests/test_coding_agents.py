"""Contract tests for hosted and Runner-managed agent runtimes."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import Mock

import pytest

from hypercli.agents import (
    Agent,
    DEFAULT_AGENT_RUNTIME_SCOPES,
    DEFAULT_BUZZ_AGENT_IMAGE,
    DEFAULT_CLAUDE_CODE_IMAGE,
    DEFAULT_CODING_AGENT_IMAGES,
    DEFAULT_CODEX_IMAGE,
    DEFAULT_GOOSE_IMAGE,
    DEFAULT_KIMI_CODE_IMAGE,
    DEFAULT_OPENCLAW_IMAGE,
    DEFAULT_OPENCLAW_SYNC_EXCLUDE,
    DEFAULT_PI_IMAGE,
    DEFAULT_OPENCODE_IMAGE,
    Deployments,
    ExecResult,
    RuntimeAuthClient,
    RuntimeAuthMethod,
)


_CODEX_0146_DEVICE_AUTH_PROMPT = (
    "\r\nWelcome to Codex [v\x1b[90m0.146.0\x1b[0m]\r\n"
    "\x1b[90mOpenAI's command-line coding agent\x1b[0m\r\n\r\n"
    "Follow these steps to sign in with ChatGPT using device code authorization:\r\n\r\n"
    "1. Open this link in your browser and sign in to your account\r\n"
    "   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\r\n\r\n"
    "2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\r\n"
    "   \x1b[94mABCD-EFGHJ\x1b[0m\r\n\r\n"
    "\x1b[90mContinue only if you started this login in Codex. If a website or another "
    "person gave you this code, cancel.\x1b[0m\r\n\r\n"
)


def test_coding_agent_image_catalog_includes_buzz():
    assert DEFAULT_CODING_AGENT_IMAGES == {
        "buzz-agent": DEFAULT_BUZZ_AGENT_IMAGE,
        "opencode": DEFAULT_OPENCODE_IMAGE,
        "codex": DEFAULT_CODEX_IMAGE,
        "claude-code": DEFAULT_CLAUDE_CODE_IMAGE,
        "goose": DEFAULT_GOOSE_IMAGE,
        "kimi-code": DEFAULT_KIMI_CODE_IMAGE,
        "pi": DEFAULT_PI_IMAGE,
    }


def _agent_payload(runtime: str) -> dict:
    return {
        "id": f"{runtime}-1",
        "user_id": "user-1",
        "state": "starting",
        "runtime": runtime,
    }


def test_goose_uses_injected_runtime_key_and_has_no_destructive_logout():
    agent = Agent.from_dict(_agent_payload("goose"))
    agent._deployments = Mock()

    with pytest.raises(RuntimeError, match="injected deployment credential"):
        agent.auth.logout()


@pytest.mark.parametrize("runtime,cli", [("codex", "codex"), ("claude-code", "claude")])
def test_native_auth_uses_stock_cli(runtime, cli):
    assert RuntimeAuthClient._COMMANDS[runtime]["agent"] == (cli,)


def test_codex_auth_methods_use_native_login_without_probe():
    agent = Agent.from_dict(_agent_payload("codex"))
    agent._deployments = Mock()
    agent._deployments.exec.return_value = ExecResult(
        exit_code=0,
        stdout="""{
          "methods": [{
            "id": "api-key",
            "name": "API key",
            "description": "Use an injected credential"
          }]
        }""",
        stderr="",
    )

    methods = agent.auth.methods()

    assert [method.id for method in methods] == ["device"]
    assert methods[0].command == ("codex", "login", "--device-auth")
    agent._deployments.exec.assert_not_called()


def test_pi_auth_discovery_and_status_do_not_launch_removed_probe():
    agent = Agent.from_dict(_agent_payload("pi"))
    agent._deployments = Mock()
    agent._deployments.exec.return_value = ExecResult(
        exit_code=0,
        stdout=json.dumps({"methods": [{
            "id": "pi_terminal_login",
            "name": "Launch pi in the terminal",
            "type": "terminal",
            "_meta": {"terminal-auth": {
                "command": "pi-acp", "args": ["--terminal-login"],
            }},
        }]}),
        stderr="",
    )
    methods = agent.auth.methods()
    assert methods == []
    with pytest.raises(ValueError, match="status is unsupported"):
        agent.auth.status()
    agent._deployments.exec.assert_not_called()


def test_claude_auth_methods_use_native_owner():
    agent = Agent.from_dict(_agent_payload("claude-code"))
    agent._deployments = Mock()
    agent._deployments.exec.return_value = ExecResult(
        exit_code=0,
        stdout="""{
          "methods": [{
            "id": "claude-login",
            "name": "Claude login",
            "_meta": {
              "terminal-auth": {
                "command": "node",
                "args": ["/opt/claude/cli.js"]
              }
            }
          }, {
            "id": "console-login",
            "name": "Console login",
            "type": "terminal",
            "command": ["claude", "auth", "login", "--console"]
          }]
        }""",
        stderr="",
    )

    methods = {method.id: method for method in agent.auth.methods()}

    assert methods["claude-ai"].command == ("claude", "auth", "login", "--claudeai")
    assert methods["console"].command == (
        "claude",
        "auth",
        "login",
        "--console",
    )
    agent._deployments.exec.assert_not_called()


class _LoginSocket:
    def __init__(self, messages=None):
        self.sent: list[str] = []
        self.closed = False
        self._messages = iter(
            messages
            if messages is not None
            else ["Open https://auth.example/device and enter device code ABCD-EFGH"]
        )

    def __aiter__(self):
        return self

    async def __anext__(self):
        try:
            return next(self._messages)
        except StopIteration:
            raise StopAsyncIteration

    async def send(self, value):
        self.sent.append(value)

    async def close(self):
        self.closed = True


@pytest.mark.asyncio
async def test_unrunnable_login_does_not_fall_back_to_removed_plugin_command():
    socket = _LoginSocket(
        messages=["Open https://auth.example/device and enter device code ACP-1234\n"]
    )
    deployments = Mock()

    async def shell_connect(_agent_id, shell=None):
        assert shell is None
        return socket

    deployments.shell_connect = shell_connect
    agent = Agent.from_dict(_agent_payload("opencode"))
    agent._deployments = deployments
    auth = RuntimeAuthClient(agent)
    auth.methods = lambda: [
        RuntimeAuthMethod(
            id="oauth",
            name="OpenCode OAuth",
            kind="acp",
        )
    ]

    with pytest.raises(ValueError, match="no native login command"):
        await auth.login("oauth")
    assert socket.sent == []


@pytest.mark.parametrize(
    ("runtime", "output", "expected"),
    [
        ("opencode", "0 credentials", False),
        ("codex", "Logged in using ChatGPT", True),
        ("codex", "Not logged in", False),
    ],
)
def test_runtime_auth_status_normalization(runtime, output, expected):
    agent = Agent.from_dict(_agent_payload(runtime))
    agent._deployments = Mock()
    agent._deployments.exec.return_value = ExecResult(0, output, "")

    assert agent.auth.status().authenticated is expected


@pytest.mark.asyncio
async def test_login_uses_existing_authenticated_shell_and_parses_device_challenge():
    split_url = _CODEX_0146_DEVICE_AUTH_PROMPT.index("codex/device") + len("cod")
    split_code = _CODEX_0146_DEVICE_AUTH_PROMPT.index("ABCD-EFGHJ") + len("ABCD-")
    socket = _LoginSocket(
        messages=[
            "\x1b]0;codex login --device-auth",
            "\x07" + _CODEX_0146_DEVICE_AUTH_PROMPT[:split_url],
            _CODEX_0146_DEVICE_AUTH_PROMPT[split_url:split_code],
            _CODEX_0146_DEVICE_AUTH_PROMPT[split_code:],
        ]
    )
    deployments = Mock()

    async def shell_connect(_agent_id, shell=None):
        assert shell is None
        return socket

    deployments.shell_connect = shell_connect
    agent = Agent.from_dict(_agent_payload("codex"))
    agent._deployments = deployments
    auth = RuntimeAuthClient(agent)
    auth.methods = lambda: [
        RuntimeAuthMethod(
            id="device",
            name="Device login",
            kind="device",
            command=("codex", "login", "--device-auth"),
        )
    ]

    session = await auth.login("device")

    assert session.verification_url == "https://auth.openai.com/codex/device"
    assert session.user_code == "ABCD-EFGHJ"
    assert "device code authorization" in session.instructions
    assert "\x1b" not in session.output
    assert socket.sent[0].startswith("codex login --device-auth;")
    await session.cancel()
    assert socket.closed is True


class _HangingLoginSocket(_LoginSocket):
    def __init__(self):
        super().__init__(["Open https://auth.example/device and enter device code ABCD-EFGH\n"])
        self._block = asyncio.Event()

    async def __anext__(self):
        try:
            return next(self._messages)
        except StopIteration:
            await self._block.wait()
            raise StopAsyncIteration


@pytest.mark.asyncio
async def test_login_wait_timeout_cancels_shell_session():
    socket = _HangingLoginSocket()
    deployments = Mock()

    async def shell_connect(_agent_id, shell=None):
        return socket

    deployments.shell_connect = shell_connect
    agent = Agent.from_dict(_agent_payload("codex"))
    agent._deployments = deployments
    auth = RuntimeAuthClient(agent)
    auth.methods = lambda: [
        RuntimeAuthMethod(
            id="device",
            name="Device login",
            kind="device",
            command=("codex", "login", "--device-auth"),
        )
    ]

    session = await auth.login("device")

    with pytest.raises(TimeoutError, match="Timed out waiting for codex login"):
        await session.wait(timeout=0)
    assert socket.closed is True
    assert "\x03" in socket.sent


def test_claude_status_parses_json_without_exposing_credentials():
    agent = Agent.from_dict(_agent_payload("claude-code"))
    agent._deployments = Mock()
    agent._deployments.exec.return_value = ExecResult(
        0,
        '{"loggedIn":true,"subscriptionType":"pro","email":"dev@example.com",'
        '"loginMethod":"claudeai"}',
        "",
    )

    status = agent.auth.status()

    assert status.authenticated is True
    assert status.provider == "pro"
    assert status.account == "dev@example.com"
    assert status.method == "claudeai"


def test_claude_status_parses_current_unauthenticated_cli_shape():
    agent = Agent.from_dict(_agent_payload("claude-code"))
    agent._deployments = Mock()
    agent._deployments.exec.return_value = ExecResult(
        1,
        '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}',
        "",
    )

    status = agent.auth.status()

    assert status.authenticated is False
    assert status.provider == "firstParty"
    assert status.method == "none"


def _created_agent_payload(runtime: str) -> dict:
    return {
        "id": "agent-1",
        "user_id": "user-1",
        "state": "CREATING",
        "runtime": runtime,
    }


def _capture_create(monkeypatch, runtime: str = "opencode", **receipt):
    http = Mock()
    http.api_key = "hyper_api_test"
    deployments = Deployments(
        http, api_key="hyper_api_test", api_base="https://api.test.hypercli.com/agents"
    )
    posts = []

    def fake_post(path, json=None):
        posts.append((path, json))
        return {**_created_agent_payload(runtime), **receipt}

    monkeypatch.setattr(deployments, "_post", fake_post)
    return deployments, posts


def test_session_import_round_trip(monkeypatch):
    deployments, posts = _capture_create(monkeypatch, session_import="hypercli")
    agent = deployments.create_agent("opencode", session_import="hypercli")
    assert agent.session_import == "hypercli"
    assert posts[0][1]["session_import"] == "hypercli"
    monkeypatch.setattr(deployments, "resolve_agent_id", lambda agent_id: agent_id)
    patch = Mock(return_value={**_created_agent_payload("opencode"), "session_import": "none"})
    monkeypatch.setattr(deployments, "_patch", patch)
    assert agent.update(session_import="none").session_import == "none"
    patch.assert_called_once_with("/deployments/agent-1", json={"session_import": "none"})
    with pytest.raises(ValueError, match="did not confirm"):
        deployments.update(agent.id, session_import="all")
    with pytest.raises(ValueError, match="Invalid"):
        deployments.update(agent.id, session_import=None)
    assert patch.call_count == 2


def test_session_import_legacy_receipt(monkeypatch):
    deployments, posts = _capture_create(monkeypatch)
    assert deployments.create_agent("opencode").session_import == "all"
    assert "session_import" not in posts[0][1]
    with pytest.raises(ValueError, match="did not confirm"):
        deployments.create_agent("opencode", session_import="none")


_PROCESS_RUNTIMES = json.loads(
    (Path(__file__).parents[2] / "rs-sdk/tests/fixtures/runtime-agent-commands.json").read_text()
)["runtimes"]


@pytest.mark.parametrize("runtime", _PROCESS_RUNTIMES)
@pytest.mark.parametrize("private", [False, True])
def test_managed_process_launch(monkeypatch, runtime, private):
    runner = {"runner_id": "11111111-2222-4333-8444-555555555555"}
    placement = {"private": True, "kind": "agent"} if private else {}
    deployments, posts = _capture_create(
        monkeypatch, runtime, runner=runner, launch_config={"executor": "process"}, **placement
    )
    deployments.create_agent(runtime, executor="process", runner=runner, **placement)
    body = posts[0][1]
    assert body["runner"] == runner and body["executor"] == "process"
    assert body.get("private", False) is private
    assert body.get("kind", "host") == ("agent" if private else "host")
    assert "image" not in body
    assert body["command"] == _PROCESS_RUNTIMES[runtime]["process_argv"]


@pytest.mark.parametrize("runtime", _PROCESS_RUNTIMES)
def test_managed_process_overrides(monkeypatch, runtime):
    deployments, posts = _capture_create(monkeypatch, runtime)
    options = {"executor": "process", "runner": {"tags": ["local"]}}
    with pytest.raises(ValueError, match="image requires the docker executor"):
        deployments.create_agent(runtime, image="example:1", **options)
    assert not posts
    command = ["/opt/custom", "--arg", "two words"]
    deployments.create_agent(runtime, command=command, **options)
    assert posts[0][1]["command"] == command
    assert "image" not in posts[0][1]


@pytest.mark.parametrize("runtime", _PROCESS_RUNTIMES)
def test_managed_docker_keeps_hosted_defaults(monkeypatch, runtime):
    deployments, posts = _capture_create(monkeypatch, runtime)
    deployments.create_agent(runtime)
    deployments.create_agent(runtime, executor="docker", runner={"tags": ["local"]})
    hosted, docker = (body for _, body in posts)
    assert "image" not in docker and "image" not in hosted
    assert docker.get("command") == hosted.get("command")


@pytest.mark.parametrize("runtime", _PROCESS_RUNTIMES)
def test_managed_create_keeps_explicit_image(monkeypatch, runtime):
    deployments, posts = _capture_create(monkeypatch, runtime)
    for pin in (DEFAULT_OPENCLAW_IMAGE, "registry.example.test/custom:release"):
        deployments.create_agent(runtime, image=pin)
        assert posts[-1][1]["image"] == pin


class TestCreateAgentCodingRuntimes:
    """ts createAgent parity: one coding launch contract, runtime-keyed defaults."""

    @pytest.mark.parametrize(
        "runtime",
        ["buzz-agent", "opencode", "codex", "claude-code", "goose", "kimi-code", "pi"],
    )
    def test_runtime_keyed_default_launch_shape(self, monkeypatch, runtime):
        deployments, posts = _capture_create(monkeypatch, runtime)

        agent = deployments.create_agent(runtime)

        assert isinstance(agent, Agent)
        assert type(agent) is Agent
        assert agent.id == "agent-1"
        assert posts[0][0] == "/deployments"
        body = posts[0][1]
        assert body["runtime"] == runtime
        assert "image" not in body
        assert body["command"] == ["/usr/local/bin/hyper-acp"]
        assert body["sync_root"] == "/home/node"
        assert body["sync_uid"] == 1000
        assert body["sync_gid"] == 1000
        assert body["runtime_scopes"] == list(DEFAULT_AGENT_RUNTIME_SCOPES)
        assert "workspaces:*" not in body["runtime_scopes"]
        assert body["routes"] == {}
        env = body.get("env") or {}
        assert "HYPER_WORKSPACES_BOOT_SYNC" not in env
        assert "HYPER_WORKSPACES_DIR" not in env
        assert "HYPER_WORKSPACES_SYNC_READY_ONLY" not in env
        assert "HYPER_ACP_PERMISSIONS" not in env
        assert "HYPER_ACP_PERMISSION_MODE" not in env

    @pytest.mark.parametrize(
        "runtime",
        ["opencode", "codex", "claude-code", "goose", "kimi-code", "pi"],
    )
    def test_default_sync_policy_uses_runtime_include(self, monkeypatch, runtime):
        deployments, posts = _capture_create(monkeypatch, runtime)

        deployments.create_agent(runtime)

        body = posts[0][1]
        assert "sync_exclude" not in body
        assert ".hypercli/USER.md" not in body["sync_include"]
        assert ".hypercli/SOUL.md" not in body["sync_include"]

    def test_buzz_runtime_defaults_to_whole_root_with_empty_exclude(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "buzz-agent")

        deployments.create_agent("buzz-agent")

        body = posts[0][1]
        assert "sync_include" not in body
        assert body["sync_exclude"] == []

    def test_opencode_default_include_is_pinned(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        deployments.create_agent("opencode")

        assert posts[0][1]["sync_include"] == [
            ".config/opencode",
            ".local/share/opencode",
            ".local/state/opencode",
            ".cache/opencode",
        ]

    def test_pi_runtime_home_is_runtime_owned_and_caller_env_wins(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "pi")

        deployments.create_agent("pi", env={"HYPER_RUNTIME_HOME": "/custom", "X": "1"})

        env = posts[0][1]["env"]
        assert env["HYPER_RUNTIME_HOME"] == "/custom"
        assert env["X"] == "1"

    def test_non_pi_runtimes_have_no_hyper_runtime_home(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        deployments.create_agent("opencode")

        assert "HYPER_RUNTIME_HOME" not in (posts[0][1].get("env") or {})

    def test_explicit_sync_include_wins_and_drops_exclude(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        deployments.create_agent(
            "opencode", sync_include=[".config/opencode"], sync_exclude=["ignored/**"]
        )

        body = posts[0][1]
        assert body["sync_include"] == [".config/opencode"]
        assert "sync_exclude" not in body

    def test_null_sync_include_selects_whole_root(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        deployments.create_agent("opencode", sync_include=None)

        body = posts[0][1]
        assert "sync_include" not in body
        assert "sync_exclude" not in body

    def test_explicit_sync_exclude_replaces_runtime_default(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        deployments.create_agent("opencode", sync_exclude=[".cache/**"])

        body = posts[0][1]
        assert "sync_include" not in body
        assert body["sync_exclude"] == [".cache/**"]

    def test_permission_mode_rejects_retired_launch_preset(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        with pytest.raises(ValueError, match="retired"):
            deployments.create_agent("opencode", permission_mode="plan")
        assert posts == []

    def test_caller_native_permission_env_is_preserved(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        deployments.create_agent(
            "opencode",
            env={"OPENCODE_PERMISSION": '{"bash":"ask"}'},
        )

        env = posts[0][1]["env"]
        assert env["OPENCODE_PERMISSION"] == '{"bash":"ask"}'
        assert "HYPER_ACP_PERMISSIONS" not in env

    @pytest.mark.parametrize("key", ["BUZZ_PRIVATE_KEY", "NOSTR_PRIVATE_KEY"])
    def test_private_key_env_is_promoted_to_secrets(self, monkeypatch, key):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        deployments.create_agent("opencode", env={key: "nsec-value"})

        body = posts[0][1]
        assert key not in (body.get("env") or {})
        assert body["secrets"][key] == "nsec-value"

    def test_private_key_conflict_between_env_and_secrets_rejected(self, monkeypatch):
        deployments, _ = _capture_create(monkeypatch, "opencode")

        with pytest.raises(ValueError, match="BUZZ_PRIVATE_KEY conflicts between env and secrets"):
            deployments.create_agent(
                "opencode",
                env={"BUZZ_PRIVATE_KEY": "env-value"},
                secrets={"BUZZ_PRIVATE_KEY": "other-value"},
            )

    def test_unknown_runtime_rejected_with_valid_list(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        with pytest.raises(ValueError, match="runtime must be one of"):
            deployments.create_agent("not-a-runtime")
        assert posts == []

    def test_non_coding_backend_response_rejected(self, monkeypatch):
        deployments, _ = _capture_create(monkeypatch, "generic")

        with pytest.raises(TypeError, match="did not identify runtime"):
            deployments.create_agent("opencode")

    def test_overrides_flow_through_create(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        agent = deployments.create_agent(
            "opencode",
            name="custom",
            size="medium",
            image="registry/image:tag",
            command=["/bin/custom"],
            sync_root="/data",
            sync_uid=2000,
            sync_gid=2001,
            restart=True,
            tags=["scope=test"],
            executor="docker",
            runner={"runner_id": "runner-1"},
            dry_run=True,
        )

        body = posts[0][1]
        assert agent.id == "agent-1"
        assert body["dry_run"] is True
        assert body["name"] == "custom"
        assert body["size"] == "medium"
        assert body["image"] == "registry/image:tag"
        assert body["command"] == ["/bin/custom"]
        assert body["sync_root"] == "/data"
        assert body["sync_uid"] == 2000
        assert body["sync_gid"] == 2001
        assert body["restart"] is True
        assert body["tags"] == ["scope=test"]
        assert body["executor"] == "docker"
        assert body["runner"] == {"runner_id": "runner-1"}


class TestCreateAgentOpenClawRuntimes:
    """ts createAgent openclaw branch: env builders from the existing py data
    tables; desktop environment and routes remain explicit options."""

    def test_default_launch_shape(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "openclaw_acp")

        agent = deployments.create_agent("openclaw_acp")

        assert type(agent) is Agent
        body = posts[0][1]
        assert body["runtime"] == "openclaw_acp"
        assert "image" not in body
        assert body["sync_root"] == "/home/node"
        assert body["routes"] == {}
        assert "config" not in body
        # Non-pro openclaw carries no runtime-scope default.
        assert "runtime_scopes" not in body
        assert body["sync_exclude"] == list(DEFAULT_OPENCLAW_SYNC_EXCLUDE)
        env = body["env"]
        assert "HYPER_WORKSPACES_BOOT_SYNC" not in env
        assert "HYPER_WORKSPACES_SYNC_READY_ONLY" not in env
        assert "HYPER_WORKSPACES_DIR" not in env
        assert env["OPENCLAW_CRON_ENABLED"] == "1"
        # Model env defaults are image-owned; the SDK never injects
        # HYPER_MODELS / HYPER_EMBEDDING_MODELS at create time.
        assert "HYPER_MODELS" not in env
        assert "HYPER_EMBEDDING_MODELS" not in env
        assert env["OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN"] == "*"
        assert "HYPER_DESKTOP_ENABLED" not in env
        assert "HYPER_ACP_PERMISSIONS" not in env

    def test_openclaw_accepts_explicit_desktop_leg(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "openclaw_acp")

        deployments.create_agent(
            "openclaw_acp", env={"HYPER_DESKTOP_ENABLED": "1"},
            routes={"desktop": {"port": 3000, "auth": True, "prefix": "desktop"}},
        )

        body = posts[0][1]
        assert "image" not in body
        assert body["env"]["HYPER_DESKTOP_ENABLED"] == "1"
        assert body["routes"] == {"desktop": {"port": 3000, "auth": True, "prefix": "desktop"}}

    def test_caller_routes_pass_through_untouched(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "openclaw_acp")

        deployments.create_agent(
            "openclaw_acp", routes={"custom": {"port": 8080, "auth": True, "prefix": "c"}}
        )

        assert posts[0][1]["routes"] == {"custom": {"port": 8080, "auth": True, "prefix": "c"}}

    def test_memory_index_and_trusted_proxies_env(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "openclaw_acp")

        deployments.create_agent(
            "openclaw_acp",
            memory_index={"enabled": False},
            trusted_proxies=["10.0.0.1", "10.0.0.2"],
        )

        env = posts[0][1]["env"]
        assert env["OPENCLAW_MEMORY_SEARCH_ENABLED"] == "0"
        assert env["OPENCLAW_TRUSTED_PROXIES"] == "10.0.0.1,10.0.0.2"

    def test_openclaw_routes_knob_is_gone(self):
        import inspect

        assert "openclaw_routes" not in inspect.signature(Deployments.create_agent).parameters

    def test_openclaw_sync_exclude_preset_is_byte_pinned_to_ts(self):
        assert DEFAULT_OPENCLAW_SYNC_EXCLUDE == (
            ".openclaw/npm/**/node_modules/**",
            ".openclaw/agents/**/agent/*.sqlite.memory-reindex-*",
            ".openclaw/agents/**/agent/*.sqlite.reindex-lock.sqlite*",
            ".openclaw/browser/**/Code Cache/**",
            ".openclaw/browser/**/GPUCache/**",
            ".openclaw/browser/**/ShaderCache/**",
            ".openclaw/browser/**/GrShaderCache/**",
            ".openclaw/browser/**/optimization_guide_model_store/**",
        )

    def test_caller_model_env_passes_through_without_injection(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "openclaw_acp")

        deployments.create_agent("openclaw_acp", env={"HYPER_MODELS": "custom-model", "X": "1"})

        env = posts[0][1]["env"]
        assert env["HYPER_MODELS"] == "custom-model"
        assert env["X"] == "1"
        assert "HYPER_EMBEDDING_MODELS" not in env

    def test_control_ui_allowed_origin_wildcard_is_unconditional(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "openclaw_acp")

        deployments.create_agent(
            "openclaw_acp", env={"OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN": "https://panel.test"}
        )

        assert posts[0][1]["env"]["OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN"] == "*"

    def test_explicit_sync_include_drops_default_exclude(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "openclaw_acp")

        deployments.create_agent("openclaw_acp", sync_include=[".openclaw/agents"])

        body = posts[0][1]
        assert body["sync_include"] == [".openclaw/agents"]
        assert "sync_exclude" not in body

    @pytest.mark.parametrize("knob", ["sync_include", "sync_exclude"])
    def test_explicit_null_sync_policy_opts_out_of_default_exclude(self, monkeypatch, knob):
        deployments, posts = _capture_create(monkeypatch, "openclaw_acp")

        deployments.create_agent("openclaw_acp", **{knob: None})

        body = posts[0][1]
        assert body[knob] is None
        assert body.get("sync_exclude") != list(DEFAULT_OPENCLAW_SYNC_EXCLUDE)


class TestCreateAgentHermesRuntimes:
    """ts createAgent hermes branch: /home/hermes root, uid/gid 10000, and the
    retired shared mirror leaving no default exclude."""

    def test_default_launch_shape(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "hermes_acp")

        agent = deployments.create_agent("hermes_acp")

        assert type(agent) is Agent
        body = posts[0][1]
        assert body["runtime"] == "hermes_acp"
        assert "image" not in body
        assert body["sync_root"] == "/home/hermes"
        assert body["sync_uid"] == 10000
        assert body["sync_gid"] == 10000
        assert "sync_include" not in body
        assert "sync_exclude" not in body
        assert body["runtime_scopes"] == list(DEFAULT_AGENT_RUNTIME_SCOPES)
        env = body["env"]
        assert env["HERMES_CRON_ENABLED"] == "1"
        # Model env defaults are image-owned; the SDK never injects
        # HYPER_MODELS / HYPER_EMBEDDING_MODELS at create time.
        assert "HYPER_MODELS" not in env
        assert "HYPER_EMBEDDING_MODELS" not in env

    def test_caller_model_env_passes_through_without_injection(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "hermes_acp")

        deployments.create_agent("hermes_acp", env={"HYPER_MODELS": "custom-model"})

        env = posts[0][1]["env"]
        assert env["HYPER_MODELS"] == "custom-model"
        assert "HYPER_EMBEDDING_MODELS" not in env

    def test_explicit_cors_passes_through(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "hermes_acp")

        deployments.create_agent(
            "hermes_acp",
            cors={"allowed_origins": ["https://explicit.test"]},
        )

        assert posts[0][1]["cors"] == {"allowed_origins": ["https://explicit.test"]}

    def test_wrong_runtime_response_rejected(self, monkeypatch):
        deployments, _ = _capture_create(monkeypatch, "openclaw_acp")

        with pytest.raises(
            TypeError, match="Hermes deployment response did not identify runtime 'hermes_acp'"
        ):
            deployments.create_agent("hermes_acp")


class TestFlatAgentSurface:
    """One Agent class with runtime-gated auth."""

    def test_auth_is_available_on_coding_runtimes(self):
        agent = Agent.from_dict({"id": "a", "user_id": "u", "state": "RUNNING", "runtime": "pi"})
        assert isinstance(agent.auth, RuntimeAuthClient)
        assert agent.auth.runtime == "pi"

    @pytest.mark.parametrize("runtime", ["openclaw_acp", "hermes_acp", "not-a-runtime"])
    def test_auth_gates_runtimes_without_auth_config(self, runtime):
        agent = Agent.from_dict({"id": "a", "user_id": "u", "state": "RUNNING", "runtime": runtime})
        with pytest.raises(
            ValueError, match=f"Runtime authentication is not available for runtime '{runtime}'"
        ):
            _ = agent.auth

    def test_auth_gate_names_generic_runtime(self):
        agent = Agent.from_dict({"id": "a", "user_id": "u", "state": "RUNNING"})
        with pytest.raises(
            ValueError, match="Runtime authentication is not available for runtime 'generic'"
        ):
            _ = agent.auth

    def test_generic_dispatches_to_raw_create(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "generic")

        agent = deployments.create_agent("generic", name="g", env={"A": "1"})

        assert type(agent) is Agent
        body = posts[0][1]
        assert body["name"] == "g"
        assert body["env"] == {"A": "1"}
        # The raw generic entry sends no runtime label or launch defaults.
        assert "runtime" not in body
        assert "command" not in body
        assert "image" not in body

    def test_buzz_launch_config_is_ts_sdk_only(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "opencode")

        with pytest.raises(TypeError, match="unexpected keyword argument 'buzz'"):
            deployments.create_agent("opencode", buzz={"privateKeyNsec": "nsec1"})
        assert posts == []

    def test_hosted_slack_knob_is_ts_sdk_only(self, monkeypatch):
        deployments, posts = _capture_create(monkeypatch, "openclaw_acp")

        with pytest.raises(TypeError, match="unexpected keyword argument 'slack'"):
            deployments.create_agent("openclaw_acp", slack=True)
        assert posts == []
