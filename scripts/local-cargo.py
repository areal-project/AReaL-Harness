#!/usr/bin/env python3
"""独立构建入口的 Cargo 包装：按需探测跨 worktree sccache，并通过非饥饿 flock 信号量限制本机重构建并发。"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, MutableMapping, Sequence
from contextlib import contextmanager
from datetime import datetime, timezone
import errno
import importlib.util
import json
import math
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import uuid

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows 回退为无锁执行
    fcntl = None

try:
    import tomllib
except ImportError:  # pragma: no cover - Python < 3.11
    tomllib = None

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_BUILD_SLOTS = 2
DEFAULT_LOCK_PREFIX = "/tmp/areal-heavy-build.lock"
DEFAULT_BUILD_LOCK_TIMEOUT_SECS = 1500.0
DEFAULT_TEARDOWN_GRACE_SECS = 2.0
DEFAULT_WAIT_REPORT_INTERVAL_SECS = 30.0
MAX_CMD_SUMMARY_CHARS = 120
LOCK_HELD_ENV = "_AREAL_BUILD_LOCK_HELD"
LOCK_HELD_PGID_ENV = "AREAL_BUILD_LOCK_HELD_PGID"
LOCK_HELD_PID_ENV = "AREAL_BUILD_LOCK_HELD_PID"
LOCK_HELD_SLOT_ENV = "AREAL_BUILD_LOCK_HELD_SLOT"
LOCK_TEST_BYPASS_ENV = "AREAL_BUILD_LOCK_TEST_BYPASS"
LOCK_HOLD_THROUGH_TESTS_ENV = "AREAL_BUILD_LOCK_HOLD_THROUGH_TESTS"
LOCK_RELEASE_FILE_ENV = "AREAL_BUILD_LOCK_RELEASE_FILE"
LOCK_RELEASE_TOKEN_ENV = "AREAL_BUILD_LOCK_RELEASE_TOKEN"
LOCK_CARGO_PID_ENV = "AREAL_BUILD_LOCK_CARGO_PID"
LOCK_NEXT_RUNNER_ENV = "AREAL_BUILD_LOCK_NEXT_RUNNER"
LOCK_NEXT_RUNNER_EXE_ENV = "AREAL_BUILD_LOCK_NEXT_RUNNER_EXE"
LOCK_NEXT_RUNNER_ARGS_ENV = "AREAL_BUILD_LOCK_NEXT_RUNNER_ARGS"
LOCK_ORIG_RUNNER_SET_ENV = "AREAL_BUILD_LOCK_ORIG_RUNNER_SET"
LOCK_ORIG_RUNNER_ENV = "AREAL_BUILD_LOCK_ORIG_RUNNER"
LOCK_RUNNER_ENV_VAR_ENV = "AREAL_BUILD_LOCK_RUNNER_ENV_VAR"
_HANDOFF_ENV_KEYS = (
    LOCK_RELEASE_FILE_ENV,
    LOCK_RELEASE_TOKEN_ENV,
    LOCK_CARGO_PID_ENV,
    LOCK_NEXT_RUNNER_ENV,
    LOCK_NEXT_RUNNER_EXE_ENV,
    LOCK_NEXT_RUNNER_ARGS_ENV,
    LOCK_ORIG_RUNNER_SET_ENV,
    LOCK_ORIG_RUNNER_ENV,
    LOCK_RUNNER_ENV_VAR_ENV,
)
CARGO_SHIM_ACTIVE_ENV = "_AREAL_CARGO_SHIM_ACTIVE"
CARGO_SHIM_DIR_ENV = "AREAL_CARGO_SHIM_DIR"
SLOT_METADATA_SUFFIX = ".meta.json"
TICKET_QUEUE_SUFFIX = ".tickets"
TEST_RUNNER_HANDOFF_SCRIPT = ROOT / "scripts" / "cargo-test-runner.sh"
_TICKET_NAME_RE = re.compile(r"^(\d{20})-(\d+)-[0-9a-f]{12}\.ticket$")
_TARGET_TRIPLE_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
_RUNNER_ENV_VAR_RE = re.compile(r"^CARGO_TARGET_[A-Z0-9_]+_RUNNER$")
_CARGO_TEST_NON_DOCTEST_BOOL_FLAGS = frozenset(
    {"--lib", "--bins", "--tests", "--examples", "--benches", "--all-targets"}
)
_CARGO_TEST_NON_DOCTEST_OPT_VALUE_FLAGS = frozenset({"--bin", "--test", "--example", "--bench"})
_CARGO_TEST_VALUE_FLAGS = frozenset(
    {
        "-p",
        "--package",
        "--exclude",
        "--manifest-path",
        "--target-dir",
        "--artifact-dir",
        "--profile",
        "-F",
        "--features",
        "-j",
        "--jobs",
        "--color",
        "--message-format",
        "--lockfile-path",
    }
)
TRIVIAL_CARGO_ARGS = frozenset({"--version", "-V", "--help", "-h"})
NON_COMPILING_CARGO_SUBCOMMANDS = frozenset(
    {
        "fmt",
        "metadata",
        "locate-project",
        "pkgid",
        "verify-project",
        "read-manifest",
        "tree",
        "version",
        "help",
    }
)
HELP_BYPASS_CARGO_SUBCOMMANDS = NON_COMPILING_CARGO_SUBCOMMANDS | frozenset(
    {
        "build",
        "check",
        "clippy",
        "test",
        "nextest",
        "run",
        "doc",
        "bench",
        "clean",
        "update",
        "fetch",
        "package",
        "publish",
        "install",
        "rustc",
        "rustdoc",
        "fix",
        "add",
        "remove",
        "vendor",
        "search",
    }
)
_CARGO_HELP_ARGS = frozenset({"--help", "-h"})
_CARGO_VERBOSE_FLAG_RE = re.compile(r"^-v+$")
_CARGO_GLOBAL_BOOL_FLAGS = frozenset(
    {"-q", "--quiet", "--verbose", "--frozen", "--locked", "--offline"}
)
_CARGO_GLOBAL_VALUE_FLAGS = frozenset({"--color", "--config", "--manifest-path"})
_CARGO_GLOBAL_SHORT_VALUE_FLAGS = frozenset({"-Z", "-C"})
_CARGO_TOOL_BASENAMES = frozenset({"cargo", "cargo.exe", "nsh-cargo"})
TIMEOUT_EXIT_CODE = 124
ORPHAN_EXIT_CODE = 128 + getattr(signal, "SIGHUP", 1)
_CARGO_SUBCMD_RE = re.compile(r"^[a-z][a-z0-9_-]*$")
_CARGO_TOOLCHAIN_RE = re.compile(r"^\+[A-Za-z0-9_.-]+$")
_CARGO_PKG_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]*$")
_UNSAFE_BASENAME_CHARS_RE = re.compile(r"[^A-Za-z0-9_.-]")
_PYTHON_VERSIONED_RE = re.compile(r"^python3\.\d+$")
_INTERPRETER_BASENAMES = frozenset({"bash", "sh", "zsh", "python", "python3"})
_INTERPRETER_SAFE_BOOL_FLAGS = frozenset(
    {"-e", "-u", "-x", "-eu", "-ex", "-ux", "-eux", "-B", "-E", "-I", "-O", "-S", "-s"}
)
_LOCK_EXEC_SUBCMD_TOOLS = frozenset({"nsh", "nsh.sh", "cargo", "npm", "pnpm"})
_LOCK_EXEC_ALLOWED_SUBCMDS = frozenset(
    {"test", "build", "check", "clippy", "doc", "run", "dev", "lint", "typecheck"}
)


class _SlotWaitAborted(Exception):
    def __init__(self, returncode: int, message: str | None = None) -> None:
        super().__init__(f"build slot wait aborted with exit code {returncode}")
        self.returncode = returncode
        self.message = message


def _load_desktop_schemas():
    spec = importlib.util.spec_from_file_location(
        "areal_desktop_schemas", ROOT / "scripts/desktop-schemas.py"
    )
    if spec is None or spec.loader is None:
        raise RuntimeError("failed to load scripts/desktop-schemas.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def parse_build_slots(env: Mapping[str, str] | None = None) -> int:
    source = os.environ if env is None else env
    raw = (source.get("AREAL_BUILD_SLOTS") or "").strip()
    if not raw:
        return DEFAULT_BUILD_SLOTS
    try:
        slots = int(raw)
    except ValueError:
        return DEFAULT_BUILD_SLOTS
    return slots if slots >= 1 else DEFAULT_BUILD_SLOTS


def build_lock_prefix(env: Mapping[str, str] | None = None) -> str:
    source = os.environ if env is None else env
    raw = (source.get("AREAL_BUILD_LOCK_PREFIX") or "").strip()
    return raw or DEFAULT_LOCK_PREFIX


def parse_build_lock_timeout(env: Mapping[str, str] | None = None) -> float | None:
    """解析受锁构建的最大运行秒数；0 表示显式关闭上限，非法值回退默认值。"""
    source = os.environ if env is None else env
    raw = (source.get("AREAL_BUILD_LOCK_TIMEOUT_SECS") or "").strip()
    if not raw:
        return DEFAULT_BUILD_LOCK_TIMEOUT_SECS
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_BUILD_LOCK_TIMEOUT_SECS
    if not math.isfinite(value) or value < 0:
        return DEFAULT_BUILD_LOCK_TIMEOUT_SECS
    if value == 0:
        return None
    return value


def parse_teardown_grace_secs(env: Mapping[str, str] | None = None) -> float:
    source = os.environ if env is None else env
    raw = (source.get("AREAL_BUILD_LOCK_GRACE_SECS") or "").strip()
    if not raw:
        return DEFAULT_TEARDOWN_GRACE_SECS
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_TEARDOWN_GRACE_SECS
    if not math.isfinite(value) or value < 0:
        return DEFAULT_TEARDOWN_GRACE_SECS
    return value


def _write_stderr(message: str) -> None:
    """以非阻塞且容错的方式写 stderr，确保对端关闭或管道已满绝不阻塞或中断清理流程。"""
    line = message if message.endswith("\n") else f"{message}\n"
    payload = line.encode("utf-8", errors="backslashreplace")
    try:
        if sys.stderr is None:
            return
        fd = sys.stderr.fileno()
    except (AttributeError, OSError, ValueError):
        if sys.stderr is None:
            return
        try:
            sys.stderr.write(line)
            sys.stderr.flush()
        except (AttributeError, OSError, ValueError):
            pass
        return

    if os.name == "posix" and fcntl is not None and hasattr(os, "O_NONBLOCK"):
        orig_flags: int | None = None
        toggled = False
        try:
            orig_flags = fcntl.fcntl(fd, fcntl.F_GETFL)
            if not (orig_flags & os.O_NONBLOCK):
                fcntl.fcntl(fd, fcntl.F_SETFL, orig_flags | os.O_NONBLOCK)
                toggled = True
            view = memoryview(payload)
            offset = 0
            while offset < len(view):
                written = os.write(fd, view[offset:])
                if written <= 0:
                    return
                offset += written
        except (BlockingIOError, BrokenPipeError, OSError):
            return
        finally:
            if toggled and orig_flags is not None:
                try:
                    fcntl.fcntl(fd, fcntl.F_SETFL, orig_flags)
                except OSError:
                    pass
        return

    try:
        os.write(fd, payload)
    except OSError:
        return


def _sanitize_text(value: str) -> str:
    # 将 POSIX surrogateescape 等孤立代理项转为安全 ASCII 转义，并折叠控制字符。
    normalized = value.encode("utf-8", errors="backslashreplace").decode("utf-8")
    cleaned = "".join(" " if (ord(ch) < 0x20 or ord(ch) == 0x7F) else ch for ch in normalized)
    return " ".join(cleaned.split())


def _sanitize_basename(token: str) -> str:
    normalized = token.encode("utf-8", errors="ignore").decode("utf-8")
    name = Path(normalized).name
    cleaned = _UNSAFE_BASENAME_CHARS_RE.sub("", name).lstrip("-")
    if not cleaned or cleaned in {".", ".."}:
        return ""
    return cleaned


def _is_shell_or_interpreter(basename: str) -> bool:
    return basename in _INTERPRETER_BASENAMES or bool(_PYTHON_VERSIONED_RE.fullmatch(basename))


def _truncate_summary(summary: str, max_len: int) -> str:
    if len(summary) <= max_len:
        return summary
    if max_len <= 3:
        return summary[:max_len]
    return summary[: max_len - 3].rstrip() + "..."


def _cargo_global_flag_step(args: Sequence[str], idx: int) -> int | None:
    tok = str(args[idx])
    if tok in _CARGO_GLOBAL_BOOL_FLAGS or _CARGO_VERBOSE_FLAG_RE.fullmatch(tok):
        return 1
    if tok in _CARGO_GLOBAL_VALUE_FLAGS:
        return 2 if idx + 1 < len(args) else None
    if any(tok.startswith(f"{flag}=") for flag in _CARGO_GLOBAL_VALUE_FLAGS):
        return 1
    if tok in _CARGO_GLOBAL_SHORT_VALUE_FLAGS:
        return 2 if idx + 1 < len(args) else None
    if len(tok) > 2 and tok[:2] in _CARGO_GLOBAL_SHORT_VALUE_FLAGS:
        return 1
    return None


def is_non_compiling_cargo_invocation(args: Sequence[str]) -> bool:
    """判定 Cargo 调用是否确定为不触发编译的零负载子命令或帮助/版本查询（未知参数 fail-closed）。"""
    if not args:
        return False
    idx = 0
    total = len(args)
    if _CARGO_TOOLCHAIN_RE.fullmatch(args[0]):
        idx = 1

    while idx < total:
        tok = args[idx]
        if tok in TRIVIAL_CARGO_ARGS:
            return True
        if tok == "--":
            return False
        if tok.startswith("-"):
            step = _cargo_global_flag_step(args, idx)
            if step is None:
                return False
            idx += step
            continue
        break

    if idx >= total:
        return False

    subcmd = args[idx]
    if subcmd in NON_COMPILING_CARGO_SUBCOMMANDS:
        return True

    if subcmd in HELP_BYPASS_CARGO_SUBCOMMANDS:
        rest = args[idx + 1 :]
        return len(rest) == 1 and rest[0] in _CARGO_HELP_ARGS

    return False


def _default_host_cargo_target() -> str | None:
    machine = platform.machine().lower()
    if sys.platform == "darwin":
        if machine in {"arm64", "aarch64"}:
            return "aarch64-apple-darwin"
        if machine in {"x86_64", "amd64"}:
            return "x86_64-apple-darwin"
    elif sys.platform.startswith("linux"):
        if machine in {"x86_64", "amd64"}:
            return "x86_64-unknown-linux-gnu"
        if machine in {"aarch64", "arm64"}:
            return "aarch64-unknown-linux-gnu"
    return None


def _cargo_runner_env_var(target_triple: str | None) -> str | None:
    if not target_triple:
        return None
    cleaned = target_triple.strip()
    if not cleaned or not _TARGET_TRIPLE_RE.fullmatch(cleaned):
        return None
    normalized = cleaned.upper().replace("-", "_").replace(".", "_")
    return f"CARGO_TARGET_{normalized}_RUNNER"


def _is_handoff_runner_value(
    value: str,
    *,
    runner_script: Path = TEST_RUNNER_HANDOFF_SCRIPT,
) -> bool:
    stripped = value.strip()
    if not stripped:
        return False
    script_str = os.fspath(runner_script)
    if stripped == script_str:
        return True
    if any(ch.isspace() for ch in stripped):
        return False
    if os.sep not in stripped and "/" not in stripped:
        return False
    try:
        return Path(stripped).resolve() == runner_script.resolve()
    except OSError:
        return False


def _strip_handoff_env_and_restore_runner(
    env: MutableMapping[str, str],
    *,
    runner_script: Path = TEST_RUNNER_HANDOFF_SCRIPT,
) -> None:
    """移除外层交接环境变量，并在 runner 仍指向本交接脚本时恢复原始值（保留父锁令牌）。"""
    runner_var = (env.get(LOCK_RUNNER_ENV_VAR_ENV) or "").strip()
    if _RUNNER_ENV_VAR_RE.fullmatch(runner_var):
        current_runner = env.get(runner_var)
        if current_runner is not None and _is_handoff_runner_value(
            current_runner, runner_script=runner_script
        ):
            if env.get(LOCK_ORIG_RUNNER_SET_ENV) == "1":
                env[runner_var] = env.get(LOCK_ORIG_RUNNER_ENV, "")
            else:
                env.pop(runner_var, None)
    for key in _HANDOFF_ENV_KEYS:
        env.pop(key, None)


def _parse_and_resolve_next_runner(
    raw_runner: str | None,
    *,
    cwd: Path,
    runner_script: Path = TEST_RUNNER_HANDOFF_SCRIPT,
) -> tuple[bool, str | None, str | None]:
    """按 Cargo 空白切分语义无损解析原 runner，并将含路径分隔符的相对可执行文件锚定到调用目录。"""
    if raw_runner is None or not raw_runner.strip():
        return True, None, None
    # 引号、反斜杠、控制字符或非 ASCII 空格在不同解析器/POSIX sh 间存在歧义，保守放弃交接。
    if any(ch in {'"', "'", "\\", "\0"} for ch in raw_runner):
        return False, None, None
    if any(ch.isspace() and ch != " " for ch in raw_runner):
        return False, None, None
    tokens = [tok for tok in raw_runner.split(" ") if tok]
    if not tokens:
        return True, None, None

    exe = tokens[0]
    extra_args = tokens[1:]
    if ("/" in exe or (os.sep != "/" and os.sep in exe)) and not os.path.isabs(exe):
        resolved_exe = os.path.join(os.fspath(cwd), exe)
    else:
        resolved_exe = exe

    if _is_handoff_runner_value(resolved_exe, runner_script=runner_script):
        if extra_args:
            return False, None, None
        return True, None, None

    extra_args_str = " ".join(extra_args) if extra_args else None
    return True, resolved_exe, extra_args_str


def _discover_cargo_config_files(cwd: Path, env: Mapping[str, str]) -> list[Path]:
    """收集 Cargo 会按优先级读取的 .cargo/config(.toml) 与 $CARGO_HOME/config(.toml)。"""
    dirs: list[Path] = []
    seen_dirs: set[str] = set()

    def _add_ancestors(base: Path) -> None:
        for ancestor in (base, *base.parents):
            key = os.fspath(ancestor)
            if key not in seen_dirs:
                seen_dirs.add(key)
                dirs.append(ancestor)

    _add_ancestors(cwd)
    try:
        resolved_cwd = cwd.resolve()
    except OSError:
        resolved_cwd = cwd
    if os.fspath(resolved_cwd) != os.fspath(cwd):
        _add_ancestors(resolved_cwd)

    config_files: list[Path] = []
    seen_files: set[str] = set()

    def _maybe_add(candidate: Path) -> None:
        key = os.fspath(candidate)
        if key in seen_files:
            return
        if os.path.lexists(key):
            seen_files.add(key)
            config_files.append(candidate)

    for directory in dirs:
        dot_cargo = directory / ".cargo"
        _maybe_add(dot_cargo / "config.toml")
        _maybe_add(dot_cargo / "config")

    cargo_home_raw = (env.get("CARGO_HOME") or "").strip()
    cargo_home: Path | None = None
    if cargo_home_raw:
        cargo_home = Path(cargo_home_raw)
        if not cargo_home.is_absolute():
            cargo_home = cwd / cargo_home
    else:
        home_raw = (env.get("HOME") or "").strip()
        if home_raw:
            cargo_home = Path(home_raw) / ".cargo"
        else:
            try:
                cargo_home = Path.home() / ".cargo"
            except RuntimeError:
                cargo_home = None

    if cargo_home is not None:
        _maybe_add(cargo_home / "config.toml")
        _maybe_add(cargo_home / "config")

    return config_files


def _toml_config_inspect(data: object) -> tuple[bool, bool]:
    """返回 (has_target_runner, has_build_target)；结构异常时保守返回 True。"""
    if not isinstance(data, dict):
        return True, True
    has_target_runner = False
    target_table = data.get("target")
    if target_table is not None:
        if not isinstance(target_table, dict):
            has_target_runner = True
        else:
            for entry in target_table.values():
                if not isinstance(entry, dict) or "runner" in entry:
                    has_target_runner = True
                    break

    has_build_target = False
    build_table = data.get("build")
    if build_table is not None:
        if not isinstance(build_table, dict) or "target" in build_table:
            has_build_target = True

    return has_target_runner, has_build_target


def _inspect_cargo_config_file(path: Path) -> tuple[bool, bool]:
    if tomllib is None:
        return True, True
    try:
        with path.open("rb") as fh:
            data = tomllib.load(fh)
    except (OSError, ValueError):
        return True, True
    return _toml_config_inspect(data)


def _inspect_cargo_cli_config_arg(spec: str, cwd: Path) -> tuple[bool, bool]:
    if tomllib is None:
        return True, True
    stripped = spec.strip()
    if not stripped:
        return True, True
    if "=" in stripped:
        try:
            data = tomllib.loads(stripped)
        except ValueError:
            data = None
        if data is not None:
            return _toml_config_inspect(data)
    cfg_path = Path(stripped)
    if not cfg_path.is_absolute():
        cfg_path = cwd / cfg_path
    if os.path.lexists(os.fspath(cfg_path)):
        return _inspect_cargo_config_file(cfg_path)
    return True, True


def resolve_test_compile_handoff_runner_env(
    cmd: Sequence[str],
    *,
    lock_exec: bool = False,
    env: Mapping[str, str] | None = None,
    runner_script: Path | None = None,
    cwd: Path | str | None = None,
) -> str | None:
    """判定是否为可安全在测试执行阶段提前释放编译槽的 `cargo test` 调用，并返回对应的 Cargo runner 环境变量名。"""
    if lock_exec or os.name != "posix" or not cmd:
        return None
    source = os.environ if env is None else env
    if _is_truthy_env(source.get(LOCK_HOLD_THROUGH_TESTS_ENV)):
        return None
    exec_basename = _sanitize_basename(str(cmd[0]))
    if exec_basename not in {"cargo", "cargo.exe"}:
        return None

    args = [str(tok) for tok in cmd[1:]]
    idx = 0
    total = len(args)
    cli_configs: list[str] = []
    if idx < total and _CARGO_TOOLCHAIN_RE.fullmatch(args[idx]):
        idx += 1
    while idx < total:
        tok = args[idx]
        if tok == "--":
            return None
        if tok.startswith("-"):
            if tok == "-C" or (tok.startswith("-C") and not tok.startswith("--")):
                return None
            if tok == "--config":
                if idx + 1 >= total:
                    return None
                cli_configs.append(args[idx + 1])
                idx += 2
                continue
            if tok.startswith("--config="):
                cli_configs.append(tok.split("=", 1)[1])
                idx += 1
                continue
            step = _cargo_global_flag_step(args, idx)
            if step is None:
                return None
            idx += step
            continue
        break

    if idx >= total or args[idx] != "test":
        return None

    explicit_targets: list[str] = []
    has_non_doctest_target = False
    scan = idx + 1
    while scan < total:
        tok = args[scan]
        if tok == "--":
            break
        if tok in {"--no-run", "--doc", "--help", "-h"}:
            return None
        if tok == "-C" or (tok.startswith("-C") and not tok.startswith("--")):
            return None
        if tok == "--config":
            if scan + 1 >= total:
                return None
            cli_configs.append(args[scan + 1])
            scan += 2
            continue
        if tok.startswith("--config="):
            cli_configs.append(tok.split("=", 1)[1])
            scan += 1
            continue
        if tok == "--target":
            if scan + 1 >= total:
                return None
            explicit_targets.append(args[scan + 1])
            scan += 2
            continue
        if tok.startswith("--target="):
            explicit_targets.append(tok.split("=", 1)[1])
            scan += 1
            continue
        if tok in _CARGO_TEST_NON_DOCTEST_BOOL_FLAGS:
            has_non_doctest_target = True
            scan += 1
            continue
        if tok in _CARGO_TEST_NON_DOCTEST_OPT_VALUE_FLAGS:
            has_non_doctest_target = True
            if scan + 1 < total and not args[scan + 1].startswith("-"):
                scan += 2
            else:
                scan += 1
            continue
        if any(tok.startswith(f"{flag}=") for flag in _CARGO_TEST_NON_DOCTEST_OPT_VALUE_FLAGS):
            has_non_doctest_target = True
            scan += 1
            continue
        if tok in _CARGO_TEST_VALUE_FLAGS or tok == "-Z":
            if scan + 1 >= total:
                return None
            scan += 2
            continue
        scan += 1

    # 默认混合 `cargo test` 会在单测后继续调用 `rustdoc --test` 编译 doctest；仅显式无 doctest 目标允许提前放槽。
    if not has_non_doctest_target:
        return None

    if len(explicit_targets) > 1:
        return None

    env_target = (source.get("CARGO_BUILD_TARGET") or "").strip()
    has_explicit_target = bool(explicit_targets) or bool(env_target)
    target_triple: str | None
    if explicit_targets:
        target_triple = explicit_targets[0]
    else:
        target_triple = env_target or _default_host_cargo_target()

    runner_var = _cargo_runner_env_var(target_triple)
    if runner_var is None:
        return None

    script_path = TEST_RUNNER_HANDOFF_SCRIPT if runner_script is None else runner_script
    script_str = os.fspath(script_path)
    if any(ch.isspace() for ch in script_str):
        return None
    if not script_path.is_file() or not os.access(script_path, os.X_OK):
        return None

    resolved_cwd = Path(os.getcwd()) if cwd is None else Path(cwd)

    # `--config` 优先级高于环境变量，必须始终检查。
    for spec in cli_configs:
        has_runner, has_build_target = _inspect_cargo_cli_config_arg(spec, resolved_cwd)
        if has_runner or (not has_explicit_target and has_build_target):
            return None

    env_runner_raw = source.get(runner_var)
    has_env_runner = bool(env_runner_raw and env_runner_raw.strip())
    if has_env_runner:
        runner_ok, _resolved_exe, _extra_args = _parse_and_resolve_next_runner(
            env_runner_raw, cwd=resolved_cwd, runner_script=script_path
        )
        if not runner_ok:
            return None

    if not has_env_runner or not has_explicit_target:
        for cfg_path in _discover_cargo_config_files(resolved_cwd, source):
            has_runner, has_build_target = _inspect_cargo_config_file(cfg_path)
            if (not has_env_runner and has_runner) or (
                not has_explicit_target and has_build_target
            ):
                return None

    return runner_var


def _is_release_signal_ready(
    release_file: str,
    expected_token: str,
    *,
    expected_pid: int | None = None,
) -> bool:
    flags = (
        os.O_RDONLY
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    fd: int | None = None
    try:
        fd = os.open(release_file, flags)
        if not _is_safe_lock_fd(fd):
            return False
        raw = os.read(fd, 256)
    except OSError:
        return False
    finally:
        _close_quietly(fd)
    try:
        observed = raw.decode("ascii").strip()
    except UnicodeDecodeError:
        return False
    expected = f"{expected_token} {expected_pid}" if expected_pid is not None else expected_token
    return observed == expected


def _summarize_cargo_command(cmd: Sequence[str], *, tool: str = "cargo") -> str:
    tokens = [tool]
    idx = 1
    total = len(cmd)
    if idx < total:
        first = _sanitize_text(str(cmd[idx]))
        if _CARGO_TOOLCHAIN_RE.fullmatch(first):
            idx += 1
    while idx < total:
        arg = _sanitize_text(str(cmd[idx]))
        if arg == "--":
            return tool
        if arg.startswith("-"):
            step = _cargo_global_flag_step(cmd, idx)
            if step is None:
                return tool
            idx += step
            continue
        break
    if idx >= total:
        return tool

    subcmd = _sanitize_text(str(cmd[idx]))
    if not _CARGO_SUBCMD_RE.fullmatch(subcmd):
        return tool
    tokens.append(subcmd)
    idx += 1

    while idx < total:
        arg = _sanitize_text(str(cmd[idx]))
        if arg == "--":
            break
        if arg in {"-p", "--package"}:
            if idx + 1 < total:
                pkg = _sanitize_text(str(cmd[idx + 1]))
                if _CARGO_PKG_RE.fullmatch(pkg):
                    tokens.extend(["-p", pkg])
                    break
                idx += 2
                continue
        elif arg.startswith(("--package=", "-p=")):
            pkg = arg.split("=", 1)[1]
            if _CARGO_PKG_RE.fullmatch(pkg):
                tokens.extend(["-p", pkg])
                break
        idx += 1

    return " ".join(tokens)


def _summarize_lock_exec_command(cmd: Sequence[str]) -> str:
    exec_basename = _sanitize_basename(str(cmd[0])) or "unknown"
    resolved_tool = exec_basename
    subcmd_idx = 1

    if _is_shell_or_interpreter(exec_basename):
        idx = 1
        total = len(cmd)
        while idx < total:
            raw_arg = str(cmd[idx])
            normalized_arg = raw_arg.encode("utf-8", errors="ignore").decode("utf-8")
            if normalized_arg in _INTERPRETER_SAFE_BOOL_FLAGS:
                idx += 1
                continue
            if (
                normalized_arg
                and not normalized_arg.startswith("-")
                and "=" not in normalized_arg
                and "://" not in normalized_arg
                and normalized_arg.endswith((".sh", ".py"))
            ):
                script_name = _sanitize_basename(normalized_arg)
                if script_name.endswith((".sh", ".py")) and len(script_name) > 3:
                    resolved_tool = script_name
                    subcmd_idx = idx + 1
            break

    tokens = ["lock-exec", resolved_tool]
    if resolved_tool in _LOCK_EXEC_SUBCMD_TOOLS and subcmd_idx < len(cmd):
        candidate = _sanitize_text(str(cmd[subcmd_idx]))
        if candidate in _LOCK_EXEC_ALLOWED_SUBCMDS:
            tokens.append(candidate)
    return " ".join(tokens)


def summarize_command(
    cmd: Sequence[str] | None,
    *,
    max_len: int = MAX_CMD_SUMMARY_CHARS,
    lock_exec: bool = False,
) -> str:
    """严格白名单命令摘要，杜绝任意参数或凭据值进入锁元数据与 stderr。"""
    if not cmd:
        return ""
    exec_basename = _sanitize_basename(str(cmd[0]))
    if not lock_exec and exec_basename in _CARGO_TOOL_BASENAMES:
        tool = "nsh-cargo" if exec_basename == "nsh-cargo" else "cargo"
        summary = _summarize_cargo_command(cmd, tool=tool)
    else:
        summary = _summarize_lock_exec_command(cmd)
    return _truncate_summary(summary, max_len)


class LockPolicyDecision:
    __slots__ = ("use_lock", "reason", "diagnostic", "holder")

    def __init__(
        self,
        use_lock: bool,
        reason: str,
        diagnostic: str | None = None,
        holder: dict[str, object] | None = None,
    ) -> None:
        self.use_lock = use_lock
        self.reason = reason
        self.diagnostic = diagnostic
        self.holder = holder


def _is_falsy_env(value: str | None) -> bool:
    return (value or "").strip().lower() in {"0", "false", "no", "off"}


def _is_truthy_env(value: str | None) -> bool:
    return (value or "").strip().lower() in {"1", "true", "yes", "on"}


def slot_metadata_path(prefix: str, slot_index: int) -> str:
    return f"{prefix}.{slot_index}{SLOT_METADATA_SUFFIX}"


def ticket_queue_dir(prefix: str) -> str:
    return f"{prefix}{TICKET_QUEUE_SUFFIX}"


def _ensure_private_queue_dir(path: str) -> str:
    """创建或校验当前用户独占的 0700 非符号链接 FIFO 票据队列目录。"""
    try:
        os.mkdir(path, 0o700)
    except FileExistsError:
        pass
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode):
        raise OSError(errno.EPERM, f"unsafe ticket queue dir: {path}")
    if hasattr(os, "geteuid") and st.st_uid != os.geteuid():
        raise OSError(errno.EPERM, f"unsafe ticket queue dir owner: {path}")
    if os.name == "posix" and (stat.S_IMODE(st.st_mode) & 0o7077) != 0:
        raise OSError(errno.EPERM, f"unsafe ticket queue dir mode: {path}")
    if not os.access(path, os.R_OK | os.W_OK | os.X_OK):
        raise OSError(errno.EACCES, f"inaccessible ticket queue dir: {path}")
    return path


def _list_ticket_entries(tickets_dir: str) -> list[tuple[int, str]]:
    entries: list[tuple[int, str]] = []
    for name in os.listdir(tickets_dir):
        match = _TICKET_NAME_RE.fullmatch(name)
        if match is None:
            continue
        entries.append((int(match.group(1)), name))
    entries.sort()
    return entries


def _read_queue_seq(queue_fd: int) -> int:
    if not _is_safe_lock_fd(queue_fd):
        return 0
    try:
        if hasattr(os, "pread"):
            raw = os.pread(queue_fd, 64, 0)
        else:
            os.lseek(queue_fd, 0, os.SEEK_SET)
            raw = os.read(queue_fd, 64)
        value = int(raw.decode("ascii").strip())
        return value if value >= 0 else 0
    except (OSError, UnicodeDecodeError, ValueError):
        return 0


def _write_queue_seq(queue_fd: int, seq: int) -> None:
    if not _is_safe_lock_fd(queue_fd):
        return
    try:
        payload = f"{seq}\n".encode("ascii")
        if hasattr(os, "pwrite"):
            written = os.pwrite(queue_fd, payload, 0)
        else:
            os.lseek(queue_fd, 0, os.SEEK_SET)
            written = os.write(queue_fd, payload)
        if written == len(payload):
            os.ftruncate(queue_fd, written)
    except OSError:
        pass


def _release_fifo_ticket(ticket_fd: int | None, ticket_path: str | None) -> None:
    """在仍持有票据 flock 期间安全摘除自身票据目录项，随后解锁并关闭 FD。"""
    if ticket_fd is None:
        return
    if ticket_path is not None:
        try:
            fd_st = os.fstat(ticket_fd)
            path_st = os.lstat(ticket_path)
            if fd_st.st_ino == path_st.st_ino and _is_safe_private_stat(path_st):
                os.unlink(ticket_path)
        except OSError:
            pass
    try:
        if fcntl is not None:
            fcntl.flock(ticket_fd, fcntl.LOCK_UN)
    except OSError:
        pass
    _close_quietly(ticket_fd)


def _has_live_ticket_ahead(tickets_dir: str, my_seq: int, my_name: str) -> bool:
    """检查是否有序号更小的存活等待者；已退出或 SIGKILL 失锁的陈旧票据顺带自动清理。"""
    assert fcntl is not None
    open_flags = (
        os.O_RDWR
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    for other_seq, other_name in _list_ticket_entries(tickets_dir):
        if (other_seq, other_name) >= (my_seq, my_name):
            break
        other_path = os.path.join(tickets_dir, other_name)
        probe_fd: int | None = None
        locked = False
        try:
            probe_fd = os.open(other_path, open_flags)
            if not _is_safe_lock_fd(probe_fd):
                continue
            try:
                fcntl.flock(probe_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
            except OSError as exc:
                if exc.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
                    return True
                continue
            try:
                fd_st = os.fstat(probe_fd)
                path_st = os.lstat(other_path)
                if fd_st.st_ino == path_st.st_ino and _is_safe_private_stat(path_st):
                    os.unlink(other_path)
            except OSError:
                pass
        except FileNotFoundError:
            continue
        except OSError:
            continue
        finally:
            if probe_fd is not None:
                if locked:
                    try:
                        fcntl.flock(probe_fd, fcntl.LOCK_UN)
                    except OSError:
                        pass
                _close_quietly(probe_fd)
    return False


def _count_live_tickets(prefix: str) -> int:
    """只读统计票据队列中当前持有 flock 的存活等待者数量（不修改任何票据文件）。"""
    if fcntl is None or os.name != "posix":
        return 0
    qdir = ticket_queue_dir(prefix)
    try:
        st = os.lstat(qdir)
    except OSError:
        return 0
    if not stat.S_ISDIR(st.st_mode):
        return 0
    if hasattr(os, "geteuid") and st.st_uid != os.geteuid():
        return 0
    if (stat.S_IMODE(st.st_mode) & 0o7077) != 0:
        return 0
    try:
        entries = _list_ticket_entries(qdir)
    except OSError:
        return 0
    count = 0
    for _seq, name in entries:
        if _is_slot_locked(os.path.join(qdir, name)):
            count += 1
    return count


def _mint_fifo_ticket(
    queue_path: str,
    tickets_dir: str,
    *,
    poll_interval_s: float,
    sigs: list[int],
    check_abort: Callable[[list[int]], None],
    report_wait: Callable[[], None],
) -> tuple[int, int, str, str]:
    """在短持有的 queue 锁保护下分配严格单调 FIFO 票据，并在释放 queue 锁前先锁住自身票据 FD。"""
    assert fcntl is not None
    queue_fd: int | None = None
    queue_locked = False
    ticket_fd: int | None = None
    ticket_path: str | None = None
    mint_sleep_s = min(poll_interval_s, 0.01)
    try:
        queue_fd = _open_lock_fd(queue_path)
        while not queue_locked:
            check_abort(sigs)
            try:
                fcntl.flock(queue_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                queue_locked = True
            except OSError as exc:
                if exc.errno not in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
                    raise
                time.sleep(mint_sleep_s)
                check_abort(sigs)
                report_wait()

        _ensure_private_queue_dir(tickets_dir)
        entries = _list_ticket_entries(tickets_dir)
        max_existing = entries[-1][0] if entries else 0
        next_seq = max(_read_queue_seq(queue_fd), max_existing) + 1
        nonce = uuid.uuid4().hex[:12]
        ticket_name = f"{next_seq:020d}-{os.getpid()}-{nonce}.ticket"
        published_path = os.path.join(tickets_dir, ticket_name)
        # 先在 0700 目录内以扫描器忽略的临时名创建并持有 flock，再原子重命名发布，
        # 防止并发 `--status` 探测抢锁未发布票据导致等待者降级为无锁执行。
        tmp_path = os.path.join(tickets_dir, f".tmp-{os.getpid()}-{nonce}.ticket.part")
        flags = (
            os.O_CREAT
            | os.O_EXCL
            | os.O_RDWR
            | getattr(os, "O_CLOEXEC", 0)
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_NONBLOCK", 0)
        )
        ticket_fd = os.open(tmp_path, flags, 0o600)
        ticket_path = tmp_path
        os.set_inheritable(ticket_fd, False)
        if not _is_safe_lock_fd(ticket_fd):
            raise OSError(errno.EPERM, f"unsafe ticket file: {tmp_path}")
        fcntl.flock(ticket_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.rename(tmp_path, published_path)
        ticket_path = published_path
        _write_queue_seq(queue_fd, next_seq)
        result = (ticket_fd, next_seq, ticket_name, published_path)
        ticket_fd = None
        ticket_path = None
        return result
    except BaseException:
        _release_fifo_ticket(ticket_fd, ticket_path)
        raise
    finally:
        if queue_fd is not None:
            if queue_locked:
                try:
                    fcntl.flock(queue_fd, fcntl.LOCK_UN)
                except OSError:
                    pass
            _close_quietly(queue_fd)


def _derive_worktree_name(resolved_cwd: Path) -> str:
    try:
        current = resolved_cwd.resolve()
    except OSError:
        current = resolved_cwd
    candidates = (current, *current.parents)
    for ancestor in candidates:
        try:
            if (ancestor / ".git").exists():
                return _sanitize_text(ancestor.name)
        except OSError:
            continue
    for ancestor in candidates:
        try:
            if (ancestor / "scripts" / "local-cargo.py").is_file():
                return _sanitize_text(ancestor.name)
        except OSError:
            continue
    return _sanitize_text(current.name)


def build_slot_metadata(
    cmd: Sequence[str] | None = None,
    *,
    lock_exec: bool = False,
    now: float | None = None,
    cwd: Path | None = None,
    slot: int | None = None,
    child_pgid: int | None = None,
) -> dict[str, object]:
    now_epoch = time.time() if now is None else now
    try:
        resolved_cwd = Path.cwd() if cwd is None else cwd
        cwd_text = _sanitize_text(str(resolved_cwd))
        worktree = _derive_worktree_name(resolved_cwd)
    except OSError:
        cwd_text = ""
        worktree = ""
    pgid = os.getpgrp() if hasattr(os, "getpgrp") else os.getpid()
    metadata: dict[str, object] = {
        "pid": os.getpid(),
        "pgid": pgid,
        "ppid": os.getppid(),
        "cwd": cwd_text,
        "worktree": worktree,
        "started_at": round(now_epoch, 3),
        "started_at_iso": datetime.fromtimestamp(now_epoch, tz=timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        ),
        "cmd": summarize_command(cmd, lock_exec=lock_exec),
    }
    if slot is not None:
        metadata["slot"] = slot
    if child_pgid is not None:
        metadata["child_pgid"] = child_pgid
    return metadata


def _is_safe_private_stat(st: os.stat_result) -> bool:
    """校验文件元数据：必须为当前用户私有、单链接的普通文件。"""
    if not stat.S_ISREG(st.st_mode):
        return False
    if hasattr(os, "geteuid") and st.st_uid != os.geteuid():
        return False
    if os.name == "posix" and (stat.S_IMODE(st.st_mode) & 0o7077) != 0:
        return False
    if st.st_nlink != 1:
        return False
    return True


def _is_safe_lock_fd(fd: int) -> bool:
    """校验已打开的锁/元数据 FD：必须为当前用户私有、单链接的普通文件。"""
    try:
        st = os.fstat(fd)
    except OSError:
        return False
    return _is_safe_private_stat(st)


def _write_slot_metadata(fd: int, metadata: Mapping[str, object]) -> None:
    if not _is_safe_lock_fd(fd):
        return
    try:
        payload = (json.dumps(metadata, ensure_ascii=True, separators=(",", ":")) + "\n").encode(
            "ascii", errors="backslashreplace"
        )
        view = memoryview(payload)
        written = 0
        if hasattr(os, "pwrite"):
            while written < len(view):
                n = os.pwrite(fd, view[written:], written)
                if n <= 0:
                    break
                written += n
        else:
            os.lseek(fd, 0, os.SEEK_SET)
            while written < len(view):
                n = os.write(fd, view[written:])
                if n <= 0:
                    break
                written += n
        if written == len(view):
            os.ftruncate(fd, written)
    except (OSError, TypeError, ValueError):
        pass


def _clear_slot_metadata(fd: int) -> None:
    if not _is_safe_lock_fd(fd):
        return
    try:
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, os.SEEK_SET)
    except OSError:
        pass


def _is_safe_sidecar_target(path: str) -> bool:
    """校验待原子替换的 sidecar 目标：不存在，或为当前用户私有、单链接的普通文件。"""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return True
    except OSError:
        return False
    return _is_safe_private_stat(st)


def _write_slot_sidecar_metadata(path: str, metadata: Mapping[str, object]) -> None:
    if not _is_safe_sidecar_target(path):
        return
    try:
        payload = (json.dumps(metadata, ensure_ascii=True, separators=(",", ":")) + "\n").encode(
            "ascii", errors="backslashreplace"
        )
    except (TypeError, ValueError):
        return

    tmp_path = f"{path}.{os.getpid()}.{uuid.uuid4().hex}.tmp"
    flags = (
        os.O_CREAT
        | os.O_EXCL
        | os.O_WRONLY
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
    )
    fd: int | None = None
    replaced = False
    try:
        fd = os.open(tmp_path, flags, 0o600)
        os.set_inheritable(fd, False)
        if not _is_safe_lock_fd(fd):
            return
        view = memoryview(payload)
        written = 0
        while written < len(view):
            n = os.write(fd, view[written:])
            if n <= 0:
                return
            written += n
        _close_quietly(fd)
        fd = None
        if not _is_safe_sidecar_target(path):
            return
        os.replace(tmp_path, path)
        replaced = True
    except OSError:
        pass
    finally:
        _close_quietly(fd)
        if not replaced:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _clear_slot_sidecar_metadata(path: str) -> None:
    """安全解除已发布 sidecar 的目录项链接；绝不先截断其 inode，避免并发读端在已打开 fd 上读到 0 字节。"""
    try:
        st = os.lstat(path)
    except OSError:
        return
    if not _is_safe_private_stat(st):
        return
    try:
        os.unlink(path)
    except OSError:
        pass


def _read_metadata_file(path: str) -> dict[str, object] | None:
    flags = (
        os.O_RDONLY
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    fd: int | None = None
    try:
        fd = os.open(path, flags)
        if not _is_safe_lock_fd(fd):
            return None
        raw = os.read(fd, 4096)
    except OSError:
        return None
    finally:
        _close_quietly(fd)
    if not raw:
        return None
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def read_slot_metadata(path: str) -> dict[str, object] | None:
    if not path.endswith(SLOT_METADATA_SUFFIX):
        sidecar = _read_metadata_file(f"{path}{SLOT_METADATA_SUFFIX}")
        if sidecar is not None:
            return sidecar
    return _read_metadata_file(path)


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _read_ppid(pid: int) -> int | None:
    if pid <= 1:
        return None
    proc_stat = Path(f"/proc/{pid}/stat")
    if proc_stat.is_file():
        try:
            raw = proc_stat.read_text(encoding="utf-8", errors="replace")
            rparen = raw.rfind(")")
            if rparen != -1:
                fields = raw[rparen + 2 :].split()
                if len(fields) >= 2:
                    return int(fields[1])
        except (OSError, ValueError):
            pass
    if os.name == "posix":
        try:
            res = subprocess.run(
                ["ps", "-o", "ppid=", "-p", str(pid)],
                capture_output=True,
                text=True,
                timeout=2.0,
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                return int(res.stdout.strip())
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return None
    return None


def _is_ancestor_pid(candidate_pid: int, *, current_pid: int | None = None) -> bool:
    if candidate_pid <= 1:
        return False
    pid = os.getpid() if current_pid is None else current_pid
    if pid == candidate_pid:
        return True
    if current_pid is None and os.getppid() == candidate_pid:
        return True
    visited: set[int] = set()
    cur = os.getppid() if current_pid is None else pid
    for _ in range(64):
        if cur <= 1 or cur in visited:
            return False
        if cur == candidate_pid:
            return True
        visited.add(cur)
        parent = _read_ppid(cur)
        if parent is None or parent == cur:
            return False
        cur = parent
    return False


def _is_slot_locked(path: str) -> bool:
    if fcntl is None:
        return False
    flags = (
        os.O_RDWR
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    fd: int | None = None
    try:
        fd = os.open(path, flags)
        if not _is_safe_lock_fd(fd):
            return False
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
                return True
            return False
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        return False
    except OSError:
        return False
    finally:
        _close_quietly(fd)


def verify_reentrant_lock_token(
    env: Mapping[str, str] | None = None,
) -> dict[str, object] | None:
    """校验重入父锁令牌：要求目标槽位当前确实持有内核 flock，且持有者与当前进程同 PGID 或为其存活祖先。"""
    if fcntl is None or os.name != "posix":
        return None
    source = os.environ if env is None else env
    raw_pgid = (source.get(LOCK_HELD_PGID_ENV) or "").strip()
    if not raw_pgid:
        return None
    try:
        token_pgid = int(raw_pgid)
    except ValueError:
        return None
    if token_pgid <= 0:
        return None

    token_pid: int | None = None
    raw_pid = (source.get(LOCK_HELD_PID_ENV) or "").strip()
    if raw_pid:
        try:
            token_pid = int(raw_pid)
        except ValueError:
            return None
        if token_pid <= 0:
            return None

    slots = parse_build_slots(source)
    prefix = build_lock_prefix(source)
    hint_slot: int | None = None
    raw_slot = (source.get(LOCK_HELD_SLOT_ENV) or "").strip()
    if raw_slot:
        try:
            parsed_slot = int(raw_slot)
            if parsed_slot >= 0:
                hint_slot = parsed_slot
        except ValueError:
            hint_slot = None

    total_slots = max(slots, (hint_slot + 1) if hint_slot is not None else 0)
    candidate_indices = list(range(total_slots))
    if hint_slot is not None and hint_slot in candidate_indices:
        candidate_indices.remove(hint_slot)
        candidate_indices.insert(0, hint_slot)

    my_pgid = os.getpgrp() if hasattr(os, "getpgrp") else os.getpid()
    for idx in candidate_indices:
        lock_path = f"{prefix}.{idx}"
        if not _is_slot_locked(lock_path):
            continue
        meta = _read_metadata_file(slot_metadata_path(prefix, idx)) or _read_metadata_file(
            lock_path
        )
        if not meta:
            continue
        meta_pgid = meta.get("pgid")
        holder_pid = meta.get("pid")
        if meta_pgid != token_pgid or not isinstance(holder_pid, int) or holder_pid <= 1:
            continue
        if token_pid is not None and holder_pid != token_pid:
            continue
        if not _pid_alive(holder_pid):
            continue
        child_pgid = meta.get("child_pgid")
        if (
            my_pgid == token_pgid
            or (isinstance(child_pgid, int) and my_pgid == child_pgid)
            or _is_ancestor_pid(holder_pid)
        ):
            return {
                "slot": idx,
                "pid": holder_pid,
                "pgid": token_pgid,
                "metadata": meta,
            }
    return None


def inspect_lock_slots(
    env: Mapping[str, str] | None = None,
    *,
    now: float | None = None,
) -> dict[str, object]:
    """检查全局编译锁各槽位的活跃持有者与陈旧元数据（如 SIGKILL 残留）。"""
    source = os.environ if env is None else env
    slots = parse_build_slots(source)
    prefix = build_lock_prefix(source)
    current_now = time.time() if now is None else now
    slot_states: list[dict[str, object]] = []
    active_count = 0
    stale_count = 0

    for idx in range(slots):
        lock_path = f"{prefix}.{idx}"
        meta_path = slot_metadata_path(prefix, idx)
        locked = _is_slot_locked(lock_path)
        meta = _read_metadata_file(meta_path) or _read_metadata_file(lock_path)
        holder_alive: bool | None = None
        pgid_alive: bool | None = None
        elapsed_s: float | None = None
        if meta is not None:
            pid = meta.get("pid")
            pgid = meta.get("pgid")
            started_at = meta.get("started_at")
            if isinstance(pid, int):
                holder_alive = _pid_alive(pid)
            if isinstance(pgid, int):
                pgid_alive = _pgid_has_members(pgid)
            if isinstance(started_at, (int, float)):
                elapsed_s = round(max(0.0, current_now - float(started_at)), 3)
        if locked:
            state = "held"
            stale = False
            active_count += 1
        elif meta is not None:
            state = "stale_metadata"
            stale = True
            stale_count += 1
        else:
            state = "free"
            stale = False
        slot_states.append(
            {
                "slot": idx,
                "lock_path": lock_path,
                "meta_path": meta_path,
                "state": state,
                "locked": locked,
                "stale": stale,
                "holder_alive": holder_alive,
                "pgid_alive": pgid_alive,
                "elapsed_s": elapsed_s,
                "metadata": meta,
            }
        )

    return {
        "prefix": prefix,
        "slots": slots,
        "queue_locked": _is_slot_locked(f"{prefix}.queue"),
        "queued_waiters": _count_live_tickets(prefix),
        "active_count": active_count,
        "stale_count": stale_count,
        "slot_states": slot_states,
    }


def format_lock_status(status: Mapping[str, object]) -> str:
    lines = [
        f"local-cargo lock status: prefix={status['prefix']} slots={status['slots']} "
        f"active={status['active_count']} stale={status['stale_count']} "
        f"queue_locked={status['queue_locked']} queued={status.get('queued_waiters', 0)}"
    ]
    for entry in status.get("slot_states", []):
        if not isinstance(entry, Mapping):
            continue
        idx = entry.get("slot", "?")
        state = str(entry.get("state") or "unknown").upper()
        meta = entry.get("metadata")
        if not isinstance(meta, Mapping):
            lines.append(f"  slot {idx}: {state}")
            continue
        elapsed = entry.get("elapsed_s")
        elapsed_str = f"{float(elapsed):.1f}s" if isinstance(elapsed, (int, float)) else "?"
        cwd = _sanitize_text(str(meta.get("cwd") or meta.get("worktree") or "")) or "?"
        cmd = _sanitize_text(str(meta.get("cmd") or "")) or "?"
        extra = ""
        if entry.get("stale"):
            extra = (
                f" (STALE: lock not held, holder_alive={entry.get('holder_alive')}, "
                f"pgid_alive={entry.get('pgid_alive')})"
            )
        lines.append(
            f"  slot {idx}: {state} pid={meta.get('pid', '?')} pgid={meta.get('pgid', '?')} "
            f"ppid={meta.get('ppid', '?')} cwd={cwd} elapsed={elapsed_str} cmd={cmd!r}{extra}"
        )
    return "\n".join(lines)


def _format_active_holders(
    prefix: str, slots: int, *, now: float | None = None
) -> tuple[str, bool]:
    current_now = time.time() if now is None else now
    parts: list[str] = []
    has_any_metadata = False
    for idx in range(slots):
        meta = read_slot_metadata(f"{prefix}.{idx}")
        if meta is None:
            parts.append(f"slot {idx}: busy (no metadata)")
            continue
        has_any_metadata = True
        started_at = meta.get("started_at")
        if isinstance(started_at, (int, float)):
            elapsed_str = f"{max(0.0, current_now - float(started_at)):.1f}s"
        else:
            elapsed_str = "?"
        worktree = _sanitize_text(str(meta.get("worktree") or "")) or "?"
        cmd = _sanitize_text(str(meta.get("cmd") or "")) or "?"
        parts.append(
            f"slot {idx}: pid={meta.get('pid', '?')} pgid={meta.get('pgid', '?')} "
            f"ppid={meta.get('ppid', '?')} worktree={worktree} elapsed={elapsed_str} "
            f"cmd={cmd!r}"
        )
    return "; ".join(parts), has_any_metadata


def _is_parent_lost(initial_ppid: int) -> bool:
    return os.name == "posix" and initial_ppid > 1 and os.getppid() != initial_ppid


def _signal_name(signum: int) -> str:
    try:
        return signal.Signals(signum).name
    except ValueError:
        return f"signal {signum}"


def _managed_signals() -> tuple[int, ...]:
    sigs: list[int] = []
    for name in ("SIGINT", "SIGTERM", "SIGHUP"):
        sig = getattr(signal, name, None)
        if sig is not None:
            sigs.append(sig)
    return tuple(sigs)


@contextmanager
def _install_signal_recorder(
    existing: list[int] | None = None,
) -> Iterator[list[int]]:
    if existing is not None:
        yield existing
        return
    received: list[int] = []
    previous_handlers: dict[int, object] = {}

    def _record(signum: int, _frame: object) -> None:
        received.append(signum)

    for sig in _managed_signals():
        try:
            previous_handlers[sig] = signal.signal(sig, _record)
        except (ValueError, OSError):
            pass
    try:
        yield received
    finally:
        for sig, handler in previous_handlers.items():
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass


def evaluate_build_lock_policy(
    env: Mapping[str, str] | None = None,
) -> LockPolicyDecision:
    """判定是否启用全局构建锁：禁止未授权 AREAL_BUILD_LOCK=0 踩踏，仅放行已验重入父锁令牌、显式单测开关或远端 CI。"""
    if fcntl is None:
        return LockPolicyDecision(False, "unsupported_platform")
    source = os.environ if env is None else env

    reentrant = verify_reentrant_lock_token(source)
    if reentrant is not None:
        return LockPolicyDecision(
            use_lock=False,
            reason="reentrant",
            diagnostic=(
                f"local-cargo: reusing parent build slot {reentrant['slot']} "
                f"(holder pid={reentrant['pid']} pgid={reentrant['pgid']}) "
                f"via verified re-entrant lock token"
            ),
            holder=reentrant,
        )

    explicit = (source.get("AREAL_BUILD_LOCK") or "").strip()
    if _is_truthy_env(explicit):
        return LockPolicyDecision(True, "explicit_enable")
    if _is_falsy_env(explicit):
        if _is_truthy_env(source.get(LOCK_TEST_BYPASS_ENV)):
            return LockPolicyDecision(False, "test_bypass")
        return LockPolicyDecision(
            use_lock=True,
            reason="unauthorized_bypass_denied",
            diagnostic=(
                "local-cargo: ignoring unauthorized AREAL_BUILD_LOCK=0 "
                f"(requires verified {LOCK_HELD_PGID_ENV} parent lock token or "
                f"{LOCK_TEST_BYPASS_ENV}=1); acquiring build slot"
            ),
        )

    # 与 desktop-schemas.py 的 in_ci() 一致：仅把 CI=true / GITHUB_ACTIONS=true 视为远端 CI，
    # 避免误跳过本地 smoke.sh 为关闭彩色输出设置的 CI=1。
    if any((source.get(key) or "").strip().lower() == "true" for key in ("CI", "GITHUB_ACTIONS")):
        return LockPolicyDecision(False, "ci")

    if source.get(LOCK_HELD_ENV) == "1" or (source.get(LOCK_HELD_PGID_ENV) or "").strip():
        return LockPolicyDecision(
            use_lock=True,
            reason="unverified_reentrant_token",
            diagnostic=(
                "local-cargo: ignoring unverified re-entrant lock token "
                "(no matching live ancestor/PGID holding an active build slot); "
                "acquiring build slot"
            ),
        )

    return LockPolicyDecision(True, "default")


def should_use_build_lock(env: Mapping[str, str] | None = None) -> bool:
    """仅在本地非嵌套 POSIX 环境下启用构建槽位信号量；CI=true 与合法重入/单测开关跳过。"""
    return evaluate_build_lock_policy(env).use_lock


def _open_lock_fd(path: str) -> int:
    flags = (
        os.O_CREAT
        | os.O_RDWR
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    fd = os.open(path, flags, 0o600)
    try:
        os.set_inheritable(fd, False)
        if not _is_safe_lock_fd(fd):
            raise OSError(errno.EPERM, f"unsafe lock file: {path}")
    except BaseException:
        _close_quietly(fd)
        raise
    return fd


def _close_quietly(fd: int | None) -> None:
    if fd is None:
        return
    try:
        os.close(fd)
    except OSError:
        pass


@contextmanager
def _acquire_build_slot_handle(
    env: Mapping[str, str] | None = None,
    *,
    poll_interval_s: float = 0.05,
    cmd: Sequence[str] | None = None,
    lock_exec: bool = False,
    initial_ppid: int | None = None,
    received_signals: list[int] | None = None,
    wait_report_interval_s: float = DEFAULT_WAIT_REPORT_INTERVAL_SECS,
    emit_policy_diagnostic: bool = True,
) -> Iterator[tuple[int | None, Callable[[int], None], Callable[[], None]]]:
    """严格 FIFO 票据排队 + N 槽 flock 信号量：按到达顺序逐一进槽，支持编译阶段提前释放与 SIGKILL/退出自动回收。"""
    decision = evaluate_build_lock_policy(env)
    if emit_policy_diagnostic and decision.diagnostic:
        _write_stderr(decision.diagnostic)
    if not decision.use_lock:
        yield None, lambda _pgid: None, lambda: None
        return
    assert fcntl is not None
    slots = parse_build_slots(env)
    prefix = build_lock_prefix(env)
    queue_path = f"{prefix}.queue"
    tickets_dir = ticket_queue_dir(prefix)
    tracked_ppid = os.getppid() if initial_ppid is None else initial_ppid
    ticket_fd: int | None = None
    ticket_path: str | None = None
    slot_fd: int | None = None
    slot_index: int | None = None
    sidecar_path: str | None = None
    slot_metadata: dict[str, object] | None = None
    unavailable_message: str | None = None
    wait_started = time.monotonic()
    first_wait_logged = False
    last_wait_log = 0.0

    def _maybe_report_wait() -> None:
        nonlocal first_wait_logged, last_wait_log
        now_mono = time.monotonic()
        waited_s = now_mono - wait_started
        if first_wait_logged and (now_mono - last_wait_log) < wait_report_interval_s:
            return
        summary, has_meta = _format_active_holders(prefix, slots)
        if not first_wait_logged and not has_meta and waited_s < 0.2:
            return
        _write_stderr(
            f"local-cargo: waiting for build slot (waited {waited_s:.1f}s, slots={slots}): "
            f"{summary}"
        )
        first_wait_logged = True
        last_wait_log = now_mono

    def _check_wait_abort(sigs: list[int]) -> None:
        if sigs:
            sig = sigs[0]
            raise _SlotWaitAborted(
                128 + sig,
                f"local-cargo: received {_signal_name(sig)} while waiting for build slot; aborting",
            )
        if _is_parent_lost(tracked_ppid):
            raise _SlotWaitAborted(
                ORPHAN_EXIT_CODE,
                f"local-cargo: invoking parent pid={tracked_ppid} exited "
                f"(reparented to ppid={os.getppid()}) while waiting for build slot; aborting",
            )

    def _update_child_pgid(child_pgid: int) -> None:
        if slot_fd is None or slot_metadata is None:
            return
        slot_metadata["child_pgid"] = child_pgid
        _write_slot_metadata(slot_fd, slot_metadata)
        if sidecar_path is not None:
            _write_slot_sidecar_metadata(sidecar_path, slot_metadata)

    def _release_slot() -> None:
        nonlocal slot_fd, slot_index, sidecar_path, slot_metadata
        if slot_fd is None:
            return
        fd_to_close = slot_fd
        sidecar_to_clear = sidecar_path
        slot_fd = None
        slot_index = None
        sidecar_path = None
        slot_metadata = None
        _clear_slot_metadata(fd_to_close)
        if sidecar_to_clear is not None:
            _clear_slot_sidecar_metadata(sidecar_to_clear)
        try:
            fcntl.flock(fd_to_close, fcntl.LOCK_UN)
        except OSError:
            pass
        _close_quietly(fd_to_close)

    try:
        with _install_signal_recorder(received_signals) as sigs:
            try:
                ticket_fd, ticket_seq, ticket_name, ticket_path = _mint_fifo_ticket(
                    queue_path,
                    tickets_dir,
                    poll_interval_s=poll_interval_s,
                    sigs=sigs,
                    check_abort=_check_wait_abort,
                    report_wait=_maybe_report_wait,
                )

                while slot_fd is None:
                    _check_wait_abort(sigs)
                    if _has_live_ticket_ahead(tickets_dir, ticket_seq, ticket_name):
                        time.sleep(poll_interval_s)
                        _check_wait_abort(sigs)
                        _maybe_report_wait()
                        continue
                    for idx in range(slots):
                        candidate_fd = _open_lock_fd(f"{prefix}.{idx}")
                        try:
                            fcntl.flock(candidate_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except OSError as exc:
                            _close_quietly(candidate_fd)
                            if exc.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
                                continue
                            raise
                        slot_fd = candidate_fd
                        slot_index = idx
                        sidecar_path = slot_metadata_path(prefix, idx)
                        slot_metadata = build_slot_metadata(cmd, lock_exec=lock_exec, slot=idx)
                        _write_slot_metadata(slot_fd, slot_metadata)
                        _write_slot_sidecar_metadata(sidecar_path, slot_metadata)
                        break
                    if slot_fd is None:
                        time.sleep(poll_interval_s)
                        _check_wait_abort(sigs)
                        _maybe_report_wait()
            except OSError as exc:
                unavailable_message = (
                    f"local-cargo: build semaphore unavailable ({exc}); continuing unlocked"
                )
                _close_quietly(slot_fd)
                slot_fd = None
                slot_index = None
                sidecar_path = None
                slot_metadata = None
            finally:
                _release_fifo_ticket(ticket_fd, ticket_path)
                ticket_fd = None
                ticket_path = None
            if unavailable_message:
                _write_stderr(unavailable_message)
        yield slot_index, _update_child_pgid, _release_slot
    finally:
        _release_slot()


@contextmanager
def acquire_build_slot(
    env: Mapping[str, str] | None = None,
    *,
    poll_interval_s: float = 0.05,
    cmd: Sequence[str] | None = None,
    lock_exec: bool = False,
    initial_ppid: int | None = None,
    received_signals: list[int] | None = None,
    wait_report_interval_s: float = DEFAULT_WAIT_REPORT_INTERVAL_SECS,
) -> Iterator[int | None]:
    with _acquire_build_slot_handle(
        env,
        poll_interval_s=poll_interval_s,
        cmd=cmd,
        lock_exec=lock_exec,
        initial_ppid=initial_ppid,
        received_signals=received_signals,
        wait_report_interval_s=wait_report_interval_s,
    ) as (slot_index, _update_child_pgid, _release_slot):
        yield slot_index


def _pgid_has_members(pgid: int) -> bool:
    if os.name != "posix":
        return False
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _terminate_process_group(
    proc: subprocess.Popen[bytes] | subprocess.Popen[str], grace_s: float
) -> None:
    if os.name != "posix":
        if proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
            try:
                proc.wait(timeout=grace_s)
                return
            except subprocess.TimeoutExpired:
                pass
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass
        return

    pgid = proc.pid
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    except PermissionError:
        try:
            proc.terminate()
        except OSError:
            pass

    deadline = time.monotonic() + max(0.0, grace_s)
    while True:
        if proc.poll() is not None and not _pgid_has_members(pgid):
            return
        if time.monotonic() >= deadline:
            break
        time.sleep(0.02)

    if proc.poll() is None or _pgid_has_members(pgid):
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            try:
                proc.kill()
            except OSError:
                pass

    try:
        proc.wait(timeout=5.0)
    except subprocess.TimeoutExpired:
        pass

    settle_deadline = time.monotonic() + 0.5
    while _pgid_has_members(pgid) and time.monotonic() < settle_deadline:
        time.sleep(0.02)


def _run_with_forwarded_signals(
    cmd: list[str],
    env: dict[str, str],
    *,
    lock_exec: bool = False,
    initial_ppid: int | None = None,
    received_signals: list[int] | None = None,
    poll_interval_s: float = 0.05,
    on_child_started: Callable[[int], None] | None = None,
    release_signal: tuple[str, str] | None = None,
    on_release_signal: Callable[[], None] | None = None,
) -> tuple[int, str | None]:
    """父进程持有非继承 flock FD，在独立进程组运行子进程，并在信号/父进程丢失/超时时整组回收。

    返回 (returncode, teardown_message)，由调用方在释放 flock 与清理元数据后再写 stderr。
    """
    tracked_ppid = os.getppid() if initial_ppid is None else initial_ppid
    timeout_s = parse_build_lock_timeout(env)
    grace_s = parse_teardown_grace_secs(env)
    cmd_summary = summarize_command(cmd, lock_exec=lock_exec)
    slot_released_early = False

    with _install_signal_recorder(received_signals) as sigs:
        if sigs:
            sig = sigs[0]
            return (
                128 + sig,
                f"local-cargo: received {_signal_name(sig)} before starting cmd={cmd_summary!r}; aborting",
            )
        if _is_parent_lost(tracked_ppid):
            return (
                ORPHAN_EXIT_CODE,
                f"local-cargo: invoking parent pid={tracked_ppid} exited "
                f"(reparented to ppid={os.getppid()}) before starting cmd={cmd_summary!r}; aborting",
            )

        launch_cmd = cmd
        if release_signal is not None and os.name == "posix":
            # 在 exec 外层 cargo 之前原子导出自身 PID，使交接信号严格绑定外层 cargo 进程身份。
            launch_cmd = [
                "/bin/sh",
                "-c",
                f'export {LOCK_CARGO_PID_ENV}="$$"; exec "$@"',
                "areal-cargo-exec",
                *cmd,
            ]
        popen_kwargs: dict[str, object] = {"env": env}
        if os.name == "posix":
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen(launch_cmd, **popen_kwargs)
        if on_child_started is not None:
            on_child_started(proc.pid)
        started = time.monotonic()
        deadline = None if timeout_s is None else (started + timeout_s)

        try:
            while True:
                returncode = proc.poll()
                now = time.monotonic()

                if (
                    not slot_released_early
                    and release_signal is not None
                    and on_release_signal is not None
                    and _is_release_signal_ready(
                        release_signal[0], release_signal[1], expected_pid=proc.pid
                    )
                ):
                    on_release_signal()
                    slot_released_early = True

                if sigs:
                    sig = sigs[0]
                    _terminate_process_group(proc, grace_s=grace_s)
                    return (
                        128 + sig,
                        f"local-cargo: received {_signal_name(sig)}; terminating process group "
                        f"{proc.pid} for cmd={cmd_summary!r}",
                    )

                if _is_parent_lost(tracked_ppid):
                    elapsed = now - started
                    _terminate_process_group(proc, grace_s=grace_s)
                    return (
                        ORPHAN_EXIT_CODE,
                        f"local-cargo: invoking parent pid={tracked_ppid} exited "
                        f"(reparented to ppid={os.getppid()}); terminating orphaned process group "
                        f"{proc.pid} after {elapsed:.1f}s for cmd={cmd_summary!r}",
                    )

                if returncode is not None:
                    if _pgid_has_members(proc.pid):
                        _terminate_process_group(proc, grace_s=grace_s)
                    return (128 + (-returncode) if returncode < 0 else returncode), None

                if deadline is not None and now >= deadline:
                    elapsed = now - started
                    _terminate_process_group(proc, grace_s=grace_s)
                    return (
                        TIMEOUT_EXIT_CODE,
                        f"local-cargo: build timed out after {elapsed:.1f}s (limit {timeout_s:g}s; "
                        f"set AREAL_BUILD_LOCK_TIMEOUT_SECS=0 to disable); terminating process group "
                        f"{proc.pid} for cmd={cmd_summary!r}",
                    )

                wait_s = poll_interval_s
                if deadline is not None:
                    remaining = deadline - now
                    if remaining <= 0.0:
                        continue
                    wait_s = min(wait_s, remaining)
                try:
                    proc.wait(timeout=wait_s)
                except subprocess.TimeoutExpired:
                    pass
                except KeyboardInterrupt:
                    sigs.append(signal.SIGINT)
        finally:
            if proc.poll() is None or _pgid_has_members(proc.pid):
                _terminate_process_group(proc, grace_s=grace_s)


def _is_cargo_shim_dir(directory: Path, excluded_dirs: set[Path]) -> bool:
    try:
        resolved = directory.resolve()
    except OSError:
        return False
    if resolved in excluded_dirs:
        return True
    if resolved.name == "cargo-shim" and (resolved.parent / "local-cargo.py").is_file():
        return True
    return False


def resolve_real_cargo(env: Mapping[str, str] | None = None) -> str | None:
    """解析 PATH 上首个非 cargo-shim 的真实 cargo 可执行文件，防止经 shim 调用时自递归。"""
    source = os.environ if env is None else env
    excluded_dirs: set[Path] = set()
    for raw_dir in (ROOT / "scripts" / "cargo-shim", source.get(CARGO_SHIM_DIR_ENV)):
        if not raw_dir:
            continue
        try:
            excluded_dirs.add(Path(raw_dir).resolve())
        except OSError:
            continue

    path_env = source.get("PATH")
    if not path_env:
        return None
    exe_names = ("cargo.exe", "cargo") if os.name == "nt" else ("cargo",)
    for raw_entry in path_env.split(os.pathsep):
        if not raw_entry:
            if os.name == "nt":
                continue
            raw_entry = "."
        entry_dir = Path(raw_entry)
        if _is_cargo_shim_dir(entry_dir, excluded_dirs):
            continue
        for exe_name in exe_names:
            candidate = entry_dir / exe_name
            if not candidate.is_file() or not os.access(candidate, os.X_OK):
                continue
            try:
                resolved_parent = candidate.resolve().parent
            except OSError:
                continue
            if _is_cargo_shim_dir(resolved_parent, excluded_dirs):
                continue
            # 返回绝对路径且不解引用 rustup 代理符号链接或词法折叠 symlink/..，避免 Path(".") / "cargo" 退化为裸 "cargo" 触发 PATH 重搜自递归。
            candidate_path = os.fspath(candidate)
            return (
                candidate_path
                if os.path.isabs(candidate_path)
                else os.path.join(os.getcwd(), candidate_path)
            )
    return None


def _run_locked_command(
    cmd: list[str],
    *,
    lock_exec: bool = False,
    emit_policy_diagnostic: bool = True,
) -> int:
    initial_ppid = os.getppid()
    teardown_message: str | None = None
    with _install_signal_recorder() as received_signals:
        try:
            with _acquire_build_slot_handle(
                os.environ,
                cmd=cmd,
                lock_exec=lock_exec,
                initial_ppid=initial_ppid,
                received_signals=received_signals,
                emit_policy_diagnostic=emit_policy_diagnostic,
            ) as (slot_index, update_child_pgid, release_slot):
                holder_pgid = os.getpgrp() if hasattr(os, "getpgrp") else os.getpid()
                child_env = {
                    **os.environ,
                    LOCK_HELD_ENV: "1",
                    LOCK_HELD_PGID_ENV: str(holder_pgid),
                    LOCK_HELD_PID_ENV: str(os.getpid()),
                }
                child_env.pop(CARGO_SHIM_ACTIVE_ENV, None)
                _strip_handoff_env_and_restore_runner(child_env)
                if slot_index is not None:
                    child_env[LOCK_HELD_SLOT_ENV] = str(slot_index)

                handoff_dir: str | None = None
                release_signal: tuple[str, str] | None = None
                caller_cwd = Path(os.getcwd())
                runner_var = (
                    resolve_test_compile_handoff_runner_env(
                        cmd, lock_exec=lock_exec, env=child_env, cwd=caller_cwd
                    )
                    if slot_index is not None
                    else None
                )
                if runner_var is not None:
                    orig_runner_present = runner_var in child_env
                    orig_runner_raw = child_env.get(runner_var)
                    runner_ok, next_runner_exe, next_runner_args = _parse_and_resolve_next_runner(
                        orig_runner_raw,
                        cwd=caller_cwd,
                        runner_script=TEST_RUNNER_HANDOFF_SCRIPT,
                    )
                    if runner_ok:
                        try:
                            handoff_dir = tempfile.mkdtemp(prefix="areal-build-handoff-")
                            release_file = os.path.join(handoff_dir, "compile-done.token")
                            release_token = uuid.uuid4().hex
                            handoff_script = os.fspath(TEST_RUNNER_HANDOFF_SCRIPT)
                            if orig_runner_present and not (
                                orig_runner_raw is not None
                                and _is_handoff_runner_value(orig_runner_raw)
                            ):
                                child_env[LOCK_ORIG_RUNNER_SET_ENV] = "1"
                                child_env[LOCK_ORIG_RUNNER_ENV] = orig_runner_raw or ""
                            if next_runner_exe:
                                child_env[LOCK_NEXT_RUNNER_EXE_ENV] = next_runner_exe
                                if next_runner_args:
                                    child_env[LOCK_NEXT_RUNNER_ARGS_ENV] = next_runner_args
                            child_env[LOCK_RELEASE_FILE_ENV] = release_file
                            child_env[LOCK_RELEASE_TOKEN_ENV] = release_token
                            child_env[LOCK_RUNNER_ENV_VAR_ENV] = runner_var
                            child_env[runner_var] = handoff_script
                            release_signal = (release_file, release_token)
                        except OSError:
                            if handoff_dir is not None:
                                shutil.rmtree(handoff_dir, ignore_errors=True)
                                handoff_dir = None
                            release_signal = None

                try:
                    returncode, teardown_message = _run_with_forwarded_signals(
                        cmd,
                        child_env,
                        lock_exec=lock_exec,
                        initial_ppid=initial_ppid,
                        received_signals=received_signals,
                        on_child_started=update_child_pgid,
                        release_signal=release_signal,
                        on_release_signal=release_slot,
                    )
                finally:
                    if handoff_dir is not None:
                        shutil.rmtree(handoff_dir, ignore_errors=True)
        except _SlotWaitAborted as exc:
            if exc.message:
                _write_stderr(exc.message)
            return exc.returncode
    if teardown_message:
        _write_stderr(teardown_message)
    return returncode


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args[:1] == ["--status"]:
        as_json = "--json" in args[1:]
        status = inspect_lock_slots(os.environ)
        if as_json:
            print(json.dumps(status, indent=2, ensure_ascii=True))
        else:
            print(format_lock_status(status))
        return 0

    if args[:1] == ["--lock-exec"]:
        rest = args[1:]
        if rest[:1] == ["--"]:
            rest = rest[1:]
        if not rest:
            _write_stderr("local-cargo: --lock-exec requires a command")
            return 2
        decision = evaluate_build_lock_policy(os.environ)
        if decision.diagnostic:
            _write_stderr(decision.diagnostic)
        if not decision.use_lock:
            if decision.reason == "reentrant":
                os.environ[LOCK_HELD_ENV] = "1"
            _strip_handoff_env_and_restore_runner(os.environ)
            os.environ.pop(CARGO_SHIM_ACTIVE_ENV, None)
            os.execvp(rest[0], rest)
        return _run_locked_command(rest, lock_exec=True, emit_policy_diagnostic=False)

    cargo = resolve_real_cargo(os.environ)
    if not cargo:
        _write_stderr("local-cargo: cargo not found on PATH")
        return 127
    if is_non_compiling_cargo_invocation(args):
        _strip_handoff_env_and_restore_runner(os.environ)
        os.environ.pop(CARGO_SHIM_ACTIVE_ENV, None)
        os.execvp(cargo, [cargo, *args])
    _load_desktop_schemas().configure_local_sccache(ROOT)
    decision = evaluate_build_lock_policy(os.environ)
    if decision.diagnostic:
        _write_stderr(decision.diagnostic)
    if not decision.use_lock:
        _strip_handoff_env_and_restore_runner(os.environ)
        os.environ.pop(CARGO_SHIM_ACTIVE_ENV, None)
        os.execvp(cargo, [cargo, *args])
    return _run_locked_command([cargo, *args], lock_exec=False, emit_policy_diagnostic=False)


if __name__ == "__main__":
    raise SystemExit(main())
