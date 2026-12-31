"""自定义 target-dir、预编译 schema 复用与预编译容器测试复用单测。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "desktop_schemas", ROOT / "scripts/desktop-schemas.py"
)
schemas = importlib.util.module_from_spec(spec)
spec.loader.exec_module(schemas)

container_spec = importlib.util.spec_from_file_location(
    "prepare_fast_container", ROOT / "scripts/prepare-fast-container.py"
)
prepare_container = importlib.util.module_from_spec(container_spec)
container_spec.loader.exec_module(prepare_container)


def _write_executable(path: Path, content: str, *, mode: int = 0o755) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(mode)
    return path


class SchemaArtifactTests(unittest.TestCase):
    def setUp(self):
        self.cache = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(
            patch.dict(
                os.environ, {"AREAL_CI_CACHE_DIR": str(self.cache), "CI": "", "GITHUB_ACTIONS": ""}
            )
        )

    def test_repository_cache_namespace_and_fallback(self):
        first, second, linked = (self.cache / name for name in ("first", "second", "linked"))
        for root in (first, second):
            subprocess.run(["git", "init", "-q", root], check=True)
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "-qm",
                "empty",
                "--allow-empty",
            ],
            cwd=first,
            check=True,
        )
        subprocess.run(["git", "worktree", "add", "-q", "--detach", linked], cwd=first, check=True)
        self.assertEqual(schemas.ci_cache_root(first), self.cache)
        for flag in ("CI", "GITHUB_ACTIONS"):
            with patch.dict(os.environ, {flag: "true"}):
                self.assertEqual(schemas.ci_cache_root(first), first / "target/ci")
        with patch.dict(
            os.environ,
            {
                "AREAL_CI_CACHE_DIR": "",
                "HOME": str(self.cache),
                "XDG_CACHE_HOME": str(self.cache / "xdg"),
            },
        ):
            slug = hashlib.sha256(os.fsencode((first / ".git").resolve())).hexdigest()[:16]
            for platform, location in (("linux", "xdg"), ("darwin", "Library/Caches")):
                with patch.object(schemas.sys, "platform", platform):
                    expected = self.cache / location / "areal-harness/ci" / slug
                    self.assertEqual(schemas.ci_cache_root(first), expected)
                    self.assertEqual(schemas.ci_cache_root(linked), expected)
                    self.assertNotEqual(schemas.ci_cache_root(second), expected)
            with patch.object(Path, "mkdir", side_effect=PermissionError):
                self.assertEqual(schemas.ci_cache_root(first), first / "target/ci")

    def test_configure_local_sccache_auto_detect_opt_out_and_shared_dir(self):
        schemas._SCCACHE_PROBE_CACHE.clear()
        repo = self.cache / "repo-sccache"
        linked = self.cache / "repo-sccache-wt"
        subprocess.run(["git", "init", "-q", repo], check=True)
        subprocess.run(["git", "-C", repo, "config", "core.fsmonitor", "false"], check=True)
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "-qm",
                "empty",
                "--allow-empty",
            ],
            cwd=repo,
            check=True,
        )
        subprocess.run(["git", "worktree", "add", "-q", "--detach", linked], cwd=repo, check=True)
        self.addCleanup(
            lambda: subprocess.run(
                ["git", "-C", repo, "worktree", "remove", "--force", linked],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        )

        # 未安装 sccache 时静默 no-op。
        env_missing = {"PATH": str(self.cache / "empty-bin")}
        self.assertEqual(schemas.configure_local_sccache(repo, env_missing), {})
        self.assertNotIn("RUSTC_WRAPPER", env_missing)

        # 健康 sccache（真实执行传入的 rustc -vV）时自动配置 RUSTC_WRAPPER 与跨 worktree 共享 SCCACHE_DIR。
        fake_bin = self.cache / "bin"
        probe_log = self.cache / "probe.log"
        _write_executable(
            fake_bin / "rustc",
            "#!/bin/sh\necho 'rustc 1.100.0 (fixture)'\n",
        )
        fake_sccache = _write_executable(
            fake_bin / "sccache",
            f'#!/bin/sh\necho "$SCCACHE_DIR" >> "{probe_log}"\nexec "$@"\n',
        )
        env_primary = {"PATH": str(fake_bin)}
        env_linked = {"PATH": str(fake_bin)}
        applied_primary = schemas.configure_local_sccache(repo, env_primary)
        applied_linked = schemas.configure_local_sccache(linked, env_linked)
        self.assertEqual(applied_primary["RUSTC_WRAPPER"], str(fake_sccache))
        self.assertEqual(applied_linked["RUSTC_WRAPPER"], str(fake_sccache))
        self.assertEqual(applied_primary["SCCACHE_DIR"], applied_linked["SCCACHE_DIR"])
        self.assertEqual(env_primary["SCCACHE_DIR"], str(self.cache / "sccache"))
        # 同一 (wrapper, rustc, cache_dir) 组合命中进程内探测缓存，不重复探测。
        self.assertEqual(len(probe_log.read_text(encoding="utf-8").splitlines()), 1)

        # AREAL_DISABLE_SCCACHE=1 显式关闭。
        env_disabled = {"PATH": str(fake_bin), "AREAL_DISABLE_SCCACHE": "1"}
        self.assertEqual(schemas.configure_local_sccache(repo, env_disabled), {})
        self.assertNotIn("RUSTC_WRAPPER", env_disabled)

        # 已有 RUSTC_WRAPPER（含显式空串）绝不覆盖。
        for existing in ("", "/custom/wrapper"):
            env_existing = {"PATH": str(fake_bin), "RUSTC_WRAPPER": existing}
            self.assertEqual(schemas.configure_local_sccache(repo, env_existing), {})
            self.assertEqual(env_existing["RUSTC_WRAPPER"], existing)

        # CI 环境不自动改写。
        with patch.dict(os.environ, {"CI": "true"}):
            env_ci = {"PATH": str(fake_bin)}
            self.assertEqual(schemas.configure_local_sccache(repo, env_ci), {})
            self.assertNotIn("RUSTC_WRAPPER", env_ci)

        # 探测失败（非零退出、SIGKILL 信号与超时）必须保持不包装，且不泄漏 SCCACHE_DIR/RUSTC_WRAPPER。
        for name, script in (
            ("nonzero", "#!/bin/sh\nexit 2\n"),
            ("sigkill", "#!/bin/sh\nkill -9 $$\n"),
            ("timeout", "#!/bin/sh\nsleep 10\n"),
        ):
            with self.subTest(failure=name):
                schemas._SCCACHE_PROBE_CACHE.clear()
                bad_bin = self.cache / f"bad-{name}"
                _write_executable(bad_bin / "rustc", "#!/bin/sh\necho 'rustc 1.100.0'\n")
                _write_executable(bad_bin / "sccache", script)
                env_bad = {
                    "PATH": f"{bad_bin}:/usr/bin:/bin",
                    "AREAL_SCCACHE_PROBE_TIMEOUT": "0.2",
                }
                self.assertEqual(schemas.configure_local_sccache(repo, env_bad), {})
                self.assertNotIn("RUSTC_WRAPPER", env_bad)
                self.assertNotIn("SCCACHE_DIR", env_bad)

        # 回退检测主检出 `.local/tools/sccache/bin/sccache`。
        schemas._SCCACHE_PROBE_CACHE.clear()
        local_tool = _write_executable(
            repo / ".local/tools/sccache/bin/sccache",
            '#!/bin/sh\nexec "$@"\n',
        )
        rustc_only = self.cache / "rustc-only"
        _write_executable(rustc_only / "rustc", "#!/bin/sh\necho 'rustc 1.100.0'\n")
        env_local = {"PATH": str(rustc_only)}
        applied_local = schemas.configure_local_sccache(linked, env_local)
        self.assertEqual(applied_local["RUSTC_WRAPPER"], str(local_tool.resolve()))

        # R3 P2：PATH 上有健康的默认 rustc，但显式 RUSTC 被包装器拒绝或不可解析时必须保守不包装。
        schemas._SCCACHE_PROBE_CACHE.clear()
        selective_bin = self.cache / "selective-bin"
        _write_executable(selective_bin / "rustc", "#!/bin/sh\necho 'rustc 1.100.0 (path)'\n")
        rejected_rustc = _write_executable(
            self.cache / "alt-compilers/rejected-rustc",
            "#!/bin/sh\necho 'rustc 1.100.0 (explicit rejected)'\n",
        )
        accepted_rustc = _write_executable(
            self.cache / "alt-compilers/accepted-rustc",
            "#!/bin/sh\necho 'rustc 1.100.0 (explicit accepted)'\n",
        )
        selective_probe_log = self.cache / "selective-probe.log"
        selective_sccache = _write_executable(
            selective_bin / "sccache",
            f'#!/bin/sh\necho "$1" >> "{selective_probe_log}"\n'
            f'if [ "$1" = "{rejected_rustc}" ]; then exit 2; fi\n'
            'exec "$@"\n',
        )
        # 1) 显式 RUSTC 被 sccache 拒绝：即使 PATH 上的 rustc 健康，也绝不启用 RUSTC_WRAPPER。
        env_rejected_rustc = {
            "PATH": f"{selective_bin}:/usr/bin:/bin",
            "RUSTC": str(rejected_rustc),
        }
        self.assertEqual(schemas.configure_local_sccache(repo, env_rejected_rustc), {})
        self.assertNotIn("RUSTC_WRAPPER", env_rejected_rustc)
        self.assertNotIn("SCCACHE_DIR", env_rejected_rustc)

        # 2) 显式 RUSTC 无法解析为可执行文件：保守跳过自动包装，不回退探测 PATH 上的 rustc。
        env_missing_rustc = {
            "PATH": f"{selective_bin}:/usr/bin:/bin",
            "RUSTC": str(self.cache / "alt-compilers/nonexistent-rustc"),
        }
        self.assertEqual(schemas.configure_local_sccache(repo, env_missing_rustc), {})
        self.assertNotIn("RUSTC_WRAPPER", env_missing_rustc)

        # 3) 显式 RUSTC 被 sccache 接受：探测并启用包装，记录的被测编译器为显式 RUSTC 而非 PATH rustc。
        env_accepted_rustc = {
            "PATH": f"{selective_bin}:/usr/bin:/bin",
            "RUSTC": str(accepted_rustc),
        }
        applied_accepted = schemas.configure_local_sccache(repo, env_accepted_rustc)
        self.assertEqual(applied_accepted["RUSTC_WRAPPER"], str(selective_sccache))
        self.assertEqual(
            selective_probe_log.read_text(encoding="utf-8").splitlines(),
            [str(rejected_rustc), str(accepted_rustc)],
        )

        # 4) 显式相对路径 RUSTC（如 ./rustc、subdir/rustc 与符号链接）：按 cwd 解析为绝对路径、绝不丢掉目录语境落回 PATH，也不解引用 rustup 代理链接。
        schemas._SCCACHE_PROBE_CACHE.clear()
        cwd_dir = self.cache / "rel-rustc-cwd"
        _write_executable(cwd_dir / "rustc", "#!/bin/sh\necho 'rustc 1.100.0 (cwd)'\n")
        _write_executable(
            cwd_dir / "bin/custom-rustc",
            "#!/bin/sh\necho 'rustc 1.100.0 (subdir)'\n",
        )
        proxy_target = _write_executable(
            self.cache / "rustup-proxy-target",
            "#!/bin/sh\necho 'rustc 1.100.0 (proxy)'\n",
        )
        (cwd_dir / "rustc-link").symlink_to(proxy_target)

        rel_path_bin = self.cache / "rel-path-bin"
        _write_executable(rel_path_bin / "rustc", "#!/bin/sh\necho 'rustc 1.100.0 (path)'\n")
        rel_probe_log = self.cache / "rel-probe.log"
        prev_cwd = os.getcwd()
        os.chdir(cwd_dir)
        try:
            real_cwd = os.getcwd()
            expected_dot_rustc = os.path.join(real_cwd, "rustc")
            expected_subdir_rustc = os.path.join(real_cwd, "bin", "custom-rustc")
            expected_link_rustc = os.path.join(real_cwd, "rustc-link")
            rel_sccache = _write_executable(
                rel_path_bin / "sccache",
                f'#!/bin/sh\necho "$1" >> "{rel_probe_log}"\n'
                f'if [ "$1" = "{expected_dot_rustc}" ]; then exit 2; fi\n'
                'exec "$@"\n',
            )

            # ./rustc 被包装器拒绝：即使 PATH 上存在健康 rustc，也必须传出带目录的绝对路径并保持不包装。
            env_dot_rejected = {
                "PATH": f"{rel_path_bin}:/usr/bin:/bin",
                "RUSTC": "./rustc",
            }
            self.assertEqual(schemas.configure_local_sccache(repo, env_dot_rejected), {})
            self.assertNotIn("RUSTC_WRAPPER", env_dot_rejected)
            self.assertNotIn("SCCACHE_DIR", env_dot_rejected)

            # ./missing-rustc 不存在：直接保守跳过，不触发探测也不落回 PATH。
            env_dot_missing = {
                "PATH": f"{rel_path_bin}:/usr/bin:/bin",
                "RUSTC": "./missing-rustc",
            }
            self.assertEqual(schemas.configure_local_sccache(repo, env_dot_missing), {})
            self.assertNotIn("RUSTC_WRAPPER", env_dot_missing)

            # bin/custom-rustc 与 ./rustc-link 均保留各自目录/符号链接名而非解引用目标。
            env_subdir = {
                "PATH": f"{rel_path_bin}:/usr/bin:/bin",
                "RUSTC": "bin/custom-rustc",
            }
            self.assertEqual(
                schemas.configure_local_sccache(repo, env_subdir)["RUSTC_WRAPPER"],
                str(rel_sccache),
            )
            env_link = {
                "PATH": f"{rel_path_bin}:/usr/bin:/bin",
                "RUSTC": "./rustc-link",
            }
            self.assertEqual(
                schemas.configure_local_sccache(repo, env_link)["RUSTC_WRAPPER"],
                str(rel_sccache),
            )
            self.assertEqual(
                rel_probe_log.read_text(encoding="utf-8").splitlines(),
                [expected_dot_rustc, expected_subdir_rustc, expected_link_rustc],
            )
        finally:
            os.chdir(prev_cwd)

    def test_local_cargo_wrapper_applies_healthy_sccache_falls_back_on_kill_and_preserves_exit(
        self,
    ):
        local_cargo = ROOT / "scripts/local-cargo.py"
        # 1. 健康 sccache：向 cargo 传入 RUSTC_WRAPPER 与 SCCACHE_DIR。
        healthy_bin = self.cache / "lc-healthy"
        _write_executable(healthy_bin / "rustc", "#!/bin/sh\necho 'rustc 1.100.0'\n")
        sccache = _write_executable(healthy_bin / "sccache", '#!/bin/sh\nexec "$@"\n')
        _write_executable(
            healthy_bin / "cargo",
            '#!/bin/sh\necho "WRAP=${RUSTC_WRAPPER-__UNSET__}"\necho "DIR=${SCCACHE_DIR-__UNSET__}"\necho "ARGS=$*"\nexit "${FAKE_CARGO_EXIT:-0}"\n',
        )
        env_base = {
            "PATH": f"{healthy_bin}:/usr/bin:/bin",
            "AREAL_CI_CACHE_DIR": str(self.cache / "shared"),
            "CI": "",
            "GITHUB_ACTIONS": "",
        }
        ok = subprocess.run(
            [os.sys.executable, str(local_cargo), "build", "--release"],
            cwd=ROOT,
            env=env_base,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertEqual(
            ok.stdout.splitlines(),
            [
                f"WRAP={sccache}",
                f"DIR={self.cache / 'shared/sccache'}",
                "ARGS=build --release",
            ],
        )
        # 2. 真实 cargo/rustc 编译失败绝不吞掉退出码。
        failed = subprocess.run(
            [os.sys.executable, str(local_cargo), "build"],
            cwd=ROOT,
            env={**env_base, "FAKE_CARGO_EXIT": "101"},
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(failed.returncode, 101)

        # 3. SIGKILL 杀死的 sccache：保持不包装，cargo 仍正常执行。
        killed_bin = self.cache / "lc-killed"
        _write_executable(killed_bin / "rustc", "#!/bin/sh\necho 'rustc 1.100.0'\n")
        _write_executable(killed_bin / "sccache", "#!/bin/sh\nkill -9 $$\n")
        _write_executable(
            killed_bin / "cargo",
            '#!/bin/sh\necho "WRAP=${RUSTC_WRAPPER-__UNSET__}"\n',
        )
        unwrapped = subprocess.run(
            [os.sys.executable, str(local_cargo), "check"],
            cwd=ROOT,
            env={**env_base, "PATH": f"{killed_bin}:/usr/bin:/bin"},
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(unwrapped.returncode, 0, unwrapped.stderr)
        self.assertEqual(unwrapped.stdout.splitlines(), ["WRAP=__UNSET__"])

    def test_configure_local_sccache_sets_per_dir_0700_uds_cache_size_and_non_incremental(self):
        import stat

        schemas._SCCACHE_PROBE_CACHE.clear()
        fake_bin = self.cache / "uds-bin"
        _write_executable(fake_bin / "rustc", "#!/bin/sh\necho 'rustc 1.100.0'\n")
        _write_executable(fake_bin / "sccache", '#!/bin/sh\nexec "$@"\n')
        dir_a = self.cache / "sccache-a"
        dir_b = self.cache / "sccache-b"

        env_a = {
            "PATH": str(fake_bin),
            "SCCACHE_DIR": str(dir_a),
            "CARGO_INCREMENTAL": "1",
        }
        applied_a = schemas.configure_local_sccache(ROOT, env_a)
        self.assertEqual(applied_a["SCCACHE_CACHE_SIZE"], "20G")
        self.assertEqual(applied_a["CARGO_INCREMENTAL"], "0")
        self.assertEqual(env_a["CARGO_INCREMENTAL"], "0")
        if os.name == "posix":
            uds_a = env_a["SCCACHE_SERVER_UDS"]
            self.assertLessEqual(len(uds_a.encode("utf-8")), 96)
            uds_parent = Path(uds_a).parent
            st = uds_parent.lstat()
            self.assertTrue(stat.S_ISDIR(st.st_mode))
            self.assertEqual(stat.S_IMODE(st.st_mode), 0o700)
            if hasattr(os, "getuid"):
                self.assertEqual(st.st_uid, os.getuid())

            # Distinct SCCACHE_DIR gets a distinct SCCACHE_SERVER_UDS so temp dirs cannot poison durable daemons.
            env_b = {"PATH": str(fake_bin), "SCCACHE_DIR": str(dir_b)}
            schemas.configure_local_sccache(ROOT, env_b)
            self.assertNotEqual(env_b["SCCACHE_SERVER_UDS"], uds_a)

        # Explicit SCCACHE_SERVER_PORT is respected and never overwritten with UDS.
        env_port = {
            "PATH": str(fake_bin),
            "SCCACHE_DIR": str(dir_a),
            "SCCACHE_SERVER_PORT": "4299",
        }
        schemas.configure_local_sccache(ROOT, env_port)
        self.assertEqual(env_port["SCCACHE_SERVER_PORT"], "4299")
        self.assertNotIn("SCCACHE_SERVER_UDS", env_port)

        # AREAL_DISABLE_SCCACHE=1 leaves env untouched.
        env_disabled = {
            "PATH": str(fake_bin),
            "SCCACHE_DIR": str(dir_a),
            "AREAL_DISABLE_SCCACHE": "1",
            "CARGO_INCREMENTAL": "1",
        }
        self.assertEqual(schemas.configure_local_sccache(ROOT, env_disabled), {})
        self.assertNotIn("RUSTC_WRAPPER", env_disabled)
        self.assertNotIn("SCCACHE_SERVER_UDS", env_disabled)
        self.assertEqual(env_disabled["CARGO_INCREMENTAL"], "1")

    def test_existing_read_only_cache_falls_back_to_local_directory(self):
        root = self.cache / "repo"
        root.mkdir()
        self.cache.chmod(0o555)
        try:
            if os.access(self.cache, os.W_OK):
                self.enterContext(
                    patch.object(tempfile, "NamedTemporaryFile", side_effect=PermissionError)
                )
            self.assertEqual(schemas.ci_cache_root(root), root / "target/ci")
        finally:
            self.cache.chmod(0o755)

    def test_shared_cache_errors_retry_locally_only_before_yield(self):
        root = self.cache / "repo"
        shared = self.cache / "schema-bin-cache"
        shared.mkdir()
        lock = shared / ".lock"
        lock.mkdir()
        self.enterContext(patch.object(schemas, "ROOT", root))
        self.enterContext(patch.object(schemas, "schema_fingerprint", return_value="a" * 64))

        def build(directory):
            for _, example, *_ in schemas.GENERATORS:
                _write_executable(directory / example, "#!/bin/sh\nexit 0\n")

        self.enterContext(patch.object(schemas, "build_generators", side_effect=build))
        local = (root / "target/ci").resolve()
        with schemas.schema_executables(None) as binaries:
            self.assertTrue(all(path.is_relative_to(local) for path in binaries.values()))
        lock.rmdir()
        with patch.object(os, "replace", side_effect=PermissionError):
            with schemas.schema_executables(None) as binaries:
                self.assertTrue(all(path.is_relative_to(local) for path in binaries.values()))
        with self.assertRaisesRegex(PermissionError, "verification failed"):
            with schemas.schema_executables(None):
                raise PermissionError("verification failed")

    def test_atomic_output_never_exposes_partial_writes(self):
        path = self.cache / "receipt.json"

        def publish(n):
            with schemas.atomic_output(path) as pending:
                pending.write_text(json.dumps([n] * 1024))
            values = json.loads(path.read_text())
            self.assertEqual(values, [values[0]] * 1024)

        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(publish, range(40)))
        self.assertEqual(list(self.cache.iterdir()), [path])

    def test_prune_retains_current_five_others_and_recent_entries(self):
        entries = [self.cache / f"{i:064x}" for i in range(9)]
        for i, entry in enumerate(entries):
            entry.mkdir()
            os.utime(entry, (i, i))
        with patch.object(schemas.time, "time", return_value=902):
            schemas.prune_generators(self.cache, entries[0])
            self.assertEqual(set(self.cache.iterdir()), set(entries) - {entries[1]})
        schemas.prune_generators(self.cache, entries[0])
        self.assertEqual(set(self.cache.iterdir()), {entries[0], *entries[-5:]})

    def test_custom_target_with_stale_default_executes_fresh_artifact(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "schemas").mkdir()
            (root / "schemas/fixture.json").write_text('{"fresh":true}')
            stale = root / "target/debug/examples/fixture"
            fresh = root / "custom/debug/examples/fixture"
            for path, body in [(stale, '{"stale":true}'), (fresh, '{"fresh":true}')]:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(body)
            calls = []

            def execute(command, **kwargs):
                calls.append(command)
                if command[0] == "cargo":
                    return json.dumps(
                        {
                            "reason": "compiler-artifact",
                            "target": {"name": "fixture", "kind": ["example"]},
                            "executable": str(fresh),
                        }
                    )
                return Path(command[0]).read_bytes()

            with (
                patch.dict(os.environ, {schemas.PREBUILT_DIR_ENV: ""}, clear=False),
                patch.object(schemas, "ROOT", root),
                patch.object(schemas, "GENERATORS", [("fixture", "fixture", [], "fixture.json")]),
                patch.object(schemas, "schema_fingerprint", return_value="a" * 64),
                patch.object(schemas.subprocess, "check_output", side_effect=execute),
                patch("sys.argv", ["desktop-schemas.py"]),
            ):
                schemas.main()
            cached = self.cache / "schema-bin-cache" / ("a" * 64) / "fixture"
            self.assertEqual(calls[1][0], str(cached.resolve()))
            self.assertEqual(cached.read_bytes(), fresh.read_bytes())
            self.assertNotIn(str(stale), [item for command in calls for item in command])

    def test_cache_hit_still_generates_and_compares_and_transitive_inputs_invalidate(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for package in ("generator", "middle", "leaf"):
                directory = root / package
                (directory / "src").mkdir(parents=True)
                (directory / "src/lib.rs").write_text("")
                (directory / "Cargo.toml").write_text(
                    f'[package]\nname="{package}"\nversion="0.1.0"\n'
                )
            for package, child in [("generator", "middle"), ("middle", "leaf")]:
                with (root / package / "Cargo.toml").open("a") as manifest:
                    manifest.write(f'[dependencies]\n{child}={{path="../{child}"}}\n')
            (root / "Cargo.toml").write_text(
                '[workspace]\nmembers=["generator", "middle", "leaf"]\nresolver="2"\n'
            )
            subprocess.run(["cargo", "generate-lockfile", "--offline"], cwd=root, check=True)
            (root / "schemas").mkdir()
            committed = root / "schemas/fixture.json"
            committed.write_text("{}")

            def build(destination):
                for binary in ("desktop-schema", "service-schema"):
                    _write_executable(
                        destination / binary, '#!/bin/sh\necho "$0 $*" >> runs\necho "{}"\n'
                    )

            generators = [
                ("generator", name, arguments, "fixture.json")
                for name, arguments in [
                    ("desktop-schema", []),
                    ("desktop-schema", ["--native-host"]),
                    ("service-schema", []),
                ]
            ]
            with (
                patch.dict(os.environ, {schemas.PREBUILT_DIR_ENV: ""}),
                patch.object(schemas, "ROOT", root),
                patch.object(schemas, "GENERATORS", generators),
                patch.object(schemas, "build_generators", side_effect=build) as builds,
                patch("sys.argv", ["desktop-schemas.py"]),
                redirect_stdout(io.StringIO()),
            ):
                schemas.main()
                start = time.monotonic()
                schemas.main()
                self.assertLess(time.monotonic() - start, 3)
                self.assertEqual(len((root / "runs").read_text().splitlines()), 6)
                committed.write_text('{"drift": true}')
                with self.assertRaisesRegex(SystemExit, "schema differs"):
                    schemas.main()
                builds.assert_called_once()
                committed.write_text("{}")
                for count, name in enumerate(
                    ("leaf/src/lib.rs", "leaf/embedded.json", "Cargo.lock"), 2
                ):
                    with (root / name).open("a") as stream:
                        stream.write("# changed\n")
                    schemas.main()
                    self.assertEqual(builds.call_count, count)
                entries = [
                    entry for entry in (self.cache / "schema-bin-cache").iterdir() if entry.is_dir()
                ]
                self.assertEqual(len(entries), 4)
                compiler = _write_executable(
                    root / "compiler", '#!/bin/sh\necho "$1" > version-args\necho custom\n'
                )
                with patch.dict(os.environ, {"RUSTC": str(compiler)}):
                    first = schemas.schema_fingerprint()
                    self.assertEqual((root / "version-args").read_text().strip(), "-Vv")
                    with patch.dict(os.environ, {"CARGO_BUILD_RUSTFLAGS": "-Cdebuginfo=1"}):
                        self.assertNotEqual(first, schemas.schema_fingerprint())

    def test_missing_or_ambiguous_artifacts_fail_instead_of_falling_back(self):
        with self.assertRaises(ValueError):
            schemas.artifact_executable("", "fixture")
        records = [
            json.dumps(
                {
                    "reason": "compiler-artifact",
                    "target": {"name": "fixture", "kind": ["example"]},
                    "executable": path,
                }
            )
            for path in ["/a", "/b"]
        ]
        with self.assertRaises(ValueError):
            schemas.artifact_executable("\n".join(records), "fixture")

    def test_prebuilt_dir_verifies_all_three_schemas_and_counterexample_without_cargo(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            schema_dir = root / "schemas"
            schema_dir.mkdir()
            (schema_dir / "areal-core-v1.json").write_text('{"type":"object","id":"core"}\n')
            (schema_dir / "native-host-v2.json").write_text('{"type":"object","id":"native"}\n')
            (schema_dir / "local-service-v1.json").write_text('{"type":"object","id":"service"}\n')

            prebuilt = root / "prebuilt"
            _write_executable(
                prebuilt / "desktop-schema",
                '#!/bin/sh\nif [ "$1" = "--native-host" ]; then\n'
                '  printf \'{"id":"native","type":"object"}\'\nelse\n'
                '  printf \'{"id":"core","type":"object"}\'\nfi\n',
            )
            _write_executable(
                prebuilt / "service-schema",
                '#!/bin/sh\nprintf \'{"id":"service","type":"object"}\'\n',
            )

            real_check_output = schemas.subprocess.check_output
            seen_commands = []

            def spy_check_output(command, **kwargs):
                seen_commands.append(command)
                if command[0] == "cargo":
                    raise AssertionError("cargo build must not be invoked in --prebuilt-dir mode")
                return real_check_output(command, **kwargs)

            stdout = io.StringIO()
            with (
                patch.object(schemas, "ROOT", root),
                patch.object(schemas.subprocess, "check_output", side_effect=spy_check_output),
                patch(
                    "sys.argv",
                    ["desktop-schemas.py", "--prebuilt-dir", str(prebuilt), "--counterexample"],
                ),
                redirect_stdout(stdout),
            ):
                schemas.main()

            self.assertEqual(len(seen_commands), 3)
            self.assertEqual(seen_commands[0], [str((prebuilt / "desktop-schema").resolve())])
            self.assertEqual(
                seen_commands[1], [str((prebuilt / "desktop-schema").resolve()), "--native-host"]
            )
            self.assertEqual(seen_commands[2], [str((prebuilt / "service-schema").resolve())])
            output_lines = stdout.getvalue().splitlines()
            self.assertIn("schema verified: areal-core-v1.json", output_lines)
            self.assertIn("schema verified: native-host-v2.json", output_lines)
            self.assertIn("schema verified: local-service-v1.json", output_lines)
            self.assertEqual(
                json.loads(output_lines[-1]),
                {"counterexample": "schema-contract-drift", "rejected": True},
            )

    def test_prebuilt_env_var_works_and_missing_or_non_executable_fails_closed(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            schema_dir = root / "schemas"
            schema_dir.mkdir()
            (schema_dir / "areal-core-v1.json").write_text('{"type":"object","id":"core"}\n')
            (schema_dir / "native-host-v2.json").write_text('{"type":"object","id":"native"}\n')
            (schema_dir / "local-service-v1.json").write_text('{"type":"object","id":"service"}\n')

            prebuilt = root / "prebuilt"
            _write_executable(
                prebuilt / "desktop-schema",
                '#!/bin/sh\nif [ "$1" = "--native-host" ]; then\n'
                '  printf \'{"id":"native","type":"object"}\'\nelse\n'
                '  printf \'{"id":"core","type":"object"}\'\nfi\n',
            )
            # 缺少 service-schema 时必须立即失败，不调用 cargo。
            with (
                patch.dict(os.environ, {schemas.PREBUILT_DIR_ENV: str(prebuilt)}, clear=False),
                patch.object(schemas, "ROOT", root),
                patch.object(
                    schemas.subprocess,
                    "check_output",
                    side_effect=AssertionError("must fail before spawning commands"),
                ),
                patch("sys.argv", ["desktop-schemas.py"]),
            ):
                with self.assertRaisesRegex(
                    SystemExit, "missing prebuilt schema binary service-schema"
                ):
                    schemas.main()

            # 存在但不可执行（0o644）同样必须失败。
            _write_executable(
                prebuilt / "service-schema",
                '#!/bin/sh\nprintf \'{"id":"service","type":"object"}\'\n',
                mode=0o644,
            )
            with (
                patch.dict(os.environ, {schemas.PREBUILT_DIR_ENV: str(prebuilt)}, clear=False),
                patch.object(schemas, "ROOT", root),
                patch.object(
                    schemas.subprocess,
                    "check_output",
                    side_effect=AssertionError("must fail on non-executable binary"),
                ),
                patch("sys.argv", ["desktop-schemas.py"]),
            ):
                with self.assertRaisesRegex(SystemExit, "not executable"):
                    schemas.main()

            # 赋予执行权限后经由环境变量复用成功。
            (prebuilt / "service-schema").chmod(0o755)
            with (
                patch.dict(os.environ, {schemas.PREBUILT_DIR_ENV: str(prebuilt)}, clear=False),
                patch.object(schemas, "ROOT", root),
                patch("sys.argv", ["desktop-schemas.py"]),
                redirect_stdout(io.StringIO()),
            ):
                schemas.main()


class PrepareFastContainerPrebuiltTests(unittest.TestCase):
    def test_stage_binary_replaces_inode_without_mutating_previous_executable(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = _write_executable(root / "new", "new bytes")
            dest = _write_executable(root / "installed", "previous bytes")
            with dest.open() as previous:
                prepare_container.stage_binary(source, dest)
                self.assertNotEqual(os.fstat(previous.fileno()).st_ino, dest.stat().st_ino)
                self.assertEqual(previous.read(), "previous bytes")
            self.assertEqual(dest.read_text(), "new bytes")
            self.assertTrue(os.access(dest, os.X_OK))

    @staticmethod
    def _create_runtime_bins(bin_dir: Path) -> None:
        for name in ("areal", "areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"):
            _write_executable(bin_dir / name, f"#!/bin/sh\necho {name}\n")

    def test_prebuilt_tests_dir_manifest_stages_binaries_and_preserves_metadata_without_cargo(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            bin_dir = root / "target/debug"
            self._create_runtime_bins(bin_dir)
            fake_node = _write_executable(root / "host-bin/node", "#!/bin/sh\necho v24\n")

            prebuilt = root / "prebuilt-tests"
            _write_executable(prebuilt / "deps/areal_runtime_native-111", "#!/bin/sh\nexit 0\n")
            _write_executable(prebuilt / "deps/areal_runtime-222", "#!/bin/sh\nexit 0\n")
            _write_executable(prebuilt / "deps/provider_replay-333", "#!/bin/sh\nexit 0\n")
            _write_executable(prebuilt / "deps/side_workspace_read-444", "#!/bin/sh\nexit 0\n")
            manifest_file = prebuilt / "custom-manifest.json"
            manifest_file.write_text(
                json.dumps(
                    [
                        {
                            "group": "native-runtime",
                            "binary": "deps/areal_runtime_native-111",
                            "args": [],
                            "features": ["areal-runtime/native-tests"],
                        },
                        {
                            "group": "native-runtime",
                            "binary": "deps/areal_runtime-222",
                            "args": [],
                            "features": ["areal-runtime/native-tests"],
                        },
                        {
                            "group": "provider-replay",
                            "binary": "deps/provider_replay-333",
                            "args": [],
                            "features": ["areal-engine/native-tests"],
                        },
                        {
                            "group": "side-workspace-read",
                            "binary": "deps/side_workspace_read-444",
                            "args": ["--ignored"],
                            "features": [],
                        },
                    ]
                ),
                encoding="utf-8",
            )

            with (
                patch.object(prepare_container, "ROOT", root),
                patch.object(prepare_container.shutil, "which", return_value=str(fake_node)),
                patch.object(
                    prepare_container.subprocess,
                    "run",
                    side_effect=AssertionError("cargo test --no-run must not run in prebuilt mode"),
                ),
                patch(
                    "sys.argv",
                    [
                        "prepare-fast-container.py",
                        "--bin-dir",
                        str(bin_dir),
                        "--prebuilt-tests-dir",
                        str(prebuilt),
                        "--manifest",
                        str(manifest_file),
                    ],
                ),
                redirect_stdout(io.StringIO()),
            ):
                code = prepare_container.main()

            self.assertEqual(code, 0)
            tests_out = root / "target/ci-container-tests"
            staged_manifest = json.loads((tests_out / "test-binaries.json").read_text())
            self.assertEqual(
                staged_manifest,
                [
                    {
                        "group": "native-runtime",
                        "binary": "/src/target/debug/deps/areal_runtime_native-111",
                        "args": [],
                        "features": ["areal-runtime/native-tests"],
                    },
                    {
                        "group": "native-runtime",
                        "binary": "/src/target/debug/deps/areal_runtime-222",
                        "args": [],
                        "features": ["areal-runtime/native-tests"],
                    },
                    {
                        "group": "provider-replay",
                        "binary": "/src/target/debug/deps/provider_replay-333",
                        "args": [],
                        "features": ["areal-engine/native-tests"],
                    },
                    {
                        "group": "side-workspace-read",
                        "binary": "/src/target/debug/deps/side_workspace_read-444",
                        "args": ["--ignored"],
                        "features": [],
                    },
                ],
            )
            for name in (
                "areal_runtime_native-111",
                "areal_runtime-222",
                "provider_replay-333",
                "side_workspace_read-444",
            ):
                staged = tests_out / "deps" / name
                self.assertTrue(staged.is_file())
                self.assertTrue(os.access(staged, os.X_OK))
            self.assertTrue((tests_out / "run-container-tests.py").is_file())

    def test_prebuilt_tests_env_directory_layout_and_fail_closed_cases(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            bin_dir = root / "target/debug"
            self._create_runtime_bins(bin_dir)
            fake_node = _write_executable(root / "host-bin/node", "#!/bin/sh\necho v24\n")

            prebuilt = root / "prebuilt-layout"
            _write_executable(prebuilt / "native-runtime/rt_bin", "#!/bin/sh\nexit 0\n")
            _write_executable(prebuilt / "provider-replay", "#!/bin/sh\nexit 0\n")
            # 缺少 side-workspace-read 必须失败。
            with (
                patch.dict(
                    os.environ,
                    {prepare_container.PREBUILT_TESTS_DIR_ENV: str(prebuilt)},
                    clear=False,
                ),
                patch.object(prepare_container, "ROOT", root),
                patch.object(prepare_container.shutil, "which", return_value=str(fake_node)),
                patch("sys.argv", ["prepare-fast-container.py", "--bin-dir", str(bin_dir)]),
            ):
                with self.assertRaisesRegex(SystemExit, "side-workspace-read"):
                    prepare_container.main()

            # 补齐但无执行权限仍必须失败。
            _write_executable(prebuilt / "side-workspace-read", "#!/bin/sh\nexit 0\n", mode=0o644)
            with (
                patch.dict(
                    os.environ,
                    {prepare_container.PREBUILT_TESTS_DIR_ENV: str(prebuilt)},
                    clear=False,
                ),
                patch.object(prepare_container, "ROOT", root),
                patch.object(prepare_container.shutil, "which", return_value=str(fake_node)),
                patch("sys.argv", ["prepare-fast-container.py", "--bin-dir", str(bin_dir)]),
            ):
                with self.assertRaisesRegex(SystemExit, "not executable"):
                    prepare_container.main()

            # 赋予执行权限后，通过环境变量直接暂存成功并自动保留 --ignored 与 features。
            (prebuilt / "side-workspace-read").chmod(0o755)
            with (
                patch.dict(
                    os.environ,
                    {prepare_container.PREBUILT_TESTS_DIR_ENV: str(prebuilt)},
                    clear=False,
                ),
                patch.object(prepare_container, "ROOT", root),
                patch.object(prepare_container.shutil, "which", return_value=str(fake_node)),
                patch.object(
                    prepare_container.subprocess,
                    "run",
                    side_effect=AssertionError("must not invoke cargo"),
                ),
                patch("sys.argv", ["prepare-fast-container.py", "--bin-dir", str(bin_dir)]),
                redirect_stdout(io.StringIO()),
            ):
                code = prepare_container.main()
            self.assertEqual(code, 0)
            staged_manifest = json.loads(
                (root / "target/ci-container-tests/test-binaries.json").read_text()
            )
            by_group = {entry["group"]: entry for entry in staged_manifest}
            self.assertEqual(by_group["side-workspace-read"]["args"], ["--ignored"])
            self.assertEqual(by_group["native-runtime"]["features"], ["areal-runtime/native-tests"])
            self.assertEqual(by_group["provider-replay"]["features"], ["areal-engine/native-tests"])

    def test_prebuilt_manifest_rejects_dropped_ignored_flag_or_wrong_features(self):
        with tempfile.TemporaryDirectory() as temporary:
            prebuilt = Path(temporary)
            _write_executable(prebuilt / "native-runtime", "#!/bin/sh\nexit 0\n")
            _write_executable(prebuilt / "provider-replay", "#!/bin/sh\nexit 0\n")
            _write_executable(prebuilt / "side-workspace-read", "#!/bin/sh\nexit 0\n")

            bad_args_manifest = prebuilt / "bad-args.json"
            bad_args_manifest.write_text(
                json.dumps(
                    [
                        {"group": "native-runtime", "binary": "native-runtime", "args": []},
                        {"group": "provider-replay", "binary": "provider-replay", "args": []},
                        {
                            "group": "side-workspace-read",
                            "binary": "side-workspace-read",
                            "args": [],
                        },
                    ]
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "args mismatch"):
                prepare_container.collect_prebuilt_test_entries(prebuilt, bad_args_manifest)

            bad_features_manifest = prebuilt / "bad-features.json"
            bad_features_manifest.write_text(
                json.dumps(
                    [
                        {
                            "group": "native-runtime",
                            "binary": "native-runtime",
                            "features": [],
                        },
                        {
                            "group": "provider-replay",
                            "binary": "provider-replay",
                            "features": ["areal-engine/native-tests"],
                        },
                        {
                            "group": "side-workspace-read",
                            "binary": "side-workspace-read",
                            "args": ["--ignored"],
                            "features": [],
                        },
                    ]
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "features mismatch"):
                prepare_container.collect_prebuilt_test_entries(prebuilt, bad_features_manifest)


if __name__ == "__main__":
    unittest.main()
