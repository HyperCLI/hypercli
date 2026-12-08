from __future__ import annotations

"""Voice transcription streaming session over /ws/voice/transcribe.

This is intentionally separate from VoiceSession: TTS sends text and
receives audio chunks, while transcription sends audio and receives
transcript events (ack, transcript.delta, transcript.final).

Usage:
    async with VoiceTranscriptionSession(ws_url, api_key) as session:
        async for event in session.transcribe(audio_bytes):
            handle(event)
"""
import asyncio
import base64
import json
from typing import Any, AsyncIterator, Callable, Literal, Optional, TypedDict, cast
from urllib.parse import urlencode

import websockets

from .voice_stream import VoiceStreamError
from ._pcm_transcription import PcmTurn
from .sessions import TalkCause

TalkControlAction = Literal['supersede', 'silence', 'end', 'discard']


class TalkControlPosition(TypedDict, total=False):
    """Optional publisher keywords for send_talk_control(action, through, **position)."""

    stream_id: str
    basis_seq: int
    cause: Literal['app_quiet_end', 'app_explicit_end']


class _TalkPosition(TypedDict):
    streamId: str
    seq: int


class _UpdateFields(TypedDict, total=False):
    basisSeq: int
    cause: TalkCause
    confidence: float
    noSpeechProbability: float
    language: str
    segment: int
    segments: int
    text: str
    turn_id: str
    through: str | None
    recent: list[str]


class TalkUpdate(_TalkPosition, _UpdateFields):
    type: Literal['talk.update']
    event: Literal['talk.update']
    action: str


class _OutcomeFields(TypedDict, total=False):
    cause: TalkCause
    rawRoute: str
    confidence: float
    detail: str
    messageId: str
    committedSeq: int


class TalkOutcome(_TalkPosition, _OutcomeFields):
    type: Literal['talk.outcome']
    event: Literal['talk.outcome']
    route: str


class _AssessmentResult(TypedDict, total=False):
    scope: Literal['preview', 'silence', 'end']
    rawRoute: str
    confidence: float
    superseded: bool
    reason: str
    route: str


class TalkAssessment(_TalkPosition, _AssessmentResult):
    type: Literal['talk.assessment']
    event: Literal['talk.assessment']
    phase: Literal['started', 'finished', 'failed', 'superseded']


class _TerminalPosition(_TalkPosition):
    type: Literal['talk.terminal']
    event: Literal['talk.terminal']
    messageId: str
    committedSeq: int


class TalkTerminalStopped(_TerminalPosition):
    stopReason: str


class TalkTerminalFailed(_TerminalPosition):
    error: Literal['native_turn_failed']


class TalkSealRequested(TypedDict):
    type: Literal['talk.sealRequested']
    event: Literal['talk.sealRequested']
    streamId: str
    basisSeq: int
    action: Literal['silence', 'end']


class _SubmissionFields(TypedDict, total=False):
    cause: TalkCause
    stage: Literal['awaiting_finals', 'awaiting_commit']
    reason: str
    route: str


class TalkSubmission(_TalkPosition, _SubmissionFields):
    type: Literal['talk.submission']
    event: Literal['talk.submission']
    status: Literal['pending', 'failed', 'uncertain']


class TalkEditResult(_TalkPosition):
    type: Literal['talk.editResult']
    event: Literal['talk.editResult']
    status: Literal['stale']


TalkEvent = TalkUpdate | TalkOutcome | TalkAssessment | TalkTerminalStopped | TalkTerminalFailed | TalkSealRequested | TalkSubmission | TalkEditResult


class VoiceTranscriptionSession:
    """Voice transcription streaming session over one WebSocket connection.

    States: closed -> ready -> streaming -> committed -> ready. Send audio
    with send_audio()/send_base64_audio(), finalize with commit(), and read
    events() until the transcript.final event.
    """

    def __init__(
        self,
        ws_url: str,
        credential: str,
        *,
        timeout: float = 300.0,
        protocol: int | None = None,
        covered_talk: bool = False,
        session_id: str | None = None,
        agent_id: str | None = None,
        role: Literal['publisher', 'observer'] | None = None,
        language: Optional[str] = None,
        model: Optional[str] = None,
        response_format: Optional[str] = None,
        prompt: Optional[str] = None,
    ):
        self._ws_url = ws_url.rstrip("/")
        self._credential = credential
        self._timeout = float(timeout)
        if any(v is not None for v in (session_id, agent_id, role)) and (
            not session_id or not agent_id or role not in ('publisher', 'observer')
        ):
            raise ValueError('A talk binding requires session_id, agent_id and a publisher or observer role')
        self._role = role
        if covered_talk and role != 'publisher':
            raise ValueError('Covered Talk requires a publisher binding')
        self._covered = False
        self._edit_fence = False
        self._sealed: str | None = None
        self._owners: dict[str, str] = {}  # local PCM id -> Talk stream
        self._checkpoints: dict[str, int] = {}  # -1 is retired for this era
        self._talk_listeners: list[tuple[Callable[[TalkEvent], None], Callable[[VoiceStreamError], None] | None]] = []
        self._params = {
            'talkFsm': '2' if covered_talk else None,
            'session_id': session_id, 'agent_id': agent_id, 'role': role,
            "language": language,
            "model": model,
            "response_format": response_format,
            "prompt": prompt,
        }
        if protocol is None:
            protocol = 2 if role == 'publisher' else 1
        if role == 'publisher' and protocol != 2:
            raise ValueError('Talk publisher requires protocol 2')
        if protocol not in (1, 2):
            raise ValueError("Unsupported transcription protocol")
        self._protocol = protocol
        self._turn: PcmTurn | None = None
        self._used_ids: set[str] = set()
        self._reader: asyncio.Task | None = None
        self._open_lock = asyncio.Lock()
        self._generation = 0
        self._ws = None
        self._pre_ready: list[dict[str, Any]] = []
        self.state = "closed"

    async def open(self) -> "VoiceTranscriptionSession":
        async with self._open_lock:
            if self._ws is not None:
                return self
            return await self._connect()

    async def _connect(self) -> "VoiceTranscriptionSession":
        generation = self._generation
        self._turn = None
        self._used_ids.clear()
        self._owners.clear()
        self._checkpoints.clear()
        self._pre_ready.clear()
        query = {"token": self._credential}
        if self._protocol == 2:
            query["protocol"] = "2"
        query.update(
            {key: value for key, value in self._params.items() if value is not None}
        )
        url = f"{self._ws_url}/voice/transcribe?{urlencode(query)}"
        ws = await websockets.connect(
            url,
            additional_headers={"Authorization": f"Bearer {self._credential}"},
            ping_interval=20,
            ping_timeout=20,
            max_size=262144 if self._protocol == 2 else None,
            open_timeout=min(10, self._timeout),
        )
        if generation != self._generation:
            await ws.close()
            raise VoiceStreamError("closed", "Connection was closed while opening")
        self._ws = ws
        try:
            await self._wait_for_ready()
            if generation != self._generation:
                raise VoiceStreamError("closed", "Connection was closed while opening")
        except BaseException:
            await self.close()
            raise
        self.state = "ready"
        if self._protocol == 2 or self._role:
            self._reader = asyncio.create_task(self._read_stream(ws))
        return self

    async def close(self) -> None:
        ws = self._detach(VoiceStreamError("closed", "PCM connection closed"))
        if ws is not None:
            await ws.close()

    def _detach(self, error: Exception):
        self._covered = False
        self._sealed = None
        self._generation += 1
        ws, self._ws = self._ws, None
        self.state = "closed"
        if self._turn:
            self._turn.fail(error)
        reader, self._reader = self._reader, None
        if reader and reader is not asyncio.current_task():
            reader.cancel()
        return ws

    def _disconnect_pcm(self, error: Exception) -> None:
        ws = self._detach(error)
        if ws is not None:
            asyncio.create_task(ws.close())
            for _, notify in tuple(self._talk_listeners):
                if notify:
                    try:
                        notify(VoiceStreamError('closed', 'Talk connection closed'))
                    except Exception as exc:
                        asyncio.get_running_loop().call_exception_handler({'message': 'Talk disconnect listener failed', 'exception': exc})

    def on_talk_event(self, callback: Callable[[TalkEvent], None],
                      on_error: Callable[[VoiceStreamError], None] | None = None) -> Callable[[], None]:
        """Subscribe before open() to receive updates sent immediately after readiness."""
        entry = (callback, on_error)
        self._talk_listeners.append(entry)

        def unsubscribe():
            if entry in self._talk_listeners:
                self._talk_listeners.remove(entry)
        return unsubscribe

    @property
    def covered_talk(self) -> bool:
        return self._covered

    @property
    def supports_edit_fence(self) -> bool:
        return self._covered and self._edit_fence

    async def send_talk_control(self, action: TalkControlAction, through: str | None = None, *,
                                stream_id: str | None = None, basis_seq: int | None = None,
                                cause: Literal['app_quiet_end', 'app_explicit_end'] | None = None) -> None:
        if self._role != 'publisher' or self.state == 'closed':
            raise RuntimeError('A connected publisher is required')
        if action not in ('supersede', 'silence', 'end', 'discard'):
            raise ValueError('Invalid talk control action')
        if any(v is not None for v in (stream_id, basis_seq, cause)) and not self._covered:
            raise RuntimeError('Covered Talk was not negotiated')
        if basis_seq is not None and (not stream_id or type(basis_seq) is not int or basis_seq < 1):
            raise ValueError('Invalid seal request position')
        edit = action == 'discard' and (stream_id is not None or basis_seq is not None)
        if edit and (not self.supports_edit_fence or not stream_id or basis_seq is None):
            raise RuntimeError('A negotiated Talk edit fence and exact position are required')
        owner = self._owners.get(through) if through else None
        if self._covered and action in ('silence', 'end') and (not through or through != self._sealed
                or owner and self._checkpoints.get(owner) == -1
                or stream_id and (self._checkpoints.get(stream_id) == -1 or owner and owner != stream_id)):
            raise RuntimeError('Boundary requires the latest sealed PCM turn')
        if not edit and self._turn and action in ('discard', 'supersede'):
            self._turn.prior_seal = None
        if not edit and action == 'discard':
            self._sealed = None
        await self._send_json({'event': 'talk.control', 'action': action, 'through': through,
                               'streamId': stream_id, 'basisSeq': basis_seq, 'cause': cause})

    def _observe_coverage(self, msg: dict[str, Any]) -> None:
        kind = msg['type']
        if not self._covered or kind not in ('talk.update', 'talk.sealRequested'):
            return
        stream = msg.get('streamId')
        seq = msg.get('seq' if kind == 'talk.update' else 'basisSeq')
        if not isinstance(stream, str) or not stream or type(seq) is not int or seq < 1:
            return
        last = self._checkpoints.get(stream)
        if last == -1 or last is not None and seq < last:
            return
        if last is None and len(self._checkpoints) >= 256:
            raise VoiceStreamError('overflow', 'Talk stream limit')
        tid = (msg.get('turn_id') or msg.get('through') if kind == 'talk.update'
               else self._sealed or (self._turn and self._turn.prior_seal))
        if isinstance(tid, str) and tid in self._used_ids:
            self._owners.setdefault(tid, stream)
        if kind == 'talk.update' and msg.get('action') == 'discard' and seq != last:
            self._checkpoints[stream] = -1
            if self._sealed and self._owners.get(self._sealed) == stream:
                self._sealed = None
            if self._turn and self._turn.prior_seal and self._owners.get(self._turn.prior_seal) == stream:
                self._turn.prior_seal = None
        else:
            self._checkpoints[stream] = seq

    def _dispatch_talk(self, msg: dict[str, Any] | None) -> bool:
        if not self._role or not msg:
            return False
        error = None
        if self._role == 'observer' and self.state != 'closed' and msg.get('type') == 'error':
            error = VoiceStreamError(str(msg.get('code') or ''), str(msg.get('detail') or msg.get('message') or ''))
        elif msg.get('type') in ('talk.terminal', 'talk.submission', 'talk.sealRequested', 'talk.editResult'):
            if self._role != 'publisher':
                return True
        elif msg.get('type') not in ('talk.update', 'talk.outcome', 'talk.assessment'):
            return False
        msg['event'] = msg['type']
        self._observe_coverage(msg)
        for callback, on_error in tuple(self._talk_listeners):
            try:
                if error is None:
                    callback(cast(TalkEvent, msg))
                elif on_error:
                    on_error(error)
            except Exception as exc:
                asyncio.get_running_loop().call_exception_handler({'message': 'on_talk_event listener failed', 'exception': exc})
        return True

    async def _read_stream(self, ws) -> None:
        try:
            while self._ws is ws:
                raw = await ws.recv()
                msg = self._parse_message(raw) if isinstance(raw, str) else None
                if self._dispatch_talk(msg) or self._role == 'observer':
                    continue
                if not msg or not isinstance(msg.get("turn_id"), str):
                    raise VoiceStreamError(str((msg or {}).get("code", "bad-frame")),
                                           str((msg or {}).get("detail", "Expected correlated PCM event")))
                turn = self._turn
                if turn and msg["turn_id"] == turn.id and turn.phase != 'ended':
                    empty_abort = (msg['type'] == 'aborted' and turn.phase == 'aborting'
                                   and turn.sent == 0 and not turn.commit_sent)
                    turn.receive(msg)
                    if turn.failure:
                        self._sealed = turn.prior_seal if empty_abort else None
                    if turn.phase == "ended":
                        self.state = "ready"
        except Exception as error:
            if self._ws is ws:
                self._disconnect_pcm(error)

    async def _send_pcm(self, message: bytes | dict) -> None:
        ws = self._ws
        if ws is None:
            raise VoiceStreamError("closed", "PCM socket is closed")
        try:
            await asyncio.wait_for(ws.send(message if isinstance(message, bytes) else json.dumps(message)), self._timeout)
        except BaseException:
            if self._ws is ws:
                self._disconnect_pcm(VoiceStreamError("closed", "PCM send outcome unknown"))
            raise

    async def start_turn(self, turn_id: str) -> None:
        """Wait for the peer to accept a fresh, unique PCM turn on this socket."""
        if self._role == 'observer':
            raise RuntimeError('Observers cannot start turns')
        if (self._protocol != 2 or self.state != "ready" or self._ws is None
                or self._turn and self._turn.phase != "ended"):
            raise RuntimeError("No ready protocol 2 session")
        if not isinstance(turn_id, str) or not 0 < len(turn_id) <= 128 or turn_id in self._used_ids:
            raise ValueError("Invalid or reused turn ID")
        if len(self._used_ids) >= 256:
            raise RuntimeError("Reconnect before starting more PCM turns")
        self._used_ids.add(turn_id)
        turn = self._turn = PcmTurn(turn_id, self._timeout, self._disconnect_pcm, self._sealed)
        self._sealed = None
        await self._send_pcm({"event": "start", "turn_id": turn_id, "format": "pcm_s16le", "sample_rate": 16000,
                              "channels": 1, "frame_ms": 20})
        try:
            await turn.until(lambda: turn.phase != "starting")
        except asyncio.CancelledError:
            if self._turn is turn:
                await self.close()
            raise
        if turn.phase != "recording":
            raise RuntimeError("PCM turn did not start")
        self.state = "streaming"

    def _pcm_turn(self, expected_id: str | None) -> PcmTurn:
        if not self._turn:
            raise RuntimeError("Start a PCM turn first")
        if expected_id is not None and self._turn.id != expected_id:
            raise RuntimeError("Stale PCM turn")
        return self._turn

    async def send_pcm_frame(self, audio: bytes, turn_id: str | None = None) -> None:
        """Await writes serially; an even-sized short tail can only be the last frame."""
        await self._pcm_turn(turn_id).write(audio, self._send_pcm)

    async def commit_turn(self, turn_id: str | None = None) -> None:
        turn = self._pcm_turn(turn_id)
        if turn.phase != "recording" or turn.writing:
            raise RuntimeError("PCM turn is not ready to commit")
        turn.phase = "committed"
        turn.commit_sent = True
        self.state = "committed"
        turn.timer = asyncio.get_running_loop().call_later(self._timeout, turn.timed_out)
        await self._send_pcm({"event": "commit", "turn_id": turn.id, "total_samples": turn.sent // 2})
        if self._turn is turn and turn.sent and not turn.abort_requested and not turn.failure:
            self._sealed = turn.id

    async def abort_turn(self, turn_id: str | None = None) -> None:
        turn = self._pcm_turn(turn_id)
        if turn.phase not in ("recording", "committed"):
            raise RuntimeError("No abortable PCM turn")
        turn.phase = "aborting"
        turn.abort_requested = True
        self._sealed = None
        turn.queue.clear()
        turn.notify()
        await self._send_pcm({"event": "abort", "turn_id": turn.id})
        try:
            await turn.until(lambda: turn.phase == "ended")
        except VoiceStreamError as error:
            if error.code == "aborted":
                return
            raise
        except asyncio.CancelledError:
            if self._turn is turn:
                await self.close()
            raise
        # A committed final may have won before the abort reached the worker.

    def _require_legacy(self) -> None:
        if self._role == 'observer':
            raise RuntimeError('Observers cannot send audio')
        if self._protocol == 2:
            raise RuntimeError("Use start_turn/send_pcm_frame/commit_turn for protocol 2")
        if self.state == "committed":
            raise RuntimeError("Await the previous transcript or close the connection")

    async def __aenter__(self) -> "VoiceTranscriptionSession":
        return await self.open()

    async def __aexit__(self, exc_type, exc, tb) -> None:
        await self.close()

    async def send_audio(self, audio: bytes) -> None:
        """Send one binary audio frame."""
        self._require_legacy()
        if self._ws is None:
            raise RuntimeError("Session is not connected; call open() or use 'async with'")
        await self._ws.send(bytes(audio))
        self.state = "streaming"

    async def send_base64_audio(self, audio: str | bytes) -> None:
        """Send audio as a base64 JSON event; str input is sent as-is."""
        self._require_legacy()
        encoded = audio if isinstance(audio, str) else base64.b64encode(bytes(audio)).decode()
        await self._send_json({"event": "audio", "audio": encoded})
        self.state = "streaming"

    async def commit(self) -> None:
        """Signal end of audio; the server finalizes the transcript."""
        self._require_legacy()
        await self._send_json({"event": "commit"})
        self.state = "committed"

    def events(self, turn_id: str | None = None) -> AsyncIterator[dict[str, Any]]:
        if self._role == 'observer':
            raise RuntimeError('Observers receive talk events only')
        if self._protocol != 2:
            return self._legacy_events()
        return self._pcm_turn(turn_id).events()

    async def _legacy_events(self) -> AsyncIterator[dict[str, Any]]:
        """Yield transcript events until transcript.final or an error."""
        if self._ws is None or self.state == "closed":
            raise RuntimeError("Session is not connected; call open() or use 'async with'")
        ws = self._ws
        complete = False
        try:
            deadline = asyncio.get_running_loop().time() + self._timeout
            while True:
                if self._pre_ready:
                    message = self._pre_ready.pop(0)
                else:
                    message = self._parse_message(await self._next_message(deadline))
                if message is None:
                    continue
                msg_type = message.get("type")
                if msg_type == "error":
                    raise VoiceStreamError(
                        str(message.get("code") or ""),
                        str(message.get("detail") or message.get("message") or ""),
                    )
                if msg_type == "ack":
                    yield message
                    continue
                if msg_type == "transcript.delta":
                    yield {
                        **message,
                        "type": "transcript.delta",
                        "text": str(message.get("text") or ""),
                        "delta": str(message.get("delta") or ""),
                    }
                    continue
                if msg_type == "transcript.final":
                    complete = True
                    self.state = "ready" if self._ws is not None else "closed"
                    yield {
                        **message,
                        "type": "transcript.final",
                        "text": str(message.get("text") or ""),
                    }
                    return
        finally:
            if not complete and self._ws is ws:
                await self.close()  # No turn IDs in v1: discard the ambiguous connection.


    async def transcribe(
        self, audio: bytes | str, *, base64: bool = False
    ) -> AsyncIterator[dict[str, Any]]:
        """Send audio, commit, and yield transcript events until final.

        A str payload is treated as pre-encoded base64; bytes are sent as a
        binary frame unless base64=True wraps them in a JSON audio event.
        """
        if isinstance(audio, str) or base64:
            await self.send_base64_audio(audio)
        else:
            await self.send_audio(audio)
        await self.commit()
        async for event in self.events():
            yield event

    async def _send_json(self, message: dict[str, Any]) -> None:
        if self._ws is None:
            raise RuntimeError("Session is not connected; call open() or use 'async with'")
        body = {key: value for key, value in message.items() if value is not None}
        await self._ws.send(json.dumps(body))

    async def _wait_for_ready(self) -> None:
        deadline = asyncio.get_running_loop().time() + self._timeout
        while True:
            message = self._parse_message(await self._next_message(deadline))
            if message is None:
                continue
            if self._dispatch_talk(message):
                continue
            if self._role == 'observer' and message.get('type') == 'talk.ready':
                return
            if self._role == 'observer' and message.get('type') == 'ready':
                raise VoiceStreamError('bad-frame', 'Expected talk.ready for observer')
            if self._role != 'observer' and message.get("type") == "ready":
                if self._protocol == 2 and (message.get("protocol") != 2 or message.get("results") != "post_commit"
                        or not isinstance(message.get("formats"), list) or "pcm_s16le" not in message["formats"]):
                    raise VoiceStreamError("unsupported_protocol", "Worker did not confirm PCM protocol 2")
                self._covered = self._params['talkFsm'] == '2' and message.get('talkFsm') == 2
                self._edit_fence = message.get('editFence') is True
                return
            if message.get("type") == "error":
                raise VoiceStreamError(
                    str(message.get("code") or ""),
                    str(message.get("detail") or message.get("message") or ""),
                )
            # Parity with ts-sdk: messages arriving before ready are kept,
            # not dropped, so an early ack/delta is not lost.
            if self._protocol == 2:
                raise VoiceStreamError("bad-frame", "Expected protocol 2 ready")
            self._pre_ready.append(message)

    async def _next_message(self, deadline: float) -> str:
        if self._ws is None:
            raise RuntimeError("Session is not connected")
        remaining = deadline - asyncio.get_running_loop().time()
        if remaining <= 0:
            raise VoiceStreamError(
                "timeout",
                f"voice transcription stream timed out after {self._timeout:.0f}s",
            )
        try:
            raw = await asyncio.wait_for(self._ws.recv(), timeout=remaining)
        except websockets.ConnectionClosed as closed:
            raise VoiceStreamError(
                "closed",
                f"voice transcription stream closed: {closed.code} {closed.reason}".strip(),
            ) from closed
        if isinstance(raw, str):
            return raw
        try:
            return raw.decode()
        except UnicodeDecodeError as decode_error:
            raise VoiceStreamError("bad-frame", "non-UTF8 frame on the transcription stream") from decode_error

    @staticmethod
    def _parse_message(raw: str) -> Optional[dict[str, Any]]:
        try:
            message = json.loads(raw)
        except ValueError:
            return None
        if not isinstance(message, dict):
            return None
        if message.get("type") is None and isinstance(message.get("event"), str):
            message["type"] = message["event"]
        if message.get('type') != 'talk.terminal' and message.get("detail") is None and isinstance(message.get("error"), str):
            message["detail"] = message["error"]
        return message
