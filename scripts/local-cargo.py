#!/usr/bin/env python3
"""独立构建入口的 Cargo 包装：按需探测跨 worktree sccache，并通过非饥饿 flock 信号量限制本机重构建并发。"""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
import errno
import importlib.util
import os
from pathlib import Path
import shutil
import signal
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
LOCK_HELD_ENV = "_AREAL_BUILD_LOCK_HELD"
TRIVIAL_CARGO_ARGS = frozenset({"--version", "-V", "--help", "-h"})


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
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o600)
    os.set_inheritable(fd, False)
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
) -> Iterator[int | None]:
    """双阶段非饥饿 N 槽 flock 信号量：queue 锁保证 FIFO 队头不饥饿，slot 锁随进程退出/SIGKILL 由内核自动回收。"""
    if not should_use_build_lock(env):
        yield None
        return
    assert fcntl is not None
    slots = parse_build_slots(env)
    prefix = build_lock_prefix(env)
    queue_path = f"{prefix}.queue"
    queue_fd: int | None = None
    slot_fd: int | None = None
    slot_index: int | None = None
    try:
        try:
            queue_fd = _open_lock_fd(queue_path)
            fcntl.flock(queue_fd, fcntl.LOCK_EX)
            while slot_fd is None:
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
                    break
                if slot_fd is None:
                    time.sleep(poll_interval_s)
        except OSError as exc:
            print(
                f"local-cargo: build semaphore unavailable ({exc}); continuing unlocked",
                file=sys.stderr,
            )
            _close_quietly(slot_fd)
            slot_fd = None
            slot_index = None
        finally:
            if queue_fd is not None:
                try:
                    fcntl.flock(queue_fd, fcntl.LOCK_UN)
                except OSError:
                    pass
                _close_quietly(queue_fd)
                queue_fd = None
        yield slot_index
    finally:
        if slot_fd is not None:
            try:
                fcntl.flock(slot_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            _close_quietly(slot_fd)


def _run_with_forwarded_signals(cmd: list[str], env: dict[str, str]) -> int:
    """父进程持有非继承 flock FD，防止 sccache 等常驻后台守护进程继承并泄漏构建槽位。"""
    proc = subprocess.Popen(cmd, env=env)
    previous_handlers: dict[int, object] = {}

    def _forward(signum: int, _frame: object) -> None:
        if proc.poll() is None:
            try:
                proc.send_signal(signum)
            except OSError:
                pass

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            previous_handlers[sig] = signal.signal(sig, _forward)
        except (ValueError, OSError):
            pass

    try:
        while True:
            try:
                returncode = proc.wait()
                break
            except KeyboardInterrupt:
                if proc.poll() is None:
                    try:
                        proc.send_signal(signal.SIGINT)
                    except OSError:
                        pass
    finally:
        for sig, handler in previous_handlers.items():
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass
    return 128 + (-returncode) if returncode < 0 else returncode


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args[:1] == ["--lock-exec"]:
        rest = args[1:]
        if rest[:1] == ["--"]:
            rest = rest[1:]
        if not rest:
            print("local-cargo: --lock-exec requires a command", file=sys.stderr)
            return 2
        if not should_use_build_lock(os.environ):
            os.environ[LOCK_HELD_ENV] = "1"
            os.execvp(rest[0], rest)
        with acquire_build_slot(os.environ):
            child_env = {**os.environ, LOCK_HELD_ENV: "1"}
            return _run_with_forwarded_signals(rest, child_env)

    _load_desktop_schemas().configure_local_sccache(ROOT)
    cargo = shutil.which("cargo")
    if not cargo:
        print("local-cargo: cargo not found on PATH", file=sys.stderr)
        return 127
    if (args and args[0] in TRIVIAL_CARGO_ARGS) or not should_use_build_lock(os.environ):
        os.execvp(cargo, [cargo, *args])
    with acquire_build_slot(os.environ):
        child_env = {**os.environ, LOCK_HELD_ENV: "1"}
        return _run_with_forwarded_signals([cargo, *args], child_env)


if __name__ == "__main__":
    raise SystemExit(main())
