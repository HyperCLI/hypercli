"""Deployment webhook contract exercised through mocked transport."""
import dataclasses

import httpx
import pytest

from hypercli import Webhook, WebhooksAPI
from hypercli.http import APIError
from hypercli.webhooks import _derive_webhooks_base

WEBHOOK_METADATA = {
    "id": "webhook-1",
    "agent_id": "agent-1",
    "kind": "trigger",
    "provider": "telegram",
    "label": "Nightly kickoff",
    "url": "https://agents.test/agents/webhooks/0198f5c2-7c6b-7d3e-a4f1-2b6a8b0f1234",
    "state": "active",
    "created_at": "2026-12-11T12:00:00Z",
    "updated_at": "2026-12-11T12:00:00Z",
}

REGISTER_RECEIPT = {**WEBHOOK_METADATA, "secret": "whsec-displayed-once"}


def _mocked_transport(monkeypatch, handler):
    """Route the real workspaces request helper through a MockTransport."""
    real_client = httpx.Client
    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(
        "hypercli.workspaces.httpx.Client",
        lambda **kwargs: real_client(transport=transport, **kwargs),
    )


# ---------------------------------------------------------------------------
# Base derivation (routines._derive_routines_base pattern)
# ---------------------------------------------------------------------------

def test_webhooks_base_keeps_agents_deployment_segment(monkeypatch):
    monkeypatch.delenv("HYPER_AGENTS_API_BASE", raising=False)

    assert (
        _derive_webhooks_base("https://api.agents.dev.hypercli.com/agents")
        == "https://api.agents.dev.hypercli.com/agents"
    )


def test_webhooks_base_ignores_stale_env(monkeypatch):
    monkeypatch.setenv("HYPER_AGENTS_API_BASE", "http://127.0.0.1:18080/agents")

    assert _derive_webhooks_base("https://selected.example/agents") == "https://selected.example/agents"


def test_webhooks_base_appends_the_agents_segment():
    assert _derive_webhooks_base("https://api.agents.example") == "https://api.agents.example/agents"


def test_webhooks_base_schemes_a_bare_input():
    assert _derive_webhooks_base("api.agents.example/agents") == "https://api.agents.example/agents"


# ---------------------------------------------------------------------------
# DTO parsing
# ---------------------------------------------------------------------------

def test_webhook_dto_fields_are_snake_case():
    assert [field.name for field in dataclasses.fields(Webhook)] == [
        "id",
        "url",
        "state",
        "kind",
        "secret",
        "agent_id",
        "provider",
        "label",
        "created_at",
        "updated_at",
        "revoked_at",
    ]


def test_webhook_from_dict_maps_wire_metadata():
    webhook = Webhook.from_dict(WEBHOOK_METADATA)

    assert webhook.id == "webhook-1"
    assert webhook.agent_id == "agent-1"
    assert webhook.kind == "trigger"
    assert webhook.provider == "telegram"
    assert webhook.label == "Nightly kickoff"
    assert webhook.url == WEBHOOK_METADATA["url"]
    assert webhook.state == "active"
    assert webhook.created_at == "2026-12-11T12:00:00Z"
    assert webhook.updated_at == "2026-12-11T12:00:00Z"
    assert webhook.revoked_at is None


def test_webhook_from_dict_passes_through_display_once_secret():
    webhook = Webhook.from_dict(REGISTER_RECEIPT)

    assert webhook.secret == "whsec-displayed-once"
    assert Webhook.from_dict(WEBHOOK_METADATA).secret is None


def test_webhook_from_dict_defaults_optional_fields():
    webhook = Webhook.from_dict({"id": "w-1", "url": "https://w/1", "state": "active", "kind": "chat"})

    assert webhook.secret is None
    assert webhook.agent_id is None
    assert webhook.provider is None
    assert webhook.label is None
    assert webhook.created_at is None
    assert webhook.updated_at is None
    assert webhook.revoked_at is None


def test_webhook_from_dict_accepts_camel_case_twins():
    webhook = Webhook.from_dict(
        {
            "id": "webhook-1",
            "url": "https://w/1",
            "state": "revoked",
            "kind": "chat",
            "agentId": "agent-1",
            "createdAt": "2026-12-11T10:00:00Z",
            "updatedAt": "2026-12-11T11:00:00Z",
            "revokedAt": "2026-12-11T12:00:00Z",
        }
    )

    assert webhook.agent_id == "agent-1"
    assert webhook.created_at == "2026-12-11T10:00:00Z"
    assert webhook.updated_at == "2026-12-11T11:00:00Z"
    assert webhook.revoked_at == "2026-12-11T12:00:00Z"


def test_webhook_from_dict_prefers_snake_case_over_camel_twin():
    payload = {
        "id": "webhook-1",
        "url": "https://w/1",
        "state": "active",
        "kind": "trigger",
        "agent_id": "agent-1",
        "agentId": "agent-9",
    }

    assert Webhook.from_dict(payload).agent_id == "agent-1"


def test_webhook_from_dict_ignores_unknown_fields():
    webhook = Webhook.from_dict({**REGISTER_RECEIPT, "surprise": "field"})

    assert webhook.id == "webhook-1"


# ---------------------------------------------------------------------------
# Request/response mapping (routines-style mocked request helper)
# ---------------------------------------------------------------------------

def test_list_webhooks_maps_request_and_response(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return [WEBHOOK_METADATA]

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    webhooks = api.list_webhooks("agent-1")

    assert [webhook.id for webhook in webhooks] == ["webhook-1"]
    assert webhooks[0].secret is None
    assert calls == [
        ("GET", "http://agents.test/agents/deployments/agent-1/webhooks", "key", {})
    ]


def test_register_webhook_posts_payload_and_passes_secret_through(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return REGISTER_RECEIPT

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    webhook = api.register_webhook(
        "agent-1",
        kind="trigger",
        provider="telegram",
        label="Nightly kickoff",
    )

    assert webhook.id == "webhook-1"
    assert webhook.secret == "whsec-displayed-once"
    assert calls == [
        (
            "POST",
            "http://agents.test/agents/deployments/agent-1/webhooks",
            "key",
            {
                "json": {
                    "kind": "trigger",
                    "provider": "telegram",
                    "label": "Nightly kickoff",
                }
            },
        )
    ]


def test_register_webhook_omits_unset_optional_fields(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return REGISTER_RECEIPT

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    api.register_webhook("agent-1", kind="chat")

    assert calls == [
        (
            "POST",
            "http://agents.test/agents/deployments/agent-1/webhooks",
            "key",
            {"json": {"kind": "chat"}},
        )
    ]


def test_register_webhook_forwards_caller_supplied_secret(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return REGISTER_RECEIPT

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    api.register_webhook("agent-1", kind="trigger", secret="chosen-secret")

    assert calls[0][3] == {"json": {"kind": "trigger", "secret": "chosen-secret"}}


def test_register_webhook_encodes_agent_ref(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return REGISTER_RECEIPT

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    api.register_webhook("agent 1", kind="trigger")

    assert calls[0][1] == "http://agents.test/agents/deployments/agent%201/webhooks"


def test_revoke_webhook_uses_delete_and_returns_receipt(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return {"id": "webhook-1", "state": "revoked"}

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    receipt = api.revoke_webhook("agent-1", "webhook-1")

    assert receipt == {"id": "webhook-1", "state": "revoked"}
    assert calls == [
        ("DELETE", "http://agents.test/agents/deployments/agent-1/webhooks/webhook-1", "key", {})
    ]


def test_revoke_webhook_encodes_webhook_ref(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return {}

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    api.revoke_webhook("agent-1", "hook #1")

    assert calls[0][1] == "http://agents.test/agents/deployments/agent-1/webhooks/hook%20%231"


def test_webhooks_api_requires_api_key():
    with pytest.raises(ValueError):
        WebhooksAPI("", api_base="http://agents.test/agents")


# ---------------------------------------------------------------------------
# Transport: owner bearer and error surfacing (file-transport mock precedent)
# ---------------------------------------------------------------------------

def test_list_webhooks_sends_owner_bearer_and_parses_metadata(monkeypatch):
    seen = []

    def handle(request):
        seen.append(request)
        return httpx.Response(200, json=[WEBHOOK_METADATA])

    _mocked_transport(monkeypatch, handle)
    api = WebhooksAPI("owner-key", api_base="http://agents.test/agents")

    webhooks = api.list_webhooks("agent-1")

    assert webhooks[0].id == "webhook-1"
    assert webhooks[0].secret is None
    assert seen[0].method == "GET"
    assert str(seen[0].url) == "http://agents.test/agents/deployments/agent-1/webhooks"
    assert seen[0].headers["authorization"] == "Bearer owner-key"


def test_register_webhook_surfaces_conflict(monkeypatch):
    def handle(request):
        return httpx.Response(409, json={"detail": "Webhook already registered"})

    _mocked_transport(monkeypatch, handle)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    with pytest.raises(APIError) as caught:
        api.register_webhook("agent-1", kind="trigger")

    assert caught.value.status_code == 409
    assert caught.value.detail == "Webhook already registered"


def test_revoke_webhook_surfaces_unknown_webhook(monkeypatch):
    def handle(request):
        return httpx.Response(404, json={"detail": "Webhook not found"})

    _mocked_transport(monkeypatch, handle)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    with pytest.raises(APIError) as caught:
        api.revoke_webhook("agent-1", "missing-1")

    assert caught.value.status_code == 404
    assert caught.value.detail == "Webhook not found"
