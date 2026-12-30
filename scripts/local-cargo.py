#!/usr/bin/env python3
"""独立构建入口的 Cargo 包装：按需探测跨 worktree sccache，并通过非饥饿 flock 信号量限制本机重构建并发。"""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import datetime, timezone
import errno
import importlib.util
import json
import math
import os
from pathlib import Path
import select
import shutil
import signal
import stat
import subprocess
import sys
import time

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
TRIVIAL_CARGO_ARGS = frozenset({"--version", "-V", "--help", "-h"})
TIMEOUT_EXIT_CODE = 124
ORPHAN_EXIT_CODE = 128 + getattr(signal, "SIGHUP", 1)
SAFE_VALUE_FLAGS = frozenset(
    {
        "-p",
        "--package",
        "--bin",
        "--test",
        "--bench",
        "--example",
        "--target",
        "--profile",
        "--features",
        "--manifest-path",
        "-j",
        "--jobs",
        "--color",
        "--message-format",
        "--scheme",
        "--configuration",
        "--destination",
    }
)
SAFE_BOOL_FLAGS = frozenset(
    {
        "--",
        "--workspace",
        "--all-targets",
        "--all-features",
        "--no-default-features",
        "--release",
        "--locked",
        "--frozen",
        "--offline",
        "--lib",
        "--bins",
        "--tests",
        "--examples",
        "--benches",
        "--check",
        "--no-run",
        "--nocapture",
        "--quiet",
        "-q",
        "--verbose",
        "-v",
        "--version",
        "-V",
        "--help",
        "-h",
    }
)


class _SlotWaitAborted(Exception):
    def __init__(self, returncode: int) -> None:
        super().__init__(f"build slot wait aborted with exit code {returncode}")
        self.returncode = returncode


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
    """以非阻塞且容错的方式写 stderr，确保对端关闭或管道已满绝不中断清理流程。"""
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

    def _fd_ready_for_write() -> bool:
        if os.name != "posix":
            return True
        if hasattr(select, "poll"):
            try:
                poller = select.poll()
                poller.register(fd, select.POLLOUT)
                events = poller.poll(0)
            except OSError:
                return False
            if not events:
                return False
            revents = events[0][1]
            if revents & (select.POLLERR | select.POLLHUP):
                return False
            return bool(revents & (select.POLLOUT | select.POLLNVAL))
        try:
            _, writable, _ = select.select([], [fd], [], 0.0)
            return bool(writable)
        except (OSError, ValueError):
            return False

    view = memoryview(payload)
    offset = 0
    while offset < len(view):
        if not _fd_ready_for_write():
            return
        chunk = view[offset : offset + 512]
        try:
            written = os.write(fd, chunk)
        except OSError:
            return
        if written <= 0:
            return
        offset += written


def _sanitize_text(value: str) -> str:
    # 将 POSIX surrogateescape 等孤立代理项转为安全 ASCII 转义，并折叠控制字符。
    normalized = value.encode("utf-8", errors="backslashreplace").decode("utf-8")
    cleaned = "".join(" " if (ord(ch) < 0x20 or ord(ch) == 0x7F) else ch for ch in normalized)
    return " ".join(cleaned.split())


def _abbreviate_cmd_token(token: str, *, is_executable: bool) -> str:
    cleaned = _sanitize_text(token)
    if not cleaned:
        return ""
    if not is_executable:
        if "://" in cleaned:
            return "<url>"
        if "=" in cleaned:
            key = cleaned.split("=", 1)[0]
            return f"{key}=<redacted>" if key else "<redacted>"
    if os.path.isabs(cleaned):
        path = Path(cleaned)
        if is_executable:
            return path.name or cleaned
        parts = path.parts
        if len(parts) > 3:
            return f".../{parts[-2]}/{parts[-1]}"
    return cleaned


def summarize_command(cmd: Sequence[str] | None, *, max_len: int = MAX_CMD_SUMMARY_CHARS) -> str:
    if not cmd:
        return ""
    tokens: list[str] = []
    idx = 0
    total = len(cmd)
    while idx < total:
        raw = _sanitize_text(str(cmd[idx]))
        if not raw:
            idx += 1
            continue
        if idx == 0:
            short = _abbreviate_cmd_token(raw, is_executable=True)
            if short:
                tokens.append(short)
            idx += 1
            continue

        if raw in SAFE_BOOL_FLAGS:
            tokens.append(raw)
            idx += 1
            continue

        if raw in SAFE_VALUE_FLAGS:
            tokens.append(raw)
            if idx + 1 < total:
                next_raw = _sanitize_text(str(cmd[idx + 1]))
                if next_raw and not next_raw.startswith("-"):
                    val = _abbreviate_cmd_token(next_raw, is_executable=False)
                    if val:
                        tokens.append(val)
                    idx += 2
                    continue
            idx += 1
            continue

        if raw.startswith("-"):
            if "=" in raw:
                flag, val_part = raw.split("=", 1)
                if flag in SAFE_VALUE_FLAGS:
                    safe_val = _abbreviate_cmd_token(val_part, is_executable=False)
                    tokens.append(f"{flag}={safe_val or '<redacted>'}")
                else:
                    tokens.append(f"{flag}=<redacted>")
                idx += 1
                continue
            if not raw.startswith("--") and len(raw) > 2:
                tokens.append(f"{raw[:2]}<redacted>")
                idx += 1
                continue
            tokens.append(raw)
            if idx + 1 < total:
                next_raw = _sanitize_text(str(cmd[idx + 1]))
                if not next_raw or not next_raw.startswith("-"):
                    tokens.append("<redacted>")
                    idx += 2
                    continue
            idx += 1
            continue

        short = _abbreviate_cmd_token(raw, is_executable=False)
        if short:
            tokens.append(short)
        idx += 1

    summary = " ".join(tokens)
    if len(summary) <= max_len:
        return summary
    if max_len <= 3:
        return summary[:max_len]
    return summary[: max_len - 3].rstrip() + "..."


def build_slot_metadata(
    cmd: Sequence[str] | None = None,
    *,
    now: float | None = None,
    cwd: Path | None = None,
) -> dict[str, object]:
    now_epoch = time.time() if now is None else now
    try:
        worktree = _sanitize_text((Path.cwd() if cwd is None else cwd).name)
    except OSError:
        worktree = ""
    pgid = os.getpgrp() if hasattr(os, "getpgrp") else os.getpid()
    return {
        "pid": os.getpid(),
        "pgid": pgid,
        "ppid": os.getppid(),
        "worktree": worktree,
        "started_at": round(now_epoch, 3),
        "started_at_iso": datetime.fromtimestamp(now_epoch, tz=timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        ),
        "cmd": summarize_command(cmd),
    }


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
        os.lseek(fd, 0, os.SEEK_SET)
        os.ftruncate(fd, 0)
        view = memoryview(payload)
        written = 0
        while written < len(view):
            n = os.write(fd, view[written:])
            if n <= 0:
                break
            written += n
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


def read_slot_metadata(path: str) -> dict[str, object] | None:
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


def should_use_build_lock(env: Mapping[str, str] | None = None) -> bool:
    """仅在本地非嵌套 POSIX 环境下启用构建槽位信号量；CI=true 与 AREAL_BUILD_LOCK=0 自动跳过。"""
    if fcntl is None:
        return False
    source = os.environ if env is None else env
    if source.get(LOCK_HELD_ENV) == "1":
        return False
    explicit = (source.get("AREAL_BUILD_LOCK") or "").strip().lower()
    if explicit in {"0", "false", "no", "off"}:
        return False
    if explicit in {"1", "true", "yes", "on"}:
        return True
    # 与 desktop-schemas.py 的 in_ci() 一致：仅把 CI=true / GITHUB_ACTIONS=true 视为远端 CI，
    # 避免误跳过本地 smoke.sh 为关闭彩色输出设置的 CI=1。
    if any((source.get(key) or "").strip().lower() == "true" for key in ("CI", "GITHUB_ACTIONS")):
        return False
    return True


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
def acquire_build_slot(
    env: Mapping[str, str] | None = None,
    *,
    poll_interval_s: float = 0.05,
    cmd: Sequence[str] | None = None,
    initial_ppid: int | None = None,
    received_signals: list[int] | None = None,
    wait_report_interval_s: float = DEFAULT_WAIT_REPORT_INTERVAL_SECS,
) -> Iterator[int | None]:
    """双阶段非饥饿 N 槽 flock 信号量：queue 锁保证 FIFO 队头不饥饿，slot 锁随进程退出/SIGKILL 由内核自动回收。"""
    if not should_use_build_lock(env):
        yield None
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
            _write_stderr(
                f"local-cargo: received {_signal_name(sig)} while waiting for build slot; aborting"
            )
            raise _SlotWaitAborted(128 + sig)
        if _is_parent_lost(tracked_ppid):
            _write_stderr(
                f"local-cargo: invoking parent pid={tracked_ppid} exited "
                f"(reparented to ppid={os.getppid()}) while waiting for build slot; aborting"
            )
            raise _SlotWaitAborted(ORPHAN_EXIT_CODE)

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
                        _write_slot_metadata(slot_fd, build_slot_metadata(cmd))
                        break
                    if slot_fd is None:
                        time.sleep(poll_interval_s)
                        _check_wait_abort(sigs)
                        _maybe_report_wait()
            except OSError as exc:
                _write_stderr(
                    f"local-cargo: build semaphore unavailable ({exc}); continuing unlocked"
                )
                _close_quietly(slot_fd)
                slot_fd = None
                slot_index = None
            finally:
                if queue_fd is not None:
                    if queue_locked:
                        try:
                            fcntl.flock(queue_fd, fcntl.LOCK_UN)
                        except OSError:
                            pass
                    _close_quietly(queue_fd)
                    queue_fd = None
        yield slot_index
    finally:
        if slot_fd is not None:
            _clear_slot_metadata(slot_fd)
            try:
                fcntl.flock(slot_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            _close_quietly(slot_fd)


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
    initial_ppid: int | None = None,
    received_signals: list[int] | None = None,
    poll_interval_s: float = 0.05,
) -> int:
    """父进程持有非继承 flock FD，在独立进程组运行子进程，并在信号/父进程丢失/超时时整组回收。"""
    tracked_ppid = os.getppid() if initial_ppid is None else initial_ppid
    timeout_s = parse_build_lock_timeout(env)
    grace_s = parse_teardown_grace_secs(env)
    cmd_summary = summarize_command(cmd)

    with _install_signal_recorder(received_signals) as sigs:
        if sigs:
            sig = sigs[0]
            _write_stderr(
                f"local-cargo: received {_signal_name(sig)} before starting cmd={cmd_summary!r}; aborting"
            )
            return 128 + sig
        if _is_parent_lost(tracked_ppid):
            _write_stderr(
                f"local-cargo: invoking parent pid={tracked_ppid} exited "
                f"(reparented to ppid={os.getppid()}) before starting cmd={cmd_summary!r}; aborting"
            )
            return ORPHAN_EXIT_CODE

        popen_kwargs: dict[str, object] = {"env": env}
        if os.name == "posix":
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen(cmd, **popen_kwargs)
        started = time.monotonic()
        deadline = None if timeout_s is None else (started + timeout_s)

        try:
            while True:
                returncode = proc.poll()
                now = time.monotonic()

                if sigs:
                    sig = sigs[0]
                    _terminate_process_group(proc, grace_s=grace_s)
                    _write_stderr(
                        f"local-cargo: received {_signal_name(sig)}; terminating process group "
                        f"{proc.pid} for cmd={cmd_summary!r}"
                    )
                    return 128 + sig

                if _is_parent_lost(tracked_ppid):
                    elapsed = now - started
                    _terminate_process_group(proc, grace_s=grace_s)
                    _write_stderr(
                        f"local-cargo: invoking parent pid={tracked_ppid} exited "
                        f"(reparented to ppid={os.getppid()}); terminating orphaned process group "
                        f"{proc.pid} after {elapsed:.1f}s for cmd={cmd_summary!r}"
                    )
                    return ORPHAN_EXIT_CODE

                if deadline is not None and now >= deadline:
                    elapsed = now - started
                    _terminate_process_group(proc, grace_s=grace_s)
                    _write_stderr(
                        f"local-cargo: build timed out after {elapsed:.1f}s (limit {timeout_s:g}s; "
                        f"set AREAL_BUILD_LOCK_TIMEOUT_SECS=0 to disable); terminating process group "
                        f"{proc.pid} for cmd={cmd_summary!r}"
                    )
                    return TIMEOUT_EXIT_CODE

                if returncode is not None:
                    if _pgid_has_members(proc.pid):
                        _terminate_process_group(proc, grace_s=grace_s)
                    return 128 + (-returncode) if returncode < 0 else returncode

                wait_s = poll_interval_s
                if deadline is not None:
                    wait_s = min(wait_s, max(0.0, deadline - now))
                try:
                    if (now - started) < 0.2:
                        proc.wait(timeout=wait_s)
                    elif wait_s > 0.0:
                        time.sleep(wait_s)
                except subprocess.TimeoutExpired:
                    pass
                except KeyboardInterrupt:
                    sigs.append(signal.SIGINT)
        finally:
            if proc.poll() is None or _pgid_has_members(proc.pid):
                _terminate_process_group(proc, grace_s=grace_s)


def _run_locked_command(cmd: list[str]) -> int:
    initial_ppid = os.getppid()
    with _install_signal_recorder() as received_signals:
        try:
            with acquire_build_slot(
                os.environ,
                cmd=cmd,
                initial_ppid=initial_ppid,
                received_signals=received_signals,
            ):
                child_env = {**os.environ, LOCK_HELD_ENV: "1"}
                return _run_with_forwarded_signals(
                    cmd,
                    child_env,
                    initial_ppid=initial_ppid,
                    received_signals=received_signals,
                )
        except _SlotWaitAborted as exc:
            return exc.returncode


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args[:1] == ["--lock-exec"]:
        rest = args[1:]
        if rest[:1] == ["--"]:
            rest = rest[1:]
        if not rest:
            _write_stderr("local-cargo: --lock-exec requires a command")
            return 2
        if not should_use_build_lock(os.environ):
            os.environ[LOCK_HELD_ENV] = "1"
            os.execvp(rest[0], rest)
        return _run_locked_command(rest)

    _load_desktop_schemas().configure_local_sccache(ROOT)
    cargo = shutil.which("cargo")
    if not cargo:
        _write_stderr("local-cargo: cargo not found on PATH")
        return 127
    if (args and args[0] in TRIVIAL_CARGO_ARGS) or not should_use_build_lock(os.environ):
        os.execvp(cargo, [cargo, *args])
    return _run_locked_command([cargo, *args])


if __name__ == "__main__":
    raise SystemExit(main())
