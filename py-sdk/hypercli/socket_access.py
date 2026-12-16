"""Bearer dialing for Director's job client sockets.

The credential is the client's own API key (an account JWT works exactly the
same way), carried as ``?token=`` on the socket URL. Director verifies it
locally and asks Backend one check call; there is no mint round-trip, no
ticket and no job_key.

The credential never rides plaintext ``ws://`` unless the client is
explicitly configured with a plain-http base.
"""
from __future__ import annotations

import logging
from urllib.parse import quote, urlencode, urlsplit

import websockets
from websockets.exceptions import ConnectionClosed, WebSocketException

from .http import HTTPClient

# websockets DEBUG traces include the entire request target, including ?token=.
_socket_logger = logging.getLogger(f"{__name__}.transport")
_socket_logger.setLevel(logging.INFO)


def allows_plain_ws(base_url: str) -> bool:
    """Only a client explicitly configured with a plain-http base may
    send the bearer credential over plaintext ws://; every other client keeps
    it on TLS."""
    return (base_url or "").strip().lower().startswith("http://")


def bearer_socket_url(ws_base: str, path: str, credential: str, *, api_base: str) -> str:
    """The socket URL with the bearer credential as ``?token=``.

    ``path`` may already carry a query (``?shell=…``, ``?interval=…``); the
    credential is appended correctly either way. Raises when the base is
    plaintext ws:// and the client is not configured for plain http.
    """
    if not isinstance(credential, str) or not credential.strip():
        raise ValueError("a bearer credential is required to dial a job client socket")
    if (ws_base or "").lower().startswith("ws://") and not allows_plain_ws(api_base):
        raise ValueError("refusing to send the bearer credential over plaintext ws://")
    separator = "&" if "?" in path else "?"
    return f"{ws_base}{path}{separator}token={quote(credential, safe='')}"


async def connect_job_socket(
    http: HTTPClient, route: str, job_id: str, *, query: dict | None = None, **options
):
    """Build and dial a Director target from one product HTTP client."""
    base = urlsplit(http.base_url)
    if (base.scheme not in ("http", "https") or not base.hostname or base.username is not None
            or base.query or base.fragment):
        raise ValueError("invalid job socket API base")
    ws_base = base._replace(
        scheme="ws" if base.scheme == "http" else "wss",
        path=base.path.rstrip("/").removesuffix("/api"),
    ).geturl()
    path = f"{route}/{quote(job_id, safe='')}"
    if query:
        path += "?" + urlencode(query, quote_via=quote)
    url = bearer_socket_url(ws_base, path, http.api_key, api_base=http.base_url)
    try:
        return await websockets.connect(url, logger=_socket_logger, **options)
    except ConnectionClosed as exc:
        reason = f"close code {exc.rcvd.code if exc.rcvd else 1006}"
    except TimeoutError:
        raise TimeoutError("job socket connection timed out") from None
    except ConnectionRefusedError:
        raise ConnectionRefusedError("job socket connection refused") from None
    except (WebSocketException, OSError, EOFError, ValueError, RuntimeError) as exc:
        # URI and handshake exceptions may include the full bearer URL.
        status = getattr(getattr(exc, "response", None), "status_code", None)
        if status is None:
            status = getattr(exc, "status_code", None)
        reason = f"HTTP {status}" if isinstance(status, int) else type(exc).__name__
    raise RuntimeError(f"job socket connection failed ({reason})")


def socket_diagnostic(message: str, credential: str | None, fallback: str) -> str:
    """Keep useful peer diagnostics unless they echo a bearer or dial URL."""
    if credential and (credential in message or quote(credential, safe="") in message):
        return fallback
    if "token=" in message.lower() or "bearer " in message.lower():
        return fallback
    return message
