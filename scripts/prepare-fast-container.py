"""在 Linux 宿主构建并暂存快速容器验证所需的二进制与测试可执行文件。"""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

SCRIPT_ROOT = Path(__file__).resolve().parents[1]
ROOT = SCRIPT_ROOT
PREBUILT_TESTS_DIR_ENV = "AREAL_PREBUILT_CONTAINER_TESTS_DIR"

TEST_GROUP_METADATA = {
    "native-runtime": {
        "packages": ["areal-runtime-exec-native", "areal-runtime"],
        "features": ["areal-runtime/native-tests"],
        "args": [],
    },
    "provider-replay": {
        "packages": ["areal-engine"],
        "features": ["areal-engine/native-tests"],
        "args": [],
    },
    "side-workspace-read": {
        "packages": ["areal-app-server"],
        "features": [],
        "args": ["--ignored"],
    },
}

TEST_GROUPS = [
    (
        "native-runtime",
        [
            "cargo",
            "test",
            "--locked",
            "-p",
            "areal-runtime-exec-native",
            "-p",
            "areal-runtime",
            "--features",
            "areal-runtime/native-tests",
            "--no-run",
            "--message-format=json",
        ],
        [],
    ),
    (
        "provider-replay",
        [
            "cargo",
            "test",
            "--locked",
            "-p",
            "areal-engine",
            "--features",
            "native-tests",
            "--test",
            "provider_replay",
            "--no-run",
            "--message-format=json",
        ],
        [],
    ),
    (
        "side-workspace-read",
        [
            "cargo",
            "test",
            "--locked",
            "-p",
            "areal-app-server",
            "--test",
            "side_workspace_read",
            "--no-run",
            "--message-format=json",
        ],
        ["--ignored"],
    ),
]

RUNNER_SOURCE = """import json
from pathlib import Path
import subprocess
import sys

manifest = json.loads(Path("/src/target/debug/test-binaries.json").read_text())
exit_code = 0
for entry in manifest:
    cmd = [entry["binary"], *entry["args"]]
    print(f"==> running {entry['group']}: {' '.join(cmd)}", flush=True)
    completed = subprocess.run(cmd, cwd="/src")
    if completed.returncode != 0:
        exit_code = completed.returncode
raise SystemExit(exit_code)
"""


def extract_executables(output):
    executables = []
    seen = set()
    for line in output.splitlines():
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        if (
            message.get("reason") == "compiler-artifact"
            and message.get("profile", {}).get("test")
            and message.get("executable")
        ):
            path = Path(message["executable"])
            if path not in seen:
                seen.add(path)
                executables.append(path)
    return executables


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


def _normalize_group_features(group, features):
    normalized = []
    for feature in features:
        if group == "provider-replay" and feature == "native-tests":
            normalized.append("areal-engine/native-tests")
        else:
            normalized.append(feature)
    return normalized


def _parse_prebuilt_manifest(manifest_path, prebuilt_dir):
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"invalid prebuilt tests manifest {manifest_path}: {error}") from error

    raw_entries = []
    if isinstance(payload, list):
        raw_entries = payload
    elif isinstance(payload, dict) and isinstance(payload.get("entries"), list):
        raw_entries = payload["entries"]
    elif isinstance(payload, dict) and isinstance(payload.get("groups"), dict):
        for group, items in payload["groups"].items():
            if not isinstance(items, list):
                raise ValueError(f"manifest group {group!r} must be a list")
            for item in items:
                if isinstance(item, str):
                    raw_entries.append({"group": group, "binary": item})
                elif isinstance(item, dict):
                    entry = dict(item)
                    entry.setdefault("group", group)
                    raw_entries.append(entry)
                else:
                    raise ValueError(f"invalid manifest entry in group {group!r}")
    else:
        raise ValueError(
            f"prebuilt tests manifest {manifest_path} must be a list or contain 'entries'/'groups'"
        )

    ci_rust_tools = _load_ci_rust_tools()
    by_group = {group: [] for group, _, _ in TEST_GROUPS}
    seen_names = set()

    for entry in raw_entries:
        if not isinstance(entry, dict):
            raise ValueError("manifest entry must be an object")
        group = entry.get("group")
        if group not in TEST_GROUP_METADATA:
            raise ValueError(f"unknown prebuilt test group: {group!r}")
        expected = TEST_GROUP_METADATA[group]
        raw_binary = entry.get("binary")
        if not isinstance(raw_binary, str) or not raw_binary.strip():
            raise ValueError(f"missing binary path for group {group!r}")
        if Path(raw_binary).is_absolute():
            raise ValueError(
                f"prebuilt test binary path for {group!r} must be relative to {prebuilt_dir}: {raw_binary}"
            )
        candidate = ci_rust_tools.ensure_within_directory(prebuilt_dir, prebuilt_dir / raw_binary)
        binary_path = ci_rust_tools.require_executable(candidate, f"{group} test binary")
        if binary_path.name in seen_names:
            raise ValueError(f"duplicate prebuilt test binary name: {binary_path.name}")
        seen_names.add(binary_path.name)

        if "args" in entry:
            actual_args = entry["args"]
            if actual_args != expected["args"]:
                raise ValueError(
                    f"args mismatch for {group!r}: expected {expected['args']}, got {actual_args}"
                )
        if "features" in entry:
            actual_features = entry["features"]
            if not isinstance(actual_features, list):
                raise ValueError(f"features for {group!r} must be a list")
            if _normalize_group_features(group, actual_features) != expected["features"]:
                raise ValueError(
                    f"features mismatch for {group!r}: expected {expected['features']}, "
                    f"got {actual_features}"
                )

        by_group[group].append(binary_path)

    return _finalize_prebuilt_groups(by_group)


def _discover_prebuilt_directory(prebuilt_dir):
    ci_rust_tools = _load_ci_rust_tools()
    by_group = {group: [] for group, _, _ in TEST_GROUPS}
    seen_names = set()

    for group, _, _ in TEST_GROUPS:
        entry = prebuilt_dir / group
        if entry.is_dir():
            candidates = sorted(path for path in entry.iterdir() if not path.name.startswith("."))
            if not candidates:
                raise ValueError(f"empty prebuilt test directory for required group: {group}")
            for candidate in candidates:
                resolved = ci_rust_tools.ensure_within_directory(prebuilt_dir, candidate)
                binary_path = ci_rust_tools.require_executable(resolved, f"{group} test binary")
                if binary_path.name in seen_names:
                    raise ValueError(f"duplicate prebuilt test binary name: {binary_path.name}")
                seen_names.add(binary_path.name)
                by_group[group].append(binary_path)
        elif entry.exists() or entry.is_symlink():
            resolved = ci_rust_tools.ensure_within_directory(prebuilt_dir, entry)
            binary_path = ci_rust_tools.require_executable(resolved, f"{group} test binary")
            if binary_path.name in seen_names:
                raise ValueError(f"duplicate prebuilt test binary name: {binary_path.name}")
            seen_names.add(binary_path.name)
            by_group[group].append(binary_path)
        else:
            raise ValueError(f"missing prebuilt test executable(s) for required group: {group}")

    return _finalize_prebuilt_groups(by_group)


def _finalize_prebuilt_groups(by_group):
    ordered = []
    for group, _, extra_args in TEST_GROUPS:
        binaries = by_group.get(group, [])
        if not binaries:
            raise ValueError(f"missing prebuilt test executable(s) for required group: {group}")
        features = list(TEST_GROUP_METADATA[group]["features"])
        for binary_path in binaries:
            ordered.append((group, binary_path, list(extra_args), features))
    return ordered


def collect_prebuilt_test_entries(prebuilt_dir, manifest_path=None):
    """校验并收集全部必需的预编译容器测试可执行文件，跳过 cargo test --no-run。"""
    directory = Path(prebuilt_dir).resolve()
    if not directory.is_dir():
        raise ValueError(f"prebuilt tests directory does not exist: {directory}")
    if manifest_path is not None:
        resolved_manifest = Path(manifest_path).resolve()
        if not resolved_manifest.is_file():
            raise ValueError(f"prebuilt tests manifest does not exist: {resolved_manifest}")
        return _parse_prebuilt_manifest(resolved_manifest, directory)
    for default_name in ("manifest.json", "test-binaries.json"):
        candidate = directory / default_name
        if candidate.is_file():
            return _parse_prebuilt_manifest(candidate, directory)
    return _discover_prebuilt_directory(directory)


def stage_binary(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)
    destination.chmod(0o755)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--bin-dir",
        type=Path,
        default=ROOT / "target/debug",
        help="Directory containing freshly built areal, areal-runtime, areal-runtime-fs and areal-runtime-reaper",
    )
    parser.add_argument(
        "--prebuilt-tests-dir",
        type=Path,
        default=None,
        help=(
            "Directory containing prebuilt native-runtime, provider-replay, and "
            "side-workspace-read test executables "
            f"(also configurable via {PREBUILT_TESTS_DIR_ENV})."
        ),
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        default=None,
        help="Optional JSON manifest describing executables inside --prebuilt-tests-dir.",
    )
    args = parser.parse_args()
    env_prebuilt_tests = os.environ.get(PREBUILT_TESTS_DIR_ENV, "").strip()
    prebuilt_tests_dir = args.prebuilt_tests_dir or (
        Path(env_prebuilt_tests) if env_prebuilt_tests else None
    )
    if args.manifest is not None and prebuilt_tests_dir is None:
        parser.error("--manifest requires --prebuilt-tests-dir")

    # 预编译复用模式下先完成全部校验再清空输出目录，避免失败留下半成品上下文。
    prebuilt_entries = None
    if prebuilt_tests_dir is not None:
        try:
            prebuilt_entries = collect_prebuilt_test_entries(prebuilt_tests_dir, args.manifest)
        except ValueError as error:
            raise SystemExit(str(error)) from error

    bin_dir = args.bin_dir.resolve()
    runtime_out = ROOT / "target/ci-container-bin"
    tests_out = ROOT / "target/ci-container-tests"
    for directory in (runtime_out, tests_out):
        if directory.exists():
            shutil.rmtree(directory)
        directory.mkdir(parents=True)

    for name in ("areal", "areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"):
        source = bin_dir / name
        if not source.is_file():
            raise SystemExit(f"missing built binary: {source}")
        stage_binary(source, runtime_out / name)

    # 复用宿主已安装的锁定 Node 24.22.1，避免 Ubuntu 24.04 apt 旧版 Node 18 与重复下载。
    node_bin = shutil.which("node")
    if not node_bin:
        raise SystemExit("missing host node executable")
    stage_binary(Path(node_bin).resolve(), runtime_out / "node")

    for name in ("areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"):
        stage_binary(bin_dir / name, tests_out / name)
    stage_binary(bin_dir / "areal-runtime-reaper", tests_out / "deps/areal-runtime-reaper")

    manifest = []
    if prebuilt_entries is not None:
        for group, binary, extra_args, features in prebuilt_entries:
            target = tests_out / "deps" / binary.name
            stage_binary(binary, target)
            manifest.append(
                {
                    "group": group,
                    "binary": f"/src/target/debug/deps/{binary.name}",
                    "args": extra_args,
                    "features": features,
                }
            )
    else:
        for group, command, extra_args in TEST_GROUPS:
            completed = subprocess.run(command, cwd=ROOT, text=True, capture_output=True)
            if completed.returncode != 0:
                sys.stderr.write(completed.stderr)
                raise SystemExit(completed.returncode)
            binaries = extract_executables(completed.stdout)
            if not binaries:
                raise SystemExit(f"no test binaries built for {group}")
            features = list(TEST_GROUP_METADATA[group]["features"])
            for binary in binaries:
                target = tests_out / "deps" / binary.name
                stage_binary(binary, target)
                manifest.append(
                    {
                        "group": group,
                        "binary": f"/src/target/debug/deps/{binary.name}",
                        "args": extra_args,
                        "features": features,
                    }
                )

    (tests_out / "test-binaries.json").write_text(json.dumps(manifest, indent=2) + "\n")
    (tests_out / "run-container-tests.py").write_text(RUNNER_SOURCE)
    print(f"staged {len(manifest)} container test binaries in {tests_out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
