"""Room model helpers: managed-lane composition over the existing primitives.

Rooms accept ``session/resume`` and ``session/set_config_option`` on the
managed ``/ws/acp`` lane; their turns stay on the roomTurn path (backend
d027afeeb refuses prompt/close/cancel for room children with -32602). These
tests mock the wire and pin the composition: the Room command that
resolves the bound leg, the lane's initialize/resume/set frames addressed
by the child's platform session id, the full catalog the setters return —
and that wire refusals surface honestly instead of a synthesized success.
"""
import json
from contextlib import asynccontextmanager

import httpx
import pytest
from acp import schema
from acp.agent import AgentSideConnection
from acp.exceptions import RequestError
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from hypercli import HyperCLI
from hypercli.acp import ACPRequestError, ACPUnavailableError
from hypercli.agents import Deployments

pytestmark = pytest.mark.asyncio

CHILD = "6a1f4a4e-1b2c-4d3e-9f0a-5c6d7e8f9a0b"
PARENT_ROOM = "2f5d8a10-97c3-4a1e-8b4d-9a2f6c0e7d31"
AGENT_A = "3f6c9a20-1b4d-4e5f-8a7c-2d0e9f1b3a45"
AGENT_B = "8d1f2b34-56a7-48b9-9c01-d23e4f5a6b7c"
OWNER_ID = "81c2f4e6-7a8b-49c0-b1d2-3e4f5a6b7c8d"
# The turn operations a room child must never see on the managed lane.
ROOM_REFUSED_METHODS = {"session/prompt", "session/close", "session/cancel"}


def model_option(current="old-model"):
    return {"type": "select", "id": "model", "name": "Model", "category": "model",
            "currentValue": current,
            "options": [{"value": "old-model", "name": "Old"},
                        {"value": "new-model", "name": "New"}]}


def thought_option(current="medium"):
    return {"type": "select", "id": "thought_level", "name": "Thought", "category": "thought_level",
            "currentValue": current, "options": [{"value": "medium", "name": "Medium"}]}


def bound_leg(agent_id, native="claude-9f2e"):
    return {"agent_id": agent_id, "name": f"Agent {agent_id[:4]}", "internal_session_id": native}


class RoomPeer:
    """Agent side of the managed lane for one room child."""

    def __init__(self, catalog=None, reject_resume=None, reject_set=None):
        self.catalog = catalog if catalog is not None else [model_option(), thought_option()]
        self.reject_resume = reject_resume
        self.reject_set = reject_set
        self.frames, self.paths = [], []
        self.socket = None
        self.connected = None

    async def initialize(self, **kwargs):
        return schema.InitializeResponse.model_validate({"protocolVersion": 1,
            "agentInfo": {"name": "fixture", "version": "1"},
            "agentCapabilities": {"sessionCapabilities": {"resume": {}}}})

    async def list_sessions(self, **kwargs):
        return schema.ListSessionsResponse.model_validate(
            {"sessions": [{"sessionId": CHILD, "cwd": "/catalog/work"}]})

    async def resume_session(self, session_id, cwd, **kwargs):
        assert session_id == CHILD, "the lane addresses the room child by its platform session id"
        if self.reject_resume is not None:
            raise RequestError(-32602, self.reject_resume)
        return schema.ResumeSessionResponse(config_options=[
            schema.SessionConfigOptionSelect.model_validate(entry) for entry in self.catalog])

    async def set_config_option(self, config_id, session_id, value, **kwargs):
        assert session_id == CHILD and config_id == "model"
        if self.reject_set is not None:
            raise RequestError(-32602, self.reject_set)
        return schema.SetSessionConfigOptionResponse(config_options=[
            schema.SessionConfigOptionSelect.model_validate(entry)
            for entry in [model_option(current=value), thought_option()]])


class Transport:
    def __init__(self, socket, peer):
        self.socket, self.peer = socket, peer

    async def send(self, message):
        self.peer.frames.append(("out", message))
        await self.socket.send(json.dumps(message))

    async def receive(self):
        try:
            message = json.loads(await self.socket.recv())
        except ConnectionClosed:
            return None
        self.peer.frames.append(("in", message))
        return message

    async def close(self):
        await self.socket.close()


@asynccontextmanager
async def lane(peer):
    def factory(connection):
        peer.connected = connection
        return peer

    async def handler(socket):
        peer.socket = socket
        peer.paths.append(socket.request.path)
        connection = AgentSideConnection(factory, Transport(socket, peer),
                                         listening=False, use_unstable_protocol=True)
        try:
            await connection.listen()
        finally:
            await connection.close()

    async with serve(handler, "127.0.0.1", 0) as listener:
        yield f"ws://127.0.0.1:{listener.sockets[0].getsockname()[1]}/ws/acp"


def room_view_row(agents):
    return {
        "id": CHILD, "room_id": PARENT_ROOM, "session_id": CHILD, "kind": "room",
        "title": "Build triage", "purpose": "", "style": "", "rules": [],
        "owner_id": OWNER_ID, "agents": agents,
        "users": [{"user_id": OWNER_ID, "name": "Owner", "role": "owner"}],
        "token_limit": None, "agent_turn_limit": 25,
        "configured_agent_turn_limit": None, "configured_token_limit": None,
        "status": "live", "setup_revision": 1,
        "created_at": "2026-12-01T10:00:00Z", "updated_at": "2026-12-01T10:00:00Z",
    }


def session_detail_row(native_config, agent_id=AGENT_A):
    return {"id": CHILD, "participants": [
        {"kind": "user", "participant_id": OWNER_ID, "internal_session_id": None,
         "cursor_pos": 0, "native_config": None},
        {"kind": "agent", "participant_id": agent_id, "internal_session_id": "claude-9f2e",
         "cursor_pos": 0, "native_config": native_config},
    ]}


def rest(monkeypatch, *, room_agents, setup="keep", detail=None):
    """Route the Room commands and retained setup read.

    ``setup="keep"`` answers the retained-setup read with a stored setup;
    ``setup=None`` answers with no retained setup.
    """
    requests = []
    if detail is not None:
        detail = dict(detail, created_at="2026-12-01T10:00:00Z", updated_at="2026-12-01T10:00:00Z",
                      private=False, meta={}, summary_text=None, head_seq=0, message_count=0, receipts=[])
    if setup == "keep":
        setup = {"cwd": "/work", "mcpServers": []}

    def command(self, op, **fields):
        assert fields == {"sessionId": CHILD}
        requests.append((op, CHILD))
        return {"getRoomSession": room_view_row(room_agents), "getSession": detail}[op]

    monkeypatch.setattr("hypercli.room_commands.RoomCommands.call", command)

    def send(self, request, **kwargs):
        requests.append(request)
        if request.method == "GET" and request.url.path == f"/agents/sessions/{CHILD}/setup":
            agent_id = dict(request.url.params)["agent_id"]
            return httpx.Response(200, json={"session_id": CHILD, "agent_id": agent_id,
                                            "setup": setup}, request=request)
        return httpx.Response(404, json={"detail": f"unrouted {request.method} {request.url.path}"},
                             request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    return requests


def make_api():
    return HyperCLI(api_key="caller-key", api_url="https://example.com").deployments


def sent(peer):
    return [frame for direction, frame in peer.frames if direction == "in"]


def routes(requests):
    return [request if isinstance(request, tuple) else (request.method, request.url.path) for request in requests]


async def test_resume_room_session_composes_room_read_lane_and_retained_setup(monkeypatch):
    peer = RoomPeer()
    requests = rest(monkeypatch, room_agents=[bound_leg(AGENT_A)])
    api = make_api()
    async with lane(peer) as url:
        monkeypatch.setattr(Deployments, "acp_ws_url", property(lambda self: url))
        result = await api.resume_room_session(CHILD)
    frames = sent(peer)
    assert [frame["method"] for frame in frames] == ["initialize", "session/resume"]
    assert frames[-1]["params"] == {"sessionId": CHILD, "cwd": "/work", "mcpServers": []}
    assert f"agent_id={AGENT_A}" in peer.paths[0]
    # The composition reads the room view to resolve the bound leg, then the
    # retained setup to resume with the stored cwd.
    assert ("getRoomSession", CHILD) in routes(requests)
    assert ("GET", f"/agents/sessions/{CHILD}/setup") in routes(requests)
    entry = next(option for option in result["configOptions"] if option.get("category") == "model")
    assert entry["id"] == "model" and entry["currentValue"] == "old-model"
    assert not any(frame["method"] in ROOM_REFUSED_METHODS for frame in frames)


async def test_resume_room_session_falls_back_to_the_catalog_cwd(monkeypatch):
    peer = RoomPeer()
    rest(monkeypatch, room_agents=[bound_leg(AGENT_A)], setup=None)
    api = make_api()
    async with lane(peer) as url:
        monkeypatch.setattr(Deployments, "acp_ws_url", property(lambda self: url))
        await api.resume_room_session(CHILD)
    frames = sent(peer)
    # A room child without a retained setup keeps the existing primitive's
    # cwd resolution: the native session catalog answers instead.
    assert [frame["method"] for frame in frames] == ["initialize", "session/list", "session/resume"]
    assert frames[-1]["params"] == {"sessionId": CHILD, "cwd": "/catalog/work", "mcpServers": []}


async def test_a_multi_agent_child_names_its_leg(monkeypatch):
    peer = RoomPeer()
    requests = rest(monkeypatch, room_agents=[bound_leg(AGENT_A), bound_leg(AGENT_B)])
    api = make_api()
    async with lane(peer) as url:
        monkeypatch.setattr(Deployments, "acp_ws_url", property(lambda self: url))
        with pytest.raises(ValueError, match="agent legs"):
            await api.resume_room_session(CHILD)
        with pytest.raises(ValueError, match="not a bound leg"):
            await api.resume_room_session(CHILD, agent_id="0f6b4a72-1234-4c5d-9e0f-1a2b3c4d5e6f")
        assert peer.paths == [], "a refused resolution must not dial the lane"
        await api.resume_room_session(CHILD, agent_id=AGENT_B)
    assert f"agent_id={AGENT_B}" in peer.paths[0]
    setup_reads = [request for request in requests
                   if isinstance(request, httpx.Request) and request.url.path == f"/agents/sessions/{CHILD}/setup"]
    assert dict(setup_reads[-1].url.params)["agent_id"] == AGENT_B
    assert [frame["method"] for frame in sent(peer)] == ["initialize", "session/resume"]


async def test_a_child_without_bound_legs_refuses_honestly(monkeypatch):
    rest(monkeypatch, room_agents=[])
    with pytest.raises(ValueError, match="no bound agent legs"):
        await make_api().resume_room_session(CHILD)


async def test_resume_room_session_propagates_the_native_refusal(monkeypatch):
    peer = RoomPeer(reject_resume="Unknown session for this agent")
    rest(monkeypatch, room_agents=[bound_leg(AGENT_A)])
    api = make_api()
    async with lane(peer) as url:
        monkeypatch.setattr(Deployments, "acp_ws_url", property(lambda self: url))
        with pytest.raises(ACPRequestError) as caught:
            await api.resume_room_session(CHILD)
    assert caught.value.code == -32602
    assert "Unknown session for this agent" in caught.value.rpc_message
    assert [frame["method"] for frame in sent(peer)] == ["initialize", "session/resume"]


async def test_set_room_model_resumes_then_sets_and_returns_the_full_catalog(monkeypatch):
    peer = RoomPeer()
    rest(monkeypatch, room_agents=[bound_leg(AGENT_A)])
    api = make_api()
    async with lane(peer) as url:
        monkeypatch.setattr(Deployments, "acp_ws_url", property(lambda self: url))
        catalog = await api.set_room_model(CHILD, "new-model")
    frames = sent(peer)
    # The lane requires an attached session: resume hydrates the catalog, the
    # model option's advertised id is the configId, and the return is the
    # native response's full catalog — not just the model slice.
    assert [frame["method"] for frame in frames] == [
        "initialize", "session/resume", "session/set_config_option"]
    assert frames[-1]["params"] == {"sessionId": CHILD, "configId": "model", "value": "new-model"}
    assert [option["id"] for option in catalog] == ["model", "thought_level"]
    entry = next(option for option in catalog if option.get("category") == "model")
    assert entry["currentValue"] == "new-model"
    assert not any(frame["method"] in ROOM_REFUSED_METHODS for frame in frames)


async def test_set_room_model_refuses_without_a_model_option(monkeypatch):
    peer = RoomPeer(catalog=[thought_option()])
    rest(monkeypatch, room_agents=[bound_leg(AGENT_A)])
    api = make_api()
    async with lane(peer) as url:
        monkeypatch.setattr(Deployments, "acp_ws_url", property(lambda self: url))
        with pytest.raises(ACPUnavailableError, match="no model option"):
            await api.set_room_model(CHILD, "new-model")
    assert [frame["method"] for frame in sent(peer)] == ["initialize", "session/resume"]


async def test_set_room_model_propagates_the_wire_refusal_without_fallback(monkeypatch):
    peer = RoomPeer(reject_set="Invalid params: unknown model")
    rest(monkeypatch, room_agents=[bound_leg(AGENT_A)])
    api = make_api()
    async with lane(peer) as url:
        monkeypatch.setattr(Deployments, "acp_ws_url", property(lambda self: url))
        with pytest.raises(ACPRequestError) as caught:
            await api.set_room_model(CHILD, "new-model")
    assert caught.value.code == -32602
    assert caught.value.method == "session/set_config_option"
    assert "unknown model" in caught.value.rpc_message
    # An honest refusal: no synthetic catalog, and no retreat to the turn
    # operations the backend refuses for a room child.
    frames = sent(peer)
    assert [frame["method"] for frame in frames] == [
        "initialize", "session/resume", "session/set_config_option"]
    assert not any(frame["method"] in ROOM_REFUSED_METHODS for frame in frames)


@pytest.mark.parametrize("native_config, expected", [
    ({"configOptions": [model_option(current="gpt-5")], "modes": None}, "gpt-5"),
    # The backend's retained observation: a schema-shaped entry persisted
    # verbatim (id/category/currentValue — see the backend's
    # session_native_config.merge_native_config); the advertised option
    # list is not required for the confirmed read.
    ({"configOptions": [{"id": "model", "category": "model",
                         "currentValue": "fixture-model"}]}, "fixture-model"),
    ({"configOptions": [thought_option()]}, None),
    ({"configOptions": []}, None),
    ({"modes": {"currentModeId": "ask"}}, None),
    (None, None),
])
async def test_get_room_model_reads_native_config_from_the_session_detail(
        monkeypatch, native_config, expected):
    requests = rest(monkeypatch, room_agents=[bound_leg(AGENT_A)],
                    detail=session_detail_row(native_config))
    assert await make_api().get_room_model(CHILD) == expected
    # The same leg resolution as the lane: the room read picks the leg, the
    # session detail carries its native-confirmed catalog.
    assert routes(requests) == [("getRoomSession", CHILD), ("getSession", CHILD)]


@pytest.mark.parametrize("native_config", [
    "broken-envelope",
    ["not", "a", "mapping"],
    {"configOptions": "nope"},
    {"configOptions": None, "modes": "nope"},
    {"modes": ["nope"]},
])
async def test_get_room_model_fails_loudly_on_a_malformed_native_config(
        monkeypatch, native_config):
    # A malformed envelope is a platform contract change: it must never
    # masquerade as "no native confirmation" (mirrors ts's TypeError at
    # sessions.ts nativeConfigFromWire).
    rest(monkeypatch, room_agents=[bound_leg(AGENT_A)],
         detail=session_detail_row(native_config))
    with pytest.raises(TypeError, match="Invalid native session config"):
        await make_api().get_room_model(CHILD)


async def test_get_room_model_reads_the_named_leg_of_a_multi_agent_child(monkeypatch):
    detail = {"id": CHILD, "participants": [
        {"kind": "agent", "participant_id": AGENT_A, "internal_session_id": "leg-a",
         "cursor_pos": 0,
         "native_config": {"configOptions": [model_option(current="leg-a-model")]}},
        {"kind": "agent", "participant_id": AGENT_B, "internal_session_id": "leg-b",
         "cursor_pos": 0,
         "native_config": {"configOptions": [model_option(current="leg-b-model")]}},
    ]}
    rest(monkeypatch, room_agents=[bound_leg(AGENT_A), bound_leg(AGENT_B)], detail=detail)
    with pytest.raises(ValueError, match="agent legs"):
        await make_api().get_room_model(CHILD)
    assert await make_api().get_room_model(CHILD, agent_id=AGENT_B) == "leg-b-model"


async def test_get_room_model_uses_no_native_lane(monkeypatch):
    rest(monkeypatch, room_agents=[bound_leg(AGENT_A)],
         detail=session_detail_row({"configOptions": [model_option(current="gpt-5")]}))
    # No lane is dialed for the native-confirmed read; a stray connection
    # attempt would fail loudly against the unpatched production ws URL.
    assert await make_api().get_room_model(CHILD) == "gpt-5"
