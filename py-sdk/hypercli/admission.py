"""Admission tickets for Director's job client sockets.

Every socket dial first asks the API for a short-lived ticket and presents it
to Director as ``Sec-WebSocket-Protocol: job-ticket, <ticket>``; the ticket
never goes in a URL. A deployment that issues no ticket yet (the endpoint is
missing or answers 503, or the account cannot mint one) is dialed with the
legacy ``job_key`` exactly as before, and so is a ticketed dial that Director
refuses at the handshake (a Director that predates tickets or lacks its keys
answers 403): that dial is retried once by ``job_key``. Either way, Backend
and Director can be rolled in any order.
"""
from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from websockets.exceptions import InvalidHandshake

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


def allows_plain_ws(base_url: str) -> bool:
    """Only a client explicitly configured with a plain-http (or ws://) base may send a
    ticket over plaintext ws://; every other client keeps the ticket on TLS."""
    return base_url.strip().lower().startswith(("http://", "ws://"))


def legacy_target(
    jobs,
    job_id: str,
    *,
    legacy_url: Callable[[str], str],
    job_key: str = "",
) -> SocketTarget | None:
    """The legacy ``job_key`` dial, or None when the job has no key to dial with."""
    if not job_key:
        job_key = jobs.get(job_id).job_key
    return SocketTarget(legacy_url(job_key), (), job_key) if job_key else None


def socket_target(
    jobs,
    job_id: str,
    purpose: str,
    *,
    ticket_url: Callable[[], str],
    legacy_url: Callable[[str], str],
    shell: str | None = None,
    job_key: str = "",
    plain_http: bool = False,
) -> SocketTarget:
    """Where to dial ``purpose`` on ``job_id``: by admission ticket when the API issues one.

    ``ticket_url`` builds the ticketed URL for a response that carries no usable
    ``ws_url``; a ``ws://`` one is usable only for a client configured for plain
    http (``plain_http``). ``legacy_url`` builds the ``job_key`` URL exactly as
    dialed before. ``job_key`` is a key the caller already holds; otherwise it
    is fetched from the job.
    """
    ticket = _mint(jobs, job_id, purpose, shell)
    if ticket is not None:
        url = ticket.ws_url if _carries_the_ticket(ticket.ws_url, plain_http) else ticket_url()
        return SocketTarget(url, (TICKET_PROTOCOL, ticket.ticket))
    legacy = legacy_target(jobs, job_id, legacy_url=legacy_url, job_key=job_key)
    return legacy or SocketTarget(legacy_url(""), (), "")


async def dial(
    target: SocketTarget,
    connect: Callable[[SocketTarget], Awaitable[Any]],
    *,
    jobs,
    job_id: str,
    purpose: str,
    legacy_url: Callable[[str], str],
    job_key: str = "",
) -> Any:
    """Open ``target``; a ticketed dial refused at the handshake is retried once by ``job_key``.

    Director answers a refused upgrade with HTTP 403, so a client cannot tell
    why a ticket was refused. The legacy ``job_key`` still admits while it is
    issued, so exactly one fallback dial covers a Director that predates
    tickets or lacks its keys; whatever refuses the key too is then raised.
    """
    try:
        return await connect(target)
    except InvalidHandshake:
        if not target.subprotocols:
            raise
        fallback = legacy_target(jobs, job_id, legacy_url=legacy_url, job_key=job_key)
        if fallback is None:
            raise
        logger.warning(
            "Admission ticket dial for job %s (%s) was refused at the handshake; "
            "retrying once with the legacy job_key",
            job_id, purpose,
        )
        return await connect(fallback)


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


def _carries_the_ticket(url, plain_http: bool) -> bool:
    """A WebSocket URL the API named, minus plaintext ws:// unless this client is
    configured for plain http: a ticket never rides an unencrypted socket otherwise."""
    parsed = urlsplit(url if isinstance(url, str) else "")
    if parsed.scheme not in ("ws", "wss") or not parsed.netloc:
        return False
    return parsed.scheme == "wss" or plain_http
