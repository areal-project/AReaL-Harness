"""验证 scripts/ci-rust-tools.py 的 SHA-256 校验、tar 安全、mold 探针、缓存回收与 nextest 分片校验。"""

from __future__ import annotations

from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
import re
import runpy
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("ci_rust_tools", ROOT / "scripts/ci-rust-tools.py")
assert SPEC is not None and SPEC.loader is not None
tools = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = tools
SPEC.loader.exec_module(tools)


def _make_tar_gz(entries: list[tuple[str, bytes | None, str | None]]) -> bytes:
    """构造内存 tar.gz；entry 为 (name, file_bytes_or_None, symlink_target_or_None)。"""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for name, content, linkname in entries:
            info = tarfile.TarInfo(name=name)
            if linkname is not None:
                info.type = tarfile.SYMTYPE
                info.linkname = linkname
                archive.addfile(info)
            elif content is None:
                info.type = tarfile.DIRTYPE
                archive.addfile(info)
            else:
                info.size = len(content)
                info.mode = 0o755
                archive.addfile(info, io.BytesIO(content))
    return buffer.getvalue()


def _make_tool_spec(
    tool_name: str,
    member: str,
    binary_bytes: bytes,
    archive_bytes: bytes,
    *,
    os_name: str = "Linux",
    arch: str = "x86_64",
    symlinks: tuple[tuple[str, str], ...] = (),
):
    return tools.ToolSpec(
        tool=tool_name,
        version="v1.0.0-test",
        os_name=os_name,
        arch=arch,
        url=f"https://example.invalid/{tool_name}.tar.gz",
        archive_sha256=hashlib.sha256(archive_bytes).hexdigest(),
        member=member,
        binary_name=tool_name,
        binary_sha256=hashlib.sha256(binary_bytes).hexdigest(),
        symlinks=symlinks,
    )


class PinnedToolInstallerTests(unittest.TestCase):
    def test_pinned_specs_have_real_64_hex_sha256_digests(self):
        required_keys = {
            ("sccache", "Linux", "x86_64"),
            ("sccache", "Darwin", "arm64"),
            ("mold", "Linux", "x86_64"),
            ("cargo-nextest", "Linux", "x86_64"),
        }
        self.assertTrue(required_keys.issubset(tools.PINNED_TOOLS.keys()))
        for key in required_keys:
            spec = tools.PINNED_TOOLS[key]
            self.assertEqual(len(spec.archive_sha256), 64)
            self.assertEqual(len(spec.binary_sha256), 64)
            int(spec.archive_sha256, 16)
            int(spec.binary_sha256, 16)
        self.assertIn(("ld.mold", "mold"), tools.PINNED_TOOLS[("mold", "Linux", "x86_64")].symlinks)

    def test_install_verifies_sha256_skips_cached_hit_and_appends_github_path(self):
        mold_bytes = b"#!/bin/sh\necho mold-test\n"
        mold_archive = _make_tar_gz(
            [
                ("mold-test", None, None),
                ("mold-test/bin", None, None),
                ("mold-test/bin/mold", mold_bytes, None),
                ("mold-test/bin/ld.mold", None, "mold"),
            ]
        )
        mold_spec = _make_tool_spec(
            "mold",
            "mold-test/bin/mold",
            mold_bytes,
            mold_archive,
            symlinks=(("ld.mold", "mold"),),
        )
        downloads: list[str] = []

        def fake_fetch(url: str) -> bytes:
            downloads.append(url)
            return mold_archive

        with (
            tempfile.TemporaryDirectory() as temporary,
            patch.dict(tools.PINNED_TOOLS, {("mold", "Linux", "x86_64"): mold_spec}, clear=True),
        ):
            dest = Path(temporary) / "tools"
            github_path = Path(temporary) / "github_path"
            first = tools.install_tools(
                tools=["mold"],
                dest=dest,
                os_name="Linux",
                arch="x86_64",
                github_path=github_path,
                fetcher=fake_fetch,
            )
            self.assertEqual(downloads, [mold_spec.url])
            self.assertEqual(first["tools"][0]["status"], "installed")
            self.assertTrue(first["githubPathUpdated"])
            installed_bin = dest / "bin/mold"
            self.assertTrue(installed_bin.is_file())
            self.assertTrue(os.access(installed_bin, os.X_OK))
            self.assertEqual(os.readlink(dest / "bin/ld.mold"), "mold")
            self.assertEqual(
                github_path.read_text(encoding="utf-8").splitlines(),
                [str((dest / "bin").resolve())],
            )

            # 二次安装命中本地校验缓存，不得触发重复下载，也不重复写 GITHUB_PATH。
            second = tools.install_tools(
                tools=["mold"],
                dest=dest,
                os_name="Linux",
                arch="x86_64",
                github_path=github_path,
                fetcher=fake_fetch,
            )
            self.assertEqual(len(downloads), 1)
            self.assertEqual(second["tools"][0]["status"], "cached")
            self.assertFalse(second["githubPathUpdated"])

            # 篡改本地缓存二进制后，必须重新下载并覆盖恢复。
            installed_bin.write_bytes(b"corrupted")
            third = tools.install_tools(
                tools=["mold"],
                dest=dest,
                os_name="Linux",
                arch="x86_64",
                github_path=github_path,
                fetcher=fake_fetch,
            )
            self.assertEqual(len(downloads), 2)
            self.assertEqual(third["tools"][0]["status"], "installed")
            self.assertEqual(installed_bin.read_bytes(), mold_bytes)

    def test_sha256_mismatch_fails_closed_before_extraction(self):
        good_bytes = b"good-binary"
        good_archive = _make_tar_gz([("sccache", good_bytes, None)])
        bad_archive = _make_tar_gz([("sccache", b"tampered-binary", None)])
        spec = _make_tool_spec("sccache", "sccache", good_bytes, good_archive)

        with (
            tempfile.TemporaryDirectory() as temporary,
            patch.dict(tools.PINNED_TOOLS, {("sccache", "Linux", "x86_64"): spec}, clear=True),
        ):
            dest = Path(temporary) / "tools"
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                tools.install_tools(
                    tools=["sccache"],
                    dest=dest,
                    os_name="Linux",
                    arch="x86_64",
                    fetcher=lambda _url: bad_archive,
                )
            self.assertFalse((dest / "bin/sccache").exists())

    def test_tar_path_traversal_and_unsafe_symlinks_rejected(self):
        binary_bytes = b"binary"
        malicious_archives = [
            (
                "traversal",
                _make_tar_gz([("../escape", b"evil", None), ("cargo-nextest", binary_bytes, None)]),
            ),
            (
                "absolute",
                _make_tar_gz(
                    [("/etc/passwd", b"evil", None), ("cargo-nextest", binary_bytes, None)]
                ),
            ),
            (
                "escaping-symlink",
                _make_tar_gz(
                    [
                        ("dir/link", None, "../../outside"),
                        ("cargo-nextest", binary_bytes, None),
                    ]
                ),
            ),
            (
                "absolute-symlink",
                _make_tar_gz(
                    [
                        ("dir/link", None, "/bin/sh"),
                        ("cargo-nextest", binary_bytes, None),
                    ]
                ),
            ),
            (
                "target-is-symlink",
                _make_tar_gz(
                    [
                        ("real-bin", binary_bytes, None),
                        ("cargo-nextest", None, "real-bin"),
                    ]
                ),
            ),
        ]
        for label, archive_bytes in malicious_archives:
            with self.subTest(case=label):
                spec = _make_tool_spec(
                    "cargo-nextest", "cargo-nextest", binary_bytes, archive_bytes
                )
                with self.assertRaises(ValueError):
                    tools.extract_verified_binary(archive_bytes, spec)

    def test_unsupported_tool_on_macos_rejected(self):
        with self.assertRaisesRegex(ValueError, "not supported"):
            tools.resolve_tool_spec("mold", "Darwin", "arm64")
        with self.assertRaisesRegex(ValueError, "not supported"):
            tools.resolve_tool_spec("cargo-nextest", "Darwin", "arm64")


class VerifyLinuxMoldTests(unittest.TestCase):
    def test_rejects_conflicting_rustflags_env(self):
        with self.assertRaisesRegex(ValueError, "RUSTFLAGS must be unset"):
            tools.verify_linux_mold(env={"RUSTFLAGS": "-C opt-level=2"})
        with self.assertRaisesRegex(ValueError, "CARGO_ENCODED_RUSTFLAGS must be unset"):
            tools.verify_linux_mold(env={"CARGO_ENCODED_RUSTFLAGS": "-C\x1fopt-level=2"})

    def test_asserts_mold_linker_output(self):
        seen_env: dict[str, str] = {}

        def fake_run(cmd, *, cwd, env, text, capture_output, check):
            seen_env.update(env)
            return subprocess.CompletedProcess(
                cmd, 0, stdout="", stderr="mold 3.0.0 (compatible with GNU ld)\n"
            )

        result = tools.verify_linux_mold(env={"PATH": "/usr/bin"}, runner=fake_run)
        self.assertTrue(result["verified"])
        self.assertEqual(seen_env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER"], "clang")
        self.assertIn("-fuse-ld=mold", seen_env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS"])

        def missing_mold_run(cmd, *, cwd, env, text, capture_output, check):
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="GNU ld 2.42\n")

        with self.assertRaisesRegex(ValueError, "did not report mold"):
            tools.verify_linux_mold(env={"PATH": "/usr/bin"}, runner=missing_mold_run)


class CachePruningTests(unittest.TestCase):
    @staticmethod
    def _entry(
        entry_id: int,
        key: str,
        size: int,
        created_at: str,
        ref: str = "refs/heads/main",
    ) -> dict[str, object]:
        return {
            "id": entry_id,
            "key": key,
            "ref": ref,
            "size_in_bytes": size,
            "created_at": created_at,
            "last_accessed_at": created_at,
        }

    def test_retention_policy_respects_v1_v2_ref_filter_and_unowned_prefixes(self):
        caches = [
            # sccache Linux: 4 条保留最新 2 条
            self._entry(1, "sccache-v1-Linux-X64-lockA-20260401", 800, "2026-04-01T00:00:00Z"),
            self._entry(2, "sccache-v1-Linux-X64-lockA-20260402", 800, "2026-04-02T00:00:00Z"),
            self._entry(3, "sccache-v1-Linux-X64-lockB-20260403", 800, "2026-04-03T00:00:00Z"),
            self._entry(4, "sccache-v1-Linux-X64-lockB-20260404", 800, "2026-04-04T00:00:00Z"),
            # core-prebuilt Linux v1 + v2 共用保留 4 条：旧 v1 自动淘汰
            self._entry(10, "core-prebuilt-v1-Linux-X64-old1", 400, "2026-04-01T00:00:00Z"),
            self._entry(11, "core-prebuilt-v1-Linux-X64-old2", 400, "2026-04-02T00:00:00Z"),
            self._entry(12, "core-prebuilt-v2-Linux-X64-new1", 400, "2026-04-03T00:00:00Z"),
            self._entry(13, "core-prebuilt-v2-Linux-X64-new2", 400, "2026-04-04T00:00:00Z"),
            self._entry(14, "core-prebuilt-v2-Linux-X64-new3", 400, "2026-04-05T00:00:00Z"),
            self._entry(15, "core-prebuilt-v2-Linux-X64-new4", 400, "2026-04-06T00:00:00Z"),
            # gui-tasks-Linux: 4 条保留最新 3 条
            self._entry(20, "gui-tasks-Linux-1", 100, "2026-04-01T00:00:00Z"),
            self._entry(21, "gui-tasks-Linux-2", 100, "2026-04-02T00:00:00Z"),
            self._entry(22, "gui-tasks-Linux-3", 100, "2026-04-03T00:00:00Z"),
            self._entry(23, "gui-tasks-Linux-4", 100, "2026-04-04T00:00:00Z"),
            # 非 main 分支缓存，即使命中前缀也绝对不能删
            self._entry(
                30,
                "sccache-v1-Linux-X64-pr-1",
                800,
                "2026-03-01T00:00:00Z",
                ref="refs/pull/42/merge",
            ),
            self._entry(
                31,
                "core-prebuilt-v1-Linux-X64-pr-1",
                400,
                "2026-03-01T00:00:00Z",
                ref="refs/heads/feature-branch",
            ),
            # 未受管前缀缓存，绝对不能删
            self._entry(40, "node-cache-Linux-1", 500, "2026-03-01T00:00:00Z"),
        ]
        plan = tools.plan_cache_pruning(caches, max_bytes=10_000)
        deleted_ids = {item["id"] for item in plan["toDelete"]}
        self.assertEqual(deleted_ids, {1, 2, 10, 11, 20})
        self.assertEqual(plan["deletedBytes"], 800 + 800 + 400 + 400 + 100)
        self.assertEqual(plan["totalBytesAfter"], plan["totalBytesBefore"] - plan["deletedBytes"])
        self.assertEqual(plan["quotaStatus"], "ok")

    def test_quota_reclaims_retired_and_cold_entries_without_touching_hot_main(self):
        mb = 1_000_000

        def entry(i, key, size):
            return self._entry(i, key, size * mb, f"2026-04-{i:02}T00:00:00Z")

        caches = [
            entry(1, "v0-rust-host-debug-macOS-old", 769),
            entry(2, "sccache-v1-Linux-X64-old", 2000),
            entry(3, "sccache-v1-Linux-X64-new", 2000),
            entry(4, "sccache-v1-macOS-ARM64-new", 1600),
            entry(5, "nsh-sccache-Linux-X64-lock", 200),
            entry(6, "node-cache-Linux-x64-pnpm-lock", 500),
            entry(7, "gui-deps-macOS-ARM64-lock", 500),
            entry(8, "core-prebuilt-v2-Linux-X64-current", 100),
            entry(9, "core-prebuilt-v1-macOS-ARM64-current", 100),
            entry(10, "buildkit-blob-1-sha256:hot", 300),
            entry(11, "buildkit-blob-1-sha256:cold", 2500),
            entry(12, "buildkit-blob-10-other", 50),
        ]
        caches[9]["last_accessed_at"] = "2026-04-12T00:00:00Z"
        plan = tools.plan_cache_pruning(caches)
        removed = {x["id"] for x in plan["toDelete"]}
        self.assertEqual(removed, {1, 2, 11})
        self.assertEqual(plan["quotaStatus"], "ok")
        remaining = [x for x in caches if x["id"] not in removed]
        self.assertEqual(tools.plan_cache_pruning(remaining)["toDelete"], [])
        protected = tools.plan_cache_pruning(remaining, max_bytes=1)
        self.assertEqual([x["id"] for x in protected["toDelete"]], [10])
        self.assertEqual(protected["quotaStatus"], "over_budget")

    def test_closed_pr_cleanup_requires_exact_ref_and_owned_key_and_is_bounded(self):
        def entry(i, key, ref="refs/pull/42/merge"):
            return self._entry(i, key, 100, "2026-04-01T00:00:00Z", ref)

        caches = [
            entry(1, "node-cache-Linux-x64-pnpm-old"),
            entry(2, "v0-rust-host-debug-old"),
            entry(3, "buildkit-blob-1-sha256:old"),
            entry(4, "nsh-sccache-Linux-X64-old"),
            entry(5, "unrelated"),
            entry(6, "buildkit-blob-1-sha256:open", "refs/pull/43/merge"),
            entry(7, "v0-rust-host-debug-tag", "refs/tags/v1"),
            entry(8, "gui-deps-macOS-ARM64-key", "refs/heads/feature"),
        ]
        calls = []

        def fake_gh(cmd, **kwargs):
            calls.append(cmd)
            if "/pulls?" in cmd[-1]:
                payload = [{"number": 42, "state": "closed"}, {"number": 43, "state": "open"}]
            else:
                payload = {"total_count": len(caches), "actions_caches": caches}
            return subprocess.CompletedProcess(cmd, 0, json.dumps(payload), "")

        self.assertEqual(tools.plan_cache_pruning(caches)["toDelete"], [])
        result = tools.prune_caches(
            repo="owner/repo", dry_run=True, include_closed_prs=True, runner=fake_gh
        )
        self.assertEqual({x["id"] for x in result["deleted"]}, {1, 2, 3, 4})
        self.assertEqual(len(calls), 2)
        with self.assertRaises(ValueError):
            tools.prune_caches(
                repo="owner/repo",
                target_ref="refs/heads/feature",
                include_closed_prs=True,
                runner=fake_gh,
            )
        caches.extend(entry(i, f"buildkit-blob-1-sha256:{i}") for i in range(20, 130))
        result = tools.prune_caches(
            repo="owner/repo", dry_run=True, include_closed_prs=True, runner=fake_gh
        )
        self.assertEqual(result["deletedCount"], tools.MAX_CACHE_DELETIONS)
        self.assertTrue(result["truncated"])
        self.assertEqual(result["totalBytesAfter"], 100 * (len(caches) - tools.MAX_CACHE_DELETIONS))

    def _configured_ci_sccache_sizes_mib(self) -> tuple[int, int]:
        """从 .github/workflows/ci.yml 直接读取实际配置的 Linux 与 macOS sccache 上限（MiB）。"""
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        job_blocks: dict[str, str] = {}
        matches = list(re.finditer(r"^  ([a-z0-9-]+):\n", ci_text, re.MULTILINE))
        for idx, match in enumerate(matches):
            start = match.end()
            end = matches[idx + 1].start() if idx + 1 < len(matches) else len(ci_text)
            job_blocks[match.group(1)] = ci_text[start:end]

        def parse_job_mib(job_name: str) -> int:
            block = job_blocks[job_name]
            found = re.findall(r"SCCACHE_CACHE_SIZE=(\d+)([MG])\b", block)
            self.assertEqual(
                len(found), 1, f"{job_name} expected 1 SCCACHE_CACHE_SIZE, got {found}"
            )
            value, unit = found[0]
            return int(value) * (1024 if unit == "G" else 1)

        linux_mib = parse_job_mib("linux-nextest-build")
        for job_name in ("linux-rust-build", "linux-native-schema-build"):
            self.assertEqual(parse_job_mib(job_name), linux_mib, job_name)
        macos_mib = parse_job_mib("native-macos")
        return linux_mib, macos_mib

    def test_next_pair_of_full_sccache_saves_fits_before_post_save_pruning(self):
        mib = 1024**2
        linux_mib, macos_mib = self._configured_ci_sccache_sizes_mib()
        entries = [
            self._entry(1, "gui-deps-macOS-ARM64-current", 400 * mib, "2026-04-01T00:00:00Z"),
            self._entry(2, "node-cache-Linux-current", 250 * mib, "2026-04-01T00:00:00Z"),
        ]
        entries.extend(
            self._entry(i, f"buildkit-blob-1-sha256:{i}", 300 * mib, "2026-04-01T00:00:00Z")
            for i in range(3, 12)
        )
        for day in range(1, 6):
            for offset, (prefix, size) in enumerate(
                [
                    ("sccache-v1-Linux-X64-", linux_mib),
                    ("sccache-v1-macOS-ARM64-", macos_mib),
                    ("core-prebuilt-v2-Linux-X64-", 80),
                    ("core-prebuilt-v1-macOS-ARM64-", 90),
                ]
            ):
                entries.append(
                    self._entry(
                        100 * day + offset,
                        f"{prefix}{day}",
                        size * mib,
                        f"2026-04-0{day}T12:00:00Z",
                    )
                )
            plan = tools.plan_cache_pruning(entries)
            self.assertLess(plan["totalBytesBefore"], 10 * 1024**3, day)
            self.assertGreaterEqual(10 * 1024**3 - plan["totalBytesBefore"], 500 * mib, day)
            self.assertLess(plan["totalBytesAfter"], tools.DEFAULT_MAX_CACHE_BYTES)
            deleted = {x["id"] for x in plan["toDelete"]}
            self.assertTrue(deleted.isdisjoint({1, 2, *range(day * 100, day * 100 + 4)}))
            entries = [x for x in entries if x["id"] not in deleted]

    def test_paired_sccache_and_clippy_cycles_stay_under_budget_with_pruning(self):
        mib = 1024**2
        linux_mib, macos_mib = self._configured_ci_sccache_sizes_mib()
        entries = [
            self._entry(1, "gui-deps-macOS-ARM64-current", 400 * mib, "2026-04-01T00:00:00Z"),
            self._entry(2, "node-cache-Linux-current", 250 * mib, "2026-04-01T00:00:00Z"),
            self._entry(3, "pnpm-Linux-X64-lock1", 300 * mib, "2026-04-01T00:00:00Z"),
        ]
        for day in range(1, 6):
            for offset, (prefix, size) in enumerate(
                [
                    ("sccache-v1-Linux-X64-lock1-d", linux_mib),
                    ("sccache-v1-macOS-ARM64-lock1-d", macos_mib),
                    ("clippy-target-v1-Linux-X64-lock1-d", 400),
                    ("core-prebuilt-v2-Linux-X64-sha", 80),
                    ("core-prebuilt-v1-macOS-ARM64-sha", 90),
                ]
            ):
                entries.append(
                    self._entry(
                        100 * day + offset,
                        f"{prefix}{day}",
                        size * mib,
                        f"2026-04-0{day}T12:00:00Z",
                    )
                )
            if day >= 2:
                entries.append(
                    self._entry(
                        2000 + day,
                        f"buildkit-blob-1-sha256:d{day}",
                        300 * mib,
                        f"2026-04-0{day}T12:00:00Z",
                    )
                )
            plan = tools.plan_cache_pruning(entries)
            self.assertLess(plan["totalBytesBefore"], 10 * 1024**3, day)
            self.assertLess(plan["totalBytesAfter"], tools.DEFAULT_MAX_CACHE_BYTES, day)
            deleted = {x["id"] for x in plan["toDelete"]}
            # 最新一代 Linux/macOS sccache、clippy、双平台 Core 与常驻依赖缓存必须始终保留。
            self.assertTrue(deleted.isdisjoint({1, 2, 3, *range(day * 100, day * 100 + 5)}))
            entries = [x for x in entries if x["id"] not in deleted]

    def test_page_limit_aborts_before_deletion(self):
        def fake_gh(cmd, **kwargs):
            self.assertNotIn("DELETE", cmd)
            page = int(cmd[-1].split("&page=")[1])
            entries = [
                self._entry(i, "v0-rust-host-stale", 10, "2026-04-01T00:00:00Z")
                for i in range(page * 100, page * 100 + 100)
            ]
            payload = {"total_count": 200, "actions_caches": entries}
            return subprocess.CompletedProcess(cmd, 0, json.dumps(payload), "")

        with (
            patch.object(tools, "MAX_CACHE_PAGES", 1),
            self.assertRaisesRegex(RuntimeError, "page limit"),
        ):
            tools.prune_caches(repo="owner/repo", runner=fake_gh)

    def test_release_rotation_is_separate_from_latest_debug_and_core(self):
        keys = [
            "release-sccache-v1-Linux-X64-lockA",
            "release-sccache-v1-Linux-X64-lockB",
            "sccache-v1-Linux-X64-lockB",
            "core-prebuilt-v2-Linux-X64-A",
            "core-prebuilt-v2-Linux-X64-B",
        ]
        caches = [
            self._entry(i, key, 100, f"2026-04-0{i}T00:00:00Z") for i, key in enumerate(keys, 1)
        ]
        self.assertEqual(
            [x["id"] for x in tools.plan_cache_pruning(caches, max_bytes=400)["toDelete"]], [1, 4]
        )

    def test_concurrent_delete_tolerates_only_missing_ids(self):
        def missing(cmd, **kwargs):
            return subprocess.CompletedProcess(cmd, 1, "", "gh: Not Found (HTTP 404)")

        def denied(cmd, **kwargs):
            return subprocess.CompletedProcess(cmd, 1, "", "gh: Forbidden (HTTP 403)")

        tools._gh_delete_cache("owner/repo", 42, runner=missing)
        with self.assertRaises(RuntimeError):
            tools._gh_delete_cache("owner/repo", 42, runner=denied)

    def test_pagination_dry_run_and_delete_invocations(self):
        # 构造跨两页（100 + 2）的缓存列表，验证分页抓取与 dry-run / 实删行为。
        page1 = [
            self._entry(i, f"node-cache-Linux-{i}", 10, f"2026-04-01T00:{i:02d}:00Z")
            for i in range(1, 101)
        ]
        page2 = [
            self._entry(201, "sccache-v1-macOS-ARM64-a", 100, "2026-04-01T00:00:00Z"),
            self._entry(202, "sccache-v1-macOS-ARM64-b", 100, "2026-04-02T00:00:00Z"),
            self._entry(203, "sccache-v1-macOS-ARM64-c", 100, "2026-04-03T00:00:00Z"),
        ]
        delete_calls: list[str] = []

        def fake_gh(cmd, *, cwd, text, capture_output, check):
            if "-X" in cmd and "DELETE" in cmd:
                delete_calls.append(cmd[-1])
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
            endpoint = cmd[-1]
            if endpoint.endswith("&page=1"):
                payload = {"total_count": 103, "actions_caches": page1}
            elif endpoint.endswith("&page=2"):
                payload = {"total_count": 103, "actions_caches": page2}
            else:
                payload = {"total_count": 103, "actions_caches": []}
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")

        dry = tools.prune_caches(
            repo="areal-project/AReaL-Harness",
            max_bytes=2000,
            dry_run=True,
            runner=fake_gh,
        )
        self.assertEqual(dry["totalCount"], 103)
        self.assertEqual(dry["deletedCount"], 1)
        self.assertEqual([item["id"] for item in dry["deleted"]], [201])
        self.assertEqual(delete_calls, [])

        live = tools.prune_caches(
            repo="areal-project/AReaL-Harness",
            max_bytes=2000,
            dry_run=False,
            runner=fake_gh,
        )
        self.assertEqual(live["deletedCount"], 1)
        self.assertEqual(delete_calls, ["repos/areal-project/AReaL-Harness/actions/caches/201"])

    def test_five_publish_cycles_with_lockfile_rotation_stay_under_8gb_budget(self):
        # 模拟 5 个 main 发布周期：包含 Cargo.lock 轮换、Linux v1->v2 迁移及代表性 PR/Node 存量缓存。
        mb = 1_000_000
        next_id = 1
        caches: list[dict[str, object]] = [
            self._entry(1000, "node-cache-Linux-lock1", 650 * mb, "2026-04-01T00:00:00Z"),
            self._entry(1001, "gui-store-macOS-lock1", 750 * mb, "2026-04-01T00:00:00Z"),
            self._entry(
                1002,
                "gui-tasks-Linux-pr-99",
                120 * mb,
                "2026-04-01T00:00:00Z",
                ref="refs/pull/99/merge",
            ),
            # 迁移前遗留的 2 条 Linux v1 prebuilt 缓存
            self._entry(
                1003, "core-prebuilt-v1-Linux-X64-legacy1", 280 * mb, "2026-04-01T01:00:00Z"
            ),
            self._entry(
                1004, "core-prebuilt-v1-Linux-X64-legacy2", 280 * mb, "2026-04-01T02:00:00Z"
            ),
        ]

        for cycle in range(1, 6):
            ts = f"2026-04-0{cycle + 1}T12:00:00Z"
            lock_hash = f"lock{(cycle + 1) // 2}"
            linux_gen = "v1" if cycle == 1 else "v2"
            new_entries = [
                (f"sccache-v1-Linux-X64-{lock_hash}-d{cycle}", 950 * mb),
                (f"sccache-v1-macOS-ARM64-{lock_hash}-d{cycle}", 850 * mb),
                (f"core-prebuilt-{linux_gen}-Linux-X64-sha{cycle}", 280 * mb),
                (f"core-prebuilt-v1-macOS-ARM64-sha{cycle}", 320 * mb),
                (f"gui-tasks-Linux-{lock_hash}-main-{cycle}", 140 * mb),
            ]
            for key, size in new_entries:
                caches.append(self._entry(next_id, key, size, ts))
                next_id += 1

            plan = tools.plan_cache_pruning(caches, max_bytes=tools.DEFAULT_MAX_CACHE_BYTES)
            delete_ids = {item["id"] for item in plan["toDelete"]}
            caches = [item for item in caches if int(item["id"]) not in delete_ids]

            self.assertEqual(plan["quotaStatus"], "ok", f"cycle {cycle} exceeded 8.0 GB budget")
            self.assertLess(plan["totalBytesAfter"], 8_000_000_000)

        # 5 个周期后所有遗留 Linux v1 prebuilt 均已被 4 条最新 v2 自然淘汰，且 PR 缓存未受影响。
        remaining_keys = {str(item["key"]) for item in caches}
        self.assertFalse(
            any(key.startswith("core-prebuilt-v1-Linux-X64-") for key in remaining_keys)
        )
        self.assertIn("gui-tasks-Linux-pr-99", remaining_keys)

    def test_over_budget_reports_status_and_cli_fail_flag(self):
        caches = [self._entry(1, "node-cache-Linux-huge", 8_500_000_000, "2026-04-01T00:00:00Z")]
        plan = tools.plan_cache_pruning(caches, max_bytes=8_000_000_000)
        self.assertEqual(plan["quotaStatus"], "over_budget")
        seen_calls: list[list[str]] = []

        def fake_gh(cmd, *, cwd, text, capture_output, check):
            seen_calls.append(list(cmd))
            payload = {"total_count": 1, "actions_caches": caches}
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")

        stdout = io.StringIO()
        with (
            patch.object(tools.subprocess, "run", side_effect=fake_gh),
            redirect_stdout(stdout),
        ):
            code = tools.main(
                [
                    "prune-caches",
                    "--repo",
                    "areal-project/AReaL-Harness",
                    "--dry-run",
                    "--fail-on-over-budget",
                ]
            )
        self.assertEqual(code, 1)
        self.assertEqual(len(seen_calls), 1)
        reported = json.loads(stdout.getvalue())
        self.assertEqual(reported["quotaStatus"], "over_budget")
        self.assertEqual(reported["totalBytesAfter"], 8_500_000_000)


class NextestPartitionVerificationTests(unittest.TestCase):
    def test_offline_workspace_graph_matches_locked_cargo_metadata(self):
        scope = runpy.run_path(str(ROOT / "scripts/ci-scope.py"))
        owners, reverse = scope["rust_workspace_graph"](ROOT)
        metadata = json.loads(
            subprocess.check_output(
                ["cargo", "metadata", "--no-deps", "--format-version", "1", "--locked"], cwd=ROOT
            )
        )
        members = metadata["packages"]
        self.assertEqual({pkg["id"] for pkg in members}, set(metadata["workspace_members"]))
        self.assertEqual(
            owners,
            {Path(pkg["manifest_path"]).parent.relative_to(ROOT): pkg["name"] for pkg in members},
        )
        expected = {pkg["name"]: set() for pkg in members}
        for pkg in members:
            for dep in pkg["dependencies"]:
                if dep["name"] in expected:
                    expected[dep["name"]].add(pkg["name"])
        self.assertEqual(reverse, expected)

    @staticmethod
    def _nextest_payload(cases: dict[str, dict[str, dict[str, object]]]) -> dict[str, object]:
        return {
            "rust-suites": {
                suite: {"package-name": "areal-engine", "testcases": testcases}
                for suite, testcases in cases.items()
            }
        }

    def test_exact_disjoint_union_passes_and_ignores_mismatched_filter_entries(self):
        unpartitioned = self._nextest_payload(
            {
                "areal-engine::unit": {
                    "alpha": {"ignored": False, "filter-match": {"status": "matches"}},
                    "beta": {"ignored": False, "filter-match": {"status": "matches"}},
                    "gamma": {"ignored": False, "filter-match": {"status": "matches"}},
                    "delta": {"ignored": False, "filter-match": {"status": "matches"}},
                    "filtered_out": {"ignored": False, "filter-match": {"status": "mismatch"}},
                }
            }
        )
        partitions = [
            (
                "count:1/4",
                self._nextest_payload(
                    {
                        "areal-engine::unit": {
                            "alpha": {"filter-match": {"status": "matches"}},
                            "beta": {"filter-match": {"status": "mismatch"}},
                        }
                    }
                ),
            ),
            (
                "count:2/4",
                self._nextest_payload(
                    {"areal-engine::unit": {"beta": {"filter-match": {"status": "matches"}}}}
                ),
            ),
            (
                "count:3/4",
                self._nextest_payload(
                    {"areal-engine::unit": {"gamma": {"filter-match": {"status": "matches"}}}}
                ),
            ),
            (
                "count:4/4",
                self._nextest_payload(
                    {"areal-engine::unit": {"delta": {"filter-match": {"status": "matches"}}}}
                ),
            ),
        ]
        result = tools.verify_nextest_partitions(unpartitioned, partitions)
        self.assertTrue(result["ok"])
        self.assertEqual(result["expectedCount"], 4)
        self.assertEqual(result["unionCount"], 4)
        self.assertEqual(result["missing"], [])
        self.assertEqual(result["extra"], [])
        self.assertEqual(result["duplicates"], {})

    def test_detects_missing_duplicate_and_extra_tests_and_cli_exit_code(self):
        unpartitioned = self._nextest_payload(
            {
                "areal-engine::unit": {
                    "t1": {"filter-match": {"status": "matches"}},
                    "t2": {"filter-match": {"status": "matches"}},
                    "t3": {"filter-match": {"status": "matches"}},
                }
            }
        )
        p1 = self._nextest_payload(
            {
                "areal-engine::unit": {
                    "t1": {"filter-match": {"status": "matches"}},
                    "t2": {"filter-match": {"status": "matches"}},
                }
            }
        )
        p2 = self._nextest_payload(
            {
                "areal-engine::unit": {
                    "t2": {"filter-match": {"status": "matches"}},
                    "t_extra": {"filter-match": {"status": "matches"}},
                }
            }
        )
        with tempfile.TemporaryDirectory() as temporary:
            tmp = Path(temporary)
            u_path = tmp / "unpartitioned.json"
            p1_path = tmp / "p1.json"
            p2_path = tmp / "p2.json"
            u_path.write_text(json.dumps(unpartitioned), encoding="utf-8")
            p1_path.write_text(json.dumps(p1), encoding="utf-8")
            p2_path.write_text(json.dumps(p2), encoding="utf-8")

            stdout = io.StringIO()
            with redirect_stdout(stdout):
                code = tools.main(
                    [
                        "verify-nextest-partitions",
                        "--unpartitioned",
                        str(u_path),
                        "--partitions",
                        str(p1_path),
                        str(p2_path),
                    ]
                )
            self.assertEqual(code, 1)
            report = json.loads(stdout.getvalue())
            self.assertFalse(report["ok"])
            self.assertEqual(report["missing"], ["areal-engine::unit::t3"])
            self.assertEqual(report["extra"], ["areal-engine::unit::t_extra"])
            self.assertEqual(
                list(report["duplicates"].keys()),
                ["areal-engine::unit::t2"],
            )

    def test_parallel_build_nextest_archives_workspace_and_scoped_and_catches_parity_errors(self):
        import threading

        scope = runpy.run_path(str(ROOT / "scripts/ci-scope.py"))
        manifest = json.loads((ROOT / "clients/gui/scripts/test-manifest.json").read_text())

        # 1. 全工作区模式：构建 3 份归档并并行运行 10 条 cargo nextest list，验证严格 disjoint-union。
        full_plan = scope["build_plan"](
            ["core/protocol/src/lib.rs"], {"baseRevision": "base"}, manifest, trusted_pr=False
        )
        full_plan["planHash"] = scope["canonical_plan_hash"](full_plan)

        with tempfile.TemporaryDirectory(prefix="areal-nextest-full-") as tmp_str:
            tmp = Path(tmp_str)
            plan_path = tmp / "plan.json"
            plan_path.write_text(json.dumps(full_plan), encoding="utf-8")
            out_dir = tmp / "out"

            archive_cmds: list[list[str]] = []
            list_cmds: list[list[str]] = []
            active_lists = 0
            peak_lists = 0
            lock = threading.Lock()
            barrier = threading.Barrier(2, timeout=2.0)

            engine_cases = {f"e{i}": {"filter-match": {"status": "matches"}} for i in range(1, 5)}
            host_cases = {f"h{i}": {"filter-match": {"status": "matches"}} for i in range(1, 3)}
            runtime_cases = {"r1": {"filter-match": {"status": "matches"}}}

            def full_runner(cmd, **kwargs):
                nonlocal active_lists, peak_lists
                if cmd[:3] == ["cargo", "nextest", "archive"]:
                    archive_cmds.append(list(cmd))
                    target = Path(cmd[cmd.index("--archive-file") + 1])
                    target.write_bytes(b"zst:" + target.name.encode())
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[:3] == ["cargo", "nextest", "list"]:
                    with lock:
                        list_cmds.append(list(cmd))
                        active_lists += 1
                        peak_lists = max(peak_lists, active_lists)
                    try:
                        barrier.wait()
                    except threading.BrokenBarrierError:
                        pass
                    try:
                        if "--archive-file" not in cmd:
                            payload = self._nextest_payload(
                                {
                                    "areal-engine::unit": engine_cases,
                                    "areal-host::unit": host_cases,
                                    "areal-runtime::unit": runtime_cases,
                                }
                            )
                        else:
                            archive_name = Path(cmd[cmd.index("--archive-file") + 1]).name
                            part = (
                                cmd[cmd.index("--partition") + 1] if "--partition" in cmd else None
                            )
                            if archive_name == "engine-tests.tar.zst":
                                if part is None:
                                    payload = self._nextest_payload(
                                        {"areal-engine::unit": engine_cases}
                                    )
                                else:
                                    idx = part.split(":")[1].split("/")[0]
                                    payload = self._nextest_payload(
                                        {
                                            "areal-engine::unit": {
                                                f"e{idx}": {"filter-match": {"status": "matches"}}
                                            }
                                        }
                                    )
                            elif archive_name == "host-tests.tar.zst":
                                if part is None:
                                    payload = self._nextest_payload(
                                        {"areal-host::unit": host_cases}
                                    )
                                else:
                                    idx = part.split(":")[1].split("/")[0]
                                    payload = self._nextest_payload(
                                        {
                                            "areal-host::unit": {
                                                f"h{idx}": {"filter-match": {"status": "matches"}}
                                            }
                                        }
                                    )
                            else:
                                payload = self._nextest_payload(
                                    {"areal-runtime::unit": runtime_cases}
                                )
                        return subprocess.CompletedProcess(cmd, 0, json.dumps(payload), "")
                    finally:
                        with lock:
                            active_lists -= 1
                raise AssertionError(f"unexpected command: {cmd}")

            result = tools.build_nextest_archives(
                plan_file=plan_path,
                expected_plan_hash=full_plan["planHash"],
                out_dir=out_dir,
                root=ROOT,
                max_workers=4,
                runner=full_runner,
            )
            self.assertTrue(result["passed"])
            self.assertEqual(result["mode"], "workspace")
            self.assertTrue(result["workspaceBuilt"])
            self.assertEqual(set(result["archives"]), {"engine", "host", "runtime"})
            self.assertEqual(len(archive_cmds), 3)
            self.assertTrue(all("--workspace" in cmd for cmd in archive_cmds))
            self.assertEqual(len(list_cmds), 10)
            self.assertGreaterEqual(peak_lists, 2)
            self.assertTrue(result["parity"]["ok"])
            self.assertEqual(set(result["parity"]["checks"]), {"engine", "host", "workspace"})

        # 2. 窄范围 runtime-only 模式：仅构建 runtime-tests.tar.zst，不构建 engine/host，且传递显式 -p。
        rt_plan = scope["build_plan"](
            ["runtime/fs-helper/src/lib.rs"],
            {"baseRevision": "base"},
            manifest,
            trusted_pr=True,
            same_repo_pr=True,
            rust_packages={"areal-runtime-fs"},
        )
        rt_plan["planHash"] = scope["canonical_plan_hash"](rt_plan)

        with tempfile.TemporaryDirectory(prefix="areal-nextest-scoped-") as tmp_str:
            tmp = Path(tmp_str)
            plan_path = tmp / "plan.json"
            plan_path.write_text(json.dumps(rt_plan), encoding="utf-8")
            out_dir = tmp / "out"
            seen_archive_cmds: list[list[str]] = []

            def rt_runner(cmd, **kwargs):
                if cmd[:3] == ["cargo", "nextest", "archive"]:
                    seen_archive_cmds.append(list(cmd))
                    target = Path(cmd[cmd.index("--archive-file") + 1])
                    target.write_bytes(b"zst:runtime-only")
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[:3] == ["cargo", "nextest", "list"]:
                    payload = self._nextest_payload(
                        {
                            "areal-runtime-fs::unit": {
                                "fs_ok": {"filter-match": {"status": "matches"}}
                            }
                        }
                    )
                    return subprocess.CompletedProcess(cmd, 0, json.dumps(payload), "")
                raise AssertionError(f"unexpected command: {cmd}")

            scoped_res = tools.build_nextest_archives(
                plan_file=plan_path,
                expected_plan_hash=rt_plan["planHash"],
                out_dir=out_dir,
                root=ROOT,
                max_workers=2,
                runner=rt_runner,
            )
            self.assertEqual(scoped_res["mode"], "scoped")
            self.assertFalse(scoped_res["workspaceBuilt"])
            self.assertEqual(set(scoped_res["archives"]), {"runtime"})
            self.assertFalse((out_dir / "engine-tests.tar.zst").exists())
            self.assertFalse((out_dir / "host-tests.tar.zst").exists())
            self.assertEqual(len(seen_archive_cmds), 1)
            self.assertNotIn("--workspace", seen_archive_cmds[0])
            self.assertIn("-p", seen_archive_cmds[0])
            self.assertIn("areal-runtime-fs", seen_archive_cmds[0])

        # 3. 窄范围 clients/cli 模式（含 fault-matrix host）并行校验能拦截漏测与重复分片。
        cli_plan = scope["build_plan"](
            ["clients/cli/src/main.rs"],
            {"baseRevision": "base"},
            manifest,
            trusted_pr=True,
            same_repo_pr=True,
            rust_packages={"areal-cli"},
        )
        cli_plan["planHash"] = scope["canonical_plan_hash"](cli_plan)
        cli_nextest_plan = scope["nextest_build_plan"](cli_plan)
        self.assertEqual(cli_nextest_plan["mode"], "scoped")
        self.assertEqual(cli_nextest_plan["archives"], ["host"])
        self.assertEqual(cli_nextest_plan["packages"], ["areal-host", "areal-cli"])

        def cli_overlap_runner(cmd, **kwargs):
            if "--partition" in cmd:
                # 两个分片都返回 c1 且漏掉 c2，必须被并行校验拦截。
                payload = self._nextest_payload(
                    {"areal-cli::unit": {"c1": {"filter-match": {"status": "matches"}}}}
                )
            elif "kind(lib)" in " ".join(cmd):
                payload = self._nextest_payload(
                    {"areal-host::lib": {"fm1": {"filter-match": {"status": "matches"}}}}
                )
            else:
                payload = self._nextest_payload(
                    {
                        "areal-cli::unit": {
                            "c1": {"filter-match": {"status": "matches"}},
                            "c2": {"filter-match": {"status": "matches"}},
                        }
                    }
                )
            return subprocess.CompletedProcess(cmd, 0, json.dumps(payload), "")

        with self.assertRaisesRegex(ValueError, "nextest parity check .* failed"):
            tools.verify_nextest_archives_parity(
                nextest_plan=cli_nextest_plan,
                archive_paths={"host": Path("target/ci/host-tests.tar.zst")},
                cargo_scope_args=["--locked", "-p", "areal-host", "-p", "areal-cli"],
                root=ROOT,
                max_workers=4,
                runner=cli_overlap_runner,
            )


class NativeTestStagingAndVerificationTests(unittest.TestCase):
    def test_stage_and_verify_native_tests_roundtrip_and_container_manifest_compat(self):
        spec = importlib.util.spec_from_file_location(
            "prepare_fast_container", ROOT / "scripts/prepare-fast-container.py"
        )
        assert spec is not None and spec.loader is not None
        prepare_fast = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(prepare_fast)

        with tempfile.TemporaryDirectory(prefix="areal-native-stage-") as temporary:
            tmp = Path(temporary)
            bins_dir = tmp / "cargo-bins"
            bins_dir.mkdir()
            fake_bins = {}
            for name in (
                "workgroup-111",
                "areal_runtime_exec_native-222",
                "areal_runtime-333",
                "provider_replay-444",
                "side_workspace_read-555",
                "areal-runtime-reaper",
            ):
                p = bins_dir / name
                p.write_text(f"#!/bin/sh\necho {name}\n", encoding="utf-8")
                p.chmod(0o755)
                fake_bins[name] = p

            def fake_runner(cmd, **kwargs):
                if "--test" in cmd and "workgroup" in cmd:
                    emitted = [fake_bins["workgroup-111"]]
                elif "areal-runtime-exec-native" in cmd:
                    emitted = [
                        fake_bins["areal_runtime_exec_native-222"],
                        fake_bins["areal_runtime-333"],
                    ]
                elif "--test" in cmd and "provider_replay" in cmd:
                    emitted = [fake_bins["provider_replay-444"]]
                elif "--test" in cmd and "side_workspace_read" in cmd:
                    emitted = [fake_bins["side_workspace_read-555"]]
                else:
                    raise AssertionError(f"unexpected cargo command: {cmd}")
                stdout = "\n".join(
                    json.dumps(
                        {
                            "reason": "compiler-artifact",
                            "profile": {"test": True},
                            "executable": str(path),
                        }
                    )
                    for path in emitted
                )
                return subprocess.CompletedProcess(cmd, 0, stdout, "")

            stage_out = tmp / "staged"
            archive_out = tmp / "linux-native-tests.tar.gz"
            manifest_out = tmp / "native-tests-manifest.json"
            staged = tools.stage_native_tests(
                root=ROOT,
                out_dir=stage_out,
                archive_out=archive_out,
                manifest_out=manifest_out,
                plan_hash="plan-native-1",
                ci_run_id="4242",
                runner=fake_runner,
            )
            self.assertTrue(staged["passed"])
            self.assertEqual(staged["memberCount"], 6)

            extracted_dir = tmp / "extracted"
            verified = tools.verify_native_tests(
                root=ROOT,
                archive_path=archive_out,
                manifest_path=manifest_out,
                dest_dir=extracted_dir,
                expected_manifest_sha256=staged["manifestSha256"],
                expected_plan_hash="plan-native-1",
                expected_ci_run_id="4242",
                reaper_src=fake_bins["areal-runtime-reaper"],
            )
            self.assertTrue(verified["passed"])
            self.assertTrue((extracted_dir / "workgroup").is_file())
            self.assertTrue((extracted_dir / "provider_replay").is_file())
            self.assertTrue((extracted_dir / "side_workspace_read").is_file())
            self.assertTrue((extracted_dir / "areal-runtime-reaper").is_file())

            # 生成的 container-manifest.json 必须直接兼容 prepare-fast-container.py 的严格解析器。
            entries = prepare_fast.collect_prebuilt_test_entries(
                extracted_dir, extracted_dir / "container-manifest.json"
            )
            groups = [group for group, _, _, _ in entries]
            self.assertEqual(
                groups,
                ["native-runtime", "native-runtime", "provider-replay", "side-workspace-read"],
            )

            # 篡改 manifest 必须 fail-closed。
            bad_manifest = tmp / "bad-manifest.json"
            bad_manifest.write_text(
                manifest_out.read_text(encoding="utf-8") + " ", encoding="utf-8"
            )
            with self.assertRaisesRegex(ValueError, "manifest SHA-256 mismatch"):
                tools.verify_native_tests(
                    root=ROOT,
                    archive_path=archive_out,
                    manifest_path=bad_manifest,
                    dest_dir=tmp / "bad-dest",
                    expected_manifest_sha256=staged["manifestSha256"],
                )

    def test_split_default_workspace_reuse_and_feature_gated_native_tests_merge_roundtrip(self):
        spec = importlib.util.spec_from_file_location(
            "prepare_fast_container", ROOT / "scripts/prepare-fast-container.py"
        )
        assert spec is not None and spec.loader is not None
        prepare_fast = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(prepare_fast)

        with tempfile.TemporaryDirectory(prefix="areal-native-split-") as temporary:
            tmp = Path(temporary)
            bins_dir = tmp / "cargo-bins"
            bins_dir.mkdir()
            fake_bins = {}
            for name in (
                "workgroup-111",
                "areal_runtime_exec_native-222",
                "areal_runtime-333",
                "provider_replay-444",
                "side_workspace_read-555",
                "unrelated_test-999",
            ):
                p = bins_dir / name
                p.write_text(f"#!/bin/sh\necho {name}\n", encoding="utf-8")
                p.chmod(0o755)
                fake_bins[name] = p

            default_cmds: list[list[str]] = []

            def workspace_reuse_runner(cmd, **kwargs):
                default_cmds.append(list(cmd))
                lines = [
                    {
                        "reason": "compiler-artifact",
                        "profile": {"test": True},
                        "target": {"kind": ["test"], "name": "workgroup"},
                        "manifest_path": str((ROOT / "core/engine/Cargo.toml").resolve()),
                        "executable": str(fake_bins["workgroup-111"]),
                    },
                    {
                        "reason": "compiler-artifact",
                        "profile": {"test": True},
                        "target": {"kind": ["test"], "name": "side_workspace_read"},
                        "manifest_path": str((ROOT / "core/app-server/Cargo.toml").resolve()),
                        "executable": str(fake_bins["side_workspace_read-555"]),
                    },
                    {
                        "reason": "compiler-artifact",
                        "profile": {"test": True},
                        "target": {"kind": ["test"], "name": "integration"},
                        "manifest_path": str((ROOT / "core/engine/Cargo.toml").resolve()),
                        "executable": str(fake_bins["unrelated_test-999"]),
                    },
                ]
                stdout = "\n".join(json.dumps(item) for item in lines)
                return subprocess.CompletedProcess(cmd, 0, stdout, "")

            feature_cmds: list[list[str]] = []

            def feature_runner(cmd, **kwargs):
                feature_cmds.append(list(cmd))
                if "areal-runtime-exec-native" in cmd:
                    emitted = [
                        fake_bins["areal_runtime_exec_native-222"],
                        fake_bins["areal_runtime-333"],
                    ]
                elif "--test" in cmd and "provider_replay" in cmd:
                    emitted = [fake_bins["provider_replay-444"]]
                else:
                    raise AssertionError(f"unexpected feature-gated cargo command: {cmd}")
                stdout = "\n".join(
                    json.dumps(
                        {
                            "reason": "compiler-artifact",
                            "profile": {"test": True},
                            "executable": str(path),
                        }
                    )
                    for path in emitted
                )
                return subprocess.CompletedProcess(cmd, 0, stdout, "")

            default_archive = tmp / "linux-native-default-tests.tar.gz"
            default_manifest = tmp / "native-default-tests-manifest.json"
            staged_default = tools.stage_native_tests(
                root=ROOT,
                out_dir=tmp / "staged-default",
                archive_out=default_archive,
                manifest_out=default_manifest,
                plan_hash="plan-split-1",
                ci_run_id="9001",
                group_set="default",
                workspace_reuse=True,
                runner=workspace_reuse_runner,
            )
            self.assertEqual(staged_default["groupSet"], "default")
            self.assertTrue(staged_default["workspaceReuse"])
            self.assertEqual(len(default_cmds), 1)
            self.assertIn("--workspace", default_cmds[0])
            self.assertEqual(staged_default["memberCount"], 3)

            feature_archive = tmp / "linux-native-tests.tar.gz"
            feature_manifest = tmp / "native-tests-manifest.json"
            staged_feature = tools.stage_native_tests(
                root=ROOT,
                out_dir=tmp / "staged-feature",
                archive_out=feature_archive,
                manifest_out=feature_manifest,
                plan_hash="plan-split-1",
                ci_run_id="9001",
                group_set="feature-gated",
                runner=feature_runner,
            )
            self.assertEqual(staged_feature["groupSet"], "feature-gated")
            self.assertEqual(len(feature_cmds), 2)
            self.assertEqual(staged_feature["memberCount"], 4)

            # feature-gated 禁止 workspace_reuse（防止把默认特性二进制误当特性门控产物）。
            with self.assertRaisesRegex(ValueError, "workspace_reuse is only permitted"):
                tools.stage_native_tests(
                    root=ROOT,
                    out_dir=tmp / "bad-reuse",
                    archive_out=tmp / "bad.tar.gz",
                    manifest_out=tmp / "bad.json",
                    group_set="feature-gated",
                    workspace_reuse=True,
                    runner=feature_runner,
                )

            merged_dir = tmp / "merged"
            verified = tools.verify_native_tests(
                root=ROOT,
                archive_path=feature_archive,
                manifest_path=feature_manifest,
                dest_dir=merged_dir,
                expected_manifest_sha256=staged_feature["manifestSha256"],
                group_set="feature-gated",
                default_archive_path=default_archive,
                default_manifest_path=default_manifest,
                expected_default_manifest_sha256=staged_default["manifestSha256"],
                expected_plan_hash="plan-split-1",
                expected_ci_run_id="9001",
            )
            self.assertTrue(verified["passed"])
            self.assertEqual(verified["memberCount"], 6)
            self.assertTrue((merged_dir / "workgroup").is_file())
            self.assertTrue((merged_dir / "provider_replay").is_file())
            self.assertTrue((merged_dir / "side_workspace_read").is_file())

            # 合并后的 container-manifest.json 与 prepare-fast-container.py 100% 兼容。
            entries = prepare_fast.collect_prebuilt_test_entries(
                merged_dir, merged_dir / "container-manifest.json"
            )
            self.assertEqual(
                [group for group, _, _, _ in entries],
                ["native-runtime", "native-runtime", "provider-replay", "side-workspace-read"],
            )

            # 互换 default 与 feature-gated 归档必须因 groupSet 校验失败而 fail-closed。
            with self.assertRaisesRegex(ValueError, "groupSet mismatch"):
                tools.verify_native_tests(
                    root=ROOT,
                    archive_path=default_archive,
                    manifest_path=default_manifest,
                    dest_dir=tmp / "wrong-set",
                    expected_manifest_sha256=staged_default["manifestSha256"],
                    group_set="feature-gated",
                    default_archive_path=feature_archive,
                    default_manifest_path=feature_manifest,
                    expected_default_manifest_sha256=staged_feature["manifestSha256"],
                )

            # 篡改 default manifest 摘要必须 fail-closed。
            with self.assertRaisesRegex(ValueError, "manifest SHA-256 mismatch"):
                tools.verify_native_tests(
                    root=ROOT,
                    archive_path=feature_archive,
                    manifest_path=feature_manifest,
                    dest_dir=tmp / "bad-default-sha",
                    expected_manifest_sha256=staged_feature["manifestSha256"],
                    group_set="feature-gated",
                    default_archive_path=default_archive,
                    default_manifest_path=default_manifest,
                    expected_default_manifest_sha256="0" * 64,
                )

    def test_verify_linux_mold_unsets_rustc_wrapper(self):
        seen_envs: list[dict[str, str]] = []

        def fake_runner(cmd, **kwargs):
            seen_envs.append(dict(kwargs["env"]))
            return subprocess.CompletedProcess(cmd, 0, "", "mold 3.0.0")

        res = tools.verify_linux_mold(
            env={"PATH": os.environ.get("PATH", ""), "RUSTC_WRAPPER": "sccache"},
            runner=fake_runner,
        )
        self.assertTrue(res["verified"])
        self.assertNotIn("RUSTC_WRAPPER", seen_envs[0])


class ClippyTargetPruneTests(unittest.TestCase):
    def test_prune_clippy_target_strips_workspace_and_preserves_third_party_deps(self):
        with tempfile.TemporaryDirectory(prefix="areal-clippy-prune-") as tmp_str:
            tmp = Path(tmp_str)
            root = tmp / "repo"
            (root / "core/host").mkdir(parents=True)
            (root / "Cargo.toml").write_text(
                '[workspace]\nmembers = ["core/host"]\n', encoding="utf-8"
            )
            (root / "core/host/Cargo.toml").write_text(
                '[package]\nname = "areal-host"\nversion = "0.1.0"\n', encoding="utf-8"
            )

            target_dir = root / "target/debug"
            for sub in (
                ".fingerprint/areal-host-0123456789abcdef",
                ".fingerprint/tokio-fedcba9876543210",
                "build/areal-host-0123456789abcdef",
                "build/libsqlite3-sys-fedcba9876543210/out",
                "deps",
                "incremental",
                "examples",
            ):
                (target_dir / sub).mkdir(parents=True, exist_ok=True)

            # 顶层可执行与无关目录
            (target_dir / "areal").write_bytes(b"X" * 64)
            (target_dir / "incremental/junk").write_bytes(b"Y" * 32)
            (target_dir / "examples/demo").write_bytes(b"Z" * 16)

            # 工作区 fingerprint / build / deps（含外部集成测试目标通过 .d 识别）
            (target_dir / ".fingerprint/areal-host-0123456789abcdef/lib").write_bytes(b"w" * 20)
            (target_dir / "build/areal-host-0123456789abcdef/output").write_bytes(b"w" * 20)
            (target_dir / "deps/libareal_host-0123456789abcdef.rmeta").write_bytes(b"w" * 100)
            (target_dir / "deps/libareal_host-0123456789abcdef.d").write_text(
                f"{target_dir}/deps/libareal_host-0123456789abcdef.rmeta: core/host/src/lib.rs\n",
                encoding="utf-8",
            )
            (target_dir / "deps/integration-aaaaaaaaaaaaaaaa.rmeta").write_bytes(b"w" * 120)
            (target_dir / "deps/integration-aaaaaaaaaaaaaaaa.d").write_text(
                f"{target_dir}/deps/integration-aaaaaaaaaaaaaaaa.rmeta: {root.resolve()}/core/host/tests/integration.rs\n",
                encoding="utf-8",
            )

            # 第三方依赖 fingerprint / build / deps 必须完整保留
            (target_dir / ".fingerprint/tokio-fedcba9876543210/lib").write_bytes(b"t" * 25)
            (target_dir / "build/libsqlite3-sys-fedcba9876543210/out/libsqlite3.a").write_bytes(
                b"t" * 200
            )
            (target_dir / "deps/libtokio-fedcba9876543210.rmeta").write_bytes(b"t" * 150)
            (target_dir / "deps/libtokio-fedcba9876543210.d").write_text(
                f"{target_dir}/deps/libtokio-fedcba9876543210.rmeta: /home/runner/.cargo/registry/src/tokio/src/lib.rs\n",
                encoding="utf-8",
            )

            result = tools.prune_clippy_target(target_dir, root=root)
            self.assertEqual(result["workspacePackages"], ["areal-host"])
            self.assertGreater(result["removedBytes"], 0)
            self.assertLess(result["bytesAfter"], result["bytesBefore"])

            # 已移除工作区产物与非缓存目录
            self.assertFalse((target_dir / "areal").exists())
            self.assertFalse((target_dir / "incremental").exists())
            self.assertFalse((target_dir / "examples").exists())
            self.assertFalse((target_dir / ".fingerprint/areal-host-0123456789abcdef").exists())
            self.assertFalse((target_dir / "build/areal-host-0123456789abcdef").exists())
            self.assertFalse((target_dir / "deps/libareal_host-0123456789abcdef.rmeta").exists())
            self.assertFalse((target_dir / "deps/integration-aaaaaaaaaaaaaaaa.rmeta").exists())
            self.assertFalse((target_dir / "deps/integration-aaaaaaaaaaaaaaaa.d").exists())

            # 完整保留第三方依赖元数据、build-script 输出与 fingerprint
            self.assertTrue((target_dir / ".fingerprint/tokio-fedcba9876543210/lib").is_file())
            self.assertTrue(
                (target_dir / "build/libsqlite3-sys-fedcba9876543210/out/libsqlite3.a").is_file()
            )
            self.assertTrue((target_dir / "deps/libtokio-fedcba9876543210.rmeta").is_file())
            self.assertTrue((target_dir / "deps/libtokio-fedcba9876543210.d").is_file())

    def test_clippy_target_cache_bucket_keeps_latest_two_generations_on_main(self):
        caches = [
            {
                "id": 1,
                "key": "clippy-target-v1-Linux-X64-hashA-2026-04-01",
                "ref": "refs/heads/main",
                "size_in_bytes": 300_000_000,
                "created_at": "2026-04-01T00:00:00Z",
                "last_accessed_at": "2026-04-01T00:00:00Z",
            },
            {
                "id": 2,
                "key": "clippy-target-v1-Linux-X64-hashA-2026-04-02",
                "ref": "refs/heads/main",
                "size_in_bytes": 300_000_000,
                "created_at": "2026-04-02T00:00:00Z",
                "last_accessed_at": "2026-04-02T00:00:00Z",
            },
            {
                "id": 3,
                "key": "clippy-target-v1-Linux-X64-hashB-2026-04-03",
                "ref": "refs/heads/main",
                "size_in_bytes": 300_000_000,
                "created_at": "2026-04-03T00:00:00Z",
                "last_accessed_at": "2026-04-03T00:00:00Z",
            },
        ]
        plan = tools.plan_cache_pruning(caches, max_bytes=2_000_000_000)
        self.assertEqual([item["id"] for item in plan["toDelete"]], [1])
        self.assertEqual(plan["buckets"]["clippy-target-Linux-X64"]["kept"], 2)

    def test_cli_imports_and_runs_help_without_tomllib(self):
        script_path = ROOT / "scripts/ci-rust-tools.py"
        for argv in (
            ["--help"],
            ["install", "--help"],
            ["verify-linux-mold", "--help"],
            ["build-nextest-archives", "--help"],
            ["stage-native-tests", "--help"],
            ["verify-native-tests", "--help"],
        ):
            with self.subTest(argv=argv):
                result = subprocess.run(
                    [
                        sys.executable,
                        "-S",
                        "-c",
                        (
                            "import runpy, sys; "
                            "sys.modules['tomllib'] = None; "
                            "script = sys.argv[1]; "
                            "sys.argv = [script, *sys.argv[2:]]; "
                            "runpy.run_path(script, run_name='__main__')"
                        ),
                        str(script_path),
                        *argv,
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("usage:", result.stdout.lower())


if __name__ == "__main__":
    unittest.main()
