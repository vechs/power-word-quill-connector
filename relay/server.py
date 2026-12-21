"""One live Foundry world. No chat history, disk queue or credential logging."""
from __future__ import annotations

import argparse
import asyncio
from dataclasses import dataclass
import hashlib
import hmac
import json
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

HEX = re.compile(r"[0-9a-f]{64}")
ID = re.compile(r"[a-zA-Z0-9_-]{1,64}")
KINDS = frozenset("chat roll attack damage spell check save initiative healing action hero_point".split())


@dataclass(frozen=True)
class Config:
    world: str
    gm_secret: str
    foundry_origin: str
    tls_certificate: str
    tls_key: str
    foundry_url: str = "http://localhost:30000"
    listen: str = "127.0.0.1"
    port: int = 8443

    def __post_init__(self):
        if not HEX.fullmatch(self.gm_secret) or not ID.fullmatch(self.world):
            raise ValueError("Set world ID and a 64-character lowercase hex GM key.")
        origin = urlsplit(self.foundry_origin)
        if (origin.scheme != "https" or not origin.hostname or origin.username is not None
                or self.foundry_origin != "https://" + origin.netloc):
            raise ValueError("foundry_origin must be an exact HTTPS origin with no path.")
        url = urlsplit(self.foundry_url)
        if url.scheme not in ("http", "https") or not url.hostname or url.username is not None or url.query or url.fragment:
            raise ValueError("foundry_url must be a trusted Foundry URL without credentials.")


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


class Relay:
    def __init__(self, cfg):
        self.cfg = cfg
        self.gm = None
        self.roster = {}
        self.tickets = {}
        self.publishers = {}
        self.desktops = {}
        self.sockets = set()

    def verify(self, user, secret):
        member = self.roster.get(user)
        if not self.gm or self.gm.closed or not member:
            return False
        digest = hashlib.sha256(f"cn-v1:{self.cfg.world}:{user}:{secret}".encode()).hexdigest()
        return hmac.compare_digest(member["verifier"], digest)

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
        headers = {
            "Access-Control-Allow-Origin": self.cfg.foundry_origin,
            "Access-Control-Allow-Methods": "POST",
            "Access-Control-Allow-Headers": "Authorization, Content-Type",
            "Cache-Control": "no-store",
        }
        if request.method == "OPTIONS":
            return web.Response(status=204, headers=headers)
        secret = self.bearer(request)
        try:
            auth = await request.json()
        except (ValueError, RecursionError):
            raise web.HTTPBadRequest()
        if (type(auth) is not dict or set(auth) != {"id", "role", "world"}
                or not valid_id(auth["id"]) or auth["world"] != self.cfg.world):
            raise web.HTTPForbidden()
        user = auth["id"]
        if auth["role"] == "gm" and hmac.compare_digest(secret, self.cfg.gm_secret):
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
        elif auth["role"] == "player" and self.verify(user, secret):
            principal = (user, self.roster[user]["verifier"])
        else:
            raise web.HTTPForbidden()

        now = time.monotonic()
        self.tickets = {k: v for k, v in self.tickets.items() if v[0] > now}
        if len(self.tickets) >= 256:
            raise web.HTTPTooManyRequests()
        ticket = secrets.token_hex(32)
        self.tickets[ticket] = now + 15, principal
        return web.json_response({"ticket": ticket}, headers=headers)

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

    async def module(self, request):
        self.origin(request)
        ws = web.WebSocketResponse(heartbeat=20, compress=False, max_msg_size=65536, timeout=2)
        await ws.prepare(request)
        self.sockets.add(ws)
        try:
            ticket = await ws.receive_str(timeout=5)
            expiry, principal = self.tickets.pop(ticket, (0, None))
            if expiry < time.monotonic():
                raise ValueError()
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
        except (TypeError, ValueError, RecursionError, ConnectionError, asyncio.TimeoutError, aiohttp.WSMessageTypeError):
            await ws.close(code=1008)
        finally:
            self.sockets.discard(ws)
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
            await ws.close()
        return ws

    async def notify(self, user, enabled):
        if user in self.publishers:
            _, publisher = self.publishers[user]
            try:
                await asyncio.wait_for(publisher.send_json({"listening": enabled}), 3)
            except (ConnectionError, asyncio.TimeoutError):
                await publisher.close(code=1011)

    async def events(self, request):
        if "Origin" in request.headers:
            raise web.HTTPForbidden()
        secret = self.bearer(request)
        matches = [user for user in self.roster if self.verify(user, secret)]
        if len(matches) != 1:
            raise web.HTTPForbidden()
        user = matches[0]
        if user not in self.publishers or self.publishers[user][1].closed:
            raise web.HTTPServiceUnavailable()
        if user in self.desktops:
            raise web.HTTPConflict()
        version = self.roster[user]["verifier"]
        ws = web.WebSocketResponse(heartbeat=20, compress=False, max_msg_size=256, timeout=2)
        await ws.prepare(request)
        if self.roster.get(user, {}).get("verifier") != version or user in self.desktops or user not in self.publishers:
            await ws.close(code=1008)
            return ws
        self.sockets.add(ws)
        self.desktops[user] = version, ws
        try:
            await self.notify(user, True)
            # The desktop endpoint is receive-only. aiohttp handles pongs.
            async for _ in ws:
                await ws.close(code=1008)
                break
        finally:
            self.sockets.discard(ws)
            if self.desktops.get(user) == (version, ws):
                del self.desktops[user]
                await self.notify(user, False)
            await ws.close()
        return ws

    async def shutdown(self, _):
        await asyncio.gather(*(ws.close(code=1001) for ws in tuple(self.sockets)), return_exceptions=True)


def encode(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


@web.middleware
async def no_query(request, handler):
    if request.query_string:
        raise web.HTTPBadRequest()
    return await handler(request)


def application(config):
    app = web.Application(client_max_size=2048, middlewares=[no_query])
    relay = Relay(config)
    app.add_routes([web.post("/v1/ticket", relay.ticket),
                    web.options("/v1/ticket", relay.ticket),
                    web.get("/v1/module", relay.module, allow_head=False),
                    web.get("/v1/events", relay.events, allow_head=False)])
    app.on_shutdown.append(relay.shutdown)
    return app


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=Path, nargs="?", default=Path("config.yaml"))
    path = parser.parse_args().config
    try:
        cfg = Config(**yaml.safe_load(path.read_text(encoding="utf-8")))
    except (TypeError, ValueError, yaml.YAMLError, OSError):
        raise SystemExit("Invalid relay config. Check the example and the quoted GM key.") from None
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(path.parent / cfg.tls_certificate, path.parent / cfg.tls_key)
    web.run_app(application(cfg), host=cfg.listen, port=cfg.port, ssl_context=context, access_log=None)


if __name__ == "__main__":
    main()
