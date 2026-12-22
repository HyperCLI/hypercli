import json
import logging
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread
from unittest.mock import Mock

import pytest

from hypercli import TopUpCodeBalance, TopUpCodeRedemption
from hypercli.billing import Billing
from hypercli.http import APIError, HTTPClient


@pytest.fixture
def receipt():
    return {
        "user_id": "owner", "transaction_id": "22222222-2222-4222-8222-222222222222", "amount_units": 1,
        "amount_usd": "0.000001", "rewards": True, "adjustment_count": 2,
        "new_balance": {
            "user_id": "owner", "currency": "USD", "decimals": 6, "premium_paused": False,
            "balance": "-1.000000", "balance_units": -1000000,
            "rewards_balance": "0.000001", "rewards_balance_units": 1,
            "total_balance": "-0.999999", "total_balance_units": -999999,
            "pending_reservations": "0.000002", "pending_reservations_units": 2,
            "available_balance": "-1.000001", "available_balance_units": -1000001,
        },
    }


@pytest.fixture
def owner(monkeypatch, receipt):
    send = Mock(return_value=(200, "", json.dumps({**receipt, "code": "voucher"}).encode()))
    monkeypatch.setattr("hypercli.billing.request_once", send)
    http = HTTPClient("https://product.invalid/prefix", "fixture", timeout=7)
    try:
        yield Billing(http), send
    finally:
        http.close()


def test_typed_owner_receipt(owner):
    billing, send = owner
    with pytest.raises(ValueError):
        billing.redeem_topup_code("   ")
    send.assert_not_called()
    result = billing.redeem_topup_code(" voucher ")
    send.assert_called_once()
    base, method, path = send.call_args.args
    assert base.netloc == "product.invalid" and method == "POST"
    assert path == "/prefix/api/topup-codes/redeem"
    assert send.call_args.kwargs["timeout"] == 7
    assert json.loads(send.call_args.kwargs["body"]) == {"code": "voucher"}
    assert isinstance(result, TopUpCodeRedemption)
    assert isinstance(result.new_balance, TopUpCodeBalance)
    assert result.amount_units == 1 and result.amount_usd == "0.000001"
    assert result.rewards and result.adjustment_count == 2
    assert result.new_balance.available_units == -1000001
    assert "voucher" not in repr(result)


@pytest.mark.parametrize("key,value", [
    ("new_balance", None), ("amount_units", True), ("amount_usd", "0.000002"),
    ("rewards", 1), ("adjustment_count", -1), ("transaction_id", "voucher"),
    ("transaction_id", "tx-Q7Z"), ("transaction_id", "22222222222242228222222222222222"),
    ("transaction_id", "22222222-2222-1222-8222-222222222222"),
    ("transaction_id", "22222222-2222-4222-7222-222222222222"),
    ("transaction_id", "22222222-2222-4222-8222-22222222222F"),
    ("new_balance.user_id", "other"), ("new_balance.decimals", 2),
    ("new_balance.premium_paused", None), ("new_balance.balance_units", 1.0),
])
def test_invalid_receipt(owner, receipt, key, value):
    target = receipt["new_balance"] if "." in key else receipt
    target[key.split(".")[-1]] = value
    billing, send = owner
    send.return_value = (200, "", json.dumps(receipt).encode())
    with pytest.raises(RuntimeError, match="outcome unknown"):
        billing.redeem_topup_code("voucher")
    send.assert_called_once()


@pytest.mark.parametrize("user_id,code", [
    ("legacy-4", "4"), ("legacy-Q7Z", "Q7Z"), ("a" * 36, "4"),
    ("11111111-1111-4111-8111-111111111111", "4"),
])
def test_short_code_and_legacy_owner(owner, receipt, user_id, code):
    billing, send = owner
    receipt["user_id"] = receipt["new_balance"]["user_id"] = user_id
    send.return_value = (200, "", json.dumps(receipt).encode())
    result = billing.redeem_topup_code(code)
    assert not hasattr(result, "user_id") and not hasattr(result.new_balance, "user_id")
    assert "Q7Z" not in repr(result) and "fixture" not in repr(result)
    assert result.transaction_id == receipt["transaction_id"]
    send.assert_called_once()


@pytest.mark.parametrize("user_id", ["", " ", "a" * 37, "bad\nid", "Q7Z", "fixture", "legacy-fixture"])
def test_invalid_or_echoed_owner(owner, receipt, user_id):
    billing, send = owner
    receipt["user_id"] = receipt["new_balance"]["user_id"] = user_id
    send.return_value = (200, "", json.dumps(receipt).encode())
    with pytest.raises(RuntimeError, match="outcome unknown") as err:
        billing.redeem_topup_code("Q7Z")
    assert "fixture" not in repr(err.value) and "Q7Z" not in repr(err.value)
    send.assert_called_once()


@pytest.mark.parametrize("echo", ["code", "credential", "embedded"])
def test_even_valid_uuid_cannot_echo_secrets(owner, receipt, echo):
    billing, send = owner
    tx = receipt["transaction_id"]
    if echo != "code":
        billing._http.api_key = tx if echo == "credential" else "2222-4222"
    send.return_value = (200, "", json.dumps(receipt).encode())
    with pytest.raises(RuntimeError, match="outcome unknown"):
        billing.redeem_topup_code(tx if echo == "code" else "4")
    send.assert_called_once()


def test_large_producer_rounding(owner, receipt):
    billing, send = owner
    receipt.update(amount_units=8589934592000001, amount_usd="8589934592.000001")
    send.return_value = (200, "", json.dumps(receipt).encode())
    assert billing.redeem_topup_code("first").amount_units == 8589934592000001
    receipt["amount_usd"] = "8589934592.000002"
    send.return_value = (200, "", json.dumps(receipt).encode())
    with pytest.raises(RuntimeError, match="outcome unknown"):
        billing.redeem_topup_code("second")


def test_preflight(owner):
    billing, send = owner
    billing._http.base_url = "https://userinfo@product.invalid"
    with pytest.raises(ValueError, match="not sent"):
        billing.redeem_topup_code("voucher")
    billing._http.api_key = ""
    with pytest.raises(ValueError, match="API key"):
        billing.redeem_topup_code("voucher")
    send.assert_not_called()


@pytest.mark.parametrize("level", [logging.INFO, logging.DEBUG])
@pytest.mark.parametrize("status", [307, 308, 401, 403, 404, 409, 410, 503, 200, None, "malformed"])
def test_no_replay_redirect_or_echo(monkeypatch, caplog, capsys, status, level):
    seen = []

    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append((self.path, self.headers.get_all("Authorization"), body))
            if status is None:
                return
            if status == "malformed":
                self.wfile.write(b"HTTP/1.1 voucher\r\n\r\n")
                return
            self.send_response_only(status, "reason-voucher")
            self.send_header("Location", "/sink")
            self.send_header("X-Echo", "header-voucher")
            self.end_headers()
            self.wfile.write(b"body-voucher")

    caplog.set_level(level)
    monkeypatch.setattr(HTTPConnection, "debuglevel", 1)
    monkeypatch.setenv("HYPER_AGENTS_API_KEY", "unrelated-fixture")
    with HTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, args=(0.01,))
        http = HTTPClient(f"http://127.0.0.1:{server.server_port}", "fixture", timeout=2)
        worker.start()
        try:
            expected = RuntimeError if status in (200, None, "malformed") else APIError
            with pytest.raises(expected) as caught:
                Billing(http).redeem_topup_code("voucher")
        finally:
            http.close()
            server.shutdown()
            worker.join()
    assert seen == [("/api/topup-codes/redeem", ["Bearer fixture"], {"code": "voucher"})]
    assert caught.value.__context__ is None
    if isinstance(caught.value, APIError):
        assert caught.value.status_code == status
        assert ("outcome unknown" in str(caught.value)) == (status == 503)
    assert HTTPConnection.debuglevel == 1
    logging.getLogger("httpx").log(level, "unrelated request")
    assert "unrelated request" in caplog.messages
    out, err = capsys.readouterr()
    diagnostic = repr(caught.value) + caplog.text + repr([r.args for r in caplog.records]) + out + err
    assert "voucher" not in diagnostic and "Bearer fixture" not in diagnostic
