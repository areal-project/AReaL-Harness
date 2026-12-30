#!/usr/bin/env python3
"""本地共享 Cargo 目标目录磁盘上限回收工具（默认 dry-run，安全遵守活跃 flock 与构建槽位锁）。

用于将 ~/.cargo/targets 与 ~/.cargo/nsh-target 的合计磁盘占用控制在 --max-cargo-gib（默认 40 GiB）以内：
- 按最近使用时间从旧到新清理未使用的构建中间产物；
- 对存在 .cargo-lock / .cargo-build-lock / .cargo-artifact-lock 的目录先非阻塞获取独占 flock，
  锁被占用时跳过，绝不破坏正在进行的构建；
- 对缺少目录级 .cargo-lock 的目录额外探测 local-cargo.py 的全局构建信号量锁，若存在活跃构建则保守跳过；
- 绝不触碰 ~/.cargo/registry、~/.cargo/bin、~/.cargo/git、~/.areal 或任何符号链接。
"""

from __future__ import annotations

import argparse
from collections.abc import Mapping
from contextlib import contextmanager
from dataclasses import dataclass
import errno
import json
import math
import os
from pathlib import Path
import re
import shutil
import sys

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows 回退
    fcntl = None

GIB = 1024**3
DEFAULT_MAX_CARGO_GIB = 40.0
DEFAULT_BUILD_LOCK_PREFIX = "/tmp/areal-heavy-build.lock"
DEFAULT_BUILD_SLOTS = 2
CARGO_LOCK_NAMES = (".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock")
PRESERVED_METADATA_NAMES = frozenset(
    {
        *CARGO_LOCK_NAMES,
        "CACHEDIR.TAG",
        ".rustc_info.json",
        ".cargo-gc-du",
        ".cargo-gc-last",
        ".cargo-gc-sizes",
    }
)
CACHE_SUBDIR_NAMES = ("incremental", "build", "deps", ".fingerprint", "tmp")


@dataclass(frozen=True)
class ArtifactUnit:
    root_name: str
    root: Path
    path: Path
    size_bytes: int
    last_activity: float


def _within(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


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


def _first_symlink_component(path: Path) -> Path | None:
    """从文件系统根逐级检查路径是否存在符号链接祖先（仅豁免 macOS 系统根级 /var -> private/var 与 /tmp -> private/tmp）。"""
    abs_path = Path(os.path.abspath(os.fspath(path)))
    cur = Path(abs_path.anchor)
    for part in abs_path.parts[1:]:
        cur = cur / part
        if os.path.islink(cur):
            if (
                sys.platform == "darwin"
                and str(cur) in {"/var", "/tmp"}
                and os.readlink(cur) == f"private{cur}"
            ):
                continue
            return cur
    return None


def _is_protected_cargo_subdir(path: Path) -> bool:
    resolved = path.resolve()
    home = Path.home().resolve()
    if resolved == Path(resolved.anchor) or resolved == home:
        return True
    protected = (
        home / ".areal",
        home / ".cargo" / "registry",
        home / ".cargo" / "bin",
        home / ".cargo" / "git",
        home / "Documents",
        home / "Desktop",
        home / "Downloads",
        home / "Library" / "Application Support" / "AReaL Harness GUI",
        home / "Library" / "Application Support" / "AReaL Harness GUI Dev",
    )
    return any(_within(resolved, prefix) for prefix in protected)


def _validate_approved_cargo_home(raw_cargo_home: Path) -> tuple[Path | None, str | None]:
    expanded = raw_cargo_home.expanduser()
    if ".." in expanded.parts:
        return None, "skipped-unapproved-root"
    if _first_symlink_component(expanded) is not None:
        return None, "skipped-symlink"
    resolved = expanded.resolve()
    if _is_protected_cargo_subdir(resolved):
        return None, "skipped-protected"
    return resolved, None


def _validate_target_root(
    raw_root: Path,
    *,
    approved_root: Path | None,
    approved_error: str | None,
) -> tuple[Path | None, str]:
    expanded = raw_root.expanduser()
    if ".." in expanded.parts:
        return None, "skipped-unapproved-root"
    if _first_symlink_component(expanded) is not None:
        return None, "skipped-symlink"
    if approved_error is not None or approved_root is None:
        return None, approved_error or "skipped-unapproved-root"
    if _first_symlink_component(approved_root) is not None:
        return None, "skipped-symlink"
    if not expanded.exists():
        return None, "missing"
    if not expanded.is_dir():
        return None, "not-a-directory"
    resolved_root = expanded.resolve()
    if _is_protected_cargo_subdir(resolved_root):
        return None, "skipped-protected"
    if not _within(resolved_root, approved_root):
        return None, "skipped-unapproved-root"
    return resolved_root, "ok"


def directory_size_bytes(path: Path) -> int:
    """递归统计真实文件字节数，跳过符号链接并按 (st_dev, st_ino) 去重硬链接。"""
    if path.is_symlink() or not path.exists():
        return 0
    if path.is_file():
        try:
            return path.lstat().st_size
        except OSError:
            return 0
    total = 0
    seen_inodes: set[tuple[int, int]] = set()
    for dirpath, dirnames, filenames in os.walk(path, followlinks=False):
        base = Path(dirpath)
        dirnames[:] = [d for d in dirnames if not (base / d).is_symlink()]
        for filename in filenames:
            entry = base / filename
            try:
                info = entry.lstat()
            except OSError:
                continue
            if os.path.islink(entry):
                continue
            key = (info.st_dev, info.st_ino)
            if key in seen_inodes:
                continue
            seen_inodes.add(key)
            total += info.st_size
    return total


def _latest_activity_mtime(path: Path) -> float:
    last_use = path / ".cargo-last-use"
    if last_use.exists() and not last_use.is_symlink():
        try:
            return last_use.lstat().st_mtime
        except OSError:
            pass
    try:
        latest = path.lstat().st_mtime
    except OSError:
        return 0.0
    if path.is_dir() and not path.is_symlink():
        for dirpath, dirnames, filenames in os.walk(path, followlinks=False):
            base = Path(dirpath)
            dirnames[:] = [d for d in dirnames if not (base / d).is_symlink()]
            for name in filenames:
                entry = base / name
                try:
                    info = entry.lstat()
                except OSError:
                    continue
                if info.st_mtime > latest:
                    latest = info.st_mtime
    return latest


def _find_unit_lock_files(unit_path: Path, root: Path) -> list[Path]:
    found: set[Path] = set()
    current = unit_path
    while True:
        if current.is_dir() and not current.is_symlink():
            for name in CARGO_LOCK_NAMES:
                candidate = current / name
                if os.path.lexists(candidate):
                    found.add(candidate)
        if current == root or current.parent == current:
            break
        current = current.parent
    if unit_path.is_dir() and not unit_path.is_symlink():
        for dirpath, dirnames, filenames in os.walk(unit_path, followlinks=False):
            base = Path(dirpath)
            dirnames[:] = [d for d in dirnames if not (base / d).is_symlink()]
            for name in filenames:
                if name in CARGO_LOCK_NAMES:
                    found.add(base / name)
    return sorted(found, key=str)


def _discover_build_semaphore_paths(lock_prefix: str, slots: int) -> list[Path]:
    prefix_path = Path(lock_prefix)
    queue_path = Path(f"{lock_prefix}.queue")
    slot_indices: set[int] = set(range(max(1, slots)))
    pattern = re.compile(rf"^{re.escape(prefix_path.name)}\.(\d+)$")
    if prefix_path.parent.is_dir():
        try:
            for entry in prefix_path.parent.iterdir():
                match = pattern.match(entry.name)
                if match:
                    slot_indices.add(int(match.group(1)))
        except OSError:
            pass
    return [queue_path, *(Path(f"{lock_prefix}.{idx}") for idx in sorted(slot_indices))]


def _open_and_lock_exclusive(path: Path, *, create: bool) -> tuple[int | None, str | None]:
    if path.is_symlink():
        return None, f"symlink lock refused: {path}"
    flags = os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    if create:
        flags |= os.O_CREAT
    try:
        fd = os.open(path, flags, 0o600)
    except OSError as exc:
        return None, f"cannot open lock {path}: {exc}"
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        try:
            os.close(fd)
        except OSError:
            pass
        if exc.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
            return None, f"active lock: {path}"
        return None, f"lock error on {path}: {exc}"
    return fd, None


@contextmanager
def acquire_unit_locks(
    unit: ArtifactUnit,
    *,
    build_lock_prefix: str | None,
    build_slots: int,
    create_shared_locks: bool = False,
):
    """获取并持续持有目录所属构建锁或共享信号量排他锁直到删除完成；锁被占用时非阻塞跳过。"""
    if fcntl is None:
        yield True, None
        return
    lock_files = _find_unit_lock_files(unit.path, unit.root)
    fds: list[int] = []
    try:
        if lock_files:
            for lock_path in lock_files:
                fd, err = _open_and_lock_exclusive(lock_path, create=False)
                if err is not None:
                    yield False, err.replace("lock", "cargo lock", 1)
                    return
                assert fd is not None
                fds.append(fd)
            yield True, None
            return

        if build_lock_prefix:
            sem_paths = _discover_build_semaphore_paths(build_lock_prefix, build_slots)
            parent_exists = Path(build_lock_prefix).parent.is_dir()
            for sem_path in sem_paths:
                exists = os.path.lexists(sem_path)
                if not exists and not (create_shared_locks and parent_exists):
                    continue
                fd, err = _open_and_lock_exclusive(
                    sem_path, create=(create_shared_locks and parent_exists and not exists)
                )
                if err is not None:
                    yield False, err.replace("lock", "build semaphore lock", 1)
                    return
                assert fd is not None
                fds.append(fd)
        yield True, None
    finally:
        for fd in reversed(fds):
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(fd)
            except OSError:
                pass


def _collect_profile_units(
    root_name: str, root: Path, profile_dir: Path, *, is_profile: bool
) -> list[ArtifactUnit]:
    units: list[ArtifactUnit] = []
    if profile_dir.is_symlink() or not profile_dir.is_dir():
        return units
    root_resolved = root.resolve()

    build_dir = profile_dir / "build"
    if build_dir.is_dir() and not build_dir.is_symlink():
        # 优先按 ~/.cargo/targets/<proj>/<profile>/build/<crate>/<hash> 精细粒度回收；
        # 普通 cargo target/debug/build/<crate-hash> 也支持逐目录按最旧回收。
        children = [c for c in sorted(build_dir.iterdir()) if c.is_dir() and not c.is_symlink()]
        for child in children:
            nested = [g for g in sorted(child.iterdir()) if g.is_dir() and not g.is_symlink()]
            marked = [g for g in nested if _regular_file(g / ".cargo-last-use")]
            if marked:
                for hash_dir in marked:
                    if not _within(hash_dir.resolve(), root_resolved):
                        continue
                    size = directory_size_bytes(hash_dir)
                    if size > 0:
                        units.append(
                            ArtifactUnit(
                                root_name=root_name,
                                root=root_resolved,
                                path=hash_dir,
                                size_bytes=size,
                                last_activity=_latest_activity_mtime(hash_dir),
                            )
                        )
            elif is_profile:
                if not _within(child.resolve(), root_resolved):
                    continue
                size = directory_size_bytes(child)
                if size > 0:
                    units.append(
                        ArtifactUnit(
                            root_name=root_name,
                            root=root_resolved,
                            path=child,
                            size_bytes=size,
                            last_activity=_latest_activity_mtime(child),
                        )
                    )

    if not is_profile:
        return units
    for cache_name in ("incremental", "deps", ".fingerprint", "tmp"):
        cache_dir = profile_dir / cache_name
        if cache_dir.is_symlink() or not cache_dir.is_dir():
            continue
        if not _within(cache_dir.resolve(), root_resolved):
            continue
        size = directory_size_bytes(cache_dir)
        if size > 0:
            units.append(
                ArtifactUnit(
                    root_name=root_name,
                    root=root_resolved,
                    path=cache_dir,
                    size_bytes=size,
                    last_activity=_latest_activity_mtime(cache_dir),
                )
            )
    return units


def _regular_file(path: Path) -> bool:
    return not path.is_symlink() and path.is_file()


def _is_profile_dir(path: Path) -> bool:
    # 单个通用目录名不能证明这里是 Cargo 产物目录。
    if any(_regular_file(path / name) for name in CARGO_LOCK_NAMES):
        return True
    deps = path / "deps"
    if deps.is_symlink() or not deps.is_dir():
        return False
    fingerprint = path / ".fingerprint"
    return (not fingerprint.is_symlink() and fingerprint.is_dir()) or any(
        entry.suffix in {".rlib", ".rmeta"} and _regular_file(entry) for entry in deps.iterdir()
    )


def _walk_profile_units(
    root_name: str, root_resolved: Path, current: Path, units: list[ArtifactUnit]
) -> None:
    is_profile = current != root_resolved and _is_profile_dir(current)
    marked_build = False
    if is_profile or (current != root_resolved and (current / "build").is_dir()):
        collected = _collect_profile_units(root_name, root_resolved, current, is_profile=is_profile)
        units.extend(collected)
        marked_build = not is_profile and bool(collected)
    try:
        children = sorted(current.iterdir())
    except OSError:
        return
    for child in children:
        if child.name in PRESERVED_METADATA_NAMES or child.is_symlink():
            continue
        if (is_profile and child.name in CACHE_SUBDIR_NAMES) or (
            marked_build and child.name == "build"
        ):
            continue
        if not child.is_dir():
            continue
        try:
            resolved_child = child.resolve()
        except OSError:
            continue
        if not _within(resolved_child, root_resolved):
            continue
        _walk_profile_units(root_name, root_resolved, child, units)


def collect_cargo_units(
    root_name: str, root: Path, *, approved_root: Path | None = None
) -> list[ArtifactUnit]:
    """收集指定 Cargo target 根目录下的可回收构建单元（发现任意深度 profile，跳过未分类目录与符号链接）。"""
    if (
        _first_symlink_component(root) is not None
        or not root.is_dir()
        or _is_protected_cargo_subdir(root)
    ):
        return []
    root_resolved = root.resolve()
    units: list[ArtifactUnit] = []
    _walk_profile_units(root_name, approved_root or root_resolved, root_resolved, units)
    return units


def enforce_cargo_budget(
    *,
    targets_dir: Path | None,
    nsh_target_dir: Path | None,
    cargo_home: Path | None = None,
    max_cargo_gib: float = DEFAULT_MAX_CARGO_GIB,
    apply: bool = False,
    build_lock_prefix: str | None = DEFAULT_BUILD_LOCK_PREFIX,
    build_slots: int | None = None,
) -> dict[str, object]:
    if not math.isfinite(max_cargo_gib) or max_cargo_gib < 0:
        raise ValueError("--max-cargo-gib must be finite and nonnegative")
    max_bytes = int(max_cargo_gib * GIB)
    effective_slots = parse_build_slots() if build_slots is None else build_slots

    raw_cargo_home = (
        cargo_home
        if cargo_home is not None
        else Path(os.environ.get("CARGO_HOME") or (Path.home() / ".cargo"))
    )
    approved_cargo_home, cargo_home_error = _validate_approved_cargo_home(raw_cargo_home)
    approved_map: dict[str, Path | None] = {
        "cargo-targets": approved_cargo_home / "targets"
        if approved_cargo_home is not None
        else None,
        "cargo-nsh-target": approved_cargo_home / "nsh-target"
        if approved_cargo_home is not None
        else None,
    }

    named_roots: list[tuple[str, Path]] = []
    if targets_dir is not None:
        named_roots.append(("cargo-targets", targets_dir))
    if nsh_target_dir is not None:
        named_roots.append(("cargo-nsh-target", nsh_target_dir))

    root_reports: list[dict[str, object]] = []
    all_units: list[ArtifactUnit] = []
    before_bytes = 0
    for name, raw_root in named_roots:
        resolved_root, status = _validate_target_root(
            raw_root,
            approved_root=approved_map[name],
            approved_error=cargo_home_error,
        )
        if status != "ok" or resolved_root is None:
            root_reports.append({"name": name, "path": str(raw_root), "status": status, "bytes": 0})
            continue
        root_bytes = directory_size_bytes(resolved_root)
        before_bytes += root_bytes
        root_reports.append(
            {"name": name, "path": str(resolved_root), "status": "scanned", "bytes": root_bytes}
        )
        all_units.extend(collect_cargo_units(name, resolved_root, approved_root=approved_map[name]))

    # 最旧未使用的构建产物优先淘汰。
    all_units.sort(key=lambda unit: (unit.last_activity, str(unit.path)))

    remaining_bytes = before_bytes
    reclaimed_bytes = 0
    pruned: list[dict[str, object]] = []
    retained: list[dict[str, object]] = []
    skipped_locked: list[dict[str, object]] = []

    for unit in all_units:
        entry = {
            "root": unit.root_name,
            "path": str(unit.path),
            "bytes": unit.size_bytes,
            "lastActivity": unit.last_activity,
        }
        if remaining_bytes <= max_bytes:
            retained.append(entry)
            continue
        if (
            unit.path.is_symlink()
            or _first_symlink_component(unit.path) is not None
            or not _within(unit.path.resolve(), unit.root)
        ):
            skipped_locked.append({**entry, "reason": "unsafe-or-symlink"})
            continue
        with acquire_unit_locks(
            unit,
            build_lock_prefix=build_lock_prefix,
            build_slots=effective_slots,
            create_shared_locks=apply,
        ) as (acquired, reason):
            if not acquired:
                skipped_locked.append({**entry, "reason": reason})
                continue
            if apply:
                if unit.path.is_dir() and not unit.path.is_symlink():
                    shutil.rmtree(unit.path)
                elif unit.path.exists() and not unit.path.is_symlink():
                    unit.path.unlink()
            pruned.append(entry)
            reclaimed_bytes += unit.size_bytes
            remaining_bytes = max(0, remaining_bytes - unit.size_bytes)

    after_bytes = (
        sum(directory_size_bytes(Path(r["path"])) for r in root_reports if r["status"] == "scanned")
        if apply
        else remaining_bytes
    )

    return {
        "mode": "applied" if apply else "dry-run",
        "maxCargoGiB": max_cargo_gib,
        "maxCargoBytes": max_bytes,
        "beforeBytes": before_bytes,
        "afterBytes": after_bytes,
        "reclaimedBytes": reclaimed_bytes,
        "withinBudget": after_bytes <= max_bytes,
        "roots": root_reports,
        "pruned": pruned,
        "retained": retained,
        "skippedLocked": skipped_locked,
    }


def _fmt_gib(num_bytes: int) -> str:
    return f"{num_bytes / GIB:.2f} GiB"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--max-cargo-gib",
        type=float,
        default=DEFAULT_MAX_CARGO_GIB,
        help="~/.cargo/targets 与 ~/.cargo/nsh-target 合计磁盘上限（GiB，默认 40）",
    )
    parser.add_argument(
        "--cargo-home",
        type=Path,
        default=None,
        help="覆盖 CARGO_HOME（默认读取 CARGO_HOME 或 ~/.cargo）",
    )
    parser.add_argument(
        "--targets-dir",
        type=Path,
        default=None,
        help="显式指定共享 targets 目录（默认 <cargo-home>/targets）",
    )
    parser.add_argument(
        "--nsh-target-dir",
        type=Path,
        default=None,
        help="显式指定 NSH target 目录（默认 <cargo-home>/nsh-target）",
    )
    parser.add_argument(
        "--build-lock-prefix",
        default=os.environ.get("AREAL_BUILD_LOCK_PREFIX") or DEFAULT_BUILD_LOCK_PREFIX,
        help="local-cargo.py 构建信号量锁前缀",
    )
    parser.add_argument(
        "--build-slots",
        type=int,
        default=parse_build_slots(),
        help="local-cargo.py 构建信号量槽位数（默认读取 AREAL_BUILD_SLOTS 或 2）",
    )
    parser.add_argument("--apply", action="store_true", help="实际删除超额的最旧未使用构建产物")
    parser.add_argument("--dry-run", action="store_true", help="仅预览计划，不删除任何文件（默认）")
    parser.add_argument("--json", action="store_true", help="以 JSON 格式输出报告")
    args = parser.parse_args(argv)

    if args.apply and args.dry_run:
        parser.error("--apply and --dry-run cannot be used together")
    if not math.isfinite(args.max_cargo_gib) or args.max_cargo_gib < 0:
        parser.error("--max-cargo-gib must be finite and nonnegative")
    if args.build_slots < 1:
        parser.error("--build-slots must be >= 1")

    cargo_home = (
        args.cargo_home.expanduser()
        if args.cargo_home is not None
        else Path(os.environ.get("CARGO_HOME") or (Path.home() / ".cargo")).expanduser()
    )
    targets_dir = (
        args.targets_dir.expanduser() if args.targets_dir is not None else cargo_home / "targets"
    )
    nsh_target_dir = (
        args.nsh_target_dir.expanduser()
        if args.nsh_target_dir is not None
        else cargo_home / "nsh-target"
    )

    report = enforce_cargo_budget(
        targets_dir=targets_dir,
        nsh_target_dir=nsh_target_dir,
        cargo_home=cargo_home,
        max_cargo_gib=args.max_cargo_gib,
        apply=args.apply,
        build_lock_prefix=args.build_lock_prefix,
        build_slots=args.build_slots,
    )

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(
            f"[disk-gc] mode={report['mode']} budget={args.max_cargo_gib:.2f} GiB "
            f"before={_fmt_gib(report['beforeBytes'])} after={_fmt_gib(report['afterBytes'])} "
            f"reclaimed={_fmt_gib(report['reclaimedBytes'])} withinBudget={report['withinBudget']}"
        )
        print(
            f"[disk-gc] pruned={len(report['pruned'])} retained={len(report['retained'])} "
            f"skippedLocked={len(report['skippedLocked'])}"
        )
        for item in report["skippedLocked"]:
            print(f"  [locked] {item['path']} ({item['reason']})")
        for item in report["pruned"][:20]:
            print(f"  [prune] {_fmt_gib(item['bytes']):>10}  {item['path']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
