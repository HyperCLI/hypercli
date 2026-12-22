import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

import pytest

from hypercli.http import APIError, HTTPClient
from hypercli.renders import Renders


def test_submission_receipts_on_loopback():
    cases = json.loads((Path(__file__).parents[2] / "rs-sdk/tests/fixtures/render-receipts.json").read_text())
    calls = []
    access = "GET /agents/flow/access"

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            calls.append(f"GET {self.path}")
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"render": included} if calls[-1] == access else {}).encode())

        def do_POST(self):
            calls.append(f"POST {self.path}")
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(case["status"])
            self.end_headers()
            self.wfile.write(case["body"].encode())

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        http = HTTPClient(f"http://127.0.0.1:{server.server_port}", "synthetic")
        try:
            renders = Renders(http)
            def submit():
                return renders.submit("family", "template")

            def flow():
                return renders.create_flow("text-to-image")

            for included, run, path in [
                (True, submit, "/agents/flow/catalog"),
                (False, submit, "/api/renders"),
                (True, flow, "/agents/flow/text-to-image"),
                (False, flow, "/api/flow/text-to-image"),
                (None, lambda: renders.create({}), "/api/renders"),
            ]:
                for case in cases:
                    calls.clear()
                    if "expected" in case:
                        assert run().render_id == case["expected"]
                    elif case["status"] >= 400:
                        with pytest.raises(APIError) as error:
                            run()
                        assert error.value.status_code == case["status"]
                    else:
                        with pytest.raises(ValueError) as error:
                            run()
                        assert str(error.value) == "Invalid render receipt; submission outcome unknown"
                        assert error.value.__context__ is None
                    assert calls == ([] if included is None else [access]) + [f"POST {path}"]
            included = True
            assert renders.get("historical").render_id == ""
        finally:
            http.close()
            server.shutdown()
            thread.join()
