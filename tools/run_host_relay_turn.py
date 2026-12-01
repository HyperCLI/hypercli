"""Run native SDK turns with --fixture, or supply MONO_CHECKOUT for the product relay."""
import argparse
import asyncio
import os
from pathlib import Path
import socket
import sys

async def cargo(port):
    env = {**os.environ, "HOST_TEST_WS": f"ws://127.0.0.1:{port}/ws",
           "HOST_TEST_PYTHON": sys.executable}
    # Used by the literal bare-program regression; independent of runner aliases.
    env["PATH"] = str(Path(sys.executable).parent) + os.pathsep + env["PATH"]
    process = await asyncio.create_subprocess_exec(
        "cargo", "test", "--locked", "-p", "hypercli-sdk", "--test",
        "host_relay_turn", "--", "--ignored", "--nocapture",
        cwd=Path(__file__).resolve().parents[1], env=env,
    )
    return await process.wait()


async def fixture():
    from host_relay_fixture import Fixture
    from websockets.asyncio.server import serve

    peer = Fixture()
    async with serve(peer.handle, "127.0.0.1", 0) as server:
        status = await cargo(server.sockets[0].getsockname()[1])
    if peer.errors:
        raise peer.errors[0]
    return status


async def run(mono):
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
            status = await cargo(port)
            if asks:
                raise AssertionError("ordinary consume dispatched an ask")
            return status
        finally:
            server.should_exit = True
            await serving


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--fixture", action="store_true", help="use independent public SDK wire peer")
    mode.add_argument("mono_checkout", nargs="?", type=Path, help="use this checkout's product relay")
    args = parser.parse_args()
    sys.exit(asyncio.run(fixture() if args.fixture else run(args.mono_checkout)))
