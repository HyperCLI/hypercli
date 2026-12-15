"""vLLM job helpers: live metrics fetch and counter totals over jobs.exec."""
from __future__ import annotations

import math
import re
from dataclasses import dataclass
from datetime import datetime, timezone

from .base import BaseJob

# Byte-identical to ts-sdk/src/job/gpu.ts:550 (the exact script the live job runs).
VLLM_METRICS_SCRIPT = (
    "import sys, urllib.request; "
    "sys.stdout.write(urllib.request.urlopen(sys.argv[1], timeout=10).read().decode('utf-8'))"
)

# The platform pin: vLLM serves Prometheus text on port 8000 inside the job.
DEFAULT_VLLM_PORT = 8000

# Exactly the six counter families totals() reports.
TOTALS_NAMES = (
    "vllm:prompt_tokens_total",
    "vllm:generation_tokens_total",
    "vllm:request_success_total",
    "vllm:num_preemptions_total",
    "vllm:prefix_cache_queries_total",
    "vllm:prefix_cache_hits_total",
)

# Name characters are letters, underscore, or colon (ts gpu.ts:474, 509).
_NAME = re.compile(r"[a-zA-Z_:][a-zA-Z0-9_:-]*")
_LABEL_NAME = re.compile(r"[a-zA-Z_][a-zA-Z0-9_]*")
# (name) (labels)? (value) (timestamp)? — the ts gpu.ts:509 shape.
_SAMPLE = re.compile(
    r"^([a-zA-Z_:][a-zA-Z0-9_:-]*)(?:\{(.*)\})?\s+(\S+)(?:\s+(\S+))?$"
)


def _now_iso_z() -> str:
    """The aware-UTC ISO-8601 timestamp minted at fetch completion.

    Mirrors stats/app/snapshot.py:11-18 exactly. The upstream
    payload carries no fetch timestamp to copy; naive
    utcnow() is never used.
    """
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


@dataclass
class VllmStats:
    """Sparse vLLM observations; absence never means zero (ts precedent)."""

    model: str
    running: int | None = None
    waiting: int | None = None
    kv_cache_usage_percent: float | None = None
    prompt_tokens: int | None = None
    generation_tokens: int | None = None
    successful_requests: int | None = None


@dataclass
class VllmTotals:
    """Cumulative vLLM counters, whole numbers only (rs precedent gpu.rs:714-719)."""

    prompt_tokens_total: int
    generation_tokens_total: int
    request_success_total: int
    num_preemptions_total: int
    prefix_cache_queries_total: int
    prefix_cache_hits_total: int
    fetched_at: str


class _PrometheusSample:
    """One HELP/TYPE/value line (ts gpu.ts:508-515)."""

    __slots__ = ("name", "labels", "value")

    def __init__(self, name: str, labels: dict[str, str], value: float):
        self.name = name
        self.labels = labels
        self.value = value


def _parse_labels(input: str) -> dict[str, str] | None:
    """Parse one Prometheus label block (ts gpu.ts:469-506).

    Only \\n, \\\\, and \" escapes are accepted inside quoted
    values; anything else makes the whole block unparseable.
    """
    labels: dict[str, str] = {}
    rest = input.strip()
    if not rest:
        return labels
    while True:
        rest = rest.lstrip()
        name = _LABEL_NAME.match(rest)
        if name is None:
            return None
        rest = rest[name.end():].lstrip()
        if not rest.startswith("="):
            return None
        rest = rest[1:].lstrip()
        if not rest.startswith('"'):
            return None
        rest = rest[1:]
        value = ""
        closed = False
        while rest:
            character = rest[0]
            rest = rest[1:]
            if character == '"':
                closed = True
                break
            if character == "\\":
                if not rest:
                    return None
                escaped = rest[0]
                rest = rest[1:]
                if escaped == "n":
                    value += "\n"
                elif escaped in ("\\", '"'):
                    value += escaped
                else:
                    return None
            else:
                value += character
        if not closed:
            return None
        labels[name.group(0)] = value
        rest = rest.lstrip()
        if not rest:
            return labels
        if not rest.startswith(","):
            return None
        rest = rest[1:]


def _parse_sample(line: str) -> _PrometheusSample | None:
    match = _SAMPLE.match(line.strip())
    if match is None:
        return None
    value_text = match.group(3)
    try:
        value = float(value_text)
    except ValueError:
        return None
    if not math.isfinite(value):
        return None
    labels = _parse_labels(match.group(2) or "")
    if labels is None:
        return None
    return _PrometheusSample(match.group(1), labels, value)


def _parse_samples(raw: str) -> list[_PrometheusSample]:
    """Parse every sample line, skipping HELP/TYPE comments (ts gpu.ts:530-532)."""
    return [
        sample
        for line in raw.splitlines()
        if (sample := _parse_sample(line)) is not None
    ]


def _select_model(samples: list[_PrometheusSample], model: str) -> list[_PrometheusSample]:
    """Keep only exact-model observations (ts gpu.ts:530-532)."""
    if not model:
        return []
    return [s for s in samples if s.labels.get("model_name") == model]


def _one_metric(samples: list[_PrometheusSample], name: str) -> float | None:
    """All same-name samples must agree, else error; absence reads as None (gpu.ts:517-524)."""
    matching = [s for s in samples if s.name == name]
    if not matching:
        return None
    first = matching[0].value
    if any(s.value != first for s in matching):
        raise ValueError(f"{name} has multiple different values for the selected model")
    return first


def _whole_or_none(value: float | None) -> int | None:
    """Whole floats become ints; anything else stays absent (rs gpu.rs:714-719)."""
    if value is None or value < 0 or value != int(value):
        return None
    return int(value)


def _percent_or_none(fraction: float | None) -> float | None:
    """Fractions become percentages; anything else stays absent."""
    return None if fraction is None else fraction * 100


def parse_vllm_stats(raw: str, model: str) -> VllmStats:
    """Parse only exact vLLM metrics for model, preserving absence rather
    than manufacturing zero (ts gpu.ts:526-548 precedent)."""
    if not isinstance(raw, str):
        raise TypeError("raw vLLM metrics must be a string")
    model = model.strip()
    if not model:
        raise ValueError("model must be a nonblank string")
    selected = _select_model(_parse_samples(raw), model)
    return VllmStats(
        model=model,
        running=_whole_or_none(_one_metric(selected, "vllm:num_requests_running")),
        waiting=_whole_or_none(_one_metric(selected, "vllm:num_requests_waiting")),
        kv_cache_usage_percent=_percent_or_none(_one_metric(selected, "vllm:kv_cache_usage_perc")),
        prompt_tokens=_whole_or_none(_sum_metric(selected, "vllm:prompt_tokens_total")),
        generation_tokens=_whole_or_none(_sum_metric(selected, "vllm:generation_tokens_total")),
        successful_requests=_whole_or_none(_sum_metric(selected, "vllm:request_success_total")),
    )


def parse_vllm_totals(raw: str) -> VllmTotals:
    """Parse exactly the six counter families, summing label variants (rs gpu.rs:741-754 precedent)."""
    if not isinstance(raw, str):
        raise TypeError("raw vLLM metrics must be a string")
    samples = _parse_samples(raw)
    totals = VllmTotals(
        prompt_tokens_total=_whole_or_none(_sum_metric(samples, "vllm:prompt_tokens_total")),
        generation_tokens_total=_whole_or_none(_sum_metric(samples, "vllm:generation_tokens_total")),
        request_success_total=_whole_or_none(_sum_metric(samples, "vllm:request_success_total")),
        num_preemptions_total=_whole_or_none(_sum_metric(samples, "vllm:num_preemptions_total")),
        prefix_cache_queries_total=_whole_or_none(_sum_metric(samples, "vllm:prefix_cache_queries_total")),
        prefix_cache_hits_total=_whole_or_none(_sum_metric(samples, "vllm:prefix_cache_hits_total")),
        fetched_at="",
    )
    totals.fetched_at = _now_iso_z()
    return totals


class VllmJob(BaseJob):
    """Fetch and parse vLLM's own /metrics surface through jobs.exec.

    The exec runs INSIDE the job against 127.0.0.1, so no credentials
    ever enter this module (ts gpu.ts:552-612 precedent).
    """

    def __init__(
        self,
        client,
        job,
        model: str,
        served_name: str = "",
        port: int = DEFAULT_VLLM_PORT,
    ):
        super().__init__(client, job)
        if not isinstance(model, str) or not model.strip():
            raise ValueError("model must be a nonblank string")
        self.model = model.strip()
        self.served_name = (served_name or self.model).strip()
        self.port = port

    def raw_metrics(self, timeout: int = 30) -> str:
        """Fetch the raw Prometheus text from the job's own metrics endpoint."""
        result = self.client.jobs.exec(
            self.job_id,
            [
                "python3",
                "-c",
                VLLM_METRICS_SCRIPT,
                f"http://127.0.0.1:{self.port}/metrics",
            ],
            timeout,
        )
        if result.exit_code != 0:
            raise RuntimeError(
                f"vLLM metrics exec exited {result.exit_code}: {result.stderr.strip()}"
            )
        return result.stdout

    def parse_stats(self, raw: str) -> VllmStats:
        """Parse already-fetched text; no timestamp is minted here."""
        return parse_vllm_stats(raw, self.served_name)

    def stats(self) -> VllmStats:
        """Fetch, parse, and stamp with the client-side fetch time."""
        stats = self.parse_stats(self.raw_metrics())
        stats.fetched_at = _now_iso_z()
        return stats

    def totals(self) -> VllmTotals:
        """Fetch and total the six counter families, stamped with the fetch time."""
        totals = parse_vllm_totals(self.raw_metrics())
        totals.fetched_at = _now_iso_z()
        return totals
