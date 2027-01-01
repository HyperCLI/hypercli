"""Run inside the hosted OpenCode image with --network none and a disposable home."""
import json
import os
from pathlib import Path
import subprocess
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
source = (root / "conversation/index.js").read_text()
server = ThreadingHTTPServer(("127.0.0.1", 0), Capture)
threading.Thread(target=server.serve_forever, daemon=True).start()
origin = f"http://127.0.0.1:{server.server_port}"
for sid in (str(uuid4()), ""):
    claims: list[str | None] = []
    discovery: list[str | None] = []
    with tempfile.TemporaryDirectory() as home:
        plugin = Path(home) / "conversation" / "index.js"
        plugin.parent.mkdir()
        plugin.write_text(source.replace("https://api.dev.hypercli.com", origin))
        config["plugins"] = [str(plugin.parent)]
        (Path(home) / "opencode.json").write_text(json.dumps(config))
        env = dict(os.environ, HOME=home, OPENCODE_CONFIG_DIR=home, HYPER_RUNTIME_API_KEY="fixture",
                   HYPER_INFERENCE_BASE=origin, HYPER_SESSION_ID=sid)
        result = subprocess.run(["opencode", "run", "--model", "hypercli/default", "reply ok"],
                                env=env, cwd=home, capture_output=True, timeout=40)
        print("exit", result.returncode, "requests", len(claims), "matched", claims == [sid or None] * len(claims))
        assert result.returncode == 0 and claims and set(claims) == {sid or None}
        assert discovery and not any(discovery)
