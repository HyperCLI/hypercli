import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from websockets.asyncio.server import serve

from hypercli import APIError, SessionMessage, SessionMessageEvent
from hypercli.agents import Deployments


PATH = Path(__file__).parents[2] / "rs-sdk/tests/fixtures/session-artifacts.json"
FIXTURE = json.loads(PATH.read_text(encoding="utf-8"))
WIRE = FIXTURE["revision"]
SID, AID = WIRE["sessionId"], WIRE["artifactId"]
BASE = FIXTURE["base"]
URL = f"{BASE}/sessions/{SID}/artifacts/{AID}"


@pytest.fixture
def api(monkeypatch):
    calls = []
    responses = []

    def send(self, request, **kwargs):
        assert request.headers["authorization"] == "Bearer fixture"
        calls.append(request)
        status, body = responses.pop(0)
        return httpx.Response(status, json=body, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    return Deployments(SimpleNamespace(api_key="fixture"), api_base=BASE), calls, responses


def test_history_and_observer_narrow_only_matching_publications():
    row = SessionMessage.from_dict({
        "session_id": SID, "seq": 1, "role": "assistant",
        "participant_kind": "agent", "participant_id": "publisher",
        "acp": {"type": "artifact", "revision": WIRE},
    })
    event = SessionMessageEvent("sessionMessage", SID, row)
    assert event.artifact_revision["receipt"]["optionIds"] == FIXTURE["canonical"]
    assert row.acp["revision"] == WIRE
    for interaction in FIXTURE["supported"]:
        row.acp["revision"]["artifact"]["interaction"] = interaction
        assert row.artifact_revision["artifact"]["interaction"] == interaction
    for interaction in FIXTURE["inert"]:
        row.acp["revision"]["artifact"]["interaction"] = interaction
        assert "interaction" not in row.artifact_revision["artifact"]
        assert row.artifact_revision["artifact"]["futureDisplay"] is True
    assert SessionMessageEvent("sessionMessage", "other", row).artifact_revision is None
    row.acp["revision"]["sessionId"] = "other"
    assert row.artifact_revision is None
    # A publisher's private-session refusal is never committed evidence.
    row.acp = FIXTURE["privateRefusal"]
    assert event.artifact_revision is None and event.artifact_resolution is None


@pytest.mark.parametrize("decision", ["answered", "dismissed", "expired"])
def test_resolution_attribution_in_history_and_observer(decision):
    authors = FIXTURE["attribution"]
    receipt = {"answered": WIRE["receipt"], "dismissed": FIXTURE["receipts"]["identity"],
               "expired": None}[decision]
    frame = {**FIXTURE["expired"], "decision": decision, "receipt": receipt}
    expired = decision == "expired"
    for author, valid in [(authors["human"], not expired), (authors["expiry"], expired),
                          ({"role": "assistant"}, expired),
                          *((bad, False) for bad in authors["invalid"])]:
        row = SessionMessage.from_dict({"session_id": SID, "seq": 2, "acp": frame, **author})
        event = SessionMessageEvent("sessionMessage", SID, row)
        expected = frame if valid else None
        assert row.artifact_resolution == expected, author
        assert event.artifact_resolution == expected, author
        assert row.acp == frame and row.artifact_revision is None
        if valid:
            assert SessionMessageEvent("sessionMessage", "other", row).artifact_resolution is None
            row.acp["sessionId"] = "foreign"
            assert event.artifact_resolution is None
            row.acp["sessionId"] = SID
            del row.acp["receipt"]
            assert event.artifact_resolution is None


def test_authenticated_reads_and_safe_references(api):
    client, calls, responses = api
    uri = WIRE["uri"]
    for bad in (uri.replace("example.test", "foreign.test"), uri.replace(SID, "other"),
                uri.replace("https:", "http:"), uri.replace("example", "user@example"),
                uri + "?key=x", uri + "#link", uri + "\n", uri[:-1] + "2"):
        assert client.read_artifact_reference(SID, bad) is None
    assert not calls
    responses.extend([(200, WIRE)] * 3)
    assert client.read_artifact_reference(SID, f"Published\n{uri}")["receipt"]["optionIds"] == FIXTURE["canonical"]
    assert client.get_artifact_revision(SID, AID)["artifactId"] == AID
    assert client.get_artifact_revision(SID, AID, 1)["rev"] == 1
    assert [(r.method, str(r.url)) for r in calls] == [("GET", uri), ("GET", URL), ("GET", uri)]
    for patch in ({"sessionId": "other"}, {"artifactId": "other"}, {"rev": 2}, {"uri": "other"}):
        responses.append((200, {**WIRE, **patch}))
        assert client.read_artifact_reference(SID, uri) is None
    responses.append((200, WIRE))
    with pytest.raises(ValueError):
        client.get_artifact_revision(SID, AID, 2)
    responses.append((200, {**WIRE, "rev": 2}))
    with pytest.raises(ValueError):
        client.get_artifact_revision(SID, AID)
    responses.append((404, {"detail": "Artifact not found"}))
    with pytest.raises(APIError) as error:
        client.read_artifact_reference(SID, uri)
    assert error.value.status_code == 404


@pytest.mark.parametrize("version", FIXTURE["versions"])
def test_version_read_and_observer(api, version):
    client, _, responses = api
    wire = {**WIRE, "artifact": {**WIRE["artifact"], "v": version}}
    row = SessionMessage(SID, 1, "assistant", {"type": "artifact", "revision": wire})
    responses.append((200, wire))
    if isinstance(version, bool):
        assert row.artifact_revision is None
        with pytest.raises(ValueError):
            client.get_artifact_revision(SID, AID)
        return
    read = client.get_artifact_revision(SID, AID)
    assert read["artifact"]["v"] == version
    assert read["artifact"]["futureDisplay"] and read["artifact"]["data"] == WIRE["artifact"]["data"]
    assert ("interaction" in read["artifact"]) == (version == 1)
    assert (row.artifact_revision is not None) == (version == 1)
    responses.append((200, wire))
    assert client.resolve_artifact(SID, AID, {**FIXTURE["requests"][0], "v": 1.0}) == wire


def test_resolution_error_does_not_disclose_echoed_answer(api):
    client, calls, responses = api
    marker = "answer-marker-29e7b6"
    responses.append((422, {"detail": [{"loc": ["body", "text"], "input": marker}]}))
    with pytest.raises(APIError) as caught:
        client.resolve_artifact(SID, AID, {**FIXTURE["requests"][2], "text": marker})
    error = caught.value
    assert json.loads(calls[0].content)["text"] == marker
    assert error.status_code == 422 and error.detail
    assert marker not in str(error) + repr(error) + repr(vars(error)) + repr(error.args)
    assert error.response_text is None and error.__context__ is None and error.__cause__ is None


def test_only_well_formed_committed_outcomes_are_narrowed():
    cases = FIXTURE["receipts"]
    for valid, rows in [(True, cases["good"]), (False, cases["bad"]), (False, [
        ("answered", {"text": "🦀" * 241}), ("dismissed", {"requestId": "a" * 129}),
    ])]:
        for decision, patch in rows:
            receipt = None if patch is None else {**cases["identity"], **patch}
            frame = {**FIXTURE["expired"], "decision": decision, "receipt": receipt}
            author = FIXTURE["attribution"]["expiry" if decision == "expired" else "human"]
            row = SessionMessage.from_dict({"session_id": SID, "seq": 2, "acp": frame, **author})
            assert (row.artifact_resolution is not None) == valid, frame
            assert row.acp == frame


def test_exact_resolution_body_and_unmodified_evidence(api):
    client, calls, responses = api
    for invalid in [*FIXTURE["invalid"], {"intent": "answer", "text": "a" * 241},
                    {"intent": "dismiss", "v": True},
                    {"intent": "answer", "text": "\ud800"}, {"intent": "dismiss", "rev": True},
                    {"intent": "dismiss", "requestId": "a" * 129}]:
        with pytest.raises(ValueError):
            client.resolve_artifact(SID, AID, {"v": 1, "rev": 1, "requestId": "bad", **invalid})
    assert not calls
    for body in [*FIXTURE["requests"], FIXTURE["requests"][0]]:
        responses.append((200, WIRE))
        request = dict(body)
        if "text" in request:
            request["text"] = "\ufeff " + request["text"] + "\n"
        assert client.resolve_artifact(SID, AID, request) == WIRE
        assert calls[-1].method == "POST"
        assert str(calls[-1].url) == URL + "/resolutions"
        assert json.loads(calls[-1].content) == body
    assert calls[0].content == calls[-1].content
    responses.append((200, {**WIRE, "artifactId": "foreign"}))
    with pytest.raises(ValueError):
        client.resolve_artifact(SID, AID, FIXTURE["requests"][0])
    for status in FIXTURE["refusals"].values():
        responses.append((status, {"detail": "refused"}))
        with pytest.raises(APIError) as error:
            client.resolve_artifact(SID, AID, FIXTURE["requests"][0])
        assert error.value.status_code == status


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [False, True])
async def test_proxy_notices_are_separate_from_native_frames(enabled):
    queue = asyncio.Queue(maxsize=1)
    updates, queries = [], []

    async def peer(socket):
        queries.append(parse_qs(urlsplit(socket.request.path).query))
        request = json.loads(await socket.recv())
        assert request["method"] == "initialize"
        for frame in ({"type": "artifactPublished", "sessionId": 2}, FIXTURE["notice"],
                      {"type": "artifactPublished", "sessionId": "overflow"}):
            await socket.send(json.dumps(frame))
        await socket.send(json.dumps({"jsonrpc": "2.0", "id": request["id"],
                                      "result": {"protocolVersion": 1, "agentCapabilities": {}}}))
        await socket.wait_closed()

    async with serve(peer, "127.0.0.1", 0) as server:
        ws = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/ws"
        api = Deployments(SimpleNamespace(api_key="fixture"), api_base=BASE, agents_ws_url=ws)
        async with await api.acp_connect("agent", artifact_notices=queue if enabled else None,
                                         on_update=updates.append):
            assert queries == [{"agent_id": ["agent"], **({"artifact_notices": ["1"]} if enabled else {})}]
            if enabled:
                assert queue.get_nowait() == SID
            assert queue.empty() and not updates
