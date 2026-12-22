from email import policy
from email.parser import BytesParser
from pathlib import Path

import httpx
import pytest

import hypercli
from hypercli import HyperCLI
from hypercli.http import APIError
from hypercli.voice import VoiceAPI


class DummyVoiceHTTP:
    def __init__(self):
        self.calls = []

    def post_bytes(self, path, json=None, timeout=None):
        self.calls.append((path, json, timeout))
        return b"audio-bytes"


def test_voice_clone_posts_to_agents_voice_prefix():
    http = DummyVoiceHTTP()
    voice = VoiceAPI(http)

    audio = voice.clone("hello", ref_audio=b"ref", language="english", response_format="wav")

    assert audio == b"audio-bytes"
    assert http.calls == [
        (
            "/voice/clone",
            {
                "text": "hello",
                "ref_audio_base64": "cmVm",
                "x_vector_only": True,
                "language": "english",
                "response_format": "wav",
            },
            VoiceAPI.DEFAULT_TIMEOUT,
        )
    ]


def test_hypercli_voice_uses_derived_agents_base(monkeypatch):
    calls = []

    def fake_request(method, url, headers=None, timeout=30.0, **kwargs):
        calls.append((method, url, kwargs.get("json")))
        return httpx.Response(
            200,
            content=b"audio-bytes",
            request=httpx.Request(method.upper(), url),
        )

    monkeypatch.setattr("hypercli.http.request_with_retry", fake_request)

    client = HyperCLI(api_key="hyper_api_test", api_url="https://api.dev.hypercli.com")
    audio = client.voice.clone("hello", ref_audio=b"ref")

    assert audio == b"audio-bytes"
    assert calls == [
        (
            "post",
            "https://api.dev.hypercli.com/agents/voice/clone",
            {
                "text": "hello",
                "ref_audio_base64": "cmVm",
                "x_vector_only": True,
                "language": "auto",
                "response_format": "mp3",
            },
        )
    ]


def test_voice_clone_base64_encodes_reference(tmp_path: Path):
    ref = tmp_path / "ref.wav"
    ref.write_bytes(b"reference-audio")

    http = DummyVoiceHTTP()
    voice = VoiceAPI(http)

    audio = voice.clone("clone me", ref_audio=ref, response_format="wav")

    assert audio == b"audio-bytes"
    path, payload, timeout = http.calls[0]
    assert path == "/voice/clone"
    assert payload["text"] == "clone me"
    assert payload["response_format"] == "wav"
    assert payload["ref_audio_base64"] == "cmVmZXJlbmNlLWF1ZGlv"
    assert timeout == VoiceAPI.DEFAULT_TIMEOUT


def test_voice_has_only_clone_synthesis_methods():
    assert all(not hasattr(VoiceAPI, name) for name in ("tts", "design", "tts_stream", "design_stream"))


def test_voice_timeout_uses_env_default(monkeypatch):
    monkeypatch.setenv("HYPER_VOICE_TIMEOUT_SECONDS", "720")

    http = DummyVoiceHTTP()
    voice = VoiceAPI(http)

    voice.clone("hello", ref_audio=b"ref")

    assert http.calls[0][2] == 720.0


@pytest.fixture
def transcription(monkeypatch):
    requests = []

    def respond(response):
        def handle_request(self, request):
            requests.append(request)
            if isinstance(response, Exception):
                raise response
            return response

        monkeypatch.setattr(httpx.HTTPTransport, "handle_request", handle_request)
        return HyperCLI(api_key="test-product", agent_api_key="test-agent",
                        api_url="https://api.dev.hypercli.com").voice

    return respond, requests


def multipart(request):
    header = f"Content-Type: {request.headers['content-type']}\r\n\r\n".encode()
    message = BytesParser(policy=policy.default).parsebytes(header + request.read())
    return {part.get_param("name", header="content-disposition"): part
            for part in message.iter_parts()}


def test_transcribe_multipart_and_metadata(transcription):
    respond, requests = transcription
    voice = respond(httpx.Response(200, json={"text": "words", "segments": [{"id": 1}]}))
    result = voice.transcribe(b"\x00\xff", filename="clip.wav", content_type="audio/wav",
                              language="en", model="model", prompt="user text",
                              response_format="json", timeout=12)
    assert result == hypercli.TranscriptionResult("words", {"segments": [{"id": 1}]})
    request, = requests
    assert request.method == "POST"
    assert str(request.url) == "https://api.dev.hypercli.com/agents/voice/transcribe"
    assert request.headers["authorization"] == "Bearer test-product"
    assert request.extensions["timeout"]["read"] == 12
    parts = multipart(request)
    file = parts.pop("file")
    assert file.get_filename() == "clip.wav"
    assert file.get_content_type() == "audio/wav"
    assert file.get_payload(decode=True) == b"\x00\xff"
    assert {k: v.get_payload(decode=True) for k, v in parts.items()} == {
        "language": b"en", "model": b"model", "prompt": b"user text", "response_format": b"json",
    }


@pytest.mark.parametrize("mime,body,text", [
    ("Application/JSON; charset=utf-8", b'{"transcript":"fallback"}', "fallback"),
    ("application/json", b'{"text":"","transcript":"ignored"}', ""),
    ("text/plain; charset=utf-8", " été\n".encode(), " été\n"),
    ("text/plain", b"", ""),
])
def test_transcribe_defaults(transcription, monkeypatch, mime, body, text):
    monkeypatch.setenv("HYPER_VOICE_TIMEOUT_SECONDS", "42")
    respond, requests = transcription
    voice = respond(httpx.Response(200, headers={"content-type": mime}, content=body))
    assert voice.transcribe(b"audio").text == text
    request, = requests
    assert request.extensions["timeout"]["read"] == 42
    parts = multipart(request)
    assert list(parts) == ["file"]
    assert parts["file"].get_filename() == "audio"
    assert parts["file"].get_content_type() == "application/octet-stream"


def test_transcribe_file_uses_basename_and_explicit_mime(transcription, monkeypatch):
    respond, requests = transcription
    voice = respond(httpx.Response(200, json={"transcript": "words", "language": "en"}))
    path = Path("private/clip.wav")
    monkeypatch.setattr(Path, "read_bytes", lambda self: b"content" if self == path else b"")
    result = voice.transcribe(path, content_type="audio/custom")
    assert result.text == "words"
    assert result.extra == {"transcript": "words", "language": "en"}
    request, = requests
    file = multipart(request)["file"]
    assert file.get_filename() == "clip.wav"
    assert file.get_content_type() == "audio/custom"
    assert file.get_payload(decode=True) == b"content"


def test_transcribe_rejects_multipart_header_injection(transcription):
    respond, requests = transcription
    voice = respond(httpx.Response(200, json={"text": ""}))
    with pytest.raises(ValueError, match="Invalid audio content type"):
        voice.transcribe(b"audio", content_type="audio/wav\r\nX-Extra: field")
    assert not requests


@pytest.mark.parametrize("mime,body", [
    ("application/json", body) for body in
    (b"{", b"[]", b"{}", b'{"text":null}', b'{"transcript":42}', b'{"text":false}')
] + [("text/plain", b"\xff"), ("text/html", b"error")])
def test_transcribe_rejects_malformed_success(transcription, mime, body):
    respond, _ = transcription
    voice = respond(httpx.Response(200, headers={"content-type": mime}, content=body))
    with pytest.raises(ValueError, match="Invalid transcription response"):
        voice.transcribe(b"audio")


@pytest.mark.parametrize("status", [307, 401, 429, 503])
def test_transcribe_single_safe_failure(transcription, caplog, status):
    respond, requests = transcription
    voice = respond(httpx.Response(status, headers={"location": "https://other.invalid"},
                                   json={"detail": "Bearer test-product"}))
    with pytest.raises(APIError) as error:
        voice.transcribe(b"audio")
    assert error.value.status_code == status
    assert len(requests) == 1
    assert "test-product" not in repr(error.value) + caplog.text


def test_transcribe_no_transport_retry(transcription):
    respond, requests = transcription
    voice = respond(httpx.ReadTimeout("timeout"))
    with pytest.raises(httpx.ReadTimeout):
        voice.transcribe(b"audio")
    assert len(requests) == 1
