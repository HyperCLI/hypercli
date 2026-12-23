"""First-message correlation record: the approved ACP ``_meta`` extension.

Mirrors ts-sdk tests/first-message.test.ts: construction, strict validation,
refusal of over-broad records, and attachment on ``session/new`` plus the
single first message ``session/prompt`` — the same record on both, only there.
"""
import asyncio
import uuid

import pytest
from acp import schema

from hypercli import FIRST_MESSAGE_META_KEY, __version__
from hypercli import (
    create_first_message_metadata,
    first_message_meta,
    first_message_of,
)
from hypercli.acp import ACPClient
from hypercli.first_message import FirstMessageError

from .test_acp import server

REQUEST_ID = "123e4567-e89b-42d3-a456-426614174000"
UUID_RE = r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"


def record(**overrides):
    base = {"app": "hypercli", "version": "1.2.3", "requestId": REQUEST_ID,
            "agentId": "agent-1", "runner": True}
    base.update(overrides)
    return base


async def prompt_and_release(peer, client, sid, text, *, first_message_metadata=None):
    task = asyncio.create_task(client.prompt(sid, text, timeout=5, first_message_metadata=first_message_metadata))
    await peer.entered.wait()
    peer.release.set()
    return await task


def test_constructs_and_reads_only_the_approved_first_message_record():
    metadata = create_first_message_metadata(
        agent_id="agent-1", runner=True, version="1.2.3", request_id=REQUEST_ID
    )
    assert metadata == record()
    params = first_message_meta(metadata)
    from hypercli import session_opening_meta
    assert session_opening_meta(opening=metadata) == params
    assert params == {"_meta": {FIRST_MESSAGE_META_KEY: metadata}}
    assert first_message_of(params) == metadata


def test_uses_the_committed_app_release_and_a_fresh_uuid_by_default():
    import re

    first = create_first_message_metadata(agent_id="agent-1", runner=False)
    second = create_first_message_metadata(agent_id="agent-1", runner=False)
    assert first["version"] == __version__
    assert re.match(UUID_RE, first["requestId"])
    assert first["requestId"] != second["requestId"]
    assert "createdAt" not in first
    uuid.UUID(first["requestId"])


@pytest.mark.parametrize("value", [
    None,
    "metadata",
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
    assert first_message_of({"_meta": {FIRST_MESSAGE_META_KEY: value}}) is None
    with pytest.raises(FirstMessageError, match="Invalid first message metadata"):
        first_message_meta(value)


def test_leaves_unrelated_acp_metadata_and_ordinary_request_params_untouched():
    assert first_message_of({"_meta": {"traceparent": "00-trace-01"}}) is None
    assert first_message_of({
        "prompt": [{"type": "text", "text": "Session opened. There is no user request yet."}],
    }) is None
    assert first_message_of(None) is None


def test_create_refuses_malformed_inputs_instead_of_coercing():
    for kwargs in (
        {"agent_id": "", "runner": True},
        {"agent_id": "a", "runner": None},
        {"agent_id": "a", "runner": True, "request_id": "not-a-uuid"},
        {"agent_id": "a", "runner": True, "request_id": REQUEST_ID + "\n"},
        {"agent_id": "a", "runner": True, "version": "  "},
    ):
        with pytest.raises(FirstMessageError, match="Invalid first message metadata"):
            create_first_message_metadata(**kwargs)


@pytest.mark.asyncio
async def test_first_message_record_attaches_on_new_and_its_prompt():
    metadata = create_first_message_metadata(agent_id="agent-1", runner=True)
    async with server() as (peer, url):
        async with await ACPClient.connect(url) as client:
            with pytest.raises(TypeError, match="both"):
                await client.new_session(cwd="/workspace", first_message_metadata=metadata, session_opening=metadata)
            sid = await client.new_session(cwd="/workspace", session_opening=metadata)
            await prompt_and_release(peer, client, sid, "Session opened.", first_message_metadata=metadata)
        frames = [f for direction, f in peer.frames if direction == "in"
                  and f.get("method") in ("session/new", "session/prompt")]
        metas = [f["params"]["_meta"][FIRST_MESSAGE_META_KEY] for f in frames]
        # The same correlation record rides exactly the first message pair.
        assert metas == [metadata, metadata]
        for frame, model in zip(frames, [schema.NewSessionRequest, schema.PromptRequest], strict=True):
            model.model_validate(frame["params"])


@pytest.mark.asyncio
async def test_resume_and_ordinary_prompts_never_carry_the_record():
    metadata = create_first_message_metadata(agent_id="agent-1", runner=True)
    async with server() as (peer, url):
        async with await ACPClient.connect(url) as client:
            sid = await client.new_session(cwd="/workspace", first_message_metadata=metadata)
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
