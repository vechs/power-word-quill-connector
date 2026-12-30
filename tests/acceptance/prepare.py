"""Stage two unpacked modules in a new disposable Foundry user data root."""
from pathlib import Path
import shutil
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))
from package import ROOT, SCRIPTS


def prepare():
    root = Path(tempfile.mkdtemp(prefix="pwq-v14-fixture-"))
    modules = root / "Data" / "modules"
    for name, source, scripts in (
        ("power-word-quill-connector", ROOT / "module", SCRIPTS),
        ("pwq-acceptance", HERE, ("fixture.mjs", "main.mjs")),
    ):
        target = modules / name
        target.mkdir(parents=True)
        for filename in ("module.json", *scripts):
            shutil.copyfile(source / filename, target / filename)
    return root


if __name__ == "__main__":
    print(prepare())
