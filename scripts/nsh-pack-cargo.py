#!/usr/bin/env python3
"""Cache only NSH's two local macOS packaging targets, including CLI-selected features."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


root = Path(__file__).resolve().parents[1] / "clients/nsh"
normal = root / "scripts/nsh-cargo"
args = sys.argv[1:]


def option(name):
    return args[args.index(name) + 1] if name in args else ""


def recipe(workspace):
    # TSX can change native feature selection. Compare the actual CLI invocation and
    # generated Rust sources before returning a previously built runner.
    files = [*workspace.glob("*.toml"), *workspace.glob("*/*.toml")]
    # The CLI writes *-app/main.rs after describe, once it has seen the TSX imports.
    # Check those files at the runner invocation, when they are actually inputs.
    for path in workspace.glob("*/*.rs"):
        if option("--profile") == "describe" and path.parent.name.endswith("-app"):
            continue
        files.append(path)
    files.extend(workspace.glob("app-crates/*/Cargo.toml"))
    files.append(workspace / "Cargo.lock")
    return {
        "args": args,
        "files": {
            str(p.relative_to(workspace)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(files)
        },
    }


def main():
    native = Path(os.environ["AREAL_NSH_PACK_NATIVE"])
    target = Path(os.environ["CARGO_TARGET_DIR"])
    package = option("-p")
    workspace = Path(option("--manifest-path")).resolve().parent
    if args[:1] != ["build"]:
        os.execv(normal, [str(normal), *args])
    if workspace not in [root / ".nsh" / name for name in ("rust", "rust-describe")] or not (
        re.fullmatch(r"nsh-app-[\w-]+-(describe|macos-app)", package)
        and option("--profile") in ("describe", "runner")
        and option("--target") in ("", "aarch64-apple-darwin", "x86_64-apple-darwin")
    ):
        sys.exit("unexpected NSH macOS packaging target")
    subpath = Path(option("--target")) / option("--profile") / package
    receipt = native / (package + ".json")
    if native.resolve() == target.resolve():
        sys.path.insert(0, str(root / "scripts"))
        from nsh_patch import retarget_generated

        retarget_generated(workspace, Path(os.environ["NSH_MACOS_SOURCE"]))
        try:
            if (native / subpath).is_file() and json.loads(receipt.read_text()) == recipe(
                workspace
            ):
                return
        except (FileNotFoundError, ValueError):
            pass
        (native / "changed").touch()
        sys.exit("NSH native recipe changed")
    subprocess.run([normal, *args], check=True)
    (native / subpath).parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(target / subpath, native / subpath)
    receipt.write_text(json.dumps(recipe(workspace)))


if __name__ == "__main__":
    main()
