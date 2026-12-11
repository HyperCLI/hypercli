"""Live public-default and per-Agent base prompt SDK contracts."""
from __future__ import annotations

from unittest.mock import Mock

import httpx
import pytest

from hypercli import AgentMeta, AgentPromptResolution
from hypercli.agents import Agent, Deployments
from hypercli.http import HTTPClient

DIGEST = "a" * 64
AGENT_ID = "agent/exact & ?"
VALID = {
    "schema": "hypercli-prompt/v1",
    "appVersion": "0.16.0",
    "revision": f"prompt-v1-{DIGEST}",
    "digest": DIGEST,
    "source": "default",
    "agentId": AGENT_ID,
    "prompt": "# Public default\n",
}


def client() -> Deployments:
    return Deployments(
        Mock(spec=HTTPClient),
        api_key="test-key",
        api_base="https://example.test/agents",
    )


def test_resolve_prompt_uses_exact_id_and_existing_authenticated_http(monkeypatch):
    requests = []

    def send(_client, request, **kwargs):
        requests.append(request)
        return httpx.Response(200, json=VALID, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    resolved = client().resolve_prompt(AGENT_ID)

    assert resolved == AgentPromptResolution(
        schema="hypercli-prompt/v1",
        app_version="0.16.0",
        revision=f"prompt-v1-{DIGEST}",
        digest=DIGEST,
        source="default",
        agent_id=AGENT_ID,
        prompt="# Public default\n",
    )
    assert len(requests) == 1
    request = requests[0]
    assert request.method == "GET"
    assert request.url.path == "/agents/base/resolve"
    assert request.url.params["agent_id"] == AGENT_ID
    assert request.headers["Authorization"] == "Bearer test-key"


@pytest.mark.parametrize("source", ["default", "override"])
@pytest.mark.parametrize("server_agent_id", [AGENT_ID, None])
def test_bound_agent_preserves_exact_empty_prompt(source, server_agent_id):
    api = client()
    get = Mock(return_value={
        **VALID,
        "source": source,
        "agentId": server_agent_id,
        "prompt": "",
    })
    api._get = get
    agent = Agent.from_dict({"id": AGENT_ID, "state": "STOPPED"})
    agent._deployments = api

    resolved = agent.resolve_prompt()

    assert resolved.prompt == ""
    assert resolved.source == source
    assert resolved.agent_id == server_agent_id
    get.assert_called_once_with("/base/resolve", params={"agent_id": AGENT_ID})


def test_missing_server_agent_id_normalizes_to_none():
    api = client()
    payload = {key: value for key, value in VALID.items() if key != "agentId"}
    api._get = Mock(return_value=payload)

    assert api.resolve_prompt(AGENT_ID).agent_id is None


@pytest.mark.parametrize("payload", [
    None,
    [],
    {},
    {**VALID, "schema": "hypercli-prompt/v2"},
    {**VALID, "appVersion": ""},
    {**VALID, "appVersion": "2026.1"},
    {**VALID, "digest": "not-a-digest"},
    {**VALID, "digest": "A" * 64},
    {**VALID, "revision": f"prompt-v1-{'b' * 64}"},
    {**VALID, "source": "disabled"},
    {**VALID, "prompt": None},
    {**VALID, "agentId": 7},
    {**VALID, "agentId": ""},
    {**VALID, "agentId": "some-other-agent"},
])
def test_malformed_or_cross_agent_resolution_has_no_fallback(payload):
    api = client()
    api._get = Mock(return_value=payload)

    with pytest.raises(ValueError, match="Invalid Backend prompt resolution"):
        api.resolve_prompt(AGENT_ID)


def test_missing_prompt_is_malformed_and_blank_id_makes_no_request():
    api = client()
    api._get = Mock(return_value={key: value for key, value in VALID.items() if key != "prompt"})
    with pytest.raises(ValueError, match="prompt must be a string"):
        api.resolve_prompt(AGENT_ID)
    with pytest.raises(ValueError, match="agent_id is required"):
        api.resolve_prompt(" ")
    api._get.assert_called_once()


def test_create_update_and_bound_agent_preserve_omit_null_and_empty_prompt():
    api = client()
    post = Mock(side_effect=lambda _path, json=None: {
        "id": "agent-1",
        "state": "CREATING",
        "runtime": json.get("runtime"),
        "meta": json.get("meta"),
    })
    patch = Mock(return_value={"id": "agent-1", "state": "STOPPED"})
    api._post = post
    api._patch = patch

    created = api.create(meta=AgentMeta(prompt=""))
    assert created.meta["prompt"] == ""
    assert post.call_args_list[0].kwargs["json"]["meta"] == {"prompt": ""}
    api.create_agent("opencode", meta={"prompt": None})
    assert post.call_args_list[1].kwargs["json"]["meta"] == {"prompt": None}

    api.update("agent-1", name="preserve-prompt")
    assert patch.call_args_list[0].kwargs["json"] == {"name": "preserve-prompt"}
    api.update("agent-1", prompt=None)
    assert patch.call_args_list[1].kwargs["json"] == {"prompt": None}
    agent = Agent(id="agent-1", user_id="user-1", state="STOPPED", _deployments=api)
    agent.update(prompt="")
    assert patch.call_args_list[2].kwargs["json"] == {"prompt": ""}
