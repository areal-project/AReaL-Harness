#!/usr/bin/env python3
"""独立构建入口的 Cargo 包装：按需探测跨 worktree sccache，并通过非饥饿 flock 信号量限制本机重构建并发。"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import datetime, timezone
import errno
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import time
import uuid

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows 回退为无锁执行
    fcntl = None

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
CARGO_SHIM_ACTIVE_ENV = "_AREAL_CARGO_SHIM_ACTIVE"
CARGO_SHIM_DIR_ENV = "AREAL_CARGO_SHIM_DIR"
SLOT_METADATA_SUFFIX = ".meta.json"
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


def _is_safe_lock_fd(fd: int) -> bool:
    """校验已打开的锁/元数据 FD：必须为当前用户私有、单链接的普通文件。"""
    try:
        st = os.fstat(fd)
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode):
        return False
    if hasattr(os, "geteuid") and st.st_uid != os.geteuid():
        return False
    if os.name == "posix" and (stat.S_IMODE(st.st_mode) & 0o7077) != 0:
        return False
    if st.st_nlink != 1:
        return False
    return True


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
    if not stat.S_ISREG(st.st_mode):
        return False
    if hasattr(os, "geteuid") and st.st_uid != os.geteuid():
        return False
    if os.name == "posix" and (stat.S_IMODE(st.st_mode) & 0o7077) != 0:
        return False
    if st.st_nlink != 1:
        return False
    return True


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
    flags = (
        os.O_RDWR
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    fd: int | None = None
    safe_to_unlink = False
    try:
        fd = os.open(path, flags)
        if _is_safe_lock_fd(fd):
            _clear_slot_metadata(fd)
            safe_to_unlink = True
    except OSError:
        return
    finally:
        _close_quietly(fd)
    if safe_to_unlink:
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
        "active_count": active_count,
        "stale_count": stale_count,
        "slot_states": slot_states,
    }


def format_lock_status(status: Mapping[str, object]) -> str:
    lines = [
        f"local-cargo lock status: prefix={status['prefix']} slots={status['slots']} "
        f"active={status['active_count']} stale={status['stale_count']} "
        f"queue_locked={status['queue_locked']}"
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
) -> Iterator[tuple[int | None, Callable[[int], None]]]:
    """双阶段非饥饿 N 槽 flock 信号量：queue 锁保证 FIFO 队头不饥饿，slot 锁随进程退出/SIGKILL 由内核自动回收。"""
    decision = evaluate_build_lock_policy(env)
    if emit_policy_diagnostic and decision.diagnostic:
        _write_stderr(decision.diagnostic)
    if not decision.use_lock:
        yield None, lambda _pgid: None
        return
    assert fcntl is not None
    slots = parse_build_slots(env)
    prefix = build_lock_prefix(env)
    queue_path = f"{prefix}.queue"
    tracked_ppid = os.getppid() if initial_ppid is None else initial_ppid
    queue_fd: int | None = None
    queue_locked = False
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

    try:
        with _install_signal_recorder(received_signals) as sigs:
            try:
                queue_fd = _open_lock_fd(queue_path)
                while not queue_locked:
                    _check_wait_abort(sigs)
                    try:
                        fcntl.flock(queue_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        queue_locked = True
                    except OSError as exc:
                        if exc.errno not in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
                            raise
                        time.sleep(poll_interval_s)
                        _check_wait_abort(sigs)
                        _maybe_report_wait()

                while slot_fd is None:
                    _check_wait_abort(sigs)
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
                if queue_fd is not None:
                    if queue_locked:
                        try:
                            fcntl.flock(queue_fd, fcntl.LOCK_UN)
                        except OSError:
                            pass
                    _close_quietly(queue_fd)
                    queue_fd = None
            if unavailable_message:
                _write_stderr(unavailable_message)
        yield slot_index, _update_child_pgid
    finally:
        if slot_fd is not None:
            _clear_slot_metadata(slot_fd)
            if sidecar_path is not None:
                _clear_slot_sidecar_metadata(sidecar_path)
            try:
                fcntl.flock(slot_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            _close_quietly(slot_fd)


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
    ) as (slot_index, _update_child_pgid):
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
) -> tuple[int, str | None]:
    """父进程持有非继承 flock FD，在独立进程组运行子进程，并在信号/父进程丢失/超时时整组回收。

    返回 (returncode, teardown_message)，由调用方在释放 flock 与清理元数据后再写 stderr。
    """
    tracked_ppid = os.getppid() if initial_ppid is None else initial_ppid
    timeout_s = parse_build_lock_timeout(env)
    grace_s = parse_teardown_grace_secs(env)
    cmd_summary = summarize_command(cmd, lock_exec=lock_exec)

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

        popen_kwargs: dict[str, object] = {"env": env}
        if os.name == "posix":
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen(cmd, **popen_kwargs)
        if on_child_started is not None:
            on_child_started(proc.pid)
        started = time.monotonic()
        deadline = None if timeout_s is None else (started + timeout_s)

        try:
            while True:
                returncode = proc.poll()
                now = time.monotonic()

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
            continue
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
            return str(candidate)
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
            ) as (slot_index, update_child_pgid):
                holder_pgid = os.getpgrp() if hasattr(os, "getpgrp") else os.getpid()
                child_env = {
                    **os.environ,
                    LOCK_HELD_ENV: "1",
                    LOCK_HELD_PGID_ENV: str(holder_pgid),
                    LOCK_HELD_PID_ENV: str(os.getpid()),
                }
                child_env.pop(CARGO_SHIM_ACTIVE_ENV, None)
                if slot_index is not None:
                    child_env[LOCK_HELD_SLOT_ENV] = str(slot_index)
                returncode, teardown_message = _run_with_forwarded_signals(
                    cmd,
                    child_env,
                    lock_exec=lock_exec,
                    initial_ppid=initial_ppid,
                    received_signals=received_signals,
                    on_child_started=update_child_pgid,
                )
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
            os.environ.pop(CARGO_SHIM_ACTIVE_ENV, None)
            os.execvp(rest[0], rest)
        return _run_locked_command(rest, lock_exec=True, emit_policy_diagnostic=False)

    cargo = resolve_real_cargo(os.environ)
    if not cargo:
        _write_stderr("local-cargo: cargo not found on PATH")
        return 127
    if is_non_compiling_cargo_invocation(args):
        os.environ.pop(CARGO_SHIM_ACTIVE_ENV, None)
        os.execvp(cargo, [cargo, *args])
    _load_desktop_schemas().configure_local_sccache(ROOT)
    decision = evaluate_build_lock_policy(os.environ)
    if decision.diagnostic:
        _write_stderr(decision.diagnostic)
    if not decision.use_lock:
        os.environ.pop(CARGO_SHIM_ACTIVE_ENV, None)
        os.execvp(cargo, [cargo, *args])
    return _run_locked_command([cargo, *args], lock_exec=False, emit_policy_diagnostic=False)


if __name__ == "__main__":
    raise SystemExit(main())
