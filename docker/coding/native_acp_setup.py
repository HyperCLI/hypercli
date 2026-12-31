"""Test-only native setup and optional model selection; never prompts or publishes."""
import json
import os
import select
import shlex
import subprocess
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from itertools import chain


class UserModels(BaseHTTPRequestHandler):
    observed = False
    timeout = 5

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path != "/v1/models":
            self.send_error(404)
            return
        UserModels.observed = True
        body = json.dumps({"object": "list", "data": [
            {"id": "my-coding", "object": "model", "created": 0, "owned_by": "user"},
        ]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


command = (json.loads(sys.argv[2]) if len(sys.argv) > 2 else
           [os.environ["BUZZ_ACP_AGENT_COMMAND"], *shlex.split(os.environ.get("BUZZ_ACP_AGENT_ARGS", ""))])
operation = sys.argv[1]
if operation == "claude-initialize":
    command.extend(["--print", "--verbose", "--input-format", "stream-json",
                    "--output-format", "stream-json"])
elif operation == "codex-initialize":
    command.extend(["app-server", "--listen", "stdio://"])
home = None
options = {}
if command[0] == "/usr/local/bin/hyper-acp":
    home = tempfile.TemporaryDirectory()
    options = dict(cwd=home.name, env={
        "HOME": home.name, "PATH": "/opt/hypercli/bin:/usr/local/bin:/usr/bin:/bin",
    })
listing = None
if operation == "session/new" and os.environ.get("TEST_OPENCODE_DISCOVERY") == "1":
    listing = HTTPServer(("127.0.0.1", 18522), UserModels)
child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, bufsize=0, **options)
buffer = b""


def send(frame):
    child.stdin.write((json.dumps(frame) + "\n").encode())
    child.stdin.flush()


def frames(method):
    global buffer
    deadline = time.monotonic() + 30
    readers = [child.stdout] if listing is None else [child.stdout, listing]
    while True:
        while b"\n" not in buffer:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not (ready := select.select(readers, [], [], remaining)[0]):
                raise RuntimeError(f"native {method} timed out")
            if listing in ready:
                listing.handle_request()
            if child.stdout not in ready:
                continue
            data = os.read(child.stdout.fileno(), 65536)
            if not data:
                raise RuntimeError(f"native {method} transport closed")
            buffer += data
        line, buffer = buffer.split(b"\n", 1)
        yield json.loads(line)


def request(identifier, method, params, updates=None):
    frame = {"id": identifier, "method": method, "params": params}
    if operation != "codex-initialize":
        frame["jsonrpc"] = "2.0"
    send(frame)
    for frame in frames(method):
        if updates is not None and frame.get("method") == "session/update":
            updates.append(frame)
        if frame.get("id") == identifier and "method" not in frame:
            if "error" in frame:
                raise RuntimeError(f"native {method} error code={frame['error'].get('code')}")
            return frame["result"]


def select_user_model(session, updates):
    session_id = session["sessionId"]
    target = "user/my-coding"

    def catalogs():
        yield session.get("configOptions", [])
        # Discovery can finish on either side of the session/new response.
        for frame in chain(updates, frames("OpenCode model discovery")):
            if frame.get("method") != "session/update":
                continue
            params = frame["params"]
            update = params["update"]
            if params["sessionId"] == session_id and update["sessionUpdate"] == "config_option_update":
                yield update["configOptions"]

    for catalog in catalogs():
        for option in catalog:
            if option.get("category") != "model":
                continue
            if any(choice["value"] == target for entry in option["options"]
                   for choice in entry.get("options", [entry])):
                assert UserModels.observed, "missing GET /v1/models"
                selected = request(3, "session/set_config_option", {
                    "sessionId": session_id, "configId": option["id"], "value": target,
                })
                return next(item["currentValue"] for item in selected["configOptions"]
                            if item["id"] == option["id"])


def initialize():
    # Native CLI probes exercise only the child side of the Rust translation.
    if operation == "claude-initialize":
        send({"type": "control_request", "request_id": "initialize",
              "request": {"subtype": "initialize", "hooks": {}}})
        for frame in frames("initialize"):
            if frame.get("type") != "control_response":
                continue
            response = frame["response"]
            if response["request_id"] != "initialize":
                continue
            assert response["subtype"] == "success" and response.get("error") is None
            payload = response["response"]
            for key in ("commands", "models", "agents", "available_output_styles"):
                assert isinstance(payload[key], list)
            assert isinstance(payload["account"], dict)
            assert isinstance(payload["output_style"], str)
            return {"initialized": "claude"}
    if operation == "codex-initialize":
        payload = request(1, "initialize", {
            "clientInfo": {"name": "image_test", "version": "1"},
            "capabilities": {"experimentalApi": True, "requestAttestation": False},
        })
        assert isinstance(payload["userAgent"], str)
        send({"method": "initialized"})
        return {"initialized": "codex"}

    # Discovery profile supports the standard v1 terminal-auth launch contract.
    initialized = request(1, "initialize", {"protocolVersion": 1, "clientCapabilities": {"auth": {"terminal": True}}})
    assert initialized["protocolVersion"] == 1
    result = {"initialize": initialized}
    if operation == "session/new":
        updates = [] if listing else None
        result["session"] = request(2, "session/new", {
            "cwd": home.name if home else os.getcwd(), "mcpServers": [],
        }, updates)
        if listing:
            result["selectedModel"] = select_user_model(result["session"], updates)
    else:
        assert operation == "initialize"
    return result


native = home is not None or operation in ("codex-initialize", "claude-initialize")
try:
    result = initialize()
finally:
    if native:
        child.stdin.close()
    else:
        child.terminate()
    try:
        child.wait(timeout=10 if home else 5)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
    if home:
        home.cleanup()
    if listing:
        listing.server_close()
if native and child.returncode:
    raise RuntimeError(f"native probe exited with status {child.returncode}")
print(json.dumps(result))
