"""Cumulative counters from a single job-local vLLM scrape."""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .jobs import Jobs


@dataclass(frozen=True)
class VllmTotals:
    model: str
    fetched_at: str
    prompt_tokens: int | None = None
    generation_tokens: int | None = None
    successful_requests: int | None = None
    preemptions: int | None = None
    prefix_cache_queries: int | None = None
    prefix_cache_hits: int | None = None


_FAMILIES = {
    "prompt_tokens": ("vllm:prompt_tokens_total",),
    "generation_tokens": ("vllm:generation_tokens_total",),
    "successful_requests": ("vllm:request_success_total",),
    "preemptions": ("vllm:num_preemptions_total", "vllm:num_preemptions"),
    "prefix_cache_queries": ("vllm:prefix_cache_queries_total", "vllm:prefix_cache_queries"),
    "prefix_cache_hits": ("vllm:prefix_cache_hits_total", "vllm:prefix_cache_hits"),
}
_NAMES = {name for family in _FAMILIES.values() for name in family}
_SAMPLE = re.compile(
    r"(\S+?)\{(.*)\}\s+([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?:\s+[+-]?\d+)?",
    re.ASCII,
)
_LABEL = re.compile(r'\s*([a-zA-Z_][a-zA-Z_0-9]*)\s*=\s*"((?:[^"\\]|\\["\\n])*)"\s*(?:,|$)')
_FETCH_SCRIPT = (
    "import sys, urllib.request; "
    "sys.stdout.write(urllib.request.urlopen(sys.argv[1], timeout=10).read().decode('utf-8'))"
)

# Bound decimal-to-integer work independently of the spelling (literal or
# exponent). This matches CPython's default limit for decimal integer strings.
_MAX_EXPANDED_DIGITS = 4300


def _counter(text: str) -> int | None:
    mantissa, _, exponent = text.lower().partition("e")
    if not re.search("[1-9]", mantissa):
        return 0
    if mantissa.startswith("-"):
        return None
    try:
        value = Decimal(text)
    except InvalidOperation as error:
        # A nonzero mantissa with an exponent outside Decimal's entire range.
        if exponent.startswith("-"):
            return None
        raise OverflowError("vLLM counter exponent exceeds supported range") from error
    if value != value.to_integral_value():
        return None
    if value.adjusted() >= _MAX_EXPANDED_DIGITS:
        raise OverflowError("vLLM counter exceeds decimal expansion limit")
    return int(value)


def _labels(text: str) -> dict[str, str] | None:
    labels = {}
    pos = 0
    while pos < len(text):
        match = _LABEL.match(text, pos)
        if not match or match[1] in labels:
            return None
        labels[match[1]] = re.sub(
            r'\\(["\\n])', lambda m: "\n" if m[1] == "n" else m[1], match[2]
        )
        pos = match.end()
    return labels


def fetch_vllm_totals(jobs: Jobs, job_id: str, model: str, port: int, timeout: int) -> VllmTotals:
    if not isinstance(model, str) or not model.strip():
        raise ValueError("model must be a nonblank string")
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise ValueError("port must be an integer from 1 through 65535")
    endpoint = f"http://127.0.0.1:{port}/metrics"
    result = jobs.exec(job_id, ["python3", "-c", _FETCH_SCRIPT, endpoint], timeout)
    if type(result.exit_code) is not int:
        raise RuntimeError("vLLM metrics exec returned a non-integer exit_code")
    if result.exit_code != 0:
        raise RuntimeError(f"vLLM metrics exec exited {result.exit_code}: {result.stderr.strip()}")
    fetched_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    series: dict[str, dict[tuple, int]] = {}
    for line in result.stdout.split("\n"):
        row = _SAMPLE.fullmatch(line.strip())
        if not row or row[1] not in _NAMES:
            continue
        labels = _labels(row[2])
        if not labels or labels.get("model_name") != model:
            continue
        count = _counter(row[3])
        if count is None:
            continue
        key = tuple(sorted(labels.items()))
        values = series.setdefault(row[1], {})
        if key in values and values[key] != count:
            raise ValueError(f"conflicting samples for {row[1]}")
        values[key] = count
    totals = {}
    for field, names in _FAMILIES.items():
        observed = {}
        for name in reversed(names):
            observed.update(series.get(name, {}))
        if observed:
            totals[field] = sum(observed.values())
    return VllmTotals(model, fetched_at, **totals)
