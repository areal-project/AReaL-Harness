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
from contextlib import contextmanager
from dataclasses import dataclass
import errno
import json
import math
import os
from pathlib import Path
import shutil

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
    profile_dir: Path
    path: Path
    size_bytes: int
    last_activity: float


def _within(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


def _is_protected_cargo_subdir(path: Path) -> bool:
    resolved = path.resolve()
    home = Path.home().resolve()
    protected = (
        home / ".areal",
        home / ".cargo" / "registry",
        home / ".cargo" / "bin",
        home / ".cargo" / "git",
        home / "Library" / "Application Support" / "AReaL Harness GUI",
        home / "Library" / "Application Support" / "AReaL Harness GUI Dev",
    )
    return any(_within(resolved, prefix) for prefix in protected)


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


def _find_profile_lock_files(profile_dir: Path, root: Path) -> list[Path]:
    locks: list[Path] = []
    current = profile_dir
    root_resolved = root.resolve()
    while True:
        if current.is_dir() and not current.is_symlink():
            for name in CARGO_LOCK_NAMES:
                candidate = current / name
                if os.path.lexists(candidate):
                    locks.append(candidate)
        if current.resolve() == root_resolved or current.parent == current:
            break
        current = current.parent
    return locks


def _probe_build_semaphore_busy(lock_prefix: str | None, slots: int) -> str | None:
    if fcntl is None or not lock_prefix:
        return None
    candidates = [f"{lock_prefix}.queue", *(f"{lock_prefix}.{idx}" for idx in range(max(1, slots)))]
    for path_str in candidates:
        path = Path(path_str)
        if not os.path.lexists(path):
            continue
        if path.is_symlink():
            return f"symlink build semaphore lock refused: {path}"
        fd = None
        try:
            fd = os.open(path, os.O_RDWR | getattr(os, "O_NOFOLLOW", 0))
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
                return f"active build semaphore lock: {path}"
            return f"unable to probe build semaphore lock {path}: {exc}"
        finally:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
    return None


@contextmanager
def acquire_unit_locks(
    unit: ArtifactUnit,
    *,
    build_lock_prefix: str | None,
    build_slots: int,
):
    """获取目录所属构建锁；若锁正被活跃构建持有，返回 (False, reason) 而不阻塞。"""
    if fcntl is None:
        yield True, None
        return
    lock_files = _find_profile_lock_files(unit.profile_dir, unit.root)
    if not lock_files:
        busy_reason = _probe_build_semaphore_busy(build_lock_prefix, build_slots)
        if busy_reason:
            yield False, busy_reason
            return
        yield True, None
        return

    fds: list[int] = []
    try:
        for lock_path in lock_files:
            if lock_path.is_symlink():
                yield False, f"symlink cargo lock refused: {lock_path}"
                return
            try:
                fd = os.open(lock_path, os.O_RDWR | getattr(os, "O_NOFOLLOW", 0))
            except OSError as exc:
                yield False, f"cannot open cargo lock {lock_path}: {exc}"
                return
            fds.append(fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                if exc.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
                    yield False, f"active cargo lock: {lock_path}"
                    return
                yield False, f"cargo lock error on {lock_path}: {exc}"
                return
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


def _collect_profile_units(root_name: str, root: Path, profile_dir: Path) -> list[ArtifactUnit]:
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
            has_last_use_layout = any((g / ".cargo-last-use").exists() for g in nested)
            if has_last_use_layout:
                for hash_dir in nested:
                    if not _within(hash_dir.resolve(), root_resolved):
                        continue
                    size = directory_size_bytes(hash_dir)
                    if size > 0:
                        units.append(
                            ArtifactUnit(
                                root_name=root_name,
                                root=root_resolved,
                                profile_dir=profile_dir,
                                path=hash_dir,
                                size_bytes=size,
                                last_activity=_latest_activity_mtime(hash_dir),
                            )
                        )
            else:
                if not _within(child.resolve(), root_resolved):
                    continue
                size = directory_size_bytes(child)
                if size > 0:
                    units.append(
                        ArtifactUnit(
                            root_name=root_name,
                            root=root_resolved,
                            profile_dir=profile_dir,
                            path=child,
                            size_bytes=size,
                            last_activity=_latest_activity_mtime(child),
                        )
                    )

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
                    profile_dir=profile_dir,
                    path=cache_dir,
                    size_bytes=size,
                    last_activity=_latest_activity_mtime(cache_dir),
                )
            )
    return units


def collect_cargo_units(root_name: str, root: Path) -> list[ArtifactUnit]:
    """收集指定 Cargo target 根目录下的可回收构建单元（绝不穿越符号链接或根外路径）。"""
    if root.is_symlink() or not root.is_dir() or _is_protected_cargo_subdir(root):
        return []
    root_resolved = root.resolve()
    units: list[ArtifactUnit] = []
    for child in sorted(root_resolved.iterdir()):
        if child.name in PRESERVED_METADATA_NAMES or child.is_symlink():
            continue
        if not child.is_dir() or not _within(child.resolve(), root_resolved):
            continue
        # 既支持 <root>/<profile>/{build,incremental,deps,...}（如 nsh-target/debug），
        # 也支持 <root>/<project>/<profile>/{build,incremental,deps,...}（如 targets/AReaL-Harness-xxx/release）。
        has_direct_cache = any(
            (child / name).is_dir() and not (child / name).is_symlink()
            for name in CACHE_SUBDIR_NAMES
        ) or any(os.path.lexists(child / lock_name) for lock_name in CARGO_LOCK_NAMES)
        child_units: list[ArtifactUnit] = []
        if has_direct_cache:
            child_units.extend(_collect_profile_units(root_name, root_resolved, child))
        for sub in sorted(child.iterdir()):
            if sub.name in PRESERVED_METADATA_NAMES or sub.name in CACHE_SUBDIR_NAMES:
                continue
            if sub.is_symlink() or not sub.is_dir():
                continue
            if any(
                (sub / name).is_dir() and not (sub / name).is_symlink()
                for name in CACHE_SUBDIR_NAMES
            ) or any(os.path.lexists(sub / lock_name) for lock_name in CARGO_LOCK_NAMES):
                child_units.extend(_collect_profile_units(root_name, root_resolved, sub))
        if child_units:
            units.extend(child_units)
        else:
            # 顶层缓存子目录（如 tmp/ 或无标准子目录的陈旧目标目录）按整体作为单元参与预算淘汰。
            size = directory_size_bytes(child)
            if size > 0:
                units.append(
                    ArtifactUnit(
                        root_name=root_name,
                        root=root_resolved,
                        profile_dir=child,
                        path=child,
                        size_bytes=size,
                        last_activity=_latest_activity_mtime(child),
                    )
                )
    return units


def enforce_cargo_budget(
    *,
    targets_dir: Path | None,
    nsh_target_dir: Path | None,
    max_cargo_gib: float = DEFAULT_MAX_CARGO_GIB,
    apply: bool = False,
    build_lock_prefix: str | None = DEFAULT_BUILD_LOCK_PREFIX,
    build_slots: int = DEFAULT_BUILD_SLOTS,
) -> dict[str, object]:
    if not math.isfinite(max_cargo_gib) or max_cargo_gib < 0:
        raise ValueError("--max-cargo-gib must be finite and nonnegative")
    max_bytes = int(max_cargo_gib * GIB)

    named_roots: list[tuple[str, Path]] = []
    if targets_dir is not None:
        named_roots.append(("cargo-targets", targets_dir))
    if nsh_target_dir is not None:
        named_roots.append(("cargo-nsh-target", nsh_target_dir))

    root_reports: list[dict[str, object]] = []
    all_units: list[ArtifactUnit] = []
    before_bytes = 0
    for name, raw_root in named_roots:
        if raw_root.is_symlink():
            root_reports.append(
                {"name": name, "path": str(raw_root), "status": "skipped-symlink", "bytes": 0}
            )
            continue
        if not raw_root.exists():
            root_reports.append(
                {"name": name, "path": str(raw_root), "status": "missing", "bytes": 0}
            )
            continue
        if not raw_root.is_dir():
            root_reports.append(
                {"name": name, "path": str(raw_root), "status": "not-a-directory", "bytes": 0}
            )
            continue
        resolved_root = raw_root.resolve()
        if _is_protected_cargo_subdir(resolved_root):
            root_reports.append(
                {
                    "name": name,
                    "path": str(resolved_root),
                    "status": "skipped-protected",
                    "bytes": 0,
                }
            )
            continue
        root_bytes = directory_size_bytes(resolved_root)
        before_bytes += root_bytes
        root_reports.append(
            {"name": name, "path": str(resolved_root), "status": "scanned", "bytes": root_bytes}
        )
        all_units.extend(collect_cargo_units(name, resolved_root))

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
        if unit.path.is_symlink() or not _within(unit.path.resolve(), unit.root):
            skipped_locked.append({**entry, "reason": "unsafe-or-symlink"})
            continue
        with acquire_unit_locks(
            unit, build_lock_prefix=build_lock_prefix, build_slots=build_slots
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
        default=DEFAULT_BUILD_SLOTS,
        help="local-cargo.py 构建信号量槽位数",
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
