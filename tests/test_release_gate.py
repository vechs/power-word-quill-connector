"""Keep both publishers downstream of the same required test jobs."""
from pathlib import Path
import unittest

import yaml


def workflow(name):
    path = Path(__file__).resolve().parents[1] / ".github/workflows" / name
    # BaseLoader keeps the Actions key 'on' as a string.
    return yaml.load(path.read_text(), Loader=yaml.BaseLoader)


class ReleaseGate(unittest.TestCase):
    def test_required_suites(self):
        jobs = workflow("relay-image.yml")["jobs"]
        for name in ("source", "images"):
            job = jobs[name]
            self.assertNotIn("if", job)
            self.assertNotIn("write", job.get("permissions", {}).values())
            self.assertNotIn("continue-on-error", job)
            for step in job["steps"]:
                self.assertNotIn("continue-on-error", step)
        commands = {step.get("run") for step in jobs["source"]["steps"] if "if" not in step}
        self.assertIn("node --test tests/*.test.mjs", commands)
        self.assertIn("python3 relay/test_server.py", commands)
        self.assertIn("python3 tests/bench-relay.py", commands)
        self.assertIn("python3 -m unittest discover -s tests -p 'test_*.py'", commands)
        images = jobs["images"]
        self.assertEqual({(m["arch"], m["runner"]) for m in images["strategy"]["matrix"]["include"]},
                         {("amd64", "ubuntu-24.04"), ("arm64", "ubuntu-24.04-arm")})
        self.assertIn('sh tests/relay-image.sh "${{ matrix.arch }}"',
                      [step.get("run") for step in images["steps"] if "if" not in step])

    def test_relay_image_mounts_mechanics_fixtures_read_only(self):
        root = Path(__file__).resolve().parents[1]
        script = (root / "tests/relay-image.sh").read_text()
        for name in ("pf2e-mechanics", "pf2e-rule-profiles"):
            fixture = f"tests/{name}.json"
            self.assertTrue((root / fixture).is_file())
            self.assertIn(f"type=bind,src=$PWD/{fixture},dst=/{fixture},readonly", script)

    def test_no_independent_publication(self):
        entry = workflow("relay-image.yml")
        jobs = entry["jobs"]
        self.assertEqual(entry["permissions"], {"contents": "read"})
        self.assertEqual(set(jobs["publish"]["needs"]), {"source", "images"})
        self.assertEqual(jobs["release"]["needs"], "publish")
        self.assertEqual(jobs["release"]["uses"], "./.github/workflows/module-release.yml")
        self.assertEqual(set(workflow("module-release.yml")["on"]), {"workflow_call"})
        self.assertIn("github.event_name != 'pull_request'", jobs["publish"]["if"])
        self.assertEqual(jobs["release"]["if"], "github.event_name == 'push' && github.ref_type == 'tag'")
        for name in ("publish", "release"):
            # Actions applies success() by default unless a status function overrides it.
            self.assertNotRegex(jobs[name]["if"], r"(?i)\b(always|failure|cancelled)\s*\(")
            self.assertNotIn("continue-on-error", jobs[name])


if __name__ == "__main__":
    unittest.main()
