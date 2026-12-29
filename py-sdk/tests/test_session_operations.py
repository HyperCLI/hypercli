import json
from pathlib import Path

import httpx
import pytest

from hypercli import APIError, HyperCLI

F = json.loads((Path(__file__).parents[2] / "rs-sdk/tests/fixtures/session-operations.json").read_text())
S, A, R = F["session"], F["agent"], F["room"]


@pytest.fixture
def api(monkeypatch):
    client = HyperCLI(api_key="fixture", api_url="https://gateway.invalid").deployments
    replies, calls = [], []

    def send(self, request, **kwargs):
        assert not self.follow_redirects
        assert request.headers["authorization"] == "Bearer fixture"
        assert request.content == b""
        calls.append((request.method, str(request.url)))
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(httpx.Client, "send", send)

    def command(op, **ids):
        calls.append((op, ids))
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        if reply.status_code != 200:
            raise APIError(reply.status_code, reply.json()["detail"])
        return reply.json()

    monkeypatch.setattr(client._room_commands, "call", command)
    return client, replies, calls


def test_contract(api):
    client, replies, calls = api

    def check(method, path, result, run):
        replies.append(httpx.Response(200, json=result) if result is not None else httpx.Response(202))
        assert run() == result
        assert calls == [(method, path if isinstance(path, dict) else "https://gateway.invalid/agents" + path)]
        calls.clear()

    check("POST", f"/sessions/{S}/messages/7/resubmit?agent_id={A}", F["queued"],
          lambda: client.resubmit_session_message(S, 7, agent_id=A))
    check("POST", f"/sessions/{S}/messages/7/resubmit", dict(F["queued"], message_id="m"),
          lambda: client.resubmit_session_message(S, 7))
    check("POST", f"/sessions/{S}/import", None, lambda: client.request_session_import(S))
    for events in [[], F["events"]]:
        check("getRoomEvents", {"sessionId": S}, events, lambda: client.get_room_events(S))
    for caps in F["capabilities"]:
        check("GET", f"/sessions/{S}/capabilities?agent_id={A}", caps,
              lambda: client.get_session_prompt_capabilities(S, A))
    check("deleteRoom", {"roomId": R}, F["deleted"], lambda: client.delete_room(R))
    for receipt in F["sessionDeleted"]:
        if receipt["room_id"]:
            check("deleteSession", {"sessionId": S}, receipt, lambda: client.delete_room_session(S))
        check("DELETE", f"/sessions/{S}", receipt, lambda: client.delete_session(S))
        for patch in (dict(id=R), dict(room_id=S), dict(status="live"), dict(extra=1)):
            replies.append(httpx.Response(200, json={**receipt, **patch}))
            with pytest.raises(ValueError):
                client.delete_session(S)
        calls.clear()


@pytest.mark.parametrize("deleted_at", [
    *F["invalidDeletedAt"],
    "2026-12-01T24:00:00.123456Z",
    "2026-12-01T24:00:00+05:45",
])
def test_invalid_deletion_timestamp(api, deleted_at):
    client, replies, calls = api
    replies.append(httpx.Response(200, json={**F["sessionDeleted"][0], "deleted_at": deleted_at}))
    with pytest.raises(ValueError):
        client.delete_session(S)
    assert len(calls) == 1


def test_errors_and_single_transmission(api):
    client, replies, calls = api
    for run in (lambda: client.request_session_import(S), lambda: client.resubmit_session_message(S, 7),
                lambda: client.delete_room(R)):
        for status in [*F["errors"], 307, 308, 421]:
            replies.append(httpx.Response(status, json={"detail": F["detail"]}, headers={"Location": "/other"}))
            with pytest.raises(APIError) as error:
                run()
            assert error.value.status_code == status and error.value.detail == F["detail"]
            assert len(calls) == 1
            calls.clear()
        replies.append(httpx.ReadTimeout("lost receipt"))
        with pytest.raises(httpx.ReadTimeout):
            run()
        assert len(calls) == 1
        calls.clear()


def test_invalid_success(api):
    client, replies, _ = api
    for status, body in F["invalidImport"]:
        replies.append(httpx.Response(status, content=body))
        with pytest.raises(ValueError):
            client.request_session_import(S)
    for payload, run in [
        (dict(F["queued"], seq=8), lambda: client.resubmit_session_message(S, 7)),
        (dict(F["queued"], state="accepted"), lambda: client.resubmit_session_message(S, 7)),
        (dict(F["capabilities"][0], agent_id=R), lambda: client.get_session_prompt_capabilities(S, A)),
        ([dict(F["events"][0], seq=False)], lambda: client.get_room_events(S)),
        (dict(F["deleted"], id=S), lambda: client.delete_room(R)),
        (dict(F["deleted"], status="live"), lambda: client.delete_room(R)),
    ]:
        replies.append(httpx.Response(200, json=payload))
        with pytest.raises(ValueError):
            run()


def test_object_records_and_literal_discriminators(api):
    client, replies, _ = api
    for group, run in [
        ("invalidResubmit", lambda: client.resubmit_session_message(S, 7)),
        ("invalidCapabilities", lambda: client.get_session_prompt_capabilities(S, A)),
        ("invalidEvents", lambda: client.get_room_events(S)),
    ]:
        for body in F[group]:
            replies.append(httpx.Response(200, json=body))
            with pytest.raises(ValueError):
                run()


def test_resubmit_only_sends_positive_safe_sequences(api):
    client, replies, calls = api
    for seq in F["invalidSeq"]:
        with pytest.raises(ValueError):
            client.resubmit_session_message(S, seq)
    assert calls == []
    seq = F["maxSeq"]
    receipt = dict(F["queued"], seq=seq)
    replies.append(httpx.Response(200, json=receipt))
    assert client.resubmit_session_message(S, seq) == receipt
    assert calls == [("POST", f"https://gateway.invalid/agents/sessions/{S}/messages/{seq}/resubmit")]
