import httpx
import pytest

from hypercli.http import HTTPClient


@pytest.mark.parametrize(
    "method,options,attempts",
    [
        ("post", {}, 1),
        ("post_bytes", {}, 1),
        ("patch", {}, 1),
        ("delete", {}, 1),
        ("get", {}, 3),
        ("post", {"retries": 2}, 2),
    ],
)
def test_response_lost_after_acceptance(monkeypatch, method, options, attempts):
    accepted = []

    def lose_response(self, request, **kwargs):
        accepted.append(request.method)
        raise httpx.ReadTimeout("response lost after acceptance")

    monkeypatch.setattr(httpx.Client, "send", lose_response)
    monkeypatch.setattr("hypercli.http.time.sleep", lambda _: None)
    http = HTTPClient("https://unit.invalid", "synthetic")
    try:
        with pytest.raises(httpx.ReadTimeout, match="response lost after acceptance"):
            getattr(http, method)("/resource", **options)
        assert len(accepted) == attempts
    finally:
        http.close()
