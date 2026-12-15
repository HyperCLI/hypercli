"""Bearer dialing for Director's job client sockets.

The dial presents the client's own credential (API key or account JWT) as
``?token=`` on the socket URL; the credential never rides plaintext ws://
unless the client is explicitly configured with a plain-http base. There is
no ticket mint, no job_key, and no subprotocol.
"""
from __future__ import annotations

from urllib.parse import quote

import pytest

from hypercli.socket_access import allows_plain_ws, bearer_socket_url

CREDENTIAL = "hyper_api_test-key-123"
LOGS_PATH = "/orchestra/ws/logs/job-1"


def test_bearer_url_carries_the_credential_as_token_query():
    url = bearer_socket_url("wss://api.example.com", LOGS_PATH, CREDENTIAL, api_base="https://api.example.com")
    assert url == f"wss://api.example.com{LOGS_PATH}?token={CREDENTIAL}"


def test_bearer_url_appends_to_an_existing_query():
    url = bearer_socket_url(
        "wss://api.example.com", "/orchestra/ws/shell/job-1?shell=%2Fbin%2Fbash",
        CREDENTIAL, api_base="https://api.example.com",
    )
    assert url == f"wss://api.example.com/orchestra/ws/shell/job-1?shell=%2Fbin%2Fbash&token={CREDENTIAL}"


def test_the_credential_is_url_encoded():
    raw = "hyper_api_a b/c"
    url = bearer_socket_url("wss://api.example.com", LOGS_PATH, raw, api_base="https://x.example.com")
    assert raw not in url
    assert url.endswith(f"token={quote(raw, safe='')}")


def test_plaintext_ws_is_refused_for_a_tls_client():
    with pytest.raises(ValueError):
        bearer_socket_url("ws://api.example.com", LOGS_PATH, CREDENTIAL, api_base="https://api.example.com")


def test_plaintext_ws_is_allowed_for_an_explicit_plain_http_client():
    url = bearer_socket_url("ws://api.example.com", LOGS_PATH, CREDENTIAL, api_base="http://api.example.com")
    assert url == f"ws://api.example.com{LOGS_PATH}?token={CREDENTIAL}"


def test_an_empty_credential_is_refused():
    with pytest.raises(ValueError):
        bearer_socket_url("wss://api.example.com", LOGS_PATH, "", api_base="https://api.example.com")


@pytest.mark.parametrize(
    "base,expected",
    [("https://api.example.com", False), ("http://localhost:8000", True), ("ws://x", True), ("wss://x", False)],
)
def test_allows_plain_ws(base, expected):
    assert allows_plain_ws(base) is expected
