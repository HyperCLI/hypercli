import asyncio
import json
from urllib.parse import parse_qs, urlsplit

import pytest
import websockets

from types import SimpleNamespace
from pathlib import Path

from hypercli import TalkControlPosition, TalkEvent

from hypercli.voice import VoiceAPI
from hypercli.sessions import SessionMessage
from hypercli.voice_stream import VoiceStreamError
from hypercli.voice_transcription import VoiceTranscriptionSession

SUCCESSOR = json.loads((Path(__file__).resolve().parents[2] / 'tests/fixtures/talk-wire.json').read_text())['successorAbort']


async def _start_server(handler):
    server = await websockets.serve(handler, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    return server, f"ws://127.0.0.1:{port}"


@pytest.mark.asyncio
@pytest.mark.parametrize('case', SUCCESSOR['cases'], ids=lambda case: case['name'])
async def test_successor_abort_coverage(case):
    name = case['name']
    barrier, release = asyncio.Event(), asyncio.Event()
    ends = []

    async def handler(ws):
        await ws.send(json.dumps(dict(event='ready', protocol=2, formats=['pcm_s16le'], results='post_commit', talkFsm=2)))
        async for raw in ws:
            if isinstance(raw, bytes):
                continue
            frame = json.loads(raw)
            if frame['event'] == 'start':
                await ws.send(json.dumps(dict(event='started', turn_id=frame['turn_id'], credit_bytes=640)))
            elif frame['event'] == 'commit' and frame['turn_id'] == 'prior':
                await ws.send(json.dumps(SUCCESSOR['binding']))
                await ws.send(json.dumps(SUCCESSOR['priorFinal']))
            elif frame['event'] == 'commit' and frame['turn_id'] == 'fresh-take':
                await ws.send(json.dumps(SUCCESSOR['freshBinding']))
                await ws.send(json.dumps(SUCCESSOR['discards']['own-discard']))
                await ws.send(json.dumps(dict(event='transcript.final', turn_id='fresh-take', text='New words')))
            elif frame['event'] == 'abort':
                await ws.send(json.dumps(SUCCESSOR['wrongAck']))
                if name in SUCCESSOR['discards']:
                    await ws.send(json.dumps(SUCCESSOR['discards'][name]))
                await ws.send(json.dumps(SUCCESSOR['barrier']))
                await asyncio.wait_for(release.wait(), 1)
                await ws.send(json.dumps(SUCCESSOR['error' if name == 'error-with-aborted-code' else 'ack']))
            elif frame.get('action') == 'end':
                ends.append(frame)

    server, url = await _start_server(handler)
    session = VoiceTranscriptionSession(url, 'token', session_id='dm', agent_id='a', role='publisher', covered_talk=True)
    session.on_talk_event(lambda e: barrier.set() if e['type'] == 'talk.assessment' else None)
    async with server, session:
        await session.start_turn('prior')
        await session.send_pcm_frame(bytes(640), 'prior')
        await session.commit_turn('prior')
        assert [e['text'] async for e in session.events('prior')] == ['Earlier words']
        await session.start_turn('successor')
        if name == 'sent-pcm':
            await session.send_pcm_frame(bytes(2), 'successor')
        elif name == 'committed-empty':
            await session.commit_turn('successor')
        elif name in ('supersede','discard'):
            await session.send_talk_control(name)
        abort = asyncio.create_task(session.abort_turn('successor'))
        await asyncio.wait_for(barrier.wait(), 1)
        try:
            with pytest.raises(RuntimeError, match='sealed'):
                await session.send_talk_control('end', 'prior')
        finally:
            release.set()
            await abort
        with pytest.raises(RuntimeError, match='sealed'):
            await session.send_talk_control('end', 'successor')
        if case['restore']:
            await session.send_talk_control('end', 'prior')
        else:
            with pytest.raises(RuntimeError, match='sealed'):
                await session.send_talk_control('end', 'prior')
            with pytest.raises(RuntimeError, match='sealed'):
                await session.send_talk_control('end', 'prior', stream_id='s', basis_seq=3)
        await session.start_turn('fresh-take')
        await session.send_pcm_frame(bytes(640), 'fresh-take')
        await session.commit_turn('fresh-take')
        assert [e['text'] async for e in session.events('fresh-take')] == ['New words']
        await session.send_talk_control('end', 'fresh-take')
    assert ends == ([SUCCESSOR['end']] if case['restore'] else []) + [SUCCESSOR['freshEnd']]


@pytest.mark.asyncio
async def test_abort_crossing_final_never_restores_coverage():
    trace = json.loads((Path(__file__).resolve().parents[2] / 'tests/fixtures/talk-wire.json').read_text())['abortCrossing']
    controls = []
    observed = asyncio.Event()

    async def handler(ws):
        await ws.send(json.dumps(dict(event='ready', protocol=2, formats=['pcm_s16le'], results='post_commit', talkFsm=2)))
        async for raw in ws:
            if isinstance(raw, bytes):
                continue
            frame = json.loads(raw)
            if frame['event'] == 'start':
                await ws.send(json.dumps(dict(event='started', turn_id=frame['turn_id'], credit_bytes=640)))
            elif frame['event'] == 'abort':
                await ws.send(json.dumps(trace['lateFinal']))
            elif frame['event'] == 'commit' and frame['turn_id'] == 'next':
                await ws.send(json.dumps(trace['nextFinal']))
            elif frame['event'] == 'talk.control':
                controls.append(frame)
                observed.set()

    server, url = await _start_server(handler)
    async with server, VoiceTranscriptionSession(url, 'token', session_id='dm', agent_id='a', role='publisher', covered_talk=True) as session:
        for take in ('t', 'next'):
            await session.start_turn(take)
            await session.send_pcm_frame(bytes(640), take)
            await session.commit_turn(take)
            if take == 't':
                await session.abort_turn(take)
                with pytest.raises(RuntimeError, match='sealed'):
                    await session.send_talk_control('end', take)
            else:
                assert [e['text'] async for e in session.events(take)] == [trace['nextFinal']['text']]
                await session.send_talk_control('end', take)
        await asyncio.wait_for(observed.wait(), 1)
    assert controls == trace['expectedControls']


@pytest.mark.asyncio
@pytest.mark.parametrize('covered', [False, True])
async def test_covered_wire(covered):
    fixture = json.loads((Path(__file__).resolve().parents[2] / 'tests/fixtures/talk-wire.json').read_text())
    frames = fixture['events'] if covered else [fixture['legacy']]
    writes, seen = [], []
    done = asyncio.Event()

    async def handler(ws):
        assert parse_qs(urlsplit(ws.request.path).query) == dict(token=['token'], session_id=['dm'], agent_id=['a'], role=['publisher'], protocol=['2'], talkFsm=['2'])
        await ws.send(json.dumps(dict(event='ready', protocol=2, formats=['pcm_s16le'], results='post_commit', **({'talkFsm': 2,'editFence':True} if covered else {}))))
        async for raw in ws:
            if isinstance(raw, bytes):
                continue
            msg = json.loads(raw)
            if msg['event'] == 'start':
                await ws.send(json.dumps(dict(event='started', turn_id='t', credit_bytes=640)))
            elif msg['event'] == 'talk.control':
                writes.append(msg)
                if msg['action'] == 'discard': continue
                for frame in frames:
                    await ws.send(json.dumps(frame))

    server, url = await _start_server(handler)
    session = VoiceTranscriptionSession(url, 'token', session_id='dm', agent_id='a', role='publisher', covered_talk=True)
    def listen(event: TalkEvent):
        seen.append(event)
        if len(seen) == len(frames):
            done.set()
    session.on_talk_event(listen)
    async with server, session:
        assert session.covered_talk == covered
        await session.start_turn('t')
        await session.send_pcm_frame(bytes(640), 't')
        position: TalkControlPosition = {'stream_id': 's', 'basis_seq': 2}
        with pytest.raises(RuntimeError, match='sealed|negotiated'):
            await session.send_talk_control('end', 't', **position)
        await session.commit_turn('t')
        if covered: await session.send_talk_control('discard',stream_id='previous',basis_seq=2)
        else:
            with pytest.raises(RuntimeError,match='negotiated'): await session.send_talk_control('discard',stream_id='previous',basis_seq=2)
        await session.send_talk_control('end', 't', **(position if covered else {}))
        await asyncio.wait_for(done.wait(), 1)
    assert writes == ([dict(event='talk.control',action='discard',streamId='previous',basisSeq=2),fixture['control']] if covered else [dict(event='talk.control',action='end',through='t')])
    assert seen == [dict(frame, type=frame['event']) for frame in frames]
    row = SessionMessage.from_dict(fixture['product']['message'])
    receipt = row.talk_receipt
    outcome = next(e for e in fixture['events'] if e['event'] == 'talk.outcome')
    assert receipt == {key: outcome[key] for key in ('streamId','seq','cause','messageId','committedSeq')}
    row.message_id = 'other'
    assert row.talk_receipt is None
    owner = SessionMessage.from_dict(fixture['roomOwner']['message'])
    assert owner.talk_receipt == dict(streamId='s', seq=3, cause='app_explicit_end', messageId='s', committedSeq=19)
    assert SessionMessage.from_dict(fixture['roomMember']['message']).talk_receipt is None


@pytest.mark.asyncio
async def test_transcribe_sends_binary_audio_and_yields_events():
    received = []

    async def handler(ws):
        assert parse_qs(urlsplit(ws.request.path).query) == {'token': ['hyper_api_test']}
        await ws.send(json.dumps({"event": "ready"}))
        async for raw in ws:
            received.append(raw)
            if isinstance(raw, str) and json.loads(raw).get("event") == "commit":
                await ws.send(json.dumps({"event": "ack"}))
                await ws.send(json.dumps({"event": "transcript.delta", "delta": "hello ", "text": "hello "}))
                await ws.send(json.dumps({"event": "transcript.final", "text": "hello world"}))

    server, url = await _start_server(handler)
    try:
        session = VoiceTranscriptionSession(url, "hyper_api_test")
        async with session:
            with pytest.raises(RuntimeError, match='publisher'):
                await session.send_talk_control('end')
            assert session.state == "ready"
            events = [event async for event in session.transcribe(b"\x01\x02\x03")]
            assert session.state == "ready"

        assert received[0] == b"\x01\x02\x03"
        assert json.loads(received[1]) == {"event": "commit"}
        assert [event["type"] for event in events] == ["ack", "transcript.delta", "transcript.final"]
        assert events[1]["delta"] == "hello "
        assert events[2]["text"] == "hello world"
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
@pytest.mark.parametrize('role,evidence', [('observer', {'stopReason': 'end_turn'}),
    ('publisher', {'stopReason': 'end_turn'}), ('publisher', {'error': 'native_turn_failed'})])
async def test_bound_role_talk_and_asr(role, evidence):
    writes = []
    peer = None
    update = dict(event='talk.update', streamId='stream', seq=1, action='final', segment=0, turn_id='t', text='hello')
    boundary = dict(event='talk.update', streamId='stream', seq=2, action='end', segments=1, through='t', recent=[])
    assessment = dict(event='talk.assessment', streamId='stream', seq=2, phase='started')
    outcome = dict(event='talk.outcome', streamId='stream', seq=2, route='regular_turn', messageId='m', committedSeq=1)
    terminal = dict(event='talk.terminal', streamId='stream', seq=2, messageId='m', committedSeq=1, **evidence)

    async def handler(ws):
        nonlocal peer
        peer = ws
        params = dict(token=['token'], session_id=['s&1'], agent_id=['a'], role=[role])
        if role == 'publisher':
            params['protocol'] = ['2']
        assert parse_qs(urlsplit(ws.request.path).query) == params
        if role == 'observer':
            await ws.send(json.dumps(dict(event='talk.ready')))
            await ws.send(json.dumps(update))
            await ws.send(json.dumps(boundary))
            await ws.send(json.dumps(assessment))
            await ws.send(json.dumps(outcome))
            await ws.send(json.dumps(terminal))  # Misbehaving peer: must not reach observer callback.
        else:
            await ws.send(json.dumps(dict(event='ready', protocol=2, formats=['pcm_s16le'], results='post_commit')))
        async for raw in ws:
            msg = json.loads(raw)
            writes.append(msg)
            if msg['event'] == 'start':
                await ws.send(json.dumps(dict(event='started', turn_id='t', credit_bytes=640)))
            elif msg['event'] == 'commit':
                await ws.send(json.dumps(update))
                await ws.send(json.dumps(dict(event='transcript.final', turn_id='t', text='hello')))
            elif msg['event'] == 'talk.control':
                await ws.send(json.dumps(boundary))
                await ws.send(json.dumps(assessment))
                await ws.send(json.dumps(outcome))
                await ws.send(json.dumps(terminal))

    server, url = await _start_server(handler)
    session = VoiceTranscriptionSession(url, 'token', session_id='s&1', agent_id='a', role=role, timeout=1)
    seen = []
    done = asyncio.Event()

    def listen(msg):
        seen.append(msg)
        if msg['type'] == ('talk.terminal' if role == 'publisher' else 'talk.outcome'):
            done.set()

    session.on_talk_event(listen)
    async with server, session:
        if role == 'observer':
            with pytest.raises(RuntimeError, match='publisher'):
                await session.send_talk_control('end')
            with pytest.raises(RuntimeError, match='Observers'):
                await session.start_turn('t')
        else:
            await session.start_turn('t')
            await session.commit_turn('t')
            assert [e['text'] async for e in session.events() if e['type'] == 'transcript.final'] == ['hello']
            await session.send_talk_control('end', 't')
        await asyncio.wait_for(done.wait(), 1)
        disconnected = asyncio.get_running_loop().create_future()
        session.on_talk_event(lambda msg: None, disconnected.set_result)
        await peer.close()
        assert (await asyncio.wait_for(disconnected, 1)).code == 'closed'
    expected = [update, boundary, assessment, outcome] + ([terminal] if role == 'publisher' else [])
    assert seen == [dict(msg, type=msg['event']) for msg in expected]
    if role == 'publisher':
        assert writes[-1] == dict(event='talk.control', action='end', through='t')
    else:
        assert writes == []


@pytest.mark.asyncio
@pytest.mark.parametrize('ready', [True, False])
async def test_observer_error_before_or_after_ready(ready):
    async def handler(ws):
        if ready:
            await ws.send(json.dumps(dict(event='talk.ready', role='observer')))
        await ws.send(json.dumps(dict(type='error', code='502', detail='Voice upstream unavailable')))
        await ws.wait_closed()

    server, url = await _start_server(handler)
    session = VoiceTranscriptionSession(url, 'token', session_id='s', agent_id='a', role='observer', timeout=1)
    error = asyncio.get_running_loop().create_future()
    session.on_talk_event(lambda msg: None, error.set_result)
    async with server:
        if ready:
            async with session:
                received = await asyncio.wait_for(error, 1)
        else:
            with pytest.raises(VoiceStreamError) as caught:
                await session.open()
            assert not error.done()
            received = caught.value
        assert (received.code, received.detail) == ('502', 'Voice upstream unavailable')


@pytest.mark.asyncio
async def test_session_reuses_one_socket_for_ordered_delta_final_turns():
    received = []
    commits = 0

    async def handler(ws):
        nonlocal commits
        await ws.send(json.dumps({"event": "ready"}))
        async for raw in ws:
            received.append(raw)
            if isinstance(raw, str) and json.loads(raw).get("event") == "commit":
                commits += 1
                text = "hello" if commits == 1 else "hello world"
                pieces = [("hel", "hel"), ("lo", "hello")] if commits == 1 else [("hello", "hello"), (" world", "hello world")]
                for delta, cumulative in pieces:
                    await ws.send(json.dumps({"event": "transcript.delta", "delta": delta, "text": cumulative}))
                await ws.send(json.dumps({"event": "transcript.final", "text": text}))

    server, url = await _start_server(handler)
    try:
        async with VoiceTranscriptionSession(url, "hyper_api_test") as session:
            turns = []
            for audio in (b"\x01", b"\x02"):
                await session.send_audio(audio)
                await session.commit()
                turns.append([event async for event in session.events()])
                assert session.state == "ready"

        assert commits == 2
        assert [[event["type"] for event in events] for events in turns] == [
            ["transcript.delta", "transcript.delta", "transcript.final"],
            ["transcript.delta", "transcript.delta", "transcript.final"],
        ]
        assert turns[0][0]["delta"] == "hel"
        assert turns[0][0]["text"] == "hel"
        assert turns[0][1]["delta"] == "lo"
        assert turns[0][1]["text"] == "hello"
        assert turns[1][1]["delta"] == " world"
        assert turns[1][1]["text"] == "hello world"
        assert received == [b"\x01", '{"event": "commit"}', b"\x02", '{"event": "commit"}']
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
async def test_transcribe_sends_config_params_and_base64_audio():
    received = []
    request_query = {}

    async def handler(ws):
        request_query.update(parse_qs(urlsplit(ws.request.path).query))
        await ws.send(json.dumps({"type": "ready"}))
        async for raw in ws:
            received.append(raw)
            if json.loads(raw).get("event") == "commit":
                await ws.send(json.dumps({"type": "transcript.final", "text": "done"}))

    server, url = await _start_server(handler)
    try:
        session = VoiceTranscriptionSession(
            url,
            "hyper_api_test",
            language="en",
            model="tiny",
            response_format="json",
            prompt="names",
        )
        async with session:
            events = [event async for event in session.transcribe("AQID", base64=True)]

        assert request_query["token"] == ["hyper_api_test"]
        assert request_query["language"] == ["en"]
        assert request_query["model"] == ["tiny"]
        assert request_query["response_format"] == ["json"]
        assert request_query["prompt"] == ["names"]
        assert json.loads(received[0]) == {"event": "audio", "audio": "AQID"}
        assert json.loads(received[1]) == {"event": "commit"}
        assert [event["type"] for event in events] == ["transcript.final"]
        assert events[0]["text"] == "done"
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
async def test_transcribe_raises_on_error_event():
    async def handler(ws):
        await ws.send(json.dumps({"event": "ready"}))
        async for raw in ws:
            if isinstance(raw, str) and json.loads(raw).get("event") == "commit":
                await ws.send(json.dumps({"event": "error", "code": "stt_failed", "detail": "decoder exploded"}))

    server, url = await _start_server(handler)
    try:
        async with VoiceTranscriptionSession(url, "hyper_api_test") as session:
            with pytest.raises(VoiceStreamError) as excinfo:
                async for _event in session.transcribe(b"\x00"):
                    pass
            assert excinfo.value.code == "stt_failed"
            assert excinfo.value.detail == "decoder exploded"
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
async def test_open_raises_on_error_before_ready():
    async def handler(ws):
        await ws.send(json.dumps({"event": "error", "code": "model_unavailable", "detail": "no such model"}))
        await ws.wait_closed()

    server, url = await _start_server(handler)
    try:
        with pytest.raises(VoiceStreamError, match="no such model"):
            await VoiceTranscriptionSession(url, "hyper_api_test").open()
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
async def test_events_requires_connection():
    session = VoiceTranscriptionSession("ws://127.0.0.1:1", "hyper_api_test")
    with pytest.raises(RuntimeError, match="not connected"):
        await session.events().__aiter__().__anext__()


PCM_READY = {"event": "ready", "protocol": 2, "formats": ["pcm_s16le"], "results": "post_commit"}


@pytest.mark.asyncio
async def test_microphone_negotiation_is_required_before_audio():
    seen = []

    async def handler(ws):
        query = parse_qs(urlsplit(ws.request.path).query)
        assert query["protocol"] == ["2"]
        await ws.send(json.dumps({"event": "ready"}))
        async for message in ws:
            seen.append(message)

    server, url = await _start_server(handler)
    async with server:
        session = VoiceTranscriptionSession(url, "test", protocol=2)
        with pytest.raises(VoiceStreamError, match="unsupported_protocol"):
            await session.open()
        assert session.state == "closed"
        assert seen == []


@pytest.mark.asyncio
async def test_microphone_credit_abort_error_and_success_on_same_socket():
    import asyncio

    received = []
    entered = asyncio.Event()
    permit = asyncio.Event()

    async def handler(ws):
        await ws.send(json.dumps(PCM_READY))
        turn = ""
        count = 0
        async for raw in ws:
            if isinstance(raw, bytes):
                received.append(raw)
                count += len(raw)
                if turn == "first" and count == 640:
                    entered.set()
                    await permit.wait()
                await ws.send(json.dumps({"event": "ack", "bytes": count, "credit_bytes": 640, "turn_id": turn}))
                continue
            msg = json.loads(raw)
            if msg["event"] == "start":
                turn = msg["turn_id"]
                count = 0
                assert msg == {"event": "start", "turn_id": turn, "format": "pcm_s16le",
                               "sample_rate": 16000, "channels": 1, "frame_ms": 20}
                await ws.send(json.dumps({"event": "started", "turn_id": turn, "credit_bytes": 640}))
            elif msg["event"] == "abort":
                await ws.send(json.dumps({"event": "aborted", "turn_id": turn}))
            elif msg["event"] == "commit":
                assert msg == {"event": "commit", "turn_id": turn, "total_samples": count // 2}
                if turn == "bad":
                    await ws.send(json.dumps({"event": "error", "code": "failed", "turn_id": turn}))
                    continue
                await ws.send(json.dumps({"event": "transcript.delta", "text": "words", "turn_id": turn}))
                if turn == "last":
                    for ident in ("first", turn):
                        await ws.send(json.dumps({"event": "transcript.final", "text": ident, "turn_id": ident}))

    server, url = await _start_server(handler)
    api = VoiceAPI(SimpleNamespace(base_url=url.replace("ws:", "http:"), api_key="test"))
    async with server, api.connect_microphone(timeout=1) as session:
        await session.start_turn("first")
        await session.send_pcm_frame(b"a" * 640)
        await entered.wait()
        pending = asyncio.create_task(session.send_pcm_frame(b"bc"))
        await asyncio.sleep(.01)
        assert not pending.done() and received == [b"a" * 640]
        permit.set()
        await pending
        with pytest.raises(RuntimeError):
            await session.send_pcm_frame(b"xy")
        await session.commit_turn()
        events = session.events()
        async for event in events:
            if event["type"] == "transcript.delta":
                break
        await session.abort_turn()
        with pytest.raises(VoiceStreamError, match="aborted"):
            await anext(events)
        await session.start_turn("bad")
        await session.send_pcm_frame(b"de")
        await session.commit_turn()
        with pytest.raises(VoiceStreamError, match="failed"):
            _ = [e async for e in session.events()]
        with pytest.raises(ValueError, match="reused"):
            await session.start_turn("first")
        await session.start_turn("last")
        with pytest.raises(RuntimeError, match="Stale"):
            await session.send_pcm_frame(b"old!", "bad")
        await session.send_pcm_frame(b"f" * 640, "last")
        await session.commit_turn()
        assert [e["text"] async for e in session.events() if e["type"] == "transcript.final"] == ["last"]
        assert received == [b"a" * 640, b"bc", b"de", b"f" * 640]


@pytest.mark.asyncio
async def test_microphone_rejects_final_after_abort_without_commit():
    async def handler(ws):
        await ws.send(json.dumps(PCM_READY))
        async for raw in ws:
            msg = json.loads(raw)
            turn = msg["turn_id"]
            if msg["event"] == "start":
                await ws.send(json.dumps({"event": "started", "turn_id": turn, "credit_bytes": 640}))
            elif msg["event"] == "abort":
                await ws.send(json.dumps({"event": "transcript.final", "turn_id": turn, "text": "never committed"}))

    server, url = await _start_server(handler)
    async with server, VoiceTranscriptionSession(url, "test", protocol=2, timeout=1) as session:
        await session.start_turn("recording")
        events = session.events("recording")
        with pytest.raises(VoiceStreamError) as abort_error:
            await session.abort_turn("recording")
        assert abort_error.value.code == "bad-frame"
        with pytest.raises(VoiceStreamError) as stream_error:
            await anext(events)
        assert stream_error.value.code == "bad-frame"
        assert session.state == "closed"


@pytest.mark.asyncio
async def test_microphone_final_winning_abort_preserves_socket():
    import asyncio

    release_final = asyncio.Event()
    aborted = []

    async def handler(ws):
        await ws.send(json.dumps(PCM_READY))
        turn = ""
        count = 0
        async for raw in ws:
            if isinstance(raw, bytes):
                count += len(raw)
                await ws.send(json.dumps({"event": "ack", "bytes": count, "credit_bytes": 640, "turn_id": turn}))
                continue
            msg = json.loads(raw)
            if msg["event"] == "start":
                turn = msg["turn_id"]
                count = 0
                if turn == "next":
                    await ws.send(json.dumps({"event": "transcript.final", "text": "stale", "turn_id": "race"}))
                await ws.send(json.dumps({"event": "started", "turn_id": turn, "credit_bytes": 640}))
            elif msg["event"] == "commit":
                if turn == "race":
                    # The client is aborting, but this server does not read its
                    # abort until after the already-won final is on the wire.
                    await release_final.wait()
                    await ws.send(json.dumps({"event": "transcript.delta", "text": "fenced", "delta": "fenced", "turn_id": turn}))
                    await ws.send(json.dumps({"event": "transcript.final", "text": "authoritative", "turn_id": turn}))
                    await ws.send(json.dumps({"event": "transcript.final", "text": "duplicate", "turn_id": turn}))
                else:
                    await ws.send(json.dumps({"event": "transcript.final", "text": "next words", "turn_id": turn}))
            elif msg["event"] == "abort":
                aborted.append(msg["turn_id"])

    server, url = await _start_server(handler)
    async with server, VoiceTranscriptionSession(url, "test", protocol=2, timeout=1) as session:
        await session.start_turn("race")
        await session.send_pcm_frame(b"aa")
        await session.commit_turn()
        events = session.events("race")
        aborting = asyncio.create_task(session.abort_turn("race"))
        await asyncio.sleep(0)
        release_final.set()
        await aborting
        raced = [event async for event in events if event["type"] != "ack"]
        assert [event["type"] for event in raced] == ["transcript.final"]
        assert raced[0]["text"] == "authoritative"
        assert session.state == "ready"

        await session.start_turn("next")
        await session.send_pcm_frame(b"bb")
        await session.commit_turn()
        finals = [event["text"] async for event in session.events("next") if event["type"] == "transcript.final"]
        assert finals == ["next words"]
        assert session.state == "ready"
        assert aborted == ["race"]


@pytest.mark.asyncio
@pytest.mark.parametrize("protocol", [1, 2])
async def test_unknown_terminal_retires_socket(protocol):
    import asyncio

    async def handler(ws):
        await ws.send(json.dumps(PCM_READY if protocol == 2 else {"event": "ready"}))
        if protocol == 2:
            msg = json.loads(await ws.recv())
            await ws.send(json.dumps({"event": "started", "turn_id": msg["turn_id"], "credit_bytes": 640}))
        await ws.wait_closed()

    server, url = await _start_server(handler)
    async with server, VoiceTranscriptionSession(url, "test", protocol=protocol, timeout=.1) as session:
        if protocol == 2:
            await session.start_turn("t")
            await session.commit_turn()
        else:
            await session.commit()
        with pytest.raises((VoiceStreamError, asyncio.TimeoutError)):
            _ = [e async for e in session.events()]
        assert session.state == "closed"
