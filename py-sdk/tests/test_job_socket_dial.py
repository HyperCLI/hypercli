"""Bearer dialing for Director's job client sockets.

The dial presents the client's own credential (API key or account JWT) as
``?token=`` on the socket URL; the credential never rides plaintext ws://
unless the client is explicitly configured with a plain-http base. There is
no ticket mint, no job_key, and no subprotocol.
"""
from __future__ import annotations

import json
from types import SimpleNamespace
from urllib.parse import quote

import httpx
import pytest
from websockets.exceptions import ConnectionClosedError
from websockets.frames import Close

from hypercli import HyperCLI
from hypercli.http import APIError
from hypercli.logs import LogStream, stream_logs
from hypercli.shell import shell_connect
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
    [("https://api.example.com", False), ("http://localhost:8000", True), ("ws://x", False), ("wss://x", False)],
)
def test_allows_plain_ws(base, expected):
    assert allows_plain_ws(base) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize("base,ws,ambient,key", [
    ("https://selected.invalid:8443/p/api/", "wss://selected.invalid:8443/p",
     "http://ambient.invalid", "fake.header.signature"),
    ("http://local.invalid:8080/p", "ws://local.invalid:8080/p",
     "https://ambient.invalid", "hyper_api_fixture+/&="),
])
@pytest.mark.parametrize("operation,path,query", [
    ("log", "logs", ""),
    ("stream", "logs", ""),
    ("shell", "shell", "shell=%2Fbin%2Fa%20b%26&"),
    ("raw", "shell", "shell=%2Fbin%2Fa%20b%26&"),
    ("feed", "lifecycle", ""),
    ("metrics", "metrics/jobs", "interval=7&"),
    ("snapshot", "metrics/jobs", "interval=60&"),
])
async def test_job_dial_uses_client(monkeypatch, caplog, base, ws, ambient, key,
                                    operation, path, query):
    monkeypatch.setenv("HYPER_API_BASE", ambient)
    client = HyperCLI(api_url=base, api_key=key)
    jobs = client.jobs
    monkeypatch.setattr(jobs, "get", lambda _: SimpleNamespace(state="running"))
    monkeypatch.setattr(httpx.Client, "send", lambda *a, **kw: pytest.fail("unexpected REST"))
    calls = []

    async def refuse(url, **options):
        calls.append(url)
        error = OSError(f"refused {url} Bearer {key}")
        error.response = SimpleNamespace(status_code=403)
        raise error

    monkeypatch.setattr("websockets.connect", refuse)
    job = "a/b ?#"
    shell = "/bin/a b&"
    with pytest.raises((OSError, RuntimeError)) as caught:
        await {
            "log": lambda: LogStream(client, job, fetch_initial=False).connect(),
            "stream": lambda: stream_logs(client, job, print, fetch_initial=False),
            "shell": lambda: shell_connect(client, job, shell),
            "raw": lambda: jobs.shell_connect(job, shell),
            "feed": lambda: anext(jobs.lifecycle_stream(job)),
            "metrics": lambda: anext(jobs.metrics_stream(job, interval=7)),
            "snapshot": lambda: jobs.metrics(job),
        }[operation]()
    encoded = quote(key, safe="")
    assert calls == [f"{ws}/orchestra/ws/{path}/a%2Fb%20%3F%23?{query}token={encoded}"]
    assert "403" in str(caught.value)
    for secret in (key, encoded, "token="):
        assert secret not in repr(caught.value) + caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("error,expected,match", [
    (ConnectionClosedError, RuntimeError, "4401"),
    (TimeoutError, TimeoutError, "timed out"),
    (ConnectionRefusedError, ConnectionRefusedError, "refused"),
])
async def test_job_dial_failure_diagnostics(monkeypatch, error, expected, match):
    async def connect(url, **options):
        if error is ConnectionClosedError:
            raise error(Close(4401, url), None)
        raise error(url)

    monkeypatch.setattr("websockets.connect", connect)
    client = HyperCLI(api_url="https://selected.invalid", api_key=CREDENTIAL)
    with pytest.raises(expected, match=match) as caught:
        await client.jobs.shell_connect("job-1")
    assert CREDENTIAL not in repr(caught.value)
    assert "token=" not in repr(caught.value)


MINT = {"job_id": "job-1", "hostname": "job.invalid", "token": "fake.lb.signature",
        "expires_at": "2027-01-01T00:00:00Z"}


@pytest.mark.parametrize("expiry", [MINT["expires_at"], "2027-01-01T01:00:00+01:00"])
def test_job_token_post(monkeypatch, expiry):
    calls = []

    def send(self, request, **kwargs):
        calls.append((request.method, str(request.url), request.headers["Authorization"],
                      request.content))
        body = {**MINT, "job_id": "a/b?#", "expires_at": expiry}
        return httpx.Response(200, json=body, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    client = HyperCLI(api_url="https://selected.invalid/p", api_key=CREDENTIAL)
    assert client.jobs.token("a/b?#") == MINT["token"]
    assert calls == [("POST", "https://selected.invalid/p/api/jobs/a%2Fb%3F%23/token",
                      f"Bearer {CREDENTIAL}", b"")]


@pytest.mark.parametrize("body", [
    [], {}, {"token": MINT["token"]}, {**MINT, "job_id": "other"},
    {**MINT, "hostname": " "}, {**MINT, "token": 4}, {**MINT, "token": ""},
    {**MINT, "expires_at": "invalid"}, {**MINT, "expires_at": None},
    {**MINT, "expires_at": "2027-01-01"},
    {**MINT, "expires_at": "2027-01-01T00:00:00"},
    {**MINT, "expires_at": "0001-01-01T00:00:00+01:00"},
    {**MINT, "expires_at": "9999-12-31T23:59:59-01:00"},
])
def test_job_token_requires_producer_response(monkeypatch, body):
    monkeypatch.setattr(httpx.Client, "send", lambda self, request, **kw:
                        httpx.Response(200, json=body, request=request))
    client = HyperCLI(api_url="https://selected.invalid", api_key=CREDENTIAL)
    with pytest.raises(ValueError, match="invalid job token response") as caught:
        client.jobs.token("job-1")
    assert MINT["token"] not in repr(caught.value)


@pytest.mark.parametrize("base,endpoint", [
    ("", "/api/jobs/job-1/token"),
    ("/p", "/p/api/jobs/job-1/token"),
    ("/p/api/", "/p/api/jobs/job-1/token"),
])
def test_job_token_denial_is_safe(monkeypatch, caplog, base, endpoint):
    calls = []

    def send(self, request, **kwargs):
        calls.append((request.method, str(request.url), request.headers["Authorization"]))
        return httpx.Response(409, json={"detail": f"Bearer {CREDENTIAL}", **MINT},
                              request=request, headers={"Retry-After": "9"})

    monkeypatch.setattr(httpx.Client, "send", send)
    client = HyperCLI(api_url=f"https://chosen.invalid{base}", api_key=CREDENTIAL)
    with pytest.raises(APIError) as caught:
        client.jobs.token("job-1")
    assert calls == [("POST", f"https://chosen.invalid{endpoint}", f"Bearer {CREDENTIAL}")]
    assert caught.value.status_code == 409
    assert caught.value.retry_after_seconds == 9
    for secret in (CREDENTIAL, MINT["token"]):
        assert secret not in repr(caught.value) + str(caught.value) + caplog.text


# Mirror rs-sdk/src/jobs.rs::lb_token_requires_a_valid_zoned_expiry.
@pytest.mark.parametrize("expiry,valid", [
    ("2030-01-02T03:04:05Z", True),
    ("2032-02-29T23:59:59.123+05:30", True),
    ("2000-02-29T00:00:00-07:00", True),
    ("2030-01-02T03:04:05", False),
    ("2030-01-02T24:04:05Z", False),
    ("2030-01-02T03:60:05Z", False),
    ("2030-01-02T03:04:60Z", False),
    ("2030-01-02T03:04:05+24:00", False),
    ("2030-01-02T03:04:05-01:60", False),
    ("2030-01-02T03:04:05+0100", False),
    ("2030/01/02T03:04:05Z", False),
    ("2030-01-02 03:04:05Z", False),
    ("2030-01-02T03-04-05Z", False),
    ("2030-01-02T03:04:05.Z", False),
    ("2030-02-29T03:04:05Z", False),
    ("2100-02-29T03:04:05Z", False),
    ("2030-04-31T03:04:05Z", False),
    ("2030-01-02T03:04:05.123456789Z", True),
])
def test_job_token_zoned_expiry(monkeypatch, expiry, valid):
    def send(self, request, **kwargs):
        return httpx.Response(200, json={**MINT, "expires_at": expiry}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    client = HyperCLI(api_url="https://chosen.invalid", api_key=CREDENTIAL)
    if valid:
        assert client.jobs.token("job-1") == MINT["token"]
    else:
        with pytest.raises(ValueError, match="invalid job token response"):
            client.jobs.token("job-1")


def test_job_token_transport_error_is_safe(monkeypatch):
    def send(self, request, **kwargs):
        raise httpx.LocalProtocolError(f"invalid header: {request.headers['Authorization']}")

    monkeypatch.setattr(httpx.Client, "send", send)
    client = HyperCLI(api_url="https://selected.invalid", api_key=CREDENTIAL)
    with pytest.raises(RuntimeError, match="LocalProtocolError") as caught:
        client.jobs.token("job-1")
    assert CREDENTIAL not in repr(caught.value)


@pytest.mark.asyncio
async def test_job_metrics_error_does_not_echo_bearer(monkeypatch):
    class Socket:
        async def __aiter__(self):
            yield json.dumps({"event": "metrics_error", "detail": f"denied ?token={CREDENTIAL}"})

        async def close(self):
            pass

    async def connect(url, **options):
        return Socket()

    monkeypatch.setattr("websockets.connect", connect)
    client = HyperCLI(api_url="https://selected.invalid", api_key=CREDENTIAL)
    with pytest.raises(RuntimeError) as caught:
        await client.jobs.metrics("job-1")
    assert CREDENTIAL not in repr(caught.value)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["metrics", "feed", "shell"])
async def test_job_close_keeps_code_without_echoing_bearer(monkeypatch, operation):
    class Socket:
        def __aiter__(self):
            return self

        async def __anext__(self):
            raise ConnectionClosedError(Close(4401, f"denied ?token={CREDENTIAL}"), None)

        async def close(self):
            pass

    async def connect(url, **options):
        return Socket()

    monkeypatch.setattr("websockets.connect", connect)
    client = HyperCLI(api_url="https://selected.invalid", api_key=CREDENTIAL)
    if operation == "shell":
        reasons = []
        session = await shell_connect(client, "job-1", on_close=reasons.append)
        await session._reader_task
        message, = reasons
    else:
        stream = client.jobs.metrics_stream if operation == "metrics" else client.jobs.lifecycle_stream
        with pytest.raises((ConnectionClosedError, RuntimeError)) as caught:
            await anext(stream("job-1"))
        message = str(caught.value)
    assert "4401" in message
    assert CREDENTIAL not in message
