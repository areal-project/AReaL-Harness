"""只共享内容相同的 NSH 上游补丁和 CLI 生成的依赖清单。"""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


def cached_crate(cache, crate, inputs, prepare):
    digest = hashlib.sha256(Path(__file__).read_bytes())
    for name, data in sorted(inputs.items()):
        digest.update(f"{name}\0{len(data)}\0".encode())
        digest.update(data)
    dest = cache / f"{crate}-{digest.hexdigest()}"
    cache.mkdir(parents=True, exist_ok=True)
    # 同一键只允许一个写者。锁文件保留以免等待者锁住旧 inode，进程退出自动解锁。
    with (cache / f".{dest.name}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not dest.exists():
            with tempfile.TemporaryDirectory(dir=cache) as tmp:
                stage = Path(tmp) / crate
                prepare(stage)
                stage.rename(dest)
        if dest.is_symlink() or not (dest / "Cargo.toml").is_file():
            sys.exit(f"invalid NSH patch cache: {dest}")
    return dest


def platform_source(name, version, checksum, patch_file):
    crate = f"{name}-{version}"
    patch = Path(patch_file).read_bytes()
    mode = Path("ext/areal-nsh-native/mode-a")
    snapshot = {"Cargo.toml": (mode / "Cargo.toml").read_bytes()}
    for path in (mode / "src").rglob("*"):
        if path.is_file():
            snapshot[str(path.relative_to(mode))] = path.read_bytes()
    if "src/lib.rs" not in snapshot:
        sys.exit(f"missing source: {mode}/src/lib.rs")
    inputs = {**snapshot, crate: checksum.encode(), "patch": patch}
    xdg = Path(os.getenv("XDG_CACHE_HOME") or Path.home() / ".cache")
    cache = Path(os.getenv("AREAL_NSH_PATCH_CACHE_DIR") or xdg / "areal-nsh/patches").resolve()

    def prepare(stage):
        home = Path(os.getenv("CARGO_HOME") or Path.home() / ".cargo")
        archive = home / "registry/cache/index.crates.io-1949cf8c6b5b557f" / f"{crate}.crate"
        if not archive.is_file():
            archive = stage.parent / "archive"
            url = f"https://static.crates.io/crates/{name}/{crate}.crate"
            subprocess.run(["curl", "-fsSL", url, "-o", archive], check=True)
        data = archive.read_bytes()
        if hashlib.sha256(data).hexdigest() != checksum:
            sys.exit(f"checksum mismatch: {archive}")
        subprocess.run(["tar", "-xzf", "-", "-C", stage.parent], input=data, check=True)
        subprocess.run(
            ["patch", "-s", "-p1"], cwd=stage, input=patch, check=True, stdout=sys.stderr
        )
        # AppKit 和原生扩展必须引用同一份注册表，不能在共享目录里反向链接某个工作树。
        manifest = stage / "Cargo.toml"
        original = manifest.read_bytes()
        local = b'path = "../../ext/areal-nsh-native/mode-a"'
        if original.count(local) != 1:
            sys.exit("unexpected areal-mode-a dependency in patched platform")
        manifest.write_bytes(original.replace(local, b'path = "mode-a"'))
        for rel, content in snapshot.items():
            target = stage / "mode-a" / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)

    return cached_crate(cache, crate, inputs, prepare)


def retarget_generated(workspace, platform):
    app = workspace / "app-crates"
    paths = {"areal-mode-a": platform / "mode-a"}
    for name in ("nsh-icon", "nsh-icon-lucide", "nsh-longbridge"):
        manifest = app / name / "Cargo.toml"
        if not manifest.is_file():
            continue
        data = manifest.read_bytes()

        def prepare(stage):
            stage.mkdir()
            (stage / "Cargo.toml").write_bytes(data)

        paths[name] = cached_crate(platform.parent, name, {"Cargo.toml": data}, prepare)

    # CLI 同时生成 [patch] 和直接 path 依赖。只重定向生成清单中的这些行，
    # 让两种引用解析为同一包，保留各工作树的应用源码和原生扩展。
    dependency = re.compile(
        r'^((?:"?([\w-]+)"? = \{ |\w+ = \{ package = "([\w-]+)", )path = )".*" \}$', re.M
    )

    def replace(match):
        name = match[2] or match[3]
        if name not in paths:
            return match[0]
        path = json.dumps(str(paths[name]), ensure_ascii=False)
        return match[1] + path + " }"

    native = app / "areal-nsh-native/Cargo.toml"
    for manifest in (native, workspace / "Cargo.toml", *workspace.glob("*/Cargo.toml")):
        if not manifest.is_file():
            continue
        if manifest.resolve() != manifest:
            sys.exit(f"unexpected symlink in generated workspace: {manifest}")
        raw = manifest.read_text()
        updated = dependency.sub(replace, raw)
        if updated != raw:
            with tempfile.TemporaryDirectory(dir=manifest.parent) as tmp:
                staged = Path(tmp) / "Cargo.toml"
                staged.write_text(updated)
                staged.replace(manifest)


if __name__ == "__main__":
    print(platform_source(*sys.argv[1:]))
