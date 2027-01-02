"""Verify manual and URL install layouts using a synthetic hosting origin."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import package


class Package(unittest.TestCase):
    def test_invalid_github_tag(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for invalid in ["", "v", "vv1.2.3", "1.2", "1.2.3.4", "v1.2.3-beta", "01.2.3", "../1.2.3"]:
                with self.subTest(tag=invalid), self.assertRaises(ValueError):
                    package.build(root, github_tag=invalid)
            with self.assertRaises(ValueError):
                package.build(root, "https://example.org", github_tag="1.2.3")
            self.assertEqual(list(root.iterdir()), [])

    def test_github_release(self):
        source = package.ROOT / "module/module.json"
        original = source.read_bytes()
        version = "12.34.56"
        for tag in (version, f"v{version}"):
            with self.subTest(tag=tag):
                self.check_github_release(version, tag)
                self.assertEqual(source.read_bytes(), original)

    def check_github_release(self, version, tag):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            package.build(root, github_tag=tag)
            release = root / "module-release"
            data = (release / "module.json").read_bytes()
            metadata = json.loads(data)
            repo = "https://github.com/vechs/power-word-quill-connector"
            archive = f"power-word-quill-connector-{version}.zip"
            self.assertEqual(metadata["title"], "PW: Quill (Connector)")
            self.assertEqual(metadata["id"], "power-word-quill-connector")
            self.assertEqual(metadata["url"], repo)
            self.assertEqual(metadata["version"], version)
            self.assertEqual(metadata["manifest"], f"{repo}/releases/latest/download/module.json")
            self.assertEqual(metadata["download"], f"{repo}/releases/download/{tag}/{archive}")
            self.assertEqual({item.name for item in release.iterdir()}, {"module.json", archive})
            with ZipFile(release / archive) as installer:
                self.assertEqual(set(installer.namelist()), {"module.json", "main.mjs", "events.mjs", "library.mjs", "packs.mjs", "catalogue.mjs", "catalogue-data.mjs", "wizard.mjs", "wizard-art.mjs", "wizard-items.mjs", "wizard-template.mjs", "wizard-native-items.mjs", "wizard-lookup.mjs", "wiki-syntax.mjs", "staging.mjs", "exports.mjs", "encounter.mjs"})
                self.assertEqual(installer.read("module.json"), data)
                for name in package.SCRIPTS:
                    self.assertEqual(installer.read(name), (package.ROOT / "module" / name).read_bytes())

    def test_install(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            base = package.public_base("https://relay.example.org/connector/")
            package.build(root, base)
            public = root / "module-release"
            manifest = json.loads((public / "module.json").read_bytes())
            self.assertEqual(manifest["id"], "power-word-quill-connector")
            self.assertEqual(manifest["manifest"], base + "/module.json")
            archive = f"power-word-quill-connector-{manifest['version']}.zip"
            self.assertEqual(manifest["download"], base + "/" + archive)
            self.assertEqual({p.name for p in public.iterdir()}, {"module.json", archive})
            with ZipFile(public / archive) as release, ZipFile(root / "power-word-quill-connector.zip") as manual:
                self.assertEqual(set(release.namelist()), {"module.json", "events.mjs", "main.mjs", "library.mjs", "packs.mjs", "catalogue.mjs", "catalogue-data.mjs", "wizard.mjs", "wizard-art.mjs", "wizard-items.mjs", "wizard-template.mjs", "wizard-native-items.mjs", "wizard-lookup.mjs", "wiki-syntax.mjs", "staging.mjs", "exports.mjs", "encounter.mjs"})
                self.assertEqual(json.loads(release.read("module.json")), manifest)
                self.assertEqual(set(manual.namelist()), {"power-word-quill-connector/" + name for name in release.namelist()})
                for name in package.SCRIPTS:
                    self.assertEqual(release.read(name), manual.read("power-word-quill-connector/" + name))
            with ZipFile(root / "call-notes-relay.zip") as relay:
                for entry in ("relay/snapshots.py", "relay/compose.snapshots.yaml", "SNAPSHOTS.md"):
                    self.assertIn(entry,relay.namelist())
                self.assertFalse(any(Path(name).name in (".env", "config.yaml") for name in relay.namelist()))

    def test_invalid_origin(self):
        for address in ("http://host", "https://a:b@host/", "https://host/?key=secret",
                        "https://host/#path", "https://host/../private", "https://host/%2e%2e"):
            with self.assertRaises(ValueError):
                package.public_base(address)


if __name__ == "__main__":
    unittest.main()
