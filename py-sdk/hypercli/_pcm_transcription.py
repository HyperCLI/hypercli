"""Correlated, credit-limited state for one PCM turn on the transcription socket."""
from __future__ import annotations

import asyncio
from typing import Any, AsyncIterator, Awaitable, Callable

from .voice_stream import VoiceStreamError


class PcmTurn:
    def __init__(self, turn_id: str, timeout: float, disconnect: Callable[[Exception], None], prior_seal: str | None = None):
        self.id = turn_id
        self.timeout = timeout
        self.disconnect = disconnect
        self.phase = "starting"
        self.commit_sent = False
        self.abort_requested = False
        self.prior_seal = prior_seal
        self.sent = 0
        self.acknowledged = 0
        self.credit = 0
        self.short_frame = False
        self.writing = False
        self.reading = False
        self.failure: Exception | None = None
        self.queue: list[dict[str, Any]] = []
        self.changed = asyncio.Event()
        self.timer: asyncio.TimerHandle | None = None

    def notify(self) -> None:
        self.changed.set()
        self.changed = asyncio.Event()

    def finish(self) -> None:
        self.phase = "ended"
        if self.timer:
            self.timer.cancel()
        self.notify()

    def fail(self, error: Exception) -> None:
        if self.phase != "ended":
            self.failure = error
            self.queue.clear()
            self.finish()

    def timed_out(self) -> None:
        self.disconnect(VoiceStreamError("timeout", "PCM transcription timed out"))

    async def until(self, predicate: Callable[[], bool]) -> None:
        deadline = asyncio.get_running_loop().time() + self.timeout
        while not predicate() and not self.failure:
            try:
                await asyncio.wait_for(self.changed.wait(), deadline - asyncio.get_running_loop().time())
            except asyncio.TimeoutError:
                self.timed_out()
        if self.failure:
            raise self.failure

    def receive(self, msg: dict[str, Any]) -> None:
        if self.phase == "ended":
            return
        kind = msg.get("type")
        if kind == "error":
            self.fail(VoiceStreamError(str(msg.get("code", "error")), str(msg.get("detail") or msg.get("message", ""))))
            return
        if kind == "aborted" and self.phase == "aborting":
            self.fail(VoiceStreamError("aborted", "PCM transcription aborted"))
            return
        if kind in ("started", "ack"):
            credit = msg.get("credit_bytes")
            if type(credit) is not int or credit < 0:
                raise VoiceStreamError("bad-frame", "Invalid PCM byte credit")
            if kind == "started":
                if self.phase != "starting":
                    raise VoiceStreamError("bad-frame", "Unexpected PCM started")
                self.phase = "recording"
            else:
                count = msg.get("bytes")
                if type(count) is not int or count % 2 or not self.acknowledged <= count <= self.sent:
                    raise VoiceStreamError("bad-frame", "Invalid cumulative PCM acknowledgement")
                self.acknowledged = count
                if self.queue and self.queue[-1]["type"] == "ack":
                    self.queue.pop()
                self.queue.append(msg)
            self.credit = min(credit, 6400)
            self.notify()
            return
        if kind == "transcript.delta" and self.phase == "aborting":
            return
        if (kind not in ("transcript.delta", "transcript.final") or not self.commit_sent
                or not isinstance(msg.get("text"), str) or not isinstance(msg.get("delta", ""), str)):
            raise VoiceStreamError("bad-frame", "Unexpected PCM transcription event")
        if len(self.queue) >= 64:
            raise VoiceStreamError("overflow", "PCM result consumer fell behind")
        self.queue.append(msg)
        if kind == "transcript.final":
            self.finish()
        else:
            self.notify()

    async def write(self, audio: bytes, send: Callable[[bytes], Awaitable[None]]) -> None:
        if self.phase != "recording" or self.writing or self.short_frame:
            raise RuntimeError("PCM turn cannot accept another frame; await each write")
        if not isinstance(audio, bytes) or not 0 < len(audio) <= 640 or len(audio) % 2:
            raise ValueError("PCM frames must contain 1–320 complete S16LE samples")
        if self.sent + len(audio) > 120 * 16000 * 2:
            raise ValueError("PCM turn exceeds 120 seconds")
        self.writing = True
        try:
            await self.until(lambda: self.phase != "recording" or self.sent + len(audio) <= self.acknowledged + self.credit)
            if self.phase != "recording":
                raise RuntimeError("PCM turn is no longer recording")
            self.sent += len(audio)
            self.short_frame = len(audio) < 640
            await send(audio)
        finally:
            self.writing = False

    async def events(self) -> AsyncIterator[dict[str, Any]]:
        if self.reading:
            raise RuntimeError("Only one PCM event reader is allowed per turn")
        self.reading = True
        try:
            while True:
                await self.until(lambda: bool(self.queue) or self.phase == "ended")
                if not self.queue:
                    return
                event = self.queue.pop(0)
                yield event
                if event["type"] == "transcript.final":
                    return
        finally:
            self.reading = False
