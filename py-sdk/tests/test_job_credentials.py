import sys
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from hypercli.job.base import BaseJob
from hypercli.job.comfyui import ComfyUIJob
from hypercli.job.gradio import GradioJob


@pytest.mark.parametrize("wrapper", [BaseJob, ComfyUIJob, GradioJob])
def test_workload_credentials(monkeypatch, wrapper):
    seen = []

    def send(self, request, **kwargs):
        seen.append((str(request.url), request.headers.get("authorization")))
        return httpx.Response(200, request=request, json={})

    monkeypatch.setattr(httpx.Client, "send", send)
    gradio = Mock()
    monkeypatch.setitem(sys.modules, "gradio_client", SimpleNamespace(Client=gradio))
    mint = Mock(return_value="job-token")
    client = SimpleNamespace(_api_key="account", jobs=SimpleNamespace(token=mint))
    job = SimpleNamespace(job_id="id", hostname="worker.test", state="running")
    worker = wrapper(client, job)

    def check(url, bearer=None):
        assert worker.check_health()
        assert seen.pop() == (url + worker.HEALTH_ENDPOINT, bearer)
        if wrapper is ComfyUIJob:
            worker.get_object_info(refresh=True)
            assert seen.pop() == (url + "/object_info", bearer)
        elif wrapper is GradioJob:
            worker.connect()
            gradio.assert_called_with(url, headers={"Authorization": bearer} if bearer else {})

    if wrapper is BaseJob:
        check("http://worker.test")
        mint.assert_not_called()
        return
    direct = "http://worker.test:" + ("8188" if wrapper is ComfyUIJob else "7860")
    check(direct)
    worker.use_auth = True
    check(direct)
    worker.use_auth = False
    worker.use_lb = True
    check("https://worker.test")
    mint.assert_not_called()
    worker.use_auth = True
    check("https://worker.test", "Bearer job-token")
    worker.use_lb = False
    check(direct)
    mint.assert_called_once_with("id")


@pytest.mark.parametrize("scheme", ["https", "HTTPS", "HtTpS", "http", "HtTp"])
def test_download_credentials_follow_url_scheme(monkeypatch, tmp_path, scheme):
    seen = []

    def send(self, request, **kwargs):
        seen.append((request.url.scheme, request.headers.get("authorization")))
        return httpx.Response(200, request=request, content=b"fixture")

    monkeypatch.setattr(httpx.Client, "send", send)
    mint = Mock(return_value="job-token")
    client = SimpleNamespace(_api_key="account", jobs=SimpleNamespace(token=mint))
    job = SimpleNamespace(job_id="id", hostname="worker.test")
    worker = ComfyUIJob(client, job, use_lb=True, use_auth=True)
    worker._base_url = f"{scheme}://worker.test"
    worker.download_output("fixture.png", output_dir=tmp_path)
    secure = scheme.lower() == "https"
    assert seen == [(scheme.lower(), "Bearer job-token" if secure else None)]
    assert mint.call_count == int(secure)
