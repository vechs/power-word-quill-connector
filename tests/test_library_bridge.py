"""Drive the real JS projection through a temporary TLS relay and desktop socket."""
import asyncio
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "relay"))
import test_server


class LibraryBridge(test_server.RelayFixture):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.gm, self.publisher, self.reader = await self.player_library()
        self.node = await asyncio.create_subprocess_exec(
            "node", str(ROOT / "tests/library-bridge.mjs"),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
        self.addAsyncCleanup(self.close_node)

    async def close_node(self):
        self.node.stdin.close()
        try:
            self.assertEqual(await asyncio.wait_for(self.node.wait(), 5), 0)
        finally:
            if self.node.returncode is None:
                self.node.kill()
                await self.node.wait()

    async def exchange(self, uuid=None, request=None):
        request = request or ({"op": "read", "uuid": uuid} if uuid else {"op": "list"})
        await self.reader.send_json(request)
        packet = await self.publisher.receive_json(timeout=5)
        self.assertEqual(packet["request"], request)
        self.assertEqual(packet.get("rich"), 1 if uuid else None)
        self.node.stdin.write(json.dumps(packet).encode() + b"\n")
        await self.node.stdin.drain()
        frames = 0
        while True:
            raw = await asyncio.wait_for(self.node.stdout.readline(), 5)
            self.assertTrue(raw)
            self.assertLess(len(raw), 65536)
            self.assertNotIn(b"PRIVATE", raw)
            frame = json.loads(raw)
            self.assertEqual(frame["session"], packet["session"])
            await self.publisher.send_str(raw.decode())
            frames += 1
            if frame["last"]:
                break
        result = await self.reader.receive_json(timeout=5)
        return result, frames

    async def test_negotiated_directory_and_pack(self):
        await self.reader.close()
        headers = {**test_server.bearer(test_server.ONE), "X-PWQ-Library": "sync1", "X-Call-Notes-Protocol": "2"}
        self.reader = await self.client.ws_connect("/v2/library", headers=headers)
        self.addAsyncCleanup(self.reader.close)
        await self.publisher.receive_json(timeout=5)  # old session detached
        listing, _ = await self.exchange()
        self.assertEqual(listing["packs"], [{"id": "world.guide", "name": "Guide", "kind": "item"}])
        delta, _ = await self.exchange(request={"op": "sync", "since": listing["seq"]})
        self.assertEqual(delta, {"op": "delta", "base": 1, "seq": 2, "remove": [], "upsert": []})
        pack = {"op": "pack", "pack": "world.guide"}
        first, _ = await self.exchange(request=pack)
        uuid = first["docs"][0]["uuid"]
        self.assertEqual(uuid, "Compendium.world.guide.Item.key")
        reused, _ = await self.exchange(request={**pack, "revision": first["revision"]})
        self.assertTrue(reused["unchanged"])
        self.assertEqual(reused["docs"], [])
        opened, _ = await self.exchange(uuid)
        self.assertIn("An engraved key.", opened["doc"]["text"])
        fresh, _ = await self.exchange(request={"op": "sync", "since": 10})
        self.assertEqual(fresh["op"], "list")

    async def test_rich_quest_item_and_revoked_access(self):
        listing, _ = await self.exchange()
        docs = {doc["uuid"]: doc for doc in listing["docs"]}
        self.assertFalse(any({"details", "blocks", "text"} & doc.keys() for doc in docs.values()))
        self.assertNotIn("Actor.sailor.Item.private", docs)
        quest_id = "JournalEntry.book.JournalEntryPage.page"
        quest, _ = await self.exchange(quest_id)
        page = quest["doc"]
        self.assertEqual(page["subtype"], "quest")
        self.assertEqual(page["revision"], docs[quest_id]["revision"])
        self.assertEqual(page["secret"], "")
        self.assertEqual(page["blocks"][2]["runs"][1]["uuid"], "Item.key")
        table = next(block for block in page["blocks"] if block["kind"] == "table")
        self.assertTrue(table["rows"][0][0]["header"])
        self.assertEqual(table["rows"][1][1]["runs"][0]["text"], "18:30")
        item, _ = await self.exchange("Item.key")
        self.assertEqual(item["doc"]["secret"], "")
        self.assertIn({"label": "Price", "value": "25 gp"}, item["doc"]["details"])
        self.assertIn("second bell", item["doc"]["text"])
        # The player lost identification between reads. A previous grant cannot
        # authorise another read or leave an actionable link in a related page.
        denied, _ = await self.exchange("Item.key")
        self.assertEqual(denied, {"op": "error", "code": "denied"})
        refreshed, _ = await self.exchange(quest_id)
        self.assertNotIn("Item.key", json.dumps(refreshed))
        self.assertNotIn("brass tide key", refreshed["doc"]["text"])

    async def test_multi_frame_native_text_round_trip(self):
        response, frames = await self.exchange("JournalEntry.book.JournalEntryPage.tide")
        self.assertGreater(frames, 1)
        self.assertEqual(response["doc"]["text"], "🌊潮" * 4500)
        self.assertEqual(response["doc"]["blocks"][0]["runs"][0]["text"], response["doc"]["text"])
        self.assertNotIn("subtype", response["doc"])


if __name__ == "__main__":
    unittest.main()
