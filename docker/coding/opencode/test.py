from __future__ import annotations

import json
import sys
from pathlib import Path


BUZZ_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BUZZ_DIR))

from testlib import (  # noqa: E402
    assert_auth_methods,
    assert_common_contract,
    assert_models,
    assert_user_config_preserved,
    require_image_argument,
    run,
)


image = require_image_argument()
assert_common_contract(
    image,
    runtime="opencode",
    agent_command="/opt/hypercli/bin/opencode",
    agent_args="acp",
    entrypoint="/opt/hypercli/bin/opencode-entrypoint",
)
assert_auth_methods(
    image,
    agent_command="/opt/hypercli/bin/opencode",
    agent_args="acp",
    expected={"opencode-login"},
    terminal={"opencode-login"},
)

login_result = run(image, ["opencode", "auth", "login", "--help"])
login_help = login_result.stdout + login_result.stderr
assert "[<target>]" in login_help
assert "--method" in login_help
list_result = run(image, ["opencode", "auth", "list"])
assert "No authenticated integrations" in list_result.stdout + list_result.stderr
native = assert_models(
    image,
    agent_command="/opt/hypercli/bin/opencode",
    agent_args="acp",
    env={"TEST_OPENCODE_DISCOVERY": "1"},
)
assert native["selectedModel"] == "user/my-coding"
model_control = next(
    option for option in native["session"]["configOptions"]
    if option.get("category") == "model"
)
assert model_control["currentValue"] == "hypercli/default"
native_choices = [
    choice["value"]
    for entry in model_control["options"]
    for choice in entry.get("options", [entry])
    if choice["value"].startswith("hypercli/")
]
assert {"hypercli/default", "hypercli/coding"} <= set(native_choices)
assert "hypercli/decision" not in native_choices
# The additive hyper-acp loopback provider: only the two chat models
# ride the in-pod listener (default port 18522), never the product gateway
# directly, and the boot default stays on the hypercli contract.
hyper_acp = [
    choice["value"]
    for entry in model_control["options"]
    for choice in entry.get("options", [entry])
    if choice["value"].startswith("hyper-acp/")
]
assert set(hyper_acp) == {"hyper-acp/coding", "hyper-acp/default"}

# Default routes to 1M GLM Flash; coding routes to 256k. Check the actual
# COPY and first-boot seed path, not just the source JSON. V2 modelID maps
# both friendly names to the bare chat aliases; the container default wire
# is OpenAI Chat Completions. These limits drive native context
# accounting/compaction before inference.
run(
    image,
    ["python3", "-c", """
import json
import os
from pathlib import Path

baked = json.loads(Path('/opt/hypercli/share/runtime/opencode.json').read_text())
seeded = json.loads((Path(os.environ['OPENCODE_CONFIG_DIR']) / 'opencode.json').read_text())
assert seeded == baked
assert seeded['model'] == 'hypercli/default'
assert seeded['permissions'] == []
assert os.environ['OPENCODE_DISABLE_FREE_MODELS'] == '1'
assert seeded['providers']['user'] == {
    'name': 'User',
    'package': '@opencode/ai/providers/openai-compatible',
    'settings': {'baseURL': 'http://127.0.0.1:18522/v1'},
    'discovery': {'format': 'openai'},
}
provider = seeded['providers']['hypercli']
assert provider['discovery'] == {'format': 'openai'}
assert provider['package'] == '@opencode/ai/providers/openai/chat'
models = provider['models']
expected = {
    'default': (1048576, 'default'),
    'coding': (262144, 'coding'),
}
assert {k for k, v in models.items() if v.get('disabled') is not True} == set(expected)
assert models['decision']['disabled'] is True
for alias, (context, upstream) in expected.items():
    assert models[alias]['modelID'] == upstream, alias
    assert models[alias]['limit'] == {'context': context, 'output': 65536}, alias
    assert 'package' not in models[alias], alias
    assert models[alias]['capabilities'] == {
        'tools': True, 'input': ['text', 'image'], 'output': ['text'],
    }, alias
# Inference uses the inference-only base and the loopback provider names the
# chat models against the in-pod listener.
assert provider['settings'] == {
    'baseURL': '{env:HYPER_INFERENCE_BASE}/v1',
    'apiKey': '{env:HYPER_RUNTIME_API_KEY}',
}
loopback = seeded['providers']['hyper-acp']
assert loopback['package'] == '@opencode/ai/providers/anthropic'
assert loopback['settings'] == {
    'baseURL': 'http://127.0.0.1:18522/v1',
    'apiKey': '{env:HYPER_RUNTIME_API_KEY}',
}
assert set(loopback['models']) == {'coding', 'default'}
for alias, upstream in (
    ('coding', 'hyper-acp/coding'),
    ('default', 'hyper-acp/default'),
):
    assert loopback['models'][alias]['modelID'] == upstream, alias
"""],
)
assert_user_config_preserved(
    image,
    relative_path=".config/opencode/opencode.json",
    generated_contains="hypercli/default",
    user_content=json.dumps({
        "userManaged": True,
        "agent": {"personal": {"mode": "primary", "permission": {"*": "ask"}}},
        "provider": {"hypercli": {"models": {
            "default-anthropic": {"limit": {"context": 262144, "output": 32768}}
        }}},
    }) + "\n",
)

entrypoint_env = run(
    image,
    ["sh", "-c", "printf '%s' \"${HYPER_MCP_API_KEY}\""],
    env={
        "HYPER_API_KEY": "long-term-user-key",
        "HYPER_AGENTS_API_KEY": "runtime-injected-key",
    },
)
# Product MCP credentials arrive in standard SDK session setup.
assert entrypoint_env.stdout == ""

runtime_env = run(
    image,
    ["sh", "-c", "printf '%s' \"${HYPER_MCP_API_KEY}\""],
    env={"HYPER_AGENTS_API_KEY": "runtime-injected-key"},
)
assert runtime_env.stdout == ""

explicit_mcp = run(
    image,
    ["sh", "-c", "printf '%s' \"${HYPER_MCP_API_KEY}\""],
    env={
        "HYPER_MCP_API_KEY": "explicit-mcp-key",
        "HYPER_API_KEY": "canonical-key",
        "HYPER_AGENTS_API_KEY": "legacy-key",
    },
)
assert explicit_mcp.stdout == "explicit-mcp-key"

model_prefix = run(
    image,
    ["sh", "-c", "printf '%s' \"${BUZZ_MODEL_PREFIX}\""],
)
assert model_prefix.stdout == "hypercli/"

# opencode's startup scratch dir must be creatable/writable by the runtime
# user (node); the build-time version smoke check must not leave it
# root-owned.
run(
    image,
    [
        "sh",
        "-c",
        "if [ -e /tmp/opencode ]; then test -w /tmp/opencode; "
        "else mkdir /tmp/opencode && rmdir /tmp/opencode; fi",
    ],
)

print(f"{image}: OpenCode contract passed")
