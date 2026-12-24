#!/usr/bin/env python3
"""独立构建入口的 Cargo 包装：按需探测跨 worktree sccache，失败时保持裸 rustc，绝不吞掉真实编译错误。"""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]


def _load_desktop_schemas():
    spec = importlib.util.spec_from_file_location(
        "areal_desktop_schemas", ROOT / "scripts/desktop-schemas.py"
    )
    if spec is None or spec.loader is None:
        raise RuntimeError("failed to load scripts/desktop-schemas.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    _load_desktop_schemas().configure_local_sccache(ROOT)
    cargo = shutil.which("cargo")
    if not cargo:
        print("local-cargo: cargo not found on PATH", file=sys.stderr)
        return 127
    os.execvp(cargo, [cargo, *args])


if __name__ == "__main__":
    raise SystemExit(main())
