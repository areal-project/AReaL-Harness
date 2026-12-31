#!/usr/bin/env python3
"""构建 macOS 私有 Bash；不修改系统 shell，也不扩大任务临时目录权限。"""

import argparse
import concurrent.futures
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile


HOST_CC = """import pathlib,subprocess,sys
args=sys.argv[1:]
result=subprocess.run(["/usr/bin/clang",*args])
if result.returncode == 0 and not any(a in args for a in ["-c","-E","-S"]):
    output=args[args.index("-o")+1] if "-o" in args else "a.out"
    path=pathlib.Path(output)
    if path.is_file() and path.read_bytes()[:4] in [b"\\xcf\\xfa\\xed\\xfe",b"\\xce\\xfa\\xed\\xfe",b"\\xca\\xfe\\xba\\xbe"]:
        subprocess.run(["/usr/bin/codesign","--force","--sign","-",str(path)],check=True)
        if path.name in ["mkbuiltins","mksyntax","mkversion","gen-helpfiles","psize"]:
            native=path.with_name(path.name+".native")
            path.replace(native)
            path.write_text("#!/usr/bin/python3\\nimport subprocess,sys\\nr=subprocess.run([__file__+'.native',*sys.argv[1:]])\\nsys.exit(r.returncode if r.returncode>=0 else 128-r.returncode)\\n")
            path.chmod(0o755)
sys.exit(result.returncode)
"""


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fetch(asset, cache):
    destination = cache / asset["name"]
    if destination.exists():
        if digest(destination) != asset["sha256"]:
            raise ValueError(f"cached source checksum mismatch: {destination}")
        return destination
    for url in asset["urls"]:
        temporary = destination.with_suffix(destination.suffix + ".download")
        result = subprocess.run(
            [
                "/usr/bin/curl",
                "--fail",
                "--location",
                "--silent",
                "--show-error",
                "--max-time",
                "30",
                url,
                "-o",
                str(temporary),
            ],
            check=False,
        )
        if result.returncode == 0:
            if digest(temporary) != asset["sha256"]:
                raise ValueError(f"downloaded source checksum mismatch: {url}")
            temporary.replace(destination)
            return destination
        temporary.unlink(missing_ok=True)
    raise RuntimeError(f"cannot fetch pinned source: {asset['name']}")


def build_identity(root):
    lock_path = root / "runtime/host-tools/bash.lock.json"
    lock = json.loads(lock_path.read_text())
    return {
        "lockSha256": digest(lock_path),
        "builderSha256": digest(Path(__file__)),
        "machine": platform.machine(),
        "version": lock["version"],
        "minimumMacOSVersion": lock["minimumMacOSVersion"],
        # 编译器、SDK 或 runner 镜像变化时，不能复用旧的原生程序。
        "compiler": subprocess.check_output(["/usr/bin/clang", "--version"], text=True).strip(),
        "sdk": subprocess.check_output(["/usr/bin/xcrun", "--show-sdk-version"], text=True).strip(),
        "macOS": platform.mac_ver()[0],
        "runnerImage": [os.environ.get("ImageOS", ""), os.environ.get("ImageVersion", "")],
    }


def cache_key(identity):
    return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()[:20]


def cache_directory():
    return Path(os.environ.get("AREAL_SHELLS_CACHE_DIR") or (Path.home() / ".cache/areal-shells"))


def valid_cached_build(build, identity):
    try:
        if build.is_symlink() or not build.is_dir():
            return False
        metadata = json.loads((build / "build.json").read_text())
        required = ["bash", "sh", "build.json", "COPYING", "corresponding-source.tar.gz"]
        if any(not (build / name).is_file() or (build / name).is_symlink() for name in required):
            return False
        if not os.access(build / "bash", os.X_OK) or not os.access(build / "sh", os.X_OK):
            return False
        if any(metadata.get(k) != v for k, v in identity.items()):
            return False
        return (
            digest(build / "bash") == metadata["binarySha256"]
            and digest(build / "corresponding-source.tar.gz") == metadata["sourceSha256"]
            and digest(build / "COPYING") == metadata["licenseSha256"]
            and digest(build / "sh") == metadata["binarySha256"]
        )
    except (OSError, KeyError, TypeError, ValueError):
        return False


ROOT = Path(__file__).resolve().parents[1]
OUTPUT_FILES = ("bash", "sh", "COPYING", "corresponding-source.tar.gz", "build.json")


def _assert_no_symlink_ancestors(path, stop_at=None):
    # 逐级检查目标目录分量，禁止经由软链把构建产物写入外部目录树。
    raw = Path(path)
    if stop_at is not None:
        stop = Path(stop_at)
        base = stop.resolve()
        rel = (
            raw.relative_to(stop)
            if raw.is_relative_to(stop)
            else (raw.relative_to(base) if raw.is_relative_to(base) else None)
        )
        if rel is not None:
            cur = base
            for part in rel.parts:
                if (cur := cur / part).is_symlink():
                    raise ValueError(
                        f"Runtime shell output path must not traverse a symlink: {cur}"
                    )
            return
    skip = {Path("/var"), Path("/tmp"), Path("/etc")} if platform.system() == "Darwin" else set()
    for p in (raw, *raw.parents):
        if p not in skip and p.is_symlink():
            raise ValueError(f"Runtime shell output path must not traverse a symlink: {p}")


def _assert_no_symlink_output(output, root):
    _assert_no_symlink_ancestors(output, root)
    for name in OUTPUT_FILES:
        if (output / name).is_symlink():
            raise ValueError(
                f"Runtime shell output path must not traverse a symlink: {output / name}"
            )


def prepare(root, output):
    _assert_no_symlink_output(output, root)
    lock_path = root / "runtime/host-tools/bash.lock.json"
    lock = json.loads(lock_path.read_text())
    identity = build_identity(root)
    key = cache_key(identity)
    cache = cache_directory()
    cache.mkdir(parents=True, exist_ok=True)
    # debug/release 与多个验收入口共享构建缓存，禁止同时覆盖同一组制品。
    with (cache / "build.lock").open("w") as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)
        build = cache / key
        binary, sources = build / "bash", build / "corresponding-source.tar.gz"
        metadata = build / "build.json"
        if not valid_cached_build(build, identity):
            if build.is_symlink() or build.is_file():
                build.unlink()
            elif build.is_dir():
                shutil.rmtree(build)
            staging = Path(tempfile.mkdtemp(prefix=f".{key}.", dir=cache))
            try:
                build = staging
                binary, sources = build / "bash", build / "corresponding-source.tar.gz"
                metadata = build / "build.json"
                downloads = cache / "downloads"
                downloads.mkdir(exist_ok=True)
                assets = [lock["archive"], *lock["patches"]]
                # 对应源码包可离线重建；其中已经包含全部锁定归档和补丁。
                for asset in assets:
                    local = root / asset["name"]
                    if local.is_file() and digest(local) == asset["sha256"]:
                        shutil.copy2(local, downloads / asset["name"])
                print(f"Preparing pinned Bash {lock['version']}", flush=True)
                with concurrent.futures.ThreadPoolExecutor(max_workers=4) as workers:
                    inputs = list(workers.map(lambda asset: fetch(asset, downloads), assets))
                build.mkdir(exist_ok=True)
                # 中间文件只存在于独立构建目录；不污染源码树或用户的系统 shell。
                with tempfile.TemporaryDirectory(prefix="areal-bash-build-") as temporary:
                    work = Path(temporary)
                    with tarfile.open(inputs[0]) as archive:
                        # 只接受数据文件及归档内安全链接；源归档不得写出构建目录。
                        archive.extractall(work, filter="data")
                    source = work / lock["sourceDirectory"]
                    for patch in inputs[1:]:
                        subprocess.run(
                            ["/usr/bin/patch", "--batch", "--forward", "-p0", "-i", str(patch)],
                            cwd=source,
                            check=True,
                        )
                    flags = [
                        "--prefix=/areal-runtime-shell",
                        "--disable-nls",
                        "--disable-readline",
                        "--without-bash-malloc",
                    ]
                    environment = os.environ.copy()
                    compiler = work / "host-cc.py"
                    compiler.write_text(HOST_CC)
                    # configure 按词展开 CC，需经 PATH 查找 launcher 后再解释路径引号。
                    launcher = work / "areal-host-cc"
                    launcher.write_text(
                        "#!/bin/sh\nexec "
                        + shlex.quote(sys.executable)
                        + " "
                        + shlex.quote(str(compiler))
                        + ' "$@"\n'
                    )
                    launcher.chmod(0o755)
                    environment.update(
                        CC=launcher.name,
                        PATH=str(work) + os.pathsep + environment.get("PATH", ""),
                        CFLAGS="-O2",
                        LDFLAGS="",
                        # 与发行包支持的最低系统一致，不能隐式要求构建机器的较新 macOS。
                        MACOSX_DEPLOYMENT_TARGET=lock["minimumMacOSVersion"],
                    )
                    try:
                        subprocess.run(
                            ["./configure", *flags], cwd=source, env=environment, check=True
                        )
                    finally:
                        if (source / "config.log").exists():
                            shutil.copy2(source / "config.log", build / "configure.log")
                    subprocess.run(
                        ["/usr/bin/make", "-j2", "bash"], cwd=source, env=environment, check=True
                    )
                    shutil.copy2(source / "bash", binary)
                    subprocess.run(
                        ["/usr/bin/codesign", "--force", "--sign", "-", str(binary)], check=True
                    )
                    # 与原生 smoke 保持相同父进程边界，避免构建用 Python 触发 macOS 的执行拒绝。
                    version = subprocess.check_output(
                        [
                            "/usr/bin/python3",
                            "-I",
                            "-S",
                            "-c",
                            "import subprocess,sys; sys.stdout.buffer.write(subprocess.check_output(sys.argv[1:]))",
                            str(binary),
                            "--version",
                        ],
                        text=True,
                    ).splitlines()[0]
                    if f"version {lock['version']}" not in version:
                        raise ValueError(f"unexpected built Bash version: {version}")
                    # 独立 GPL 程序随包附带完整对应源码、补丁和构建方法，不静态链接进 Rust。
                    with tarfile.open(sources, "w:gz") as archive:
                        for path in inputs:
                            archive.add(path, arcname=path.name)
                        archive.add(lock_path, arcname="runtime/host-tools/bash.lock.json")
                        archive.add(Path(__file__), arcname="scripts/prepare-runtime-shell.py")
                    shutil.copy2(source / "COPYING", build / "COPYING")
                    shutil.copy2(binary, build / "sh")
                    identity.update(
                        configure=flags,
                        binarySha256=digest(binary),
                        sourceSha256=digest(sources),
                        licenseSha256=digest(build / "COPYING"),
                        license="GPL-3.0-or-later",
                    )
                    metadata.write_text(json.dumps(identity, indent=2) + "\n")
                    staging.replace(cache / key)
            except BaseException:
                shutil.rmtree(staging, ignore_errors=True)
                raise
            build = cache / key
            binary, sources = build / "bash", build / "corresponding-source.tar.gz"
        output.mkdir(parents=True, exist_ok=True)
        for name in ["bash", "sh"]:
            target = output / name
            if not target.exists() or digest(target) != digest(binary):
                with tempfile.TemporaryDirectory(dir=output) as directory:
                    staged = Path(directory) / name
                    shutil.copy2(binary, staged)
                    os.replace(staged, target)
        for name in ["COPYING", "corresponding-source.tar.gz", "build.json"]:
            shutil.copy2(build / name, output / name)
    print(f"Private Runtime shell: {output}", flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--profile", choices=["debug", "release", "release-local"], default="debug")
    parser.add_argument(
        "--target-dir",
        type=Path,
        help="Cargo target directory containing <profile>/shells (defaults to <root>/target)",
    )
    parser.add_argument("--cache-key", action="store_true", help="输出当前原生工具链的精确缓存键")
    arguments = parser.parse_args(argv)
    root = arguments.root.resolve()
    if arguments.cache_key:
        if platform.system() != "Darwin":
            return
        print(cache_key(build_identity(root)))
        return
    # 强制构建路径（make build/release）首行即校验输出目标，避免在写入 shells 或启动 Cargo 后才发现软链。
    if arguments.target_dir is not None:
        raw_target = arguments.target_dir
        target_base = raw_target if raw_target.is_absolute() else (root / raw_target)
        target_dir = target_base / arguments.profile
        _assert_no_symlink_ancestors(target_dir)
    else:
        target_dir = root / "target" / arguments.profile
        _assert_no_symlink_ancestors(target_dir, root)
    if platform.system() != "Darwin":
        return
    prepare(root, target_dir / "shells")


if __name__ == "__main__":
    main()
