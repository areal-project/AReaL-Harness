"""通过真实 CLI 边界验证构建身份、诊断与固定槽保护。"""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.util
import json
import os
import platform
import shutil
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
spec = importlib.util.spec_from_file_location("verification", ROOT / "scripts/verification.py")
verification = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verification)


class ReleasePythonTests(unittest.TestCase):
    def test_release_imports_without_tomllib(self):
        for module in (
            "set-version",
            "check-nsh-version",
            "verification",
            "release-source",
            "package",
            "release-artifacts",
            "release-smoke",
            "install-smoke",
            "install",
            "prepare-runtime-shell",
            "ci-rust-tools",
        ):
            with self.subTest(module=module):
                subprocess.run(
                    [
                        sys.executable,
                        "-S",
                        "-c",
                        "import importlib, sys; sys.modules['tomllib'] = None; "
                        "module = importlib.import_module(sys.argv[1]); "
                        "sys.exit(module.main() if sys.argv[1] == 'check-nsh-version' else 0)",
                        module,
                    ],
                    cwd=ROOT / "scripts",
                    check=True,
                )

    def test_cargo_include_syntax_and_toolchain(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        home = root / "cargo-home"
        home.mkdir()
        env = {"CARGO_HOME": str(home), "RUSTC": "/missing/rustc"}
        config = home / "config.toml"
        (root / "rust-toolchain.toml").write_text('[toolchain]\nchannel = "stable"\n')
        (home / "leaf#1.toml").write_text("[build]\nrustc = 'custom'")
        for parser in (verification.tomllib, None):
            with self.subTest(parser=parser), patch.object(verification, "tomllib", parser):
                for source in (
                    'include = "leaf#1.toml"',
                    """'include' = [ # 注释
                        { path = 'leaf#1.toml', optional = false },
                        { path = "absent.toml", optional = true },
                    ]
                    [profile.dev]
                    debug = 0
                    [profile.release]
                    debug = 1""",
                ):
                    config.write_text(source)
                    self.assertEqual(
                        verification._cargo_build_config(root, env)["rustc"][0], "custom"
                    )
                    self.assertEqual(
                        verification.build_recipe(root, "release", env)["toolchain"], "stable"
                    )
                for invalid in (
                    'include = ["leaf#1.toml"',
                    'include = ["a" "b"]',
                    'include = [{path="a.toml", optional=true, optional=false}]',
                    'include = []\n"include" = []',
                    "include = [] garbage",
                    "[build]\n[build]",
                    "build = {}\n[build]",
                ):
                    config.write_text(invalid)
                    with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                        verification.build_recipe(root, "release", env)


class LocalVerificationTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("pre_review", ROOT / "scripts/pre-review.py")
        self.review = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.review)
        self.checks = self.review._load_check_changed(ROOT)
        self.enterContext(
            patch.dict(os.environ, {"AREAL_NSH_FULL_VISUAL": "", "RUSTC_WRAPPER": ""})
        )

    def test_nsh_branch_and_push_use_one_fast_smoke_and_keep_full_opt_in(self):
        paths = ["clients/nsh/features/chat/ChatFeature.tsx"]
        smoke = ["bash", "clients/nsh/scripts/smoke.sh"]
        for flag, expected in (("", [*smoke, "--skip-visual"]), ("1", smoke)):
            with self.subTest(flag=flag), patch.dict(os.environ, {"AREAL_NSH_FULL_VISUAL": flag}):
                plan = {"paths": paths, "items": []}
                self.checks.prepare_push(ROOT, plan)
                selected = self.checks.select_checks(plan, "push", {})
                # 本地 --phase push 仅跑零编译静态守卫，不拉起 nsh smoke.sh；pre-review 与 make nsh-smoke 仍保留冒烟。
                self.assertEqual([i for i in selected if i["command"][:2] == smoke], [])
                for status in ([], [" M clients/nsh/App.tsx"]):
                    with (
                        patch.object(self.review, "collect_changed_files", return_value=paths),
                        patch.object(self.review, "_git_lines", return_value=status),
                        patch.object(
                            self.checks.ci_scope,
                            "repository_plan",
                            return_value={"paths": paths, "items": []},
                        ),
                        patch.object(
                            self.review.subprocess,
                            "run",
                            return_value=subprocess.CompletedProcess([], 0),
                        ) as run,
                    ):
                        self.assertEqual(self.review.main(["--base", "HEAD"]), 0)
                        calls = [call.args[0] for call in run.call_args_list]
                        self.assertEqual([cmd for cmd in calls if cmd[:2] == smoke], [expected])
                        self.assertEqual(calls[-1][-1], "contracts" if status else "push")
        full = subprocess.check_output(["make", "-n", "nsh-smoke"], cwd=ROOT, text=True)
        self.assertIn("clients/nsh/scripts/smoke.sh", full)
        self.assertNotIn("--skip-visual", full)

    def test_git_trace_is_off_only_in_verification_children(self):
        with tempfile.TemporaryDirectory() as tmp:
            trace = Path(tmp) / "git-trace.json"
            env = {**os.environ, "GIT_TRACE2_EVENT": str(trace)}
            status = self.checks.run_check(["git", "init", "-q", tmp], cwd=ROOT, env=env)
            self.assertEqual(status.returncode, 0)
            self.assertFalse(trace.exists())
            self.assertEqual(env["GIT_TRACE2_EVENT"], str(trace))
            with (
                patch.dict(os.environ, env),
                patch.object(
                    self.review,
                    "build_steps",
                    return_value=[{"id": "git", "cmd": ["git", "-C", tmp, "status", "--short"]}],
                ),
            ):
                self.assertEqual(self.review.main(["--files", "fixture"]), 0)
                self.assertFalse(trace.exists())
                self.assertEqual(os.environ["GIT_TRACE2_EVENT"], str(trace))


class NshPatchCacheTests(unittest.TestCase):
    crate = "nsh-platform-macos-0.11.1"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.cache = self.root / "shared patches"
        self.env = {
            "HOME": str(self.root / "home"),
            "PATH": f"{self.root / 'bin'}:{Path(sys.executable).parent}:/usr/bin:/bin",
            "AREAL_NSH_PATCH_CACHE_DIR": str(self.cache),
            "XDG_CACHE_HOME": str(self.root / "xdg"),
        }
        tools = self.root / "bin"
        tools.mkdir()
        (tools / "uname").write_text("#!/bin/sh\necho Darwin\n")
        (tools / "cargo").write_text(
            '#!/bin/sh\nif [ "$1" = --version ]; then echo "cargo 1.100.0"; exit; fi\n'
            'printf "%s\\n" "$@"\n'
        )
        (tools / "curl").write_text("#!/bin/sh\nexit 1\n")
        for tool in tools.iterdir():
            tool.chmod(0o755)
        self.first = self.root / "checkout one"
        prepare_nsh_patch(self.first, self.root / "home/.cargo")
        self.second = self.root / "checkout two"
        shutil.copytree(self.first, self.second)

    def run_backend(self, checkout):
        return subprocess.run(
            ["bash", "scripts/nsh.sh", "build-macos-backend"],
            cwd=checkout,
            env=self.env,
            capture_output=True,
            text=True,
            timeout=20,
        )

    def backend_path(self, checkout):
        proc = self.run_backend(checkout)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        prefix = "patch.crates-io.nsh-platform-macos.path="
        (path,) = [arg[len(prefix) :] for arg in proc.stdout.splitlines() if arg.startswith(prefix)]
        return Path(json.loads(path))

    def test_shared_path_tracks_patch_and_local_dependency_bytes(self):
        first = self.backend_path(self.first)
        self.assertEqual(first, self.backend_path(self.second))
        self.assertEqual(first.parent, self.cache)
        self.assertRegex(first.name, rf"^{self.crate}-[0-9a-f]{{64}}$")
        patch_file = self.second / "patches" / f"{self.crate}.patch"
        patch_file.write_bytes(patch_file.read_bytes().replace(b"+one", b"+on2"))
        second = self.backend_path(self.second)
        self.assertNotEqual(first.name, second.name)
        self.assertEqual((first / "src/lib.rs").read_text(), "one\n")
        self.assertEqual((second / "src/lib.rs").read_text(), "on2\n")
        (self.second / "ext/areal-nsh-native/mode-a/src/lib.rs").write_text("changed")
        self.assertNotEqual(second, self.backend_path(self.second))

    def test_generated_manifests_share_upstream_paths_and_mode_a_registry(self):
        def generated(checkout):
            workspace = checkout / ".nsh/rust"
            app = workspace / "app-crates"
            native = app / "areal-nsh-native/Cargo.toml"
            native.parent.mkdir(parents=True)
            native.write_text('"areal-mode-a" = { path = "local" }\n')
            wrapper = app / "nsh-longbridge/Cargo.toml"
            wrapper.parent.mkdir()
            wrapper.write_text('[lib]\npath = "/shared/upstream/src/lib.rs"\n')
            patch = workspace / "Cargo.toml"
            patch.write_text(f'nsh-longbridge = {{ path = "{wrapper.parent}" }}\n')
            host = workspace / "test/Cargo.toml"
            host.parent.mkdir()
            host.write_text(
                f'app_nsh_longbridge = {{ package = "nsh-longbridge", path = "{wrapper.parent}" }}\n'
                f'app_areal_nsh_native = {{ package = "areal-nsh-native", path = "{native.parent}" }}\n'
            )
            backend = self.backend_path(checkout)
            self.assertIn('path = "mode-a"', (backend / "Cargo.toml").read_text())
            self.assertIn(str(backend / "mode-a"), native.read_text())
            self.assertEqual((backend / "mode-a/src/lib.rs").read_text(), "fixture")
            (shared,) = self.cache.glob("nsh-longbridge-*")
            self.assertIn(str(shared), patch.read_text())
            self.assertIn(str(shared), host.read_text())
            self.assertIn(str(native.parent), host.read_text())
            self.assertEqual(wrapper.read_bytes(), (shared / "Cargo.toml").read_bytes())
            return shared

        self.assertEqual(generated(self.first), generated(self.second))

    def test_concurrent_publish_and_warm_reuse(self):
        with ThreadPoolExecutor(max_workers=6) as pool:
            paths = list(pool.map(self.backend_path, [self.first, self.second] * 3))
        self.assertEqual(len(set(paths)), 1)
        dest = paths[0]
        self.assertEqual((dest / "src/lib.rs").read_text(), "one\n")
        self.assertEqual([p for p in self.cache.iterdir() if p.is_dir()], [dest])
        before = (dest / "src/lib.rs").stat()
        shutil.rmtree(self.root / "home/.cargo/registry")
        self.assertEqual(dest, self.backend_path(self.second))
        self.assertEqual(before, (dest / "src/lib.rs").stat())

    def test_failed_patch_is_not_published_and_cache_root_is_isolated(self):
        patch_file = self.first / "patches" / f"{self.crate}.patch"
        patch_file.write_bytes(patch_file.read_bytes().replace(b"-old", b"-bad"))
        self.assertNotEqual(self.run_backend(self.first).returncode, 0)
        self.assertFalse(list(self.cache.glob(f"{self.crate}-*")))
        self.env.pop("AREAL_NSH_PATCH_CACHE_DIR")
        self.assertEqual(self.backend_path(self.second).parent, self.root / "xdg/areal-nsh/patches")
        self.env.pop("XDG_CACHE_HOME")
        self.assertEqual(
            self.backend_path(self.second).parent, self.root / "home/.cache/areal-nsh/patches"
        )


def prepare_nsh_patch(checkout, cargo_home):
    crate = NshPatchCacheTests.crate
    for rel in ("scripts", "patches", "ext/areal-nsh-native/mode-a/src"):
        (checkout / rel).mkdir(exist_ok=True, parents=True)
    scripts = ROOT / "clients/nsh/scripts"
    for script in ("nsh.sh", "nsh-cargo", "nsh_patch.py", "nsh_test_cache.py"):
        shutil.copy2(scripts / script, checkout / "scripts")
    mode = checkout / "ext/areal-nsh-native/mode-a"
    (mode / "Cargo.toml").write_text('[package]\nname = "areal-mode-a"\nversion = "0.1.0"\n')
    (mode / "src/lib.rs").write_text("fixture")
    source = checkout / crate
    (source / "src").mkdir(parents=True)
    (source / "src/lib.rs").write_text("old\n")
    (source / "Cargo.toml").write_text("[package]\n")
    (checkout / "patches" / f"{crate}.patch").write_text(
        "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-old\n+one\n"
        "--- a/Cargo.toml\n+++ b/Cargo.toml\n@@ -1 +1,3 @@\n [package]\n"
        '+[dependencies.areal-mode-a]\n+path = "../../ext/areal-nsh-native/mode-a"\n'
    )
    archive = cargo_home / "registry/cache/index.crates.io-1949cf8c6b5b557f" / f"{crate}.crate"
    archive.parent.mkdir(parents=True)
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(source, arcname=crate)
    script = checkout / "scripts/nsh.sh"
    script.write_text(
        script.read_text().replace(
            "0a0336c791ce8c021382a6bebb69ff37c6d2aa427c8112e8faf0a3bcb1e80b03",
            hashlib.sha256(archive.read_bytes()).hexdigest(),
        )
    )


class VerificationTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"GIT_TRACE2_EVENT": "0"}))
        self.temp = tempfile.TemporaryDirectory(prefix="areal-verification-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "checkout with spaces"
        self.root.mkdir()
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        subprocess.run(
            [
                "git",
                "-C",
                str(self.root),
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "--allow-empty",
                "-qm",
                "fixture",
            ],
            check=True,
        )
        self.source = self.root / "target/debug"
        self.source.mkdir(parents=True)
        (self.root / "Cargo.toml").write_text("[workspace]\n")
        gui = self.root / "clients/gui"
        (gui / "renderer/dist").mkdir(parents=True)
        (gui / "renderer/input.ts").write_text("source")
        if verification.platform.system() == "Darwin":
            for name in ["runtime/host-tools/bash.lock.json", "scripts/prepare-runtime-shell.py"]:
                destination = self.root / name
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, destination)
        self.expected = verification.source_input_hash(self.root)
        for name in verification.components():
            text = "{}"
            if name == "areal":
                text = json.dumps({"inputHash": self.expected})
            (self.source / name).write_text(f"#!{sys.executable}\nprint({text!r})\n")
            (self.source / name).chmod(0o755)
        if verification.platform.system() == "Darwin":
            shells = self.source / "shells"
            shells.mkdir()
            for name in ["bash", "sh"]:
                (shells / name).write_text("#!/bin/sh\nexit 0\n")
                (shells / name).chmod(0o755)
            (shells / "COPYING").write_text("fixture license")
            (shells / "corresponding-source.tar.gz").write_bytes(b"fixture source")
            lock = self.root / "runtime/host-tools/bash.lock.json"
            metadata = json.loads(lock.read_text())
            verification.write_json(
                shells / "build.json",
                {
                    "lockSha256": verification.digest(lock),
                    "builderSha256": verification.digest(
                        self.root / "scripts/prepare-runtime-shell.py"
                    ),
                    "version": metadata["version"],
                    "minimumMacOSVersion": metadata["minimumMacOSVersion"],
                    "license": "GPL-3.0-or-later",
                    "binarySha256": verification.digest(shells / "bash"),
                    "sourceSha256": verification.digest(shells / "corresponding-source.tar.gz"),
                },
            )
        verification.write_json(
            self.source / verification.RECEIPT, verification.build_receipt(self.root, self.source)
        )
        self.renderer = gui / "renderer/dist"
        (self.renderer / "index.html").write_text("original")
        verification.write_json(
            self.renderer / verification.RECEIPT,
            {
                "inputHash": verification.gui_inputs(self.root),
                "files": {"index.html": verification.digest(self.renderer / "index.html")},
            },
        )

    def test_smoke_core_reuses_only_verified_artifacts_across_gui_commits(self):
        gui = self.root / "clients/gui/renderer/input.ts"
        gui.write_text("new GUI")
        subprocess.run(["git", "add", str(gui)], cwd=self.root, check=True)
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=f@example.invalid",
                "commit",
                "-qm",
                "GUI",
            ],
            cwd=self.root,
            check=True,
        )
        self.assertTrue(self.cli("ensure-smoke-core")["reused"])
        runtime = self.source / "areal-runtime"
        runtime.write_text("replaced")
        with patch.object(verification.subprocess, "check_call") as build:
            with self.assertRaisesRegex(ValueError, "artifact changed"):
                verification.ensure_smoke_core(self.root)
            build.assert_called_once_with(["make", "build"], cwd=self.root)

    def test_smoke_core_rebuilds_on_missing_stale_or_inconsistent_identity(self):
        receipt = self.source / verification.RECEIPT
        original = receipt.read_bytes()
        binary = self.source / "areal"
        contents = binary.read_bytes()
        for reason in ("missing", "malformed", "stale", "embedded"):
            with self.subTest(reason=reason):
                if reason == "missing":
                    receipt.unlink()
                elif reason == "malformed":
                    receipt.write_text("[]")
                elif reason == "stale":
                    receipt.write_text(json.dumps({**json.loads(original), "inputHash": "stale"}))
                else:
                    binary.write_text("#!/bin/sh\necho '{}'\n")
                    verification.write_json(
                        receipt, verification.build_receipt(self.root, self.source)
                    )

                def rebuild(*args, **kwargs):
                    binary.write_bytes(contents)
                    receipt.write_bytes(original)

                with patch.object(
                    verification.subprocess, "check_call", side_effect=rebuild
                ) as build:
                    self.assertFalse(verification.ensure_smoke_core(self.root)["reused"])
                    build.assert_called_once_with(["make", "build"], cwd=self.root)

    def test_smoke_core_reuses_verified_common_worktree_and_fails_closed_on_mismatch(self):
        linked = Path(self.temp.name) / "linked child"
        subprocess.run(
            ["git", "worktree", "add", "-q", "--detach", str(linked)], cwd=self.root, check=True
        )
        inputs = ["Cargo.toml"] + (
            ["runtime/host-tools/bash.lock.json", "scripts/prepare-runtime-shell.py"]
            if verification.platform.system() == "Darwin"
            else []
        )
        for rel in inputs:
            (linked / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(self.root / rel, linked / rel)
        (linked / "clients/client-ts/src").mkdir(parents=True)
        (linked / "clients/client-ts/src/model.ts").write_text("export const x = 1;\n")
        with patch.object(verification.subprocess, "check_call") as build:
            result = verification.ensure_smoke_core(linked)
        build.assert_not_called()
        self.assertTrue(result["reused"])
        self.assertEqual(result["reusedFrom"], str(self.source.resolve()))
        self.assertFalse((linked / "target/debug/areal").is_symlink())
        receipt_path = self.source / verification.RECEIPT
        orig = receipt_path.read_bytes()
        drop = set(
            "AREAL_DEFAULT_BOT_GATEWAY_URL RUSTFLAGS CARGO_TARGET_DIR CARGO_BUILD_RUSTC RUSTC".split()
        )
        clean = {k: v for k, v in os.environ.items() if k not in drop}
        envs = {
            "bot-url": {"AREAL_DEFAULT_BOT_GATEWAY_URL": "https://custom.invalid"},
            "bot-empty": {"AREAL_DEFAULT_BOT_GATEWAY_URL": ""},
            "rustflags": {"RUSTFLAGS": "-C opt-level=1"},
        }
        for case in ("rust-drift", "wrong-profile", "missing-recipe", *envs, "symlink"):
            shutil.rmtree(linked / "target", ignore_errors=True)
            real = None
            try:
                if case == "rust-drift":
                    (linked / "Cargo.toml").write_text("[workspace]\n# changed\n")
                elif case == "wrong-profile":
                    receipt_path.write_text(json.dumps({**json.loads(orig), "profile": "release"}))
                elif case == "missing-recipe":
                    data = json.loads(orig)
                    data.pop("buildRecipe", None)
                    receipt_path.write_text(json.dumps(data))
                elif case in envs:
                    with patch.dict(os.environ, envs[case]):
                        verification.write_json(
                            receipt_path, verification.build_receipt(self.root, self.source)
                        )
                else:
                    real = self.root / "target/debug-real"
                    self.source.rename(real)
                    self.source.symlink_to(real)
                with patch.dict(os.environ, clean, clear=True):
                    if case in ("missing-recipe", "bot-url"):
                        errs = " ".join(self.doctor(f"d-{case}.json", False)["errors"]).lower()
                        self.assertIn("build recipe", errs)
                    with patch.object(
                        verification.subprocess, "check_call", side_effect=RuntimeError("built")
                    ) as build:
                        with self.assertRaisesRegex(RuntimeError, "built"):
                            verification.ensure_smoke_core(linked)
                        build.assert_called_once_with(["make", "build"], cwd=linked)
            finally:
                if real is not None:
                    self.source.unlink(missing_ok=True)
                    real.rename(self.source)
                (linked / "Cargo.toml").write_text("[workspace]\n")
                receipt_path.write_bytes(orig)
        # 消费端 target 为软链时必须在暂存或构建前立即失败，且对目标目录零写入。
        shutil.rmtree(linked / "target", ignore_errors=True)
        third = Path(self.temp.name) / "third-target"
        (third / "debug").mkdir(parents=True)
        (third / "debug/areal").write_bytes(b"sentinel")
        (linked / "target").symlink_to(third)
        before = sorted(str(p.relative_to(third)) for p in third.rglob("*"))
        with patch.object(verification.subprocess, "check_call") as build:
            with self.assertRaisesRegex(ValueError, "symlink"):
                verification.ensure_smoke_core(linked)
            build.assert_not_called()
        with self.assertRaisesRegex(ValueError, "symlink"):
            dst = linked / "target/debug"
            verification._stage_verified_core(self.source, dst, json.loads(orig), {})
        after = sorted(str(p.relative_to(third)) for p in third.rglob("*"))
        self.assertEqual(((third / "debug/areal").read_bytes(), after), (b"sentinel", before))
        # CARGO_TARGET_DIR 重定向（含尾随/前导空白如 "target " 及空值/显式默认名）不得把暖 target/debug 重贴新配方；CARGO_BUILD_RUSTC 变更必须拒绝。
        rp, w_env = receipt_path, {**clean, "AREAL_DEFAULT_BOT_GATEWAY_URL": "https://w.invalid"}
        with patch.dict(os.environ, w_env, clear=True):
            verification.write_json(rp, verification.build_receipt(self.root, self.source))
        warm, alt_t = rp.read_bytes(), str(Path(self.temp.name) / "alt-t")
        for bad_target in (alt_t, "target ", " target", "   ", "", "target"):
            with self.subTest(bad_target=bad_target):
                with patch.dict(os.environ, {**clean, "CARGO_TARGET_DIR": bad_target}, clear=True):
                    err = self.cli("record-core", "--profile", "debug", passed=False)["error"]
                    self.assertRegex(err, "Cargo output directory|CARGO_TARGET_DIR")
                    self.assertEqual(rp.read_bytes(), warm)
                    with patch.object(verification.subprocess, "check_call") as build:
                        with self.assertRaisesRegex(
                            ValueError, "Cargo output directory|CARGO_TARGET_DIR"
                        ):
                            verification.ensure_smoke_core(self.root)
                        build.assert_not_called()
        with patch.dict(os.environ, clean, clear=True):
            self.assertIn("build recipe", " ".join(self.doctor("w.json", False)["errors"]).lower())
            verification.write_json(rp, verification.build_receipt(self.root, self.source))
        # 祖先目录 .cargo/config.toml 或 CARGO_HOME/config.toml 变化必须在洁净进程环境下改变配方并拒绝复用/诊断。
        cfg_parent = Path(self.temp.name) / "cfg-parent"
        cfg_primary = cfg_parent / "primary"
        cfg_linked_parent = Path(self.temp.name) / "cfg-other"
        cfg_linked = cfg_linked_parent / "linked"
        cfg_home = Path(self.temp.name) / "cfg-home"
        cfg_home_other = Path(self.temp.name) / "cfg-home-other"
        cfg_home.mkdir()
        cfg_home_other.mkdir()
        cfg_primary.mkdir(parents=True)
        cfg_linked_parent.mkdir(parents=True)
        subprocess.run(["git", "init", "-q", str(cfg_primary)], check=True)
        subprocess.run(
            [
                "git",
                "-C",
                str(cfg_primary),
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "--allow-empty",
                "-qm",
                "fixture",
            ],
            check=True,
        )
        subprocess.run(
            ["git", "worktree", "add", "-q", "--detach", str(cfg_linked)],
            cwd=cfg_primary,
            check=True,
        )
        for dest in (cfg_primary, cfg_linked):
            (dest / "Cargo.toml").write_text("[workspace]\n")
            if verification.platform.system() == "Darwin":
                for name in [
                    "runtime/host-tools/bash.lock.json",
                    "scripts/prepare-runtime-shell.py",
                ]:
                    dst = dest / name
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(ROOT / name, dst)
        cfg_src = cfg_primary / "target/debug"
        cfg_src.mkdir(parents=True)
        cfg_expected = verification.source_input_hash(cfg_primary)
        for name in verification.components():
            text = json.dumps({"inputHash": cfg_expected}) if name == "areal" else "{}"
            (cfg_src / name).write_text(f"#!{sys.executable}\nprint({text!r})\n")
            (cfg_src / name).chmod(0o755)
        if verification.platform.system() == "Darwin":
            shutil.copytree(self.source / "shells", cfg_src / "shells")
        clean_isolated = {**clean, "CARGO_HOME": str(cfg_home)}
        for cfg_case, cfg_toml in (
            ("ancestor-env", '[env]\nAREAL_DEFAULT_BOT_GATEWAY_URL = "https://fixture.invalid"\n'),
            ("ancestor-rustflags", '[build]\nrustflags = ["-C", "opt-level=1"]\n'),
        ):
            with self.subTest(cfg_case=cfg_case):
                shutil.rmtree(cfg_linked / "target", ignore_errors=True)
                cfg_file = cfg_parent / ".cargo/config.toml"
                cfg_file.parent.mkdir(parents=True, exist_ok=True)
                cfg_file.write_text(cfg_toml)
                try:
                    with patch.dict(os.environ, clean_isolated, clear=True):
                        r_prod = verification.build_recipe(cfg_primary, "debug")
                        r_cons = verification.build_recipe(cfg_linked, "debug")
                        self.assertNotEqual(r_prod, r_cons)
                        verification.write_json(
                            cfg_src / verification.RECEIPT,
                            verification.build_receipt(cfg_primary, cfg_src),
                        )
                        with patch.object(
                            verification.subprocess,
                            "check_call",
                            side_effect=RuntimeError("rebuilt-cfg"),
                        ) as build:
                            with self.assertRaisesRegex(RuntimeError, "rebuilt-cfg"):
                                verification.ensure_smoke_core(cfg_linked)
                            build.assert_called_once_with(["make", "build"], cwd=cfg_linked)
                finally:
                    cfg_file.unlink(missing_ok=True)
                with patch.dict(os.environ, clean_isolated, clear=True):
                    with self.assertRaisesRegex(ValueError, "build recipe"):
                        verification.verify_build_recipe(
                            cfg_primary,
                            json.loads((cfg_src / verification.RECEIPT).read_text()),
                            "debug",
                            strict=False,
                        )
        (cfg_home / "config.toml").write_text("[profile.dev]\ndebug = 0\n")
        with patch.dict(os.environ, clean_isolated, clear=True):
            r_home_a = verification.build_recipe(cfg_primary, "debug")
        with patch.dict(os.environ, {**clean, "CARGO_HOME": str(cfg_home_other)}, clear=True):
            r_home_b = verification.build_recipe(cfg_primary, "debug")
        self.assertNotEqual(r_home_a, r_home_b)
        alt = Path(self.temp.name) / "alt-rustc"
        alt.write_text("#!/bin/sh\necho 'rustc 1.99.0-alt (deadbeef 2026-01-01)'\n")
        alt.chmod(0o755)
        with patch.dict(os.environ, {**clean, "CARGO_BUILD_RUSTC": str(alt)}, clear=True):
            self.assertIn("build recipe", " ".join(self.doctor("rc.json", False)["errors"]).lower())
            chk = patch.object(verification.subprocess, "check_call", side_effect=RuntimeError("b"))
            with chk as b, self.assertRaisesRegex(RuntimeError, "b"):
                verification.ensure_smoke_core(self.root)
            b.assert_called_once_with(["make", "build"], cwd=self.root)

    def test_cargo_config_without_tomllib(self):
        with patch.object(verification, "tomllib", None):
            self.test_cargo_config_precedence_and_transitive_includes_bind_recipe_and_target_dir()

    def test_cargo_config_precedence_and_transitive_includes_bind_recipe_and_target_dir(self):
        clean = {
            k: v
            for k, v in os.environ.items()
            if k not in verification.BUILD_FLAG_KEYS
            and k not in verification.COMPILE_ENV_KEYS
            and not k.startswith(("CARGO_PROFILE_", "CARGO_TARGET_", "CARGO_BUILD_"))
        }
        base_dir = Path(self.temp.name) / "cargo-prec"
        primary = base_dir / "primary"
        linked = base_dir / "linked"
        cargo_home = Path(self.temp.name) / "cargo-prec-home"
        primary.mkdir(parents=True)
        cargo_home.mkdir(parents=True)
        subprocess.run(["git", "init", "-q", str(primary)], check=True)
        subprocess.run(
            [
                "git",
                "-C",
                str(primary),
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "--allow-empty",
                "-qm",
                "fixture",
            ],
            check=True,
        )
        subprocess.run(
            ["git", "worktree", "add", "-q", "--detach", str(linked)], cwd=primary, check=True
        )
        for dest in (primary, linked):
            (dest / "Cargo.toml").write_text("[workspace]\n")
            if verification.platform.system() == "Darwin":
                for name in [
                    "runtime/host-tools/bash.lock.json",
                    "scripts/prepare-runtime-shell.py",
                ]:
                    dst = dest / name
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(ROOT / name, dst)
        src = primary / "target/debug"
        src.mkdir(parents=True)
        expected = verification.source_input_hash(primary)
        for name in verification.components():
            text = json.dumps({"inputHash": expected}) if name == "areal" else "{}"
            (src / name).write_text(f"#!{sys.executable}\nprint({text!r})\n")
            (src / name).chmod(0o755)
        if verification.platform.system() == "Darwin":
            shutil.copytree(self.source / "shells", src / "shells")
        env_iso = {**clean, "CARGO_HOME": str(cargo_home)}

        # 1. 同目录同时存在 config 与 config.toml 时，Cargo 优先使用无扩展名 config（覆盖祖先 .cargo 与 CARGO_HOME）。
        for scope_name, cfg_dir in (("ancestor", base_dir / ".cargo"), ("cargo_home", cargo_home)):
            with self.subTest(precedence_scope=scope_name):
                shutil.rmtree(linked / "target", ignore_errors=True)
                cfg_dir.mkdir(parents=True, exist_ok=True)
                cfg_toml = cfg_dir / "config.toml"
                cfg_extless = cfg_dir / "config"
                cfg_toml.write_text("[profile.dev]\ndebug = 0\n")
                cfg_extless.write_text(
                    '[env]\nAREAL_DEFAULT_BOT_GATEWAY_URL = "https://a.invalid"\n'
                )
                try:
                    with patch.dict(os.environ, env_iso, clear=True):
                        r_a = verification.build_recipe(primary, "debug")
                        receipt_a = verification.build_receipt(primary, src)
                        verification.write_json(src / verification.RECEIPT, receipt_a)
                        warm_bytes = (src / verification.RECEIPT).read_bytes()
                        # 保持 config.toml 不变，仅修改无扩展名 config 的 [env]：配方必须变化且复用/doctor 均拒绝。
                        cfg_extless.write_text(
                            '[env]\nAREAL_DEFAULT_BOT_GATEWAY_URL = "https://b.invalid"\n'
                        )
                        r_b = verification.build_recipe(primary, "debug")
                        self.assertNotEqual(r_a, r_b)
                        for strict in (True, False):
                            with self.assertRaisesRegex(ValueError, "build recipe"):
                                verification.verify_build_recipe(
                                    primary, receipt_a, "debug", strict=strict
                                )
                        with patch.object(
                            verification.subprocess,
                            "check_call",
                            side_effect=RuntimeError("rebuilt-extless"),
                        ) as build:
                            with self.assertRaisesRegex(RuntimeError, "rebuilt-extless"):
                                verification.ensure_smoke_core(linked)
                            build.assert_called_once_with(["make", "build"], cwd=linked)
                        # 保持 config.toml 不变，无扩展名 config 写入 [build] target-dir：record 与 reuse 均必须拒绝。
                        cfg_extless.write_text('[build]\ntarget-dir = "target "\n')
                        with self.assertRaisesRegex(ValueError, "Cargo output directory"):
                            verification.build_receipt(primary, src)
                        self.assertEqual((src / verification.RECEIPT).read_bytes(), warm_bytes)
                        with patch.object(verification.subprocess, "check_call") as build:
                            with self.assertRaisesRegex(ValueError, "Cargo output directory"):
                                verification.ensure_smoke_core(linked)
                            build.assert_not_called()
                        # 删除无扩展名 config 回落到 config.toml 后，旧回执仍必须被严格与非严格校验拒绝。
                        cfg_extless.unlink()
                        for strict in (True, False):
                            with self.assertRaisesRegex(ValueError, "build recipe"):
                                verification.verify_build_recipe(
                                    primary, receipt_a, "debug", strict=strict
                                )
                finally:
                    cfg_extless.unlink(missing_ok=True)
                    cfg_toml.unlink(missing_ok=True)

        # 2. 顶层 config.toml 保持不变，传递 include 文件的 [env] 或 [build] target-dir 变化必须触发配方与输出目录守卫。
        for scope_name, cfg_dir in (("ancestor", base_dir / ".cargo"), ("cargo_home", cargo_home)):
            with self.subTest(include_scope=scope_name):
                shutil.rmtree(linked / "target", ignore_errors=True)
                cfg_dir.mkdir(parents=True, exist_ok=True)
                cfg_toml = cfg_dir / "config.toml"
                shared = cfg_dir / "shared.toml"
                nested_dir = cfg_dir / "sub"
                nested_dir.mkdir(exist_ok=True)
                mid = nested_dir / "mid.toml"
                nested = nested_dir / "leaf.toml"
                opt_file = cfg_dir / "optional.toml"
                cfg_toml.write_text(
                    'include = ["shared.toml", { path = "optional.toml", optional = true }]\n'
                )
                shared.write_text('include = ["sub/mid.toml"]\n')
                mid.write_text('include = ["leaf.toml"]\n')
                nested.write_text(
                    '[env]\nAREAL_DEFAULT_BOT_GATEWAY_URL = "https://inc-a.invalid"\n'
                )
                opt_file.unlink(missing_ok=True)
                try:
                    with patch.dict(os.environ, env_iso, clear=True):
                        r_inc_a = verification.build_recipe(primary, "debug")
                        receipt_inc = verification.build_receipt(primary, src)
                        verification.write_json(src / verification.RECEIPT, receipt_inc)
                        # 保持 config.toml 不变，修改传递包含的 leaf.toml：配方变化且复用/doctor 均拒绝。
                        nested.write_text(
                            '[env]\nAREAL_DEFAULT_BOT_GATEWAY_URL = "https://inc-b.invalid"\n'
                        )
                        r_inc_b = verification.build_recipe(primary, "debug")
                        self.assertNotEqual(r_inc_a, r_inc_b)
                        for strict in (True, False):
                            with self.assertRaisesRegex(ValueError, "build recipe"):
                                verification.verify_build_recipe(
                                    primary, receipt_inc, "debug", strict=strict
                                )
                        with patch.object(
                            verification.subprocess,
                            "check_call",
                            side_effect=RuntimeError("rebuilt-include"),
                        ) as build:
                            with self.assertRaisesRegex(RuntimeError, "rebuilt-include"):
                                verification.ensure_smoke_core(linked)
                            build.assert_called_once_with(["make", "build"], cwd=linked)
                        # 新增原本缺失的 optional include 文件同样必须改变配方。
                        nested.write_text(
                            '[env]\nAREAL_DEFAULT_BOT_GATEWAY_URL = "https://inc-a.invalid"\n'
                        )
                        opt_file.write_text("[profile.dev]\ndebug = 1\n")
                        self.assertNotEqual(r_inc_a, verification.build_recipe(primary, "debug"))
                        opt_file.unlink()
                        # 传递包含文件设置 [build] target-dir 时必须拦截 record 与 reuse。
                        nested.write_text('[build]\ntarget-dir = "target "\n')
                        with self.assertRaisesRegex(ValueError, "Cargo output directory"):
                            verification.build_receipt(primary, src)
                        with patch.object(verification.subprocess, "check_call") as build:
                            with self.assertRaisesRegex(ValueError, "Cargo output directory"):
                                verification.ensure_smoke_core(linked)
                            build.assert_not_called()
                finally:
                    opt_file.unlink(missing_ok=True)
                    nested.unlink(missing_ok=True)
                    mid.unlink(missing_ok=True)
                    shared.unlink(missing_ok=True)
                    cfg_toml.unlink(missing_ok=True)

        # 3. include 优先级（后项覆盖前项、主文件覆盖被包含文件）与 fail-closed（缺失必选、环、畸形）。
        cfg_dir = base_dir / ".cargo"
        cfg_dir.mkdir(parents=True, exist_ok=True)
        cfg_toml = cfg_dir / "config.toml"
        inc_a = cfg_dir / "a.toml"
        inc_b = cfg_dir / "b.toml"
        try:
            inc_a.write_text('[build]\nrustc = "/a/rustc"\n')
            inc_b.write_text('[build]\nrustc = "/b/rustc"\n')
            cfg_toml.write_text('include = ["a.toml", "b.toml"]\n')
            self.assertEqual(
                verification._cargo_build_config(primary, env_iso)["rustc"][0], "/b/rustc"
            )
            cfg_toml.write_text(
                'include = ["a.toml", "b.toml"]\n[build]\nrustc = "/parent/rustc"\n'
            )
            self.assertEqual(
                verification._cargo_build_config(primary, env_iso)["rustc"][0], "/parent/rustc"
            )
            # 循环 include 必须 fail-closed 而不是死循环。
            inc_a.write_text('include = ["b.toml"]\n')
            inc_b.write_text('include = ["a.toml"]\n')
            cfg_toml.write_text('include = ["a.toml"]\n')
            with self.assertRaisesRegex(ValueError, "cycle"):
                verification.build_recipe(primary, "debug", env=env_iso)
            # 必选缺失与畸形 include 条目一律 fail-closed。
            for bad_case, bad_toml in (
                ("missing-str", 'include = ["missing.toml"]\n'),
                ("missing-table", 'include = [{ path = "missing.toml", optional = false }]\n'),
                ("invalid-type", "include = true"),
                ("bad-path-type", "include = [{ path = 123 }]\n"),
                ("bad-optional-type", 'include = [{ path = "a.toml", optional = "yes" }]\n'),
                ("unknown-key", 'include = [{ path = "a.toml", extra = true }]\n'),
                ("non-toml-ext", 'include = [{ path = "missing", optional = true }]\n'),
            ):
                with self.subTest(bad_include=bad_case):
                    cfg_toml.write_text(bad_toml)
                    with self.assertRaises(ValueError):
                        verification.build_recipe(primary, "debug", env=env_iso)
        finally:
            inc_a.unlink(missing_ok=True)
            inc_b.unlink(missing_ok=True)
            cfg_toml.unlink(missing_ok=True)

    def test_ci_linux_web_core_doctor_accepts_canonical_prebuilt_and_keeps_strict_fail_closed(self):
        tc_path = self.root / "rust-toolchain.toml"
        tc_path.write_text('[toolchain]\nchannel = "1.100.0"\n')
        cfg_home = Path(self.temp.name) / "ci-cargo-home"
        cfg_home.mkdir()
        ci_base = {
            "CI": "true",
            "CARGO_HOME": str(cfg_home),
            "CARGO_INCREMENTAL": "0",
            "CARGO_PROFILE_DEV_DEBUG": "0",
            "CARGO_PROFILE_TEST_DEBUG": "0",
        }
        producer_env = {
            **ci_base,
            "RUSTC_WRAPPER": "sccache",
            "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER": "clang",
            "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS": "-C link-arg=-fuse-ld=mold",
        }
        fake_rustc = "rustc 1.100.0 (0ef1bc386 2026-11-09)\nhost: x86_64-unknown-linux-gnu"
        with (
            patch.object(verification.platform, "system", return_value="Linux"),
            patch.object(verification.platform, "machine", return_value="x86_64"),
        ):
            with (
                patch.dict(os.environ, producer_env, clear=True),
                patch.object(verification.subprocess, "check_output", return_value=fake_rustc),
            ):
                prod_recipe = verification.build_recipe(self.root, "debug")
            receipt = {"buildRecipe": prod_recipe}
            # 下游 web-core-* runner 无 rustc 且无链接器变量，但同处 CI 规范环境，doctor (strict=False) 应通过。
            with (
                patch.dict(os.environ, ci_base, clear=True),
                patch.object(
                    verification.subprocess,
                    "check_output",
                    side_effect=FileNotFoundError("no rustc"),
                ),
            ):
                verification.verify_build_recipe(self.root, receipt, "debug", strict=False)
                # 跨 worktree 复用（strict=True 或带 reusedFrom）绝不走 CI 放行。
                with self.assertRaisesRegex(ValueError, "build recipe"):
                    verification.verify_build_recipe(self.root, receipt, "debug", strict=True)
                with self.assertRaisesRegex(ValueError, "build recipe"):
                    verification.verify_build_recipe(
                        self.root, {**receipt, "reusedFrom": "/other"}, "debug", strict=False
                    )
                # 消费端出现非规范 RUSTFLAGS 或 option_env! 漂移仍必须拒绝。
                for extra in (
                    {"AREAL_DEFAULT_BOT_GATEWAY_URL": "https://drift.invalid"},
                    {"RUSTFLAGS": "-C opt-level=1"},
                ):
                    with patch.dict(os.environ, {**ci_base, **extra}, clear=True):
                        with self.assertRaisesRegex(ValueError, "build recipe"):
                            verification.verify_build_recipe(
                                self.root, receipt, "debug", strict=False
                            )
            # 生产端若带了自定义 gateway 或 RUSTFLAGS，即使在 CI 下 doctor 也必须拒绝。
            for bad_prod in (
                {"AREAL_DEFAULT_BOT_GATEWAY_URL": "https://custom.invalid"},
                {"RUSTFLAGS": "-C opt-level=1"},
            ):
                with (
                    patch.dict(os.environ, {**producer_env, **bad_prod}, clear=True),
                    patch.object(verification.subprocess, "check_output", return_value=fake_rustc),
                ):
                    bad_receipt = {"buildRecipe": verification.build_recipe(self.root, "debug")}
                with (
                    patch.dict(os.environ, ci_base, clear=True),
                    patch.object(
                        verification.subprocess,
                        "check_output",
                        side_effect=FileNotFoundError("no rustc"),
                    ),
                ):
                    with self.assertRaisesRegex(ValueError, "build recipe"):
                        verification.verify_build_recipe(
                            self.root, bad_receipt, "debug", strict=False
                        )

    def _prepare_nsh_smoke_fixture(self, fake):
        (fake / "package.json").write_text(
            json.dumps({"scripts": {"lint": "echo lint >> calls.log"}})
        )
        (fake / "tests/localHostTransport.test.mjs").write_text(
            "import test from 'node:test'; test('ok', () => {});\n"
        )
        (fake / "tests/Sample.test.ts").write_text("")
        return (
            f"{Path(sys.executable).parent}:{Path(shutil.which('node')).parent}:"
            f"{Path(shutil.which('npm')).parent}:/usr/bin:/bin"
        )

    def _nsh_smoke_calls(self, log, command="nsh.sh"):
        recorded = log.read_text()
        self.assertIn("lint", recorded.splitlines())
        self.assertIn(f"{command} build . -o .nsh/smoke-app", recorded)
        return recorded

    def test_nsh_smoke_visual_scope_skips_matrices_for_non_ui_ts_and_runs_for_ui(self):
        pre_spec = importlib.util.spec_from_file_location(
            "pre_review", ROOT / "scripts/pre-review.py"
        )
        pre_review = importlib.util.module_from_spec(pre_spec)
        pre_spec.loader.exec_module(pre_review)

        def smoke_cmd(paths):
            return next(
                s["cmd"] for s in pre_review.build_steps(ROOT, paths) if s["id"] == "nsh-smoke"
            )

        clean = {k: v for k, v in os.environ.items() if k != "AREAL_NSH_FULL_VISUAL"}
        non_ui = (
            "clients/nsh/transports/hostStopMonitor.ts clients/nsh/shared/scopedOperationLedger.ts "
            "clients/client-ts/src/command-identity/index.ts "
            "clients/client-ts/src/command-identity/index.test.ts clients/nsh/tests/unit/a.test.ts"
        ).split()
        with patch.dict(os.environ, clean, clear=True):
            self.assertEqual(
                smoke_cmd(non_ui), ["bash", "clients/nsh/scripts/smoke.sh", "--skip-visual"]
            )
            for path in (
                "clients/nsh/shared/hostRpcError.ts clients/nsh/transports/unknown.ts "
                "clients/client-ts/src/unknown.ts "
                "clients/client-ts/src/task-center-filter/filter.ts "
                "clients/client-ts/src/task-center-filter/predicates.ts "
                "clients/client-ts/src/task-center-filter/index.ts "
                "clients/nsh/transports/localHostTransport.ts "
                "clients/nsh/features/browser/address.ts clients/nsh/features/browser/viewport.ts "
                "clients/nsh/features/chat/projection.ts clients/nsh/assets/preview.png "
                "clients/nsh/shared/i18n.ts clients/nsh/features/chat/ChatFeature.tsx "
                "clients/nsh/theme.json clients/nsh/ui-kit/tokens.ts "
                "clients/nsh/tests/visual/composerFixtures.ts "
                "clients/nsh/ext/areal-nsh-native/src/lib.rs"
            ).split():
                self.assertEqual(smoke_cmd([path]), ["bash", "clients/nsh/scripts/smoke.sh"], path)
        with patch.dict(os.environ, {**clean, "AREAL_NSH_FULL_VISUAL": "1"}, clear=True):
            self.assertEqual(smoke_cmd(non_ui), ["bash", "clients/nsh/scripts/smoke.sh"])
        fake = Path(self.temp.name) / "nsh-fixture"
        for sub in ("scripts", "tests", "ext/areal-nsh-native", "bin"):
            (fake / sub).mkdir(parents=True)
        for rel in ("scripts/smoke.sh", "nsh.json"):
            shutil.copy2(ROOT / "clients/nsh" / rel, fake / rel)
        common_path = self._prepare_nsh_smoke_fixture(fake)
        log = fake / "calls.log"
        for rel in ("bin/nsh", "bin/cargo", "scripts/nsh.sh"):
            p = fake / rel
            p.write_text(f'#!/bin/sh\necho "{p.name} $*" >> "{log}"\n')
            p.chmod(0o755)
        env = {"HOME": str(fake), "PATH": f"{fake / 'bin'}:{common_path}"}
        for flag, extra, full in (
            (["--skip-visual"], {}, False),
            (["--skip-visual"], {"AREAL_NSH_FULL_VISUAL": "1"}, True),
            ([], {}, True),
        ):
            log.unlink(missing_ok=True)
            proc = subprocess.run(
                ["bash", str(fake / "scripts/smoke.sh"), *flag],
                env={**env, **extra},
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            recorded = self._nsh_smoke_calls(log)
            self.assertIn("nsh.sh check .", recorded)
            self.assertEqual("nsh.sh test ." in recorded, full)
            if not full:
                self.assertIn(
                    "cargo test --locked --manifest-path ext/areal-nsh-native/Cargo.toml", recorded
                )
                self.assertIn("nsh.sh test tests/Sample.test.ts", recorded)

        # Missing nsh CLI: local warns loudly, CI fails unless --manifest-only is explicit.
        no_nsh_bin = fake / "no-nsh-bin"
        no_nsh_bin.mkdir()
        no_nsh_env = {"HOME": str(fake), "PATH": f"{no_nsh_bin}:{common_path}"}
        local_missing = subprocess.run(
            ["bash", str(fake / "scripts/smoke.sh")],
            env=no_nsh_env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(local_missing.returncode, 0, local_missing.stdout + local_missing.stderr)
        self.assertIn(
            "WARNING: NSH_CLI_MISSING (manifest-only, NOT a native journey pass)",
            local_missing.stderr,
        )
        for ci_var in ({"CI": "true"}, {"CI": "1"}, {"GITHUB_ACTIONS": "true"}):
            ci_missing = subprocess.run(
                ["bash", str(fake / "scripts/smoke.sh")],
                env={**no_nsh_env, **ci_var},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(ci_missing.returncode, 0, ci_missing.stdout + ci_missing.stderr)
            self.assertIn(
                "WARNING: NSH_CLI_MISSING (manifest-only, NOT a native journey pass)",
                ci_missing.stderr,
            )
            ci_manifest_only = subprocess.run(
                ["bash", str(fake / "scripts/smoke.sh"), "--manifest-only"],
                env={**no_nsh_env, **ci_var},
                capture_output=True,
                text=True,
            )
            self.assertEqual(
                ci_manifest_only.returncode, 0, ci_manifest_only.stdout + ci_manifest_only.stderr
            )

        for req_args in ([], ["--skip-visual"]):
            req_missing = subprocess.run(
                ["bash", str(fake / "scripts/smoke.sh"), *req_args],
                env={**no_nsh_env, "AREAL_REQUIRE_NSH_CLI": "1"},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(req_missing.returncode, 0, req_missing.stdout + req_missing.stderr)
            self.assertIn("AREAL_REQUIRE_NSH_CLI=1", req_missing.stderr)
        req_manifest_only = subprocess.run(
            ["bash", str(fake / "scripts/smoke.sh"), "--manifest-only"],
            env={**no_nsh_env, "AREAL_REQUIRE_NSH_CLI": "1"},
            capture_output=True,
            text=True,
        )
        self.assertEqual(
            req_manifest_only.returncode, 0, req_manifest_only.stdout + req_manifest_only.stderr
        )

    @unittest.skipUnless(sys.platform == "darwin", "macOS-only NSH rustup cargo routing")
    def test_nsh_scripts_prefer_rustup_cargo_and_isolate_target_dir(self):
        fake = Path(self.temp.name) / "nsh-rustup-fixture"
        for sub in (
            "scripts",
            "tests",
            "ext/areal-nsh-native",
            "custom-bin",
            "rustup-bin",
            "cargo-home",
        ):
            (fake / sub).mkdir(parents=True)
        for rel in ("scripts/smoke.sh", "nsh.json"):
            shutil.copy2(ROOT / "clients/nsh" / rel, fake / rel)
        common_path = self._prepare_nsh_smoke_fixture(fake)
        log = fake / "calls.log"
        # 模拟前置 huacnlee/cargo（输出包含 huacnlee/cargo），以及可用的 stock rustup cargo。
        custom_cargo = fake / "custom-bin/cargo"
        custom_cargo.write_text(
            f'#!/bin/sh\nif [ "${{1:-}}" = "--version" ]; then echo "cargo 1.102.0 (15a936eac 2026-12-23) (huacnlee/cargo 0.103.0-5)"; exit 0; fi\n'
            f'echo "custom-cargo $* TARGET=${{CARGO_TARGET_DIR:-unset}}" >> "{log}"\n'
        )
        custom_cargo.chmod(0o755)
        rustup_cargo = fake / "rustup-bin/cargo"
        rustup_cargo.write_text(
            f'#!/bin/sh\nif [ "${{1:-}}" = "--version" ]; then echo "cargo 1.100.0 (stock)"; exit 0; fi\n'
            f'echo "rustup-cargo $* TARGET=${{CARGO_TARGET_DIR:-unset}}" >> "{log}"\n'
        )
        rustup_cargo.chmod(0o755)
        rustup_rustc = fake / "rustup-bin/rustc"
        rustup_rustc.write_text(
            '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "rustc 1.100.0 (stock)"; exit 0; fi\nexit 0\n'
        )
        rustup_rustc.chmod(0o755)
        rustup_bin = fake / "rustup-bin/rustup"
        rustup_bin.write_text(
            f'#!/bin/sh\nif [ "${{1:-}}" = "which" ] && [ "${{2:-}}" = "cargo" ]; then echo "{rustup_cargo}"; exit 0; fi\nexit 1\n'
        )
        rustup_bin.chmod(0o755)
        for rel in ("custom-bin/nsh", "scripts/nsh.sh"):
            p = fake / rel
            p.write_text(
                f'#!/bin/sh\necho "{p.name} $* CARGO=$(command -v cargo) TARGET=${{CARGO_TARGET_DIR:-unset}}" >> "{log}"\n'
            )
            p.chmod(0o755)

        base_env = {
            "HOME": str(fake),
            "CARGO_HOME": str(fake / "cargo-home"),
            "PATH": f"{fake / 'custom-bin'}:{fake / 'rustup-bin'}:{common_path}",
        }

        # 1) 未显式指定 CARGO_TARGET_DIR：切换到 rustup-cargo 并自动隔离到 CARGO_HOME/nsh-target。
        proc = subprocess.run(
            ["bash", str(fake / "scripts/smoke.sh"), "--skip-visual"],
            env=base_env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        recorded = self._nsh_smoke_calls(log)
        expected_target = str(fake / "cargo-home/nsh-target")
        self.assertIn(
            f"rustup-cargo test --locked --manifest-path ext/areal-nsh-native/Cargo.toml TARGET={expected_target}",
            recorded,
        )
        self.assertIn(f"CARGO={rustup_cargo} TARGET={expected_target}", recorded)
        self.assertNotIn("custom-cargo test", recorded)

        # 2) 显式指定 CARGO_TARGET_DIR：保留调用方覆盖，同时仍优先 rustup-cargo。
        log.unlink()
        explicit_target = str(fake / "explicit-target")
        proc = subprocess.run(
            ["bash", str(fake / "scripts/smoke.sh"), "--skip-visual"],
            env={**base_env, "CARGO_TARGET_DIR": explicit_target},
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        recorded = self._nsh_smoke_calls(log)
        self.assertIn(
            f"rustup-cargo test --locked --manifest-path ext/areal-nsh-native/Cargo.toml TARGET={explicit_target}",
            recorded,
        )
        self.assertIn(f"CARGO={rustup_cargo} TARGET={explicit_target}", recorded)

        # 3) 直接调用真实 scripts/nsh.sh 同样优先 rustup-cargo，自动覆盖未显式放行的私有临时 CARGO_TARGET_DIR，
        #    并在设置 AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR=1 时保留显式临时覆盖。
        prepare_nsh_patch(fake, fake / "cargo-home")
        for extra_env, want_target in (
            ({}, expected_target),
            ({"CARGO_TARGET_DIR": explicit_target}, expected_target),
            (
                {"CARGO_TARGET_DIR": explicit_target, "AREAL_NSH_ALLOW_PRIVATE_TARGET_DIR": "1"},
                explicit_target,
            ),
        ):
            log.unlink(missing_ok=True)
            proc = subprocess.run(
                ["bash", str(fake / "scripts/nsh.sh"), "--version"],
                env={**base_env, **extra_env},
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            recorded = log.read_text()
            self.assertIn(f"nsh --version CARGO={rustup_cargo} TARGET={want_target}", recorded)
            if extra_env == {"CARGO_TARGET_DIR": explicit_target}:
                self.assertIn("WARN: overriding private temp CARGO_TARGET_DIR", proc.stderr)

    @unittest.skipUnless(sys.platform == "darwin", "macOS-only NSH rustup cargo routing")
    def test_nsh_scripts_keep_working_stock_cargo_over_broken_fallback(self):
        fake = Path(self.temp.name) / "nsh-stock-fallback-fixture"
        for sub in (
            "scripts",
            "tests",
            "patches",
            "ext/areal-nsh-native",
            "tool-bin",
            "stock-bin",
            "huacnlee-bin",
            "home/.rustup/bin",
            "home/.cargo/bin",
            "empty-rustup-home",
            "cargo-home",
        ):
            (fake / sub).mkdir(parents=True)
        for rel in ("scripts/smoke.sh", "scripts/nsh.sh", "nsh.json"):
            shutil.copy2(ROOT / "clients/nsh" / rel, fake / rel)
        prepare_nsh_patch(fake, fake / "cargo-home")
        common_path = self._prepare_nsh_smoke_fixture(fake)
        log = fake / "calls.log"

        # 可用的独立 stock 工具链（无 rustup 同级目录，非 huacnlee/cargo）。
        stock_cargo = fake / "stock-bin/cargo"
        stock_cargo.write_text(
            f'#!/bin/sh\nif [ "${{1:-}}" = "--version" ]; then echo "cargo 1.100.0 (3acc79c0c 2026-11-05)"; exit 0; fi\n'
            f'echo "stock-cargo $*" >> "{log}"\n'
        )
        stock_cargo.chmod(0o755)
        stock_rustc = fake / "stock-bin/rustc"
        stock_rustc.write_text(
            '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "rustc 1.100.0 (0ef1bc386 2026-11-09)"; exit 0; fi\nexit 0\n'
        )
        stock_rustc.chmod(0o755)

        # 可执行但离线失效的 rustup proxy 回退候选（模拟未安装 1.100.0 的 proxy）。
        broken_cargo = fake / "home/.rustup/bin/cargo"
        broken_cargo.write_text(
            f'#!/bin/sh\necho "broken-fallback-cargo $*" >> "{log}"\n'
            "echo \"error: toolchain '1.100.0-aarch64-apple-darwin' is not installed\" >&2\nexit 1\n"
        )
        broken_cargo.chmod(0o755)
        broken_rustc = fake / "home/.rustup/bin/rustc"
        broken_rustc.write_text(
            "#!/bin/sh\necho \"error: toolchain '1.100.0-aarch64-apple-darwin' is not installed\" >&2\nexit 1\n"
        )
        broken_rustc.chmod(0o755)

        nsh_bin = fake / "tool-bin/nsh"
        nsh_bin.write_text(
            f'#!/bin/sh\necho "nsh $* CARGO=$(command -v cargo) RUSTC=$(command -v rustc)" >> "{log}"\n'
            "cargo --version >/dev/null && rustc --version >/dev/null\n"
        )
        nsh_bin.chmod(0o755)

        stock_env = {
            "HOME": str(fake / "home"),
            "RUSTUP_HOME": str(fake / "empty-rustup-home"),
            "RUSTUP_AUTO_INSTALL": "0",
            "CARGO_HOME": str(fake / "cargo-home"),
            "PATH": f"{fake / 'tool-bin'}:{fake / 'stock-bin'}:{common_path}",
        }

        # 1) 工作良好的 stock cargo + rustc、无 rustup、且存在可执行但失效的 fallback proxy：
        #    smoke.sh 与 nsh.sh 都必须保留调用方 stock 工具链并成功。
        proc = subprocess.run(
            ["bash", str(fake / "scripts/smoke.sh"), "--skip-visual"],
            env=stock_env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        recorded = self._nsh_smoke_calls(log, "nsh")
        self.assertIn(
            "stock-cargo test --locked --manifest-path ext/areal-nsh-native/Cargo.toml", recorded
        )
        self.assertIn(f"CARGO={stock_cargo} RUSTC={stock_rustc}", recorded)
        self.assertNotIn("broken-fallback-cargo", recorded)

        log.unlink()
        proc = subprocess.run(
            ["bash", str(fake / "scripts/nsh.sh"), "--version"],
            env=stock_env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        recorded = log.read_text()
        self.assertIn(f"nsh --version CARGO={stock_cargo} RUSTC={stock_rustc}", recorded)
        self.assertNotIn("broken-fallback-cargo", recorded)

        # 2) 当 PATH 前置 huacnlee/cargo、rustup 查找失败且第一个 fallback 失效（含 cargo 正常但同级 rustc 失效）时：
        #    必须跳过失效 fallback，选择经校验可用的 ~/.cargo/bin/cargo。
        huacnlee_cargo = fake / "huacnlee-bin/cargo"
        huacnlee_cargo.write_text(
            f'#!/bin/sh\nif [ "${{1:-}}" = "--version" ]; then echo "cargo 1.102.0 (huacnlee/cargo 0.103.0-5)"; exit 0; fi\n'
            f'echo "huacnlee-cargo $*" >> "{log}"\n'
        )
        huacnlee_cargo.chmod(0o755)
        failing_rustup = fake / "huacnlee-bin/rustup"
        failing_rustup.write_text("#!/bin/sh\nexit 1\n")
        failing_rustup.chmod(0o755)
        good_fallback_cargo = fake / "home/.cargo/bin/cargo"
        good_fallback_cargo.write_text(
            f'#!/bin/sh\nif [ "${{1:-}}" = "--version" ]; then echo "cargo 1.100.0 (stock-fallback)"; exit 0; fi\n'
            f'echo "good-fallback-cargo $*" >> "{log}"\n'
        )
        good_fallback_cargo.chmod(0o755)
        good_fallback_rustc = fake / "home/.cargo/bin/rustc"
        good_fallback_rustc.write_text(
            '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "rustc 1.100.0 (stock-fallback)"; exit 0; fi\nexit 0\n'
        )
        good_fallback_rustc.chmod(0o755)

        fallback_env = {
            **stock_env,
            "PATH": f"{fake / 'tool-bin'}:{fake / 'huacnlee-bin'}:{fake / 'stock-bin'}:{common_path}",
        }
        log.unlink()
        proc = subprocess.run(
            ["bash", str(fake / "scripts/smoke.sh"), "--skip-visual"],
            env=fallback_env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        recorded = self._nsh_smoke_calls(log, "nsh")
        self.assertIn(
            "good-fallback-cargo test --locked --manifest-path ext/areal-nsh-native/Cargo.toml",
            recorded,
        )
        self.assertIn(f"CARGO={good_fallback_cargo} RUSTC={good_fallback_rustc}", recorded)
        self.assertNotIn("huacnlee-cargo", recorded)

        # 即便 fallback 的 cargo --version 返回 0，只要同级 rustc --version 失败也必须跳过。
        broken_cargo.write_text(
            f'#!/bin/sh\nif [ "${{1:-}}" = "--version" ]; then echo "cargo 1.100.0 (broken-rustc-sibling)"; exit 0; fi\n'
            f'echo "broken-fallback-cargo $*" >> "{log}"\nexit 1\n'
        )
        broken_cargo.chmod(0o755)
        log.unlink()
        proc = subprocess.run(
            ["bash", str(fake / "scripts/nsh.sh"), "--version"],
            env=fallback_env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        recorded = log.read_text()
        self.assertIn(
            f"nsh --version CARGO={good_fallback_cargo} RUSTC={good_fallback_rustc}", recorded
        )
        self.assertNotIn("huacnlee-cargo", recorded)
        self.assertNotIn("broken-fallback-cargo", recorded)

    @unittest.skipUnless(sys.platform == "darwin", "macOS-only NSH target dir isolation")
    def test_nsh_version_query_succeeds_with_readonly_cargo_home(self):
        fake = Path(self.temp.name) / "nsh-readonly-home-fixture"
        for sub in ("scripts", "patches", "bin", "ro-cargo-home"):
            (fake / sub).mkdir(parents=True)
        prepare_nsh_patch(fake, fake / "ro-cargo-home")

        stock_cargo = fake / "bin/cargo"
        stock_cargo.write_text('#!/bin/sh\necho "cargo 1.100.0 (stock)"\n')
        stock_cargo.chmod(0o755)
        nsh_bin = fake / "bin/nsh"
        nsh_bin.write_text(
            '#!/bin/sh\necho "nsh 0.11.1 (test) TARGET=${CARGO_TARGET_DIR:-unset}"\n'
        )
        nsh_bin.chmod(0o755)

        ro_cargo_home = fake / "ro-cargo-home"
        ro_cargo_home.chmod(0o555)
        try:
            env = {
                "HOME": str(fake),
                "CARGO_HOME": str(ro_cargo_home),
                "PATH": f"{fake / 'bin'}:{Path(sys.executable).parent}:/usr/bin:/bin",
            }
            proc = subprocess.run(
                ["bash", str(fake / "scripts/nsh.sh"), "--version"],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(proc.stderr, "")
            self.assertIn(f"TARGET={ro_cargo_home / 'nsh-target'}", proc.stdout)
            self.assertFalse((ro_cargo_home / "nsh-target").exists())
            self.assertFalse((fake / ".cargo/nsh-target").exists())
        finally:
            ro_cargo_home.chmod(0o755)

    def test_nsh_version_query_readonly_home_with_ci_env_and_no_huacnlee(self):
        repo = Path(self.temp.name) / "nsh-ro-ci-env-repo"
        nsh_dir = repo / "clients/nsh"
        ro_home = repo / "ro-home"
        ro_home_cargo = ro_home / ".cargo"
        ro_cargo_home = repo / "ro-cargo-home"
        xdg_cache = repo / "xdg-cache"
        tool_bin = repo / "tool-bin"
        agents_scripts = repo / ".agents/scripts"
        for sub in (
            nsh_dir,
            ro_home_cargo,
            ro_cargo_home,
            xdg_cache,
            tool_bin,
            agents_scripts,
        ):
            sub.mkdir(parents=True, exist_ok=True)

        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        prepare_nsh_patch(nsh_dir, ro_cargo_home)
        shutil.copytree(ro_cargo_home / "registry", ro_home_cargo / "registry")
        (nsh_dir / "nsh-toolchain.json").write_text(
            '{\n  "version": "0.11.1"\n}\n', encoding="utf-8"
        )

        stock_cargo = tool_bin / "cargo"
        stock_cargo.write_text('#!/bin/sh\necho "cargo 1.100.0 (stock)"\n', encoding="utf-8")
        stock_cargo.chmod(0o755)
        nsh_bin = tool_bin / "nsh"
        nsh_bin.write_text(
            '#!/bin/sh\necho "nsh 0.11.1 (test) TARGET=${CARGO_TARGET_DIR:-unset}"\n',
            encoding="utf-8",
        )
        nsh_bin.chmod(0o755)

        wrapper_path = agents_scripts / "with-ci-env.sh"
        legacy_wrapper = (
            "#!/usr/bin/env bash\n"
            "_areal_setup_ci_env() {\n"
            "  local in_nsh=0\n"
            '  case "$PWD" in */clients/nsh|*/clients/nsh/*) in_nsh=1 ;; esac\n'
            '  local huacnlee_bin="$HOME/.local/share/huacnlee-cargo/bin"\n'
            '  if [ "${AREAL_USE_RUSTUP_CARGO:-0}" != "1" ]; then\n'
            '    if [ -x "$huacnlee_bin/cargo" ]; then\n'
            "      :\n"
            '    elif [ "$in_nsh" = "1" ] && [ -z "${CARGO_TARGET_DIR:-}" ]; then\n'
            '      mkdir -p "$HOME/.cargo/nsh-target"\n'
            '      export CARGO_TARGET_DIR="$HOME/.cargo/nsh-target"\n'
            "    fi\n"
            "  else\n"
            '    if [ -z "${CARGO_TARGET_DIR:-}" ]; then\n'
            '      mkdir -p "$HOME/.cargo/nsh-target"\n'
            '      export CARGO_TARGET_DIR="$HOME/.cargo/nsh-target"\n'
            "    fi\n"
            "  fi\n"
            "  export AREAL_WITH_CI_ENV_ACTIVE=1\n"
            "}\n"
            "_areal_is_sourced=0\n"
            "if (return 0 2>/dev/null); then _areal_is_sourced=1; fi\n"
            "_areal_setup_ci_env\n"
            "unset -f _areal_setup_ci_env\n"
            'if [ "$_areal_is_sourced" = "1" ]; then unset _areal_is_sourced; return 0; fi\n'
            "unset _areal_is_sourced\n"
            'exec "$@"\n'
        )
        wrapper_path.write_text(legacy_wrapper, encoding="utf-8")
        wrapper_path.chmod(0o755)

        ro_cargo_home.chmod(0o555)
        ro_home_cargo.chmod(0o555)
        ro_home.chmod(0o555)
        try:

            def run_readonly_matrix(label: str, *, check_wrapped: bool):
                for mode in (None, "0", "1"):
                    for cargo_home_env, expected_target in (
                        (str(ro_cargo_home), str(ro_cargo_home / "nsh-target")),
                        (None, str(ro_home_cargo / "nsh-target")),
                    ):
                        with self.subTest(
                            variant=label,
                            use_rustup=mode,
                            cargo_home=cargo_home_env,
                        ):
                            env = {
                                "HOME": str(ro_home),
                                "XDG_CACHE_HOME": str(xdg_cache),
                                "PATH": f"{tool_bin}:{Path(sys.executable).parent}:/usr/bin:/bin",
                                "AREAL_RELAY_NODE_BIN": "/bin/sh",
                            }
                            if mode is not None:
                                env["AREAL_USE_RUSTUP_CARGO"] = mode
                            if cargo_home_env is not None:
                                env["CARGO_HOME"] = cargo_home_env

                            direct = subprocess.run(
                                ["bash", str(nsh_dir / "scripts/nsh.sh"), "--version"],
                                cwd=nsh_dir,
                                env=env,
                                capture_output=True,
                                text=True,
                            )
                            self.assertEqual(direct.returncode, 0, direct.stdout + direct.stderr)
                            self.assertEqual(direct.stderr, "")
                            self.assertIn(f"TARGET={expected_target}", direct.stdout)
                            self.assertFalse((ro_cargo_home / "nsh-target").exists())
                            self.assertFalse((ro_home_cargo / "nsh-target").exists())

                            if check_wrapped:
                                wrapped = subprocess.run(
                                    [
                                        str(wrapper_path),
                                        "bash",
                                        str(nsh_dir / "scripts/nsh.sh"),
                                        "--version",
                                    ],
                                    cwd=repo,
                                    env=env,
                                    capture_output=True,
                                    text=True,
                                )
                                self.assertEqual(
                                    wrapped.returncode, 0, wrapped.stdout + wrapped.stderr
                                )
                                self.assertEqual(wrapped.stderr, "")
                                self.assertEqual(wrapped.stdout, direct.stdout)
                                self.assertFalse((ro_cargo_home / "nsh-target").exists())
                                self.assertFalse((ro_home_cargo / "nsh-target").exists())

            # 即使回退到旧版带急切 mkdir -p 的 with-ci-env.sh，直接调用 nsh.sh --version 仍只读不写。
            run_readonly_matrix("legacy-with-ci-env", check_wrapped=False)

            # 本机存在真实 .agents/scripts/with-ci-env.sh 时，验证直接调用与外层包装在只读 HOME/CARGO_HOME 下均不创建 nsh-target。
            real_wrapper = ROOT / ".agents/scripts/with-ci-env.sh"
            if real_wrapper.is_file():
                shutil.copy2(real_wrapper, wrapper_path)
                wrapper_path.chmod(0o755)
                run_readonly_matrix("real-with-ci-env", check_wrapped=True)
        finally:
            ro_home.chmod(0o755)
            ro_home_cargo.chmod(0o755)
            ro_cargo_home.chmod(0o755)

    def test_nsh_sh_bootstraps_canonical_ci_env_and_matches_wrapper(self):
        repo = Path(self.temp.name) / "nsh-ci-env-repo"
        nsh_dir = repo / "clients/nsh"
        home_dir = repo / "home"
        cargo_home = repo / "cargo-home"
        stock_bin = repo / "stock-bin"
        tool_bin = repo / "tool-bin"
        huacnlee_bin = home_dir / ".local/share/huacnlee-cargo/bin"
        nsh_bins_dir = home_dir / ".local/share/areal-nsh-bins"
        pinned_nsh_root = nsh_bins_dir / "0.11.1"
        pinned_nsh_bin = pinned_nsh_root / "bin"
        agents_scripts = repo / ".agents/scripts"
        for sub in (
            nsh_dir,
            home_dir,
            cargo_home,
            stock_bin,
            tool_bin,
            huacnlee_bin,
            pinned_nsh_bin,
            agents_scripts,
        ):
            sub.mkdir(parents=True, exist_ok=True)

        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        subprocess.run(
            [
                "git",
                "-C",
                str(repo),
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "--allow-empty",
                "-qm",
                "init",
            ],
            check=True,
        )

        prepare_nsh_patch(nsh_dir, cargo_home)
        (nsh_dir / "nsh-toolchain.json").write_text(
            '{\n  "version": "0.11.1"\n}\n', encoding="utf-8"
        )

        for stub_name in ("local-linker-wrapper.sh", "local-test-runner.sh"):
            stub = agents_scripts / stub_name
            stub.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            stub.chmod(0o755)

        stock_cargo = stock_bin / "cargo"
        stock_cargo.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            "args = sys.argv[1:]\n"
            "if args == ['--version']:\n"
            "    print('cargo 1.100.0 (stock)')\n"
            "    raise SystemExit(0)\n"
            "if 'metadata' in args:\n"
            "    macos_src = os.environ.get('NSH_MACOS_SOURCE', '')\n"
            "    print(json.dumps({'packages': [\n"
            "        {'name': 'nsh-core', 'version': '0.11.1',\n"
            "         'source': 'registry+https://github.com/rust-lang/crates.io-index'},\n"
            "        {'name': 'nsh-platform-macos', 'version': '0.11.1',\n"
            "         'manifest_path': os.path.join(macos_src, 'Cargo.toml')},\n"
            "    ]}))\n"
            "    raise SystemExit(0)\n",
            encoding="utf-8",
        )
        stock_cargo.chmod(0o755)
        stock_rustc = stock_bin / "rustc"
        stock_rustc.write_text(
            '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "rustc 1.100.0 (stock)"; exit 0; fi\nexit 0\n',
            encoding="utf-8",
        )
        stock_rustc.chmod(0o755)
        rustup_stub = stock_bin / "rustup"
        rustup_stub.write_text(
            f'#!/bin/sh\nif [ "${{1:-}}" = "which" ] && [ "${{2:-}}" = "cargo" ]; then echo "{stock_cargo}"; exit 0; fi\nexit 1\n',
            encoding="utf-8",
        )
        rustup_stub.chmod(0o755)
        huacnlee_cargo = huacnlee_bin / "cargo"
        huacnlee_cargo.write_text(
            '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "cargo 1.102.0 (huacnlee/cargo 0.103.0-5)"; exit 0; fi\nexit 1\n',
            encoding="utf-8",
        )
        huacnlee_cargo.chmod(0o755)

        probe_script = (
            "#!/usr/bin/env python3\n"
            "import json, os, shutil\n"
            "keys = [\n"
            "    'PATH',\n"
            "    'CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER',\n"
            "    'CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER',\n"
            "    'CARGO_PROFILE_DEV_STRIP',\n"
            "    'CARGO_PROFILE_TEST_STRIP',\n"
            "    'CARGO_PROFILE_RELEASE_LOCAL_STRIP',\n"
            "    'CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP',\n"
            "    'NSH_HELPER_IDENTITY',\n"
            "    'NSH_HOME',\n"
            "    'CARGO_BUILD_JOBS',\n"
            "    'GIT_TRACE2_EVENT',\n"
            "    'TMPDIR',\n"
            "    'CARGO_TARGET_DIR',\n"
            "    'AREAL_WITH_CI_ENV_ACTIVE',\n"
            "    'AREAL_USE_RUSTUP_CARGO',\n"
            "]\n"
            "payload = {k: os.environ.get(k) for k in keys}\n"
            "payload['CARGO_BIN'] = shutil.which('cargo')\n"
            "payload['NSH_BIN'] = shutil.which('nsh')\n"
            "print(json.dumps(payload, sort_keys=True))\n"
        )
        for nsh_bin in (tool_bin / "nsh", pinned_nsh_bin / "nsh"):
            nsh_bin.write_text(probe_script, encoding="utf-8")
            nsh_bin.chmod(0o755)

        test_sign_id = "0123456789abcdef0123456789abcdef01234567"
        calls_log = repo / "with-ci-env-calls.log"
        synthetic_wrapper = agents_scripts / "with-ci-env.sh"
        synthetic_wrapper.write_text(
            "#!/usr/bin/env bash\n"
            "_areal_setup_ci_env() {\n"
            f'  printf "called:%s\\n" "${{AREAL_USE_RUSTUP_CARGO:-0}}" >> "{calls_log}"\n'
            "  local root primary nsh_root nsh_bin_dir huacnlee_bin\n"
            "  root=$(git rev-parse --show-toplevel 2>/dev/null || pwd)\n"
            '  primary=$(git -C "$root" worktree list --porcelain 2>/dev/null | sed -n "1s/^worktree //p" || true)\n'
            "  primary=${primary:-$root}\n"
            '  nsh_root="${AREAL_NSH_BINS_DIR:-$HOME/.local/share/areal-nsh-bins}/0.11.1"\n'
            '  nsh_bin_dir="$nsh_root/bin"\n'
            '  if [ -x "$nsh_bin_dir/nsh" ]; then\n'
            '    case ":$PATH:" in ":$nsh_bin_dir:"*) ;; *) export PATH="$nsh_bin_dir:$PATH" ;; esac\n'
            '    [ -n "${NSH_HOME:-}" ] || export NSH_HOME="$nsh_root"\n'
            "  fi\n"
            '  if [ -n "${TMPDIR:-}" ] && [ "${#TMPDIR}" -gt 50 ]; then export TMPDIR="/tmp"; fi\n'
            '  huacnlee_bin="$HOME/.local/share/huacnlee-cargo/bin"\n'
            "  local in_nsh=0\n"
            '  case "$PWD" in */clients/nsh|*/clients/nsh/*) in_nsh=1 ;; esac\n'
            '  if [ "$in_nsh" = "0" ] && [ $# -gt 0 ]; then\n'
            "    local nsh_arg\n"
            '    for nsh_arg in "$@"; do\n'
            '      case "$nsh_arg" in\n'
            "        nsh|*/nsh|clients/nsh|clients/nsh/*|*/clients/nsh|*/clients/nsh/*|*ext/areal-nsh-native*)\n"
            "          in_nsh=1; break ;;\n"
            "      esac\n"
            "    done\n"
            "  fi\n"
            '  local nsh_cargo_home="${CARGO_HOME:-${HOME:+$HOME/.cargo}}"\n'
            '  local nsh_target_dir="${nsh_cargo_home:+$nsh_cargo_home/nsh-target}"\n'
            '  if [ "${AREAL_USE_RUSTUP_CARGO:-0}" != "1" ]; then\n'
            '    if [ -x "$huacnlee_bin/cargo" ]; then\n'
            '      local p_rem="$PATH:" p_entry p_trimmed p_filtered="" p_sep=""\n'
            '      while [ -n "$p_rem" ]; do\n'
            '        p_entry=${p_rem%%:*}; p_rem=${p_rem#*:}; p_trimmed="${p_entry%/}"\n'
            '        [ "$p_trimmed" = "$huacnlee_bin" ] && continue\n'
            '        p_filtered="$p_filtered$p_sep$p_entry"; p_sep=:\n'
            "      done\n"
            '      export PATH="$huacnlee_bin${p_filtered:+:$p_filtered}"\n'
            '    elif [ "$in_nsh" = "1" ] && [ -z "${CARGO_TARGET_DIR:-}" ] && [ -n "$nsh_target_dir" ]; then\n'
            '      export CARGO_TARGET_DIR="$nsh_target_dir"\n'
            "    fi\n"
            "  else\n"
            '    if [ -z "${CARGO_TARGET_DIR:-}" ] && [ -n "$nsh_target_dir" ]; then\n'
            '      export CARGO_TARGET_DIR="$nsh_target_dir"\n'
            "    fi\n"
            '    case ":$PATH:" in\n'
            '      *":$huacnlee_bin:"*)\n'
            '        local r_rem="$PATH:" r_entry r_trimmed r_filtered="" r_sep="" has_other=0\n'
            '        while [ -n "$r_rem" ]; do\n'
            '          r_entry=${r_rem%%:*}; r_rem=${r_rem#*:}; r_trimmed="${r_entry%/}"\n'
            '          [ "$r_trimmed" = "$huacnlee_bin" ] && continue\n'
            '          [ -n "$r_trimmed" ] && [ -x "$r_trimmed/cargo" ] && has_other=1\n'
            '          r_filtered="$r_filtered$r_sep$r_entry"; r_sep=:\n'
            "        done\n"
            '        [ "$has_other" = "1" ] && export PATH="$r_filtered"\n'
            "        ;;\n"
            "    esac\n"
            "  fi\n"
            '  export CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER="$primary/.agents/scripts/local-test-runner.sh"\n'
            '  export CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER="$primary/.agents/scripts/local-linker-wrapper.sh"\n'
            '  export CARGO_PROFILE_DEV_STRIP="${CARGO_PROFILE_DEV_STRIP:-none}"\n'
            '  export CARGO_PROFILE_TEST_STRIP="${CARGO_PROFILE_TEST_STRIP:-none}"\n'
            '  export CARGO_PROFILE_RELEASE_LOCAL_STRIP="${CARGO_PROFILE_RELEASE_LOCAL_STRIP:-none}"\n'
            '  export CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP="${CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP:-none}"\n'
            '  export NSH_HELPER_IDENTITY="${NSH_HELPER_IDENTITY:-${AREAL_LOCAL_SIGN_IDENTITY}}"\n'
            '  export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-8}"\n'
            '  export GIT_TRACE2_EVENT="${GIT_TRACE2_EVENT:-0}"\n'
            "  export AREAL_WITH_CI_ENV_ACTIVE=1\n"
            "}\n"
            "_areal_is_sourced=0\n"
            "if (return 0 2>/dev/null); then _areal_is_sourced=1; fi\n"
            'if [ "$_areal_is_sourced" = "1" ]; then _areal_setup_ci_env; else _areal_setup_ci_env "$@"; fi\n'
            "unset -f _areal_setup_ci_env\n"
            'if [ "$_areal_is_sourced" = "1" ]; then unset _areal_is_sourced; return 0; fi\n'
            "unset _areal_is_sourced\n"
            'exec "$@"\n',
            encoding="utf-8",
        )
        synthetic_wrapper.chmod(0o755)

        long_tmpdir = "/tmp/" + ("areal-long-tmpdir-" * 4)
        base_env = {
            "HOME": str(home_dir),
            "CARGO_HOME": str(cargo_home),
            "PATH": f"{tool_bin}:{huacnlee_bin}:{stock_bin}:{Path(sys.executable).parent}:/usr/bin:/bin",
            "TMPDIR": long_tmpdir,
            "AREAL_LOCAL_SIGN_IDENTITY": test_sign_id,
            "AREAL_RELAY_NODE_BIN": "/bin/sh",
        }
        expected_primary = repo.resolve()
        home_nsh_target = home_dir / ".cargo/nsh-target"
        cargo_home_nsh_target = cargo_home / "nsh-target"

        def assert_converged(
            checkout_root: Path, wrapper_path: Path, nsh_script: Path, *, check_call_count: bool
        ):
            for mode in (None, "0", "1"):
                with self.subTest(
                    checkout=checkout_root.name,
                    synthetic=check_call_count,
                    use_rustup=mode,
                ):
                    env = dict(base_env)
                    if mode is not None:
                        env["AREAL_USE_RUSTUP_CARGO"] = mode

                    calls_log.unlink(missing_ok=True)
                    shutil.rmtree(home_nsh_target, ignore_errors=True)
                    shutil.rmtree(cargo_home_nsh_target, ignore_errors=True)
                    direct = subprocess.run(
                        ["bash", str(nsh_script), "--version"],
                        cwd=nsh_script.parents[1],
                        env=env,
                        capture_output=True,
                        text=True,
                    )
                    self.assertEqual(direct.returncode, 0, direct.stdout + direct.stderr)
                    self.assertEqual(direct.stderr, "")
                    direct_env = json.loads(direct.stdout)
                    self.assertFalse(home_nsh_target.exists())
                    self.assertFalse(cargo_home_nsh_target.exists())

                    shutil.rmtree(home_nsh_target, ignore_errors=True)
                    shutil.rmtree(cargo_home_nsh_target, ignore_errors=True)
                    wrapped = subprocess.run(
                        [str(wrapper_path), "bash", str(nsh_script), "--version"],
                        cwd=checkout_root,
                        env=env,
                        capture_output=True,
                        text=True,
                    )
                    self.assertEqual(wrapped.returncode, 0, wrapped.stdout + wrapped.stderr)
                    self.assertEqual(wrapped.stderr, "")
                    wrapped_env = json.loads(wrapped.stdout)
                    self.assertFalse(home_nsh_target.exists())
                    self.assertFalse(cargo_home_nsh_target.exists())

                    self.assertEqual(direct_env, wrapped_env)
                    if check_call_count or (
                        sys.platform == "darwin" and platform.machine() == "arm64"
                    ):
                        self.assertEqual(
                            direct_env["CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER"],
                            str(expected_primary / ".agents/scripts/local-linker-wrapper.sh"),
                        )
                        self.assertEqual(direct_env["CARGO_PROFILE_DEV_STRIP"], "none")
                        self.assertEqual(direct_env["CARGO_PROFILE_TEST_STRIP"], "none")
                        self.assertEqual(direct_env["CARGO_PROFILE_RELEASE_LOCAL_STRIP"], "none")
                        self.assertEqual(
                            direct_env["CARGO_PROFILE_RELEASE_LOCAL_BUILD_OVERRIDE_STRIP"], "none"
                        )
                        self.assertEqual(direct_env["NSH_HELPER_IDENTITY"], test_sign_id)
                    self.assertEqual(direct_env["NSH_HOME"], str(pinned_nsh_root))
                    self.assertEqual(direct_env["NSH_BIN"], str(pinned_nsh_bin / "nsh"))
                    self.assertEqual(direct_env["GIT_TRACE2_EVENT"], "0")
                    if check_call_count or sys.platform == "darwin":
                        self.assertEqual(direct_env["CARGO_BUILD_JOBS"], "8")
                        self.assertEqual(direct_env["TMPDIR"], "/tmp")
                    self.assertEqual(direct_env["AREAL_WITH_CI_ENV_ACTIVE"], "1")
                    self.assertEqual(direct_env["AREAL_USE_RUSTUP_CARGO"], mode)

                    path_entries = direct_env["PATH"].split(":")
                    if mode == "1":
                        self.assertEqual(direct_env["CARGO_BIN"], str(stock_cargo))
                        self.assertNotIn(str(huacnlee_bin), path_entries)
                        self.assertEqual(direct_env["CARGO_TARGET_DIR"], str(cargo_home_nsh_target))
                    else:
                        self.assertIn(str(huacnlee_bin), path_entries)
                        if sys.platform == "darwin":
                            self.assertEqual(direct_env["CARGO_BIN"], str(stock_cargo))
                            self.assertEqual(path_entries[0], str(stock_bin))
                            self.assertEqual(
                                direct_env["CARGO_TARGET_DIR"], str(cargo_home_nsh_target)
                            )
                        else:
                            self.assertEqual(direct_env["CARGO_BIN"], str(huacnlee_cargo))
                            self.assertEqual(path_entries[0], str(huacnlee_bin))
                            self.assertIsNone(direct_env["CARGO_TARGET_DIR"])

                    if check_call_count:
                        expected_tag = "1" if mode == "1" else "0"
                        self.assertEqual(
                            calls_log.read_text(encoding="utf-8").splitlines(),
                            [f"called:{expected_tag}", f"called:{expected_tag}"],
                        )

            # AREAL_NSH_SKIP_CI_ENV_BOOTSTRAP=1 显式跳过自动装配，且不污染调用方环境。
            calls_log.unlink(missing_ok=True)
            skipped = subprocess.run(
                ["bash", str(nsh_script), "--version"],
                cwd=nsh_script.parents[1],
                env={**base_env, "AREAL_NSH_SKIP_CI_ENV_BOOTSTRAP": "1"},
                capture_output=True,
                text=True,
            )
            self.assertEqual(skipped.returncode, 0, skipped.stdout + skipped.stderr)
            self.assertEqual(skipped.stderr, "")
            skipped_env = json.loads(skipped.stdout)
            self.assertIsNone(skipped_env["AREAL_WITH_CI_ENV_ACTIVE"])
            self.assertIsNone(skipped_env["CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER"])
            self.assertIsNone(skipped_env["CARGO_PROFILE_DEV_STRIP"])
            self.assertIsNone(skipped_env["NSH_HELPER_IDENTITY"])
            self.assertEqual(skipped_env["NSH_BIN"], str(tool_bin / "nsh"))
            if check_call_count:
                self.assertFalse(calls_log.exists())

            # verify-graph 在默认、显式 rustup 开关与 CI=true 下 stdout/stderr 保持干净。
            if sys.platform == "darwin":
                for extra in (
                    {},
                    {"AREAL_USE_RUSTUP_CARGO": "0"},
                    {"AREAL_USE_RUSTUP_CARGO": "1"},
                    {"CI": "true"},
                ):
                    vg = subprocess.run(
                        ["bash", str(nsh_script), "verify-graph", "Cargo.toml"],
                        cwd=nsh_script.parents[1],
                        env={**base_env, **extra},
                        capture_output=True,
                        text=True,
                    )
                    self.assertEqual(vg.returncode, 0, vg.stdout + vg.stderr)
                    self.assertEqual(vg.stderr, "")
                    lines = vg.stdout.splitlines()
                    self.assertEqual(len(lines), 1, vg.stdout)
                    self.assertIn("nsh-platform-macos-0.11.1", lines[0])

        assert_converged(repo, synthetic_wrapper, nsh_dir / "scripts/nsh.sh", check_call_count=True)

        # 链接 worktree 自身缺少 .agents/scripts/with-ci-env.sh 时回退到主检出 $primary。
        linked_wt = Path(self.temp.name) / "nsh-ci-env-wt"
        subprocess.run(
            ["git", "-C", str(repo), "worktree", "add", "-q", "-b", "wt-bootstrap", str(linked_wt)],
            check=True,
        )
        wt_nsh_dir = linked_wt / "clients/nsh"
        shutil.copytree(nsh_dir, wt_nsh_dir)
        self.assertFalse((linked_wt / ".agents/scripts/with-ci-env.sh").exists())
        assert_converged(
            linked_wt, synthetic_wrapper, wt_nsh_dir / "scripts/nsh.sh", check_call_count=True
        )

        # 本机存在真实 .agents/scripts/with-ci-env.sh 时，用真实脚本做一次端到端收敛验证。
        real_wrapper = ROOT / ".agents/scripts/with-ci-env.sh"
        if real_wrapper.is_file():
            shutil.copy2(real_wrapper, synthetic_wrapper)
            synthetic_wrapper.chmod(0o755)
            assert_converged(
                repo, synthetic_wrapper, nsh_dir / "scripts/nsh.sh", check_call_count=False
            )

    def test_record_rejects_nonexecutable_artifact_and_preserves_previous_receipt(self):
        previous = (self.source / verification.RECEIPT).read_bytes()
        binary = self.source / "areal"
        binary.write_bytes(b"partial linker output")
        binary.chmod(0o644)
        failure = self.cli("record-core", "--profile", "debug", passed=False)
        self.assertIn("missing real artifact", failure["error"])
        self.assertEqual((self.source / verification.RECEIPT).read_bytes(), previous)

    def cli(self, *arguments, passed=True):
        result = subprocess.run(
            [
                sys.executable,
                str(ROOT / "scripts/verification.py"),
                "--root",
                str(self.root),
                *map(str, arguments),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0 if passed else 1, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def doctor(self, filename="doctor.json", passed=True, *observations):
        report = self.root / filename
        result = self.cli(
            "doctor",
            "--core",
            self.source / "areal",
            "--report",
            report,
            *observations,
            passed=passed,
        )
        self.assertEqual(result["report"], str(report))
        return json.loads(report.read_text())

    def test_matching_artifacts_and_unknown_authorization(self):
        report = self.doctor()
        self.assertTrue(report["passed"])
        self.assertEqual(len(report["components"]), 3)
        self.assertTrue(
            all(item["authorization"] == "unknown" for item in report["components"].values())
        )
        original = (self.root / "doctor.json").read_bytes()
        self.cli(
            "doctor",
            "--core",
            self.source / "areal",
            "--report",
            self.root / "doctor.json",
            passed=False,
        )
        self.assertEqual((self.root / "doctor.json").read_bytes(), original)

    @unittest.skipUnless(verification.platform.system() == "Darwin", "macOS private shell")
    def test_fixed_slot_includes_private_shell_executables_and_corresponding_source(self):
        destination = self.root / "fixed slot"
        self.cli(
            "deploy",
            "--source-dir",
            self.source,
            "--bin-dir",
            destination,
            "--evidence",
            self.root / "deployment.json",
        )
        receipt = json.loads((destination / verification.RECEIPT).read_text())
        for name in verification.artifact_files():
            self.assertEqual(verification.digest(destination / name), receipt["files"][name])
        for name in ["bash", "sh"]:
            self.assertTrue((destination / "shells" / name).stat().st_mode & 0o111)
        (destination / "shells/bash").write_text("tampered")
        diagnostic = self.cli(
            "doctor",
            "--core",
            destination / "areal",
            "--report",
            self.root / "shell-doctor.json",
            passed=False,
        )
        self.assertIn("artifact changed", " ".join(diagnostic["errors"]))
        with self.assertRaisesRegex(ValueError, "artifact changed"):
            verification.check_files(destination, receipt)
        (destination / "shells/bash").unlink()
        with self.assertRaisesRegex(ValueError, "missing real artifact"):
            verification.check_files(destination, receipt)

    @unittest.skipUnless(verification.platform.system() == "Darwin", "macOS private shell")
    def test_shell_tampering_and_missing_source_reject_deploy_before_slot_write(self):
        destination = self.root / "fixed slot"
        arguments = (
            "deploy",
            "--source-dir",
            self.source,
            "--bin-dir",
            destination,
            "--evidence",
            self.root / "deployment.json",
        )
        source = self.source / "shells/corresponding-source.tar.gz"
        source.write_bytes(b"tampered")
        self.assertIn("artifact changed", self.cli(*arguments, passed=False)["error"])
        source.unlink()
        self.assertIn("missing real artifact", self.cli(*arguments, passed=False)["error"])
        self.assertFalse(destination.exists())

    def installed_bundle(self):
        bundle = self.root / "prefix/lib/areal/0.1.8-fixture"
        (bundle / "bin").mkdir(parents=True)
        (bundle / "libexec/areal").mkdir(parents=True)
        for name in verification.components():
            destination = bundle / ("bin" if name == "areal" else "libexec/areal") / name
            shutil.copy2(self.source / name, destination)
        core = bundle / "bin/areal"
        identity = {
            "inputHash": self.expected,
            "sourceRevision": "fixture",
            "apiVersion": "areal.core.v1",
            "stateVersion": 1,
            "workingTree": "true",
        }
        core.write_text(
            f"#!{sys.executable}\nimport sys\nprint('areal 0.1.8' if '--version' in sys.argv else {json.dumps(identity)!r})\n"
        )
        (bundle / "LICENSE").write_text("fixture license")
        verification.write_json(
            bundle / "manifest.json",
            {
                "manifestVersion": 2,
                "productVersion": "areal 0.1.8",
                "platform": verification.TARGETS[
                    (verification.platform.system(), verification.platform.machine())
                ][0],
                "coreBuild": identity,
                "sourceRevision": "fixture",
                "apiVersion": "areal.core.v1",
                "stateVersion": 1,
                "workingTree": True,
                "files": {
                    str(path.relative_to(bundle)): verification.digest(path)
                    for path in bundle.rglob("*")
                    if path.is_file()
                },
            },
        )
        return bundle

    def bundle_doctor(self, bundle, passed=True):
        report = self.root / "bundle-doctor.json"
        self.cli("doctor", "--core", bundle / "bin/areal", "--report", report, passed=passed)
        return json.loads(report.read_text())

    def test_installed_bundle_uses_verified_inventory_and_libexec_probes(self):
        bundle = self.installed_bundle()
        report = self.bundle_doctor(bundle)
        self.assertTrue(report["passed"])
        self.assertEqual(report["build"]["core"]["layout"], "installedBundle")
        self.assertEqual(
            report["components"]["areal-runtime"]["path"],
            str((bundle / "libexec/areal/areal-runtime").resolve()),
        )
        self.assertFalse((bundle / "bin/verification-build.json").exists())

    def test_installed_bundle_tampering_is_rejected_before_program_execution(self):
        bundle = self.installed_bundle()
        marker = self.root / "tampered-program-ran"
        (bundle / "libexec/areal/areal-runtime").write_text(
            f"#!{sys.executable}\nfrom pathlib import Path\nPath({str(marker)!r}).touch()\n"
        )
        report = self.bundle_doctor(bundle, passed=False)
        self.assertIn("bundle file checksum mismatch", " ".join(report["errors"]))
        self.assertFalse(marker.exists())
        self.assertTrue(all(not row["passed"] for row in report["components"].values()))

    def test_installed_bundle_source_mismatch_is_rejected(self):
        bundle = self.installed_bundle()
        (self.root / "Cargo.toml").write_text("changed")
        report = self.bundle_doctor(bundle, passed=False)
        self.assertIn("Core/Runtime build inputs differ", " ".join(report["errors"]))

    def test_stale_sources_and_tampered_renderer_are_rejected(self):
        (self.root / "Cargo.toml").write_text("changed")
        self.assertIn(
            "Core/Runtime build inputs differ", " ".join(self.doctor(passed=False)["errors"])
        )
        (self.root / "Cargo.toml").write_text("[workspace]\n")
        (self.renderer / "index.html").write_text("tampered")
        self.assertIn(
            "Renderer artifact changed", " ".join(self.doctor("renderer.json", False)["errors"])
        )
        (self.renderer / "index.html").write_text("original")
        (self.root / "clients/gui/renderer/input.ts").write_text("changed")
        self.assertIn(
            "Renderer build inputs differ", " ".join(self.doctor("source.json", False)["errors"])
        )
        (self.root / "clients/gui/renderer/input.ts").write_text("source")

    def test_relay_source_does_not_invalidate_renderer_build(self):
        service = self.root / "services/remote-relay/src/server.ts"
        service.parent.mkdir(parents=True)
        service.write_text("export const revision = 1;\n")
        self.doctor("relay-only.json")

    def test_shared_tokens_invalidate_renderer_inputs(self):
        tokens = self.root / "packages/ui-tokens/tokens.json"
        tokens.parent.mkdir(parents=True)
        tokens.write_text("{}")
        before = verification.gui_inputs(self.root)
        tokens.write_text('{"contrast": 1}')
        self.assertNotEqual(before, verification.gui_inputs(self.root))

    def test_browser_automation_invalidates_gui_inputs(self):
        worker = self.root / "packages/browser-automation/src/modeBWorker.ts"
        worker.parent.mkdir(parents=True)
        worker.write_text("export const revision = 1;")
        before = verification.gui_inputs(self.root)
        worker.write_text("export const revision = 2;")
        self.assertNotEqual(before, verification.gui_inputs(self.root))

    def test_shared_provider_metadata_invalidates_both_build_inputs(self):
        core_before = verification.source_input_hash(self.root)
        gui_before = verification.gui_inputs(self.root)
        definitions = self.root / "schemas/provider-config/definitions.json"
        definitions.parent.mkdir(parents=True)
        definitions.write_text("[]\n")
        self.assertNotEqual(core_before, verification.source_input_hash(self.root))
        self.assertNotEqual(gui_before, verification.gui_inputs(self.root))
        core_before = verification.source_input_hash(self.root)
        gui_before = verification.gui_inputs(self.root)
        definitions.write_text('[{"id":"custom-compatible"}]\n')
        self.assertNotEqual(core_before, verification.source_input_hash(self.root))
        self.assertNotEqual(gui_before, verification.gui_inputs(self.root))

    def test_renderer_snapshot_survives_rebuild_and_refuses_overwrite(self):
        destination = self.root / "private renderer"
        args = ("snapshot-renderer", "--source-dir", self.renderer, "--output-dir", destination)
        receipt = self.cli(*args)
        self.assertEqual(receipt["inputHash"], verification.gui_inputs(self.root))
        self.assertEqual(receipt["snapshotDirectory"], str(destination.resolve()))
        self.assertEqual(
            receipt["sourceRevision"],
            verification.build_receipt(self.root, self.source)["sourceRevision"],
        )
        self.assertIn("File exists", self.cli(*args, passed=False)["error"])
        (self.renderer / "index.html").write_text("another build")
        (self.root / "clients/gui/renderer/input.ts").write_text("another source")
        self.assertEqual((destination / "index.html").read_text(), "original")
        self.cli(*args, passed=False)
        self.assertEqual(json.loads((destination / verification.RECEIPT).read_text()), receipt)

    def test_renderer_snapshot_rejects_stale_and_changed_builds(self):
        destination = self.root / "snapshot"
        args = ("snapshot-renderer", "--source-dir", self.renderer, "--output-dir", destination)
        (self.renderer / "index.html").write_text("tampered")
        self.assertIn("Renderer artifact changed", self.cli(*args, passed=False)["error"])
        self.assertFalse(destination.exists())
        (self.renderer / "index.html").write_text("original")
        (self.root / "clients/gui/renderer/input.ts").write_text("changed")
        self.assertIn("Renderer build inputs differ", self.cli(*args, passed=False)["error"])
        self.assertFalse(destination.exists())

    def test_renderer_copy_interrupted_by_rebuild_has_no_success_receipt(self):
        from argparse import Namespace

        destination = self.root / "snapshot"
        copy = verification.shutil.copyfile

        def concurrent_build(source, target):
            result = copy(source, target)
            (self.renderer / "index.html").write_text("concurrent build")
            return result

        with patch.object(verification.shutil, "copyfile", side_effect=concurrent_build):
            with self.assertRaisesRegex(ValueError, "Renderer artifact changed"):
                verification.snapshot_renderer(
                    Namespace(
                        root=self.root,
                        source_dir=self.renderer,
                        output_dir=destination,
                    )
                )
        self.assertFalse((destination / verification.RECEIPT).exists())

    def test_killed_and_missing_components_keep_full_diagnostics(self):
        runtime = self.source / "areal-runtime"
        runtime.write_text(
            f"#!{sys.executable}\nimport os,signal\nos.kill(os.getpid(),signal.SIGKILL)\n"
        )
        (self.source / "areal-runtime-fs").unlink()
        report = self.doctor(passed=False)
        self.assertEqual(report["components"]["areal-runtime"]["signal"], 9)
        self.assertIsNone(report["components"]["areal-runtime"]["exitCode"])
        self.assertIn("error", report["components"]["areal-runtime-fs"])
        self.assertTrue(report["components"]["areal"]["passed"])
        self.assertEqual(report["components"]["areal-runtime"]["authorization"], "unknown")

    def test_core_embedded_identity_must_match_even_with_a_matching_receipt(self):
        core = self.source / "areal"
        core.write_text(f'#!{sys.executable}\nprint(\'{{"inputHash":"stale"}}\')\n')
        verification.write_json(
            self.source / verification.RECEIPT, verification.build_receipt(self.root, self.source)
        )
        report = self.doctor(passed=False)
        self.assertIn("Core build-info differs", " ".join(report["errors"]))

    def test_deploy_preserves_identity_and_refuses_busy_or_changed_slots(self):
        destination = self.root / "fixed slot"
        arguments = (
            "deploy",
            "--source-dir",
            self.source,
            "--bin-dir",
            destination,
            "--evidence",
            self.root / "deployment.json",
        )
        self.cli(*arguments)
        before = {
            str(p.relative_to(destination)): p.read_bytes()
            for p in destination.rglob("*")
            if p.is_file()
        }
        with verification.slot_lock(destination):
            self.cli(*arguments, passed=False)
        self.assertEqual(
            before,
            {
                str(p.relative_to(destination)): p.read_bytes()
                for p in destination.rglob("*")
                if p.is_file()
            },
        )
        opened = (destination / "areal-runtime").open("rb")
        child = subprocess.Popen(["/bin/sleep", "30"], stdin=opened)
        try:
            result = self.cli(*arguments, passed=False)
            self.assertIn("in use", result["error"])
            self.assertEqual((destination / "areal-runtime").read_bytes(), before["areal-runtime"])
        finally:
            child.terminate()
            child.wait(timeout=5)
            opened.close()
        (self.source / "areal-runtime-fs").write_text("changed")
        self.cli(*arguments, passed=False)
        self.assertEqual((destination / "areal").read_bytes(), before["areal"])

    def test_node_verification_lease_blocks_python_deployment(self):
        destination = self.root / "node slot"
        destination.mkdir()
        verification.write_json(
            destination / verification.RECEIPT, {"deploymentDirectory": str(destination.resolve())}
        )
        module = (ROOT / "clients/gui/scripts/verification-build.mjs").as_uri()
        program = (
            f"import {{lockVerificationSlot}} from {json.dumps(module)};"
            "const release=await lockVerificationSlot(process.argv[1]);"
            "console.log('locked');await new Promise(resolve=>process.stdin.once('data',resolve));"
            "await release();"
        )
        child = subprocess.Popen(
            ["node", "--input-type=module", "-e", program, str(destination / "areal")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            self.assertEqual(child.stdout.readline().strip(), "locked")
            result = self.cli(
                "deploy",
                "--source-dir",
                self.source,
                "--bin-dir",
                destination,
                "--evidence",
                self.root / "blocked.json",
                passed=False,
            )
            self.assertIn("in use", result["error"])
        finally:
            child.communicate("release\n", timeout=5)
        self.assertEqual(child.returncode, 0)
        self.assertFalse((destination / verification.LOCK).exists())


class VerificationEvidenceTieringTests(unittest.TestCase):
    def _load_evidence(self):
        ev_spec = importlib.util.spec_from_file_location(
            "verification_evidence_test", ROOT / "scripts/verification-evidence.py"
        )
        ev = importlib.util.module_from_spec(ev_spec)
        ev_spec.loader.exec_module(ev)
        return ev

    def _plan(self, *, macos_tier="merge-queue"):
        return {
            "schemaVersion": 1,
            "planHash": "plan-hash",
            "source": {
                "baseRevision": "base",
                "sourceRevision": "head",
                "headRevision": "head",
                "inputHash": "inputs",
            },
            "affectedJourneys": ["unknown-receipt-recovery"],
            "journeyAuthorities": {"unknown-receipt-recovery": ["host", "core", "runtime"]},
            "journeyChecks": {
                "unknown-receipt-recovery": [
                    "smoke:test:conversation-reading:cold",
                    "smoke:test:history-compat",
                    "smoke:test:service-reopen",
                ]
            },
            "journeyEvidence": {
                "unknown-receipt-recovery": {
                    "journeyId": "unknown-receipt-recovery",
                    "check": "smoke:test:service-reopen",
                    "terminalFacts": [
                        "originalRequestRetained",
                        "receiptReconciled",
                        "noReplay",
                        "cleanupSettled",
                    ],
                }
            },
            "items": [
                {
                    "id": "smoke:test:conversation-reading:cold",
                    "group": "gui-browser",
                    "platforms": ["linux", "darwin"],
                    "executionTier": "pr-push",
                },
                {
                    "id": "smoke:test:history-compat",
                    "group": "smoke",
                    "platforms": ["darwin"],
                    "executionTier": macos_tier,
                },
                {
                    "id": "smoke:test:service-reopen",
                    "group": "smoke",
                    "platforms": ["darwin"],
                    "executionTier": macos_tier,
                },
            ],
        }

    def test_evidence_lists_every_deferred_id_and_rejects_false_execution_claims(self):
        ev = self._load_evidence()
        plan = self._plan()
        plan["items"].append(
            {
                "id": "native-core-build",
                "group": "native",
                "platforms": ["darwin"],
                "executionTier": "merge-queue",
            }
        )
        report = {
            "identity": {"planHash": plan["planHash"], **plan["source"]},
            "platform": "linux",
            "status": "passed",
            "results": [
                {"id": "smoke:test:conversation-reading:cold", "status": "passed", "exitCode": 0}
            ],
        }
        report["evidence"] = ev.build(plan, report)
        ev.validate(report, plan)
        deferred = report["evidence"]["deferredToMergeQueue"]
        self.assertCountEqual(
            [r["id"] for r in deferred],
            ["native-core-build", "smoke:test:history-compat", "smoke:test:service-reopen"],
        )
        self.assertTrue(all(r["status"] == "deferred-to-merge-queue" for r in deferred))
        self.assertFalse(
            set(row["id"] for row in report["evidence"]["checks"]) & {row["id"] for row in deferred}
        )
        deferred.pop()
        with self.assertRaisesRegex(ValueError, "differs"):
            ev.validate(report, plan)
        for status, code in (("passed", 0), ("deferred-to-merge-queue", 0)):
            with self.assertRaisesRegex(ValueError, "execution tier"):
                ev.build(
                    plan,
                    {
                        **report,
                        "platform": "darwin",
                        "results": [
                            {"id": "native-core-build", "status": status, "exitCode": code}
                        ],
                    },
                )
        with self.assertRaisesRegex(ValueError, "execution tier"):
            ev.summarize(
                self._plan(macos_tier="pr-push"),
                [{"id": "smoke:test:history-compat", "status": "deferred-to-merge-queue"}],
                None,
                report["identity"],
            )
        full = ev.build(self._plan(macos_tier="pr-push"), report)
        self.assertNotIn("deferredToMergeQueue", full)
        self.assertEqual(full["journeys"][0]["status"], "pending")

    def test_deferred_to_merge_queue_is_never_passed_and_respects_error_precedence(self):
        ev = self._load_evidence()
        self.assertIn("deferred-to-merge-queue", ev.STATUSES)
        plan = self._plan(macos_tier="merge-queue")
        identity = {"planHash": "plan-hash", **plan["source"], "ciRunId": "r1", "ciAttempt": "1"}

        # 1. PR 侧 Linux 检查通过、macOS 检查推迟 -> 旅程与未完成事实均显式为 deferred-to-merge-queue，绝不报 passed。
        linux_pass = [
            {"id": "smoke:test:conversation-reading:cold", "status": "passed", "exitCode": 0}
        ]
        deferred_summary = ev.summarize(plan, linux_pass, "passed", identity)[0]
        self.assertEqual(deferred_summary["status"], "deferred-to-merge-queue")
        self.assertEqual(deferred_summary["missingChecks"], [])
        self.assertEqual(
            deferred_summary["deferredChecks"],
            ["smoke:test:history-compat", "smoke:test:service-reopen"],
        )
        self.assertTrue(
            all(fact["status"] == "deferred-to-merge-queue" for fact in deferred_summary["facts"])
        )

        # 2. 失败/阻断/取消/失效/运行中/缺失非推迟检查均严格优先于 deferred-to-merge-queue。
        for higher_status in ("invalidated", "failed", "blocked", "cancelled", "running"):
            with self.subTest(higher_status=higher_status):
                row = {
                    "id": "smoke:test:conversation-reading:cold",
                    "status": higher_status,
                    "exitCode": 1 if higher_status == "failed" else None,
                }
                summary = ev.summarize(plan, [row], None, identity)[0]
                self.assertEqual(summary["status"], higher_status)

        # 缺失 pr-push 必选检查 -> pending 严格优先于 deferred-to-merge-queue。
        missing_pr_push = ev.summarize(plan, [], None, identity)[0]
        self.assertEqual(missing_pr_push["status"], "pending")
        self.assertEqual(missing_pr_push["missingChecks"], ["smoke:test:conversation-reading:cold"])

        # report_status 为 cancelled / invalidated 同样严格优先于 deferred-to-merge-queue。
        for report_status in ("cancelled", "invalidated"):
            with self.subTest(report_status=report_status):
                summary = ev.summarize(plan, linux_pass, report_status, identity)[0]
                self.assertEqual(summary["status"], report_status)

        # 3. merge_group 全量计划（无 merge-queue 推迟项）：缺 macOS 检查报 pending，绝不报 deferred-to-merge-queue。
        full_plan = self._plan(macos_tier="pr-push")
        full_missing = ev.summarize(full_plan, linux_pass, "passed", identity)[0]
        self.assertEqual(full_missing["status"], "pending")
        self.assertNotIn("deferredChecks", full_missing)
        self.assertEqual(
            full_missing["missingChecks"],
            ["smoke:test:history-compat", "smoke:test:service-reopen"],
        )
        self.assertTrue(all(fact["status"] == "pending" for fact in full_missing["facts"]))


if __name__ == "__main__":
    unittest.main()
