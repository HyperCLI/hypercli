"""Offline contract for the generated in-image probes (no image required).

The per-runtime image tests build Python probes as strings and run them inside
the image, so a name that no longer exists only fails in CI. Evaluate the
generators here without Docker and fail on a dangling name.

Standard library only, like the image tests it guards, so CI runs it with the
plain interpreter: ``python3 -m unittest test_probe_contract`` from here.
"""
from __future__ import annotations

import ast
import builtins
import json
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import testlib


ROOT = Path(__file__).resolve().parent


def undefined_names(source: str) -> set[str]:
    """Names a probe reads without defining or importing (scope is lenient)."""
    tree = ast.parse(source)
    defined = set(dir(builtins))
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            defined.add(node.id)
            continue
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            defined.add(node.name)
            if isinstance(node, ast.ClassDef):
                continue
            args = node.args
        elif isinstance(node, ast.Lambda):
            args = node.args
        elif isinstance(node, ast.Import):
            for alias in node.names:
                defined.add((alias.asname or alias.name).split(".")[0])
            continue
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                defined.add(alias.asname or alias.name)
            continue
        elif isinstance(node, ast.ExceptHandler) and node.name:
            defined.add(node.name)
            continue
        else:
            continue
        for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs]:
            defined.add(arg.arg)
        for arg in (args.vararg, args.kwarg):
            if arg:
                defined.add(arg.arg)
    return {
        node.id for node in ast.walk(tree)
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id not in defined
    }


def check(source: str, label: str) -> None:
    compile(source, label, "exec")
    dangling = undefined_names(source)
    assert not dangling, f"{label} reads undefined names: {sorted(dangling)}"


def accepted_keywords(source: str) -> dict[str, set[str]]:
    """Keyword names each top-level function in `source` accepts ("**" = any)."""
    tree = ast.parse(source)
    return {
        node.name: {arg.arg for arg in [*node.args.args, *node.args.kwonlyargs]}
        | ({"**"} if node.args.kwarg else set())
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
    }


def unsupported_keywords(tree: ast.AST, definitions: dict[str, set[str]]) -> list[str]:
    """`line callee keyword` for every call passing a keyword the callee lacks."""
    bad = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        function = node.func
        if isinstance(function, ast.Name):
            callee = function.id
        elif (
            isinstance(function, ast.Attribute)
            and isinstance(function.value, ast.Name)
            and function.value.id == "testlib"
        ):
            callee = function.attr
        else:
            continue
        accepted = definitions.get(callee)
        if accepted is None:
            continue
        bad += [
            f"{node.lineno} {callee} {keyword.arg}"
            for keyword in node.keywords
            if keyword.arg is not None and keyword.arg not in accepted and "**" not in accepted
        ]
    return bad


def scanned_sources() -> list[tuple[str, str]]:
    """`(label, source)` of every file whose calls into testlib must be valid.

    Every top-level test file is scanned, testlib itself included: it calls
    its own helpers, and the last regression was one of those calls.
    """
    return [
        *[(path.name, path.read_text(encoding="utf-8")) for path in sorted(ROOT.glob("*.py"))],
        *[
            (f"{path.parent.name}/test.py", path.read_text(encoding="utf-8"))
            for path in sorted(ROOT.glob("*/test.py"))
        ],
    ]


class ProbeContractTests(unittest.TestCase):
    def test_native_buzz_fixture_matches_image_contract(self):
        fixture = ROOT.parents[1] / "rs-sdk/tests/fixtures/buzz-launch-contract.json"
        for runtime, cli in (("claude-code", "claude"), ("codex", "codex")):
            path = f"/opt/hypercli/bin/{cli}"
            expected = {"uid": 1000, "env": {
                "BUZZ_ACP_AGENT_COMMAND": path, "BUZZ_ACP_AGENT_ARGS": ""},
                "executables": {"/usr/local/bin/hyper-acp": True, path: True}}
            with self.subTest(runtime=runtime), \
                    patch.dict("os.environ", HYPERCLI_TEST_LAUNCH_CONTRACT=str(fixture)), \
                    patch.object(testlib, "run_python", return_value=expected), \
                    patch.object(testlib, "run"):
                testlib.assert_buzz_launch_contract("fixture", runtime=runtime)

    def test_handshake_does_not_hide_failed_exit(self):
        child = """
import sys
sys.stdin.readline()
print('{"id":1,"result":{"userAgent":"fixture"}}', flush=True)
sys.stdin.readline()
sys.exit(42)
"""
        result = subprocess.run([
            sys.executable, str(ROOT / "native_acp_setup.py"), "codex-initialize",
            json.dumps([sys.executable, "-c", child]),
        ], capture_output=True, text=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("status 42", result.stderr)
        self.assertFalse(result.stdout)

    def test_native_image_commands(self):
        for cli in ("claude", "codex"):
            with self.subTest(cli=cli):
                recipe = (ROOT / cli / "Dockerfile").read_text()
                self.assertIn(f"HYPER_ACP_AGENT_COMMAND=/opt/hypercli/bin/{cli} ", recipe)
                self.assertIn("HYPER_ACP_AGENT_ARGS=\n", recipe)
                self.assertNotIn("npm install", recipe)
                self.assertIn("sha256sum -c", recipe)
                for arch in ("amd64", "arm64"):
                    self.assertIn(f"{arch})", recipe)

    def test_native_handshakes(self):
        for cli, reply in (
            ("claude", {"type": "control_response", "response": {
                "request_id": "initialize", "subtype": "success",
                "response": {"commands": [], "models": [], "agents": [], "account": {},
                             "output_style": "default", "available_output_styles": []}}}),
            ("codex", {"id": 1, "result": {"userAgent": "fixture"}}),
        ):
            child = """
import json, sys
cli, reply, *args = sys.argv[1:]
request = json.loads(sys.stdin.readline())
if cli == 'claude':
    assert '--print' in args
    for flag in ('--input-format', '--output-format'):
        assert args[args.index(flag)+1] == 'stream-json'
    assert request == {'type':'control_request', 'request_id':'initialize',
                       'request':{'subtype':'initialize', 'hooks':{}}}
else:
    assert args == ['app-server', '--listen', 'stdio://']
    assert 'jsonrpc' not in request
    assert request['method'] == 'initialize' and request['id'] == 1
    assert request['params']['capabilities']['experimentalApi']
    assert 'protocolVersion' not in request['params']
print(reply, flush=True)
sys.stdin.read()
"""
            for ok in (True, False):
                with self.subTest(cli=cli, ok=ok):
                    response = reply if ok else {"id": 1, "error": {"code": -32601},
                        "type": "control_response", "response": {
                            "request_id": "initialize", "subtype": "error"}}
                    result = subprocess.run([
                        sys.executable, str(ROOT / "native_acp_setup.py"), f"{cli}-initialize",
                        json.dumps([sys.executable, "-c", child, cli, json.dumps(response)]),
                    ], capture_output=True, text=True, timeout=10)
                    if ok:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual(json.loads(result.stdout), {"initialized": cli})
                    else:
                        self.assertNotEqual(result.returncode, 0)

    def test_common_generated_probe_is_self_contained(self):
        check(testlib.COMMON_PROBE, "common generated probe")

    def test_pi_generated_probe_is_self_contained(self):
        # Evaluate the actual generator without executing Docker or the ACP child.
        path = ROOT / "pi" / "test.py"
        tree = ast.parse(path.read_text(encoding="utf-8"))
        assignment = next(
            node for node in tree.body if isinstance(node, ast.Assign)
            and any(isinstance(target, ast.Name) and target.id == "probe" for target in node.targets)
        )
        probe = eval(compile(ast.Expression(assignment.value), str(path), "eval"), vars(testlib))
        check(probe, "pi generated probe")

    def test_runtime_home_generated_probes_are_self_contained(self):
        import test_runtime_home

        probes = []

        def capture(*args, **kwargs):
            if "-c" in args:
                probes.append(args[args.index("-c") + 1])
            return SimpleNamespace(returncode=1)

        with patch.object(test_runtime_home, "docker", capture):
            for runtime, (_, default, _, _) in test_runtime_home.ROOTS.items():
                with patch.object(test_runtime_home, "image_config", lambda image: {
                    "Env": [f"HYPER_RUNTIME_HOME={default}"], "Entrypoint": ["/entrypoint"],
                }):
                    test_runtime_home.assert_runtime_home(runtime, "offline-image")
        assert probes
        for index, probe in enumerate(probes):
            check(probe, f"runtime-home generated probe #{index}")

    def test_runtime_tests_call_testlib_with_accepted_keywords(self):
        """A keyword the callee no longer accepts only fails inside the built image."""
        definitions = accepted_keywords(Path(testlib.__file__).read_text(encoding="utf-8"))
        definitions |= accepted_keywords((ROOT / "test_runtime_home.py").read_text(encoding="utf-8"))
        assert {"assert_common_contract", "assert_workspace_persistence", "assert_runtime_home"} <= set(definitions)
        bad = [
            f"{label}: {found}"
            for label, source in scanned_sources()
            if (found := unsupported_keywords(ast.parse(source), definitions))
        ]
        assert not bad, bad

    def test_the_guard_scans_testlib_itself_and_every_runtime(self):
        labels = {label for label, _ in scanned_sources()}
        assert {
            "testlib.py", "test_runtime_home.py", "test_auth_contract.py",
            "buzz-agent/test.py", "opencode/test.py", "pi/test.py",
        } <= labels

    def test_keyword_guard_catches_the_regression_it_exists_for(self):
        definitions = accepted_keywords(
            "def assert_workspace_persistence(image): pass\n"
            "def f(a, **keywords): pass\n"
            "def g(image, /): pass\n"
        )
        stale = "assert_workspace_persistence(image, runtime=runtime)"
        assert unsupported_keywords(ast.parse(stale), definitions) == [
            "1 assert_workspace_persistence runtime"
        ]
        valid = "assert_workspace_persistence(image)\nf(1, anything=2)\ng(1)\nh(1, x=2)"
        assert unsupported_keywords(ast.parse(valid), definitions) == []
        # A positional-only parameter is not a keyword, and testlib.g(...) is a call.
        assert unsupported_keywords(ast.parse("g(image=1)"), definitions) == ["1 g image"]
        assert unsupported_keywords(ast.parse("testlib.g(image=1)"), definitions) == ["1 g image"]

    def test_maintainer_docs_do_not_restore_local_persona_contract(self):
        for path in (ROOT / "AGENTS.md", ROOT / "README.md"):
            text = path.read_text(encoding="utf-8")
            for command in ("hyper persona resolve", "hyper whoami", "hyper session messages"):
                assert command in text, f"{command} missing from {path}"
            for marker in ("~/.hypercli/USER.md", "~/.hypercli/SOUL.md", "HYPER_AGENT_ROLE"):
                assert marker not in text, f"retired marker {marker} returned in {path}"


if __name__ == "__main__":
    unittest.main()
