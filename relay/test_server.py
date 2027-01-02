"""Synthetic HTTPS and WebSocket integration with a temporary local CA."""
from hashlib import sha256
import asyncio
import hmac
import secrets
import time
import json
import unittest
import ssl
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestServer, TestClient
from multidict import CIMultiDict

from server import RELAY_VERSION, AuthLimits, Config, World, application, valid_document, valid_event, valid_request, valid_response, valid_wizard

ORIGIN = "https://table.example.org"
PORTAL = "https://quill.example.org"
WIZARD_KEY = "8" * 64
GM = "a" * 64
SECOND_GM = "f" * 64
THREE = "d" * 64
ONE = "b" * 64
TWO = "c" * 64
EVENT = {"id": "roll1", "user": "Archie", "token": "Kelemvor", "kind": "hero_point",
         "text": "Reroll with Hero Point · 15", "total": 15}


def mechanics_fixture(name="pf2e-mechanics"):
    return json.loads((Path(__file__).resolve().parents[1] / "tests" / f"{name}.json").read_text())


def member(user, token, world="game"):
    return {"id": user, "name": user, "token": "Character",
            "verifier": sha256(f"cn-v1:{world}:{user}:{token}".encode()).hexdigest()}


def bearer(key):
    return {"Authorization": f"Bearer {key}"}


class Configuration(unittest.TestCase):
    def test_mounted_world_keys(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "key"
            config = Path(tmp) / "config.yaml"
            config.write_text(f"foundry_origin: {ORIGIN}\nworld: game\ngm_secret: '{GM}'\ngm_secret_file: key\n")
            with patch.dict("os.environ", PWQ_RELAY_GM_SECRET_game=SECOND_GM):
                self.assertEqual(Config.read(config).worlds[0].gm_secret, SECOND_GM)
                file.write_text(THREE+"\n")
                self.assertEqual(Config.read(config).worlds[0].gm_secret, THREE)
                file.write_text("")
                with self.assertRaises(ValueError):
                    Config.read(config)

    def test_wizard_keys_are_distinct(self):
        for invalid in ("", "a", GM, SECOND_GM, WIZARD_KEY):
            with self.assertRaises(ValueError):
                Config(ORIGIN,(World("game",GM,invalid),World("table",SECOND_GM,WIZARD_KEY)))

    def read(self, extra):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "config.yaml"
            path.write_text(f"foundry_origin: {ORIGIN}\n" + extra)
            return Config.read(path)

    def test_enhanced_descriptions_are_read_only_and_never_include_secrets(self):
        page = {"uuid": "JournalEntry.book.JournalEntryPage.person", "kind": "journal",
                "subtype": "person", "name": "Captain", "parent": "Island",
                "revision": "0" * 64, "managed": False, "access": "owner", "links": [],
                "audience": [], "text": "Public", "secret": ""}
        for gm in [False, True]:
            self.assertTrue(valid_document(page, gm, detail=True))
            for patch in [{"managed": True}, {"subtype": "shop"}, {"secret": "Secret"}, {"flags": {}}]:
                self.assertFalse(valid_document({**page, **patch}, gm, detail=True))

    def test_sync_requires_negotiation_and_consecutive_batches(self):
        request = {"op": "sync", "since": 5}
        self.assertFalse(valid_request(request))
        self.assertTrue(valid_request(request, True))
        for value in (False, True, 0, -1, 1.5, 2**53):
            self.assertFalse(valid_request({**request, "since": value}, True))
        delta = {"op": "delta", "base": 5, "seq": 6, "remove": ["Item.key"], "upsert": []}
        self.assertTrue(valid_response(delta, request, "world", "a", False, True))
        self.assertFalse(valid_response(delta, request, "world", "a", False))
        for override in ({"seq": 7}, {"base": 4}, {"remove": ["Item.key"] * 2},
                         {"remove": ["Compendium.world.gear.Item.key"]}, {"upsert": [{"name": "Key"}]}):
            self.assertFalse(valid_response({**delta, **override}, request, "world", "a", False, True))

    def test_pack_replies_bind_scope_revision_and_read_only_data(self):
        request = {"op": "pack", "pack": "world.guide", "revision": "a"*64}
        self.assertFalse(valid_request(request))
        self.assertTrue(valid_request(request, True))
        doc = {"uuid": "Compendium.world.guide.Item.key", "kind": "item", "name": "Key",
               "parent": "Guide", "managed": False, "audience": [], "links": [],
               "revision": "b"*64, "access": "observer"}
        index = {**request, "docs": [doc], "unchanged": False, "truncated": False}
        self.assertTrue(valid_response(index, request, "world", "a", True, True))
        for override in ({"docs": [doc, doc]}, {"docs": [{**doc, "text": "Private"}]},
                         {"pack": "world.other"}, {"unchanged": True},
                         {"unchanged": True, "docs": [], "revision": "d"*64}):
            self.assertFalse(valid_response({**index, **override}, request, "world", "a", True, True))
        read = {"op": "read", "uuid": doc["uuid"]}
        self.assertFalse(valid_request(read))
        self.assertTrue(valid_request(read, True))
        for override in ({"managed": True}, {"secret": "Hidden"}, {"links": ["Actor.member"]}):
            reply = {"op": "read", "doc": {**doc, "text": "Map", "secret": "", **override}}
            self.assertFalse(valid_response(reply, read, "world", "a", True, True))

    def test_library_read_allows_only_bounded_description_data(self):
        item = {"uuid": "Actor.guard.Item.key", "kind": "item", "name": "Key", "parent": "Guard",
                "revision": "0" * 64, "managed": False, "access": "observer", "links": [],
                "audience": []}
        run = {"text": "Archive", "bold": True, "href": "https://example.org/guide#archive"}
        blocks = [{"kind": "heading", "level": 2, "runs": [run]}, {"kind": "rule"},
                  {"kind": "bullet", "level": 0, "runs": [{"text": "Key", "uuid": item["uuid"]}]},
                  {"kind": "number", "level": 1, "number": 3, "runs": [{"text": "Gate", "link": True}]},
                  {"kind": "table", "rows": [[{"header": True, "runs": [run]}, {"runs": []}]]}]
        details = [{"label": "Quantity", "value": "2"}]
        page = {**item, "text": "Archive", "secret": "", "blocks": blocks, "details": details}
        journal = {**page, "kind": "journal", "uuid": "JournalEntry.a.JournalEntryPage.b"}
        self.assertFalse(valid_document(journal, True, detail=True))
        del journal["details"]
        for gm in [False, True]:
            self.assertTrue(valid_document(page, gm, detail=True))
            self.assertTrue(valid_document(journal, gm, detail=True))
            self.assertFalse(valid_document({**item, "blocks": blocks}, gm))
            self.assertFalse(valid_document({**item, "details": details}, gm))
            for patch in [{"secret": "hidden"}, {"details": details * 25},
                          {"details": [{"label": "Level", "value": "9", "system": {}}]},
                          {"blocks": [{"kind": "heading", "level": True, "runs": []}]},
                          {"blocks": [{"kind": "table", "rows": [[{"runs": []}] * 25]}]},
                          {"blocks": [{"kind": "rule"}] * 2049},
                          {"blocks": [{"kind": "paragraph", "runs": [run] * 1024}] * 17},
                          {"blocks": [{"kind": "html", "runs": [run]}]}]:
                self.assertFalse(valid_document({**page, **patch}, gm, detail=True))
        for unsafe in [{"onclick": "action"}, {"bold": 1}, {"uuid": "Compendium.private.x"},
                       {"uuid": "Actor.guard", "link": True}, {"text": "a\x00b"},
                       *[{"href": url} for url in ["javascript:void(0)", "https://127.0.0.1",
                           "https://local.lan", "https://u:p@example.org", "https://example.org/?k=v",
                           "https://example.org:99999", "https://["]]]:
            block = {"kind": "paragraph", "runs": [{"text": "Visit", **unsafe}]}
            self.assertFalse(valid_document({**page, "blocks": [block]}, False, detail=True))

    def test_multi_world_and_legacy(self):
        cfg = self.read(f"worlds:\n  - world: game\n    gm_secret: '{GM}'\n  - world: table\n    gm_secret: '{SECOND_GM}'\n")
        self.assertEqual([w.world for w in cfg.worlds], ["game", "table"])
        self.assertIsNone(cfg.tls_context(Path(".")))
        old = self.read(f"world: game\ngm_secret: '{GM}'\ntls_certificate: cert.pem\ntls_key: key.pem\n")
        self.assertEqual(old.worlds, (World("game", GM),))
        with tempfile.TemporaryDirectory() as folder, self.assertRaises(OSError):
            old.tls_context(Path(folder))

    def test_only_explicit_https_portal_origins(self):
        base = f"world: game\ngm_secret: '{GM}'\n"
        self.assertEqual(self.read(base).pwq_origins, ())
        self.assertEqual(self.read(base + f"pwq_origins: [{PORTAL}]").pwq_origins, (PORTAL,))
        for value in ["http://demo", "https://*", "https://example.org/demo", PORTAL + "/",
                      "https://u:p@example.org", "https://example.org:99999", None]:
            with self.assertRaises(ValueError):
                self.read(base + "pwq_origins: " + json.dumps([value]))

    def test_invalid_configs_fail_closed(self):
        base = f"worlds:\n  - world: game\n    gm_secret: '{GM}'\n"
        for data in ["worlds: []", "worlds: {}", base + "tls_key: key.pem",
                     base + "tls_certificate: cert.pem", base + "tls_key: ''\ntls_certificate: ''",
                     base + "tls_certificate:\ntls_key:", base + "foundry_url: 123",
                     base + "port: 0", base + "world: other", base + "gm_secret: test",
                     base + "trusted_proxies: '127.0.0.1'", base + "trusted_proxies: [0.0.0.0/0]",
                     base + "trusted_proxies: [0.0.0.0]", base + "auth_global_per_minute: 0",
                     base + "auth_attempts_per_minute: true",
                     base + f"  - world: game\n    gm_secret: '{SECOND_GM}'",
                     base + f"  - world: other\n    gm_secret: '{GM}'"]:
            with self.assertRaises((ValueError, TypeError)):
                self.read(data)

    def test_bounded_limits_and_expiry(self):
        limits = AuthLimits(Config(ORIGIN, (World("a", GM),), auth_attempts_per_minute=2,
                                   auth_global_per_minute=3))
        limits.check("a", 10)
        limits.check("a", 15)
        with self.assertRaises(web.HTTPTooManyRequests) as e:
            limits.check("a", 15.1)
        self.assertEqual(e.exception.headers["Retry-After"], "55")
        limits.check("b", 16)
        with self.assertRaises(web.HTTPTooManyRequests):
            limits.check("c", 20)
        self.assertEqual(set(limits.sources), {"a", "b"})
        limits.check("a", 70)
        limits.check("c", 130)
        self.assertEqual(set(limits.sources), {"c"})

    def test_proxy_scope(self):
        limits = AuthLimits(Config(ORIGIN, (World("a", GM),), trusted_proxies=("127.0.0.1",)))
        request = SimpleNamespace(remote="127.0.0.1", headers=CIMultiDict())
        request.headers.add("X-Forwarded-For", "203.0.113.1, 192.0.2.10")
        self.assertEqual(limits.source(request), "192.0.2.10")
        request.remote = "::1"
        self.assertEqual(limits.source(request), "::1")
        request.remote = "127.0.0.1"
        request.headers.add("X-Forwarded-For", "192.0.2.11")
        self.assertEqual(limits.source(request), "127.0.0.1")


class RelayFixture(unittest.IsolatedAsyncioTestCase):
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
        worlds = (World("game", GM), World("table", SECOND_GM))
        if self._testMethodName.startswith("test_signed_wizard"):
            worlds = (World("game", GM, WIZARD_KEY),)
        config = Config(ORIGIN, worlds,
                        foundry_url=str(mock.make_url("/")), tls_certificate="cert.pem", tls_key="key.pem",
                        auth_attempts_per_minute=40, pwq_origins=(PORTAL,))
        server = TestServer(application(config))
        await server.start_server(ssl=config.tls_context(self.cert.parent))
        # After a peer-initiated WebSocket close, older asyncio versions
        # can lose the TLS connection before aiohttp releases its handle.
        # Keep the upgraded transports until the normal client cleanup runs.
        trace = aiohttp.TraceConfig()
        transports = []

        async def upgraded(_session, _context, params):
            connection = params.response.connection
            if params.response.status == 101 and connection is not None:
                transport = connection.transport
                if transport is not None:
                    transports.append(transport)

        def close_transports():
            for transport in transports:
                if not transport.is_closing():
                    transport.close()

        self.addCleanup(close_transports)
        trace.on_request_end.append(upgraded)
        self.client = TestClient(server, connector=aiohttp.TCPConnector(ssl=self.client_context),
                                 trace_configs=[trace])
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    async def ticket(self, role, user, secret, status=200, world="game", origin=ORIGIN):
        response = await self.client.post("/v1/ticket", headers={"Origin": origin, **bearer(secret)},
                                          json={"role": role, "id": user, "world": world, "protocol": 1})
        self.assertEqual(response.status, status)
        self.assertEqual(response.headers.get("Access-Control-Allow-Origin"), ORIGIN if origin == ORIGIN else None)
        if status == 200:
            body = await response.json()
            self.assertEqual(body["protocol"], 1)
            return body["ticket"]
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

    async def desktop(self, token, status=101, protocol="1", rolls=False, styled=False, dice=False):
        headers = bearer(token)
        if rolls:
            headers["X-PWQ-Rolls"] = "1"
        if styled:
            headers["X-PWQ-Die-Style"] = "1"
        if dice:
            headers["X-PWQ-Dice"] = "1"
        if protocol is not None:
            headers["X-Call-Notes-Protocol"] = protocol
        if status == 101:
            reader = await self.client.ws_connect("/v1/events", headers=headers)
            self.addAsyncCleanup(reader.close)
            return reader
        with self.assertRaises(aiohttp.WSServerHandshakeError) as e:
            await self.client.ws_connect("/v1/events", headers=headers)
        self.assertEqual(e.exception.status, status)
        self.assertEqual(e.exception.headers["X-Call-Notes-Protocol"], "1")

    async def library(self, token, status=101, protocol="2", origin=None):
        headers = {**bearer(token), "X-Call-Notes-Protocol": protocol}
        if status == 101:
            reader = await self.client.ws_connect("/v2/library", headers=headers)
            self.addAsyncCleanup(reader.close)
            return reader
        with self.assertRaises(aiohttp.WSServerHandshakeError) as e:
            await self.client.ws_connect("/v2/library", headers=headers, origin=origin)
        self.assertEqual(e.exception.status, status)
        self.assertEqual(e.exception.headers["X-Call-Notes-Protocol"], "2")

    async def player_library(self):
        gm = await self.roster()
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        self.assertEqual((await publisher.receive_json(timeout=2))["library"], 2)
        await self.library(ONE, 502)
        await publisher.send_json({"library": 2, "enable": True})
        reader = await self.library(ONE)
        return gm, publisher, reader


class Session(RelayFixture):
    async def test_browser_requires_origin_world_and_live_player(self):
        route = "/v1/browser-events"
        for origin in [None, ORIGIN, "null", PORTAL + ".other.org"]:
            with self.assertRaises(aiohttp.WSServerHandshakeError) as error:
                await self.client.ws_connect(route, origin=origin)
            self.assertEqual(error.exception.status, 403)
        gm = await self.roster()
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        await publisher.receive_json(timeout=2)
        for auth in [{"world": "table", "token": ONE}, {"world": "game", "token": GM},
                     {"world": "game", "token": ONE, "extra": True}, {}]:
            async with self.client.ws_connect(route, origin=PORTAL) as viewer:
                await viewer.send_json(auth)
                self.assertEqual((await viewer.receive(timeout=2)).data, 1008)
        async with self.client.ws_connect(route, origin=PORTAL) as viewer:
            await viewer.send_json({"world": "game", "token": ONE})
            self.assertEqual(await viewer.receive_json(timeout=2), {"ready": True, "protocol": 1})
            self.assertEqual(await publisher.receive_json(timeout=2), {"listening": True, "dice": 1, "dieStyle": 1})
            await self.desktop(ONE, 409)
            await publisher.send_json(EVENT)
            self.assertEqual(await viewer.receive_json(timeout=2), EVENT)
            await gm.send_json({"players": []})
            self.assertEqual((await viewer.receive(timeout=2)).data, 1008)

    async def test_browser_choices_exposes_one_label_list_and_invalidates(self):
        route = "/v2/browser-choices"
        with self.assertRaises(aiohttp.WSServerHandshakeError) as denied:
            await self.client.ws_connect(route, origin=ORIGIN)
        self.assertEqual(denied.exception.status, 403)
        gm = await self.roster()
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        await publisher.receive_json(timeout=2)
        await publisher.send_json({"library": 2, "enable": True})
        verifier = sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()
        await gm.send_json({"library": 2, "enable": verifier})
        auth = {"world": "game", "token": THREE}
        for invalid in [dict(auth, world="wrong"), dict(auth, token=ONE), dict(auth, token=GM)]:
            async with self.client.ws_connect(route, origin=PORTAL) as client:
                await client.send_json(invalid)
                self.assertEqual((await client.receive(timeout=2)).data, 1008)
        for command in [{"op": "read", "uuid": "Item.shell"}, {"op": "wizard"}, {"op": "list"}]:
            async with self.client.ws_connect(route, origin=PORTAL) as client:
                await client.send_json(auth)
                self.assertEqual(await client.receive_json(timeout=2), {"op": "ready"})
                await client.send_json(command)
                if command == {"op": "list"}:
                    packet = await gm.receive_json(timeout=2)
                    self.assertEqual(packet["pf2eKinds"], 1)
                    self.assertEqual(packet["request"], command)
                    row = dict(uuid="Actor.crab.Item.shell", kind="item", name="Shell", parent="Crab",
                               access="owner", revision=ONE, links=[], managed=False, audience=[])
                    answer = dict(op="list", world="game", user="gm", name="Coast", gm=True, players=[],
                                  docs=[dict(row, pf2eKind="passives"), dict(row, uuid="Item.other")], truncated=False)
                    envelope = {"library": 2, "session": packet["session"]}
                    await gm.send_json(dict(envelope, chunk=json.dumps(answer), last=True))
                    self.assertEqual(await client.receive_json(timeout=2),
                                     dict(op="choices", choices=[dict(name="Shell", pf2eKind="passives")], truncated=False))
                    await gm.send_json(dict(envelope, invalidate=True))
                    self.assertEqual(await client.receive_json(timeout=2), {"op": "invalidate"})
                    await client.send_json(command)
                self.assertEqual((await client.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
                packet = await gm.receive_json(timeout=2)
                self.assertTrue(packet["close"])

    async def test_live_gm_inventory_requires_sync_and_explicit_header(self):
        gm = await self.roster()
        verifier = sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()
        await gm.send_json({"library": 2, "enable": verifier})
        for sync, opted_in in ((False, True), (True, False), (True, True)):
            headers = {**bearer(THREE), "X-Call-Notes-Protocol": "2"}
            if sync:
                headers["X-PWQ-Library"] = "sync1"
            if opted_in:
                headers["X-PWQ-PF2e-Kinds"] = "1"
            async with self.client.ws_connect("/v2/library", headers=headers) as reader:
                await reader.send_json({"op": "list"})
                packet = await gm.receive_json(timeout=2)
                self.assertEqual("pf2eKinds" in packet, sync and opted_in)
                row = dict(uuid="Item.shell", kind="item", name="Shell", parent="", access="owner",
                           revision=ONE, links=[], managed=False, audience=[])
                if sync and opted_in:
                    row["pf2eKind"] = "items"
                answer = dict(op="list", world="game", user="gm", name="Coast", gm=True, players=[],
                              docs=[row], truncated=False)
                await gm.send_json({"library": 2, "session": packet["session"],
                                    "chunk": json.dumps(answer), "last": True})
                self.assertEqual(await reader.receive_json(timeout=2), answer)
            self.assertTrue((await gm.receive_json(timeout=2))["close"])

    def test_pf2e_inventory_requires_live_negotiated_gm_directory(self):
        row = dict(uuid="Item.shell", kind="item", name="Shell", parent="", pf2eKind="items",
                   access="owner", revision=ONE, links=[], managed=False, audience=[])
        self.assertTrue(valid_document(row, True, pf2e=True))
        self.assertFalse(valid_document(row, False, pf2e=True))
        self.assertFalse(valid_document(row, True))
        self.assertFalse(valid_document(dict(row, pf2eKind="macro"), True, pf2e=True))
        self.assertFalse(valid_document(dict(row, kind="actor", uuid="Actor.npc"), True, pf2e=True))
        pack = dict(op="pack", pack="guide.items", revision=ONE, unchanged=False, truncated=False,
                    docs=[dict(row, uuid="Compendium.guide.items.Item.shell")])
        request = dict(op="pack", pack="guide.items", pf2eKinds=True)
        self.assertTrue(valid_response(pack, request, "game", "gm", True, True))
        self.assertFalse(valid_response(pack, dict(request, snapshot=True), "game", "gm", True, True))
        self.assertFalse(valid_response(pack, request, "game", "a", False, True))

    @staticmethod
    def signed(payload, seconds=30, world="game", key=WIZARD_KEY):
        expires = int(time.time()) + seconds
        nonce = secrets.token_hex(16)
        digest = sha256(payload.encode()).hexdigest()
        message = f"pwq-wizard-v1:{world}:{expires}:{nonce}:{digest}"
        return dict(world=world, nonce=nonce, expires=expires, digest=digest,
                    proof=hmac.new(key.encode(), message.encode(), sha256).hexdigest())

    async def rejected_grant(self, auth, path="/v2/browser-wizard"):
        async with self.client.ws_connect(path, origin=PORTAL) as client:
            await client.send_json(auth)
            self.assertEqual((await client.receive(timeout=2)).data, 1008)

    async def test_signed_wizard_catalogue_is_separate_single_use_read(self):
        gm = await self.roster()
        await gm.send_json({"wizard":1,"connector":"1.2.3","catalogue":1,"wizardArtwork":1,"wizardNotices":1})
        wire = json.dumps({"op":"open","scope":ONE})
        auth = self.signed(wire)
        async def rejected(path, credential):
            async with self.client.ws_connect(path, origin=PORTAL) as client:
                await client.send_json(credential)
                self.assertEqual((await client.receive(timeout=2)).data, 1008)
        path = "/v2/browser-catalogue"
        await rejected(path, auth)
        message = "pwq-catalogue-v1:game:{expires}:{nonce}:{digest}".format(**auth)
        auth["proof"] = hmac.new(WIZARD_KEY.encode(), message.encode(), sha256).hexdigest()
        await rejected("/v2/browser-wizard", auth)
        async with self.client.ws_connect(path, origin=PORTAL) as client:
            await client.send_json(auth)
            await client.send_str(wire)
            packet = await gm.receive_json(timeout=2)
            self.assertEqual(packet["request"], json.loads(wire))
            for last, chunk in [(False, '{"ok":'), (True, 'true}')]:
                await gm.send_json(dict(library=2, catalogue=1, nonce=packet["nonce"], chunk=chunk, last=last))
            self.assertEqual(await client.receive_json(timeout=2), {"ok":True})
        await rejected(path, auth)

    async def test_signed_wizard_artwork_requires_matching_origin_and_capability(self):
        gm = await self.roster()
        await gm.send_json({"wizard":1, "connector":"1.2.3","wizardArtwork":1,"wizardNotices":1})
        path = "/games/api/v1/wizard/artwork/" + "a" * 64
        command = {"op":"wizard", "draft":dict(mechanics_fixture(), artwork={"url":PORTAL + path, "sha256":"b"*64})}
        payload = json.dumps(command, separators=(",",":"))
        self.assertFalse(valid_wizard(command))
        for prefix in (PORTAL + ".other", PORTAL + "/..", PORTAL + "/%2f", PORTAL + "@other"):
            invalid = dict(command, draft=dict(command["draft"], artwork={"url":prefix + path, "sha256":"b"*64}))
            self.assertFalse(valid_wizard(invalid, PORTAL))
        async with self.client.ws_connect("/v2/browser-wizard", origin=PORTAL) as client:
            await client.send_json(self.signed(payload))
            ready = await client.receive_json(timeout=2)
            self.assertIn("wizard_artwork",ready["features"])
            self.assertIn("wizard_notices",ready["features"])
            await client.send_str(payload)
            envelope = await gm.receive_json(timeout=2)
            self.assertEqual(envelope["artworkOrigin"],PORTAL)
            self.assertEqual(envelope["request"],command)
            await gm.send_json(dict(library=2, wizardGrant=1, session=envelope["session"],
                                    chunk=json.dumps(dict(op="result",status="created")), last=True))
            self.assertEqual((await client.receive_json(timeout=2))["status"],"created")

    async def test_signed_wizard_rule_profiles(self):
        gm = await self.roster()
        await gm.send_json({"wizard":1, "connector":"1.2.3", "wizardRuleProfiles":1, "wizardTemplateOrigin":1})
        command = dict(op="wizard", draft=mechanics_fixture("pf2e-rule-profiles"))
        command["draft"]["template_origin"] = dict(name="Moon", publication="Synthetic", text=["d"*64])
        payload = json.dumps(command)
        async with self.client.ws_connect("/v2/browser-wizard", origin=PORTAL) as client:
            await client.send_json(self.signed(payload))
            features = (await client.receive_json(timeout=2))["features"]
            self.assertIn("wizard_rule_profiles", features)
            self.assertIn("wizard_template_origin", features)
            await client.send_str(payload)
            envelope = await gm.receive_json(timeout=2)
            self.assertEqual(envelope["request"], command)
            await gm.send_json(dict(library=2, wizardGrant=1, session=envelope["session"],
                                    chunk=json.dumps(dict(op="result", status="created")), last=True))
            self.assertEqual((await client.receive_json(timeout=2))["status"], "created")

    async def test_signed_wizard_rule_profiles_require_live_support(self):
        gm = await self.roster()
        await gm.send_json({"wizard":1, "connector":"1.2.3"})
        payload = json.dumps(dict(op="wizard", draft=mechanics_fixture("pf2e-rule-profiles")))
        async with self.client.ws_connect("/v2/browser-wizard", origin=PORTAL) as client:
            await client.send_json(self.signed(payload))
            self.assertNotIn("wizard_rule_profiles", (await client.receive_json(timeout=2))["features"])
            await client.send_str(payload)
            self.assertEqual((await client.receive_json(timeout=2))["status"], "failed")

    async def test_signed_wizard_template_origin_requires_current_gm_support(self):
        gm = await self.roster()
        await gm.send_json({"wizard":1, "connector":"1.2.3", "wizardRuleProfiles":1})
        draft = dict(mechanics_fixture(), template_origin={"name":"Tern","text":[]})
        payload = json.dumps(dict(op="wizard", draft=draft))
        async with self.client.ws_connect("/v2/browser-wizard", origin=PORTAL) as client:
            await client.send_json(self.signed(payload))
            self.assertNotIn("wizard_template_origin", (await client.receive_json(timeout=2))["features"])
            await client.send_str(payload)
            self.assertEqual((await client.receive_json(timeout=2))["status"], "failed")

    def test_template_origin_cannot_carry_source_documents(self):
        def accepts(origin):
            return valid_wizard(dict(op="wizard",draft=dict(mechanics_fixture(),template_origin=origin)))
        hint = dict(name="Tern", text=[])
        self.assertTrue(accepts(hint))
        self.assertTrue(accepts(dict(hint, publication="界"*200, text=["e"*64]*256)))
        for invalid in (None, {}, dict(hint, publication=None), dict(hint, publication="Z"*201),
                        dict(hint, name="@UUID[invalid]"), dict(hint, uuid="extra"), dict(hint, text=""),
                        dict(hint, text=["a"*64]*257), dict(hint, text=["A"*64]), dict(hint, text=[False])):
            self.assertFalse(accepts(invalid))

    def test_wizard_rule_profiles_are_exact(self):
        draft = mechanics_fixture("pf2e-rule-profiles")
        def accepts(rule):
            passive = dict(draft["passives"][0], rules=[rule])
            return valid_wizard(dict(op="wizard", draft=dict(draft, passives=[passive])))

        aura, will, reflex, healing, resistance = [r for p in draft["passives"] for r in p["rules"]]
        for rule in (aura, will, reflex, healing, resistance, dict(will, selector="fortitude"),
                     dict(aura, radius=240), dict(resistance, value=50)):
            self.assertTrue(accepts(rule))
            self.assertFalse(accepts(dict(rule, predicate=["self:lit"])))
            self.assertFalse(accepts(dict(rule, extra=True)))
        for invalid in (dict(aura, radius=True), dict(aura, radius=241), dict(aura, traits=[]),
                        dict(aura, effects=[{}]), dict(will, selector="ac"), dict(will, adjustment={}),
                        dict(healing, path="system.attributes.hp.max"), dict(healing, value=1),
                        dict(resistance, value=51), dict(resistance, exceptions=[]),
                        dict(resistance, exceptions=[dict(resistance["exceptions"][0], definition=[])])):
            self.assertFalse(accepts(invalid))

    async def test_signed_wizard_large_shared_notice(self):
        gm = await self.roster()
        await gm.send_json({"wizard":1,"connector":"1.2.3","wizardNotices":1})
        text = "Synthetic OGL " + "§" * 32500
        notice_id = sha256(text.encode()).hexdigest()
        source = dict(id="a"*64, system="pf2e", revision="test", publication="Synthetic",
                      license="OGL", export=True, ai=False, notice_id=notice_id)
        draft = dict(mechanics_fixture(), attribution=[source], game_notices={notice_id:text})
        command = dict(op="wizard",draft=draft)
        payload = json.dumps(command, ensure_ascii=False, separators=(",",":"))
        async with self.client.ws_connect("/v2/browser-wizard",origin=PORTAL) as client:
            await client.send_json(self.signed(payload))
            self.assertIn("wizard_notices",(await client.receive_json(timeout=2))["features"])
            await client.send_str(payload)
            envelope=await gm.receive_json(timeout=2)
            self.assertEqual(envelope["request"],command)
            await gm.send_json(dict(library=2, wizardGrant=1, session=envelope["session"],
                                    chunk=json.dumps(dict(op="result",status="created")), last=True))
            self.assertEqual((await client.receive_json(timeout=2))["status"],"created")

    async def test_signed_wizard_without_library(self):
        command = {"op":"wizard", "draft":dict(mechanics_fixture(), name="Tide · Lantern")}
        payload = json.dumps(command, ensure_ascii=False, separators=(",",":"))
        grant = self.signed(payload)
        await self.rejected_grant(grant)
        gm = await self.roster()
        await self.rejected_grant(grant)  # No connector negotiation yet
        await gm.send_json({"wizard":1, "connector":"1.2.3"})
        response = await self.client.get("/compatibility.json")
        info = {"connector":"1.2.3", "relay":RELAY_VERSION,
                "features":["export_folders","encounter_set","strike_range","wizard_grant"]}
        self.assertEqual(await response.json(), info)
        for route in ("/v2/browser-library", "/v2/browser-choices", "/v1/browser-events"):
            await self.rejected_grant(grant, route)
        for bad in (dict(grant,nonce="0"*32), self.signed(payload,-1), self.signed(payload,90),
                    dict(grant,token=THREE), self.signed(payload,world="other"),
                    self.signed(payload,key=GM), dict(grant,digest="0"*64)):
            await self.rejected_grant(bad)
        await self.library(WIZARD_KEY,403)
        async with self.client.ws_connect("/v2/browser-wizard", origin=PORTAL) as client:
            await client.send_json(grant)
            self.assertEqual(await client.receive_json(timeout=2), dict(info,op="ready"))
            await self.rejected_grant(grant)
            await client.send_str(payload)
            envelope = await gm.receive_json(timeout=2)
            self.assertEqual(envelope["request"],command)
            self.assertEqual(envelope["wizardGrant"],1)
            self.assertNotIn("proof",envelope)
            result = dict(op="result",status="created")
            await gm.send_json(dict(library=2, wizardGrant=1, session=envelope["session"],
                                    chunk=json.dumps(result), last=True))
            self.assertEqual(await client.receive_json(timeout=2), result)
            self.assertEqual((await client.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
        self.assertTrue((await gm.receive_json(timeout=2))["close"])
        await self.rejected_grant(grant)
        await gm.close()
        gm = await self.roster()
        await gm.send_json({"wizard":1, "connector":"1.2.3"})
        await self.rejected_grant(grant)

    async def test_signed_wizard_exact_payload_and_disconnect(self):
        gm = await self.roster()
        await gm.send_json({"wizard":1, "connector":"1.2.3"})
        body = json.dumps(dict(op="wizard", draft=mechanics_fixture()))
        for sent in (body+" ", '{"op":"list"}'):
            async with self.client.ws_connect("/v2/browser-wizard", origin=PORTAL) as client:
                await client.send_json(self.signed(body if sent.startswith(body) else sent))
                self.assertEqual((await client.receive_json(timeout=2))["op"],"ready")
                await client.send_str(sent)
                self.assertEqual((await client.receive_json(timeout=2))["status"],"failed")
            self.assertTrue((await gm.receive_json(timeout=2))["close"])
        async with self.client.ws_connect("/v2/browser-wizard", origin=PORTAL) as client:
            await client.send_json(self.signed(body))
            self.assertEqual((await client.receive_json(timeout=2))["op"],"ready")
            await client.send_str(body)
            self.assertEqual((await gm.receive_json(timeout=2))["wizardGrant"],1)
            await gm.close()
            self.assertEqual((await client.receive(timeout=2)).data,1008)

    async def test_browser_wizard_rule_profiles_via_gm_library(self):
        gm = await self.roster()
        await gm.send_json({"wizard":1, "connector":"1.2.3", "wizardRuleProfiles":1, "wizardTemplateOrigin":1})
        verifier = sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()
        await gm.send_json({"library":2, "enable":verifier})
        async with self.client.ws_connect("/v2/browser-wizard", origin=PORTAL) as client:
            await client.send_json({"world":"game", "token":THREE})
            features = (await client.receive_json(timeout=2))["features"]
            self.assertIn("wizard_rule_profiles", features)
            self.assertIn("wizard_template_origin", features)
            command = dict(op="wizard", draft=mechanics_fixture("pf2e-rule-profiles"))
            command["draft"]["template_origin"] = dict(name="Moon", text=[])
            await client.send_json(command)
            envelope = await gm.receive_json(timeout=2)
            self.assertEqual(envelope["request"], command)
            await gm.send_json(dict(library=2, session=envelope["session"],
                                    chunk=json.dumps(dict(op="result", status="created")), last=True))
            self.assertEqual((await client.receive_json(timeout=2))["status"], "created")

    async def test_wizard_version_negotiation(self):
        gm = await self.roster()
        await gm.send_json({"wizard":1,"connector":"1.2.3"})
        await gm.send_json({"library":2,"enable":sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()})
        for origin in (PORTAL, ORIGIN):
            res = await self.client.get("/compatibility.json", headers={"Origin":origin})
            self.assertEqual(res.headers.get("Access-Control-Allow-Origin"), PORTAL if origin == PORTAL else None)
            self.assertEqual(res.headers["Cache-Control"], "no-store")
            # No per-world detail from multi-world status.
            self.assertEqual(await res.json(), {"relay":RELAY_VERSION, "connector":None, "features":[]})
        async with self.client.ws_connect("/v2/browser-wizard", origin=PORTAL) as client:
            await client.send_json({"world":"game","token":THREE})
            self.assertEqual(await client.receive_json(timeout=2), {
                "op":"ready", "connector":"1.2.3", "relay":RELAY_VERSION,
                "features":["export_folders","encounter_set","strike_range"]})

    async def test_browser_wizard_gm_only_single_review_no_directory(self):
        route = "/v2/browser-wizard"
        with self.assertRaises(aiohttp.WSServerHandshakeError) as denied:
            await self.client.ws_connect(route, origin=ORIGIN)
        self.assertEqual(denied.exception.status, 403)
        gm = await self.roster()
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        await publisher.receive_json(timeout=2)
        await publisher.send_json({"library": 2, "enable": True})
        verifier = sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()
        await gm.send_json({"library": 2, "enable": verifier})
        auth = {"world": "game", "token": THREE}
        for invalid in [{**auth, "world": "table"}, *({**auth, "token": t} for t in (GM, ONE, verifier))]:
            async with self.client.ws_connect(route, origin=PORTAL) as client:
                await client.send_json(invalid)
                self.assertEqual((await client.receive(timeout=2)).data, 1008)
        draft = {"kind": "item", "name": "Shell", "description": "A magic shell. " * 32, "system": "pf2e",
                 "level": 1, "price_gp": 0, "rarity": "rare", "bulk": "L"}
        request = {"op": "wizard", "draft": draft}
        encounter = {"op": "wizard", "draft": {"system": "pf2e", "kind": "encounter",
                     "name": "Pier", "description": "", "party_level": 3, "party_size": 4,
                     "creatures": [{"name": "Sentry", "level": 3, "count": 2}]}}
        for command in [{"op": "list"}, request, {"op": "wizard", "draft": mechanics_fixture()}, encounter]:
            async with self.client.ws_connect(route, origin=PORTAL) as client:
                await client.send_json(auth)
                self.assertEqual(await client.receive_json(timeout=2),
                                 {"op": "ready", "relay": RELAY_VERSION, "connector": None, "features": []})
                await self.library(THREE, 409)
                await client.send_json(command)
                packet = await gm.receive_json(timeout=2)
                if command["op"] == "wizard":
                    self.assertEqual(packet["wizard"], 1)
                    self.assertEqual(packet["request"], command)
                    response = {"op": "result", "status": "partial" if command == encounter else "reused" if command == request else "created"}
                    await gm.send_json({"library": 2, "session": packet["session"], "invalidate": True})
                    await gm.send_json({"library": 2, "session": packet["session"],
                                        "chunk": json.dumps(response), "last": True})
                    self.assertEqual(await client.receive_json(timeout=2), response)
                else:
                    self.assertEqual(await client.receive_json(timeout=2), {"op": "result", "status": "failed"})
                self.assertEqual((await client.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
                if command["op"] == "wizard":
                    packet = await gm.receive_json(timeout=2)
                self.assertTrue(packet["close"])

    def test_wizard_content_rights(self):
        source = dict(id="a"*64, system="pf2e", revision="test", publication="Synthetic",
                      license="ORC", export=True, ai=False, notice="Synthetic attribution")
        def valid(rows):
            return valid_wizard({"op":"wizard","draft":dict(mechanics_fixture(),attribution=rows)})
        self.assertTrue(valid([source]))
        text = "Synthetic § " * 5000
        key = sha256(text.encode()).hexdigest()
        linked = dict(source, license="OGL", notice_id=key)
        del linked["notice"]
        draft = dict(mechanics_fixture(), attribution=[linked], game_notices={key:text})
        def check(**changes):
            return valid_wizard({"op":"wizard","draft":dict(draft,**changes)})
        self.assertTrue(check())
        self.assertFalse(valid([linked]))
        self.assertFalse(check(game_notices={key:text+"!"}))
        self.assertFalse(check(game_notices={key:text,sha256(b"x").hexdigest():"x"}))
        self.assertFalse(check(attribution=[source, linked]))
        for rows in ([], [source,source], [dict(source,export=False)], [dict(source,license="unknown")],
                     [dict(source,notice="x"*21001)], [dict(source,script="forbidden")]):
            self.assertFalse(valid(rows))

    def test_wizard_references_only_in_descriptions(self):
        example = mechanics_fixture()
        def accepts(**fields):
            return valid_wizard({"op": "wizard", "draft": {**example, **fields}})
        text = "Uses [[Fireball|Spell]] or [[Dragon’s Breath]]."
        self.assertTrue(accepts(description=text, actions=[dict(example["actions"][0], description=text)]))
        self.assertFalse(accepts(name=text))
        self.assertFalse(accepts(actions=[dict(example["actions"][0], trigger=text)]))
        for bad in ["[[d20]]", "[[2d6]]", "[[/r 1d6]]", "[[Fireball|]]", "[[Fireball|A|B]]", "[[Fireball]]{x}",
                    "[[[Fireball]]]", "[[ Fireball ]]", "[[Fireball", "[[x]] @UUID[Item.x]", "[[x]]]]", "[[a@x]]"]:
            self.assertFalse(accepts(description=bad), bad)

    def test_wizard_v14_shared_mechanics_fixture(self):
        example = mechanics_fixture()

        def valid(**patch):
            return valid_wizard({"op": "wizard", "draft": {**example, **patch}})

        self.assertTrue(valid())
        pacifist = example.copy()
        del pacifist["attacks"]
        self.assertTrue(valid_wizard({"op": "wizard", "draft": pacifist}))
        attack, action, entry = example["attacks"][0], example["actions"][0], example["spellcasting"][0]
        for uses in (100, 101):
            self.assertEqual(valid(spellcasting=[dict(entry, spells=[dict(name="Tide", rank=1, uses=uses)])]),
                             uses == 100)
        primary = dict(strike="Fin", damage="50d12+100", damage_type="untyped", attack=4,
                       damage_condition="When in the water", damage_category="splash")
        self.assertTrue(valid(**primary, range_increment=60, attacks=[dict(attack, range_max=10000)]))
        for invalid in [dict(range_increment=0), dict(range_increment=1.5), dict(range_max=10001),
                        dict(range_max=True), dict(range_max=None), dict(range_max=30, range_increment=5)]:
            self.assertFalse(valid(**primary, **invalid))
            self.assertFalse(valid(attacks=[dict(attack, **invalid)]))
        self.assertTrue(valid(attacks=[attack]*10))
        self.assertTrue(valid(**primary, attacks=[attack]*9))
        self.assertFalse(valid(**primary, attacks=[attack]*10))
        self.assertTrue(valid(actions=[dict(action, rules=[action["rules"][0]]*32)]))
        for patch in [
            dict(attack=4), dict(damage_condition="orphan"), dict(attacks=[attack]*11),
            dict(attacks=[dict(attack, damage="51d4")]), dict(attacks=[dict(attack, damage_condition=" ")]),
            dict(attacks=[dict(attack, extra_damage=[dict(damage="1", damage_type="void", condition="[[1d20]]")])]),
            dict(actions=[dict(action, trigger="@UUID[Actor.Bad]")]),
            dict(actions=[dict(action, frequency=dict(max=True, per="day"))]),
            dict(actions=[dict(action, rules=[dict(action["rules"][0], predicate=[dict(any=["x"])])])]),
            dict(actions=[dict(action, rules=[dict(action["rules"][0], option="[[Roll]]")])]),
            dict(actions=[dict(action, rules=[dict(example["passives"][0]["rules"][1], diceNumber=21)])]),
            dict(senses=[dict(name="Scent", acuity="unknown")]), dict(speeds=[dict(name="swim", value=0)]),
            dict(spellcasting=[dict(entry, slots=[1]*12)]), dict(spellcasting=[dict(entry, tradition=None)]),
            dict(spellcasting=[dict(entry, spells=[dict(name="Bad", rank=11)])]),
            dict(preserved=[dict(name="Shell", kind="action", data={})]),
            dict(items=[dict(name="Light", description="光"*500)]*22),
        ]:
            self.assertFalse(valid(**patch))

    def test_wizard_action_and_treasure_schema(self):
        def valid(**draft):
            return valid_wizard(dict(op="wizard", draft=dict(system="pf2e", name="Lamp", description="", **draft)))
        item = dict(kind="item", level=1, price_gp=3, bulk="L", rarity="common")
        self.assertTrue(valid(**item, item_type="treasure"))
        self.assertFalse(valid(**item, item_type="weapon"))
        monster = dict(kind="monster", level=1, hp=10, ac=12, speed=20, attack=4, perception=3,
                       fortitude=3, reflex=2, will=1, strike="Bite", damage="1d4", damage_type="piercing")
        action = dict(name="Dazzle", cost=2, description="Flash")
        self.assertTrue(valid(**monster, actions=[action] * 256))
        self.assertTrue(valid(**monster, actions=[dict(action, cost=0)]))
        self.assertFalse(valid(**monster, passives=[dict(action, cost=0)]))
        self.assertTrue(valid(**monster, actions=[dict(action, cost="reaction")]))
        self.assertFalse(valid(**monster, passives=[dict(action, cost="reaction")]))
        for cost in (None, False, "0", "Reaction", "reaction ", "passive", "free", -1, 4):
            self.assertFalse(valid(**monster, actions=[dict(action, cost=cost)]))
        for bad in ([], None, [action]*257, [dict(action, cost=True)], [dict(action, flags={})],
                    [dict(action, description="@UUID[Actor.X]")], [dict(action, description="x"*501)]):
            self.assertFalse(valid(**monster, actions=bad))

    def test_wizard_permits_only_closed_pf2e_rules_and_typed_components(self):
        def valid(draft):
            return valid_wizard(dict(op="wizard", draft=dict(system="pf2e", name="Crab", description="", **draft)))

        bonus = dict(key="FlatModifier", selector="ac", type="status", value=-1)
        resistance = dict(key="Resistance", type="fire", value=2)
        weakness = dict(key="Weakness", type="cold", value=1)
        feature = dict(name="Scales", description="", rules=[bonus, resistance, weakness])
        item = dict(kind="item", level=1, price_gp=3, bulk="L", rarity="common", traits=["magical"], rules=[bonus])
        attack = dict(name="Claw", attack=2, damage="2d6+3", damage_type="slashing")
        monster = dict(kind="monster", level=1, hp=10, ac=12, speed=20, attack=4, perception=3,
                       fortitude=3, reflex=2, will=1, strike="Bite", damage="1d4", damage_type="piercing",
                       traits=["aquatic"], adjustment="weak", languages=["Common"], attacks=[attack],
                       skills=[dict(name="Athletics", modifier=5)], actions=[dict(feature, description="Hit", cost=1)],
                       items=[feature], passives=[feature], effects=[feature])
        self.assertTrue(valid(item))
        self.assertTrue(valid(monster))
        lore = dict(kind="lore", name="Harbour Lore", modifier=170)
        self.assertTrue(valid(dict(monster, skills=[lore])))
        for bad in (dict(lore, kind=None), dict(lore, kind="skill"), dict(lore, name="x"*161),
                    dict(lore, modifier=201), dict(lore, modifier=True), dict(lore, system={})):
            self.assertFalse(valid(dict(monster, skills=[bad])))
        for bad in ([], [bonus] * 33, [{}], [dict(bonus, value=0)], [dict(bonus, value=True)],
                    [dict(bonus, value="@actor.level+1")], [dict(bonus, selector="all")], [dict(bonus, predicate=[])],
                    [dict(bonus, key="GrantItem")], [dict(resistance, value=51)], [dict(weakness, type="custom")]):
            self.assertFalse(valid(dict(item, rules=bad)))
            for field in ("actions", "passives", "items", "effects"):
                self.assertFalse(valid(dict(monster, **{field: [dict(monster[field][0], rules=bad)]})))
        for override in [dict(adjustment="strong"), dict(skills=[dict(name="Roll", modifier=61)]),
                         dict(languages=["Common"] * 257), dict(traits=[{"name": "aquatic"}]),
                         dict(attacks=[dict(attack, damage="1d6+@mod")]), dict(items=[dict(feature, uuid="Item.x")]),
                         dict(passives=[dict(feature, description="@UUID[Item.X]")]), dict(effects=[feature] * 257)]:
            self.assertFalse(valid(dict(monster, **override)))

    def test_wizard_accepts_only_bounded_pf2e_records(self):
        shared = {"name": "Crab", "description": "Hides\non the rocks.", "system": "pf2e"}
        npc = dict(shared, kind="monster", level=-1, hp=10, ac=13, attack=4, speed=20,
                   perception=3, fortitude=1, reflex=2, will=3, strike="Claw", damage="1d6+3", damage_type="slashing")
        encounter = dict(shared, kind="encounter", party_level=3, party_size=4,
                         creatures=[{"name": "Crab", "level": -1, "count": 2}])
        for draft in [npc, encounter]:
            request = {"op": "wizard", "draft": draft}
            self.assertTrue(valid_wizard(request))
            self.assertFalse(valid_request(request))
            for override in [{"flags": {}}, {"name": " Crab"}, {"description": "@UUID[Item.shell]"},
                             {"description": "[[1d20]]"}, {"system": "other"}, {"description": "<b>"},
                             {"damage": "10d6+101"}, {"hp": True}, {"party_level": 4}, {"creatures": []}]:
                self.assertFalse(valid_wizard({**request, "draft": {**draft, **override}}))

    async def test_browser_compendium_requires_catalogue_index_revision_and_live_permission(self):
        await self.roster()
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        await publisher.receive_json(timeout=2)
        await publisher.send_json({"library": 2, "enable": True})
        async with self.client.ws_connect("/v2/browser-library", origin=PORTAL) as viewer:
            await viewer.send_json({"world": "game", "token": ONE})
            self.assertEqual((await viewer.receive_json(timeout=2))["directory"], 1)
            pack = "module-" + "j" * 110 + "." + "book-" + "p" * 110
            uuid = "Compendium." + pack + ".JournalEntry.volume"
            info = {"id": pack, "name": "Atlas", "kind": "journal"}
            open_pack = {"op": "pack", "pack": pack}
            read = {"op": "read", "uuid": uuid}
            row = {"uuid": uuid, "kind": "journal", "name": "Volume", "parent": "Atlas"}
            document = {**row, "revision": "a" * 64, "access": "observer", "managed": False,
                        "audience": [], "links": []}

            async def deny(request):
                await viewer.send_json(request)
                self.assertEqual(await viewer.receive_json(timeout=2), {"op": "error", "code": "denied"})

            async def forward(request, reply):
                await viewer.send_json(request)
                packet = await publisher.receive_json(timeout=2)
                self.assertEqual(packet["sync"], 1)
                self.assertEqual(packet["directoryCursor"], 1)
                self.assertNotIn("journalPreview", packet)
                if request["op"] == "read":
                    self.assertEqual(packet["bookPages"], 1)
                await publisher.send_json({"library": 2, "session": packet["session"],
                                           "chunk": json.dumps(reply), "last": True})
                return await viewer.receive_json(timeout=2)

            await deny(open_pack)
            directory = {"op": "list", "world": "game", "user": "a", "name": "Coast", "gm": False,
                         "players": [], "docs": [], "packs": [info], "seq": 1, "truncated": False}
            listing = await forward({"op": "list", "cursor": 1}, directory)
            self.assertEqual(listing, {"op": "list", "docs": [], "packs": [info], "truncated": False})
            for bad in (read, dict(open_pack, pack="atlas.other"), dict(open_pack, revision="c"*64),
                        dict(open_pack, snapshot=True), {"op": "sync", "since": 1}, {"op": "publish"},
                        {"op": "read", "uuid": "Scene.island"}):
                await deny(bad)
            first = {**open_pack, "truncated": True, "next": "d" * 64}
            reply = await forward(open_pack, {**first, "revision": "c"*64, "unchanged": False, "docs": []})
            self.assertEqual(reply, {**first, "docs": []})
            await deny(read)
            last = dict(open_pack, cursor=first["next"])
            response = await forward(last, {**last, "revision": "f"*64, "unchanged": False,
                                            "docs": [document], "truncated": False})
            self.assertEqual(response, {**last, "docs": [row], "truncated": False})
            for invalid in (dict(read, page=0), dict(read, page=True), dict(read, page=10001),
                            dict(read, uuid=uuid+"x"), dict(read, level="private")):
                await deny(invalid)
            for number in (1, 3):
                body = {"page": number, "pageCount": 30, "pageName": "Section", "text": "Harbour",
                        "blocks": [{"kind": "paragraph", "runs": [{"text": "Welcome"}]}]}
                detail = {**document, **body, "secret": ""}
                request = read if number == 1 else dict(read, page=number)
                projected = await forward(request, {"op": "read", "doc": detail})
                self.assertEqual(projected, {"op": "read", "doc": {**row, **body}})
            stale = await forward(read, {"op": "read", "doc": dict(detail, revision="b"*64, page=1)})
            self.assertEqual(stale, {"op": "invalidate"})
            await deny(read)
            await deny(open_pack)

    async def test_browser_live_directory_cursor_scopes_reads_to_the_current_page(self):
        await self.roster()
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        await publisher.receive_json(timeout=2)
        await publisher.send_json({"library": 2, "enable": True})
        auth = {"world": "game", "token": ONE}
        async with self.client.ws_connect("/v2/browser-library", origin=PORTAL) as viewer:
            await viewer.send_json(auth)
            self.assertEqual(await viewer.receive_json(timeout=2), {"ready": True, "protocol": 2, "directory": 1})
            token = "e" * 64
            for i in range(2):
                request = {"op": "list"}
                if i:
                    request["cursor"] = token
                await viewer.send_json(request if i else dict(request, cursor=1))
                packet = await publisher.receive_json(timeout=2)
                self.assertEqual(packet["directoryCursor"], 1)
                self.assertEqual(packet["request"], request)
                row = {"uuid": f"Actor.a{i}", "kind": "actor", "name": "A", "parent": ""}
                doc = {**row, "managed": False, "access": "observer", "revision": "d"*64, "links": [], "audience": []}
                page = {**request, "truncated": i == 0}
                if not i:
                    page["next"] = token
                directory = {**page, "world": "game", "user": "a", "name": "Coast", "gm": False,
                             "players": [], "docs": [doc]}
                await publisher.send_json({"library": 2, "session": packet["session"],
                                           "chunk": json.dumps(directory), "last": True})
                self.assertEqual(await viewer.receive_json(timeout=2), {**page, "docs": [row]})
            await viewer.send_json({"op": "read", "uuid": "Actor.a0"})
            self.assertEqual(await viewer.receive_json(timeout=2), {"op": "error", "code": "denied"})

    async def test_browser_library_is_player_only_directory_bound_and_read_only(self):
        route = "/v2/browser-library"
        for origin in [None, ORIGIN, "null", PORTAL + ".other.org"]:
            with self.assertRaises(aiohttp.WSServerHandshakeError) as error:
                await self.client.ws_connect(route, origin=origin)
            self.assertEqual(error.exception.status, 403)
        gm = await self.roster()
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        await publisher.receive_json(timeout=2)
        auth = {"world": "game", "token": ONE}
        async with self.client.ws_connect(route, origin=PORTAL) as viewer:
            await viewer.send_json(auth)
            self.assertEqual((await viewer.receive(timeout=2)).data, 1008)
        await publisher.send_json({"library": 2, "enable": True})
        verifier = sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()
        await gm.send_json({"library": 2, "enable": verifier})
        for invalid in [{**auth, "world": "table"}, {**auth, "token": THREE}]:
            async with self.client.ws_connect(route, origin=PORTAL) as viewer:
                await viewer.send_json(invalid)
                self.assertEqual((await viewer.receive(timeout=2)).data, 1008)
        async with self.client.ws_connect(route, origin=PORTAL) as viewer:
            await viewer.send_json(auth)
            self.assertEqual(await viewer.receive_json(timeout=2), {"ready": True, "protocol": 2, "directory": 1})
            await self.library(ONE, 409)
            read = {"op": "read", "uuid": "Actor.robin"}
            for denied in [read, {"op": "publish"}, {"op": "snapshot"}, {"op": "pack"}]:
                await viewer.send_json(denied)
                self.assertEqual(await viewer.receive_json(timeout=2), {"op": "error", "code": "denied"})
            doc = {"uuid": "Actor.robin", "kind": "actor", "parent": "", "name": "Robin"}
            metadata = {**doc, "managed": False, "access": "owner", "revision": "0"*64, "links": [], "audience": []}
            directory = {"op": "list", "world": "game", "user": "a", "name": "Coast", "gm": False,
                         "players": [], "docs": [metadata], "truncated": False}
            await viewer.send_json({"op": "list"})
            req = await publisher.receive_json(timeout=2)
            self.assertEqual(req["request"], {"op": "list"})
            envelope = {"library": 2, "session": req["session"]}
            await publisher.send_json({**envelope, "chunk": json.dumps(directory), "last": True})
            self.assertEqual(await viewer.receive_json(timeout=2), {"op": "list", "docs": [doc], "truncated": False})
            details = [{"label": "AC", "value": "14"}]
            body = {"op": "read", "doc": {**metadata, "text": "Sea guide", "secret": "", "details": details}}
            await viewer.send_json(read)
            req = await publisher.receive_json(timeout=2)
            self.assertEqual(req["layout"], 1)
            self.assertEqual(req["request"], read)
            await publisher.send_json({**envelope, "chunk": json.dumps(body), "last": True})
            self.assertEqual(await viewer.receive_json(timeout=2),
                             {"op": "read", "doc": {**doc, "text": "Sea guide", "details": details}})
            await viewer.send_json(read)
            await publisher.receive_json(timeout=2)
            await publisher.send_json({**envelope, "invalidate": True})
            await publisher.send_json({**envelope, "chunk": json.dumps(body), "last": True})
            self.assertEqual(await viewer.receive_json(timeout=2), {"op": "invalidate"})
            await viewer.send_json(read)
            self.assertEqual(await viewer.receive_json(timeout=2), {"op": "error", "code": "denied"})
            await gm.send_json({"players": []})
            self.assertEqual((await viewer.receive(timeout=2)).data, 1008)

    async def test_private_library_is_separate_from_events_and_revoked(self):
        await self.library(ONE, 503)
        await self.library(ONE, 426, protocol="1")
        await self.library(ONE, 403, origin=ORIGIN)
        gm, publisher, reader = await self.player_library()
        await self.library(GM, 403)
        await self.library(ONE, 409)
        await reader.send_json({"op": "list"})
        req = await publisher.receive_json(timeout=2)
        self.assertEqual(req["request"], {"op": "list"})
        self.assertNotIn("rich", req)
        self.assertNotIn("listening", req)
        envelope = {"library": 2, "session": req["session"]}
        answer = {"op": "list", "world": "game", "user": "a", "name": "Harbour",
                  "gm": False, "players": [], "docs": [], "truncated": False}
        encoded = json.dumps(answer)
        await publisher.send_json({**envelope, "chunk": encoded[:20], "last": False})
        await publisher.send_json({**envelope, "invalidate": True})
        await publisher.send_json({**envelope, "chunk": encoded[20:], "last": True})
        self.assertEqual(await reader.receive_json(timeout=2), answer)
        self.assertEqual(await reader.receive_json(timeout=2), {"op": "invalidate"})
        await reader.send_json({"op": "publish", "name": "A", "text": "B", "audience": [],
                                "uuid": "", "revision": ""})
        self.assertEqual(await reader.receive_json(timeout=2), {"op": "error", "code": "denied"})
        await reader.send_json({"op": "read", "uuid": "Compendium.secrets"})
        self.assertEqual((await reader.receive_json(timeout=2))["code"], "invalid")
        await reader.send_json({"op": "read", "uuid": "Item.key"})
        req = await publisher.receive_json(timeout=2)
        self.assertEqual(req["rich"], 1)
        self.assertEqual(req["request"], {"op": "read", "uuid": "Item.key"})
        # Existing modules answer without a structured body.
        answer = {"op": "read", "doc": {"uuid": "Item.key", "kind": "item", "name": "Key",
                  "parent": "", "revision": "0" * 64, "managed": False, "access": "observer",
                  "links": [], "audience": [], "text": "", "secret": ""}}
        await publisher.send_json({**envelope, "chunk": json.dumps(answer), "last": True})
        self.assertEqual(await reader.receive_json(timeout=2), answer)
        recorder = await self.desktop(ONE)
        self.assertTrue((await publisher.receive_json(timeout=2))["listening"])
        await publisher.send_json(EVENT)
        self.assertEqual(await recorder.receive_json(timeout=2), EVENT)
        await gm.send_json({"players": [member("a", THREE)]})
        for ws in [reader, recorder, publisher]:
            self.assertEqual((await ws.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)

    async def test_live_book_pages_require_negotiation(self):
        gm = await self.roster()
        verifier = sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()
        await gm.send_json({"library": 2, "enable": verifier})
        await self.library(verifier, 403)
        headers = {**bearer(THREE), "X-PWQ-Library": "sync1", "X-Call-Notes-Protocol": "2",
                   "X-PWQ-Documents": "1", "X-PWQ-Book-Pages": "1"}
        reader = await self.client.ws_connect("/v2/library", headers=headers)
        self.addAsyncCleanup(reader.close)
        uuid = "Compendium.guide.books.JournalEntry.volume"
        for target in (1, 3):
            request = {"op": "read", "uuid": uuid}
            if target != 1:
                request["page"] = target
            await reader.send_json(request)
            packet = await gm.receive_json(timeout=2)
            self.assertEqual(packet["bookPages"], 1)
            self.assertEqual(packet["request"], request)
            doc = {"uuid": uuid, "name": "Volume", "kind": "journal", "access": "observer",
                   "revision": "0" * 64, "parent": "", "text": "Page text", "secret": "", "audience": [],
                   "managed": False, "links": [], "page": target, "pageName": "Chapter", "pageCount": 200}
            reply = {"op": "read", "doc": doc}
            await gm.send_json({"library": 2, "session": packet["session"], "chunk": json.dumps(reply), "last": True})
            self.assertEqual(await reader.receive_json(timeout=2), reply)

    async def test_gm_scene_levels_require_live_capability_and_echo_the_target(self):
        gm = await self.roster()
        verifier = sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()
        await gm.send_json({"library": 2, "enable": verifier})
        await self.library(verifier, 403)
        request = {"op": "read", "uuid": "Scene.quay", "level": "pier"}
        old = await self.library(THREE)
        await old.send_json(request)
        self.assertEqual((await old.receive_json(timeout=2))["code"], "invalid")
        await old.close()
        self.assertTrue((await gm.receive_json(timeout=2))["close"])
        headers = {**bearer(THREE), "X-PWQ-Library": "sync1", "X-Call-Notes-Protocol": "2",
                   "X-PWQ-Documents": "1", "X-PWQ-Scene-Levels": "1"}
        reader = await self.client.ws_connect("/v2/library", headers=headers)
        self.addAsyncCleanup(reader.close)
        await reader.send_json(request)
        packet = await gm.receive_json(timeout=2)
        self.assertEqual(packet["levels"], 1)
        self.assertEqual(packet["request"], request)
        doc = {"uuid": "Scene.quay", "name": "Quay", "kind": "scene", "access": "owner",
               "revision": "0" * 64, "parent": "", "text": "", "secret": "", "audience": [],
               "managed": False, "links": [], "pins": [], "level": "pier",
               "levels": [{"id": "pier", "name": "Pier"}]}
        answer = {"op": "read", "doc": doc}
        await gm.send_json({"library": 2, "session": packet["session"], "chunk": json.dumps(answer), "last": True})
        self.assertEqual(await reader.receive_json(timeout=2), answer)

    async def test_gm_library_review_and_stale_session(self):
        gm = await self.roster()
        verifier = sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()
        await gm.send_json({"library": 2, "enable": verifier})
        await self.library(verifier, 403)
        await self.desktop(THREE, 403)
        reader = await self.library(THREE)
        request = {"op": "publish", "name": "Notice", "text": "A clue.", "audience": ["a"],
                   "uuid": "", "revision": ""}
        await reader.send_json({**request, "audience": ["*", "a"]})
        self.assertEqual((await reader.receive_json(timeout=2))["code"], "invalid")
        await reader.send_json(request)
        first = await gm.receive_json(timeout=2)
        self.assertEqual(first["request"], request)
        await reader.close()
        self.assertEqual(await gm.receive_json(timeout=2),
                         {"library": 2, "session": first["session"], "close": True})
        reader = await self.library(THREE)
        await reader.send_json(request)
        next_req = await gm.receive_json(timeout=2)
        self.assertNotEqual(next_req["session"], first["session"])
        await gm.send_json({"library": 2, "session": first["session"], "chunk": "expired", "last": True})
        answer = {"op": "published", "uuid": "JournalEntry.log.JournalEntryPage.page", "revision": "0" * 64}
        await gm.send_json({"library": 2, "session": next_req["session"], "chunk": json.dumps(answer), "last": True})
        self.assertEqual(await reader.receive_json(timeout=2), answer)
        await gm.close()
        self.assertEqual((await reader.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)

    async def test_gm_events_are_separate_from_players_library_and_roster(self):
        gm = await self.roster()
        verifier = sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()
        await gm.send_json({"recorder": verifier})
        await self.desktop(verifier, 403)
        await self.desktop(GM, 403)
        await self.library(THREE, 403)
        desktop = await self.desktop(THREE, rolls=True)
        self.assertTrue((await gm.receive_json(timeout=2))["listening"])
        await self.desktop(THREE, 409)
        player = await self.connect(await self.ticket("player", "a", ONE))
        self.assertEqual((await player.receive_json(timeout=2))["rolls"], 1)
        legacy = await self.desktop(ONE)
        self.assertTrue((await player.receive_json(timeout=2))["listening"])
        # GM enrollment survives changes to the roster of players.
        await gm.send_json({"players": [member("a", ONE)]})
        detail = {**EVENT, "d20": 12}
        await gm.send_json(detail)
        await player.send_json({**detail, "id": "other"})
        self.assertEqual(await desktop.receive_json(timeout=2), detail)
        self.assertEqual(await legacy.receive_json(timeout=2), {**EVENT, "id": "other"})
        await gm.close()
        for client in (desktop, legacy):
            self.assertEqual((await client.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)

    async def test_dice_style_negotiation_is_per_recorder(self):
        await self.roster()
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        self.assertTrue((await publisher.receive_json(timeout=2))["ready"])
        event = {**EVENT, "d20": 11, "dieStyle": {"body": 0, "label": 0xffffff, "edge": 0x654321}}
        event["dice"] = {"keep": "highest", "faces": [{"sides": 20, "value": 1, "state": "dropped"},
                                                       {"sides": 20, "value": 11, "state": "kept"}]}
        for rolls, styled, dice in [(True, True, True), (True, True, False), (True, False, True),
                                    (False, True, True), (False, False, False)]:
            desktop = await self.desktop(ONE, rolls=rolls, styled=styled, dice=dice)
            subscription = await publisher.receive_json(timeout=2)
            self.assertEqual(subscription.get("dieStyle") == 1, rolls and styled)
            self.assertEqual(subscription.get("dice") == 1, rolls and dice)
            await publisher.send_json(event)
            expected = dict(event)
            if not rolls:
                del expected["d20"]
            if not (rolls and styled):
                del expected["dieStyle"]
            if not (rolls and dice):
                del expected["dice"]
            self.assertEqual(await desktop.receive_json(timeout=2), expected)
            await desktop.close()
            self.assertFalse((await publisher.receive_json(timeout=2))["listening"])

    async def test_ambiguous_gm_recorder_token_rejected(self):
        gm = await self.roster()
        await gm.send_json({"recorder": sha256(f"pwq-library-v2:game:gm:{ONE}".encode()).hexdigest()})
        await self.desktop(ONE, 403)

    async def test_duplicate_gm_and_player_token_rejected(self):
        gm = await self.roster()
        await gm.send_json({"library": 2, "enable": sha256(f"pwq-library-v2:game:gm:{ONE}".encode()).hexdigest()})
        await self.library(ONE, 403)

    async def test_player_library_rejects_sensitive_fields(self):
        _, publisher, reader = await self.player_library()
        uuid = "JournalEntry.chapter.JournalEntryPage.one"
        await reader.send_json({"op": "read", "uuid": uuid})
        request = await publisher.receive_json(timeout=2)
        doc = {"uuid": uuid, "kind": "journal", "name": "Clue", "parent": "Chapter",
               "revision": "0" * 64, "managed": False, "access": "observer", "links": [],
               "audience": [], "text": "Public", "secret": "Secret"}
        await publisher.send_json({"library": 2, "session": request["session"], "last": True,
                                   "chunk": json.dumps({"op": "read", "doc": doc})})
        self.assertEqual((await reader.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)

    async def test_authentication(self):
        await self.desktop(ONE, 503)
        await self.desktop("bad", 401)
        await self.ticket("player", "a", ONE, 503)
        await self.ticket("gm", "gm", GM, 403, world="other")
        await self.ticket("gm", "gm", GM, 403, origin="https://other.example.org")
        await self.ticket("gm", "gm", ONE, 403)
        await self.roster()
        await self.ticket("gm", "gm", GM, 409)
        await self.desktop("d" * 64, 403)
        await self.ticket("player", "a", TWO, 403)
        await self.desktop(member("a", ONE)["verifier"], 403)
        ticket = await self.ticket("player", "a", ONE)
        first = await self.connect(ticket)
        self.assertFalse((await first.receive_json(timeout=2))["listening"])
        await self.ticket("player", "a", ONE, 409)
        replay = await self.connect(ticket)
        self.assertEqual((await replay.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)

    async def test_protocol_negotiation(self):
        body = {"role": "gm", "id": "gm", "world": "game"}
        for fields in ({}, {"protocol": 2}, {"protocol": True}, {"protocol": "1"}):
            async with self.client.post("/v1/ticket", headers={"Origin": ORIGIN, **bearer(GM)},
                                        json={**body, **fields}) as response:
                self.assertEqual(response.status, 426)
                self.assertEqual(response.headers["X-Call-Notes-Protocol"], "1")
                self.assertEqual(response.headers["Access-Control-Allow-Origin"], ORIGIN)
        await self.desktop(ONE, 426, None)
        await self.desktop(ONE, 426, "2")

    async def test_shared_auth_budget(self):
        # Different untrusted forwarded IPs never select a different budget.
        for i in range(40):
            async with self.client.post("/v1/ticket", headers={
                "Origin": ORIGIN, "X-Forwarded-For": f"192.0.2.{i}"
            }) as response:
                self.assertEqual(response.status, 401)
        async with self.client.post("/v1/ticket", headers={"Origin": ORIGIN}) as response:
            self.assertEqual(response.status, 429)
            self.assertIn(int(response.headers["Retry-After"]), range(1, 61))
            self.assertEqual(response.headers["Access-Control-Allow-Origin"], ORIGIN)
            self.assertIn("Retry-After", response.headers["Access-Control-Expose-Headers"])
        await self.desktop(ONE, 429)
        with self.assertRaises(aiohttp.WSServerHandshakeError) as e:
            await self.client.ws_connect("/v1/module", origin=ORIGIN)
        self.assertEqual(e.exception.status, 429)
        async with self.client.options("/v1/ticket", headers={"Origin": ORIGIN}) as response:
            self.assertEqual(response.status, 204)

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
        marker = {"id": "round1", "kind": "round", "user": "Encounter", "text": "Round 1"}
        await publisher_a.send_json(marker)
        self.assertEqual(await reader_a.receive_json(timeout=2), marker)
        await publisher_b.send_json({**EVENT, "id": "roll2"})
        self.assertEqual((await reader_b.receive_json(timeout=2))["id"], "roll2")
        await gm.send_json({"players": [member("b", TWO)]})
        for ws in (reader_a, publisher_a):
            self.assertEqual((await ws.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
        await self.desktop(ONE, 403)
        await gm.close()
        for ws in (reader_b, publisher_b):
            self.assertEqual((await ws.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
        await self.desktop(TWO, 503)

    async def test_separate_worlds_same_user_id(self):
        first = await self.roster()
        await self.ticket("gm", "gm", GM, 403, world="table")
        second = await self.connect(await self.ticket("gm", "gm", SECOND_GM, world="table"))
        self.assertTrue((await second.receive_json(timeout=2))["ready"])
        await second.send_json({"players": [member("a", THREE, "table"), member("b", TWO, "table")]})
        await self.ticket("player", "a", ONE, 403, world="table")
        await self.ticket("player", "a", THREE, 403, world="game")
        # Reusing TWO in two worlds must not select either arbitrarily.
        await self.desktop(TWO, 403)

        async def subscribe(world, token):
            publisher = await self.connect(await self.ticket("player", "a", token, world=world))
            self.assertTrue((await publisher.receive_json(timeout=2))["ready"])
            reader = await self.desktop(token)
            self.assertTrue((await publisher.receive_json(timeout=2))["listening"])
            return publisher, reader

        a, reader_a = await subscribe("game", ONE)
        b, reader_b = await subscribe("table", THREE)
        await a.send_json(EVENT)
        self.assertEqual(await reader_a.receive_json(timeout=2), EVENT)
        await b.send_json({**EVENT, "id": "other"})
        self.assertEqual((await reader_b.receive_json(timeout=2))["id"], "other")
        await first.close()
        for socket in (reader_a, a):
            self.assertEqual((await socket.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)
        await self.desktop(ONE, 403)
        await b.send_json({**EVENT, "id": "still-online"})
        self.assertEqual((await reader_b.receive_json(timeout=2))["id"], "still-online")

    async def test_module_disconnect(self):
        await self.roster()
        await self.desktop(ONE, 502)
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        await publisher.receive_json(timeout=2)
        reader = await self.desktop(ONE)
        await publisher.close()
        self.assertEqual((await reader.receive(timeout=2)).type, aiohttp.WSMsgType.CLOSE)

    async def test_rotate(self):
        gm = await self.roster()
        old = await self.ticket("player", "a", ONE)
        publisher = await self.connect(await self.ticket("player", "a", ONE))
        await publisher.receive_json(timeout=2)
        reader = await self.desktop(ONE)
        self.assertTrue((await publisher.receive_json(timeout=2))["listening"])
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
        self.assertTrue(valid_event({**EVENT, "d20": 20, "total": 43}))
        self.assertFalse(valid_event({**EVENT, "dieStyle": {"body": 1}}))
        for style in [None, [], {}, {"body": -1}, {"label": 0}, {"body": True}, {"body": "blue"},
                      {"body": 1, "edge": 0x1000000}, {"body": 1, "texture": "private"}]:
            self.assertFalse(valid_event({**EVENT, "d20": 12, "dieStyle": style}))
        for value in (-1, 0, 21, True, 1.5, "20"):
            self.assertFalse(valid_event({**EVENT, "d20": value}))
        self.assertFalse(valid_event({k: v for k, v in {**EVENT, "d20": 12}.items() if k != "total"}))
        for patch in [{"type": "speech"}, {"formula": "private"}, {"kind": "unknown"},
                      {"text": "line\nbreak"}, {"text": "<b>secret</b>"}, {"total": True},
                      {"text": "a" * 1001}, {"id": ""}, {"token": " "}, {"kind": "chat"}]:
            self.assertFalse(valid_event({**EVENT, **patch}))

    def test_dice_allowlist(self):
        a = {"sides": 20, "value": 6, "state": "kept"}
        b = {"sides": 20, "value": 11, "state": "dropped"}
        base = {**EVENT, "d20": 6}
        detail = {"faces": [a, b], "keep": "lowest"}
        self.assertTrue(valid_event({**base, "dice": detail}))
        for patch in (None, [], {}, {"faces": [a]}, {"faces": [a]*17}, {**detail, "keep": "highest"},
                      {**detail, "formula": "private"}, {"faces": [b, b]}, {"faces": [b, b, a, a]}):
            self.assertFalse(valid_event({**base, "dice": patch}))
        for patch in [{"value": True}, {"value": 21}, {"sides": 21}, {"sides": 1}, {"state": "private"},
                      {"value": 0}, {"sides": 20.0}, {"formula": "private"}]:
            self.assertFalse(valid_event({**base, "dice": {"faces": [a, {**b, **patch}]}}))
        self.assertFalse(valid_event({**base, "d20": 16, "dice": detail}))
        self.assertFalse(valid_event({**EVENT, "dice": detail}))
        self.assertTrue(valid_event({**EVENT, "dice": {"faces": [a, a]}}))

    def test_markers(self):
        for kind, text in [("encounter_start", "Encounter started"), ("encounter_end", "Encounter ended"),
                           ("round", "Round 99999")]:
            event = {"id": "m", "user": "Encounter", "kind": kind, "text": text}
            self.assertTrue(valid_event(event))
            for patch in [{"total": 1}, {"token": "Hidden"}, {"user": "GM"}, {"text": "Round 0"},
                          {"text": "Round 100000"}, {"text": "Round 1 extra"}]:
                self.assertFalse(valid_event({**event, **patch}))
        turn = {"id": "turn1", "user": "Archie", "kind": "turn", "text": "Player turn"}
        self.assertTrue(valid_event(turn))
        self.assertTrue(valid_event({**turn, "token": "Kelemvor"}))
        self.assertFalse(valid_event({**turn, "text": "Turn 2"}))
        self.assertFalse(valid_event({**turn, "total": 1}))


if __name__ == "__main__":
    unittest.main()
