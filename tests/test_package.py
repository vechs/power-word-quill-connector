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
    def test_install(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            base = package.public_base("https://relay.example.org/connector/")
            package.build(root, base)
            public = root / "module-release"
            manifest = json.loads((public / "module.json").read_bytes())
            self.assertEqual(manifest["id"], "call-notes-connector")
            self.assertEqual(manifest["manifest"], base + "/module.json")
            archive = f"call-notes-connector-{manifest['version']}.zip"
            self.assertEqual(manifest["download"], base + "/" + archive)
            self.assertEqual({p.name for p in public.iterdir()}, {"module.json", archive})
            with ZipFile(public / archive) as release, ZipFile(root / "call-notes-connector.zip") as manual:
                self.assertEqual(set(release.namelist()), {"module.json", "events.mjs", "main.mjs"})
                self.assertEqual(json.loads(release.read("module.json")), manifest)
                self.assertEqual(set(manual.namelist()), {"call-notes-connector/" + name for name in release.namelist()})
                for name in manifest["esmodules"]:
                    self.assertEqual(release.read(name), manual.read("call-notes-connector/" + name))
            with ZipFile(root / "call-notes-relay.zip") as relay:
                self.assertFalse(any(Path(name).name in (".env", "config.yaml") for name in relay.namelist()))

    def test_invalid_origin(self):
        for address in ("http://host", "https://a:b@host/", "https://host/?key=secret",
                        "https://host/#path", "https://host/../private", "https://host/%2e%2e"):
            with self.assertRaises(ValueError):
                package.public_base(address)


if __name__ == "__main__":
    unittest.main()
