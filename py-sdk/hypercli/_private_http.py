"""Single requests whose peer-controlled diagnostics must stay private."""
import re
import ssl
from contextlib import closing
from http.client import HTTPConnection, HTTPSConnection
from urllib.parse import SplitResult, unquote, urlsplit


def checked_base(raw: str) -> SplitResult:
    if not re.fullmatch(r"[!-~]+", raw) or any(c in raw for c in "\\?#"):
        raise ValueError
    base = urlsplit(raw)
    if (
        base.scheme not in ("http", "https")
        or not base.hostname
        or not re.fullmatch(r"(?:[a-zA-Z0-9._-]+|\[[a-fA-F0-9:.]+\])(?::[0-9]+)?", base.netloc)
        or base.port == 0
        or base.path.startswith("//")
        or re.search(r"%(?![0-9a-fA-F]{2})", base.path)
    ):
        raise ValueError
    for segment in base.path.split("/"):
        decoded = unquote(segment)
        if decoded in (".", "..") or re.search(r"[/\\\x00-\x1f\x7f]", decoded):
            raise ValueError
    return base


def request_once(
    base: SplitResult, method: str, path: str, *, headers: dict[str, str],
    timeout: float, read_statuses: tuple[int, ...], body: bytes | None = None,
) -> tuple[int, str, bytes]:
    # HTTPX and httpcore can log reason phrases and headers before sanitization.
    # Use a fresh direct connection with no redirects, retries or shared auth.
    connection: HTTPConnection
    if base.scheme == "https":
        connection = HTTPSConnection(base.netloc, timeout=timeout, context=ssl.create_default_context())
    else:
        connection = HTTPConnection(base.netloc, timeout=timeout)
    with closing(connection):
        connection.set_debuglevel(0)
        connection.request(method, path, body=body, headers=headers)
        with connection.getresponse() as response:
            data = response.read() if response.status in read_statuses else b""
            return response.status, response.getheader("Retry-After", "").strip(), data
