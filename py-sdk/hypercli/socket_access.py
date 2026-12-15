"""Bearer dialing for Director's job client sockets.

The credential is the client's own API key (an account JWT works exactly the
same way), carried as ``?token=`` on the socket URL. Director verifies it
locally and asks Backend one check call; there is no mint round-trip, no
ticket and no job_key.

The credential never rides plaintext ``ws://`` unless the client is
explicitly configured with a plain-http base.
"""
from __future__ import annotations

from urllib.parse import quote


def allows_plain_ws(base_url: str) -> bool:
    """Only a client explicitly configured with a plain-http (or ws://) base may
    send the bearer credential over plaintext ws://; every other client keeps
    it on TLS."""
    return (base_url or "").strip().lower().startswith(("http://", "ws://"))


def bearer_socket_url(ws_base: str, path: str, credential: str, *, api_base: str) -> str:
    """The socket URL with the bearer credential as ``?token=``.

    ``path`` may already carry a query (``?shell=…``, ``?interval=…``); the
    credential is appended correctly either way. Raises when the base is
    plaintext ws:// and the client is not configured for plain http.
    """
    if not credential:
        raise ValueError("a bearer credential is required to dial a job client socket")
    if (ws_base or "").lower().startswith("ws://") and not allows_plain_ws(api_base):
        raise ValueError("refusing to send the bearer credential over plaintext ws://")
    separator = "&" if "?" in path else "?"
    return f"{ws_base}{path}{separator}token={quote(credential, safe='')}"
