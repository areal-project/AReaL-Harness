#!/usr/bin/env python3
"""Record matching test artifacts, deploy an idle fixed slot, and diagnose startup."""

import argparse
import ast
from contextlib import contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tempfile

try:
    import tomllib
except ModuleNotFoundError:
    tomllib = None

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
    "RUSTC CARGO_BUILD_RUSTC CARGO_BUILD_RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER "
    "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER CARGO_INCREMENTAL MACOSX_DEPLOYMENT_TARGET".split()
)
PROFILES = frozenset(("debug", "release", "release-local"))


# Ubuntu 22.04 的 Python 3.10 没有 tomllib。只接受构建配置常用的 TOML 子集，
# 未识别的语法一律报错，避免漏算 include 或忽略 build 输出目录。
_TOML_TOKEN = re.compile(
    r"""[ \t]+|#[^\n]*|\n|[\[\]{},=.]|[A-Za-z0-9_-]+|"""
    r''''[^'\n]*'|"(?:[^"\\\n]|\\(?:[btnfr"\\]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}))*"'''
)


def _load_toml(source):
    if tomllib is not None:
        return tomllib.loads(source)
    source = source.replace("\r\n", "\n")
    if re.search(r"[\x00-\x08\x0b-\x1f\x7f]", source):
        raise ValueError("invalid TOML control character")
    pos = 0
    tokens = []
    while pos < len(source):
        match = _TOML_TOKEN.match(source, pos)
        if not match:
            raise ValueError(f"unsupported TOML at offset {pos}")
        pos = match.end()
        if match[0][0] not in " \t#":
            tokens.append(match[0])
    tokens.reverse()

    def accept(token):
        if tokens and tokens[-1] == token:
            tokens.pop()
            return True
        return False

    def require(token):
        if not accept(token):
            raise ValueError(f"expected TOML {token!r}")

    def lines():
        while accept("\n"):
            pass

    def atom(key=False):
        if not tokens:
            raise ValueError("incomplete TOML")
        token = tokens.pop()
        if token.startswith("'"):
            return token[1:-1]
        if token.startswith('"'):
            try:
                value = ast.literal_eval(token)
                value.encode("utf-8")
                return value
            except (SyntaxError, UnicodeError) as error:
                raise ValueError("invalid TOML string") from error
        if key and re.fullmatch(r"[A-Za-z0-9_-]+", token):
            return token
        if not key:
            if token in ("true", "false"):
                return token == "true"
            if re.fullmatch(r"[+-]?(0|[1-9][0-9]*)", token):
                return int(token)
        raise ValueError("unsupported TOML atom")

    def assign(table):
        key = atom(key=True)
        require("=")
        if key in table:
            raise ValueError("duplicate TOML key")
        table[key] = value()

    def value():
        if accept("["):
            items = []
            lines()
            while not accept("]"):
                items.append(value())
                lines()
                if accept("]"):
                    break
                require(",")
                lines()
            return items
        if accept("{"):
            table = {}
            if not accept("}"):
                assign(table)
                while accept(","):
                    assign(table)
                require("}")
            return table
        return atom()

    root = current = {}
    tables, declared = set(), set()
    lines()
    while tokens:
        if accept("["):
            current = root
            path = ()
            while True:
                key = atom(key=True)
                path += (key,)
                if key in current and path not in tables:
                    raise ValueError("TOML table conflicts with existing value")
                tables.add(path)
                current = current.setdefault(key, {})
                if not accept("."):
                    break
            require("]")
            if path in declared:
                raise ValueError("duplicate TOML table")
            declared.add(path)
        else:
            assign(current)
        if tokens:
            require("\n")
            lines()
    return root


def _expand_cargo_config(path, anchor, seen):
    # 按 Cargo include 语义递归展开配置（先低优先级的被包含文件，后当前文件），循环或畸形条目一律拒绝。
    try:
        rp = path.resolve()
        if rp in seen:
            raise ValueError(f"Cargo config include cycle detected: {path}")
        seen.add(rp)
        raw_bytes = rp.read_bytes()
        parsed = _load_toml(raw_bytes.decode("utf-8"))
    except (OSError, RuntimeError, ValueError) as error:
        raise ValueError(f"unable to parse Cargo config {path}: {error}") from error
    entries = []
    if "include" in parsed:
        includes = parsed["include"]
        if isinstance(includes, str):
            includes = [includes]
        if not isinstance(includes, list):
            raise ValueError(f"invalid Cargo config include in {path}: expected list")
        for item in includes:
            if isinstance(item, str):
                raw_inc, optional = item, False
            elif isinstance(item, dict):
                unknown = set(item) - {"path", "optional"}
                if unknown:
                    raise ValueError(
                        f"unsupported Cargo config include keys {sorted(unknown)} in {path}"
                    )
                raw_inc = item.get("path")
                optional = item.get("optional", False)
                if not isinstance(raw_inc, str) or not isinstance(optional, bool):
                    raise ValueError(f"invalid Cargo config include entry in {path}: {item!r}")
            else:
                raise ValueError(f"invalid Cargo config include entry in {path}: {item!r}")
            if not raw_inc or not raw_inc.endswith(".toml"):
                raise ValueError(f"invalid Cargo config include path {raw_inc!r} in {path}")
            inc_p = Path(raw_inc)
            inc_path = inc_p if inc_p.is_absolute() else path.parent / inc_p
            try:
                missing_optional = optional and not inc_path.exists() and not inc_path.is_symlink()
            except OSError as error:
                raise ValueError(
                    f"unable to inspect Cargo config include {inc_path}: {error}"
                ) from error
            if missing_optional:
                continue
            entries.extend(_expand_cargo_config(inc_path, anchor, seen))
    entries.append((path, rp, anchor, raw_bytes, parsed))
    return entries


def _cargo_config_entries(root, env):
    # 按 Cargo 生效顺序（低优先级 CARGO_HOME 到高优先级当前仓库）发现并展开全部 config(.toml)；
    # 同目录同时存在时 Cargo 优先使用无扩展名 config。
    real = root.resolve()
    raw_home = env.get("CARGO_HOME")
    if raw_home:
        home_p = Path(raw_home)
        home = (home_p if home_p.is_absolute() else real / home_p).resolve()
    else:
        home = (Path.home() / ".cargo").resolve()
    seen, ordered = set(), []
    for base in (real, *real.parents):
        folder = base / ".cargo"
        resolved = folder.resolve()
        if resolved not in seen:
            seen.add(resolved)
            ordered.append((folder, base))
    if home not in seen:
        seen.add(home)
        ordered.append((home, home))
    entries = []
    for folder, anchor in reversed(ordered):
        path = next(
            (
                folder / n
                for n in ("config", "config.toml")
                if (folder / n).is_file()
                or ((folder / n).is_symlink() and not (folder / n).is_dir())
            ),
            None,
        )
        if path is not None:
            entries.extend(_expand_cargo_config(path, anchor, set()))
    return entries


def _cargo_config_digests(root, env, entries=None):
    real, digests = root.resolve(), []
    for _path, rp, _anchor, raw_bytes, _parsed in (
        _cargo_config_entries(root, env) if entries is None else entries
    ):
        loc = f"repo:{rp.relative_to(real).as_posix()}" if rp.is_relative_to(real) else f"ext:{rp}"
        digests.append(hashlib.sha256(loc.encode() + b"\0" + raw_bytes).hexdigest())
    return digests


def _cargo_build_config(root, env, entries=None):
    # 按 Cargo 优先级读取 .cargo/config(.toml) 及其传递 include 的 [build]（子目录与主文件覆盖低优先级配置）。
    cfg = {}
    for _path, _rp, anchor, _raw_bytes, parsed in (
        _cargo_config_entries(root, env) if entries is None else entries
    ):
        build = parsed.get("build")
        if isinstance(build, dict):
            ks = ("target-dir", "target", "rustc")
            cfg.update((k, (build[k], anchor)) for k in ks if k in build)
    return cfg


def _assert_cargo_output_dir(root, directory, profile, env=None):
    if profile is None:
        return
    active, real = (os.environ if env is None else env), root.resolve()
    cfg, tdir = _cargo_build_config(root, active), (real / "target").resolve()
    keys = ("CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR")
    raw = next(((active[k], real, k) for k in keys if k in active), None)
    raw = (*cfg["target-dir"], "build.target-dir") if raw is None and "target-dir" in cfg else raw
    if raw is not None:
        val, anchor, src = raw
        if not isinstance(val, str) or not val:
            raise ValueError(f"invalid or empty {src} for Core receipt")
        # 禁止 strip()：Cargo 将前导/尾随空白视为合法路径字符（如 "target " != "target"）。
        # 任何非空 target-dir 覆盖均视为重定向输出目录，fail-closed 拒绝记录或复用默认 target/<profile>。
        actual = (Path(val) if Path(val).is_absolute() else anchor / Path(val)) / profile
        raise ValueError(
            f"Cargo output directory is redirected by {src}={val!r} ({actual}); "
            f"refusing to record or reuse {directory.resolve()}"
        )
    target = active.get("CARGO_BUILD_TARGET", cfg["target"][0] if "target" in cfg else None)
    if isinstance(target, list):
        if len(target) > 1:
            raise ValueError("multiple Cargo build targets are unsupported for Core receipt")
        target = target[0] if target else None
    if target is not None and not isinstance(target, str):
        raise ValueError("invalid Cargo build target for Core receipt")
    actual = (tdir / target / profile if target else tdir / profile).resolve()
    if actual != directory.resolve():
        raise ValueError(f"Cargo output directory ({actual}) differs from {directory.resolve()}")


def _assert_no_symlink_ancestors(path, stop_at=None):
    # 逐级检查目标路径及其父级目录分量，禁止经由任何软链读取、暂存或构建。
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
                    raise ValueError(f"Core artifact path must not traverse a symlink: {cur}")
            return
    skip = {Path("/var"), Path("/tmp"), Path("/etc")} if platform.system() == "Darwin" else set()
    for p in (raw, *raw.parents):
        if p not in skip and p.is_symlink():
            raise ValueError(f"Core artifact path must not traverse a symlink: {p}")


def build_recipe(root, profile, env=None, *, auto_install_rustc=True):
    active, sha = (os.environ if env is None else env), hashlib.sha256
    entries = _cargo_config_entries(root, active)
    cfg = _cargo_build_config(root, active, entries)
    cfg_rc = cfg["rustc"][0] if "rustc" in cfg and isinstance(cfg["rustc"][0], str) else None
    tc = root / "rust-toolchain.toml"
    ch = _load_toml(tc.read_text()).get("toolchain", {}).get("channel") if tc.is_file() else None
    probe_env = active if auto_install_rustc else {**active, "RUSTUP_AUTO_INSTALL": "0"}
    try:
        cmd = [active.get("RUSTC") or active.get("CARGO_BUILD_RUSTC") or cfg_rc or "rustc", "-Vv"]
        rustc = subprocess.check_output(cmd, cwd=root, env=probe_env, text=True, timeout=15).strip()
    except (OSError, subprocess.SubprocessError):
        rustc = None
    # 区分未设置与空串（option_env! 语义不同），值取摘要避免把配置 URL/密钥写入回执。
    pfxs = ("CARGO_PROFILE_", "CARGO_TARGET_")
    c_env = {k: sha(active[k].encode()).hexdigest() for k in COMPILE_ENV_KEYS if k in active}
    fks = [k for k in sorted(active) if k in BUILD_FLAG_KEYS or k.startswith(pfxs)]
    flags = {k: active[k] for k in fks if k != "CARGO_TARGET_DIR"}
    return {
        "profile": profile,
        "platform": f"{platform.system()}/{platform.machine()}",
        "toolchain": ch.strip() if isinstance(ch, str) and ch.strip() else None,
        "rustc": rustc,
        "compileEnv": c_env,
        "cargoConfigs": _cargo_config_digests(root, active, entries),
        "flags": flags,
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


def _ci_canonical_flags_match(root, expected_profile, recipe_flags, exp_flags):
    if (
        os.environ.get("CI") != "true"
        or expected_profile != "debug"
        or not isinstance(recipe_flags, dict)
    ):
        return False
    ci = _ci_canonical_flags(root)
    if not ci:
        return False
    # 工作流顶层 env 会向构建机与测试机透传仅作用于 test profile 的 CARGO_PROFILE_TEST_DEBUG=0；
    # 其余任何非规范 RUSTFLAGS / profile / 编译器覆写一律拒绝。
    allowed = {**ci, "CARGO_PROFILE_TEST_DEBUG": "0"}
    return (
        all(recipe_flags.get(k) == v for k, v in ci.items())
        and all(allowed.get(k) == v for k, v in recipe_flags.items())
        and all(allowed.get(k) == v for k, v in exp_flags.items())
    )


def verify_build_recipe(root, receipt, expected_profile, *, strict=True):
    recipe = receipt.get("buildRecipe")
    if not isinstance(recipe, dict) or not recipe.get("rustc"):
        raise ValueError("Core receipt missing verified build recipe provenance")
    auto_install = strict or bool(receipt.get("reusedFrom")) or os.environ.get("CI") != "true"
    exp = build_recipe(root, expected_profile, auto_install_rustc=auto_install)
    if strict or receipt.get("reusedFrom"):
        if exp["rustc"] and recipe == exp:
            return
    elif all(
        recipe.get(f) == exp[f]
        for f in ("profile", "platform", "toolchain", "compileEnv", "cargoConfigs")
    ):
        ok_rc = not exp["rustc"] or recipe["rustc"] == exp["rustc"]
        if recipe.get("flags") == exp["flags"] and ok_rc:
            return
        tc = exp["toolchain"]
        # CI 下游测试机不安装 Rust 工具链与链接器变量，仅放行 core-cache 规范配方产物。
        ok_tc = tc is None or str(recipe["rustc"]).startswith(f"rustc {tc} ")
        if (
            _ci_canonical_flags_match(root, expected_profile, recipe.get("flags"), exp["flags"])
            and ok_tc
        ):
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
                "packages/browser-automation",
                "packages/ui-tokens",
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
    profile = directory.name if directory.name in PROFILES else None
    _assert_no_symlink_ancestors(directory, root)
    _assert_cargo_output_dir(root, directory, profile)
    if platform.system() == "Darwin":
        private_shell_info(root, directory)
    recipe = build_recipe(root, profile)
    if not recipe.get("rustc"):
        raise ValueError("unable to verify rustc compiler for Core build recipe")
    receipt = {
        "schemaVersion": 1,
        "sourceRoot": str(root),
        "sourceRevision": subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=root, text=True
        ).strip(),
        "inputHash": source_input_hash(root),
        "buildRecipe": recipe,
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
        raw = subprocess.check_output(
            ["git", "--no-optional-locks", "rev-parse", "--git-common-dir"],
            cwd=root,
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return None
    if not raw:
        return None
    common = Path(raw)
    common = common.resolve() if common.is_absolute() else (root / common).resolve()
    return common.parent if common.name == ".git" and common.parent != root.resolve() else None


def _stage_verified_core(source, destination, receipt, receipt_extra, *, anchor=None):
    # doctor 与 real_artifacts 拒绝软链；经临时目录原子复制为真实文件，校验后再落盘回执。
    _assert_no_symlink_ancestors(destination, anchor)
    if platform.system() == "Darwin" and (destination / "shells").is_symlink():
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
    root_real = root.resolve()
    directory = root_real / "target/debug"
    # 在任何复用、暂存或构建之前拒绝消费端软链路径及被重定向的 Cargo 输出目录。
    _assert_no_symlink_ancestors(directory, root_real)
    if platform.system() == "Darwin" and (directory / "shells").is_symlink():
        raise ValueError(f"Core artifact path must not traverse a symlink: {directory / 'shells'}")
    for name in artifact_files():
        if (directory / name).is_symlink():
            raise ValueError(f"Core artifact path must not traverse a symlink: {directory / name}")
    _assert_cargo_output_dir(root_real, directory, "debug")
    expected = source_input_hash(root)

    def verify(candidate, stop_at=None):
        _assert_no_symlink_ancestors(candidate, stop_at)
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
        verify(directory, root_real)
        return {"reused": True, "inputHash": expected}
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    if (common_root := _common_worktree_root(root)) is not None:
        raw = common_root / "target/debug"
        try:
            # 必须在 resolve 前拦截软链，避免把软链目标误判为真实目录。
            _assert_no_symlink_ancestors(raw, common_root)
            common_dir = raw.resolve()
            if common_dir != directory.resolve():
                receipt = verify(raw, common_root)
                _stage_verified_core(
                    common_dir,
                    directory,
                    receipt,
                    {"reusedFrom": str(common_dir)},
                    anchor=root_real,
                )
                verify(directory, root_real)
                return {"reused": True, "reusedFrom": str(common_dir), "inputHash": expected}
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
    subprocess.check_call(["make", "build"], cwd=root)
    verify(directory, root_real)
    return {"reused": False, "inputHash": expected}


def deploy(args):
    source = args.source_dir.resolve()
    _assert_no_symlink_ancestors(args.bin_dir)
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
