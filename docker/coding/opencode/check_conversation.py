"""Run inside the hosted OpenCode image with --network none and a disposable home."""
import json
import os
from pathlib import Path
import subprocess
import ssl
import socket
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4


class Capture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        discovery.append(self.headers.get("X-HyperCLI-Conversation-Id"))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"data":[]}')

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        claims.append(self.headers.get("X-HyperCLI-Conversation-Id"))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(b'data: {"id":"fixture","object":"chat.completion.chunk","model":"default","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')


root = Path("/opt/hypercli/share/runtime")
config = json.loads((root / "opencode.json").read_text())
assert config["plugins"] == [str(root / "conversation")]
origin = "https://api.dev.hypercli.com"
assert socket.gethostbyname("api.dev.hypercli.com") == "127.0.0.1"
server = ThreadingHTTPServer(("127.0.0.1", 443), Capture)
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
with tempfile.TemporaryDirectory() as work:
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=api.dev.hypercli.com", "-addext", "subjectAltName=DNS:api.dev.hypercli.com",
                    "-keyout", "key.pem", "-out", "cert.pem"], cwd=work, check=True, capture_output=True)
    tls.load_cert_chain(f"{work}/cert.pem", f"{work}/key.pem")
    cert = (Path(work) / "cert.pem").read_bytes()
server.socket = tls.wrap_socket(server.socket, server_side=True)
threading.Thread(target=server.serve_forever, daemon=True).start()
for sid in (str(uuid4()), ""):
    claims: list[str | None] = []
    discovery: list[str | None] = []
    with tempfile.TemporaryDirectory() as home:
        (Path(home) / "opencode.json").write_bytes((root / "opencode.json").read_bytes())
        (Path(home) / "cert.pem").write_bytes(cert)
        env = dict(os.environ, HOME=home, OPENCODE_CONFIG_DIR=home, HYPER_RUNTIME_API_KEY="fixture",
                   NODE_EXTRA_CA_CERTS=f"{home}/cert.pem", SSL_CERT_FILE=f"{home}/cert.pem",
                   HYPER_INFERENCE_BASE=origin, HYPER_SESSION_ID=sid)
        result = subprocess.run(["opencode", "run", "--model", "hypercli/default", "reply ok"],
                                env=env, cwd=home, capture_output=True, timeout=40)
        print("exit", result.returncode, "requests", len(claims), "matched", claims == [sid or None] * len(claims))
        assert result.returncode == 0 and claims and set(claims) == {sid or None}
        assert discovery and not any(discovery)
