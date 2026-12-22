#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import uuid


IMAGE = sys.argv[1] if len(sys.argv) > 1 else "hypercli-hermes:local"
MODEL = "default"
EMBEDDING_MODEL = "qwen3-embedding-4b"
TEST_RUN_LABEL = "io.hypercli.hermes-test-run"
TEST_RUN_ID = os.environ.get("HERMES_TEST_RUN_ID", f"local-{uuid.uuid4().hex}")
EXPECTED_RUNTIME_TOOLS = (
    "cc",
    "curl",
    "ffmpeg",
    "git",
    "jq",
    "lsof",
    "make",
    "nano",
    "node",
    "npm",
    "npx",
    "pandoc",
    "pdftotext",
    "pnpm",
    "python3",
    "rg",
    "sudo",
    "unzip",
    "vim",
    "xxd",
    "yarn",
    "zip",
    "corepack",
    "google-chrome",
    "hypercli-chrome",
    "websockify",
    "x11vnc",
    "Xvfb",
)


def run(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, check=check, text=True, capture_output=True)


def main() -> None:
    inspect = json.loads(run("docker", "image", "inspect", IMAGE).stdout)[0]["Config"]
    assert inspect["Entrypoint"] == ["/opt/hypercli-hermes/entrypoint.sh"]
    assert inspect["Cmd"] == ["/usr/local/bin/hyper-acp"]
    assert inspect["ExposedPorts"] == {"3000/tcp": {}}
    assert inspect["Healthcheck"]["Test"] == ["NONE"]
    assert "HYPER_ACP_AGENT_COMMAND=/opt/hermes/.venv/bin/hermes-acp" in inspect["Env"]
    # HERMES_ACP_SKIP_CONFIGURED_MCP is intentionally gone from the image env:
    # upstream stopped reading it, and hyper-acp marks its children itself.
    # Image-owned model defaults: the Dockerfile wires HYPER_MODELS /
    # HYPER_EMBEDDING_MODELS ARG->ENV from CI/Pulumi build args; the SDK never
    # injects them per launch.
    assert f"HYPER_MODELS={MODEL}" in inspect["Env"]
    assert f"HYPER_EMBEDDING_MODELS={EMBEDDING_MODEL}" in inspect["Env"]
    assert not any(value.startswith("API_SERVER_") for value in inspect["Env"])
    assert not any(value.startswith("HERMES_DEFAULT_MODEL=") for value in inspect["Env"])
    assert not any(value.startswith("HERMES_MODEL_TRANSPORT=") for value in inspect["Env"])
    assert not any(value.startswith("HERMES_INFERENCE_API_BASE=") for value in inspect["Env"])
    assert "HOME=/home/hermes" in inspect["Env"]
    assert "HERMES_HOME=/home/hermes/.hermes" in inspect["Env"]
    assert "HERMES_WRITE_SAFE_ROOT=/home/hermes" in inspect["Env"]
    assert not any(value.startswith("HYPER_WORKSPACES_DIR=") for value in inspect["Env"])
    assert "HYPER_DESKTOP_ENABLED=0" in inspect["Env"]
    assert "HYPER_DESKTOP_PORT=3000" in inspect["Env"]
    assert "HYPER_DESKTOP_GEOMETRY=1280x800x24" in inspect["Env"]
    assert "DISPLAY=:99" in inspect["Env"]

    home_contract = run(
        "docker", "run", "--rm", "--user", "hermes", "--entrypoint", "/bin/sh", IMAGE,
        "-c",
        "printf '%s\n' \"$HOME\" \"$HERMES_HOME\" "
        "$(getent passwd hermes | cut -d: -f6) \"$PWD\"",
    ).stdout.splitlines()
    assert home_contract == [
        "/home/hermes",
        "/home/hermes/.hermes",
        "/home/hermes",
        "/home/hermes",
    ]
    override_contract = run(
        "docker", "run", "--rm", "--user", "hermes", "-e", "HYPER_WORKSPACES_DIR=/home/hermes/docs",
        "--entrypoint", "/bin/sh", IMAGE,
        "-c", "echo \"$HYPER_WORKSPACES_DIR\"",
    ).stdout.splitlines()
    assert override_contract == ["/home/hermes/docs"]

    sudo = run(
        "docker", "run", "--rm", "--user", "hermes", "--entrypoint", "/bin/sh", IMAGE,
        "-c", 'test "$(id -u)" -ne 0 && sudo -n id -u',
    )
    assert sudo.stdout.strip() == "0"

    runtime_tools = run(
        "docker", "run", "--rm", "--user", "hermes", "--entrypoint", "/bin/sh", IMAGE,
        "-c", 'for tool in "$@"; do command -v "$tool" >/dev/null || exit 1; done',
        "hermes-runtime-tools",
        *EXPECTED_RUNTIME_TOOLS,
    )
    assert runtime_tools.returncode == 0

    desktop_enabled = run(
        "docker", "run", "--rm", "-e", "HYPER_DESKTOP_ENABLED=1", IMAGE, "true"
    )
    assert desktop_enabled.returncode == 0

    package_managers = run(
        "docker", "run", "--rm", "--user", "hermes", "--entrypoint", "/bin/sh", IMAGE,
        "-c", "corepack --version && pnpm --version && yarn --version",
    )
    assert package_managers.stdout.splitlines() == ["0.35.0", "11.2.2", "1.22.22"]

    memory_deps = run(
        "docker", "run", "--rm", "--entrypoint", "/opt/hermes/.venv/bin/python", IMAGE,
        "-c",
        "import mem0, qdrant_client; print('mem0/qdrant ok')",
    )
    assert memory_deps.stdout.strip() == "mem0/qdrant ok", (
        memory_deps.stdout,
        memory_deps.stderr,
    )

    mem0_backend_contract = run(
        "docker", "run", "--rm",
        "-e", "OPENAI_API_KEY=hermes-contract-probe",
        "--entrypoint", "/opt/hermes/.venv/bin/python", IMAGE,
        "-c",
        "\n".join(
            [
                "import json, tempfile",
                # The bundled mem0 provider is the plugin-catalog pin: its OSSBackend",
                # must construct against the baked venv offline (no inference call),",
                # forward the seeded openai blocks into the mem0 config unchanged, and",
                # share one local qdrant store process-wide (refcounted close).",
                "from plugins.memory.mem0._backend import OSSBackend",
                "seeded = json.loads(open('/opt/hypercli-hermes/mem0.json').read())",
                "assert seeded['mode'] == 'oss', seeded",
                "scratch = tempfile.mkdtemp(prefix='hermes-mem0-contract-')",
                "oss = dict(seeded['oss'])",
                "oss['vector_store'] = {'provider': 'qdrant', 'config': {'path': scratch}}",
                "backend = OSSBackend(oss)",
                "cfg = backend._memory.config",
                # mem0 2.2.1 keeps llm/embedder sub-configs as plain dicts.",
                "assert cfg.llm.config['model'] == seeded['oss']['llm']['config']['model'], cfg.llm.config",
                "assert cfg.llm.config['openai_base_url'] == seeded['oss']['llm']['config']['openai_base_url']",
                "assert cfg.embedder.config['model'] == seeded['oss']['embedder']['config']['model'], cfg.embedder.config",
                "assert cfg.embedder.config['openai_base_url'] == seeded['oss']['embedder']['config']['openai_base_url']",
                "assert cfg.embedder.config['embedding_dims'] == seeded['oss']['embedder']['config']['embedding_dims']",
                "assert cfg.vector_store.config.embedding_model_dims == cfg.embedder.config['embedding_dims']",
                "store = backend._memory.vector_store",
                "assert store.client.collection_exists(store.collection_name), store.collection_name",
                "second = OSSBackend(oss)",
                "assert second._memory is backend._memory, 'second OSSBackend did not share the local store'",
                "backend.close()",
                # the shared store must outlive the first holder's close",
                "second._memory.get_all(filters={'user_id': 'hermes-contract'})",
                "second.close()",
                "third = OSSBackend(oss)",
                "assert third._memory is not second._memory, 'the shared store outlived its last holder'",
                "third.close()",
                "print('mem0 backend contract ok')",
            ]
        ),
    )
    assert "mem0 backend contract ok" in mem0_backend_contract.stdout, (
        mem0_backend_contract.stdout,
        mem0_backend_contract.stderr,
    )

    version = run("docker", "run", "--rm", IMAGE, "--version")
    assert "Hermes Agent v" in version.stdout

    volume = f"hermes-image-test-{uuid.uuid4().hex[:10]}"
    try:
        run(
            "docker", "volume", "create",
            "--label", f"{TEST_RUN_LABEL}={TEST_RUN_ID}",
            volume,
        )
        seeded = run(
            "docker", "run", "--rm", "-v", f"{volume}:/home/hermes", IMAGE,
            "python", "-c",
            "from pathlib import Path; print(Path('/home/hermes/.hermes/config.yaml').read_text())",
        ).stdout
        assert "key_env: HYPER_RUNTIME_API_KEY" in seeded
        assert "api: ${env:HYPER_INFERENCE_BASE}/v1" in seeded
        assert "hyper-acp:" in seeded
        assert "api: http://127.0.0.1:18522" in seeded
        assert "provider: custom:hypercli" in seeded
        assert "memory:" in seeded
        assert "provider: mem0" in seeded
        assert "/opt/hypercli/skills" not in seeded
        assert f"default: {MODEL}" in seeded
        # The container default wire is OpenAI Chat Completions (the hypercli
        # provider); the hyper-acp loopback provider keeps the Anthropic
        # Messages transport against the in-pod wire-agnostic listener.
        assert "transport: chat_completions" in seeded
        assert "transport: anthropic_messages" in seeded
        assert "gateway:" not in seeded
        assert "_config_version: 57" in seeded

        # The upstream s6 stage2 hook (config migration, default-plugins
        # preflight) writes its own progress JSON to container stdout before
        # the CMD runs, so payload probes delimit what they print.
        mem0_seeded = run(
            "docker", "run", "--rm", "-v", f"{volume}:/home/hermes", IMAGE,
            "python", "-c",
            "from pathlib import Path; print('<<<MEM0-JSON>>>'); print(Path('/home/hermes/.hermes/mem0.json').read_text())",
        ).stdout
        mem0_config = json.loads(mem0_seeded.partition("<<<MEM0-JSON>>>")[2])
        assert mem0_config["mode"] == "oss"
        assert mem0_config["agent_id"] == "hermes"
        assert mem0_config["oss"]["llm"]["provider"] == "openai"
        assert mem0_config["oss"]["llm"]["config"]["model"] == MODEL
        assert mem0_config["oss"]["llm"]["config"]["openai_base_url"] == (
            "https://api.hypercli.com/v1"
        )
        assert mem0_config["oss"]["embedder"]["provider"] == "openai"
        assert mem0_config["oss"]["embedder"]["config"]["model"] == "qwen3-embedding-4b"
        assert mem0_config["oss"]["embedder"]["config"]["embedding_dims"] == 2560
        assert mem0_config["oss"]["embedder"]["config"]["openai_base_url"] == (
            "https://api.hypercli.com/v1"
        )
        assert mem0_config["oss"]["vector_store"] == {
            "provider": "qdrant",
            "config": {"path": "/home/hermes/.hermes/mem0_qdrant"},
        }

        # mem0's OSS LLM/embedder must follow the launch's inference base:
        # mem0's openai provider prefers the config's openai_base_url over
        # OPENAI_BASE_URL, so configure_mem0.py rewrites the seeded file from
        # HYPER_INFERENCE_BASE (falling back to HYPER_API_BASE), with /v1
        # derived at the selected root.
        mem0_dev_base = run(
            "docker", "run", "--rm",
            "-v", f"{volume}:/home/hermes",
            "-e", "HYPER_API_BASE=https://product.invalid",
            "-e", "HYPER_INFERENCE_BASE=https://api.dev.hypercli.com/",
            IMAGE,
            "python", "-c",
            "from pathlib import Path; print('<<<MEM0-JSON>>>'); print(Path('/home/hermes/.hermes/mem0.json').read_text())",
        ).stdout
        mem0_dev_config = json.loads(mem0_dev_base.partition("<<<MEM0-JSON>>>")[2])
        assert mem0_dev_config["oss"]["llm"]["config"]["openai_base_url"] == (
            "https://api.dev.hypercli.com/v1"
        )
        assert mem0_dev_config["oss"]["embedder"]["config"]["openai_base_url"] == (
            "https://api.dev.hypercli.com/v1"
        )
        mem0_default_base = run(
            "docker", "run", "--rm",
            "-v", f"{volume}:/home/hermes",
            IMAGE,
            "python", "-c",
            "from pathlib import Path; print('<<<MEM0-JSON>>>'); print(Path('/home/hermes/.hermes/mem0.json').read_text())",
        ).stdout
        mem0_default_config = json.loads(mem0_default_base.partition("<<<MEM0-JSON>>>")[2])
        assert mem0_default_config["oss"]["llm"]["config"]["openai_base_url"] == (
            "https://api.hypercli.com/v1"
        )
        assert mem0_default_config["oss"]["embedder"]["config"]["openai_base_url"] == (
            "https://api.hypercli.com/v1"
        )

        # Memory-configured probe (env-gated): mirrors how the runtime really
        # reaches litellm. The entrypoint rewrites the seeded mem0.json via
        # configure_mem0.py from HYPER_INFERENCE_BASE (product-base fallback),
        # then the leg (1) POSTs one real embeddings request against the
        # derived base URL and asserts 200 + the pinned vector length, and (2)
        # round-trips a mem0 add/search through OSSBackend against a SCRATCH
        # qdrant path (never the live store path, whose lock the agent's
        # backend may hold). A 400/401 from /embeddings fails the leg loudly.
        # CI runs hermes-sanity without a key, so the leg only runs when the
        # caller exports HYPER_API_KEY (or the legacy key fallback);
        # HYPER_INFERENCE_BASE defaults to the dev product base like the
        # openclaw sanity script (.github/scripts/agents/openclaw_sanity_check.sh).
        memory_probe_key = (
            os.environ.get("HYPER_API_KEY", "").strip()
            or os.environ.get("HYPER_AGENTS_API_KEY", "").strip()
        )
        if memory_probe_key:
            memory_probe_base = (
                os.environ.get("HYPER_INFERENCE_BASE", "").strip()
                or os.environ.get("HYPER_API_BASE", "").strip()
                or "https://api.dev.hypercli.com"
            )
            memory_probe = run(
                "docker", "run", "--rm",
                "--add-host", "host.docker.internal:host-gateway",
                "-v", f"{volume}:/home/hermes",
                "-e", f"HYPER_INFERENCE_BASE={memory_probe_base}",
                "-e", f"HYPER_API_KEY={memory_probe_key}",
                "-e", "MEM0_TELEMETRY=false",
                # Docker proxy injection can replace the image's baked
                # NO_PROXY; keep the no-proxy set explicit for local probes.
                "-e", "NO_PROXY=localhost,127.0.0.1,host.docker.internal",
                "-e", "no_proxy=localhost,127.0.0.1,host.docker.internal",
                IMAGE,
                "python", "-c",
                "\n".join(
                    [
                        "import json, os, shutil, sys, tempfile, urllib.error, urllib.request",
                        "from pathlib import Path",
                        "config = json.loads(Path('/home/hermes/.hermes/mem0.json').read_text())",
                        "embedder = config['oss']['embedder']",
                        "embedder_config = embedder['config']",
                        "assert embedder['provider'] == 'openai', embedder",
                        "base_url = embedder_config['openai_base_url'].rstrip('/')",
                        "model = embedder_config['model']",
                        "# mem0 forwards embedding_dims as `dimensions`; sending it here is",
                        "# exactly the request shape that trips LiteLLM's non-OpenAI-name",
                        "# dimensions reject when the allowlist is missing.",
                        "expected_dims = embedder_config['embedding_dims']",
                        "key = os.environ['OPENAI_API_KEY']",
                        "request = urllib.request.Request(",
                        "    f'{base_url}/embeddings',",
                        "    data=json.dumps({'model': model, 'input': ['hermes memory sanity probe'], 'encoding_format': 'float', 'dimensions': expected_dims}).encode('utf-8'),",
                        "    headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'},",
                        "    method='POST',",
                        ")",
                        "try:",
                        "    with urllib.request.urlopen(request, timeout=60) as response:",
                        "        payload = json.loads(response.read())",
                        "except urllib.error.HTTPError as exc:",
                        "    body = exc.read().decode('utf-8', 'replace')[:500]",
                        "    raise SystemExit(f'memory embeddings probe failed: HTTP {exc.code} from {base_url}/embeddings: {body}')",
                        "vector = payload['data'][0]['embedding']",
                        "assert isinstance(vector, list) and vector, payload",
                        "assert len(vector) == expected_dims, (f'embeddings probe returned {len(vector)} dims; mem0.json pins {expected_dims}')",
                        "print(f'memory embeddings probe ok: {model} returned {len(vector)} dims via {base_url}')",
                        "scratch = tempfile.mkdtemp(prefix='hermes-mem0-sanity-')",
                        "oss = dict(config['oss'])",
                        "oss['vector_store'] = {'provider': 'qdrant', 'config': {'path': scratch}}",
                        "from plugins.memory.mem0._backend import OSSBackend",
                        "backend = OSSBackend(oss)",
                        "try:",
                        "    backend.add(",
                        "        [{'role': 'user', 'content': 'hermes memory sanity probe note'}],",
                        "        user_id='hermes-sanity',",
                        "        agent_id='hermes-sanity',",
                        "        infer=False,",
                        "    )",
                        "    hits = backend.search('hermes memory sanity probe note', filters={'user_id': 'hermes-sanity'}, top_k=1)",
                        "    assert hits, 'mem0 search over the scratch store returned no hits'",
                        "finally:",
                        "    backend.close()",
                        "# The probe runs as root; do not leave root-owned mem0 history",
                        "# state on the volume for the agent user (uid 10000).",
                        "shutil.rmtree('/home/hermes/.mem0', ignore_errors=True)",
                        "print('mem0 scratch round-trip ok')",
                    ]
                ),
                check=False,
            )
            assert memory_probe.returncode == 0, (
                memory_probe.stdout,
                memory_probe.stderr,
            )
            assert "memory embeddings probe ok" in memory_probe.stdout
            assert "mem0 scratch round-trip ok" in memory_probe.stdout
            print(memory_probe.stdout.strip())
        else:
            print(
                "memory probe skipped: env-gated; export HYPER_API_KEY "
                "(and optionally HYPER_INFERENCE_BASE) to run the embeddings "
                "and mem0 scratch round-trip legs"
            )

        run(
            "docker", "run", "--rm", "--entrypoint", "/bin/sh",
            "-v", f"{volume}:/home/hermes", IMAGE,
            "-c", "test ! -e /home/hermes/.hermes/skills/hypercli && chown -R 12345:12346 /home/hermes",
        )
        ownership = run(
            "docker", "run", "--rm", "-e", "PUID=12345", "-e", "PGID=12346",
            "-v", f"{volume}:/home/hermes", IMAGE,
            "stat", "-c", "%u:%g", "/home/hermes/.hermes/skills",
        ).stdout
        assert ownership.rstrip().endswith("12345:12346")

        run(
            "docker", "run", "--rm", "--entrypoint", "/bin/sh",
            "-v", f"{volume}:/home/hermes", IMAGE,
            "-c",
            "mkdir -p /home/hermes/.hermes/skills/hypercli && "
            "echo edited > /home/hermes/.hermes/skills/hypercli/SKILL.md && "
            "touch /home/hermes/.hermes/skills/hypercli/user-extra.txt && "
            "chown -R 0:0 /home/hermes/.hermes/skills /home/hermes/.hermes/config.yaml",
        )
        repaired_output = run(
            "docker", "run", "--rm", "-e", "PUID=12345", "-e", "PGID=12346",
            "-v", f"{volume}:/home/hermes", IMAGE,
            "sh", "-c",
            "grep -qx edited /home/hermes/.hermes/skills/hypercli/SKILL.md && "
            "stat -c '%u:%g' /home/hermes/.hermes/skills/hypercli/SKILL.md "
            "/home/hermes/.hermes/config.yaml "
            "/home/hermes/.hermes/skills/hypercli/user-extra.txt",
        ).stdout.splitlines()
        repaired = [line for line in repaired_output if re.fullmatch(r"\d+:\d+", line)]
        assert repaired == [
            "0:0",
            "12345:12346",
            "0:0",
        ]

        run(
            "docker", "run", "--rm", "--entrypoint", "/bin/sh",
            "-v", f"{volume}:/home/hermes", IMAGE,
            "-c",
            "mkdir -p /home/hermes/ownership-escape && "
            "touch /home/hermes/ownership-escape/SKILL.md && "
            "chown 0:0 /home/hermes/ownership-escape/SKILL.md && "
            "rm -rf /home/hermes/.hermes/skills/hypercli && "
            "ln -s /home/hermes/ownership-escape /home/hermes/.hermes/skills/hypercli",
        )
        escaped_ownership = run(
            "docker", "run", "--rm", "-e", "PUID=12345", "-e", "PGID=12346",
            "-v", f"{volume}:/home/hermes", IMAGE,
            "stat", "-c", "%u:%g", "/home/hermes/ownership-escape/SKILL.md",
        ).stdout
        assert escaped_ownership.rstrip().endswith("0:0")
        run(
            "docker", "run", "--rm", "--entrypoint", "/bin/sh",
            "-v", f"{volume}:/home/hermes", IMAGE,
            "-c", "rm /home/hermes/.hermes/skills/hypercli",
        )

        marker = "preserve_existing_config: true"
        run(
            "docker", "run", "--rm", "-v", f"{volume}:/home/hermes", IMAGE,
            "python", "-c",
            f"from pathlib import Path; p=Path('/home/hermes/.hermes/config.yaml'); p.write_text(p.read_text() + {marker!r} + '\\n')",
        )
        preserved = run(
            "docker", "run", "--rm", "-v", f"{volume}:/home/hermes", IMAGE,
            "python", "-c",
            "from pathlib import Path; print(Path('/home/hermes/.hermes/config.yaml').read_text())",
        ).stdout
        # Image-owned model defaults reconcile the model field on every boot;
        # YAML rewriting may normalize formatting/comments, so preservation is
        # asserted on an unknown semantic field rather than literal commentary.
        assert marker in preserved
        assert "default: default" in preserved
    finally:
        run("docker", "volume", "rm", "-f", volume, check=False)

    # Failed-turn error delivery: drive the real patched prompt() of the ACP
    # adapter inside the image with stubs — a fake connection that records
    # session_update calls, and a fake agent whose conversation run first
    # streams text through the adapter's stream callback and then returns a
    # failed result (the shape conversation_loop returns on non-retryable
    # model errors such as the gateway's HTTP 403 missing_token_budget). The
    # turn must surface the failure text in the chat (after the streamed text,
    # separated by a blank line, exactly once) instead of ending silently,
    # and the stop reason must stay unchanged.
    failed_turn_probe = run(
        "docker", "run", "--rm",
        "--entrypoint", "/opt/hermes/.venv/bin/python", IMAGE,
        "-c",
        "\n".join(
            [
                "import asyncio, threading",
                "RECORDED = []",
                "class FakeConn:",
                "    async def session_update(self, session_id, update):",
                "        RECORDED.append((session_id, update))",
                "    async def request_permission(self, *args, **kwargs):",
                "        raise AssertionError('request_permission must not be called')",
                "class FakeAgent:",
                "    model = 'test-model'",
                "    provider = 'test-provider'",
                "    def __init__(self):",
                "        self.stream_delta_callback = None",
                "    def run_conversation(self, user_message, conversation_history, task_id, persist_user_message):",
                "        if self.stream_delta_callback:",
                "            self.stream_delta_callback('Partial answer before the failure. ')",
                "        return {",
                "            'final_response': 'Gateway rejected the turn: 403 missing_token_budget',",
                "            'messages': [],",
                "            'api_calls': 1,",
                "            'completed': False,",
                "            'failed': True,",
                "            'error': '403 missing_token_budget',",
                "        }",
                "from acp_adapter.session import SessionManager, SessionState",
                "from acp_adapter.server import HermesACPAgent",
                "from acp.schema import TextContentBlock",
                "session_id = 'sanity-failed-turn'",
                "fake_agent = FakeAgent()",
                "manager = SessionManager()",
                "state = SessionState(",
                "    session_id=session_id,",
                "    agent=fake_agent,",
                "    cwd='/tmp',",
                "    model='test-model',",
                "    cancel_event=threading.Event(),",
                ")",
                "with manager._lock:",
                "    manager._sessions[session_id] = state",
                "server = HermesACPAgent(session_manager=manager)",
                "server.on_connect(FakeConn())",
                "response = asyncio.run(server.prompt(",
                "    [TextContentBlock(type='text', text='please fail after streaming')],",
                "    session_id=session_id,",
                "))",
                "def update_kind(update):",
                "    return getattr(update, 'session_update', None) or getattr(update, 'sessionUpdate', None)",
                "def update_text(update):",
                "    content = getattr(update, 'content', None)",
                "    if content is None:",
                "        return ''",
                "    blocks = content if isinstance(content, list) else [content]",
                "    return ''.join(getattr(block, 'text', '') or '' for block in blocks)",
                "chunks = [update_text(u) for _, u in RECORDED if update_kind(u) == 'agent_message_chunk']",
                "STREAMED = 'Partial answer before the failure. '",
                "FAILURE = 'Gateway rejected the turn: 403 missing_token_budget'",
                "assert chunks and chunks[0] == STREAMED, chunks",
                "assert chunks[-1] == '\\n\\n' + FAILURE, chunks",
                "assert sum(1 for c in chunks if FAILURE in c) == 1, chunks",
                "assert response.stop_reason == 'end_turn', response.stop_reason",
                "print('acp failed-turn probe ok')",
            ]
        ),
        check=False,
    )
    assert failed_turn_probe.returncode == 0, (
        failed_turn_probe.stdout,
        failed_turn_probe.stderr,
    )
    assert "acp failed-turn probe ok" in failed_turn_probe.stdout

    print("Hermes agent image contract passed")


if __name__ == "__main__":
    main()
