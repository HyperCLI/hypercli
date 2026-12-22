import httpx
import pytest

from hypercli import APIError, AgentAvatarAudio, Deployments
from hypercli.http import HTTPClient


@pytest.fixture
def api():
    return Deployments(HTTPClient("https://product.invalid", "other"),
                       api_key="owner-secret", api_base="https://gateway.invalid/prefix/agents")


def test_avatar_audio(api, monkeypatch):
    uploaded: AgentAvatarAudio = {"id": "a", "avatar_audio_url": "https://cdn.invalid/a", "s3_key": "key"}
    replies = [{**uploaded, "s3_key": None}, uploaded, {"id": "a", "avatar_audio_url": None, "s3_key": None}]
    calls = []

    def send(self, request, **kwargs):
        assert not self.follow_redirects
        assert str(request.url) == "https://gateway.invalid/prefix/agents/deployments/a/avatar-audio"
        assert request.headers["authorization"] == "Bearer owner-secret"
        calls.append((request.method, request.content, request.headers.get("content-type")))
        return httpx.Response(200, json=replies[len(calls) - 1], request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    assert api.get_avatar_audio("a") == replies[0]
    assert api.upload_avatar_audio("a", b"\x00\xff", content_type="audio/webm") == replies[1]
    assert api.delete_avatar_audio("a") == replies[2]
    assert calls == [("GET", b"", None), ("POST", b"\x00\xff", "audio/webm"), ("DELETE", b"", None)]


@pytest.mark.parametrize("status", [307, 404, 409, 413, 415, 503])
def test_avatar_audio_errors(api, monkeypatch, status, caplog):
    calls = []

    def send(self, request, **kwargs):
        calls.append(request)
        return httpx.Response(status, json={"detail": "private-message"}, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    with pytest.raises(APIError) as error:
        api.upload_avatar_audio("a", b"private-audio", content_type="audio/wav")
    assert error.value.status_code == status
    assert len(calls) == 1
    assert "private" not in caplog.text


def test_avatar_audio_missing_fields_and_uncertain_writes(api, monkeypatch):
    calls = []

    def send(self, request, **kwargs):
        calls.append(request.method)
        if request.method == "GET":
            return httpx.Response(200, json={"id": "a"}, request=request)
        raise httpx.ReadTimeout("uncertain")

    monkeypatch.setattr(httpx.Client, "send", send)
    with pytest.raises(ValueError):
        api.get_avatar_audio("a")
    with pytest.raises(httpx.ReadTimeout):
        api.upload_avatar_audio("a", b"audio", content_type="audio/wav")
    with pytest.raises(httpx.ReadTimeout):
        api.delete_avatar_audio("a")
    assert calls == ["GET", "POST", "DELETE"]
