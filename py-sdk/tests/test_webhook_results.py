import json
import ssl
from http.client import HTTPConnection, HTTPSConnection
from io import BytesIO
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from hypercli import WebhookResultError, get_webhook_result


FIXTURE = json.loads((Path(__file__).resolve().parents[2] / "rs-sdk/tests/fixtures/webhooks-results.json").read_text())
SECRET = FIXTURE["webhookSecret"]
CANCELLED = {"requestId": "r", "state": "cancelled", "settledAt": "2026-12-01T00:00:00Z", "usage": None}


def receiver(monkeypatch, status, body, headers=None):
    seen = []

    class Socket:
        def sendall(self, data):
            seen.append(data.decode("ascii").split("\r\n"))

        def makefile(self, mode):
            fields = "".join(f"{key}: {value}\r\n" for key, value in (headers or {}).items())
            return BytesIO(f"HTTP/1.1 {status} Test\r\n{fields}\r\n{json.dumps(body)}".encode())

        def close(self):
            pass

    def connect(self):
        assert self.host in (urlsplit(FIXTURE["baseUrl"]).hostname, "receiver.invalid", "::1")
        assert self.port == 443
        assert self._context.check_hostname and self._context.verify_mode == ssl.CERT_REQUIRED
        assert self.debuglevel == 0
        self.sock = Socket()

    monkeypatch.setattr(HTTPSConnection, "connect", connect)
    return seen


@pytest.mark.parametrize("name", FIXTURE["cases"])
def test_receiver_contract(name, monkeypatch):
    assert len(FIXTURE["cases"]) == 11
    case = FIXTURE["cases"][name]
    req, resp = case["request"], case["response"]
    _, _, _, webhook, _, request_id = req["path"].split("/")
    auth = req["headers"].get("Authorization", "")
    seen = receiver(monkeypatch, resp["status"], resp["body"], resp.get("headers"))

    def lookup():
        return get_webhook_result(webhook, request_id, auth.removeprefix("Bearer "), agents_api_base=FIXTURE["baseUrl"])

    if not auth:
        with pytest.raises(WebhookResultError):
            lookup()
        assert not seen
        return
    if resp["status"] == 200:
        lookup_result = lookup()
        assert lookup_result.result == resp["body"]
        assert lookup_result.retry_after_seconds == (1 if name == "queuedUnsettled" else None)
    else:
        with pytest.raises(WebhookResultError) as err:
            lookup()
        assert err.value.status == resp["status"]
        assert resp["body"]["detail"] in str(err.value)
    assert len(seen) == 1
    request = seen[0]
    assert request[0] == f"GET {req['path']} HTTP/1.1"
    assert f"Host: {urlsplit(FIXTURE['baseUrl']).netloc}" in request
    assert [line for line in request if line.lower().startswith("authorization:")] == [f"Authorization: {auth}"]
    assert not any(line.lower().startswith(("cookie:", "x-api-key:")) for line in request)


def lookup_one():
    return get_webhook_result("w", "r", SECRET, agents_api_base="https://receiver.invalid")


def test_cancellation_and_malformed_receipts(monkeypatch):
    receiver(monkeypatch, 200, CANCELLED)
    assert lookup_one().result == CANCELLED
    for fields in [
        {"requestId": "other"}, {"state": "accepted"}, {"state": "queued"}, {"usage": False},
        {"usage": -1}, {"usage": 0.1}, {"settledAt": None}, {"message": SECRET},
        {"error": {"code": "cancel", "message": SECRET}},
    ]:
        receiver(monkeypatch, 200, {**CANCELLED, **fields})
        with pytest.raises(WebhookResultError) as err:
            lookup_one()
        assert SECRET not in repr(err.value)


@pytest.mark.parametrize("status", [201, 307, 401, 404, 429, 500, 503])
def test_no_redirect_retry_or_echo(status, monkeypatch):
    headers = {"Location": "/other", "Retry-After": "7" if status == 429 else SECRET}
    seen = receiver(monkeypatch, status, {"detail": SECRET}, headers)
    with pytest.raises(WebhookResultError) as err:
        lookup_one()
    assert len(seen) == 1
    assert err.value.status == status
    assert err.value.retry_after_seconds == (7 if status == 429 else None)
    assert SECRET not in repr(err.value)


def test_transport_does_not_retain_request(monkeypatch):
    def fail(self):
        raise OSError(SECRET)

    monkeypatch.setattr(HTTPSConnection, "connect", fail)
    with pytest.raises(WebhookResultError) as err:
        lookup_one()
    assert SECRET not in repr(err.value)
    assert err.value.__context__ is None


@pytest.mark.parametrize("base", [
    "", "receiver.invalid", "ftp://receiver.invalid", "https:///missing", "https://@receiver.invalid",
    "https://user:pass@receiver.invalid", "https://receiver.invalid:bad", "https://receiver.invalid:",
    "http://receiver.invalid:0", "https://receiver.invalid:65536", "https://receiver.invalid?query",
    "https://receiver.invalid#anchor", "https://receiver.invalid\\other", "https://receiver.invalid\n",
    "https://receiver.invalid/%2e%2e", "https://receiver.invalid/%2F", "https://receiver.invalid//other",
])
def test_invalid_base_never_dials(base, monkeypatch):
    def fail(self):
        pytest.fail("invalid receiver base reached connect")

    monkeypatch.setattr(HTTPConnection, "connect", fail)
    monkeypatch.setattr(HTTPSConnection, "connect", fail)
    with pytest.raises(WebhookResultError) as err:
        get_webhook_result("w", "r", SECRET, agents_api_base=base)
    assert err.value.__context__ is None


@pytest.mark.parametrize("key", ["HYPER_AGENTS_API_BASE", "HYPER_API_BASE"])
def test_configured_userinfo_rejected_before_normalization(key, monkeypatch):
    monkeypatch.delenv("HYPER_AGENTS_API_BASE", raising=False)
    monkeypatch.setenv(key, f"https://{SECRET}@receiver.invalid")
    seen = receiver(monkeypatch, 200, CANCELLED)
    with pytest.raises(WebhookResultError) as err:
        get_webhook_result("w", "r", SECRET)
    assert not seen and SECRET not in repr(err.value)


def test_path_encoding_and_base_prefix(monkeypatch):
    seen = receiver(monkeypatch, 200, {"requestId": "r/?", "state": "queued"})
    get_webhook_result("w/#", "r/?", SECRET, agents_api_base="https://receiver.invalid/prefix/api/")
    assert seen[0][0] == "GET /prefix/agents/webhooks/w%2F%23/results/r%2F%3F HTTP/1.1"


def test_default_ipv6_port(monkeypatch):
    seen = receiver(monkeypatch, 200, CANCELLED)
    get_webhook_result("w", "r", SECRET, agents_api_base="https://[::1]")
    assert "Host: [::1]" in seen[0]
