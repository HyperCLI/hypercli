import pytest

from hypercli import Webhook, WebhooksAPI


REGISTER_PAYLOAD = {
    "id": "webhook-1",
    "url": "https://api.hypercli.com/agents/deployments/agent-1/webhooks/webhook-1",
    "state": "active",
    "secret": "whsec_sentinel_1f9a",
}

METADATA_ROW = {
    "id": "webhook-1",
    "url": "https://api.hypercli.com/agents/deployments/agent-1/webhooks/webhook-1",
    "state": "active",
    "kind": "trigger",
    "provider": "slack",
    "label": "Ops hook",
}


def test_webhooks_base_keeps_agents_mount():
    api = WebhooksAPI("key", agents_api_base="https://api.agents.dev.hypercli.com/agents")

    assert api.api_base == "https://api.agents.dev.hypercli.com/agents"


def test_webhooks_base_uses_agents_env_base(monkeypatch):
    monkeypatch.setenv("HYPER_AGENTS_API_BASE", "http://127.0.0.1:18080/agents")

    api = WebhooksAPI("key")

    assert api.api_base == "http://127.0.0.1:18080/agents"


def test_webhooks_api_base_wins_over_env(monkeypatch):
    monkeypatch.setenv("HYPER_AGENTS_API_BASE", "http://stale.example/agents")

    api = WebhooksAPI("key", api_base="https://selected.example/agents")

    assert api.api_base == "https://selected.example/agents"


def test_webhooks_base_ignores_stale_env(monkeypatch):
    monkeypatch.setenv("HYPER_WEBHOOKS_API_BASE", "http://127.0.0.1:18080/webhooks")

    api = WebhooksAPI("key", agents_api_base="https://selected.example/agents")

    assert api.api_base == "https://selected.example/agents"


def test_webhook_from_dict_parses_register_response():
    webhook = Webhook.from_dict(REGISTER_PAYLOAD)

    assert webhook.id == "webhook-1"
    assert webhook.url == "https://api.hypercli.com/agents/deployments/agent-1/webhooks/webhook-1"
    assert webhook.state == "active"
    assert webhook.secret == "whsec_sentinel_1f9a"
    assert webhook.kind is None
    assert webhook.provider is None
    assert webhook.label is None


def test_webhook_from_dict_defaults_missing_optionals_to_none():
    webhook = Webhook.from_dict({"id": "webhook-1", "url": "https://hooks.test/1", "state": "active"})

    assert webhook.kind is None
    assert webhook.provider is None
    assert webhook.label is None
    assert webhook.secret is None


def test_webhook_from_dict_ignores_unknown_fields():
    webhook = Webhook.from_dict({**REGISTER_PAYLOAD, "surprise": "field"})

    assert webhook.id == "webhook-1"


def test_webhook_from_metadata_never_parses_secret():
    webhook = Webhook.from_metadata({**METADATA_ROW, "secret": "whsec-wire-leak"})

    assert webhook.id == "webhook-1"
    assert webhook.kind == "trigger"
    assert webhook.provider == "slack"
    assert webhook.label == "Ops hook"
    assert webhook.secret is None


def test_create_posts_payload_and_parses_response(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return REGISTER_PAYLOAD

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    webhook = api.create("agent-1", kind="trigger")

    assert webhook.id == "webhook-1"
    assert webhook.state == "active"
    assert webhook.secret == "whsec_sentinel_1f9a"
    assert calls == [
        (
            "POST",
            "http://agents.test/agents/deployments/agent-1/webhooks",
            "key",
            {"json": {"kind": "trigger"}},
        )
    ]


def test_create_only_sends_defined_fields(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return REGISTER_PAYLOAD

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    webhook = api.create(
        "agent-1",
        kind="chat",
        provider="slack",
        label="Ops hook",
        secret="chosen-secret",
    )

    assert webhook.id == "webhook-1"
    assert calls == [
        (
            "POST",
            "http://agents.test/agents/deployments/agent-1/webhooks",
            "key",
            {
                "json": {
                    "kind": "chat",
                    "provider": "slack",
                    "label": "Ops hook",
                    "secret": "chosen-secret",
                }
            },
        )
    ]


def test_create_response_without_secret_raises_runtime_error(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return {key: value for key, value in REGISTER_PAYLOAD.items() if key != "secret"}

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    with pytest.raises(RuntimeError) as excinfo:
        api.create("agent-1", kind="trigger")

    assert "secret" in str(excinfo.value)
    assert "webhook-1" not in str(excinfo.value)
    assert "whsec" not in str(excinfo.value)
    assert calls[0][0] == "POST"


def test_list_passes_params_none_and_parses_metadata(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return [{**METADATA_ROW, "secret": "whsec-wire-leak"}]

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    webhooks = api.list("agent-1")

    assert len(webhooks) == 1
    assert webhooks[0].id == "webhook-1"
    assert webhooks[0].state == "active"
    assert webhooks[0].kind == "trigger"
    assert webhooks[0].provider == "slack"
    assert webhooks[0].label == "Ops hook"
    assert webhooks[0].secret is None
    assert calls == [
        (
            "GET",
            "http://agents.test/agents/deployments/agent-1/webhooks",
            "key",
            {"params": None},
        )
    ]


def test_list_without_rows_returns_empty_list(monkeypatch):
    def fake_request(method, url, *, api_key, **kwargs):
        return []

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    assert api.list("agent-1") == []


def test_revoke_uses_delete_and_returns_raw_dict(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return {"status": "revoked"}

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    receipt = api.revoke("agent-1", "webhook-1")

    assert receipt == {"status": "revoked"}
    assert calls == [
        ("DELETE", "http://agents.test/agents/deployments/agent-1/webhooks/webhook-1", "key", {})
    ]


def test_delete_is_revoke(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return {"status": "revoked"}

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    api.delete("agent-1", "webhook-1")

    assert calls == [
        ("DELETE", "http://agents.test/agents/deployments/agent-1/webhooks/webhook-1", "key", {})
    ]


def test_paths_encode_agent_ref(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return REGISTER_PAYLOAD if method == "POST" else [METADATA_ROW] if method == "GET" else {}

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    api.create("agent 1", kind="trigger")
    api.list("agent 1")
    api.revoke("agent 1", "webhook 2")

    assert calls[0][1] == "http://agents.test/agents/deployments/agent%201/webhooks"
    assert calls[1][1] == "http://agents.test/agents/deployments/agent%201/webhooks"
    assert calls[2][1] == "http://agents.test/agents/deployments/agent%201/webhooks/webhook%202"


def test_revoke_encodes_unsafe_refs(monkeypatch):
    calls = []

    def fake_request(method, url, *, api_key, **kwargs):
        calls.append((method, url, api_key, kwargs))
        return {}

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    api.revoke("agent/one", "hook/#2")

    assert calls[0][1] == (
        "http://agents.test/agents/deployments/agent%2Fone/webhooks/hook%2F%232"
    )


def test_webhooks_api_requires_api_key():
    with pytest.raises(ValueError):
        WebhooksAPI("", api_base="http://agents.test/agents")


def test_webhook_repr_omits_secret():
    webhook = Webhook(
        id="webhook-1",
        url="https://hooks.test/1",
        state="active",
        secret="whsec_sentinel_1f9a",
    )

    assert "whsec_sentinel_1f9a" not in repr(webhook)
    assert "secret" not in repr(webhook)
    assert "webhook-1" in repr(webhook)


def test_created_webhook_repr_omits_secret(monkeypatch):
    def fake_request(method, url, *, api_key, **kwargs):
        return REGISTER_PAYLOAD

    monkeypatch.setattr("hypercli.webhooks._request", fake_request)
    api = WebhooksAPI("key", api_base="http://agents.test/agents")

    webhook = api.create("agent-1", kind="trigger")

    assert webhook.secret == "whsec_sentinel_1f9a"
    assert "whsec_sentinel_1f9a" not in repr(webhook)
