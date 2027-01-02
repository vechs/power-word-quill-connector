"""Package only allowlisted sources. Never publish the relay directory."""
import argparse
import json
from pathlib import Path
import re
from urllib.parse import urlsplit
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parent
VERSION = re.compile(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}")
SCRIPTS = ("main.mjs", "events.mjs", "library.mjs", "packs.mjs", "catalogue.mjs", "catalogue-data.mjs", "wizard.mjs", "wizard-art.mjs", "wizard-items.mjs", "wizard-template.mjs", "wizard-native-items.mjs", "wizard-lookup.mjs", "wiki-syntax.mjs", "staging.mjs", "exports.mjs", "encounter.mjs")
RELAY = ("README.md", "SNAPSHOTS.md", "relay/config.example.yaml", "relay/requirements.txt",
         "relay/snapshots.py", "relay/compose.snapshots.yaml", "tests/test_snapshots.py",
         "tests/pf2e-mechanics.json", "tests/pf2e-rule-profiles.json",
         "relay/server.py", "relay/test_server.py", "relay/Containerfile", "relay/.dockerignore",
         "relay/compose.yaml", "tests/container.sh", "package.py", "module/module.json",
         *("module/" + name for name in SCRIPTS))


def public_base(value):
    base = value.rstrip("/")
    url = urlsplit(base)
    if (url.scheme != "https" or not url.hostname or url.username is not None or url.port == 0
            or any(c in value for c in "?#\\") or any(c.isspace() for c in value)
            or not re.fullmatch(r"(?:/[A-Za-z0-9._~-]+)*", url.path)
            or any(part in (".", "..") for part in url.path.split("/"))):
        raise ValueError("Use an HTTPS directory URL without credentials, query or fragment.")
    return base


def module_archive(path, manifest, prefix=""):
    with ZipFile(path, "w", ZIP_DEFLATED) as module:
        module.writestr(prefix + "module.json", manifest)
        for name in SCRIPTS:
            module.write(ROOT / "module" / name, prefix + name)


def build(output, base=None, *, github_tag=None):
    source = (ROOT / "module/module.json").read_bytes()
    metadata = json.loads(source)
    module_id = metadata["id"]
    if github_tag is not None:
        if base is not None:
            raise ValueError("Choose either GitHub Releases or a self-hosted directory.")
        # Only the URL installer is published. Keep the original tag spelling in its URL.
        metadata["version"] = github_tag.removeprefix("v")
        base = f"{metadata['url']}/releases/download/{github_tag}"
    version = metadata["version"]
    if module_id != "power-word-quill-connector" or not VERSION.fullmatch(version):
        raise ValueError("Check module ID and version X.Y.Z (optional v on GitHub tags).")
    module_archive(output / f"{module_id}.zip", source, module_id + "/")
    with ZipFile(output / "call-notes-relay.zip", "w", ZIP_DEFLATED) as relay:
        for name in RELAY:
            relay.write(ROOT / name, name)
    if base:
        # The URL installer expects module.json at the archive root. Embed
        # the same URLs in the installed copy for subsequent update checks.
        release = output / "module-release"
        release.mkdir(exist_ok=True)
        archive = f"{module_id}-{version}.zip"
        if github_tag is None:
            metadata["manifest"] = f"{base}/module.json"
        metadata["download"] = f"{base}/{archive}"
        manifest = (json.dumps(metadata, indent=2) + "\n").encode()
        module_archive(release / archive, manifest)
        (release / "module.json").write_bytes(manifest)
        if github_tag is None:
            print(f"Serve {release} at {base}/")
        print(f"Foundry manifest URL: {metadata['manifest']}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group()
    target.add_argument("--module-base-url", type=public_base, help="HTTPS directory for self-hosting the module")
    target.add_argument("--github-tag", help="Stamp GitHub Releases assets from an X.Y.Z or vX.Y.Z tag")
    args = parser.parse_args()
    build(ROOT, args.module_base_url, github_tag=args.github_tag)
