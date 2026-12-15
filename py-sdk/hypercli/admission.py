"""Admission tickets for Director's job client sockets.

Every socket dial first asks the API for a short-lived ticket and presents it
to Director as ``Sec-WebSocket-Protocol: job-ticket, <ticket>``; the ticket
never goes in a URL. A deployment that issues no ticket yet (the endpoint is
missing or answers 503, or the account cannot mint one) is dialed with the
legacy ``job_key`` exactly as before.
"""
from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import urlsplit

from .http import APIError

logger = logging.getLogger(__name__)

TICKET_PROTOCOL = "job-ticket"


@dataclass
class JobTicket:
    """Short-lived admission ticket for one job client socket"""
    job_id: str
    ticket: str
    expires_at: str | None
    ws_url: str | None

    @classmethod
    def from_dict(cls, data) -> JobTicket:
        data = data if isinstance(data, dict) else {}
        return cls(
            job_id=str(data.get("job_id") or ""),
            ticket=str(data.get("ticket") or ""),
            expires_at=data.get("expires_at"),
            ws_url=data.get("ws_url"),
        )


@dataclass(frozen=True)
class SocketTarget:
    """Where and how to dial one job client socket"""
    url: str
    subprotocols: tuple[str, ...] = ()  # ("job-ticket", <ticket>); empty for the legacy job_key
    job_key: str = ""                   # the legacy key the URL carries, when it does


def connect_kwargs(target: SocketTarget) -> dict:
    """``subprotocols=`` only when a ticket is presented, so a legacy dial is unchanged."""
    return {"subprotocols": list(target.subprotocols)} if target.subprotocols else {}


def socket_target(
    jobs,
    job_id: str,
    purpose: str,
    *,
    ticket_url: Callable[[str], str],
    legacy_url: Callable[[str], str],
    shell: str | None = None,
    job_key: str = "",
) -> SocketTarget:
    """Where to dial ``purpose`` on ``job_id``: by admission ticket when the API issues one.

    ``ticket_url`` builds the ticketed URL for a response that carries no usable
    ``ws_url``. ``legacy_url`` builds the ``job_key`` URL exactly as dialed
    before. ``job_key`` is a key the caller already holds; otherwise it is
    fetched from the job.
    """
    ticket = _mint(jobs, job_id, purpose, shell)
    if ticket is not None:
        url = ticket.ws_url if _is_websocket_url(ticket.ws_url) else ticket_url()
        return SocketTarget(url, (TICKET_PROTOCOL, ticket.ticket))
    if not job_key:
        job_key = jobs.get(job_id).job_key
    return SocketTarget(legacy_url(job_key), (), job_key)


def _mint(jobs, job_id: str, purpose: str, shell: str | None) -> JobTicket | None:
    try:
        ticket = jobs.ticket(job_id, purpose, shell=shell)
    except APIError as exc:
        # Expected while a deployment does not issue tickets yet, or for an
        # account that cannot mint one: the job_key still admits. The status is
        # logged; no credential is.
        logger.info("Admission ticket unavailable for job %s (%s): HTTP %s", job_id, purpose, exc.status_code)
        return None
    return ticket if ticket.ticket else None


def _is_websocket_url(url) -> bool:
    parsed = urlsplit(url if isinstance(url, str) else "")
    return parsed.scheme in ("ws", "wss") and bool(parsed.netloc)
