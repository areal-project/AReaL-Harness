#!/usr/bin/env python3
"""Record matching test artifacts, deploy an idle fixed slot, and diagnose startup."""

import argparse
from contextlib import contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile
import tomllib

from package import UNKNOWN_NOGIT_HASH, source_input_hash, private_shell_info
from install import TARGETS, verify_bundle


ROOT = Path(__file__).resolve().parents[1]
RECEIPT = "verification-build.json"
LOCK = ".verification-lock"
COMPILE_ENV_KEYS = (
    "AREAL_DEFAULT_BOT_GATEWAY_URL AREAL_BROWSER_RUNTIME_PIN AREAL_BROWSER_RUNTIME_REVOKED "
    "AREAL_BROWSER_RUNTIME_MIRROR AREAL_BROWSER_RUNTIME_DESCRIPTOR_URL "
    "AREAL_BROWSER_RUNTIME_ARCHIVE_URL AREAL_HOST_RUNTIME_PUBLIC_KEY "
    "AREAL_BUILD_REVISION AREAL_BUILD_DIRTY AREAL_SOURCE_INPUT_HASH"
).split()
BUILD_FLAG_KEYS = frozenset(
    "RUSTFLAGS CARGO_BUILD_RUSTFLAGS CARGO_ENCODED_RUSTFLAGS CARGO_BUILD_TARGET "
    "RUSTC CARGO_INCREMENTAL MACOSX_DEPLOYMENT_TARGET".split()
)
PROFILES = frozenset(("debug", "release", "release-local"))


def build_recipe(root, profile, env=None):
    active = os.environ if env is None else env
    tc = root / "rust-toolchain.toml"
    ch = tomllib.loads(tc.read_text()).get("toolchain", {}).get("channel") if tc.is_file() else None
    try:
        cmd = [active.get("RUSTC") or "rustc", "-Vv"]
        rustc = subprocess.check_output(cmd, cwd=root, env=active, text=True, timeout=15).strip()
    except (OSError, subprocess.SubprocessError):
        rustc = None
    # 区分未设置与空串（option_env! 语义不同），值取摘要避免把配置 URL/密钥写入回执。
    pfxs = ("CARGO_PROFILE_", "CARGO_TARGET_")
    return {
        "profile": profile,
        "platform": f"{platform.system()}/{platform.machine()}",
        "toolchain": ch.strip() if isinstance(ch, str) and ch.strip() else None,
        "rustc": rustc,
        "compileEnv": {
            k: hashlib.sha256(active[k].encode()).hexdigest()
            for k in COMPILE_ENV_KEYS
            if k in active
        },
        "flags": {
            k: active[k]
            for k in sorted(active)
            if k != "CARGO_TARGET_DIR" and (k in BUILD_FLAG_KEYS or k.startswith(pfxs))
        },
    }


def _ci_canonical_flags(root):
    if os.environ.get("CI") != "true":
        return None
    flags = {"CARGO_INCREMENTAL": "0", "CARGO_PROFILE_DEV_DEBUG": "0"}
    pair = (platform.system(), platform.machine())
    if pair == ("Linux", "x86_64"):
        flags["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER"] = "clang"
        flags["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS"] = "-C link-arg=-fuse-ld=mold"
        return flags
    lock = root / "runtime/host-tools/bash.lock.json"
    if pair == ("Darwin", "arm64") and lock.is_file():
        min_os = str(json.loads(lock.read_text()).get("minimumMacOSVersion") or "").strip()
        return {**flags, "MACOSX_DEPLOYMENT_TARGET": min_os} if min_os else None
    return None


def verify_build_recipe(root, receipt, expected_profile, *, strict=True):
    recipe = receipt.get("buildRecipe")
    if not isinstance(recipe, dict) or not recipe.get("rustc"):
        raise ValueError("Core receipt missing verified build recipe provenance")
    exp = build_recipe(root, expected_profile)
    if strict or receipt.get("reusedFrom"):
        if exp["rustc"] and recipe == exp:
            return
    elif all(recipe.get(f) == exp[f] for f in ("profile", "platform", "toolchain", "compileEnv")):
        ok_rc = not exp["rustc"] or recipe["rustc"] == exp["rustc"]
        if recipe.get("flags") == exp["flags"] and ok_rc:
            return
        ci, tc = _ci_canonical_flags(root), exp["toolchain"]
        # CI 下游冒烟机不安装 Rust 工具链与链接器变量，仅放行 core-cache 规范配方产物。
        ok_tc = tc is None or str(recipe["rustc"]).startswith(f"rustc {tc} ")
        ok_sub = bool(ci) and all(ci.get(k) == v for k, v in exp["flags"].items())
        if ok_sub and recipe.get("flags") == ci and ok_tc:
            return
    raise ValueError("Core build recipe differs from checkout environment")


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


def components():
    return ["areal", "areal-runtime", "areal-runtime-fs"] + (
        ["areal-runtime-reaper"] if platform.system() == "Linux" else []
    )


def artifact_files():
    return components() + (
        [
            f"shells/{name}"
            for name in ["bash", "sh", "build.json", "COPYING", "corresponding-source.tar.gz"]
        ]
        if platform.system() == "Darwin"
        else []
    )


def gui_inputs(root):
    paths = (
        subprocess.check_output(
            [
                "git",
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
                "clients/gui",
                "schemas/provider-config",
            ],
            cwd=root,
        )
        .decode()
        .split("\0")
    )
    value = hashlib.sha256()
    for path in sorted(set(paths)):
        if not path or not (root / path).is_file():
            continue
        if path.endswith(".md") or any(
            part in {"dist", "node_modules", "test-results", ".vitest"} for part in Path(path).parts
        ):
            continue
        value.update(path.encode() + b"\0" + (root / path).read_bytes() + b"\0")
    return value.hexdigest()


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")


def renderer_receipt(root, directory):
    receipt = json.loads((directory / RECEIPT).read_text())
    if receipt["inputHash"] != gui_inputs(root):
        raise ValueError("Renderer build inputs differ from checkout; run make gui-build")
    if "index.html" not in receipt["files"]:
        raise ValueError("Renderer receipt must include index.html")
    for name, expected_hash in receipt["files"].items():
        if Path(name).is_absolute() or ".." in Path(name).parts:
            raise ValueError("invalid Renderer artifact path")
        if digest(directory / name) != expected_hash:
            raise ValueError(f"Renderer artifact changed: {name}")
    return receipt


def snapshot_renderer(args):
    source = args.source_dir.resolve()
    receipt = renderer_receipt(args.root, source)
    destination = args.output_dir.resolve()
    destination.mkdir(parents=True, exist_ok=False)
    for name in receipt["files"]:
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source / name, target)
    # 复制期间输入或产物变化不能被独立目录掩盖；成功回执最后发布。
    if renderer_receipt(args.root, source) != receipt:
        raise ValueError("Renderer build changed during snapshot")
    for name, expected_hash in receipt["files"].items():
        if digest(destination / name) != expected_hash:
            raise ValueError(f"Renderer snapshot changed during copy: {name}")
    result = {
        **receipt,
        "sourceRoot": str(args.root),
        "sourceRevision": subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=args.root, text=True
        ).strip(),
        "sourceDirectory": str(source),
        "snapshotDirectory": str(destination),
    }
    write_json(destination / RECEIPT, result)
    return result


@contextmanager
def slot_lock(directory):
    lock = directory / LOCK
    directory.mkdir(parents=True, exist_ok=True)
    try:
        lock.mkdir()
    except FileExistsError as error:
        raise ValueError(
            f"test slot is in use: {lock}; inspect its owner before cleanup"
        ) from error
    try:
        write_json(lock / "owner.json", {"pid": os.getpid()})
        yield
    finally:
        (lock / "owner.json").unlink(missing_ok=True)
        lock.rmdir()


def build_receipt(root, directory):
    if platform.system() == "Darwin":
        private_shell_info(root, directory)
    profile = directory.name if directory.name in PROFILES else None
    receipt = {
        "schemaVersion": 1,
        "sourceRoot": str(root),
        "sourceRevision": subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=root, text=True
        ).strip(),
        "inputHash": source_input_hash(root),
        "buildRecipe": build_recipe(root, profile),
        "files": {name: digest(path) for name, path in real_artifacts(directory)},
    }
    if profile is not None:
        receipt["profile"] = profile
    return receipt


def real_artifacts(directory):
    if platform.system() == "Darwin" and (directory / "shells").is_symlink():
        raise ValueError("Runtime shells must be a real bundle directory")
    for name in artifact_files():
        path = directory / name
        executable = name in components() or name in {"shells/bash", "shells/sh"}
        if path.is_symlink() or not path.is_file() or (executable and not os.access(path, os.X_OK)):
            raise ValueError(f"missing real artifact: {path}")
        yield name, path


def check_files(directory, receipt):
    for name, path in real_artifacts(directory):
        if digest(path) != receipt["files"].get(name):
            raise ValueError(f"artifact changed since build/deployment: {path}")


def _common_worktree_root(root):
    try:
        cmd = ["git", "--no-optional-locks", "rev-parse", "--git-common-dir"]
        raw = subprocess.check_output(cmd, cwd=root, text=True, stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.SubprocessError):
        return None
    common = (Path(raw) if Path(raw).is_absolute() else root / raw).resolve() if raw else None
    return (
        common.parent
        if common and common.name == ".git" and common.parent != root.resolve()
        else None
    )


def _stage_verified_core(source, destination, receipt, receipt_extra):
    # doctor 与 real_artifacts 拒绝软链；经临时目录原子复制为真实文件，校验后再落盘回执。
    if destination.is_symlink() or (
        platform.system() == "Darwin" and (destination / "shells").is_symlink()
    ):
        raise ValueError(f"destination must be a real directory: {destination}")
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".deploy-", dir=destination) as temporary:
        staging = Path(temporary)
        for name in artifact_files():
            if (destination / name).is_symlink():
                raise ValueError(f"destination must be a real file: {destination / name}")
            (staging / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source / name, staging / name)
        check_files(staging, receipt)
        check_files(source, receipt)
        for name in artifact_files():
            target = destination / name
            target.parent.mkdir(parents=True, exist_ok=True)
            if not target.exists() or digest(target) != receipt["files"][name]:
                os.replace(staging / name, target)
        write_json(staging / RECEIPT, {**receipt, **receipt_extra})
        os.replace(staging / RECEIPT, destination / RECEIPT)


def ensure_smoke_core(root):
    directory = root / "target/debug"
    expected = source_input_hash(root)

    def verify(candidate):
        if candidate.is_symlink() or candidate.parent.is_symlink():
            raise ValueError(f"Core artifact directory must not be a symlink: {candidate}")
        receipt = json.loads((candidate / RECEIPT).read_text())
        if (
            expected == UNKNOWN_NOGIT_HASH
            or not isinstance(receipt, dict)
            or receipt.get("inputHash") != expected
            or receipt.get("profile") != "debug"
            or not isinstance(receipt.get("files"), dict)
        ):
            raise ValueError("invalid or stale Core receipt")
        verify_build_recipe(root, receipt, "debug", strict=True)
        check_files(candidate, receipt)
        if platform.system() == "Darwin":
            private_shell_info(root, candidate)
        # 非 Rust 提交可以改变 HEAD。保留原构建身份，同时核对二进制内嵌的实际输入。
        info = json.loads(
            subprocess.check_output([str(candidate / "areal"), "build-info"], timeout=15)
        )
        if not isinstance(info, dict) or info.get("inputHash") != expected:
            raise ValueError("Core build-info differs from checkout inputs")
        return receipt

    try:
        verify(directory)
        return {"reused": True, "inputHash": expected}
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    if (common_root := _common_worktree_root(root)) is not None:
        raw = common_root / "target/debug"
        # 必须在 resolve 前拦截软链，避免把软链目标误判为真实目录。
        if not raw.is_symlink() and not raw.parent.is_symlink():
            common_dir = raw.resolve()
            if common_dir != directory.resolve():
                try:
                    receipt = verify(raw)
                    extra = {"reusedFrom": str(common_dir)}
                    _stage_verified_core(common_dir, directory, receipt, extra)
                    verify(directory)
                    return {"reused": True, **extra, "inputHash": expected}
                except (OSError, ValueError, subprocess.SubprocessError):
                    pass
    subprocess.check_call(["make", "build"], cwd=root)
    verify(directory)
    return {"reused": False, "inputHash": expected}


def deploy(args):
    source = args.source_dir.resolve()
    if (
        not args.bin_dir.is_absolute()
        or args.bin_dir.is_symlink()
        or source == args.bin_dir.resolve()
    ):
        raise ValueError("--bin-dir must be a different absolute real directory")
    destination = args.bin_dir.resolve()
    receipt = json.loads((source / RECEIPT).read_text())
    if receipt["inputHash"] != source_input_hash(args.root):
        raise ValueError("source changed since build; run make build/release first")
    check_files(source, receipt)
    with slot_lock(destination):
        # 复用已有进程与打开文件检查；无法读取占用情况时拒绝覆盖。
        spec = importlib.util.spec_from_file_location(
            "artifact_cleanup", ROOT / "scripts/artifact-cleanup.py"
        )
        cleanup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cleanup)
        observations, error = cleanup.activity([destination])
        if error:
            raise ValueError(error)
        occupied = cleanup.busy(destination, observations)
        if occupied:
            raise ValueError(f"test slot is in use by PIDs {sorted(occupied)}")
        _stage_verified_core(
            source, destination, receipt, {"deploymentDirectory": str(destination)}
        )
        write_json(
            args.evidence,
            {**receipt, "binaryDirectory": str(destination), "authorization": "unknown"},
        )
    return {"passed": True, "evidence": str(args.evidence)}


def probe(path, arguments):
    result = {"path": str(path), "arguments": arguments, "authorization": "unknown"}
    try:
        result["sha256"] = digest(path)
        child = subprocess.run([str(path), *arguments], capture_output=True, text=True, timeout=15)
        result.update(
            exitCode=child.returncode if child.returncode >= 0 else None,
            signal=-child.returncode if child.returncode < 0 else None,
            stdout=child.stdout[:4096],
            stderr=child.stderr[:4096],
            passed=child.returncode == 0,
        )
    except (OSError, subprocess.SubprocessError) as error:
        result.update(passed=False, error=str(error))
    if platform.system() == "Darwin" and path.is_file():
        try:
            signature = subprocess.run(
                ["/usr/bin/codesign", "--verify", "--strict", str(path)],
                capture_output=True,
                text=True,
                timeout=15,
            )
            result["signature"] = {
                "exitCode": signature.returncode,
                "stderr": signature.stderr[:2048],
            }
        except (OSError, subprocess.SubprocessError) as error:
            result["signature"] = {"error": str(error)}
    return result


def doctor(args):
    directory = args.core.resolve().parent
    report = {
        "schemaVersion": 1,
        "passed": False,
        "root": str(args.root),
        "components": {},
        "errors": [],
    }
    for item in args.authorization_observation:
        name, observation = item.split("=", 1)
        if name not in components() or observation not in {
            "unknown",
            "prompt-seen",
            "allowed",
            "denied",
        }:
            raise ValueError(
                "authorization observation must be COMPONENT=unknown|prompt-seen|allowed|denied"
            )
    observations = dict(item.split("=", 1) for item in args.authorization_observation)
    bundle = directory.parent if directory.name == "bin" else None
    bundled = bundle is not None and (bundle / "manifest.json").is_file()
    manifest = None
    bundle_error = None
    if bundled:
        try:
            target = TARGETS.get((platform.system(), platform.machine()))
            if target is None:
                raise ValueError("unsupported bundle platform")
            metadata = json.loads((bundle / "manifest.json").read_text())
            version = str(metadata["productVersion"]).removeprefix("areal ")
            manifest = verify_bundle(bundle, version, target[0])
            if manifest["coreBuild"]["inputHash"] != source_input_hash(args.root):
                raise ValueError("Core/Runtime build inputs differ from checkout")
        except (OSError, ValueError, KeyError) as error:
            bundle_error = str(error)
            report["errors"].append(bundle_error)
    # 无请求参数的文件助手只返回 InvalidArgument，不执行文件操作。
    for name, arguments in [
        ("areal", ["build-info"]),
        ("areal-runtime", ["--version"]),
        ("areal-runtime-fs", []),
    ]:
        path = (
            args.core
            if name == "areal"
            else (bundle / "libexec/areal" / name if bundled else directory / name)
        )
        record = (
            {
                "path": str(path),
                "arguments": arguments,
                "passed": False,
                "error": f"bundle validation failed; program not executed: {bundle_error}",
            }
            if bundle_error
            else probe(path, arguments)
        )
        record["authorization"] = observations.get(name, "unknown")
        report["components"][name] = record
        if not record["passed"]:
            report["errors"].append(
                f"startup probe failed: {path}; inspect signal/exitCode and any security prompt"
            )
    try:
        expected = source_input_hash(args.root)
        if bundled:
            receipt = {"layout": "installedBundle", "bundle": str(bundle), "manifest": manifest}
            if not bundle_error:
                version = probe(args.core, ["--version"])
                report["bundleVersion"] = version
                if not version["passed"] or version["stdout"].strip() != manifest["productVersion"]:
                    raise ValueError("Core version differs from bundle manifest")
        else:
            receipt = json.loads((directory / RECEIPT).read_text())
            check_files(directory, receipt)
            if receipt["inputHash"] != expected:
                raise ValueError(
                    "Core/Runtime build inputs differ from checkout; rebuild and deploy"
                )
            expected_profile = (
                directory.name if directory.name in PROFILES else receipt.get("profile")
            )
            verify_build_recipe(args.root, receipt, expected_profile, strict=False)
        core = report["components"]["areal"]
        if core["passed"] and json.loads(core["stdout"]).get("inputHash") != expected:
            raise ValueError("Core build-info differs from checkout inputs")
        gui = args.root / "clients/gui/renderer/dist"
        renderer = renderer_receipt(args.root, gui)
        report["build"] = {"core": receipt, "renderer": renderer}
    except (OSError, ValueError, KeyError) as error:
        report["errors"].append(str(error))
    report["passed"] = not report["errors"]
    write_json(args.report, report)
    return {"passed": report["passed"], "report": str(args.report), "errors": report["errors"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("gui-inputs")
    commands.add_parser("ensure-smoke-core")
    snapshot = commands.add_parser("snapshot-renderer")
    snapshot.add_argument("--source-dir", type=Path, required=True)
    snapshot.add_argument("--output-dir", type=Path, required=True)
    record = commands.add_parser("record-core")
    record.add_argument("--profile", choices=("debug", "release", "release-local"), default="debug")
    copy = commands.add_parser("deploy")
    copy.add_argument("--source-dir", type=Path, required=True)
    copy.add_argument("--bin-dir", type=Path, required=True)
    copy.add_argument("--evidence", type=Path, required=True)
    inspect = commands.add_parser("doctor")
    inspect.add_argument("--core", type=Path, required=True)
    inspect.add_argument("--report", type=Path, required=True)
    inspect.add_argument("--authorization-observation", action="append", default=[])
    args = parser.parse_args()
    args.root = args.root.resolve()
    try:
        if args.command == "gui-inputs":
            result = {"inputHash": gui_inputs(args.root)}
        elif args.command == "ensure-smoke-core":
            result = ensure_smoke_core(args.root)
        elif args.command == "snapshot-renderer":
            result = snapshot_renderer(args)
        elif args.command == "record-core":
            directory = args.root / "target" / args.profile
            result = build_receipt(args.root, directory)
            write_json(directory / RECEIPT, result)
        elif args.command == "deploy":
            result = deploy(args)
        else:
            if not args.core.is_absolute():
                raise ValueError("--core must be an absolute path")
            if args.report.exists():
                raise ValueError("report already exists; preserve each diagnosis in a new file")
            result = doctor(args)
        print(json.dumps(result, ensure_ascii=False))
        return 0 if result.get("passed", True) else 1
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(json.dumps({"passed": False, "error": str(error)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
