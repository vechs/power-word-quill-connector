"""Synthetic HTTPS and WebSocket integration with a temporary local CA."""
from hashlib import sha256
import asyncio
import unittest
import ssl
from pathlib import Path
import subprocess
import tempfile

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestServer, TestClient

from server import Config, application, valid_event

ORIGIN = "https://table.example.org"
GM = "a" * 64
ONE = "b" * 64
TWO = "c" * 64
EVENT = {"id": "roll1", "user": "Archie", "token": "Kelemvor", "kind": "hero_point",
         "text": "Reroll with Hero Point · 15", "total": 15}


def member(user, token):
    return {"id": user, "name": user, "token": "Character",
            "verifier": sha256(f"cn-v1:game:{user}:{token}".encode()).hexdigest()}


def bearer(key):
    return {"Authorization": f"Bearer {key}"}


class Session(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cert = Path(folder.name) / "cert.pem"
        cls.cert = cert
        key = Path(folder.name) / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost",
                        "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:FALSE"], check=True, capture_output=True)
        cls.server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        cls.server_context.load_cert_chain(cert, key)
        cls.client_context = ssl.create_default_context(cafile=str(cert))

    async def asyncSetUp(self):
        self.addAsyncCleanup(asyncio.sleep, 0.15)
        async def foundry(request):
            self.assertNotIn("Authorization", request.headers)
            return web.Response()
        upstream = web.Application()
        upstream.router.add_get("/", foundry)
        mock = TestServer(upstream)
        await mock.start_server()
        self.addAsyncCleanup(mock.close)
        config = Config("game", GM, ORIGIN, "", "", str(mock.make_url("/")))
        server = TestServer(application(config))
        await server.start_server(ssl=self.server_context)
        self.client = TestClient(server, connector=aiohttp.TCPConnector(ssl=self.client_context))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    async def ticket(self, role, user, secret, status=200, world="game", origin=ORIGIN):
        response = await self.client.post("/v1/ticket", headers={"Origin": origin, **bearer(secret)},
                                          json={"role": role, "id": user, "world": world})
        self.assertEqual(response.status, status)
        if status == 200:
            return (await response.json())["ticket"]
        await response.read()

    async def connect(self, ticket):
        socket = await self.client.ws_connect("/v1/module", origin=ORIGIN)
        self.addAsyncCleanup(socket.close)
        await socket.send_str(ticket)
        return socket

    async def roster(self):
        gm = await self.connect(await self.ticket("gm", "gm", GM))
        self.assertTrue((await gm.receive_json(timeout=2))["ready"])
        await gm.send_json({"players": [member("a", ONE), member("b", TWO)]})
        await gm.ping()
        # Browser socket responds to the ping in the server event loop.
        return gm

    async def desktop(self, token, status=101):
        if status == 101:
            reader = await self.client.ws_connect("/v1/events", headers=bearer(token))
            self.addAsyncCleanup(reader.close)
            return reader
        with self.assertRaises(aiohttp.WSServerHandshakeError) as e:
            await self.client.ws_connect("/v1/events", headers=bearer(token))
        self.assertEqual(e.exception.status, status)

    async def test_authentication(self):
        await self.desktop(ONE, 403)
        await self.ticket("gm", "gm", GM, 403, world="other")
        await self.ticket("gm", "gm", GM, 403, origin="https://other.example.org")
        await self.ticket("gm", "gm", ONE, 403)
        await self.roster()
        await self.desktop("d" * 64, 403)
        await self.ticket("player", "a", TWO, 403)
        await self.desktop(member("a", ONE)["verifier"], 403)
        ticket = await self.ticket("player", "a", ONE)
        first = await self.connect(ticket)
        self.assertFalse((await first.receive_json(timeout=2))["listening"])
        replay = await self.connect(ticket)
        self.assertEqual((await replay.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)

    async def test_routing_and_revocation(self):
        gm = await self.roster()
        publisher_a = await self.connect(await self.ticket("player", "a", ONE))
        self.assertFalse((await publisher_a.receive_json(timeout=2))["listening"])
        reader_a = await self.desktop(ONE)
        self.assertTrue((await publisher_a.receive_json(timeout=2))["listening"])
        await self.desktop(ONE, 409)
        publisher_b = await self.connect(await self.ticket("player", "b", TWO))
        self.assertFalse((await publisher_b.receive_json(timeout=2))["listening"])
        reader_b = await self.desktop(TWO)
        self.assertTrue((await publisher_b.receive_json(timeout=2))["listening"])
        await publisher_a.send_json(EVENT)
        self.assertEqual(await reader_a.receive_json(timeout=2), EVENT)
        await publisher_b.send_json({**EVENT, "id": "roll2"})
        self.assertEqual((await reader_b.receive_json(timeout=2))["id"], "roll2")
        await gm.send_json({"players": [member("b", TWO)]})
        for ws in (reader_a, publisher_a):
            self.assertEqual((await ws.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
        await self.desktop(ONE, 403)
        await gm.close()
        for ws in (reader_b, publisher_b):
            self.assertEqual((await ws.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
        await self.desktop(TWO, 403)

    async def test_module_disconnect(self):
        await self.roster()
        await self.desktop(ONE, 503)
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        await publisher.receive_json(timeout=2)
        reader = await self.desktop(ONE)
        await publisher.close()
        self.assertEqual((await reader.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)

    async def test_rotate(self):
        gm = await self.roster()
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        await publisher.receive_json(timeout=2)
        reader = await self.desktop(ONE)
        self.assertTrue((await publisher.receive_json(timeout=2))["listening"])
        old = await self.ticket("player", "a", ONE)
        fresh = "e" * 64
        await gm.send_json({"players": [member("a", fresh)]})
        self.assertEqual((await reader.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
        self.assertEqual((await publisher.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
        await self.desktop(ONE, 403)
        stolen = await self.connect(old)
        self.assertEqual((await stolen.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
        replacement = await self.connect(await self.ticket("player", "a", fresh))
        await replacement.receive_json(timeout=2)
        reader = await self.desktop(fresh)
        await reader.close()
        await replacement.close()
        await gm.close()

    def test_schema(self):
        self.assertTrue(valid_event(EVENT))
        for patch in [{"type": "speech"}, {"formula": "private"}, {"kind": "unknown"},
                      {"text": "line\nbreak"}, {"text": "<b>secret</b>"}, {"total": True},
                      {"text": "a" * 1001}, {"id": ""}, {"token": " "}, {"kind": "chat"}]:
            self.assertFalse(valid_event({**EVENT, **patch}))


if __name__ == "__main__":
    unittest.main()
