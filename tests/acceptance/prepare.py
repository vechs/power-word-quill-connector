"""Stage two unpacked modules in a new disposable Foundry user data root."""
import argparse
from pathlib import Path
import shutil
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))
from package import ROOT, SCRIPTS


def prepare(strikes=None):
    if strikes not in (None, 0, 1, 10):
        raise ValueError("Unknown actor test")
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
    scenario = modules / "pwq-acceptance" / "scenario.mjs"
    scenario.write_text(f"export default {strikes if strikes is not None else 'null'};\n")
    return root


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--strikes", type=int, choices=(0, 1, 10),
                        help="Stage the synthetic NPC export instead of the journal")
    print(prepare(parser.parse_args().strikes))
