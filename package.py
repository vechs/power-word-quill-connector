"""Build standalone distribution archives without copying local configuration."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parent
with ZipFile(root / "call-notes-module.zip", "w", ZIP_DEFLATED) as module:
    for name in ("module.json", "main.mjs", "events.mjs"):
        module.write(root / "module" / name, "call-notes/" + name)
with ZipFile(root / "call-notes-relay.zip", "w", ZIP_DEFLATED) as relay:
    for name in ("README.md", "relay/config.example.yaml", "relay/requirements.txt",
                 "relay/server.py", "relay/test_server.py", "relay/Containerfile", "relay/.dockerignore",
                 "tests/container.sh"):
        relay.write(root / name, name)
