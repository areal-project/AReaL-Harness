"""临时生成全部桌面 schema 后比较或原子替换，失败不截断已提交契约。"""

import argparse
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import uuid

SCRIPT_ROOT = Path(__file__).resolve().parents[1]
ROOT = SCRIPT_ROOT
PREBUILT_DIR_ENV = "AREAL_SCHEMA_BIN_DIR"
GENERATORS = [
    ("areal-engine", "desktop-schema", [], "areal-core-v1.json"),
    ("areal-engine", "desktop-schema", ["--native-host"], "native-host-v2.json"),
    ("areal-protocol", "service-schema", [], "local-service-v1.json"),
]


def in_ci():
    return any(os.getenv(key, "").lower() == "true" for key in ("CI", "GITHUB_ACTIONS"))


def ci_cache_root(root):
    fallback = root / "target/ci"
    if in_ci():
        return fallback
    override = os.getenv("AREAL_CI_CACHE_DIR")
    if override:
        directory = Path(override)
    else:
        try:
            common = subprocess.check_output(
                ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
                cwd=root,
                text=True,
                stderr=subprocess.DEVNULL,
            )
            repository = Path(common.rstrip("\n")).resolve()
        except (OSError, subprocess.CalledProcessError):
            repository = root.resolve()
        slug = hashlib.sha256(os.fsencode(repository)).hexdigest()[:16]
        home = (
            Path.home() / "Library/Caches"
            if sys.platform == "darwin"
            else Path(os.getenv("XDG_CACHE_HOME") or Path.home() / ".cache")
        )
        directory = home / "areal-harness/ci" / slug
    try:
        directory.mkdir(parents=True, exist_ok=True)
        # 已有目录在沙箱中可能只读，实际创建、写入和删除一次。
        with tempfile.NamedTemporaryFile(dir=directory, prefix=".probe-") as probe:
            probe.write(b"1")
    except OSError:
        return fallback
    return directory


DEFAULT_SCCACHE_PROBE_TIMEOUT_S = 5.0
_SCCACHE_PROBE_CACHE: dict[tuple[str, str, str, str], bool] = {}


def _disable_sccache(env) -> bool:
    raw = (env.get("AREAL_DISABLE_SCCACHE") or "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _sccache_probe_timeout(env) -> float:
    raw = (env.get("AREAL_SCCACHE_PROBE_TIMEOUT") or "").strip()
    if raw:
        try:
            parsed = float(raw)
            if parsed > 0:
                return parsed
        except ValueError:
            pass
    return DEFAULT_SCCACHE_PROBE_TIMEOUT_S


def _primary_worktree_root(root: Path) -> Path:
    try:
        worktrees = subprocess.run(
            ["git", "worktree", "list", "--porcelain"],
            cwd=root,
            text=True,
            capture_output=True,
            check=False,
        )
        if worktrees.returncode == 0 and worktrees.stdout:
            for line in worktrees.stdout.splitlines():
                if line.startswith("worktree "):
                    return Path(line.removeprefix("worktree ")).resolve()
    except OSError:
        pass
    return root.resolve()


def _detect_local_sccache(root: Path, env) -> str | None:
    path_env = env.get("PATH")
    found = (
        shutil.which("sccache", path=path_env) if path_env is not None else shutil.which("sccache")
    )
    if found and os.access(found, os.X_OK):
        return found
    primary = _primary_worktree_root(root)
    for base in (root, primary):
        for rel in (
            ".local/tools/sccache/bin/sccache",
            ".local/tools/sccache/sccache",
            ".local/tools/ci-rust-tools/bin/sccache",
            ".local/tools/ci-rust-tools/sccache",
        ):
            candidate = base / rel
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return str(candidate)
    return None


def _ensure_private_uds_dir(base: Path, dir_name: str, uid: int) -> Path | None:
    """创建或核验当前用户独占的 0700 非符号链接 sccache UDS 目录。"""
    if not base.is_dir() or not os.access(base, os.W_OK | os.X_OK):
        return None
    target = base / dir_name
    try:
        os.mkdir(target, 0o700)
    except FileExistsError:
        pass
    except OSError:
        return None
    try:
        st = target.lstat()
    except OSError:
        return None
    if not stat.S_ISDIR(st.st_mode):
        return None
    if hasattr(os, "getuid") and st.st_uid != uid:
        return None
    if stat.S_IMODE(st.st_mode) != 0o700:
        return None
    if not os.access(target, os.R_OK | os.W_OK | os.X_OK):
        return None
    return target


def _default_sccache_uds(cache_dir: Path) -> str | None:
    """按持久化缓存目录生成短且确定的 POSIX UDS 路径，隔离各缓存目录对应的 sccache daemon。"""
    if sys.platform == "win32":
        return None
    uid = os.getuid() if hasattr(os, "getuid") else 0
    digest = hashlib.sha256(str(cache_dir.resolve()).encode("utf-8")).hexdigest()[:12]
    dir_name = f"areal-sccache-{uid}"
    sock_name = f"s-{digest}.sock"
    seen_bases: set[Path] = set()
    for base in (Path("/tmp"), Path(tempfile.gettempdir())):
        if base in seen_bases:
            continue
        seen_bases.add(base)
        candidate = str(base / dir_name / sock_name)
        if len(candidate.encode("utf-8")) > 96:
            continue
        uds_dir = _ensure_private_uds_dir(base, dir_name, uid)
        if uds_dir is not None:
            return str(uds_dir / sock_name)
    return None


def _probe_sccache_wrapper(
    binary: str,
    rustc: str,
    cache_dir: Path,
    env,
    *,
    uds_path: str | None = None,
) -> bool:
    """用有界超时的真实 `<sccache> <rustc> -vV` 探测包装器健康度，按进程缓存结果。"""
    key = (binary, rustc, str(cache_dir), uds_path or "")
    cached = _SCCACHE_PROBE_CACHE.get(key)
    if cached is not None:
        return cached
    probe_env = dict(env)
    probe_env["SCCACHE_DIR"] = str(cache_dir)
    probe_env.setdefault("SCCACHE_CACHE_SIZE", "20G")
    if (
        uds_path
        and not (probe_env.get("SCCACHE_SERVER_UDS") or "").strip()
        and not (probe_env.get("SCCACHE_SERVER_PORT") or "").strip()
    ):
        probe_env["SCCACHE_SERVER_UDS"] = uds_path
    timeout = _sccache_probe_timeout(env)
    try:
        proc = subprocess.run(
            [binary, rustc, "-vV"],
            env=probe_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
            check=False,
        )
        healthy = proc.returncode == 0 and bool(proc.stdout and "rustc" in proc.stdout)
    except (OSError, subprocess.TimeoutExpired):
        healthy = False
    _SCCACHE_PROBE_CACHE[key] = healthy
    return healthy


def _resolve_probe_rustc(env) -> str | None:
    """解析 Cargo 实际使用的 rustc；显式设置 RUSTC 时绝不回退到 PATH 上的默认编译器。"""
    path_env = env.get("PATH")
    explicit = (env.get("RUSTC") or "").strip()
    if explicit:
        if os.sep in explicit or (os.altsep and os.altsep in explicit):
            # 保留目录语境并转为不解引用符号链接的绝对路径，避免 Path("./rustc") 丢掉 ./ 后误落回 PATH 查找，也避免解引用 rustup 代理链接。
            if os.path.isfile(explicit) and os.access(explicit, os.X_OK):
                return os.path.abspath(explicit)
            return None
        resolved = (
            shutil.which(explicit, path=path_env)
            if path_env is not None
            else shutil.which(explicit)
        )
        return resolved if resolved and os.access(resolved, os.X_OK) else None
    resolved = (
        shutil.which("rustc", path=path_env) if path_env is not None else shutil.which("rustc")
    )
    return resolved if resolved and os.access(resolved, os.X_OK) else None


def configure_local_sccache(root=ROOT, env=None) -> dict[str, str]:
    """在本地开发、构建与 hooks 中按需启用经健康探测的跨 worktree 共享 sccache（未安装、禁用或探测失败时静默保持不包装）。"""
    target = os.environ if env is None else env
    if in_ci() or _disable_sccache(target):
        return {}
    if "RUSTC_WRAPPER" in target:
        return {}
    binary = _detect_local_sccache(Path(root), target)
    if not binary:
        return {}
    rustc = _resolve_probe_rustc(target)
    if not rustc:
        return {}
    existing_cache_dir = target.get("SCCACHE_DIR")
    cache_dir = (
        Path(existing_cache_dir) if existing_cache_dir else ci_cache_root(Path(root)) / "sccache"
    )
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        return {}
    has_explicit_server = bool(
        (target.get("SCCACHE_SERVER_UDS") or "").strip()
        or (target.get("SCCACHE_SERVER_PORT") or "").strip()
    )
    uds_path = None if has_explicit_server else _default_sccache_uds(cache_dir)
    if not _probe_sccache_wrapper(binary, rustc, cache_dir, target, uds_path=uds_path):
        return {}
    applied = {"RUSTC_WRAPPER": binary}
    target["RUSTC_WRAPPER"] = binary
    if not existing_cache_dir:
        applied["SCCACHE_DIR"] = str(cache_dir)
        target["SCCACHE_DIR"] = str(cache_dir)
    if uds_path:
        applied["SCCACHE_SERVER_UDS"] = uds_path
        target["SCCACHE_SERVER_UDS"] = uds_path
    if not (target.get("SCCACHE_CACHE_SIZE") or "").strip():
        applied["SCCACHE_CACHE_SIZE"] = "20G"
        target["SCCACHE_CACHE_SIZE"] = "20G"
    # sccache 无法缓存带 -C incremental=... 的 rustc 调用，启用 sccache 时收敛为 0。
    if target.get("CARGO_INCREMENTAL") != "0":
        applied["CARGO_INCREMENTAL"] = "0"
        target["CARGO_INCREMENTAL"] = "0"
    return applied


@contextmanager
def atomic_output(path):
    pending = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp")
    try:
        yield pending
        # Mach-O 必须使用新 inode，replace 会原子解除旧文件名的链接。
        os.replace(pending, path)
    finally:
        pending.unlink(missing_ok=True)


def prune_generators(cache, current):
    previous = []
    for path in cache.iterdir():
        if path == current or not re.fullmatch("[a-f0-9]{64}", path.name):
            continue
        try:
            if path.is_dir() and not path.is_symlink():
                previous.append((path.stat().st_mtime, path))
        except FileNotFoundError:
            continue
    cutoff = time.time() - 900
    for modified, stale in sorted(previous, reverse=True)[5:]:
        if modified < cutoff:
            try:
                shutil.rmtree(stale)
            except FileNotFoundError:
                pass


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


def generator_inputs(packages):
    return {prefix for package, *_ in GENERATORS for prefix in packages[package]}


def schema_fingerprint():
    scope = runpy.run_path(str(SCRIPT_ROOT / "scripts/ci-scope.py"))
    packages = scope["cargo_local_inputs"](ROOT)
    roots = {ROOT / prefix for prefix in generator_inputs(packages)}
    # 生成器在 crate 外还嵌入上游插件契约。保留构建配置与工具链作为独立输入。
    roots.update([ROOT / "upstream/schemas", ROOT / ".cargo"])
    files = {ROOT / "Cargo.toml", ROOT / "Cargo.lock", *ROOT.glob("rust-toolchain*")}
    files.update(ROOT.glob("docs/guides/programmatic-tools*.md"))
    for directory in roots:
        files.update(path for path in directory.rglob("*") if path.is_file())
    digest = hashlib.sha256(
        subprocess.check_output([os.environ.get("RUSTC") or "rustc", "-Vv"], cwd=ROOT)
    )
    flags = {
        key: value
        for key, value in os.environ.items()
        if key.startswith(("CARGO_PROFILE_", "CARGO_TARGET_"))
        or key
        in (
            "RUSTFLAGS",
            "CARGO_BUILD_RUSTFLAGS",
            "CARGO_ENCODED_RUSTFLAGS",
            "CARGO_BUILD_TARGET",
            "RUSTC",
        )
    }
    digest.update(json.dumps([GENERATORS, flags], sort_keys=True).encode())
    for path in sorted(files):
        digest.update(os.fsencode(path.relative_to(ROOT)) + b"\0")
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def build_generators(destination):
    command = ["cargo", "build", "--locked", "--features", "schema", "-q", "--message-format=json"]
    generators = dict.fromkeys((package, example) for package, example, *_ in GENERATORS)
    for package, example in generators:
        command.extend(["-p", package, "--example", example])
    artifacts = subprocess.check_output(command, cwd=ROOT, text=True)
    for _, example in generators:
        source = artifact_executable(artifacts, example)
        _load_ci_rust_tools().stage_executable(source, destination / example)


@contextmanager
def schema_executables(prebuilt_dir):
    if prebuilt_dir is not None:
        yield resolve_prebuilt_executables(prebuilt_dir)
        return
    directory = ci_cache_root(ROOT)
    fallback = ROOT / "target/ci"
    # 只在获取生成器时回退。交给调用者后的校验失败不能重试或吞掉。
    with ExitStack() as stack:
        try:
            binaries = stack.enter_context(cached_generators(directory))
        except OSError:
            if directory == fallback:
                raise
            binaries = stack.enter_context(cached_generators(fallback))
        yield binaries


@contextmanager
def cached_generators(directory):
    cache = directory / "schema-bin-cache"
    cache.mkdir(parents=True, exist_ok=True)
    # 持锁直至三个生成进程都已退出，防止并发清理正在使用的版本。
    with (cache / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        fingerprint = schema_fingerprint()
        entry = cache / fingerprint
        try:
            binaries = resolve_prebuilt_executables(entry)
        except ValueError:
            with tempfile.TemporaryDirectory(
                dir=cache, prefix=f".{os.getpid()}.{uuid.uuid4().hex}."
            ) as temp:
                staged = Path(temp) / "bin"
                build_generators(staged)
                resolve_prebuilt_executables(staged)
                if schema_fingerprint() != fingerprint:
                    raise ValueError("schema inputs changed while compiling")
                if entry.exists():
                    entry.rename(Path(temp) / "incomplete")
                os.replace(staged, entry)
            binaries = resolve_prebuilt_executables(entry)
            print("schema generator cache miss", fingerprint)
        else:
            print("schema generator cache hit", fingerprint)
        os.utime(entry, None)
        prune_generators(cache, entry)
        yield binaries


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
    try:
        with schema_executables(prebuilt_dir) as executables:
            verify_schemas(args, executables)
    except ValueError as error:
        raise SystemExit(str(error)) from error


def verify_schemas(args, executables):
    with tempfile.TemporaryDirectory(prefix="areal-schema-") as temporary:
        prepared = []
        for _, example, arguments, name in GENERATORS:
            executable = executables[example]
            value = subprocess.check_output([str(executable), *arguments], cwd=ROOT)
            normalized(value)
            generated = Path(temporary) / name
            generated.write_bytes(value)
            prepared.append((generated, ROOT / "schemas" / name))
        for generated, committed in prepared:
            if args.write:
                with atomic_output(committed) as staged:
                    staged.write_bytes(generated.read_bytes())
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
