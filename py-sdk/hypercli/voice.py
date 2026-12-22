from __future__ import annotations

"""Voice API client."""
import base64
import json
import mimetypes
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, AsyncIterator, Literal

from .http import APIError, _retry_after_seconds, request_with_retry

if TYPE_CHECKING:
    from .http import HTTPClient
    from .voice_stream import VoiceChunk, VoiceSession
    from .voice_transcription import VoiceTranscriptionSession


@dataclass
class TranscriptionResult:
    """Transcript text and any additional fields returned by the service."""

    text: str
    extra: dict[str, Any] = field(default_factory=dict)


def _decode_transcription(body: bytes, content_type: str) -> TranscriptionResult:
    mime = content_type.partition(";")[0].strip().lower()
    try:
        content = body.decode("utf-8")
        if mime == "text/plain":
            return TranscriptionResult(content)
        if mime == "application/json":
            data = json.loads(content)
            if isinstance(data, dict):
                text = data.pop("text", data.get("transcript"))
                if isinstance(text, str):
                    return TranscriptionResult(text, data)
    except (UnicodeDecodeError, json.JSONDecodeError):
        pass
    raise ValueError("Invalid transcription response")


def _encode_reference_audio(ref_audio: bytes | str | Path) -> str:
    if isinstance(ref_audio, bytes):
        audio_bytes = ref_audio
    else:
        audio_bytes = Path(ref_audio).read_bytes()
    return base64.b64encode(audio_bytes).decode()


def _default_voice_timeout() -> float:
    raw_value = os.environ.get("HYPER_VOICE_TIMEOUT_SECONDS", "300").strip()
    try:
        return float(raw_value)
    except ValueError:
        return 300.0


def _resolve_voice_timeout(timeout: float | None) -> float:
    if timeout is not None:
        return float(timeout)
    return _default_voice_timeout()


class VoiceAPI:
    """Voice capability API wrapper."""
    DEFAULT_TIMEOUT = 300.0

    def __init__(self, http: "HTTPClient"):
        self._http = http

    def transcribe(
        self,
        audio: bytes | str | Path,
        *,
        filename: str | None = None,
        content_type: str | None = None,
        language: str | None = None,
        model: str | None = None,
        response_format: Literal["json", "text"] | None = None,
        prompt: str | None = None,
        timeout: float | None = None,
    ) -> TranscriptionResult:
        """Transcribe encoded audio bytes or a local file in one multipart POST."""
        if not isinstance(audio, bytes):
            path = Path(audio)
            filename = filename or path.name
            audio = path.read_bytes()
        filename = filename or "audio"
        content_type = content_type or mimetypes.guess_type(filename)[0] or "application/octet-stream"
        if "\r" in content_type or "\n" in content_type:
            raise ValueError("Invalid audio content type")
        fields = {"language": language, "model": model, "response_format": response_format,
                  "prompt": prompt}
        response = request_with_retry(
            "post", f"{self._http.base_url}/voice/transcribe",
            headers={"Authorization": f"Bearer {self._http.api_key}"},
            files={"file": (filename, audio, content_type)},
            data={key: value for key, value in fields.items() if value is not None},
            timeout=_resolve_voice_timeout(timeout), retries=1, follow_redirects=False,
        )
        if not response.is_success:
            # An upstream error can echo credentials or private audio metadata.
            raise APIError(response.status_code, "Voice transcription failed", method="POST",
                           retry_after_seconds=_retry_after_seconds(response))
        return _decode_transcription(response.content, response.headers.get("content-type", ""))

    def clone(
        self,
        text: str,
        *,
        ref_audio: bytes | str | Path,
        ref_text: str | None = None,
        language: str = "auto",
        x_vector_only: bool = True,
        response_format: str = "mp3",
        timeout: float | None = None,
    ) -> bytes:
        payload = {
            "text": text,
            "ref_audio_base64": _encode_reference_audio(ref_audio),
            "language": language,
            "x_vector_only": x_vector_only,
            "response_format": response_format,
        }
        if ref_text is not None:
            payload["ref_text"] = ref_text
        return self._http.post_bytes(
            "/voice/clone",
            json=payload,
            timeout=_resolve_voice_timeout(timeout),
        )

    def connect(self, *, timeout: float | None = None) -> "VoiceSession":
        """Create a streaming VoiceSession (open with 'async with' or open()).

        The session talks to /ws/voice and receives ordered audio chunks
        as the server renders them.
        """
        from .config import get_agents_ws_url_from_product_base
        from .voice_stream import VoiceSession

        ws_url = get_agents_ws_url_from_product_base(self._http.base_url)
        return VoiceSession(
            ws_url,
            self._http.api_key,
            timeout=_resolve_voice_timeout(timeout),
        )

    def connect_microphone(
        self, *, timeout: float | None = None, language: str | None = None,
        model: str | None = None, prompt: str | None = None,
        session_id: str | None = None, agent_id: str | None = None, role: Literal['publisher', 'observer'] | None = None,
        covered_talk: bool = False,
    ) -> "VoiceTranscriptionSession":
        """Open with `async with` to negotiate binary mono S16LE/16 kHz microphone input."""
        from .config import get_agents_ws_url_from_product_base
        from .voice_transcription import VoiceTranscriptionSession

        return VoiceTranscriptionSession(
            get_agents_ws_url_from_product_base(self._http.base_url), self._http.api_key,
            protocol=2, timeout=_resolve_voice_timeout(timeout), language=language, model=model, prompt=prompt,
            session_id=session_id, agent_id=agent_id, role=role, covered_talk=covered_talk,
        )

    async def clone_stream(
        self,
        text: str,
        *,
        ref_audio: bytes | str | Path,
        language: str = "auto",
        x_vector_only: bool = True,
        response_format: str = "pcm",
        timeout: float | None = None,
    ) -> AsyncIterator["VoiceChunk"]:
        """Clone with automatic incremental PCM negotiation by default.

        Older servers may return known-total chunks. Unlike REST clone(), the
        default is no longer MP3; select an encoded response_format for files.
        """
        async with self.connect(timeout=timeout) as session:
            async for chunk in session.speak_clone(
                text,
                ref_audio=ref_audio,
                language=language,
                x_vector_only=x_vector_only,
                response_format=response_format,
                chunks=True,
            ):
                yield chunk
