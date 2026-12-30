"""Two disposable loopback worlds. No external host, socket or credential options."""
import argparse
import asyncio
from contextlib import AsyncExitStack
import gc
from hashlib import sha256
import json
from pathlib import Path
import resource
import sys
from time import perf_counter
import tracemalloc

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "relay"))
from server import Config, World, application
from test_server import ORIGIN, EVENT, bearer, member


def check(condition):
    if not condition:
        raise AssertionError("Unexpected relay routing, lifetime or response")


async def module(client, role, world, user, key):
    async with client.post("/v1/ticket", headers={"Origin": ORIGIN, **bearer(key)},
                           json={"role": role, "id": user, "world": world, "protocol": 1}) as response:
        check(response.status == 200)
        ticket = (await response.json())["ticket"]
    ws = await client.ws_connect("/v1/module", origin=ORIGIN)
    await ws.send_str(ticket)
    check((await ws.receive_json(timeout=5))["ready"] is True)
    return ws


async def subscribe(client, key, library=False):
    headers = {**bearer(key), "X-Call-Notes-Protocol": "2" if library else "1"}
    return await client.ws_connect("/v2/library" if library else "/v1/events", headers=headers)


async def attach(client, world, user, key):
    publisher = await module(client, "player", world, user, key)
    await publisher.send_json({"library": 2, "enable": True})
    events = await subscribe(client, key)
    check(await publisher.receive_json(timeout=5) == {"listening": True})
    library = await subscribe(client, key, True)
    return publisher, events, library


async def deliver(identity, sockets, step):
    world, user, _ = identity
    publisher, events, library = sockets
    event = {**EVENT, "id": f"{world}_{user}_{step}"}
    await publisher.send_json(event)
    check(await events.receive_json(timeout=5) == event)
    if step % 10 == 0:
        await library.send_json({"op": "list"})
        req = await publisher.receive_json(timeout=5)
        check(req["request"] == {"op": "list"})
        answer = {"op": "list", "world": world, "user": user, "name": event["id"],
                  "gm": False, "players": [], "docs": [], "truncated": False}
        envelope = {"library": 2, "session": req["session"]}
        payload = json.dumps(answer)
        await publisher.send_json({**envelope, "chunk": payload[:20], "last": False})
        await publisher.send_json({**envelope, "invalidate": True})
        await publisher.send_json({**envelope, "chunk": payload[20:], "last": True})
        check(await library.receive_json(timeout=5) == answer)
        check(await library.receive_json(timeout=5) == {"op": "invalidate"})


async def revoked(client, identity, sockets):
    async def closed(socket):
        check((await socket.receive(timeout=5)).data == 1008)
    await asyncio.gather(*(closed(socket) for socket in sockets))
    for library in (False, True):
        try:
            await subscribe(client, identity[2], library)
        except aiohttp.WSServerHandshakeError as e:
            check(e.status == 403)
        else:
            raise AssertionError("Revoked grant was accepted")


async def cycle(client, gms, count, rounds, generation, samples):
    # Same user IDs across two worlds, fresh keys for every generation.
    identities = [(world, f"p{i}", sha256(f"{world}/{i}/{generation}".encode()).hexdigest())
                  for world in gms for i in range(count)]
    for name, gm in gms.items():
        await gm.send_json({"players": [member(user, key, world)
                                        for world, user, key in identities if name == world]})
    sockets = await asyncio.gather(*(attach(client, *identity) for identity in identities))
    for step in range(rounds):
        before = perf_counter()
        await asyncio.gather(*(deliver(identity, peers, step) for identity, peers in zip(identities, sockets)))
        samples.append((perf_counter() - before) * 1000)
    for gm in gms.values():
        await gm.send_json({"players": []})
    await asyncio.gather(*(revoked(client, identity, peers) for identity, peers in zip(identities, sockets)))


async def run(args):
    async def upstream(_):
        return web.Response()

    worlds = (World("game", "a" * 64), World("table", "b" * 64))
    mock = web.Application()
    mock.router.add_get("/", upstream)
    tracemalloc.start()
    async with AsyncExitStack() as stack:
        local = await stack.enter_async_context(TestServer(mock, host="127.0.0.1"))
        config = Config(ORIGIN, worlds, foundry_url=str(local.make_url("/")),
                        auth_attempts_per_minute=100000, auth_global_per_minute=100000)
        relay = await stack.enter_async_context(TestServer(application(config), host="127.0.0.1"))
        client = await stack.enter_async_context(aiohttp.ClientSession(base_url=str(relay.make_url("/"))))
        gms = {w.world: await module(client, "gm", w.world, "gm", w.gm_secret) for w in worlds}
        for gm in gms.values():
            stack.push_async_callback(gm.close)
        await cycle(client, gms, args.players, 3, -1, [])
        gc.collect()
        baseline = tracemalloc.get_traced_memory()[0]
        tracemalloc.reset_peak()
        samples = []
        start = perf_counter()
        for generation in range(args.cycles):
            await cycle(client, gms, args.players, args.rounds, generation, samples)
        elapsed = perf_counter() - start
        samples.sort()
        n = 2 * args.players
        result = dict(players=n, seconds=round(elapsed, 3), events=n * len(samples),
                      invalidated_lists=n * args.cycles * ((args.rounds + 9) // 10),
                      closed_sockets=n * 3 * args.cycles, rejected_grants=n * 2 * args.cycles,
                      batch_ms={str(p): round(samples[(len(samples) - 1) * p // 100], 3)
                                for p in (50, 95, 100)})
        del samples
        gc.collect()
        live, peak = tracemalloc.get_traced_memory()
        result.update(warm_bytes=baseline, retained_delta_bytes=live - baseline, peak_bytes=peak,
                      peak_rss_bytes=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss *
                      (1 if sys.platform == "darwin" else 1024))
        print(json.dumps(result))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--players", type=int, default=3, help="Players per world")
    parser.add_argument("--rounds", type=int, default=100, help="Concurrent batches per cycle")
    parser.add_argument("--cycles", type=int, default=10, help="Fresh roster generations")
    args = parser.parse_args()
    if not (1 <= args.players <= 12 and 1 <= args.rounds <= 1000 and 1 <= args.cycles <= 100):
        parser.error("Expected 1–12 players, 1–1000 rounds and 1–100 cycles")
    asyncio.run(run(args))
