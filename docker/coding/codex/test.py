from __future__ import annotations

import json
import sys
from pathlib import Path


BUZZ_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BUZZ_DIR))

from testlib import (  # noqa: E402
    assert_common_contract,
    assert_native_cli,
    assert_runtime_auth_wrapper,
    require_image_argument,
    run,
)


image = require_image_argument()
assert_common_contract(
    image,
    runtime="codex",
    agent_command="/opt/hypercli/bin/codex",
    agent_args="",
    entrypoint="/opt/hypercli/bin/codex-entrypoint",
)
assert_native_cli(image, "codex")
assert_runtime_auth_wrapper(
    image,
    runtime_command="/usr/local/bin/hypercli-codex-auth",
)

assert "--device-auth" in run(image, ["codex", "login", "--help"]).stdout
status = run(image, ["codex", "login", "status"], check=False)
assert status.returncode == 1
assert "Not logged in" in status.stdout + status.stderr
wrapper_status = run(image, ["hypercli-runtime-auth", "status"], check=False)
assert wrapper_status.returncode == 0
assert json.loads(wrapper_status.stdout) == {
    "runtime": "codex",
    "authenticated": False,
}
assert "--device-auth" in run(
    image,
    ["hypercli-runtime-auth", "login", "--help"],
).stdout

print(f"{image}: Codex contract passed")
