"""本地 Cargo 目标目录磁盘上限回收（scripts/disk-gc.py）单元测试。"""

from __future__ import annotations

import fcntl
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/disk-gc.py"
SPEC = importlib.util.spec_from_file_location("disk_gc", SCRIPT)
disk_gc = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = disk_gc
SPEC.loader.exec_module(disk_gc)


def _write_sized(path: Path, size_bytes: int, mtime: float) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"a" * size_bytes)
    os.utime(path, (mtime, mtime))
    os.utime(path.parent, (mtime, mtime))


class DiskGcBudgetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="areal-disk-gc-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.cargo_home = self.root / "cargo-home"
        self.targets = self.cargo_home / "targets"
        self.nsh_target = self.cargo_home / "nsh-target"
        self.targets.mkdir(parents=True)
        self.nsh_target.mkdir(parents=True)
        self.lock_prefix = str(self.root / "build.lock")

    def run_cli(
        self,
        *args: str,
        include_cargo_home: bool = True,
        env_override: dict[str, str | None] | None = None,
    ) -> dict[str, object]:
        cmd = [
            sys.executable,
            str(SCRIPT),
            "--build-lock-prefix",
            self.lock_prefix,
            "--json",
        ]
        if include_cargo_home:
            cmd.extend(["--cargo-home", str(self.cargo_home)])
        cmd.extend(args)
        env = dict(os.environ)
        if env_override:
            for key, value in env_override.items():
                if value is None:
                    env.pop(key, None)
                else:
                    env[key] = value
        proc = subprocess.run(
            cmd,
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        return json.loads(proc.stdout)

    def test_under_budget_does_not_prune_even_with_apply(self):
        now = time.time()
        f1 = self.targets / "proj-a/debug/deps/liba.rlib"
        f2 = self.nsh_target / "debug/deps/libb.rlib"
        _write_sized(f1, 4096, now - 1000)
        _write_sized(f2, 4096, now - 500)

        report = self.run_cli("--max-cargo-gib", "1", "--apply")
        self.assertEqual(report["mode"], "applied")
        self.assertTrue(report["withinBudget"])
        self.assertEqual(report["pruned"], [])
        self.assertTrue(f1.exists() and f2.exists())

    def test_dry_run_and_apply_prune_oldest_across_both_roots_honoring_last_use(self):
        now = time.time()
        # 3 个各 2 MiB 的单元，合计 6 MiB；预算 3 MiB 时应淘汰最旧 2 个（保留最新 1 个）。
        unit_size = 2 * 1024 * 1024
        oldest = self.targets / "proj-a/release/build/crate-x/hash-old"
        _write_sized(oldest / "out.bin", unit_size, now - 10)
        # .cargo-last-use 优先级高于内部文件 mtime，标记为最旧。
        _write_sized(oldest / ".cargo-last-use", 0, now - 5000)

        middle = self.nsh_target / "debug/incremental"
        _write_sized(middle / "session.bin", unit_size, now - 3000)
        (self.nsh_target / "debug/.cargo-lock").touch()

        newest = self.targets / "proj-b/release/build/crate-y/hash-new"
        _write_sized(newest / "out.bin", unit_size, now - 100)
        _write_sized(newest / ".cargo-last-use", 0, now - 100)

        budget_gib = (3 * 1024 * 1024) / (1024**3)
        preview = self.run_cli("--max-cargo-gib", str(budget_gib))
        self.assertEqual(preview["mode"], "dry-run")
        self.assertTrue(preview["withinBudget"])
        self.assertEqual(
            [item["path"] for item in preview["pruned"]],
            [str(oldest), str(middle)],
        )
        # dry-run 不删除任何文件。
        self.assertTrue(oldest.exists() and middle.exists() and newest.exists())

        applied = self.run_cli("--max-cargo-gib", str(budget_gib), "--apply")
        self.assertEqual(applied["mode"], "applied")
        self.assertTrue(applied["withinBudget"])
        self.assertFalse(oldest.exists())
        self.assertFalse(middle.exists())
        self.assertTrue(newest.exists())
        # Cargo 锁文件必须保留。
        self.assertTrue((self.nsh_target / "debug/.cargo-lock").exists())

    def test_active_cargo_flock_protects_live_build_profile(self):
        now = time.time()
        unit_size = 2 * 1024 * 1024
        locked_profile = self.nsh_target / "debug"
        locked_profile.mkdir(parents=True)
        lock_file = locked_profile / ".cargo-lock"
        lock_file.touch()
        locked_deps = locked_profile / "deps"
        _write_sized(locked_deps / "active.rlib", unit_size, now - 9000)

        unlocked_dir = self.targets / "proj-idle/debug/deps"
        _write_sized(unlocked_dir / "idle.rlib", unit_size, now - 1000)
        (self.targets / "proj-idle/debug/.cargo-lock").touch()

        # 用真实子进程持有 .cargo-lock 独占 flock，模拟活跃构建。
        holder = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import fcntl, os, sys; "
                "fd = os.open(sys.argv[1], os.O_RDWR); "
                "fcntl.flock(fd, fcntl.LOCK_EX); "
                "print('LOCKED', flush=True); "
                "sys.stdin.readline()",
                str(lock_file),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            self.assertEqual(holder.stdout.readline().strip(), "LOCKED")
            budget_gib = (2.5 * 1024 * 1024) / (1024**3)
            report = self.run_cli("--max-cargo-gib", str(budget_gib), "--apply")
            self.assertEqual(
                [item["path"] for item in report["skippedLocked"]],
                [str(locked_deps)],
            )
            self.assertEqual(
                [item["path"] for item in report["pruned"]],
                [str(unlocked_dir)],
            )
            self.assertTrue(locked_deps.exists())
            self.assertFalse(unlocked_dir.exists())
        finally:
            if holder.stdin:
                holder.stdin.write("\n")
                holder.stdin.flush()
                holder.stdin.close()
            if holder.stdout:
                holder.stdout.close()
            holder.wait(timeout=10)

    def test_active_build_semaphore_blocks_lockless_profile(self):
        now = time.time()
        unit_size = 2 * 1024 * 1024
        lockless = self.targets / "proj-nolock/release/build/crate/hash-1"
        _write_sized(lockless / "blob.o", unit_size, now - 5000)
        _write_sized(lockless / ".cargo-last-use", 0, now - 5000)

        slot0 = Path(f"{self.lock_prefix}.0")
        slot0.touch()
        fd = os.open(slot0, os.O_RDWR)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            report = self.run_cli("--max-cargo-gib", "0", "--apply")
            self.assertEqual(report["pruned"], [])
            self.assertEqual(
                [item["path"] for item in report["skippedLocked"]],
                [str(lockless)],
            )
            self.assertTrue(lockless.exists())
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

    def test_symlink_target_dir_is_skipped_without_following(self):
        outside = self.root / "outside-secret"
        outside.mkdir()
        sentinel = outside / "keep.txt"
        sentinel.write_text("never delete\n")
        symlink_dir = self.targets / "proj-link"
        symlink_dir.symlink_to(outside)

        report = self.run_cli("--max-cargo-gib", "0", "--apply")
        self.assertEqual(report["pruned"], [])
        self.assertTrue(sentinel.exists())

    def test_symlink_cargo_home_ancestor_never_deletes_outside_files(self):
        fake_home = self.root / "fake-home"
        fake_home.mkdir()
        outside = self.root / "outside-cargo"
        sentinel_doc = outside / "targets/docs/keep.txt"
        sentinel_rlib = outside / "targets/proj-a/debug/deps/liba.rlib"
        _write_sized(sentinel_doc, 4096, time.time() - 5000)
        _write_sized(sentinel_rlib, 4096, time.time() - 5000)
        (fake_home / ".cargo").symlink_to(outside)

        report = self.run_cli(
            "--max-cargo-gib",
            "0",
            "--apply",
            include_cargo_home=False,
            env_override={"HOME": str(fake_home), "CARGO_HOME": None},
        )
        self.assertEqual(report["pruned"], [])
        self.assertTrue(sentinel_doc.exists())
        self.assertTrue(sentinel_rlib.exists())
        targets_root = next(r for r in report["roots"] if r["name"] == "cargo-targets")
        self.assertEqual(targets_root["status"], "skipped-symlink")

    def test_physical_path_cannot_bypass_symlinked_approved_roots(self):
        for name, option in (("targets", "--targets-dir"), ("nsh-target", "--nsh-target-dir")):
            with self.subTest(root=name):
                home = self.root / name
                (home / ".cargo").mkdir(parents=True)
                outside = home / "outside"
                sentinel = outside / "project/aarch64-apple-darwin/debug/deps/active.rlib"
                _write_sized(sentinel, 4096, time.time())
                (home / ".cargo" / name).symlink_to(outside)
                report = self.run_cli(
                    option,
                    str(outside),
                    "--apply",
                    "--max-cargo-gib",
                    "0",
                    include_cargo_home=False,
                    env_override={"HOME": str(home), "CARGO_HOME": None},
                )
                self.assertTrue(sentinel.exists())
                self.assertEqual(report["pruned"], [])
                root = next(r for r in report["roots"] if r["path"] == str(outside))
                self.assertEqual(root["status"], "skipped-symlink")

    def test_dotdot_escaping_targets_dir_never_deletes_documents(self):
        fake_home = self.root / "home-dotdot"
        (fake_home / ".cargo/targets").mkdir(parents=True)
        docs_file = fake_home / "Documents/userdata.txt"
        docs_rlib = fake_home / "Documents/proj/debug/deps/lib.rlib"
        _write_sized(docs_file, 4096, time.time() - 5000)
        _write_sized(docs_rlib, 4096, time.time() - 5000)

        escaped = str(fake_home / ".cargo/targets/../../Documents")
        report = self.run_cli(
            "--targets-dir",
            escaped,
            "--max-cargo-gib",
            "0",
            "--apply",
            include_cargo_home=False,
            env_override={"HOME": str(fake_home), "CARGO_HOME": None},
        )
        self.assertEqual(report["pruned"], [])
        self.assertTrue(docs_file.exists())
        self.assertTrue(docs_rlib.exists())
        targets_root = next(r for r in report["roots"] if r["name"] == "cargo-targets")
        self.assertNotEqual(targets_root["status"], "scanned")

    def test_unclassified_children_inside_targets_are_never_deleted(self):
        sentinel = self.targets / "docs/keep.txt"
        _write_sized(sentinel, 4096, time.time() - 5000)

        report = self.run_cli("--max-cargo-gib", "0", "--apply")
        self.assertEqual(report["pruned"], [])
        self.assertTrue(sentinel.exists())

    def test_generic_cache_names_alone_do_not_identify_cargo_profiles(self):
        sentinels = [
            self.targets / name
            for name in (
                "docs/tmp/keep.txt",
                "site/build/assets/keep.txt",
                "other/deps/keep.txt",
                "debug/incremental/keep.txt",
                "project/.fingerprint/keep.txt",
            )
        ]
        for sentinel in sentinels:
            _write_sized(sentinel, 4096, time.time())
        report = self.run_cli("--apply", "--max-cargo-gib", "0")
        self.assertEqual(report["pruned"], [])
        self.assertTrue(all(path.exists() for path in sentinels))

    def test_active_intermediate_locks_protect_nested_build_hash(self):
        project = self.targets / "project"
        unit = project / "debug/build/crate/hash-1"
        for directory in (unit.parent, unit.parent.parent, self.targets):
            with self.subTest(directory=directory):
                _write_sized(unit / "active.o", 4096, time.time())
                (unit / ".cargo-last-use").touch()
                lock = directory / ".cargo-lock"
                with lock.open("w") as holder:
                    fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    args = ("--targets-dir", str(project)) if directory == self.targets else ()
                    report = self.run_cli("--apply", "--max-cargo-gib", "0", *args)
                lock.unlink()
                self.assertTrue((unit / "active.o").exists())
                self.assertEqual(report["pruned"], [])
                self.assertEqual([item["path"] for item in report["skippedLocked"]], [str(unit)])
                self.assertIn(str(lock), report["skippedLocked"][0]["reason"])

    def test_intermediate_locks_are_held_through_hash_removal(self):
        unit = self.targets / "project/debug/build/crate/hash-1"
        _write_sized(unit / "active.o", 4096, time.time())
        (unit / ".cargo-last-use").touch()
        locks = [unit.parent / ".cargo-lock", unit.parent.parent / ".cargo-lock"]
        for lock in locks:
            lock.touch()
        real_rmtree = disk_gc.shutil.rmtree

        def checked_rmtree(path):
            self.assertEqual(path, unit)
            for lock in locks:
                with lock.open("r+") as probe, self.assertRaises(BlockingIOError):
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            real_rmtree(path)

        with patch.object(disk_gc.shutil, "rmtree", side_effect=checked_rmtree):
            disk_gc.enforce_cargo_budget(
                targets_dir=self.targets,
                nsh_target_dir=None,
                cargo_home=self.cargo_home,
                max_cargo_gib=0,
                apply=True,
                build_lock_prefix=self.lock_prefix,
            )
        self.assertFalse(unit.exists())
        for lock in locks:
            with lock.open("r+") as probe:
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_target_triple_three_level_cargo_lock_protects_live_build(self):
        now = time.time()
        locked_profile = self.targets / "project/aarch64-apple-darwin/debug"
        locked_profile.mkdir(parents=True)
        lock_file = locked_profile / ".cargo-lock"
        lock_file.touch()
        active_deps = locked_profile / "deps"
        _write_sized(active_deps / "active.rlib", 4096, now - 9000)

        holder = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import fcntl, os, sys; "
                "fd = os.open(sys.argv[1], os.O_RDWR); "
                "fcntl.flock(fd, fcntl.LOCK_EX); "
                "print('LOCKED', flush=True); "
                "sys.stdin.readline()",
                str(lock_file),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            self.assertEqual(holder.stdout.readline().strip(), "LOCKED")
            report = self.run_cli("--max-cargo-gib", "0", "--apply")
            self.assertEqual(report["pruned"], [])
            self.assertEqual(
                [item["path"] for item in report["skippedLocked"]],
                [str(active_deps)],
            )
            self.assertTrue(lock_file.exists())
            self.assertTrue((active_deps / "active.rlib").exists())
        finally:
            if holder.stdin:
                holder.stdin.write("\n")
                holder.stdin.flush()
                holder.stdin.close()
            if holder.stdout:
                holder.stdout.close()
            holder.wait(timeout=10)

    def test_areal_build_slots_env_protects_slot_two_and_holds_lock_through_delete(self):
        now = time.time()
        lockless = self.targets / "proj-nolock/release/build/crate/hash-1"
        _write_sized(lockless / "blob.o", 4096, now - 5000)
        _write_sized(lockless / ".cargo-last-use", 0, now - 5000)

        slot2 = Path(f"{self.lock_prefix}.2")
        slot2.touch()
        holder = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import fcntl, os, sys; "
                "fd = os.open(sys.argv[1], os.O_RDWR); "
                "fcntl.flock(fd, fcntl.LOCK_EX); "
                "print('LOCKED', flush=True); "
                "sys.stdin.readline()",
                str(slot2),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            self.assertEqual(holder.stdout.readline().strip(), "LOCKED")
            report = self.run_cli(
                "--max-cargo-gib",
                "0",
                "--apply",
                env_override={"AREAL_BUILD_SLOTS": "3"},
            )
            self.assertEqual(report["pruned"], [])
            self.assertEqual(
                [item["path"] for item in report["skippedLocked"]],
                [str(lockless)],
            )
            self.assertTrue(lockless.exists())
        finally:
            if holder.stdin:
                holder.stdin.write("\n")
                holder.stdin.flush()
                holder.stdin.close()
            if holder.stdout:
                holder.stdout.close()
            holder.wait(timeout=10)

        # 验证删除执行期间确实持续持有共享构建排他锁（绝不在 rmtree 前释放）。
        lock_observations: list[int] = []
        real_rmtree = disk_gc.shutil.rmtree

        def checked_rmtree(path, *args, **kwargs):
            probe = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    "import errno, fcntl, os, sys\n"
                    "fd = os.open(sys.argv[1], os.O_RDWR)\n"
                    "try:\n"
                    "  fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
                    "  sys.exit(0)\n"
                    "except OSError as e:\n"
                    "  sys.exit(42 if e.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK) else 1)\n"
                    "finally:\n"
                    "  os.close(fd)\n",
                    str(slot2),
                ],
                check=False,
            )
            lock_observations.append(probe.returncode)
            return real_rmtree(path, *args, **kwargs)

        with patch.object(disk_gc.shutil, "rmtree", side_effect=checked_rmtree):
            report = disk_gc.enforce_cargo_budget(
                targets_dir=self.targets,
                nsh_target_dir=self.nsh_target,
                cargo_home=self.cargo_home,
                max_cargo_gib=0,
                apply=True,
                build_lock_prefix=self.lock_prefix,
                build_slots=3,
            )
        self.assertEqual(len(report["pruned"]), 1)
        self.assertEqual(lock_observations, [42])


if __name__ == "__main__":
    unittest.main()
