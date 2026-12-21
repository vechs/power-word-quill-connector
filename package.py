"""Package only allowlisted sources. Never publish the relay directory."""
import argparse
import json
from pathlib import Path
import re
from urllib.parse import urlsplit
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parent
SCRIPTS = ("main.mjs", "events.mjs")
RELAY = ("README.md", "relay/config.example.yaml", "relay/requirements.txt",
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


def build(output, base=None):
    source = (ROOT / "module/module.json").read_bytes()
    metadata = json.loads(source)
    module_id = metadata["id"]
    version = metadata["version"]
    if module_id != "call-notes-connector" or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("Check module ID and release version.")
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
        metadata.update(manifest=f"{base}/module.json", download=f"{base}/{archive}")
        manifest = (json.dumps(metadata, indent=2) + "\n").encode()
        module_archive(release / archive, manifest)
        (release / "module.json").write_bytes(manifest)
        print(f"Serve {release} at {base}/")
        print(f"Foundry manifest URL: {metadata['manifest']}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--module-base-url", type=public_base, help="HTTPS directory for the public manifest and versioned ZIP")
    build(ROOT, parser.parse_args().module_base_url)
