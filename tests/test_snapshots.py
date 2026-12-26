"""Synthetic, expiring Foundry library grants. Only temporary TLS sockets and SQLite files."""
from dataclasses import replace
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import aiohttp

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "relay"))
import snapshots
import test_server
from server import Config, World, application
from test_server import GM, ONE, ORIGIN, SECOND_GM, THREE, TWO, bearer, member

PAGE = {"uuid": "JournalEntry.book.JournalEntryPage.clue", "kind": "journal",
        "name": "Gate", "parent": "Island", "managed": False, "access": "owner",
        "revision": "0" * 64, "links": ["Item.key"], "audience": [], "text": "Clue",
        "secret": "", "blocks": [{"kind": "paragraph", "runs": [
            {"text": "Clue", "bold": True, "uuid": "Item.key"},
            {"text": "Map", "href": "https://example.org/map"}]}]}
SAVE = {"op": "snapshot", "uuid": PAGE["uuid"]}
READ = {"op": "read", "uuid": PAGE["uuid"]}


class Storage(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.path = self.root / "library.sqlite3"
        self.config = self.root / "config.yaml"
        self.base = f"foundry_origin: {ORIGIN}\nworld: game\ngm_secret: '{GM}'\n"
        self.config.write_text(self.base + f"snapshots:\n  path: {self.path}\n")
        self.cfg = Config.read(self.config)
        self.grant = snapshots.Grant("game", "a", False, member("a", ONE)["verifier"])

    def test_unsafe_settings_and_files(self):
        self.assertEqual(self.cfg.snapshots.ttl_seconds, 86400)
        self.assertFalse(self.path.exists())
        for value in ["null", "true", "{}", "{path: local}",
                      *[f"{{path: /test, ttl_seconds: {ttl}}}" for ttl in ("true", "0", "604801", "1.5")]]:
            self.config.write_text(self.base + f"snapshots: {value}\n")
            with self.assertRaises((ValueError, TypeError)):
                Config.read(self.config)
        self.root.chmod(0o755)
        with self.assertRaises(ValueError):
            snapshots.SnapshotStore(self.cfg)
        self.root.chmod(0o700)
        self.path.touch()
        self.path.chmod(0o644)
        with self.assertRaises(ValueError):
            snapshots.SnapshotStore(self.cfg)
        self.path.unlink()
        self.path.symlink_to(self.config)
        with self.assertRaises(OSError):
            snapshots.SnapshotStore(self.cfg)

    def test_budgets_expiry_and_isolation(self):
        store = snapshots.SnapshotStore(self.cfg)
        self.addCleanup(store.close)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        other = snapshots.Grant("game", "b", False, member("b", TWO)["verifier"])
        second = {**PAGE, "uuid": "JournalEntry.book.JournalEntryPage.key"}
        with patch.object(snapshots, "MAX_PAGES", 1), patch.object(snapshots, "TOTAL_PAGES", 2):
            self.assertTrue(store.save(self.grant, PAGE))
            self.assertTrue(store.save(self.grant, PAGE))
            self.assertIsNone(store.save(self.grant, second))
            self.assertTrue(store.save(other, second))
            self.assertIsNone(store.save(self.grant._replace(user="c"), PAGE))
        for limit in ("MAX_DOCUMENT", "MAX_BYTES", "TOTAL_BYTES"):
            with patch.object(snapshots, limit, 1):
                self.assertIsNone(store.save(self.grant, PAGE))
        self.assertEqual(store.load(self.grant, second["uuid"]), [])
        self.assertEqual(len(store.load(self.grant)), 1)
        self.assertEqual(store.matches(ONE), {self.grant})
        self.assertEqual(store.matches(self.grant.verifier), set())
        with patch("snapshots.time.time", return_value=time.time() + 86401):
            self.assertFalse(store.matches(ONE))
            store.purge()
            self.assertFalse(store.grants())

    def test_operator_clear_issuer_rotation_and_digest(self):
        def save():
            store = snapshots.SnapshotStore(self.cfg)
            store.save(self.grant, PAGE)
            store.close()

        def empty(cfg):
            store = snapshots.SnapshotStore(cfg)
            try:
                self.assertFalse(store.grants())
            finally:
                store.close()

        save()
        subprocess.run([sys.executable, "-E", "-s", ROOT / "relay/server.py", self.config,
                        "--clear-snapshots", "game", "a"], check=True)
        empty(self.cfg)
        save()
        empty(replace(self.cfg, foundry_origin="https://other.example.org"))
        save()
        empty(replace(self.cfg, worlds=(World("game", SECOND_GM),)))
        save()
        empty(replace(self.cfg, worlds=(World("other", GM),)))
        for sql in ("UPDATE pages SET body=x'7b7d'", "UPDATE pages SET expires=expires+3600"):
            save()
            db = sqlite3.connect(self.path)
            with db:
                db.execute(sql)
            db.close()
            empty(self.cfg)

    def test_reconnect_before_prune_keeps_unexpired_documents(self):
        store = snapshots.SnapshotStore(self.cfg)
        self.addCleanup(store.close)
        second = {**PAGE, "uuid": "JournalEntry.book.JournalEntryPage.key"}
        with patch("snapshots.time.time", return_value=100):
            first_expiry = store.save(self.grant, PAGE)
        with patch("snapshots.time.time", return_value=120):
            last_expiry = store.save(self.grant, second)
        with patch("snapshots.time.time", return_value=first_expiry):
            self.assertEqual(store.expires(self.grant), last_expiry)
            self.assertEqual(store.load(self.grant, PAGE["uuid"]), [])
            self.assertEqual([doc["uuid"] for doc in store.load(self.grant)], [second["uuid"]])


class Offline(test_server.RelayFixture):
    ttl = 86400

    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "library.sqlite3"
        await self.start()

    async def start(self, enabled=True):
        storage = snapshots.SnapshotConfig(str(self.path), self.ttl) if enabled else None
        def configured(cfg):
            return application(replace(cfg, snapshots=storage))
        with patch.object(test_server, "application", configured):
            await super().asyncSetUp()

    async def library_ws(self, token=ONE, *, offline=True, status=101, sync=True):
        headers = {**bearer(token), "X-Call-Notes-Protocol": "2"}
        if sync:
            headers["X-PWQ-Library"] = "sync1"
        if offline:
            headers["X-PWQ-Offline"] = "1"
        if status != 101:
            with self.assertRaises(aiohttp.WSServerHandshakeError) as exc:
                await self.client.ws_connect("/v2/library", headers=headers)
            self.assertEqual(exc.exception.status, status)
            return
        ws = await self.client.ws_connect("/v2/library", headers=headers)
        self.addAsyncCleanup(ws.close)
        return ws

    async def player(self, sync=True):
        self.gm = await self.roster()
        self.publisher = await self.connect(await self.ticket("player", "a", ONE))
        self.assertTrue((await self.publisher.receive_json(timeout=2))["ready"])
        await self.publisher.send_json({"library": 2, "enable": True})
        self.live = await self.library_ws(offline=False, sync=sync)

    async def browser_reply(self, request, answer, invalidate=False):
        await self.live.send_json(request)
        frame = await self.publisher.receive_json(timeout=2)
        if request == SAVE:
            self.assertEqual(frame["request"], READ)
        self.envelope = {"library": 2, "session": frame["session"]}
        if invalidate:
            await self.publisher.send_json({**self.envelope, "invalidate": True})
        await self.publisher.send_json({**self.envelope, "last": True, "chunk": json.dumps(answer)})
        return await self.live.receive_json(timeout=2)

    async def save(self, doc=PAGE):
        result = await self.browser_reply(SAVE, {"op": "read", "doc": doc})
        self.assertEqual(result["op"], "saved")
        self.assertEqual(result["uuid"], PAGE["uuid"])
        return result["expires"]

    async def closed(self, ws):
        self.assertEqual((await ws.receive(timeout=4)).type, aiohttp.WSMsgType.CLOSE)

    async def test_public_copy_only_restart_and_clear(self):
        await self.player()
        await self.library_ws(status=403)
        meta = {key: value for key, value in PAGE.items() if key not in ("text", "secret", "blocks")}
        listing = {"op": "list", "world": "game", "user": "a", "name": "Player",
                   "gm": False, "players": [], "docs": [meta], "truncated": False}
        self.assertTrue((await self.browser_reply({"op": "list"}, listing))["snapshots"])
        await self.browser_reply(READ, {"op": "read", "doc": PAGE})
        await self.library_ws(status=403)
        expires = await self.save()
        await self.gm.close()
        await self.closed(self.live)
        await self.publisher.close()
        await self.client.close()
        await self.start()
        await self.library(ONE, 503)
        await self.library_ws(status=400, sync=False)
        for invalid in (TWO, GM, member("a", ONE)["verifier"]):
            await self.library_ws(invalid, status=403)
        saved = await self.library_ws()
        await self.library_ws(status=409)
        await saved.send_json({"op": "list"})
        data = await saved.receive_json(timeout=2)
        self.assertTrue(data["offline"] and data["snapshots"])
        self.assertEqual(data["expires"], expires)
        self.assertEqual(data["docs"], [{**meta, "access": "observer", "links": []}])
        await saved.send_json(READ)
        doc = (await saved.receive_json(timeout=2))["doc"]
        self.assertEqual(doc["text"], PAGE["text"])
        self.assertEqual(doc["blocks"][0]["runs"], [{"text": "Clue", "bold": True}, {"text": "Map"}])
        for forbidden in (SAVE, {"op": "publish"}, {"op": "read", "uuid": "Item.key"},
                          {"op": "clear", "user": "b"}, {"op": "read", "uuid": "Scene.map"}):
            await saved.send_json(forbidden)
            self.assertEqual((await saved.receive_json(timeout=2))["code"], "denied")
        await saved.send_json({"op": "clear"})
        self.assertEqual(await saved.receive_json(timeout=2), {"op": "cleared"})
        await self.closed(saved)
        await self.library_ws(status=403)

    async def test_disabled_and_unnegotiated(self):
        await self.player(sync=False)
        await self.live.send_json(SAVE)
        self.assertEqual((await self.live.receive_json(timeout=2))["code"], "invalid")
        await self.live.close()
        await self.publisher.close()
        await self.gm.close()
        await self.client.close()
        await self.start(enabled=False)
        await self.player()
        await self.library_ws(status=403)
        await self.live.send_json(SAVE)
        self.assertEqual((await self.live.receive_json(timeout=2))["code"], "invalid")

    async def test_pending_invalidation_and_denial(self):
        await self.player()
        for invalid in ({**SAVE, "text": "fabricated"}, {**SAVE, "uuid": "Scene.wharf"},
                        {**SAVE, "uuid": "Compendium.world.pack.Item.key"}):
            await self.live.send_json(invalid)
            self.assertEqual((await self.live.receive_json(timeout=2))["code"], "invalid")
        await self.save()
        saved = await self.library_ws()
        result = await self.browser_reply(SAVE, {"op": "read", "doc": PAGE}, invalidate=True)
        self.assertEqual(result["code"], "denied")
        self.assertEqual((await self.live.receive_json(timeout=2))["op"], "invalidate")
        await self.closed(saved)
        await self.library_ws(status=403)
        await self.save()
        await self.browser_reply(READ, {"op": "error", "code": "denied"})
        await self.library_ws(status=403)

    async def test_delta_preserves_unrelated_copies_until_their_own_change(self):
        await self.player()
        await self.save()
        reader = await self.library_ws()
        for base, removed in [(1, "Item.key"), (2, PAGE["uuid"])]:
            await self.publisher.send_json({**self.envelope, "invalidate": True, "delta": True})
            self.assertEqual(await self.live.receive_json(timeout=2), {"op": "invalidate", "delta": True})
            await self.closed(reader)
            await self.library_ws(status=403)
            delta = {"op": "delta", "base": base, "seq": base + 1, "upsert": [], "remove": [removed]}
            self.assertEqual(await self.browser_reply({"op": "sync", "since": base}, delta), delta)
            if base == 1:
                reader = await self.library_ws()
                await reader.send_json(READ)
                self.assertEqual((await reader.receive_json(timeout=2))["doc"]["text"], "Clue")
        await self.library_ws(status=403)

    async def test_interrupt_during_delta_cannot_restore_access(self):
        await self.player()
        await self.save()
        await self.publisher.send_json({**self.envelope, "invalidate": True, "delta": True})
        self.assertTrue((await self.live.receive_json(timeout=2))["delta"])
        await self.live.close()
        await self.client.close()
        await self.start()
        await self.library_ws(status=403)

    async def test_clear_during_pending_save(self):
        await self.player()
        await self.save()
        saved = await self.library_ws()
        await self.live.send_json(SAVE)
        request = await self.publisher.receive_json(timeout=2)
        await saved.send_json({"op": "clear"})
        self.assertEqual(await saved.receive_json(timeout=2), {"op": "cleared"})
        await self.publisher.send_json({"library": 2, "session": request["session"], "last": True,
                                        "chunk": json.dumps({"op": "read", "doc": PAGE})})
        self.assertEqual((await self.live.receive_json(timeout=2))["code"], "denied")
        await self.library_ws(status=403)

    async def test_rotation(self):
        await self.player()
        await self.save()
        saved = await self.library_ws()
        await self.gm.send_json({"players": [member("a", THREE)]})
        await self.closed(saved)
        await self.library_ws(status=403)

    async def test_logout(self):
        await self.player()
        await self.save()
        saved = await self.library_ws()
        await self.gm.send_json({"players": []})
        await self.closed(saved)
        await self.library_ws(status=403)

    async def test_ambiguous_token_across_worlds(self):
        await self.player()
        await self.save()
        saved = await self.library_ws()
        other = await self.connect(await self.ticket("gm", "gm", SECOND_GM, world="table"))
        await other.receive_json(timeout=2)
        await other.send_json({"players": [member("b", ONE, world="table")]})
        await self.closed(saved)
        await self.library_ws(status=403)
        result = await self.browser_reply(SAVE, {"op": "read", "doc": PAGE})
        self.assertEqual(result["code"], "denied")

    async def test_gm_no_secret_or_controls_and_explicit_revoke(self):
        self.publisher = await self.roster()
        verifier = sha256(f"pwq-library-v2:game:gm:{THREE}".encode()).hexdigest()
        await self.publisher.send_json({"library": 2, "enable": verifier})
        self.live = await self.library_ws(THREE, offline=False)
        await self.save({**PAGE, "secret": "HiddenNote", "managed": True, "audience": ["PrivateRecipient"]})
        blob = self.path.read_bytes()
        for token in (THREE, GM, "HiddenNote", "PrivateRecipient", "Item.key", "example.org",
                      '"secret"', '"managed"', '"audience"'):
            self.assertNotIn(token.encode(), blob)
        saved = await self.library_ws(THREE)
        await saved.send_json({"op": "list"})
        data = await saved.receive_json(timeout=2)
        self.assertFalse(data["gm"] or data["players"])
        await saved.send_json(READ)
        doc = (await saved.receive_json(timeout=2))["doc"]
        self.assertFalse(doc["secret"] or doc["managed"] or doc["audience"])
        await self.publisher.send_json({"library": 2, "revoke": True})
        await self.closed(saved)
        await self.closed(self.live)
        await self.library_ws(THREE, status=403)

    async def test_earliest_expiry_closes_idle_reader(self):
        await self.client.close()
        self.ttl = 2
        await self.start()
        await self.player()
        await self.save()
        await self.closed(await self.library_ws())
        await self.library_ws(status=403)


if __name__ == "__main__":
    unittest.main()
