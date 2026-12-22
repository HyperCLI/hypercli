"""Use real HTTP parsing: transport mocks bypass HTTPX and httpcore diagnostics."""
import logging
import secrets
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

import pytest

from hypercli import WebhookResultError, get_webhook_result


@pytest.mark.parametrize("level", [logging.INFO, logging.DEBUG])
@pytest.mark.parametrize("echo", ["reason", "header", "malformed", "body", "none"])
def test_private_receiver_diagnostics(level, echo, caplog, capsys, monkeypatch):
    marker = secrets.token_hex(24)
    seen = []

    class Receiver(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append(self.headers.get_all("Authorization") == [f"Bearer {marker}"])
            if echo == "malformed":
                self.wfile.write(f"HTTP/1.1 {marker}\r\n\r\n".encode())
                return
            self.send_response_only(500, marker if echo == "reason" else "Rejected")
            if echo == "header":
                self.send_header("X-Echo", marker)
            self.end_headers()
            if echo == "body":
                self.wfile.write(marker.encode())

    caplog.set_level(level)
    # Even if the embedding application enables stdlib wire dumps, this
    # connection must be quiet without modifying other connections.
    monkeypatch.setattr(HTTPConnection, "debuglevel", 1)
    with HTTPServer(("127.0.0.1", 0), Receiver) as server:
        server.timeout = 3
        worker = Thread(target=server.handle_request)
        worker.start()
        try:
            with pytest.raises(WebhookResultError) as err:
                get_webhook_result("w", "r", marker, agents_api_base=f"http://127.0.0.1:{server.server_port}")
        finally:
            worker.join()
    assert seen == [True]
    assert err.value.status == (None if echo == "malformed" else 500)
    assert err.value.__context__ is None
    assert HTTPConnection.debuglevel == 1
    logging.getLogger("httpx").log(level, "unrelated request")
    assert "unrelated request" in caplog.messages
    out, stderr = capsys.readouterr()
    exposed = any(marker in text for text in (
        caplog.text, repr([r.args for r in caplog.records]), out, stderr, str(err.value), repr(err.value),
    ))
    assert not exposed
