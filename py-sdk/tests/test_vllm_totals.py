from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock

import pytest

from hypercli import VllmTotals
from hypercli.jobs import ExecResult, Jobs

FIXTURE = Path(__file__).resolve().parents[2] / "tests/fixtures/vllm-totals.prom"
SCRIPT = (
    "import sys, urllib.request; "
    "sys.stdout.write(urllib.request.urlopen(sys.argv[1], timeout=10).read().decode('utf-8'))"
)


def test_job_totals_exec_and_receipt(monkeypatch):
    jobs = Jobs(Mock())
    received = []

    def result(*args):
        received.append(datetime.now(timezone.utc))
        return ExecResult("job-1", FIXTURE.read_text(), "", 0)

    execute = Mock(side_effect=result)
    monkeypatch.setattr(jobs, "exec", execute)
    totals = jobs.vllm_totals("job-1", "alpha", port=8123, timeout=17)
    execute.assert_called_once_with("job-1", ["python3", "-c", SCRIPT, "http://127.0.0.1:8123/metrics"], 17)
    assert totals.fetched_at.endswith("Z")
    assert received[0] <= datetime.fromisoformat(totals.fetched_at.replace("Z", "+00:00")) <= datetime.now(timezone.utc)
    assert totals == VllmTotals("alpha", totals.fetched_at, 200, 7, 7, 0, 22, 5)
    sparse = jobs.vllm_totals("job-1", 'beta"v2')
    assert sparse == VllmTotals('beta"v2', sparse.fetched_at, generation_tokens=0)
    execute.assert_called_with("job-1", ["python3", "-c", SCRIPT, "http://127.0.0.1:8000/metrics"], 30)
    absent = jobs.vllm_totals("job-1", "missing")
    assert absent == VllmTotals("missing", absent.fetched_at)
    with pytest.raises(ValueError, match="conflicting samples"):
        jobs.vllm_totals("job-1", "conflict")


def test_job_totals_errors(monkeypatch):
    jobs = Jobs(Mock())
    execute = Mock(side_effect=[OSError("transport failed"), ExecResult("job-1", "", "unavailable", 2)])
    monkeypatch.setattr(jobs, "exec", execute)
    with pytest.raises(ValueError, match="model"):
        jobs.vllm_totals("job-1", " ")
    for port in (0, 65536, True, 1.5):
        with pytest.raises(ValueError, match="port"):
            jobs.vllm_totals("job-1", "alpha", port=port)
    execute.assert_not_called()
    with pytest.raises(OSError, match="transport failed"):
        jobs.vllm_totals("job-1", "alpha")
    with pytest.raises(RuntimeError, match="vLLM metrics exec exited 2: unavailable"):
        jobs.vllm_totals("job-1", "alpha")
