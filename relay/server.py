"""Isolated worlds on one Foundry instance. No chat history, disk queue or credential logging."""
from __future__ import annotations

import argparse
import asyncio
from collections import deque
from dataclasses import dataclass
import hashlib
import hmac
from ipaddress import ip_address
import json
from math import ceil
from pathlib import Path
import re
import secrets
import ssl
import time
import unicodedata
from urllib.parse import urlsplit

import aiohttp
from aiohttp import web
import yaml

TITLE = "PW: Quill (Relay)"
HEX = re.compile(r"[0-9a-f]{64}")
ID = re.compile(r"[a-zA-Z0-9_-]{1,64}")
PROTOCOL = 1
PROTOCOL_HEADER = "X-Call-Notes-Protocol"
MARKERS = {
    "encounter_start": "Encounter started",
    "encounter_end": "Encounter ended",
    "round": r"Round [1-9][0-9]{0,4}",
}
KINDS = frozenset("chat roll attack damage spell check save initiative healing action hero_point turn".split()) | MARKERS.keys()


@dataclass(frozen=True)
class World:
    world: str
    gm_secret: str

    def __post_init__(self):
        if not ID.fullmatch(self.world) or not HEX.fullmatch(self.gm_secret):
            raise ValueError("Set world ID and a 64-character lowercase hex GM key.")


@dataclass(frozen=True)
class Config:
    foundry_origin: str
    worlds: tuple[World, ...]
    foundry_url: str = "http://localhost:30000"
    listen: str = "127.0.0.1"
    port: int = 8443
    tls_certificate: str | None = None
    tls_key: str | None = None
    auth_attempts_per_minute: int = 120
    auth_global_per_minute: int = 600
    trusted_proxies: tuple[str, ...] = ()

    def __post_init__(self):
        if not self.worlds or len({w.world for w in self.worlds}) != len(self.worlds):
            raise ValueError("Configure one or more distinct worlds.")
        if len({w.gm_secret for w in self.worlds}) != len(self.worlds):
            raise ValueError("Give each world a different GM key.")
        if not isinstance(self.listen, str) or not self.listen.strip() or type(self.port) is not int or not 1 <= self.port <= 65535:
            raise ValueError("Invalid listener address or port.")
        for limit in (self.auth_attempts_per_minute, self.auth_global_per_minute):
            if type(limit) is not int or not 1 <= limit <= 100000:
                raise ValueError("Authentication limits must be positive integers up to 100000.")
        for proxy in self.trusted_proxies:
            if not isinstance(proxy, str) or "%" in proxy or ip_address(proxy).is_unspecified:
                raise ValueError("Use exact IP addresses for trusted proxies.")
        if self.tls_certificate is not None or self.tls_key is not None:
            if not all(isinstance(v, str) and v.strip() for v in (self.tls_certificate, self.tls_key)):
                raise ValueError("Configure both TLS paths or omit both.")
        if not isinstance(self.foundry_origin, str) or not isinstance(self.foundry_url, str):
            raise ValueError("Expected Foundry URLs as strings.")
        origin = urlsplit(self.foundry_origin)
        if (origin.scheme != "https" or not origin.hostname or origin.username is not None
                or self.foundry_origin != "https://" + origin.netloc):
            raise ValueError("foundry_origin must be an exact HTTPS origin with no path.")
        url = urlsplit(self.foundry_url)
        if url.scheme not in ("http", "https") or not url.hostname or url.username is not None or url.query or url.fragment:
            raise ValueError("foundry_url must be a trusted Foundry URL without credentials.")

    @classmethod
    def read(cls, path):
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("Expected a configuration mapping.")
        if any(key in data and data[key] is None for key in ("tls_key", "tls_certificate")):
            raise ValueError("Omit both TLS settings for proxy termination.")
        # Accept existing single-world deployments.
        if "worlds" not in data and "world" in data and "gm_secret" in data:
            data["worlds"] = [{"world": data.pop("world"), "gm_secret": data.pop("gm_secret")}]
        if not isinstance(data.get("worlds"), list):
            raise ValueError("Expected a list of worlds.")
        if "trusted_proxies" in data:
            if not isinstance(data["trusted_proxies"], list):
                raise ValueError("Expected a list of trusted proxy IP addresses.")
            data["trusted_proxies"] = tuple(data["trusted_proxies"])
        data["worlds"] = tuple(World(**world) for world in data["worlds"])
        return cls(**data)

    def tls_context(self, directory):
        if self.tls_certificate is None:
            return None
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(directory / self.tls_certificate, directory / self.tls_key)
        return context


def limited(seconds):
    return web.HTTPTooManyRequests(headers={"Retry-After": str(max(1, ceil(seconds))),
                                            "Cache-Control": "no-store"})


class AuthLimits:
    """Bound all three handshake paths together, before reads or token checks."""

    def __init__(self, cfg):
        self.proxies = {ip_address(addr) for addr in cfg.trusted_proxies}
        self.source_limit = cfg.auth_attempts_per_minute
        self.global_limit = cfg.auth_global_per_minute
        self.history = deque()
        self.sources = {}

    def source(self, request):
        peer = request.remote or "unknown"
        if self.proxies:
            try:
                forwarded = request.headers.getall("X-Forwarded-For", [])
                # Only the last hop set by the explicitly trusted peer is usable.
                if len(forwarded) == 1 and ip_address(peer) in self.proxies:
                    addr = forwarded[0].rsplit(",", 1)[-1].strip()
                    if "%" not in addr:
                        return str(ip_address(addr))
            except ValueError:
                pass
        return peer

    def check(self, source, now):
        # Every accepted attempt has exactly one timestamp in each index.
        # Blocked attempts allocate no entries, even under IP address churn.
        while self.history and self.history[0][0] <= now - 60:
            _, old = self.history.popleft()
            self.sources[old].popleft()
            if not self.sources[old]:
                del self.sources[old]
        attempts = self.sources.get(source)
        if attempts and len(attempts) >= self.source_limit:
            raise limited(attempts[0] + 60 - now)
        if len(self.history) >= self.global_limit:
            raise limited(self.history[0][0] + 60 - now)
        self.history.append((now, source))
        self.sources.setdefault(source, deque()).append(now)


def valid_text(text, limit=100):
    return (type(text) is str and 0 < len(text) <= limit and text == text.strip()
            and not re.search(r"[a-fA-F0-9]{64}", text)
            and all(c not in "<>" and unicodedata.category(c) not in {"Cc", "Cs", "Cf", "Zl", "Zp"} for c in text))


def valid_id(value):
    return type(value) is str and bool(ID.fullmatch(value))


def valid_event(event):
    if type(event) is not dict or event.keys() - {"id", "kind", "user", "token", "text", "total"}:
        return False
    if not valid_id(event.get("id")) or type(event.get("kind")) is not str or event["kind"] not in KINDS:
        return False
    if not valid_text(event.get("user")) or not valid_text(event.get("text"), 1000):
        return False
    if "token" in event and not valid_text(event["token"]):
        return False
    if event["kind"] in MARKERS:
        return (event["user"] == "Encounter" and "total" not in event and "token" not in event
                and re.fullmatch(MARKERS[event["kind"]], event["text"]) is not None)
    if event["kind"] == "turn":
        return event["text"] == "Player turn" and "total" not in event
    if "total" in event:
        return event["kind"] != "chat" and type(event["total"]) is int and abs(event["total"]) <= 2147483647
    return True


def parse_roster(packet):
    if type(packet) is not dict or set(packet) != {"players"}:
        raise ValueError()
    players = packet["players"]
    if type(players) is not list or len(players) > 200:
        raise ValueError()
    by_id = {}
    for player in players:
        if type(player) is not dict or set(player) != {"id", "name", "token", "verifier"}:
            raise ValueError()
        user = player["id"]
        if (not valid_id(user) or user in by_id or not valid_text(player["name"])
                or (player["token"] != "" and not valid_text(player["token"]))
                or not HEX.fullmatch(player["verifier"])):
            raise ValueError()
        by_id[user] = player
    return by_id


class WorldSession:
    def __init__(self, cfg):
        self.cfg = cfg
        self.gm = None
        self.roster = {}
        self.tickets = {}
        self.publishers = {}
        self.desktops = {}

    def verify(self, user, secret):
        member = self.roster.get(user)
        if not self.gm or self.gm.closed or not member:
            return False
        digest = hashlib.sha256(f"cn-v1:{self.cfg.world}:{user}:{secret}".encode()).hexdigest()
        return hmac.compare_digest(member["verifier"], digest)

    async def replace_roster(self, updated):
        self.roster = updated
        invalid = []
        for group in (self.desktops, self.publishers):
            for user, (version, ws) in list(group.items()):
                if updated.get(user, {}).get("verifier") != version:
                    del group[user]
                    invalid.append(ws)
        if not self.gm:
            self.tickets.clear()
        await asyncio.shield(asyncio.gather(*(ws.close(code=1008) for ws in invalid), return_exceptions=True))

    async def serve_module(self, ws, principal):
        try:
            if principal is None:
                if self.gm is not None:
                    raise ValueError()
                self.gm = ws
                await ws.send_json({"ready": True})
                async for frame in ws:
                    if frame.type != aiohttp.WSMsgType.TEXT:
                        break
                    await self.replace_roster(parse_roster(frame.json()))
            else:
                user, version = principal
                if user in self.publishers or self.roster.get(user, {}).get("verifier") != version:
                    raise ValueError()
                self.publishers[user] = (version, ws)
                await ws.send_json({"ready": True, "listening": user in self.desktops})
                async for frame in ws:
                    if frame.type != aiohttp.WSMsgType.TEXT or len(frame.data) > 16384:
                        break
                    if self.publishers.get(user) != (version, ws):
                        break
                    event = frame.json()
                    if not valid_event(event):
                        raise ValueError()
                    desktop = self.desktops.get(user)
                    if desktop and desktop[0] == version:
                        try:
                            await asyncio.wait_for(desktop[1].send_json(event, dumps=encode), 3)
                        except (ConnectionError, asyncio.TimeoutError):
                            await desktop[1].close(code=1011)
        finally:
            if self.gm is ws:
                self.gm = None
                await self.replace_roster({})
            else:
                for user, (_, current) in list(self.publishers.items()):
                    if current is ws:
                        del self.publishers[user]
                        # Never leave a connected indicator on a silent recorder.
                        desktop = self.desktops.pop(user, None)
                        if desktop:
                            await desktop[1].close(code=1008)

    async def notify(self, user, enabled):
        if user in self.publishers:
            _, publisher = self.publishers[user]
            try:
                await asyncio.wait_for(publisher.send_json({"listening": enabled}), 3)
            except (ConnectionError, asyncio.TimeoutError):
                await publisher.close(code=1011)


class Relay:
    def __init__(self, cfg):
        self.cfg = cfg
        self.worlds = {item.world: WorldSession(item) for item in cfg.worlds}
        self.sockets = set()
        self.limits = AuthLimits(cfg)
        self.pending = 0

    @web.middleware
    async def guard(self, request, handler):
        if request.method != "OPTIONS" and request.path in ("/v1/ticket", "/v1/module", "/v1/events"):
            self.limits.check(self.limits.source(request), time.monotonic())
        if request.query_string:
            raise web.HTTPBadRequest()
        return await handler(request)

    async def prepare(self, request, response):
        # The browser must be able to distinguish protocol and rate errors
        # from transport failures, including when rejected before authentication.
        if request.path in ("/v1/ticket", "/v1/events"):
            response.headers[PROTOCOL_HEADER] = str(PROTOCOL)
            response.headers["Cache-Control"] = "no-store"
        if request.path == "/v1/ticket" and request.headers.getall("Origin", []) == [self.cfg.foundry_origin]:
            response.headers.update({
                "Access-Control-Allow-Origin": self.cfg.foundry_origin,
                "Access-Control-Allow-Methods": "POST",
                "Access-Control-Allow-Headers": "Authorization, Content-Type",
                "Access-Control-Expose-Headers": f"Retry-After, {PROTOCOL_HEADER}",
            })

    @staticmethod
    def bearer(request):
        headers = request.headers.getall("Authorization", [])
        if len(headers) != 1 or not re.fullmatch("Bearer [0-9a-f]{64}", headers[0]):
            raise web.HTTPUnauthorized()
        return headers[0][7:]

    def origin(self, request):
        if request.headers.getall("Origin", []) != [self.cfg.foundry_origin]:
            raise web.HTTPForbidden()

    async def ticket(self, request):
        self.origin(request)
        if request.method == "OPTIONS":
            return web.Response(status=204)
        secret = self.bearer(request)
        try:
            auth = await asyncio.wait_for(request.json(), 5)
        except asyncio.TimeoutError:
            raise web.HTTPRequestTimeout()
        except (ValueError, RecursionError):
            raise web.HTTPBadRequest()
        if type(auth) is not dict:
            raise web.HTTPBadRequest()
        if type(auth.get("protocol")) is not int or auth["protocol"] != PROTOCOL:
            raise web.HTTPUpgradeRequired()
        if (set(auth) != {"id", "role", "world", "protocol"}
                or not valid_id(auth["id"]) or not valid_id(auth["world"]) or auth["world"] not in self.worlds):
            raise web.HTTPForbidden()
        world = self.worlds[auth["world"]]
        user = auth["id"]
        if auth["role"] == "gm" and hmac.compare_digest(secret, world.cfg.gm_secret):
            if world.gm is not None:
                raise web.HTTPConflict()
            # Probe reachability once at registration. Never forward an API
            # key, proxy cookie or player credential to the Foundry server.
            try:
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=4)) as client:
                    async with client.get(self.cfg.foundry_url, allow_redirects=False) as response:
                        if response.status >= 400:
                            raise web.HTTPServiceUnavailable()
            except (aiohttp.ClientError, asyncio.TimeoutError):
                raise web.HTTPServiceUnavailable()
            principal = None
        elif auth["role"] == "player":
            if not world.gm or world.gm.closed:
                raise web.HTTPServiceUnavailable()
            if not world.verify(user, secret):
                raise web.HTTPForbidden()
            if user in world.publishers:
                raise web.HTTPConflict()
            principal = (user, world.roster[user]["verifier"])
        else:
            raise web.HTTPForbidden()

        now = time.monotonic()
        world.tickets = {k: v for k, v in world.tickets.items() if v[0] > now}
        if len(world.tickets) >= 256:
            raise limited(15)
        ticket = secrets.token_hex(32)
        world.tickets[ticket] = now + 15, principal
        return web.json_response({"ticket": ticket, "protocol": PROTOCOL})

    async def module(self, request):
        self.origin(request)
        if self.pending >= 64:
            raise limited(5)
        ws = web.WebSocketResponse(heartbeat=20, compress=False, max_msg_size=65536, timeout=2)
        try:
            self.pending += 1
            try:
                await ws.prepare(request)
                self.sockets.add(ws)
                ticket = await ws.receive_str(timeout=5)
            finally:
                self.pending -= 1
            if not HEX.fullmatch(ticket):
                raise ValueError()
            # Only the authenticated, single-use ticket determines the world.
            world = next((w for w in self.worlds.values() if ticket in w.tickets), None)
            if world is None:
                raise ValueError()
            expiry, principal = world.tickets.pop(ticket)
            if expiry < time.monotonic():
                raise ValueError()
            await world.serve_module(ws, principal)
        except (TypeError, ValueError, RecursionError, ConnectionError, asyncio.TimeoutError, aiohttp.WSMessageTypeError):
            await ws.close(code=1008)
        finally:
            self.sockets.discard(ws)
            if ws.prepared:
                await ws.close()
        return ws

    def subscriber(self, secret):
        # The desktop only sends its campaign token. Never pick the first
        # world if a player has reused a token across registrations.
        matches = [(world, user) for world in self.worlds.values()
                   for user in world.roster if world.verify(user, secret)]
        return matches[0] if len(matches) == 1 else None

    async def events(self, request):
        if "Origin" in request.headers:
            raise web.HTTPForbidden()
        secret = self.bearer(request)
        if request.headers.getall(PROTOCOL_HEADER, []) != [str(PROTOCOL)]:
            raise web.HTTPUpgradeRequired()
        if not any(w.gm and not w.gm.closed for w in self.worlds.values()):
            raise web.HTTPServiceUnavailable()
        match = self.subscriber(secret)
        if match is None:
            raise web.HTTPForbidden()
        world, user = match
        if user not in world.publishers or world.publishers[user][1].closed:
            raise web.HTTPBadGateway()
        if user in world.desktops:
            raise web.HTTPConflict()
        version = world.roster[user]["verifier"]
        ws = web.WebSocketResponse(heartbeat=20, compress=False, max_msg_size=256, timeout=2)
        await ws.prepare(request)
        if (self.subscriber(secret) != match or user in world.desktops
                or user not in world.publishers or world.publishers[user][1].closed):
            await ws.close(code=1008)
            return ws
        self.sockets.add(ws)
        world.desktops[user] = version, ws
        try:
            await world.notify(user, True)
            # The desktop endpoint is receive-only. aiohttp handles pongs.
            async for _ in ws:
                await ws.close(code=1008)
                break
        finally:
            self.sockets.discard(ws)
            if world.desktops.get(user) == (version, ws):
                del world.desktops[user]
                await world.notify(user, False)
            await ws.close()
        return ws

    async def shutdown(self, _):
        await asyncio.gather(*(ws.close(code=1001) for ws in tuple(self.sockets)), return_exceptions=True)


def encode(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def application(config):
    relay = Relay(config)
    app = web.Application(client_max_size=2048, middlewares=[relay.guard])
    app.on_response_prepare.append(relay.prepare)
    app.add_routes([web.post("/v1/ticket", relay.ticket),
                    web.options("/v1/ticket", relay.ticket),
                    web.get("/v1/module", relay.module, allow_head=False),
                    web.get("/v1/events", relay.events, allow_head=False)])
    app.on_shutdown.append(relay.shutdown)
    return app


def main():
    parser = argparse.ArgumentParser(description=TITLE)
    parser.add_argument("config", type=Path, nargs="?", default=Path("config.yaml"))
    parser.add_argument("--listen", help="Override config listen address, e.g. inside a container")
    args = parser.parse_args()
    path = args.config
    try:
        cfg = Config.read(path)
    except (TypeError, ValueError, yaml.YAMLError, OSError):
        raise SystemExit("Invalid relay config. Check the example and the quoted GM key.") from None
    # Missing or broken certificate files are fatal. Never silently downgrade.
    web.run_app(application(cfg), host=args.listen or cfg.listen, port=cfg.port,
                ssl_context=cfg.tls_context(path.parent), access_log=None,
                print=lambda message: print(f"{TITLE} · {message}"))


if __name__ == "__main__":
    main()
