"""Synthetic protocol 2 extended reads. No Foundry installation needed."""
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import AsyncMock, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "relay"))
from server import Library, valid_response, valid_request


BASE = {"name": "Map", "parent": "", "managed": False, "access": "observer", "links": [],
        "audience": [], "text": "", "secret": "", "revision": "a" * 64}
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nRi0AAAAASUVORK5CYII="


def accepts(doc, gm=False, layout=True, snapshot=False):
    request = {"op": "read", "uuid": doc["uuid"], "layout": layout, "snapshot": snapshot}
    return valid_response({"op": "read", "doc": doc}, request, "world", "user", gm, True)


class TestDetails(unittest.IsolatedAsyncioTestCase):
    def test_browser_rich_text_keeps_only_current_authorised_links_and_inert_styles(self):
        bridge = Library("world", Mock(), "reader", False, "b" * 64)
        doc = dict(BASE, kind="journal", uuid="JournalEntry.log.JournalEntryPage.page", category="Places")
        request = {"op": "read", "uuid": doc["uuid"]}
        doc["blocks"] = [
            {"kind": "heading", "level": 2, "runs": [{"text": "Quay", "bold": True, "uuid": "Item.key"}]},
            {"kind": "table", "rows": [[{"runs": [
                {"text": "Web", "href": "https://example.org/"}, {"text": "Elsewhere", "uuid": "Actor.other"}
            ]}]]}]
        reply = {"op": "read", "doc": doc}
        self.assertFalse(valid_response(reply, request, "world", "reader", False))
        self.assertTrue(valid_response(reply, dict(request, directoryCursor=True), "world", "reader", False))
        bridge.listed = {doc["uuid"]: doc["revision"], "Item.key": "d" * 64}
        self.assertNotIn("blocks", bridge.browser_projection(reply)["doc"])
        bridge.directory = True
        projected = bridge.browser_projection(reply)["doc"]
        self.assertEqual(projected["blocks"][0], doc["blocks"][0])
        self.assertEqual(projected["blocks"][1]["rows"][0][0]["runs"], [{"text": "Web"}, {"text": "Elsewhere"}])
        self.assertEqual(projected["category"], "Places")
        self.assertNotIn("secret", projected)
        bridge.invalidated = True
        self.assertEqual(bridge.browser_projection(reply), {"op": "invalidate"})

    def test_cursor_must_be_negotiated_and_bound_to_a_live_directory(self):
        cursor = "b" * 64
        request = {"op": "pack", "pack": "atlas.books", "cursor": cursor}
        reply = {**request, "revision": "a" * 64, "docs": [], "truncated": True,
                 "unchanged": False, "next": "c" * 64}
        self.assertTrue(valid_request(request, sync=True, directory=True))
        self.assertFalse(valid_request(request, sync=True))
        for changes in (dict(op="read"), dict(cursor=True), dict(cursor=cursor + "0"), dict(revision="a" * 64)):
            self.assertFalse(valid_request(dict(request, **changes), sync=True, directory=True))

        def valid(data, **options):
            return valid_response(data, dict(request, **options), "world", "user", False, True)

        self.assertTrue(valid(reply, directoryCursor=True))
        self.assertFalse(valid(reply))
        self.assertFalse(valid(reply, directoryCursor=True, snapshot=True))
        for changes in (dict(next=None), dict(next=cursor), dict(cursor="d" * 64), dict(truncated=False)):
            self.assertFalse(valid(dict(reply, **changes), directoryCursor=True))

    def test_compendium_pages_are_live_negotiated_and_bound_to_the_request(self):
        request = {"op": "read", "uuid": "Compendium.atlas.books.JournalEntry.volume", "page": 2}
        self.assertTrue(valid_request(request, sync=True, book_pages=True))
        self.assertFalse(valid_request(request, sync=True))
        self.assertFalse(valid_request(request, book_pages=True))
        for bad in (0, -1, True, None, 1.5, "2", 10001):
            self.assertFalse(valid_request(dict(request, page=bad), sync=True, book_pages=True))
        for bad in ("JournalEntry.abc", "Compendium.atlas.gear.Item.key"):
            self.assertFalse(valid_request(dict(request, uuid=bad), sync=True, book_pages=True))

        request.update(layout=True, bookPages=True)
        base = dict(BASE, kind="journal", uuid=request["uuid"])
        second = dict(base, page=2, pageCount=3, pageName="Section two")

        def valid(doc, pending=request):
            return valid_response({"op": "read", "doc": doc}, pending, "world", "user", False, True)

        self.assertTrue(valid(second))
        self.assertFalse(valid(base))
        for changes in (dict(snapshot=True), dict(layout=False), dict(bookPages=False), dict(page=1)):
            self.assertFalse(valid(second, dict(request, **changes)))
        for changes in (dict(pageCount=1), dict(pageCount=10001), dict(pageName=""),
                        dict(page=False), dict(pageCount=3.0), dict(pages=[0, 1])):
            self.assertFalse(valid(dict(second, **changes)))
        del request["page"]
        self.assertTrue(valid(base))
        self.assertTrue(valid(dict(second, page=1)))
        self.assertFalse(valid(second))

    def test_journal_preview_is_only_for_negotiated_active_gm_world_reads(self):
        doc = dict(BASE, kind="journal", uuid="JournalEntry.log.JournalEntryPage.chart", map=PNG)
        request = {"op": "read", "uuid": doc["uuid"], "journalPreview": True, "layout": True}

        def valid(body, gm=True, **options):
            return valid_response({"op": "read", "doc": body}, dict(request, **options), "world", "gm", gm, True)

        self.assertTrue(valid(doc))
        self.assertFalse(valid(doc, gm=False))
        for changes in (dict(snapshot=True), dict(layout=False), dict(journalPreview=False)):
            self.assertFalse(valid(doc, **changes))
        for changes in (dict(map="https://example.org/"), dict(secret="private"),
                        dict(managed=True), dict(subtype="place")):
            self.assertFalse(valid(dict(doc, **changes)))

    def test_scene_image_is_bounded_live_and_gm_only(self):
        scene = dict(BASE, kind="scene", uuid="Scene.port", pins=[], map=PNG)
        self.assertTrue(accepts(scene, gm=True))
        self.assertFalse(accepts(scene))
        self.assertFalse(accepts(scene, gm=True, layout=False))
        self.assertFalse(accepts(scene, gm=True, snapshot=True))
        for bad in ("https://example.com", 17, None, "AAAA", "A" * 699056):
            self.assertFalse(accepts(dict(scene, map=bad), gm=True))

    def test_selected_level_must_match_a_live_gm_scene_request(self):
        request = {"op": "read", "uuid": "Scene.port", "level": "quay"}
        self.assertTrue(valid_request(request, levels=True))
        self.assertFalse(valid_request(request))
        self.assertFalse(valid_request(dict(request, level="unsafe.id"), levels=True))
        self.assertFalse(valid_request(dict(request, uuid="Actor.guide"), levels=True))
        options = [{"id": "quay", "name": "Quay"}, {"id": "attic", "name": "Attic"}]
        scene = dict(BASE, kind="scene", uuid=request["uuid"], pins=[], map=PNG, levels=options, level="quay")

        def accepts_level(doc, gm=True, **caps):
            pending = dict(request, **{"levels": True, "layout": True, **caps})
            return valid_response({"op": "read", "doc": doc}, pending, "world", "reader", gm)

        self.assertTrue(accepts_level(scene))
        self.assertFalse(accepts_level(scene, gm=False))
        self.assertFalse(accepts_level(scene, layout=False))
        self.assertFalse(accepts_level(scene, levels=False))
        self.assertFalse(accepts_level(scene, snapshot=True))
        self.assertFalse(accepts_level(dict(scene, level="attic")))
        self.assertFalse(accepts_level(dict(scene, level="missing")))
        for invalid in [options * 2, [], {}, None, options[1:], [dict(options[0], img="private")]]:
            self.assertFalse(accepts_level(dict(scene, levels=invalid)))

    async def test_player_reader_never_receives_gm_scene_bytes(self):
        # Even accidental GM-shaped responses from a browser registered
        # to a player must be stopped independently by the relay.
        bridge = Library("world", Mock(), "reader", False, "b" * 64)
        bridge.sync = True
        bridge.session = "desktop"
        bridge.reader = Mock(closed=False, send_json=AsyncMock())
        bridge.pending = {"op": "read", "uuid": "Scene.port", "layout": True}
        bridge.timer = Mock()
        scene = dict(BASE, kind="scene", uuid="Scene.port", pins=[], map=PNG, access="owner")
        response = {"op": "read", "doc": scene}
        with self.assertRaises(ValueError):
            await bridge.receive({"session": "desktop", "last": True, "chunk": json.dumps(response)})
        bridge.reader.send_json.assert_not_awaited()

    def test_actor_stats_are_live_only_and_require_ownership_or_gm(self):
        actor = dict(BASE, kind="actor", uuid="Actor.sailor", details=[{"label": "Level", "value": "3"}])
        self.assertFalse(accepts(actor))
        self.assertTrue(accepts(actor, gm=True))
        self.assertTrue(accepts(dict(actor, access="owner")))
        self.assertFalse(accepts(actor, gm=True, snapshot=True))
        self.assertFalse(accepts(actor, gm=True, layout=False))

    def test_page_targets_are_distinct_pack_headings(self):
        heading = {"kind": "heading", "level": 2, "runs": [{"text": "Harbour"}]}
        book = dict(BASE, kind="journal", uuid="Compendium.atlas.books.JournalEntry.log",
                    blocks=[heading, {"kind": "rule"}, heading], pages=[0, 2])
        self.assertTrue(accepts(book))
        self.assertFalse(accepts(book, snapshot=True))
        for malformed in ([0, 1], [2, 0], [0, 0], [0, False], [0, 3], [], {}):
            self.assertFalse(accepts(dict(book, pages=malformed)))

    async def test_malformed_pack_layout_is_discarded_and_next_entry_works(self):
        bridge = Library("world", Mock(), "reader", False, "b" * 64)
        bridge.sync = True
        bridge.session = "desktop"
        reader = bridge.reader = Mock()
        reader.closed = False
        reader.send_json = AsyncMock()
        for i in range(2):
            uuid = "Compendium.atlas.books.Item.entry" + str(i)
            bridge.pending = {"op": "read", "uuid": uuid}
            bridge.timer = Mock()
            doc = dict(BASE, uuid=uuid, kind="item")
            if i == 0:
                doc["blocks"] = [{"kind": "invalid"}]
            response = {"op": "read", "doc": doc}
            await bridge.receive({"session": "desktop", "last": True, "chunk": json.dumps(response)})
            expected = response if i else {"op": "error", "code": "unavailable"}
            self.assertEqual(reader.send_json.await_args.args[0], expected)
            self.assertIsNone(bridge.pending)
            self.assertIs(bridge.reader, reader)
