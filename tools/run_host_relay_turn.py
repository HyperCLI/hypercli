"""Run native SDK turns with --fixture, or supply MONO_CHECKOUT for the product relay."""
import argparse
import asyncio
import json
import os
from pathlib import Path
import socket
import sys
import shutil
import tarfile
import tempfile
from uuid import UUID


async def node_turn(root, env, cross):
    sdk = root / "ts-sdk"
    # Test the npm tarball's exports, worker and native dependency, outside the
    # SDK's self-reference. Ancestor node_modules supplies the locked npm ci deps.
    with tempfile.TemporaryDirectory(dir=sdk) as tmp:
        consumer = Path(tmp)
        npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
        pack = await asyncio.create_subprocess_exec(
            npm, "pack", "--ignore-scripts", "--silent", "--pack-destination", tmp, cwd=sdk)
        if await pack.wait():
            return pack.returncode
        scope = consumer / "node_modules/@hypercli.com"
        scope.mkdir(parents=True)
        with tarfile.open(next(consumer.glob("*.tgz"))) as archive:
            archive.extractall(scope, filter="data")
        (scope / "package").rename(scope / "sdk")
        (consumer / "package.json").write_text('{"name":"wire-test","type":"module"}')
        if cross:
            peer = consumer / "host-cross.mjs"
            shutil.copy(sdk / "tests/fixtures/host-cross.mjs", peer)
            process = await asyncio.create_subprocess_exec(
                "cargo", "test", "--locked", "-p", "hypercli-sdk", "--test",
                "host_cross_turn", "--", "--ignored", "--nocapture", cwd=root,
                env={**env, "HOST_TEST_NODE_PEER": str(peer)})
            return await process.wait()
        (consumer / "tests").mkdir()
        shutil.copy(sdk / "tests/integration/host-turn.test.ts", consumer / "tests")
        process = await asyncio.create_subprocess_exec(
            "node", sdk / "node_modules/vitest/vitest.mjs", "run", "--root", tmp, "host-turn.test.ts",
            cwd=consumer, env=env)
        return await process.wait()

async def cli_turn(proxy, port):
    """Run the exported hyper-proxy with no checkout dependencies on its path."""
    with tempfile.TemporaryDirectory() as home:
        env = {"HOME": home, "PATH": os.environ["PATH"], "HYPER_AGENTS_API_BASE": f"http://127.0.0.1:{port}/agents"}
        publisher = await asyncio.create_subprocess_exec(
            proxy, "workstation", "470a6379-999d-4108-98ce-4016e4c34cf6",
            "exec", "--", sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'\\xff'); sys.exit(7)",
            env={**env, "HYPER_API_KEY": "test-owner"}, stdout=asyncio.subprocess.PIPE)
        try:
            exposure = str(UUID((await asyncio.wait_for(publisher.stdout.readline(), 10)).decode().strip()))
            consumer = await asyncio.create_subprocess_exec(proxy, "exec", exposure, "--json",
                env={**env, "HYPER_ACP_WS_URL": f"ws://127.0.0.1:{port}/ws?token=acp-only#attachment",
                     "HYPER_AGENTS_API_KEY": "test-runtime", "HYPER_HOST_RUNTIME_PROOF": "test-proof"},
                stdout=asyncio.subprocess.PIPE)
            try:
                out, _ = await asyncio.wait_for(consumer.communicate(), 20)
                assert consumer.returncode == 7 and json.loads(out) == {
                    "stdoutBase64": "/w==", "stderrBase64": "", "exitCode": 7}, (consumer.returncode, out)
            finally:
                if consumer.returncode is None:
                    consumer.kill()
                    await consumer.wait()
        finally:
            if publisher.returncode is None:
                publisher.terminate()
                await asyncio.wait_for(publisher.wait(), 10)
    print("exported hyper-proxy: publisher + consumer, stdout=ff exit=7")
    return 0


async def turn(port, sdk):
    # Windows venv python.exe launches a second interpreter. The worker-exit
    # witness must see the actual share worker as its immediate parent.
    command_python = sys._base_executable if os.name == "nt" else sys.executable
    env = {**os.environ, "HOST_TEST_WS": f"ws://127.0.0.1:{port}/ws",
           "HOST_TEST_PYTHON": command_python}
    # Used by the literal bare-program regression; independent of runner aliases.
    env["PATH"] = str(Path(sys.executable).parent) + os.pathsep + env["PATH"]
    root = Path(__file__).resolve().parents[1]
    if sdk in ("node", "cross"):
        return await node_turn(root, env, cross=sdk == "cross")
    process = await asyncio.create_subprocess_exec(
        "cargo", "test", "--locked", "-p", "hypercli-sdk", "--test",
        "host_relay_turn", "--", "--ignored", "--nocapture", cwd=root, env=env)
    return await process.wait()


async def proxy_turn(port, proxy):
    """The Rust binary on both sides: the legacy positional publisher consumed
    by the new exec client mode, through the same fixture relay."""
    with tempfile.TemporaryDirectory() as home:
        env = {"HOME": home, "PATH": os.environ["PATH"],
               "HYPER_AGENTS_API_BASE": f"http://127.0.0.1:{port}/agents"}
        publisher = await asyncio.create_subprocess_exec(
            str(proxy), "workstation", "470a6379-999d-4108-98ce-4016e4c34cf6",
            "exec", "--", sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'\\xff'); sys.exit(7)",
            env={**env, "HYPER_API_KEY": "test-owner"}, stdout=asyncio.subprocess.PIPE,
            stdin=asyncio.subprocess.DEVNULL)
        try:
            # The legacy positional publisher prints the bare exposure UUID.
            exposure = (await asyncio.wait_for(publisher.stdout.readline(), 10)).decode().strip()
            consumer = await asyncio.create_subprocess_exec(
                str(proxy), "exec", exposure, "--json",
                env={**env, "HYPER_ACP_WS_URL": f"ws://127.0.0.1:{port}/ws?token=acp-only#attachment",
                     "HYPER_AGENTS_API_KEY": "test-runtime", "HYPER_HOST_RUNTIME_PROOF": "test-proof"},
                stdout=asyncio.subprocess.PIPE)
            out, _ = await asyncio.wait_for(consumer.communicate(), 20)
            assert consumer.returncode == 7 and json.loads(out) == {
                "exitCode": 7, "stdoutBase64": "/w==", "stderrBase64": ""}, (consumer.returncode, out)
        finally:
            if publisher.returncode is None:
                publisher.terminate()
                await asyncio.wait_for(publisher.wait(), 10)
    print("hyper-proxy: legacy publisher + exec client mode, stdout=ff exit=7")
    return 0


async def fixture(sdk, cli=None):
    from host_relay_fixture import Fixture
    from websockets.asyncio.server import serve

    peer = Fixture()
    async with serve(peer.handle, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        status = await cli_turn(cli, port) if cli else await turn(port, sdk)
        proxy = Path(__file__).resolve().parents[1] / "target" / "debug" / "hyper-proxy"
        if proxy.is_file():
            status = (await proxy_turn(port, proxy)) or status
        else:
            print(f"hyper-proxy client turn skipped: {proxy} is not built")
    if peer.errors:
        raise peer.errors[0]
    return status


async def run(mono, sdk):
    import uvicorn
    backend = mono.resolve() / "agents/backend"
    if not (backend / "hosts/service.py").is_file():
        raise SystemExit(f"missing product host relay in {backend}")
    sys.path.insert(0, str(backend))
    from hosts.forwards import Runtime
    from hosts.service import create_app

    agent = "470a6379-999d-4108-98ce-4016e4c34cf6"
    identities = {
        "test-runtime": ("owner", agent),
        "test-sibling": ("owner", "sibling"),
        "test-foreign": ("other-owner", agent),
    }

    async def authenticate(role, key, proof):
        if role == "host" and key == "test-owner":
            return "owner"
        if role == "runtime" and proof == "test-proof":
            return Runtime(*identities[key], key)
        raise PermissionError()

    asks = []
    async def reject_ask(*args):
        asks.append(args)
        return False

    app = create_app(authenticate, lambda owner, a: owner == "owner" and a == agent, reject_ask)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        sock.listen()
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(app, ws="wsproto", log_level="warning"))
        serving = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            status = await turn(port, sdk)
            if asks:
                raise AssertionError("ordinary consume dispatched an ask")
            return status
        finally:
            server.should_exit = True
            await serving


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    consumer = parser.add_mutually_exclusive_group()
    consumer.add_argument("--sdk", choices=["rust", "node", "cross"], default="rust")
    consumer.add_argument("--cli", type=Path, help="exercise the exported Linux hyper-proxy against --fixture")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--fixture", action="store_true", help="use independent public SDK wire peer")
    mode.add_argument("mono_checkout", nargs="?", type=Path, help="use this checkout's product relay")
    args = parser.parse_args()
    if args.cli and not args.fixture:
        parser.error("--cli requires --fixture")
    sys.exit(asyncio.run(fixture(args.sdk, args.cli) if args.fixture else run(args.mono_checkout, args.sdk)))
