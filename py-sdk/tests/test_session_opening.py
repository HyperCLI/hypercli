"""Session-opening correlation record: the sole approved ACP ``_meta`` extension.

Mirrors ts-sdk tests/session-opening.test.ts: construction, strict validation,
refusal of over-broad records, and attachment on ``session/new`` plus the
single opening ``session/prompt`` — the same record on both, only there.
"""
import asyncio
import uuid

import pytest
from acp import schema

from hypercli import SESSION_OPENING_META_KEY, __version__
from hypercli import (
    create_session_opening_metadata,
    session_opening_meta,
    session_opening_of,
)
from hypercli.acp import ACPClient
from hypercli.session_opening import SessionOpeningError

from .test_acp import server

REQUEST_ID = "123e4567-e89b-42d3-a456-426614174000"
UUID_RE = r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"


def record(**overrides):
    base = {"app": "hypercli", "version": "1.2.3", "requestId": REQUEST_ID,
            "agentId": "agent-1", "runner": True}
    base.update(overrides)
    return base


async def prompt_and_release(peer, client, sid, text, *, session_opening=None):
    task = asyncio.create_task(client.prompt(sid, text, timeout=5, session_opening=session_opening))
    await peer.entered.wait()
    peer.release.set()
    return await task


def test_constructs_and_reads_only_the_approved_session_opening_record():
    opening = create_session_opening_metadata(
        agent_id="agent-1", runner=True, version="1.2.3", request_id=REQUEST_ID
    )
    assert opening == record()
    params = session_opening_meta(opening)
    assert params == {"_meta": {SESSION_OPENING_META_KEY: opening}}
    assert session_opening_of(params) == opening


def test_uses_the_committed_app_release_and_a_fresh_uuid_by_default():
    import re

    first = create_session_opening_metadata(agent_id="agent-1", runner=False)
    second = create_session_opening_metadata(agent_id="agent-1", runner=False)
    assert first["version"] == __version__
    assert re.match(UUID_RE, first["requestId"])
    assert first["requestId"] != second["requestId"]
    assert "createdAt" not in first
    uuid.UUID(first["requestId"])


@pytest.mark.parametrize("value", [
    None,
    "opening",
    [],
    record(app="other"),
    record(version=""),
    record(requestId="not-a-uuid"),
    record(requestId=REQUEST_ID + "\n"),
    record(agentId=""),
    record(runner="yes"),
    record(runner=1),
    record(prompt="hidden instruction"),
    record(extraField=True),
])
def test_does_not_recognize_malformed_or_over_broad_metadata(value):
    assert session_opening_of({"_meta": {SESSION_OPENING_META_KEY: value}}) is None
    with pytest.raises(SessionOpeningError, match="Invalid session opening metadata"):
        session_opening_meta(value)


def test_leaves_unrelated_acp_metadata_and_ordinary_request_params_untouched():
    assert session_opening_of({"_meta": {"traceparent": "00-trace-01"}}) is None
    assert session_opening_of({
        "prompt": [{"type": "text", "text": "Session opened. There is no user request yet."}],
    }) is None
    assert session_opening_of(None) is None


def test_create_refuses_malformed_inputs_instead_of_coercing():
    for kwargs in (
        {"agent_id": "", "runner": True},
        {"agent_id": "a", "runner": None},
        {"agent_id": "a", "runner": True, "request_id": "not-a-uuid"},
        {"agent_id": "a", "runner": True, "request_id": REQUEST_ID + "\n"},
        {"agent_id": "a", "runner": True, "version": "  "},
    ):
        with pytest.raises(SessionOpeningError, match="Invalid session opening metadata"):
            create_session_opening_metadata(**kwargs)


@pytest.mark.asyncio
async def test_session_opening_record_attaches_on_new_and_the_opening_prompt():
    opening = create_session_opening_metadata(agent_id="agent-1", runner=True)
    async with server() as (peer, url):
        async with await ACPClient.connect(url) as client:
            sid = await client.new_session(cwd="/workspace", session_opening=opening)
            await prompt_and_release(peer, client, sid, "Session opened.", session_opening=opening)
        frames = [f for direction, f in peer.frames if direction == "in"
                  and f.get("method") in ("session/new", "session/prompt")]
        metas = [f["params"]["_meta"][SESSION_OPENING_META_KEY] for f in frames]
        # The same correlation record rides exactly the opening pair.
        assert metas == [opening, opening]
        for frame, model in zip(frames, [schema.NewSessionRequest, schema.PromptRequest], strict=True):
            model.model_validate(frame["params"])


@pytest.mark.asyncio
async def test_resume_and_ordinary_prompts_never_carry_the_record():
    opening = create_session_opening_metadata(agent_id="agent-1", runner=True)
    async with server() as (peer, url):
        async with await ACPClient.connect(url) as client:
            sid = await client.new_session(cwd="/workspace", session_opening=opening)
            # The stored setup stays clean: resumes never repeat the record.
            await client.resume_session(sid, cwd="/workspace")
            await client.resume_session(sid, cwd="/workspace")
        frames = [f for direction, f in peer.frames if direction == "in"
                  and f.get("method") in ("session/new", "session/resume")]
        for frame in frames:
            schema.ResumeSessionRequest.model_validate(frame["params"]) \
                if frame["method"] == "session/resume" else schema.NewSessionRequest.model_validate(frame["params"])
            if frame["method"] == "session/resume":
                assert "_meta" not in frame["params"]


@pytest.mark.asyncio
async def test_plain_new_and_prompt_stay_vanilla_without_the_record():
    async with server() as (peer, url):
        async with await ACPClient.connect(url) as client:
            sid = await client.new_session(cwd="/workspace")
            await prompt_and_release(peer, client, sid, "plain")
        frames = [f for direction, f in peer.frames if direction == "in"
                  and f.get("method") in ("session/new", "session/prompt")]
        assert all("_meta" not in f["params"] for f in frames)
