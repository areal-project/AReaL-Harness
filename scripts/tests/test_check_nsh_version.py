import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/check-nsh-version.py"
SPEC = importlib.util.spec_from_file_location("check_nsh_version", SCRIPT)
checker = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = checker
SPEC.loader.exec_module(checker)

TRACKED_FILES = (
    ".github/workflows/nsh.yml",
    "scripts/check-nsh-macos.sh",
    "clients/nsh/nsh.json",
    "clients/nsh/nsh.lock",
    "clients/nsh/scripts/smoke.sh",
    "clients/nsh/scripts/nsh.sh",
    "clients/nsh/scripts/nsh-cargo",
    "clients/nsh/tests/Stage4RepairModeProbe.tsx",
    "clients/nsh/tests/Stage4Standalone.test.tsx",
    "clients/nsh/ext/areal-nsh-native/Cargo.toml",
    "clients/nsh/ext/areal-nsh-native/Cargo.lock",
    "clients/nsh/verification/Cargo.toml",
    "clients/nsh/verification/Cargo.lock",
    "clients/nsh/verification/verify.sh",
    "clients/nsh/verification/cold-start.py",
)


class CheckNshVersionTests(unittest.TestCase):
    def _stage_fixture(self) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for rel in TRACKED_FILES:
            dst = root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / rel, dst)
        patches_src = ROOT / "clients/nsh/patches"
        patches_dst = root / "clients/nsh/patches"
        patches_dst.mkdir(parents=True, exist_ok=True)
        for patch in patches_src.glob("nsh-platform-macos-*.patch"):
            shutil.copy2(patch, patches_dst / patch.name)
        return root

    def _current_pin(self) -> tuple[str, str]:
        wf_text = (ROOT / ".github/workflows/nsh.yml").read_text(encoding="utf-8")
        ver, sha = checker._parse_workflow_pin(wf_text)
        self.assertIsNotNone(ver)
        self.assertIsNotNone(sha)
        assert ver is not None and sha is not None
        return ver, sha

    def test_real_repo_passes_cli_and_api(self):
        self.assertEqual(checker.check_nsh_versions(ROOT), [])
        proc = subprocess.run(
            [sys.executable, str(SCRIPT)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("NSH version consistency OK:", proc.stdout)

    def test_clean_fixture_passes(self):
        root = self._stage_fixture()
        self.assertEqual(checker.check_nsh_versions(root), [])

    def test_single_file_mutations_all_fail(self):
        ver, sha = self._current_pin()
        stale_ver = "0.10.0" if ver != "0.10.0" else "0.9.0"
        stale_sha = "0" * 64

        cases = [
            (
                "clients/nsh/tests/Stage4RepairModeProbe.tsx",
                ver,
                stale_ver,
                "Stage4RepairModeProbe",
            ),
            ("clients/nsh/tests/Stage4Standalone.test.tsx", ver, stale_ver, "Stage4Standalone"),
            (".github/workflows/nsh.yml", ver, stale_ver, "scripts/check-nsh-macos.sh"),
            (".github/workflows/nsh.yml", sha, stale_sha, "scripts/check-nsh-macos.sh"),
            ("scripts/check-nsh-macos.sh", sha, stale_sha, "scripts/check-nsh-macos.sh"),
            (
                "scripts/check-nsh-macos.sh",
                f"nsh {ver} (",
                f"nsh {stale_ver} (",
                "scripts/check-nsh-macos.sh",
            ),
            (
                "clients/nsh/scripts/smoke.sh",
                f"nsh {ver}",
                f"nsh {stale_ver}",
                "clients/nsh/scripts/smoke.sh",
            ),
            (
                "clients/nsh/scripts/nsh.sh",
                f"nsh-platform-macos-{ver}",
                f"nsh-platform-macos-{stale_ver}",
                "clients/nsh/scripts/nsh.sh",
            ),
            (
                "clients/nsh/scripts/nsh.sh",
                f"unpack_crate nsh-platform-macos {ver}",
                f"unpack_crate nsh-platform-macos {stale_ver}",
                "clients/nsh/scripts/nsh.sh",
            ),
            (
                "clients/nsh/scripts/nsh.sh",
                f'cores != [("{ver}"',
                f'cores != [("{stale_ver}"',
                "clients/nsh/scripts/nsh.sh",
            ),
            (
                "clients/nsh/scripts/nsh.sh",
                f'python3 - "$PWD" "{ver}"',
                f'python3 - "$PWD" "{stale_ver}"',
                "clients/nsh/scripts/nsh.sh",
            ),
            (
                "clients/nsh/ext/areal-nsh-native/Cargo.toml",
                f'nsh-core = "={ver}"',
                f'nsh-core = "={stale_ver}"',
                "clients/nsh/ext/areal-nsh-native/Cargo.toml",
            ),
            (
                "clients/nsh/ext/areal-nsh-native/Cargo.lock",
                f'name = "nsh-core"\nversion = "{ver}"',
                f'name = "nsh-core"\nversion = "{stale_ver}"',
                "clients/nsh/ext/areal-nsh-native/Cargo.lock",
            ),
            (
                "clients/nsh/verification/Cargo.toml",
                f'nsh-testing = "={ver}"',
                f'nsh-testing = "={stale_ver}"',
                "clients/nsh/verification/Cargo.toml",
            ),
            (
                "clients/nsh/verification/Cargo.toml",
                f"nsh-longbridge-dd2ea6f53091-{ver}",
                f"nsh-longbridge-dd2ea6f53091-{stale_ver}",
                "clients/nsh/verification/Cargo.toml",
            ),
            (
                "clients/nsh/verification/Cargo.lock",
                f'name = "nsh-core"\nversion = "{ver}"',
                f'name = "nsh-core"\nversion = "{stale_ver}"',
                "clients/nsh/verification/Cargo.lock",
            ),
            (
                "clients/nsh/verification/verify.sh",
                f'cores != [("{ver}"',
                f'cores != [("{stale_ver}"',
                "clients/nsh/verification/verify.sh",
            ),
            (
                "clients/nsh/verification/verify.sh",
                f"nsh-longbridge-{{rev[:12]}}-{ver}",
                f"nsh-longbridge-{{rev[:12]}}-{stale_ver}",
                "clients/nsh/verification/verify.sh",
            ),
            (
                "clients/nsh/verification/cold-start.py",
                f'description["nsh"] != "{ver}"',
                f'description["nsh"] != "{stale_ver}"',
                "clients/nsh/verification/cold-start.py",
            ),
        ]

        for rel, old, new, expected_mention in cases:
            with self.subTest(rel=rel, old=old):
                root = self._stage_fixture()
                target = root / rel
                content = target.read_text(encoding="utf-8")
                self.assertIn(old, content, f"fixture {rel} missing {old!r}")
                target.write_text(content.replace(old, new, 1), encoding="utf-8")
                errors = checker.check_nsh_versions(root)
                self.assertTrue(errors, f"expected lint failure when mutating {rel}")
                self.assertTrue(
                    any(expected_mention in err for err in errors),
                    f"expected {expected_mention!r} in {errors}",
                )

    def test_missing_longbridge_pins_fail(self):
        ver, _ = self._current_pin()
        cases = [
            (
                "clients/nsh/scripts/nsh.sh",
                f'  python3 - "$PWD" "{ver}" <<\'PY\'',
                "  python3 - \"$PWD\" <<'PY'",
            ),
            (
                "clients/nsh/verification/Cargo.toml",
                f'nsh-longbridge = {{ path = "../.nsh/nsh-longbridge-dd2ea6f53091-{ver}" }}',
                "# removed longbridge patch",
            ),
            (
                "clients/nsh/verification/verify.sh",
                f'    retargeted=(Path(".nsh") / f"nsh-longbridge-{{rev[:12]}}-{ver}" / "Cargo.toml").resolve()',
                "    # removed retargeted path",
            ),
        ]
        for rel, old, new in cases:
            with self.subTest(rel=rel):
                root = self._stage_fixture()
                target = root / rel
                content = target.read_text(encoding="utf-8")
                self.assertIn(old, content)
                target.write_text(content.replace(old, new, 1), encoding="utf-8")
                errors = checker.check_nsh_versions(root)
                self.assertTrue(
                    any(rel in err and "missing" in err for err in errors),
                    f"expected missing-pin error for {rel}, got {errors}",
                )

    def test_single_quoted_stale_pins_fail(self):
        ver, _ = self._current_pin()
        stale_ver = "0.10.0" if ver != "0.10.0" else "0.9.0"
        cases = [
            (
                "clients/nsh/scripts/nsh.sh",
                f'python3 - "$PWD" "{ver}"',
                f"python3 - '$PWD' '{stale_ver}'",
            ),
            (
                "clients/nsh/scripts/nsh.sh",
                f'cores != [("{ver}"',
                f"cores != [('{stale_ver}'",
            ),
            (
                "clients/nsh/verification/verify.sh",
                f'f"nsh-longbridge-{{rev[:12]}}-{ver}"',
                f"f'nsh-longbridge-{{rev[:12]}}-{stale_ver}'",
            ),
            (
                "clients/nsh/verification/verify.sh",
                f'cores != [("{ver}"',
                f"cores != [('{stale_ver}'",
            ),
            (
                "scripts/check-nsh-macos.sh",
                f'"nsh {ver} ("',
                f"'nsh {stale_ver} ('",
            ),
            (
                "clients/nsh/verification/cold-start.py",
                f'description["nsh"] != "{ver}"',
                f"description['nsh'] != '{stale_ver}'",
            ),
        ]
        for rel, old, new in cases:
            with self.subTest(rel=rel, new=new):
                root = self._stage_fixture()
                target = root / rel
                content = target.read_text(encoding="utf-8")
                self.assertIn(old, content)
                target.write_text(content.replace(old, new, 1), encoding="utf-8")
                errors = checker.check_nsh_versions(root)
                self.assertTrue(
                    any(rel in err for err in errors),
                    f"expected failure for single-quoted stale pin in {rel}, got {errors}",
                )

    def test_workflow_trailing_comment_and_multi_declaration_drift_fail(self):
        ver, sha = self._current_pin()
        stale_ver = "0.10.0" if ver != "0.10.0" else "0.9.0"
        stale_sha = "1" * 64

        # 合法尾随注释在主 workflow 中应正常解析
        root_ok = self._stage_fixture()
        main_wf = root_ok / ".github/workflows/nsh.yml"
        main_wf.write_text(
            main_wf.read_text(encoding="utf-8").replace(
                f"NSH_VERSION: '{ver}'", f"NSH_VERSION: '{ver}' # pinned"
            ),
            encoding="utf-8",
        )
        self.assertEqual(checker.check_nsh_versions(root_ok), [])

        # 其他 workflow 首条匹配但第二条带尾随注释发生漂移，必须失败
        root_drift = self._stage_fixture()
        other = root_drift / ".github/workflows/other.yml"
        other.write_text(
            f"jobs:\n  first:\n    env:\n      NSH_VERSION: '{ver}'\n      NSH_SHA256: {sha}\n"
            f"  second:\n    env:\n      NSH_VERSION: '{stale_ver}' # pinned\n      NSH_SHA256: {stale_sha} # stale\n",
            encoding="utf-8",
        )
        errors = checker.check_nsh_versions(root_drift)
        self.assertTrue(
            any(".github/workflows/other.yml" in err and stale_ver in err for err in errors),
            errors,
        )
        self.assertTrue(
            any(".github/workflows/other.yml" in err and stale_sha in err for err in errors),
            errors,
        )

    def test_workflow_flow_mapping_and_quoted_key_drift_fail(self):
        ver, _ = self._current_pin()
        stale_ver = "0.10.0" if ver != "0.10.0" else "0.9.0"

        # step 级 flow 映射 + 尾随注释必须被检出
        root_flow = self._stage_fixture()
        flow_wf = root_flow / ".github/workflows/flow.yml"
        flow_wf.write_text(
            "jobs:\n"
            "  diag:\n"
            "    steps:\n"
            f"      - run: echo ok\n"
            f"        env: {{ NSH_VERSION: '{stale_ver}' }} # pinned\n",
            encoding="utf-8",
        )
        errors_flow = checker.check_nsh_versions(root_flow)
        self.assertTrue(
            any(".github/workflows/flow.yml" in err and stale_ver in err for err in errors_flow),
            errors_flow,
        )

        # 单/双引号映射键必须被检出
        for key_expr in ("'NSH_VERSION'", '"NSH_VERSION"'):
            with self.subTest(key_expr=key_expr):
                root_quoted = self._stage_fixture()
                quoted_wf = root_quoted / ".github/workflows/quoted.yml"
                quoted_wf.write_text(
                    f"env:\n  {key_expr}: '{stale_ver}'\n",
                    encoding="utf-8",
                )
                errors_quoted = checker.check_nsh_versions(root_quoted)
                self.assertTrue(
                    any(
                        ".github/workflows/quoted.yml" in err and stale_ver in err
                        for err in errors_quoted
                    ),
                    errors_quoted,
                )

    def test_workflow_plain_scalar_apostrophe_does_not_swallow_next_line_flow_mapping(self):
        ver, _ = self._current_pin()
        stale_ver = "0.10.0" if ver != "0.10.0" else "0.9.0"
        stale_sha = "2" * 64

        for label, flow_line, expected in (
            ("version", f"env: {{ NSH_VERSION: '{stale_ver}' }} # pinned", stale_ver),
            ("sha256", f"env: {{ NSH_SHA256: '{stale_sha}' }} # pinned", stale_sha),
        ):
            with self.subTest(label=label):
                root = self._stage_fixture()
                wf = root / ".github/workflows/apostrophe.yml"
                wf.write_text(
                    "jobs:\n"
                    "  diag:\n"
                    "    steps:\n"
                    "      - name: Verify NSH's archive\n"
                    f"        {flow_line}\n"
                    "        run: echo ok\n",
                    encoding="utf-8",
                )
                errors = checker.check_nsh_versions(root)
                self.assertTrue(
                    any(
                        ".github/workflows/apostrophe.yml" in err and expected in err
                        for err in errors
                    ),
                    errors,
                )

    def test_verify_sh_missing_f_prefix_fails(self):
        ver, _ = self._current_pin()
        root = self._stage_fixture()
        verify_path = root / "clients/nsh/verification/verify.sh"
        content = verify_path.read_text(encoding="utf-8")
        old = f'f"nsh-longbridge-{{rev[:12]}}-{ver}"'
        new = f'"nsh-longbridge-{{rev[:12]}}-{ver}"'
        self.assertIn(old, content)
        verify_path.write_text(content.replace(old, new, 1), encoding="utf-8")
        errors = checker.check_nsh_versions(root)
        self.assertTrue(
            any("clients/nsh/verification/verify.sh" in err and "missing" in err for err in errors),
            errors,
        )

    def test_comment_spoofed_sha_in_check_nsh_macos_fails(self):
        _, sha = self._current_pin()
        stale_sha = "0" * 64
        root = self._stage_fixture()
        script = root / "scripts/check-nsh-macos.sh"
        content = script.read_text(encoding="utf-8")
        self.assertIn(sha, content)
        # 在注释里保留真摘要，但有效命令被改成旧摘要
        spoofed = f"# expected {sha}\n" + content.replace(sha, stale_sha, 1)
        script.write_text(spoofed, encoding="utf-8")
        errors = checker.check_nsh_versions(root)
        self.assertTrue(
            any("scripts/check-nsh-macos.sh" in err and stale_sha in err for err in errors),
            errors,
        )

        # 注释里保留真摘要、直接删掉有效 shasum 行也必须失败
        root2 = self._stage_fixture()
        script2 = root2 / "scripts/check-nsh-macos.sh"
        lines = [
            f"# {line}" if sha in line else line
            for line in script2.read_text(encoding="utf-8").splitlines()
        ]
        script2.write_text("\n".join(lines) + "\n", encoding="utf-8")
        errors2 = checker.check_nsh_versions(root2)
        self.assertTrue(
            any("scripts/check-nsh-macos.sh" in err and "missing" in err for err in errors2),
            errors2,
        )

    def test_duplicate_nsh_core_and_nsh_icon_in_cargo_lock_fail(self):
        root = self._stage_fixture()
        lock = root / "clients/nsh/verification/Cargo.lock"
        lock.write_text(
            lock.read_text(encoding="utf-8")
            + '\n[[package]]\nname = "nsh-core"\nversion = "0.10.0"\n',
            encoding="utf-8",
        )
        errors = checker.check_nsh_versions(root)
        self.assertTrue(any("duplicate" in err and "nsh-core" in err for err in errors), errors)

        root2 = self._stage_fixture()
        lock2 = root2 / "clients/nsh/verification/Cargo.lock"
        lock2.write_text(
            lock2.read_text(encoding="utf-8")
            + '\n[[package]]\nname = "nsh-icon"\nversion = "0.2.4"\n',
            encoding="utf-8",
        )
        errors2 = checker.check_nsh_versions(root2)
        self.assertTrue(any("duplicate" in err and "nsh-icon" in err for err in errors2), errors2)

    def test_missing_unparseable_or_stale_nsh_lock_fails(self):
        # 缺失 nsh.lock
        root_missing = self._stage_fixture()
        (root_missing / "clients/nsh/nsh.lock").unlink()
        errors_missing = checker.check_nsh_versions(root_missing)
        self.assertTrue(
            any("clients/nsh/nsh.lock" in err and "missing" in err for err in errors_missing),
            errors_missing,
        )

        # 非法 JSON
        root_bad = self._stage_fixture()
        (root_bad / "clients/nsh/nsh.lock").write_text("{not-json", encoding="utf-8")
        errors_bad = checker.check_nsh_versions(root_bad)
        self.assertTrue(
            any("clients/nsh/nsh.lock" in err and "invalid JSON" in err for err in errors_bad),
            errors_bad,
        )

        # nsh-icon 版本漂移
        root_icon = self._stage_fixture()
        lock_path = root_icon / "clients/nsh/nsh.lock"
        lock_data = json.loads(lock_path.read_text(encoding="utf-8"))
        for pkg in lock_data["packages"]:
            if pkg["name"] == "nsh-icon":
                pkg["version"] = "0.2.4"
                pkg["dir"] = "nsh-icon/0.2.4"
        lock_path.write_text(json.dumps(lock_data, indent=2) + "\n", encoding="utf-8")
        errors_icon = checker.check_nsh_versions(root_icon)
        self.assertTrue(
            any("clients/nsh/nsh.lock" in err and "nsh-icon" in err for err in errors_icon),
            errors_icon,
        )

        # 0.12 uses the full commit in the NSH cache even when the checkout itself is unchanged.
        root_short = self._stage_fixture()
        short_path = root_short / "clients/nsh/nsh.lock"
        short = json.loads(short_path.read_text(encoding="utf-8"))
        bridge = next(pkg for pkg in short["packages"] if pkg["name"] == "nsh-longbridge")
        bridge["dir"] = "github.com/longbridge/nsh-longbridge/" + bridge["commit"][:12]
        short_path.write_text(json.dumps(short), encoding="utf-8")
        self.assertTrue(
            any("`nsh-longbridge` dir" in err for err in checker.check_nsh_versions(root_short))
        )

        # nsh-longbridge commit/dir 漂移
        root_lb = self._stage_fixture()
        lb_lock_path = root_lb / "clients/nsh/nsh.lock"
        lb_data = json.loads(lb_lock_path.read_text(encoding="utf-8"))
        for pkg in lb_data["packages"]:
            if pkg["name"] == "nsh-longbridge":
                pkg["commit"] = "a" * 40
                pkg["dir"] = "github.com/longbridge/nsh-longbridge/aaaaaaaaaaaa"
        lb_lock_path.write_text(json.dumps(lb_data, indent=2) + "\n", encoding="utf-8")
        errors_lb = checker.check_nsh_versions(root_lb)
        self.assertTrue(
            any("clients/nsh/nsh.lock" in err and "nsh-longbridge" in err for err in errors_lb),
            errors_lb,
        )

    def test_nsh_cargo_missing_or_obsolete_override_fails(self):
        # 注释掉必需的 nsh-platform-macos patch 覆盖
        root_missing = self._stage_fixture()
        cargo_path = root_missing / "clients/nsh/scripts/nsh-cargo"
        content = cargo_path.read_text(encoding="utf-8")
        cargo_path.write_text(
            content.replace(
                'f"patch.crates-io.nsh-platform-macos.path={source}"',
                '# f"patch.crates-io.nsh-platform-macos.path={source}"',
                1,
            ),
            encoding="utf-8",
        )
        errors_missing = checker.check_nsh_versions(root_missing)
        self.assertTrue(
            any(
                "clients/nsh/scripts/nsh-cargo" in err and "missing" in err
                for err in errors_missing
            ),
            errors_missing,
        )

        # 仅删除紧邻的 `--config` 参数也必须失败
        root_no_flag = self._stage_fixture()
        cargo_path_no_flag = root_no_flag / "clients/nsh/scripts/nsh-cargo"
        no_flag_content = cargo_path_no_flag.read_text(encoding="utf-8")
        self.assertIn('    "--config",\n', no_flag_content)
        cargo_path_no_flag.write_text(
            no_flag_content.replace('    "--config",\n', "", 1),
            encoding="utf-8",
        )
        errors_no_flag = checker.check_nsh_versions(root_no_flag)
        self.assertTrue(
            any(
                "clients/nsh/scripts/nsh-cargo" in err and "--config" in err
                for err in errors_no_flag
            ),
            errors_no_flag,
        )

        # 在合法覆盖后追加冲突的字面量 patch.crates-io.nsh-platform-macos.path 必须失败
        root_conflict = self._stage_fixture()
        cargo_path_conflict = root_conflict / "clients/nsh/scripts/nsh-cargo"
        cargo_path_conflict.write_text(
            cargo_path_conflict.read_text(encoding="utf-8").replace(
                'f"patch.crates-io.nsh-platform-macos.path={source}",',
                'f"patch.crates-io.nsh-platform-macos.path={source}",\n'
                '    "--config",\n'
                "    'patch.crates-io.nsh-platform-macos.path=\"/tmp/stale\"',",
                1,
            ),
            encoding="utf-8",
        )
        errors_conflict = checker.check_nsh_versions(root_conflict)
        self.assertTrue(
            any(
                "clients/nsh/scripts/nsh-cargo" in err
                and "patch.crates-io.nsh-platform-macos.path" in err
                for err in errors_conflict
            ),
            errors_conflict,
        )

        # 重新引入过时的 nsh-dev 补丁绕过
        root_obsolete = self._stage_fixture()
        cargo_path2 = root_obsolete / "clients/nsh/scripts/nsh-cargo"
        cargo_path2.write_text(
            cargo_path2.read_text(encoding="utf-8").replace(
                'f"patch.crates-io.nsh-platform-macos.path={source}",',
                'f"patch.crates-io.nsh-platform-macos.path={source}",\n    "--config",\n    "patch.crates-io.nsh-dev.path=/tmp/dev",',
                1,
            ),
            encoding="utf-8",
        )
        errors_obsolete = checker.check_nsh_versions(root_obsolete)
        self.assertTrue(
            any(
                "clients/nsh/scripts/nsh-cargo" in err and "nsh-dev" in err
                for err in errors_obsolete
            ),
            errors_obsolete,
        )

    def test_stale_or_missing_platform_patch_fails(self):
        root = self._stage_fixture()
        patches = root / "clients/nsh/patches"
        (patches / "nsh-platform-macos-0.9.0.patch").write_text("", encoding="utf-8")
        errors = checker.check_nsh_versions(root)
        self.assertTrue(any("stale platform patch" in err for err in errors), errors)

        root2 = self._stage_fixture()
        for p in (root2 / "clients/nsh/patches").glob("nsh-platform-macos-*.patch"):
            p.unlink()
        errors2 = checker.check_nsh_versions(root2)
        self.assertTrue(any("missing matching platform patch" in err for err in errors2), errors2)

    def test_other_workflow_drift_fails(self):
        root = self._stage_fixture()
        other = root / ".github/workflows/other.yml"
        other.write_text("env:\n  NSH_VERSION: '0.9.0'\n", encoding="utf-8")
        errors = checker.check_nsh_versions(root)
        self.assertTrue(any(".github/workflows/other.yml" in err for err in errors), errors)


class PrepareLongbridgeDigestTests(unittest.TestCase):
    def _create_mock_longbridge_repo(self, base: Path) -> tuple[Path, str]:
        repo = base / "origin-longbridge"
        (repo / "src").mkdir(parents=True)
        (repo / "Cargo.toml").write_text(
            '[package]\nname = "nsh-longbridge"\nversion = "0.1.0"\nedition = "2024"\n\n'
            '[dependencies]\nnsh-core = { version = "0.10.0" }\nnsh-base = { version = "0.10.0" }\n',
            encoding="utf-8",
        )
        (repo / "src/lib.rs").write_text(
            'pub fn marker() -> &\'static str { "clean" }\n', encoding="utf-8"
        )
        git_env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        subprocess.run(["git", "init", "-q", str(repo)], check=True, env=git_env)
        subprocess.run(
            ["git", "-C", str(repo), "add", "Cargo.toml", "src/lib.rs"], check=True, env=git_env
        )
        subprocess.run(
            ["git", "-C", str(repo), "commit", "-q", "-m", "init"], check=True, env=git_env
        )
        rev = subprocess.check_output(
            ["git", "-C", str(repo), "rev-parse", "HEAD"], text=True, env=git_env
        ).strip()
        return repo, rev

    def test_tampered_prepared_source_rematerializes_and_rejects_when_offline(self):
        ver, _ = CheckNshVersionTests._current_pin(self)
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            repo, rev = self._create_mock_longbridge_repo(base)

            nsh_root = base / "repo/clients/nsh"
            (nsh_root / "scripts").mkdir(parents=True)
            shutil.copy2(ROOT / "clients/nsh/scripts/nsh.sh", nsh_root / "scripts/nsh.sh")
            (nsh_root / "nsh.lock").write_text(
                json.dumps(
                    {
                        "version": 2,
                        "packages": [
                            {
                                "name": "nsh-longbridge",
                                "version": "0.1.0",
                                "source": f"git+file://{repo}?rev={rev}",
                                "commit": rev,
                                "dir": f"local/nsh-longbridge/{rev}",
                                "module": "nsh-longbridge",
                            }
                        ],
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )

            env = {
                **os.environ,
                "NSH_HOME": str(base / "nsh-home"),
                "CARGO_HOME": str(base / "cargo-home"),
            }
            # 在可变本地 NSH 缓存放一份被篡改的 src/lib.rs，验证不会被静默复制
            tampered_cache = base / "nsh-home/nshms/local/nsh-longbridge" / rev
            (tampered_cache / "src").mkdir(parents=True)
            shutil.copy2(repo / "Cargo.toml", tampered_cache / "Cargo.toml")
            (tampered_cache / "src/lib.rs").write_text(
                'pub fn marker() -> &\'static str { "tampered-cache" }\n', encoding="utf-8"
            )

            proc = subprocess.run(
                ["bash", str(nsh_root / "scripts/nsh.sh"), "prepare-longbridge"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)

            dest = nsh_root / ".nsh" / f"nsh-longbridge-{rev[:12]}-{ver}"
            self.assertIn('"clean"', (dest / "src/lib.rs").read_text(encoding="utf-8"))
            self.assertIn(f'version = "={ver}"', (dest / "Cargo.toml").read_text(encoding="utf-8"))

            user, private = base / "user", base / "private"
            user.mkdir()

            def stage(home, flag="--stage-home"):
                isolated = dict(env, HOME=str(user))
                isolated.pop("NSH_HOME")
                if home is not None:
                    isolated["NSH_HOME"] = str(home)
                cmd = ["bash", str(nsh_root / "scripts/nsh.sh"), "prepare-longbridge", flag]
                return subprocess.run(cmd, env=isolated, capture_output=True, text=True)

            self.assertNotEqual(stage(private, "--stage-hom").returncode, 0)
            default = user / ".nsh"
            invalid = (None, "", ".", user, default, default / "sub", base / "repo", nsh_root)
            for home in invalid:
                with self.subTest(home=home):
                    result = stage(home)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("expected private absolute NSH_HOME", result.stderr)
            result = stage(private)
            self.assertEqual(result.returncode, 0, result.stderr)
            staged = private / "nshms/local/nsh-longbridge" / rev
            self.assertEqual(
                (staged / "src/lib.rs").read_bytes(), (dest / "src/lib.rs").read_bytes()
            )
            self.assertFalse(any(user.iterdir()))
            self.assertFalse(list((base / "repo").rglob("nshms")))

            # 篡改已生成目录中的 src/lib.rs（保持 Cargo.toml 不变），再次准备应自动重建干净源码
            (dest / "src/lib.rs").write_text(
                'pub fn marker() -> &\'static str { "tampered-dest" }\n', encoding="utf-8"
            )
            proc2 = subprocess.run(
                ["bash", str(nsh_root / "scripts/nsh.sh"), "prepare-longbridge"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc2.returncode, 0, proc2.stderr)
            self.assertIn('"clean"', (dest / "src/lib.rs").read_text(encoding="utf-8"))

            # 再次篡改已生成目录并断开 git 源，必须明确失败而不是静默复用
            shutil.rmtree(repo)
            (dest / "src/lib.rs").write_text(
                'pub fn marker() -> &\'static str { "tampered-offline" }\n', encoding="utf-8"
            )
            proc3 = subprocess.run(
                ["bash", str(nsh_root / "scripts/nsh.sh"), "prepare-longbridge"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc3.returncode, 0, "tampered prepared dir must not silently pass")
