"""Transport-level wire contract tests for WebhooksAPI against the shared fixture."""
from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import httpx
import pytest

from hypercli import (
    APIError,
    HyperCLI,
    Webhook,
    WebhookRegistration,
    WebhookRevokeReceipt,
    WebhooksAPI,
    derive_webhooks_api_base,
)

FIXTURE_PATH = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "webhooks-registration.json"
API_KEY = "hyper_api_test_webhooks_key"


def _load_fixture() -> dict[str, Any]:
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def _make_transport(status: int, body: Any) -> tuple[httpx.MockTransport, list[httpx.Request]]:
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(status, json=body)

    return httpx.MockTransport(handler), captured


def test_derive_webhooks_api_base_and_client_wiring():
    assert derive_webhooks_api_base("https://api.hypercli.com") == "https://api.hypercli.com/agents"
    assert derive_webhooks_api_base("https://api.hypercli.com/agents") == "https://api.hypercli.com/agents"
    assert derive_webhooks_api_base("https://api.hypercli.com/agents/") == "https://api.hypercli.com/agents"
    assert derive_webhooks_api_base("https://api.hypercli.com/api") == "https://api.hypercli.com/agents"
    assert (
        derive_webhooks_api_base("https://api.agents.dev.hypercli.com")
        == "https://api.agents.dev.hypercli.com/agents"
    )
    assert derive_webhooks_api_base("http://127.0.0.1:8080/prefix") == "http://127.0.0.1:8080/prefix/agents"

    with pytest.raises(ValueError, match="API key required for webhooks"):
        WebhooksAPI("")

    fixture = _load_fixture()
    client = HyperCLI(api_key=API_KEY, api_url=fixture["baseUrl"])
    assert isinstance(client.webhooks, WebhooksAPI)
    assert client.webhooks.api_base == f"{fixture['baseUrl']}/agents"


def test_create_trigger_fresh_returns_display_once_secret_and_never_logs_it(caplog):
    fixture = _load_fixture()
    case = fixture["cases"]["createTriggerFresh"]
    transport, captured = _make_transport(case["response"]["status"], case["response"]["body"])

    client = HyperCLI(api_key=API_KEY, api_url=fixture["baseUrl"])
    client.webhooks._transport = transport

    with caplog.at_level(logging.DEBUG):
        created = client.webhooks.create(fixture["agentId"], kind=case["request"]["body"]["kind"])

    assert len(captured) == 1
    req = captured[0]
    assert req.method == case["request"]["method"]
    assert str(req.url) == f"{fixture['baseUrl']}{case['request']['path']}"
    assert req.headers["authorization"] == f"Bearer {API_KEY}"
    assert req.headers["content-type"] == "application/json"
    assert "idempotency-key" not in req.headers
    sent_body = json.loads(req.content)
    assert sent_body == case["request"]["body"]
    assert "secret" not in sent_body

    assert created == WebhookRegistration(
        id="3c8f1a2b-7e4d-4c9a-9b1e-5a6f7c8d9e0f",
        url="https://api.hypercli.com/agents/webhooks/3c8f1a2b-7e4d-4c9a-9b1e-5a6f7c8d9e0f",
        state="active",
        kind="trigger",
        provider=None,
        label=None,
        session_id=None,
        secret="whsec_fixture_display_once_trigger_fresh_01",
    )
    assert created.secret == "whsec_fixture_display_once_trigger_fresh_01"
    assert created.secret not in repr(created)
    assert created.secret not in caplog.text


def test_create_trigger_with_session_id():
    fixture = _load_fixture()
    case = fixture["cases"]["createTriggerWithSessionId"]
    transport, captured = _make_transport(case["response"]["status"], case["response"]["body"])
    api = WebhooksAPI(API_KEY, api_base=fixture["baseUrl"], transport=transport)

    created = api.create(
        fixture["agentId"],
        kind=case["request"]["body"]["kind"],
        label=case["request"]["body"]["label"],
        session_id=case["request"]["body"]["sessionId"],
    )

    assert len(captured) == 1
    req = captured[0]
    assert req.method == case["request"]["method"]
    assert str(req.url) == f"{fixture['baseUrl']}{case['request']['path']}"
    assert json.loads(req.content) == case["request"]["body"]
    assert created == WebhookRegistration(
        id="5716d00f-9333-4d95-bfd8-1e079b98e77f",
        url="https://api.hypercli.com/agents/webhooks/5716d00f-9333-4d95-bfd8-1e079b98e77f",
        state="active",
        kind="trigger",
        provider=None,
        label="nightly-bound",
        session_id="11111111-2222-4333-8444-555555555555",
        secret="whsec_fixture_display_once_trigger_session_04",
    )


def test_create_rejects_caller_secret_keyword():
    fixture = _load_fixture()
    api = WebhooksAPI(API_KEY, api_base=fixture["baseUrl"])
    with pytest.raises(TypeError):
        api.create(fixture["agentId"], kind="trigger", secret="forbidden")  # type: ignore[call-arg]


def test_create_trigger_with_idempotency_key_forwards_header():
    fixture = _load_fixture()
    case = fixture["cases"]["createTriggerWithIdempotencyKey"]
    transport, captured = _make_transport(case["response"]["status"], case["response"]["body"])
    api = WebhooksAPI(API_KEY, api_base=fixture["baseUrl"], transport=transport)

    created = api.create(
        fixture["agentId"],
        kind=case["request"]["body"]["kind"],
        provider=case["request"]["body"]["provider"],
        label=case["request"]["body"]["label"],
        idempotency_key=case["request"]["headers"]["Idempotency-Key"],
    )

    assert len(captured) == 1
    req = captured[0]
    assert req.method == case["request"]["method"]
    assert str(req.url) == f"{fixture['baseUrl']}{case['request']['path']}"
    assert req.headers["authorization"] == f"Bearer {API_KEY}"
    assert req.headers["idempotency-key"] == "idem-trigger-ci-1"
    sent_body = json.loads(req.content)
    assert sent_body == case["request"]["body"]
    assert "secret" not in sent_body
    assert "idempotency_key" not in sent_body
    assert "idempotencyKey" not in sent_body

    assert created == WebhookRegistration(
        id="4605cffe-8222-4c84-aec7-0d968a87d66e",
        url="https://api.hypercli.com/agents/webhooks/4605cffe-8222-4c84-aec7-0d968a87d66e",
        state="active",
        kind="trigger",
        provider="github",
        label="ci-hook",
        session_id=None,
        secret="whsec_fixture_display_once_trigger_idem_02",
    )


def test_create_idempotent_replay_returns_registration_without_secret():
    fixture = _load_fixture()
    case = fixture["cases"]["createTriggerIdempotentReplay"]
    transport, captured = _make_transport(case["response"]["status"], case["response"]["body"])
    api = WebhooksAPI(API_KEY, agents_api_base=f"{fixture['baseUrl']}/agents", transport=transport)

    replayed = api.create(
        fixture["agentId"],
        kind=case["request"]["body"]["kind"],
        provider=case["request"]["body"]["provider"],
        label=case["request"]["body"]["label"],
        idempotency_key=case["request"]["headers"]["Idempotency-Key"],
    )

    req = captured[0]
    assert req.method == case["request"]["method"]
    assert str(req.url) == f"{fixture['baseUrl']}{case['request']['path']}"
    assert req.headers["idempotency-key"] == "idem-trigger-ci-1"
    assert json.loads(req.content) == case["request"]["body"]

    assert replayed.secret is None
    assert replayed == WebhookRegistration(
        id="4605cffe-8222-4c84-aec7-0d968a87d66e",
        url="https://api.hypercli.com/agents/webhooks/4605cffe-8222-4c84-aec7-0d968a87d66e",
        state="active",
        kind="trigger",
        provider="github",
        label="ci-hook",
        session_id=None,
        secret=None,
    )


def test_create_chat_telegram():
    fixture = _load_fixture()
    case = fixture["cases"]["createChatTelegram"]
    transport, captured = _make_transport(case["response"]["status"], case["response"]["body"])
    api = WebhooksAPI(API_KEY, api_base=fixture["baseUrl"], transport=transport)

    created = api.create(
        fixture["agentId"],
        kind=case["request"]["body"]["kind"],
        provider=case["request"]["body"]["provider"],
        label=case["request"]["body"]["label"],
    )

    req = captured[0]
    assert req.method == case["request"]["method"]
    assert str(req.url) == f"{fixture['baseUrl']}{case['request']['path']}"
    assert req.headers["authorization"] == f"Bearer {API_KEY}"
    sent_body = json.loads(req.content)
    assert sent_body == case["request"]["body"]
    assert isinstance(sent_body["kind"], str)

    assert created == WebhookRegistration(
        id="6941e475-592b-4ab3-938d-8dec02912ea7",
        url="https://api.hypercli.com/agents/webhooks/6941e475-592b-4ab3-938d-8dec02912ea7",
        state="active",
        kind="chat",
        provider="telegram",
        label="ops-bot",
        session_id=None,
        secret="whsec_fixture_display_once_chat_telegram_03",
    )


def test_list_webhooks_unwraps_items_and_maps_camel_case_timestamps():
    fixture = _load_fixture()
    case = fixture["cases"]["listWebhooks"]
    transport, captured = _make_transport(case["response"]["status"], case["response"]["body"])
    api = WebhooksAPI(API_KEY, api_base=fixture["baseUrl"], transport=transport)

    items = api.list(fixture["agentId"])

    assert len(captured) == 1
    req = captured[0]
    assert req.method == case["request"]["method"]
    assert str(req.url) == f"{fixture['baseUrl']}{case['request']['path']}"
    assert req.headers["authorization"] == f"Bearer {API_KEY}"
    assert req.content == b""

    assert items == [
        Webhook(
            id="4605cffe-8222-4c84-aec7-0d968a87d66e",
            kind="trigger",
            provider="github",
            label="ci-hook",
            session_id="11111111-2222-4333-8444-555555555555",
            state="active",
            created_at="2026-12-12T00:00:00+00:00",
            updated_at="2026-12-12T00:00:00+00:00",
        ),
        Webhook(
            id="6941e475-592b-4ab3-938d-8dec02912ea7",
            kind="chat",
            provider="telegram",
            label="ops-bot",
            session_id=None,
            state="revoked",
            created_at="2026-12-12T00:01:00+00:00",
            updated_at="2026-12-12T00:02:00+00:00",
        ),
    ]


def test_list_rejects_bare_array_response():
    fixture = _load_fixture()
    transport, _ = _make_transport(200, [])
    api = WebhooksAPI(API_KEY, api_base=fixture["baseUrl"], transport=transport)

    with pytest.raises(ValueError, match="must be a JSON object"):
        api.list(fixture["agentId"])


def test_revoke_webhook_returns_typed_200_receipt():
    fixture = _load_fixture()
    case = fixture["cases"]["revokeWebhook"]
    transport, captured = _make_transport(case["response"]["status"], case["response"]["body"])
    api = WebhooksAPI(API_KEY, api_base=fixture["baseUrl"], transport=transport)
    webhook_id = case["request"]["path"].rsplit("/", 1)[-1]

    receipt = api.revoke(fixture["agentId"], webhook_id)

    assert len(captured) == 1
    req = captured[0]
    assert req.method == case["request"]["method"]
    assert str(req.url) == f"{fixture['baseUrl']}{case['request']['path']}"
    assert req.headers["authorization"] == f"Bearer {API_KEY}"
    assert req.content == b""

    assert receipt == WebhookRevokeReceipt(
        id="4605cffe-8222-4c84-aec7-0d968a87d66e",
        state="revoked",
        kind="trigger",
        provider="github",
        label="ci-hook",
        session_id="11111111-2222-4333-8444-555555555555",
    )


def test_path_segments_are_percent_encoded():
    fixture = _load_fixture()
    case = fixture["cases"]["revokeWebhook"]
    transport, captured = _make_transport(case["response"]["status"], case["response"]["body"])
    api = WebhooksAPI(API_KEY, api_base=fixture["baseUrl"], transport=transport)

    api.revoke("agent/with space", "wh#1/2")

    assert (
        str(captured[0].url)
        == f"{fixture['baseUrl']}/agents/deployments/agent%2Fwith%20space/webhooks/wh%231%2F2"
    )


def test_mutations_do_not_retry_on_transport_error():
    fixture = _load_fixture()
    attempts = 0

    def fail_transport(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        raise httpx.ConnectError("connection reset", request=request)

    api = WebhooksAPI(
        API_KEY,
        api_base=fixture["baseUrl"],
        transport=httpx.MockTransport(fail_transport),
    )

    with pytest.raises(httpx.ConnectError):
        api.create(fixture["agentId"], kind="trigger")
    assert attempts == 1

    attempts = 0
    with pytest.raises(httpx.ConnectError):
        api.revoke(fixture["agentId"], fixture["missingWebhookId"])
    assert attempts == 1


@pytest.mark.parametrize(
    "case_name",
    [
        "error400ChatProviderUnavailable",
        "error400ChatSessionIdForbidden",
        "error400ProviderInvalid",
        "error400IdempotencyKeyInvalid",
        "error401MissingAuth",
        "error403OwnerAccessRequired",
        "error403ServiceCredentialForbidden",
        "error404AgentNotFound",
        "error404WebhookNotFound",
        "error409IdempotencyKeyConflict",
        "error409LabelSessionIdConflict",
        "error409ProviderConflict",
        "error422ExtraFieldForbidden",
    ],
)
def test_error_responses_surface_api_error_with_status_and_detail(case_name: str):
    fixture = _load_fixture()
    case = fixture["cases"][case_name]
    transport, captured = _make_transport(case["response"]["status"], case["response"]["body"])
    api = WebhooksAPI(API_KEY, api_base=fixture["baseUrl"], transport=transport)

    req_spec = case["request"]
    method = req_spec["method"]
    with pytest.raises(APIError) as exc_info:
        if method == "GET":
            target_agent = fixture["missingAgentId"] if case_name == "error404AgentNotFound" else fixture["agentId"]
            api.list(target_agent)
        elif method == "DELETE":
            api.revoke(fixture["agentId"], fixture["missingWebhookId"])
        else:
            body = req_spec["body"]
            api.create(
                fixture["agentId"],
                kind=body["kind"],
                provider=body.get("provider"),
                label=body.get("label"),
                session_id=body.get("sessionId"),
                idempotency_key=req_spec["headers"].get("Idempotency-Key"),
            )

    assert len(captured) == 1
    assert captured[0].method == method
    assert str(captured[0].url) == f"{fixture['baseUrl']}{req_spec['path']}"
    assert captured[0].headers["authorization"] == f"Bearer {API_KEY}"

    err = exc_info.value
    assert err.status_code == case["response"]["status"]
    assert err.detail == case["response"]["body"]["detail"]
