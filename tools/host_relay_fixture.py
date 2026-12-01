"""Loopback wire peer for public SDK CI. Not a product relay or identity service."""
import asyncio
import json
import time
from dataclasses import dataclass, field
from uuid import uuid4

from websockets.exceptions import ConnectionClosed


def uid():
    return str(uuid4())


async def send(ws, kind, **fields):
    await ws.send(json.dumps(dict(type=kind, **fields)))


@dataclass
class Offer:
    host: object
    name: str
    operation: dict
    runtime: object = None
    streams: set = field(default_factory=set)


class Fixture:
    def __init__(self):
        self.offers = {}
        self.tickets = {}
        self.errors = []

    async def close(self, exposure):
        offer = self.offers.pop(exposure, None)
        if offer is None:
            return
        sockets = set(offer.streams)
        if offer.runtime:
            sockets.add(offer.runtime)
        await asyncio.gather(*(ws.close(1001) for ws in sockets))

    async def host(self, ws, hello):
        assert hello["bearer"] == "test-owner"
        await send(ws, "advertised", host_proof="fixture-generation")
        try:
            async for text in ws:
                msg = json.loads(text)
                kind = msg["type"]
                if kind == "ping":
                    await send(ws, "pong")
                elif kind == "publish":
                    op = msg["operation"]
                    assert msg["agent"] == "470a6379-999d-4108-98ce-4016e4c34cf6"
                    if op["kind"] == "connect" and any(
                        x.host is ws and x.runtime is None and x.operation == op
                        for x in self.offers.values()
                    ):
                        await send(ws, "unavailable", publisher=msg["publisher"])
                        continue
                    exposure = uid()
                    self.offers[exposure] = Offer(ws, hello["name"], op)
                    await send(ws, "published", publisher=msg["publisher"], exposure=exposure)
                else:
                    assert kind == "withdraw"
                    await self.close(msg["exposure"])
        finally:
            for key, offer in list(self.offers.items()):
                if offer.host is ws:
                    await self.close(key)

    async def runtime(self, ws, lookup):
        assert "type" not in lookup, "ordinary consume must never ask"
        matches = [(key, offer) for key, offer in self.offers.items()
                   if offer.runtime is None and
                   (lookup.get("exposure") == key or
                    (lookup.get("name") == offer.name and lookup.get("operation") == offer.operation))]
        if (len(matches) != 1 or lookup["bearer"] != "test-runtime"
                or lookup["proof"] != "test-proof"):
            await ws.close(1008)
            return
        exposure, offer = matches[0]
        if lookup.get("kind") == "exec_with_stdin" and not offer.operation.get("piped_stdin"):
            await ws.close(1008)
            return
        offer.runtime = ws
        await send(offer.host, "claimed", exposure=exposure, handle=exposure,
                   expires_at_ms=int(time.time() * 1000) + 30000)
        await send(ws, "approved", operation=offer.operation)
        async for text in ws:
            msg = json.loads(text)
            if msg["type"] == "ping":
                await send(ws, "pong")
            elif msg["type"] == "open":
                sockets = {}
                paired = asyncio.Event()
                for role, control in [("runtime", ws), ("host", offer.host)]:
                    ticket = uid()
                    self.tickets[ticket] = (offer, role, sockets, paired)
                    await send(control, "open", ticket=ticket, handle=exposure, client_id=msg["client_id"])
            else:
                assert msg["type"] == "ready"

    async def leg(self, ws, hello):
        offer, role, sockets, paired = self.tickets.pop(hello["ticket"])
        assert hello["role"] == role
        assert hello["bearer"] == ("test-owner" if role == "host" else "test-runtime")
        sockets[role] = ws
        offer.streams.add(ws)
        try:
            if len(sockets) == 2:
                await asyncio.gather(*(peer.send("ready") for peer in sockets.values()))
                paired.set()
            await asyncio.wait_for(paired.wait(), 5)
            other = sockets["host" if role == "runtime" else "runtime"]
            async for data in ws:
                assert isinstance(data, bytes)
                await other.send(data)
        finally:
            offer.streams.discard(ws)
            for peer in sockets.values():
                if peer is not ws:
                    await peer.close()

    async def handle(self, ws):
        try:
            hello = json.loads(await ws.recv())
            if ws.request.path == "/ws/hosts/streams":
                await self.leg(ws, hello)
            elif hello["role"] == "host":
                await self.host(ws, hello)
            else:
                await self.runtime(ws, hello)
        except ConnectionClosed:
            pass
        except Exception as error:
            self.errors.append(error)
            raise
