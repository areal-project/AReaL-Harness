"""临时生成全部桌面 schema 后比较或原子替换，失败不截断已提交契约。"""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

SCRIPT_ROOT = Path(__file__).resolve().parents[1]
ROOT = SCRIPT_ROOT
PREBUILT_DIR_ENV = "AREAL_SCHEMA_BIN_DIR"
GENERATORS = [
    ("areal-engine", "desktop-schema", [], "areal-core-v1.json"),
    ("areal-engine", "desktop-schema", ["--native-host"], "native-host-v2.json"),
    ("areal-protocol", "service-schema", [], "local-service-v1.json"),
]


def _load_ci_rust_tools():
    module_name = "areal_ci_rust_tools"
    if module_name in sys.modules:
        return sys.modules[module_name]
    tool_path = SCRIPT_ROOT / "scripts/ci-rust-tools.py"
    spec = importlib.util.spec_from_file_location(module_name, tool_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"failed to load {tool_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


def resolve_prebuilt_executables(prebuilt_dir, generators=None):
    """在执行任何生成前一次性校验所有必需的预编译 schema 可执行文件。"""
    directory = Path(prebuilt_dir).resolve()
    if not directory.is_dir():
        raise ValueError(f"prebuilt schema directory does not exist: {directory}")
    ci_rust_tools = _load_ci_rust_tools()
    resolved = {}
    for _, example, _, _ in generators or GENERATORS:
        if example not in resolved:
            resolved[example] = ci_rust_tools.require_executable(
                directory / example, f"prebuilt schema binary {example}"
            )
    return resolved


def normalized(value):
    return json.dumps(json.loads(value), sort_keys=True, separators=(",", ":"))


def require_match(generated, committed, name):
    if normalized(generated) != normalized(committed):
        raise ValueError(f"schema differs: {name}; run make desktop-schemas")


def artifact_executable(output, example):
    paths = set()
    for line in output.splitlines():
        message = json.loads(line)
        if (
            message.get("reason") == "compiler-artifact"
            and message.get("target", {}).get("name") == example
            and "example" in message.get("target", {}).get("kind", [])
            and message.get("executable")
        ):
            paths.add(Path(message["executable"]))
    if len(paths) != 1:
        raise ValueError(f"expected one freshly built executable for {example}, got {paths}")
    return paths.pop()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--counterexample", action="store_true")
    parser.add_argument(
        "--prebuilt-dir",
        type=Path,
        default=None,
        help=(
            "Directory containing prebuilt desktop-schema and service-schema executables "
            f"(also configurable via {PREBUILT_DIR_ENV})."
        ),
    )
    args = parser.parse_args()
    if args.write and args.counterexample:
        parser.error("counterexample validation cannot write committed schemas")
    env_prebuilt = os.environ.get(PREBUILT_DIR_ENV, "").strip()
    prebuilt_dir = args.prebuilt_dir or (Path(env_prebuilt) if env_prebuilt else None)
    prebuilt_executables = None
    if prebuilt_dir is not None:
        try:
            prebuilt_executables = resolve_prebuilt_executables(prebuilt_dir, GENERATORS)
        except ValueError as error:
            raise SystemExit(str(error)) from error
    with tempfile.TemporaryDirectory(prefix="areal-schema-") as temporary:
        prepared = []
        for package, example, arguments, name in GENERATORS:
            if prebuilt_executables is not None:
                executable = prebuilt_executables[example]
            else:
                artifacts = subprocess.check_output(
                    [
                        "cargo",
                        "build",
                        "--locked",
                        "-q",
                        "--message-format=json",
                        "-p",
                        package,
                        "--example",
                        example,
                    ],
                    cwd=ROOT,
                    text=True,
                )
                executable = artifact_executable(artifacts, example)
            # 只执行本次构建或预检通过的路径，兼容 CARGO_TARGET_DIR 与配置 target-dir。
            value = subprocess.check_output([str(executable), *arguments], cwd=ROOT)
            normalized(value)
            generated = Path(temporary) / name
            generated.write_bytes(value)
            prepared.append((generated, ROOT / "schemas" / name))
        for generated, committed in prepared:
            if args.write:
                staged = committed.with_suffix(".json.tmp")
                staged.write_bytes(generated.read_bytes())
                staged.replace(committed)
            else:
                try:
                    require_match(generated.read_bytes(), committed.read_bytes(), committed.name)
                except ValueError as error:
                    raise SystemExit(str(error)) from error
            print(f"schema verified: {committed.name}")
        if args.counterexample:
            generated, committed = prepared[0]
            changed = json.loads(committed.read_bytes())
            changed["type"] = "null"
            try:
                require_match(generated.read_bytes(), json.dumps(changed), committed.name)
            except ValueError:
                print(json.dumps({"counterexample": "schema-contract-drift", "rejected": True}))
            else:
                raise SystemExit("schema checker accepted the injected contract drift")


if __name__ == "__main__":
    main()
