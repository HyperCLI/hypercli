"""Every job client socket dial mints an admission ticket; the legacy job_key is only the fallback.

Director admits ``Sec-WebSocket-Protocol: job-ticket, <ticket>`` (never a URL
credential). Deployments that issue no ticket yet are dialed exactly as before.
"""
import asyncio
import logging
from types import SimpleNamespace as NS

import pytest
import websockets
from websockets.exceptions import InvalidStatus

import hypercli
from hypercli.http import APIError
from hypercli.jobs import Jobs, JobTicket
from hypercli.logs import LogStream, stream_logs
from hypercli.shell import shell_connect

JOB = {
    "job_id": "job-1", "job_key": "job-key-123", "state": "running", "gpu_type": "l40s", "gpu_count": 1,
    "region": "oh", "interruptible": True, "price_per_hour": 1.2, "price_per_second": 0.0003,
    "docker_image": "nvidia/cuda", "command": "", "runtime": 120, "hostname": "job.example.test",
}
TICKET = "header.payload.signature"
SERVER_WS = "wss://director.example.test/orchestra/ws/{path}/job-1"
LEGACY = {
    "jobs_shell": "wss://api.hypercli.com/orchestra/ws/shell/job-1?token=job-key-123&shell=/bin/bash",
    "jobs_metrics": "wss://api.hypercli.com/orchestra/ws/metrics/jobs/job-key-123?interval=5",
    "jobs_lifecycle": "wss://api.hypercli.com/orchestra/ws/lifecycle/job-key-123",
    "log_stream": "wss://api.hypercli.com/orchestra/ws/logs/job-key-123",
    "module_shell": "wss://api.hypercli.com/orchestra/ws/shell/job-1?token=job-key-123&shell=/bin/bash",
}
TICKETED = {
    "jobs_shell": "wss://director.example.test/orchestra/ws/shell/job-1",
    "jobs_metrics": "wss://director.example.test/orchestra/ws/metrics/jobs/job-1",
    "jobs_lifecycle": "wss://director.example.test/orchestra/ws/lifecycle/job-1",
    "log_stream": "wss://director.example.test/orchestra/ws/logs/job-1",
    "module_shell": "wss://director.example.test/orchestra/ws/shell/job-1",
}
PURPOSE = {"jobs_shell": "shell", "jobs_metrics": "metrics", "jobs_lifecycle": "lifecycle", "log_stream": "logs",
           "module_shell": "shell"}
SOCKET_PATH = {"shell": "shell", "metrics": "metrics/jobs", "lifecycle": "lifecycle", "logs": "logs"}
SITES = sorted(LEGACY)


def ticket_body(purpose, shell=None):
    return {"job_id": "job-1", "ticket": TICKET, "expires_at": "2026-12-15T12:05:00+00:00",
            "ws_url": SERVER_WS.format(path=SOCKET_PATH[purpose])}


class HTTP:
    """Records API calls. ``answer(purpose, shell)`` returns the ticket body or raises."""

    def __init__(self, answer=ticket_body, job=JOB):
        self.api_key = "hyper_api_test_key"
        self.base_url = "https://api.hypercli.com"
        self.calls = []
        self.answer = answer
        self.job = dict(job)

    def post(self, path, json=None, timeout=None):
        self.calls.append(("post", path, json))
        assert path == "/api/jobs/job-1/ticket", path
        return self.answer(json["purpose"], json.get("shell"))

    def get(self, path, params=None):
        self.calls.append(("get", path, params))
        return {"logs": "earlier\n"} if path == "/api/jobs/job-1/logs" else dict(self.job)

    @property
    def mints(self):
        return [call for call in self.calls if call[0] == "post"]

    @property
    def job_fetches(self):
        return [call for call in self.calls if call == ("get", "/api/jobs/job-1", None)]


class Socket:
    """A connected stream: yields ``frames`` in order, then reports a clean close."""

    def __init__(self, frames, protocols=()):
        self.frames = list(frames)
        self.protocols = protocols
        self.closed = False

    def __aiter__(self):
        return self._frames()

    async def _frames(self):
        while self.frames:
            yield self.frames.pop(0)

    async def recv(self):
        if not self.frames:
            raise websockets.ConnectionClosedOK(None, None)
        return self.frames.pop(0)

    async def send(self, data):
        pass

    async def close(self):
        self.closed = True

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        await self.close()


class Connection:
    """What websockets.connect(...) returns: await it for the socket, or ``async with`` it."""

    def __init__(self, socket, dial):
        self.socket = socket
        self.dial = dial

    def __await__(self):
        return self._await().__await__()

    async def _await(self):
        # The real handshake happens on await: a Director that refuses the
        # upgrade (HTTP 403 before accept) raises InvalidStatus here.
        if self.dial.refuse_all or (self.dial.refuse_ticketed and self.socket.protocols):
            raise InvalidStatus(NS(status_code=403, headers={}, reason="Forbidden"))
        return self.socket

    async def __aenter__(self):
        return self.socket

    async def __aexit__(self, *exc):
        await self.socket.close()


class Dial:
    """Stands in for websockets.connect and records every dial as (url, subprotocols)."""

    refuse_ticketed = False   # Director predates tickets, or lacks its keys
    refuse_all = False        # nothing is admitted at all

    def __init__(self):
        self.calls = []
        self.frames = []
        self.sockets = []

    def connect(self, url, **kwargs):
        protocols = tuple(kwargs.get("subprotocols") or ())
        self.calls.append((url, protocols))
        self.sockets.append(Socket(self.frames, protocols))
        return Connection(self.sockets[-1], self)


@pytest.fixture
def dial(monkeypatch):
    dial = Dial()
    monkeypatch.setattr("websockets.connect", dial.connect)
    return dial


class Client:
    def __init__(self, http):
        self.jobs = Jobs(http)


async def dial_once(site, http, **kwargs):
    """Perform one dial at ``site`` and hang up."""
    client = Client(http)
    if site == "jobs_shell":
        await (await client.jobs.shell_connect("job-1", **kwargs)).close()
    elif site == "jobs_metrics":
        async for _ in client.jobs.metrics_stream("job-1", **kwargs):
            pass
    elif site == "jobs_lifecycle":
        async for _ in client.jobs.lifecycle_stream("job-1", **kwargs):
            pass
    elif site == "log_stream":
        async with LogStream(client, "job-1", **kwargs) as stream:
            async for _ in stream:
                pass
    else:
        await (await shell_connect(client, "job-1", **kwargs)).close()


FRAMES = {
    "jobs_shell": ["shell said hi\n"],
    "module_shell": ["shell said hi\n"],
    "jobs_metrics": ['{"event": "metrics_snapshot", "job_id": "job-1", "data": {"gpus": [], "system": {}}}'],
    "jobs_lifecycle": ['{"event": "job_lifecycle_tick", "job_id": "job-1", "state": "running"}'],
    "log_stream": ['{"event": "log", "log": "later\\n"}'],
}


def frames_for(site):
    return FRAMES.get(site, [])


# --- the public mint -----------------------------------------------------------------------

def test_jobs_ticket_posts_the_purpose_and_optional_shell():
    http = HTTP()
    ticket = Jobs(http).ticket("job-1", "shell", shell="/bin/zsh")
    assert http.calls == [("post", "/api/jobs/job-1/ticket", {"purpose": "shell", "shell": "/bin/zsh"})]
    assert ticket == JobTicket("job-1", TICKET, "2026-12-15T12:05:00+00:00", TICKETED["jobs_shell"])
    Jobs(http).ticket("job-1", "logs")
    assert http.calls[1] == ("post", "/api/jobs/job-1/ticket", {"purpose": "logs"})


@pytest.mark.parametrize("data, expected", [
    ({"job_id": "job-1", "ticket": "t"}, JobTicket("job-1", "t", None, None)),
    ({"job_id": "job-1"}, JobTicket("job-1", "", None, None)),      # no ticket: never dials by ""
    (None, JobTicket("", "", None, None)),
    ("not a mapping", JobTicket("", "", None, None)),
])
def test_job_ticket_tolerates_what_the_api_might_omit(data, expected):
    assert JobTicket.from_dict(data) == expected


def test_job_ticket_is_part_of_the_public_surface():
    assert "JobTicket" in hypercli.__all__ and hypercli.JobTicket is JobTicket


# --- every dial mints once and presents the ticket only as the subprotocol ------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("site", SITES)
async def test_each_dial_mints_one_ticket_and_presents_it_as_the_subprotocol(dial, caplog, site):
    dial.frames = frames_for(site)
    http = HTTP()
    with caplog.at_level(logging.DEBUG):
        await dial_once(site, http)
    body = {"purpose": PURPOSE[site]}
    if PURPOSE[site] == "shell":
        body["shell"] = "/bin/bash"            # the ticket names the shell the dial will run
    assert http.mints == [("post", "/api/jobs/job-1/ticket", body)]
    assert http.job_fetches == []                                   # a ticket needs no job lookup
    assert dial.calls == [(TICKETED[site], ("job-ticket", TICKET))]
    for record in caplog.records:
        assert TICKET not in record.getMessage() and "job-key-123" not in record.getMessage()


@pytest.mark.asyncio
@pytest.mark.parametrize("site", SITES)
async def test_every_redial_mints_again(dial, site):
    http = HTTP()
    for _ in range(3):
        dial.frames = frames_for(site)
        await dial_once(site, http)
    assert len(http.mints) == len(dial.calls) == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("site", ["jobs_shell", "module_shell"])
async def test_shell_tickets_carry_the_shell_and_the_dial_does_not_repeat_it(dial, site):
    asked = {}

    def answer(purpose, shell):
        asked[purpose] = shell
        return ticket_body(purpose)

    await dial_once(site, HTTP(answer), shell="/bin/zsh")
    assert asked == {"shell": "/bin/zsh"}
    assert dial.calls == [(TICKETED[site], ("job-ticket", TICKET))]


@pytest.mark.asyncio
async def test_stream_logs_mints_once_per_dial(dial):
    dial.frames = ['{"event": "log", "log": "live\\n"}']
    http = HTTP()
    lines = []
    await stream_logs(Client(http), "job-1", on_line=lines.append, poll_state_interval=0.01)
    assert len(http.mints) == 1 and http.mints[0][2] == {"purpose": "logs"}
    assert dial.calls == [(TICKETED["log_stream"], ("job-ticket", TICKET))]
    assert lines == ["earlier", "live", "earlier"]        # initial fetch, the live line, the final fetch


@pytest.mark.asyncio
@pytest.mark.parametrize("ws_url", ["https://director.example.test/orchestra/ws/logs/job-1", "", "not a url", None])
async def test_an_unusable_ws_url_still_dials_by_ticket_on_the_clients_director_base(dial, ws_url):
    http = HTTP(lambda purpose, shell: {**ticket_body(purpose), "ws_url": ws_url})
    await dial_once("log_stream", http)
    assert dial.calls == [("wss://api.hypercli.com/orchestra/ws/logs/job-1", ("job-ticket", TICKET))]
    assert http.job_fetches == []


# --- without a ticket the legacy job_key dials exactly as before ----------------------------

REFUSALS = {
    "route_missing": APIError(404, "Not Found"),
    "not_configured": APIError(503, "admission tickets not configured"),
    "no_grant": APIError(403, "Access denied"),
    "expired_login": APIError(401, "Token has expired"),
    "malformed": {},
    "blank_ticket": {**ticket_body("logs"), "ticket": ""},
}


def refusing(answer):
    def respond(purpose, shell):
        if isinstance(answer, Exception):
            raise answer
        return answer
    return respond


@pytest.mark.asyncio
@pytest.mark.parametrize("site", SITES)
@pytest.mark.parametrize("refusal", sorted(REFUSALS))
async def test_without_a_ticket_the_legacy_job_key_dials_as_before(dial, site, refusal):
    dial.frames = frames_for(site)
    http = HTTP(refusing(REFUSALS[refusal]))
    await dial_once(site, http)
    assert len(http.mints) == 1
    assert http.job_fetches == [("get", "/api/jobs/job-1", None)]
    assert dial.calls == [(LEGACY[site], ())]


@pytest.mark.asyncio
async def test_an_explicit_job_key_is_the_fallback_not_a_shortcut(dial):
    http = HTTP(refusing(REFUSALS["not_configured"]))
    await dial_once("log_stream", http, job_key="handed-over-key")
    await dial_once("module_shell", http, job_key="handed-over-key")
    assert len(http.mints) == 2 and http.job_fetches == []      # the key the caller handed over is used as is
    assert dial.calls == [("wss://api.hypercli.com/orchestra/ws/logs/handed-over-key", ()),
                          ("wss://api.hypercli.com/orchestra/ws/shell/job-1?token=handed-over-key&shell=/bin/bash", ())]


@pytest.mark.asyncio
async def test_a_job_without_a_job_key_still_streams_while_tickets_are_issued(dial):
    """Later, when job_key is no longer returned, a ticket alone is enough."""
    http = HTTP(job={name: value for name, value in JOB.items() if name != "job_key"})
    await dial_once("log_stream", http)
    assert http.mints == [("post", "/api/jobs/job-1/ticket", {"purpose": "logs"})]
    assert dial.calls == [(TICKETED["log_stream"], ("job-ticket", TICKET))]


# --- a ticketed dial refused at the handshake is retried once by job_key -------------------

PROTOCOL = ("job-ticket", TICKET)


async def stream_once(site, http, **kwargs):
    """Perform one dial at ``site`` and return what the socket delivered."""
    client = Client(http)
    got = []
    if site == "jobs_shell":
        socket = await client.jobs.shell_connect("job-1", **kwargs)
        got.append(await asyncio.wait_for(socket.recv(), 5))
        await socket.close()
    elif site == "jobs_metrics":
        async for metrics in client.jobs.metrics_stream("job-1", **kwargs):
            got.append(metrics)
    elif site == "jobs_lifecycle":
        async for event in client.jobs.lifecycle_stream("job-1", **kwargs):
            got.append(event)
    elif site == "log_stream":
        async with LogStream(client, "job-1", **kwargs) as stream:
            async for line in stream:
                got.append(line)
    else:
        session = await shell_connect(client, "job-1", on_output=got.append, **kwargs)
        for _ in range(1000):
            if got:
                break
            await asyncio.sleep(0)
        await session.close()
    return got


SOCKET_OF = {"jobs_shell": "shell", "jobs_metrics": "metrics", "jobs_lifecycle": "lifecycle",
             "log_stream": "logs", "module_shell": "shell"}
PLAIN_WS = SERVER_WS.replace("wss://", "ws://", 1)
# The client's own Director base (TLS), derived from its https API base.
CLIENT_BASE = {site: f"wss://api.hypercli.com/orchestra/ws/{SOCKET_PATH[SOCKET_OF[site]]}/job-1" for site in SITES}
CLIENT_BASE["jobs_metrics"] += "?interval=5"


def plain_ticket(purpose, shell):
    """A ticket whose ws_url is plaintext, as a proxy reporting http used to produce."""
    return {**ticket_body(purpose), "ws_url": PLAIN_WS.format(path=SOCKET_PATH[purpose])}


def admission_warnings(caplog):
    return [record.getMessage() for record in caplog.records
            if record.name == "hypercli.admission" and record.levelno >= logging.WARNING]


@pytest.mark.asyncio
@pytest.mark.parametrize("site", SITES)
async def test_a_ticketed_dial_refused_at_the_handshake_is_retried_once_by_job_key(dial, caplog, site):
    """Director may predate tickets or lack its keys: it refuses the upgrade (HTTP 403)."""
    dial.refuse_ticketed = True
    dial.frames = frames_for(site)
    http = HTTP()
    with caplog.at_level(logging.DEBUG):
        got = await stream_once(site, http)
    assert len(got) == 1                                       # the stream works, over the legacy dial
    assert len(http.mints) == 1                                # one ticket for this dial
    assert http.job_fetches == [("get", "/api/jobs/job-1", None)]   # the key was read once, for the retry
    assert dial.calls == [(TICKETED[site], PROTOCOL), (LEGACY[site], ())]
    lines = admission_warnings(caplog)
    assert len(lines) == 1 and "refused" in lines[0], lines
    assert TICKET not in lines[0] and "job-key-123" not in lines[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("site", SITES)
async def test_without_a_job_key_a_refused_ticketed_dial_surfaces_the_refusal(dial, site):
    dial.refuse_ticketed = True
    http = HTTP(job={name: value for name, value in JOB.items() if name != "job_key"})
    with pytest.raises(InvalidStatus):
        await stream_once(site, http)
    assert len(http.mints) == 1
    assert dial.calls == [(TICKETED[site], PROTOCOL)]          # nothing to retry with


@pytest.mark.asyncio
@pytest.mark.parametrize("site", SITES)
async def test_the_legacy_retry_is_never_retried_again(dial, site):
    dial.refuse_all = True
    with pytest.raises(InvalidStatus):
        await stream_once(site, HTTP())
    assert len(dial.calls) == 2                                 # ticketed, then exactly once by job_key
    assert dial.calls[1] == (LEGACY[site], ())


# --- a ticket never rides a plaintext ws:// URL ------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("site", SITES)
async def test_a_ticket_never_rides_a_plaintext_ws_url(dial, site):
    """A proxy reporting http must not put the ticket, and the I/O it admits, on plaintext."""
    insecure = HTTP(plain_ticket)
    dial.frames = frames_for(site)
    await dial_once(site, insecure)
    assert len(insecure.mints) == 1 and insecure.job_fetches == []
    assert dial.calls == [(CLIENT_BASE[site], PROTOCOL)]   # still by ticket, on the client's own TLS base


@pytest.mark.asyncio
@pytest.mark.parametrize("site", SITES)
async def test_only_a_client_configured_for_plain_http_dials_ws(dial, monkeypatch, site):
    plain = HTTP(plain_ticket)
    plain.base_url = "http://localhost:8000"
    monkeypatch.setenv("HYPER_API_BASE", "http://localhost:8000")
    dial.frames = frames_for(site)
    await dial_once(site, plain)
    assert dial.calls == [(PLAIN_WS.format(path=SOCKET_PATH[SOCKET_OF[site]]), PROTOCOL)]
