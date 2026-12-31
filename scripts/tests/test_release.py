"""发行归档、formula 和版本化安装的回归。"""

import base64
import hashlib
import importlib.util
import io
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import textwrap
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


installer = load("release_installer", "install.py")
release = load("release_artifacts", "release-artifacts.py")
package = load("release_package", "package.py")
versions = load("release_versions", "set-version.py")


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_package_requires_compiled_browser_pin_for_selected_descriptor(self):
        key = bytes.fromhex("302a300506032b6570032100") + bytes(range(32))
        public = self.root / "key.pem"
        public.write_text(
            "-----BEGIN PUBLIC KEY-----\n"
            + base64.b64encode(key).decode()
            + "\n-----END PUBLIC KEY-----\n"
        )
        descriptor = self.root / "areal-browser-runtime-v1.json"
        data = {
            "schemaVersion": 1,
            "platform": "darwin",
            "arch": "arm64",
            "runtimeAbi": 1,
            "securityEpoch": 1,
            "archive": {"sha256": "a" * 64},
            "signature": {"algorithm": "ed25519", "keyId": hashlib.sha256(key).hexdigest()},
        }
        descriptor.write_text(json.dumps(data, sort_keys=True, separators=(",", ":")))
        binary = self.root / "areal"
        binary.write_bytes(b"unrelated")
        with self.assertRaisesRegex(ValueError, "Rebuild Host"):
            package.check_browser_runtime(binary, self.root, public)
        binary.write_bytes(package.browser_runtime_pin(self.root, public).encode())
        self.assertEqual(
            package.check_browser_runtime(binary, self.root, public),
            hashlib.sha256(descriptor.read_bytes()).hexdigest(),
        )
        # P1-2 & P1-5: 显式 pin 与介质冲突、配置 archiveSha256 漂移均须拦截。
        P, pk = "AREAL_BROWSER_RUNTIME_", "AREAL_BROWSER_PUBLIC_KEY_FILE"
        me, mp = (
            {P + "DIR": str(self.root), pk: str(public)},
            package.browser_runtime_pin(self.root, public),
        )
        ov = f"MCowBQYDK2VwAyEA{'A' * 43}=:{'f' * 64}"
        with self.assertRaises(ValueError):
            package.resolve_browser_runtime_env(
                root=ROOT, env={**me, P + "PIN": ov, P + "MIRROR": "https://m.example/r"}
            )
        c = package.load_browser_runtime_config(ROOT)
        bf = self.root / "drift.json"
        bf.write_text(
            json.dumps(
                {**c, "pin": mp, "descriptorSha256": mp.split(":")[1], "archiveSha256": "b" * 64}
            )
        )
        with self.assertRaises(ValueError):
            package.resolve_browser_runtime_env(root=ROOT, env=me, config_path=bf)
        data["archive"]["sha256"] = "0" * 64
        descriptor.write_text(json.dumps(data, sort_keys=True, separators=(",", ":")))
        with self.assertRaisesRegex(ValueError, "Incompatible"):
            package.check_browser_runtime(binary, self.root, public)

    def test_browser_runtime_pin_config_fallback_and_env_override(self):
        c, P, R = (
            package.load_browser_runtime_config(ROOT),
            "AREAL_BROWSER_RUNTIME_",
            package.resolve_browser_runtime_env,
        )
        self.assertEqual(c["pin"].split(":")[1], c["descriptorSha256"])
        self.assertEqual(R(root=ROOT, env={})[P + "DESCRIPTOR_URL"], c["descriptorUrl"])
        ov = f"MCowBQYDK2VwAyEA{'A' * 43}=:{'f' * 64}"
        full = {
            P + "PIN": ov,
            P + "DESCRIPTOR_URL": "https://a.example/d",
            P + "ARCHIVE_URL": "https://a.example/a",
        }
        self.assertEqual(R(root=ROOT, env=full), full)
        m_env = {P + "MIRROR": "https://m.example/r"}
        self.assertEqual(R(root=ROOT, env=m_env), {P + "PIN": c["pin"], **m_env})
        pk = "AREAL_BROWSER_PUBLIC_KEY_FILE"
        for bad in (
            {P + "PIN": ov},
            {P + "DIR": "/no"},
            {pk: "/no/k"},
            {P + "DIR": "/no", pk: "/no/k"},
        ):
            with self.assertRaises(ValueError):
                R(root=ROOT, env=bad)
        cmd = [sys.executable, str(ROOT / "scripts/package.py")]

        def cli(fl, **e):
            env = {"PATH": os.environ["PATH"], **e}
            return subprocess.run([*cmd, fl], env=env, capture_output=True, text=True)

        for fl in ("--browser-runtime-pin", "--browser-runtime-env"):
            self.assertNotEqual(cli(fl, **{P + "DIR": "/no"}).returncode, 0)
            self.assertIn(c["pin"], cli(fl).stdout)
            for key, bad_url in (
                (P + "MIRROR", "https://bad.example/m?ticket=FAKE_SECRET"),
                (P + "MIRROR", "https://user:FAKE_SECRET@exa\uff0fmple.org/d"),
                (P + "MIRROR", "https://[bad/d"),
                (P + "MIRROR", "https://user:FAKE_SECRET@[bad/d"),
                (P + "DESCRIPTOR_URL", "https://user:FAKE_SECRET@exa\uff0fmple.org/d"),
                (P + "DESCRIPTOR_URL", "https://[bad/d"),
            ):
                extra = {P + "ARCHIVE_URL": "https://example.org/a"} if key.endswith("URL") else {}
                leak = cli(fl, **{key: bad_url, **extra})
                self.assertNotEqual(leak.returncode, 0, (fl, key, bad_url))
                self.assertNotIn("FAKE_SECRET", leak.stdout)
                self.assertNotIn("FAKE_SECRET", leak.stderr)
                self.assertNotIn("[bad", leak.stdout)
                self.assertNotIn("[bad", leak.stderr)
                self.assertIn(key, leak.stderr)
        for bad_host_url in (
            "https://999.999.999.999/d",
            "https://1.2.3.999/d",
            "https://12345/d",
            "https://127.1/d",
            "https://foo.123/d",
            "https://[127.0.0.1]/d",
            "https://[not-ipv6]/d",
            "https://[::1%25eth0]/d",
            "https://.example.org/d",
            "https://example..org/d",
            "https://example-.org/d",
            "https://-example.org/d",
            "https://ex_ample.org/d",
            "https://ex\u00e4mple.org/d",
            "https://example.org\x07/d",
        ):
            with self.assertRaises(ValueError, msg=bad_host_url):
                R(
                    root=ROOT,
                    env={
                        P + "DESCRIPTOR_URL": bad_host_url,
                        P + "ARCHIVE_URL": "https://example.org/a",
                    },
                )
        bad_cli = cli(
            "--browser-runtime-env",
            **{
                P + "DESCRIPTOR_URL": "https://999.999.999.999/d",
                P + "ARCHIVE_URL": "https://example.org/a",
            },
        )
        self.assertNotEqual(bad_cli.returncode, 0)
        for ok_url in (
            "https://127.0.0.1/d",
            "https://[2001:db8::1]:443/d",
            "https://a-1.example.org/d",
        ):
            self.assertEqual(R(root=ROOT, env={P + "MIRROR": ok_url})[P + "MIRROR"], ok_url)
        bf, z = self.root / "bad.json", "0" * 64
        zp = f"MCowBQYDK2VwAyEA{'A' * 43}=:{z}"
        for p in (
            {"schemaVersion": True},
            {"descriptorUrl": "https://example.org:invalid/desc"},
            {"descriptorUrl": "https://999.999.999.999/d"},
            {"archiveUrl": "https://example.org:99999/arch"},
            {"archiveSha256": z},
            {"pin": c["pin"].replace("AlE=:", "AlF=:")},
            {"pin": zp, "descriptorSha256": z},
        ):
            bf.write_text(json.dumps({**c, **p}))
            with self.assertRaises(ValueError):
                package.load_browser_runtime_config(config_path=bf)
        wf = (ROOT / ".github/workflows/release.yml").read_text()
        self.assertLess(
            wf.index("scripts/package.py --browser-runtime-env"), wf.index("make release\n")
        )

    def private_shell(self, repository):
        directory = repository / "target/debug/shells"
        directory.mkdir(parents=True)
        lock = repository / "runtime/host-tools/bash.lock.json"
        lock.parent.mkdir(parents=True)
        lock.write_text(json.dumps({"version": "5.3.20", "minimumMacOSVersion": "15.0"}))
        builder = repository / "scripts/prepare-runtime-shell.py"
        builder.parent.mkdir(parents=True)
        builder.write_text("fixture build instructions")
        for name in ["bash", "sh"]:
            (directory / name).write_bytes(b"signed private shell")
        (directory / "COPYING").write_text("fixture GPL license")
        (directory / "corresponding-source.tar.gz").write_bytes(b"fixture complete source")
        (directory / "build.json").write_text(
            json.dumps(
                {
                    "lockSha256": hashlib.sha256(lock.read_bytes()).hexdigest(),
                    "builderSha256": hashlib.sha256(builder.read_bytes()).hexdigest(),
                    "binarySha256": hashlib.sha256((directory / "bash").read_bytes()).hexdigest(),
                    "sourceSha256": hashlib.sha256(
                        (directory / "corresponding-source.tar.gz").read_bytes()
                    ).hexdigest(),
                    "version": "5.3.20",
                    "minimumMacOSVersion": "15.0",
                    "license": "GPL-3.0-or-later",
                }
            )
        )
        return directory

    def test_private_shell_package_rejects_missing_sources_and_changed_build_inputs(self):
        repository = self.root / "shell-repository"
        directory = self.private_shell(repository)
        package.private_shell_info(repository, repository / "target/debug")
        (directory / "corresponding-source.tar.gz").write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            package.private_shell_info(repository, repository / "target/debug")
        (directory / "corresponding-source.tar.gz").write_bytes(b"fixture complete source")
        (repository / "scripts/prepare-runtime-shell.py").write_text("changed compiler inputs")
        with self.assertRaisesRegex(ValueError, "build inputs changed"):
            package.private_shell_info(repository, repository / "target/debug")

    def bundle(self, version="0.1.0", target="linux/x86_64", manifest_version=1):
        bundle = self.root / (version + target.replace("/", "-"))
        bundle.mkdir()
        files = {}
        for name in [
            "bin/areal",
            "libexec/areal/areal-runtime",
            "libexec/areal/areal-runtime-fs",
            *(["libexec/areal/areal-runtime-reaper"] if target.startswith("linux/") else []),
            "LICENSE",
        ]:
            p = bundle / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("fixture " + name)
            p.chmod(0o755)
            files[name] = installer.checksum(p)
        (bundle / "manifest.json").write_text(
            json.dumps(
                {
                    "manifestVersion": manifest_version,
                    "productVersion": "areal " + version,
                    "platform": target,
                    "files": files,
                    "profile": "release",
                    "workingTree": False,
                    "sourceRevision": "a" * 40,
                    "prerequisites": [{"glibc": ">=2.35", "verifiedVersion": "2.35"}],
                }
            )
        )
        program = bundle / "bin/areal"
        program.write_text(
            "#!" + sys.executable + "\n"
            "import json, os, sys\n"
            "from pathlib import Path\n"
            "if sys.argv[1:] == ['--version']:\n"
            f"    print('areal {version}')\n"
            "elif sys.argv[1:] == ['service', 'list', '--json']:\n"
            "    path = os.environ.get('AREAL_INSTALL_FIXTURE_SERVICES')\n"
            "    print(Path(path).read_text() if path else '[]')\n"
            "else:\n"
            "    sys.exit(9)\n"
        )
        manifest_path = bundle / "manifest.json"
        data = json.loads(manifest_path.read_text())
        data["files"]["bin/areal"] = installer.checksum(program)
        manifest_path.write_text(json.dumps(data))
        if manifest_version == 2:
            path = bundle / "manifest.json"
            manifest = json.loads(path.read_text())
            manifest.update(
                {"sourceRevision": "a" * 40, "apiVersion": "areal.core.v1", "stateVersion": 14}
            )
            manifest["coreBuild"] = {
                "sourceRevision": "a" * 40,
                "inputHash": "b" * 64,
                "apiVersion": "areal.core.v1",
                "stateVersion": 14,
                "workingTree": "false",
            }
            path.write_text(json.dumps(manifest))
        return bundle

    def test_archive_roundtrip_and_tampered_checksum(self):
        bundle = self.bundle()
        archive = release.archive(bundle, self.root / "assets")
        sums = archive.with_name(archive.name + ".sha256")
        installer.verify_archive(archive, sums, archive.name)
        unpacked = installer.extract_bundle(archive, self.root / "unpack")
        installer.verify_bundle(unpacked, "0.1.0", "linux/x86_64")
        archive.write_bytes(archive.read_bytes() + b"tampered")
        with self.assertRaises(ValueError):
            installer.verify_archive(archive, sums, archive.name)

    def test_v0132_installer_archive_contract_and_same_version_migration(self):
        version = "0.1.33"
        target = installer.TARGETS[(platform.system(), platform.machine())]
        archive = release.archive(
            self.bundle(version, target[0], manifest_version=2), self.root / "assets"
        )
        # 固定旧安装器的归档约束，不能随新版安装器放宽。
        with tarfile.open(archive) as package:
            self.assertTrue(all(m.isdir() or m.isfile() for m in package))
            self.assertIn("areal/bin/areal", package.getnames())
            self.assertNotIn("areal/bin/areal-harness", package.getnames())
        prefix = self.root.resolve() / "prefix"
        unpacked = installer.extract_bundle(archive, self.root / "unpack")
        manifest = installer.verify_bundle(unpacked, version, target[0])
        self.assertEqual(manifest["productVersion"], "areal 0.1.33")
        final = prefix / f"lib/areal/{version}-{target[2]}"
        final.parent.mkdir(parents=True)
        unpacked.rename(final)
        old = prefix / "bin/areal"
        old.parent.mkdir()
        old.symlink_to(final / "bin/areal")
        self.assertEqual(subprocess.check_output([old, "--version"]), b"areal 0.1.33\n")
        inode = old.stat().st_ino
        subprocess.run(
            [
                sys.executable,
                ROOT / "scripts/install.py",
                "--version",
                version,
                "--prefix",
                prefix,
                "--archive",
                archive,
                "--checksums",
                archive.with_name(archive.name + ".sha256"),
            ],
            check=True,
        )
        self.assertFalse(os.path.lexists(old))
        self.assertEqual((prefix / "bin/areal-harness").stat().st_ino, inode)

    def test_manifest_rejects_missing_extra_and_changed_files(self):
        bundle = self.bundle()
        with self.assertRaises(ValueError):
            installer.verify_bundle(bundle, "0.1.1", "linux/x86_64")
        with self.assertRaises(ValueError):
            installer.verify_bundle(bundle, "0.1.0", "darwin/arm64")
        (bundle / "extra").write_text("not in manifest")
        with self.assertRaises(ValueError):
            installer.verify_bundle(bundle, "0.1.0", "linux/x86_64")
        (bundle / "extra").unlink()
        (bundle / "bin/areal").write_text("changed")
        with self.assertRaises(ValueError):
            installer.verify_bundle(bundle, "0.1.0", "linux/x86_64")

    def test_archive_rejects_traversal_links_and_duplicates(self):
        for mode in ["traversal", "symlink", "duplicate"]:
            archive = self.root / (mode + ".tar.gz")
            with tarfile.open(archive, "w:gz") as stream:
                member = tarfile.TarInfo(
                    "areal/../outside" if mode == "traversal" else "areal/bin/areal"
                )
                if mode == "symlink":
                    member.type = tarfile.SYMTYPE
                    member.linkname = "/etc/passwd"
                stream.addfile(member, io.BytesIO(b""))
                if mode == "duplicate":
                    stream.addfile(member, io.BytesIO(b""))
            with self.assertRaises(ValueError):
                installer.extract_bundle(archive, self.root / mode)
        self.assertFalse((self.root / "outside").exists())

    def test_set_version_unifies_cli_and_gui_and_never_moves_back(self):
        (self.root / "clients/gui/app").mkdir(parents=True)
        (self.root / "clients/nsh/ext/areal-nsh-native").mkdir(parents=True)
        (self.root / "clients/nsh/verification").mkdir(parents=True)
        (self.root / "Cargo.toml").write_text(
            '[workspace]\n\n[workspace.package]\nversion = "0.1.8"\n\n[workspace.dependencies]\nx = { version = "0.1.8" }\n'
        )
        (self.root / "Cargo.lock").write_text(
            '[[package]]\nname = "areal-cli"\nversion = "0.1.8"\n\n'
            '[[package]]\nname = "areal-client-transport"\nversion = "0.1.8"\n\n'
            '[[package]]\nname = "areal-protocol"\nversion = "0.1.8"\n\n'
            '[[package]]\nname = "dep"\nversion = "0.1.8"\nsource = "registry+https://example"\n'
        )
        nsh_lock_content = (
            '[[package]]\nname = "areal-client-transport"\nversion = "0.1.7"\n\n'
            '[[package]]\nname = "areal-nsh-native"\nversion = "0.1.0"\n\n'
            '[[package]]\nname = "areal-protocol"\nversion = "0.1.7"\n\n'
            '[[package]]\nname = "dep"\nversion = "0.1.8"\nsource = "registry+https://example"\n'
        )
        (self.root / "clients/nsh/ext/areal-nsh-native/Cargo.lock").write_text(nsh_lock_content)
        (self.root / "clients/nsh/verification/Cargo.lock").write_text(
            nsh_lock_content + '\n[[package]]\nname = "nsh-host-verification"\nversion = "0.1.0"\n'
        )
        for path, version in (
            ("clients/gui/package.json", "0.1.18"),
            ("clients/gui/app/package.json", "0.1.18"),
        ):
            (self.root / path).write_text(json.dumps({"name": "x", "version": version}, indent=2))
        self.assertTrue(versions.check_versions(self.root))
        with self.assertRaisesRegex(ValueError, "back"):
            versions.set_version(self.root, "0.1.9")
        for invalid in ("0.2.0-rc.1", "0.2.0-beta.0", "v0.2.0"):
            with self.assertRaises(ValueError):
                versions.set_version(self.root, invalid)
        versions.set_version(self.root, "0.2.0-beta.1")
        self.assertEqual(
            versions.current(self.root), ("0.2.0-beta.1", ["0.2.0-beta.1", "0.2.0-beta.1"])
        )
        self.assertEqual(versions.check_versions(self.root), [])
        lock = (self.root / "Cargo.lock").read_text()
        self.assertIn('name = "areal-cli"\nversion = "0.2.0-beta.1"', lock)
        self.assertIn('name = "dep"\nversion = "0.1.8"', lock)
        self.assertIn('x = { version = "0.1.8" }', (self.root / "Cargo.toml").read_text())
        for rel in (
            "clients/nsh/ext/areal-nsh-native/Cargo.lock",
            "clients/nsh/verification/Cargo.lock",
        ):
            nsh_lock = (self.root / rel).read_text()
            self.assertIn('name = "areal-client-transport"\nversion = "0.2.0-beta.1"', nsh_lock)
            self.assertIn('name = "areal-protocol"\nversion = "0.2.0-beta.1"', nsh_lock)
            self.assertIn('name = "areal-nsh-native"\nversion = "0.1.0"', nsh_lock)
            self.assertIn('name = "dep"\nversion = "0.1.8"', nsh_lock)
        self.assertIn(
            'name = "nsh-host-verification"\nversion = "0.1.0"',
            (self.root / "clients/nsh/verification/Cargo.lock").read_text(),
        )
        # 独立锁文件回退或漏更时 --check 必须报出精确路径。
        verif_lock = self.root / "clients/nsh/verification/Cargo.lock"
        verif_lock.write_text(
            verif_lock.read_text().replace('version = "0.2.0-beta.1"', 'version = "0.1.8"', 1)
        )
        mismatches = versions.check_versions(self.root)
        self.assertEqual(
            mismatches,
            [
                "clients/nsh/verification/Cargo.lock: areal-client-transport is 0.1.8 (expected 0.2.0-beta.1)"
            ],
        )
        versions.set_version(self.root, "0.2.0")
        self.assertEqual(versions.check_versions(self.root), [])
        with self.assertRaisesRegex(ValueError, "back"):
            versions.set_version(self.root, "0.2.0-beta.2")

    def test_version_bump_without_tomllib_syncs_only_workspace_packages(self):
        # 从仓库发现独立锁，不依赖升版脚本自身的锁文件清单。
        locks = subprocess.check_output(
            ["git", "ls-files", "-co", "--exclude-standard", "--", "Cargo.lock", "*/Cargo.lock"],
            cwd=ROOT,
            text=True,
        ).splitlines()
        for rel in ("Cargo.toml", *versions.GUI_PACKAGES, *locks):
            target = self.root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((ROOT / rel).read_bytes())
        current, _ = versions.current(self.root)
        next_version = f"{versions.order(current)[0] + 1}.0.0"
        # 由 Cargo 解析工作区清单，避免用待测的锁文件解析器生成期望值。
        metadata = json.loads(
            subprocess.check_output(
                ["cargo", "metadata", "--no-deps", "--format-version", "1", "--locked"], cwd=ROOT
            )
        )
        members = {
            pkg["name"]
            for pkg in metadata["packages"]
            if pkg["id"] in metadata["workspace_members"]
        }
        expected = {}
        for rel in locks:
            path = self.root / rel
            text = path.read_text()
            # 同名的外部包即使版本也相同，仍不受工作区升版管理。
            text += (
                f'\n[[package]]\nname = "{min(members)}"\nversion = "{current}"\n'
                'source = "registry+https://example.invalid"\n'
            )
            path.write_text(text)
            blocks = text.split("[[package]]")
            for index, block in enumerate(blocks[1:], 1):
                name = re.search(r'(?m)^name = "([^"]+)"', block)[1]
                if name in members and "\nsource = " not in block:
                    blocks[index] = re.sub(
                        r'(?m)^version = "[^"]+"', f'version = "{next_version}"', block
                    )
            expected[rel] = "[[package]]".join(blocks)

        with patch.dict(sys.modules, {"tomllib": None}):
            fallback = load("release_fallback", "set-version.py")
            self.assertEqual(fallback._workspace_members(self.root), members)
            self.assertEqual(fallback.check_versions(self.root), [])
            rel = "clients/nsh/verification/Cargo.lock"
            lock = self.root / rel
            lock.write_text(
                lock.read_text().replace(
                    f'name = "areal-client-transport"\nversion = "{current}"',
                    'name = "areal-client-transport"\nversion = "0.0.0"',
                    1,
                )
            )
            self.assertEqual(
                fallback.check_versions(self.root),
                [f"{rel}: areal-client-transport is 0.0.0 (expected {current})"],
            )
            fallback.set_version(self.root, next_version)
            self.assertEqual(fallback.current(self.root), (next_version, [next_version] * 2))
            self.assertEqual(fallback.check_versions(self.root), [])
        for rel, text in expected.items():
            with self.subTest(lock=rel):
                self.assertEqual((self.root / rel).read_text(), text, rel)

    def test_repo_versions_and_cargo_locks_are_in_sync(self):
        self.assertEqual(versions.check_versions(ROOT), [])

    def test_formula_uses_actual_archive_hash_and_full_bundle(self):
        archive = release.archive(self.bundle(target="darwin/arm64"), self.root / "assets")
        output = self.root / "Formula/areal.rb"
        release.formula(archive, output)
        text = output.read_text()
        self.assertIn(hashlib.sha256(archive.read_bytes()).hexdigest(), text)
        self.assertIn("/v0.1.0/" + archive.name, text)
        self.assertIn('libexec.install "bin", "libexec", "manifest.json", "LICENSE"', text)
        self.assertIn('cp libexec/"LICENSE", prefix/"LICENSE"', text)
        self.assertIn('assert_path_exists libexec/"LICENSE"', text)
        self.assertIn('bin.install_symlink libexec/"bin/areal" => "areal-harness"', text)
        self.assertIn("#{bin}/areal-harness --version", text)
        self.assertNotIn('prefix.install "bin"', text)
        self.assertNotIn("PLACEHOLDER", text)

    def test_formula_platforms_and_beta_are_isolated(self):
        for version in ["0.1.7", "0.1.7-beta.2"]:
            mac = release.archive(self.bundle(version, "darwin/arm64"), self.root / version)
            linux = release.archive(self.bundle(version, "linux/x86_64"), self.root / version)
            output = self.root / (version + ".rb")
            release.formula(mac, output, extra_archives=[linux])
            text = output.read_text()
            self.assertIn("on_linux do", text)
            self.assertIn("on_macos do", text)
            self.assertIn(hashlib.sha256(linux.read_bytes()).hexdigest(), text)
            self.assertEqual('keg_only "the beta channel is opt-in' in text, "-beta." in version)
            self.assertEqual("class ArealBeta" in text, "-beta." in version)
            self.assertIn("/usr/bin/bwrap", text)
            with self.assertRaises(ValueError):
                release.formula(mac, output, extra_archives=[mac])
            with self.assertRaises(ValueError):
                release.formula(mac, output, url="file:///tmp/local", extra_archives=[linux])

    def test_release_rejects_dirty_or_debug_bundles(self):
        bundle = self.bundle()
        p = bundle / "manifest.json"
        data = json.loads(p.read_text())
        for field, value in [
            ("workingTree", True),
            ("profile", "debug"),
            ("sourceRevision", "unknown"),
        ]:
            changed = {**data, field: value}
            p.write_text(json.dumps(changed))
            with self.assertRaises(ValueError):
                release.archive(bundle, self.root / "assets")

    def test_latest_release_tag_is_validated(self):
        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                pass

            def read(self, *_):
                return b'{"tag_name":"v0.1.2"}'

        with patch.object(installer.urllib.request, "urlopen", return_value=Response()):
            self.assertEqual(installer.latest_version(), "0.1.2")

        class Invalid(Response):
            def read(self, *_):
                return b'{"tag_name":"../0.1.2"}'

        with patch.object(installer.urllib.request, "urlopen", return_value=Invalid()):
            with self.assertRaises(ValueError):
                installer.latest_version()

    def test_standalone_installer_rejects_v2_identity_mismatch(self):
        target = "darwin/arm64" if platform.system() == "Darwin" else "linux/x86_64"
        bundle = self.bundle("0.1.2", target, manifest_version=2)
        path = bundle / "manifest.json"
        manifest = json.loads(path.read_text())
        manifest["coreBuild"]["sourceRevision"] = "c" * 40
        path.write_text(json.dumps(manifest))
        archive = release.archive(bundle, self.root / "bad-assets")
        result = subprocess.run(
            [
                sys.executable,
                str(ROOT / "scripts/install.py"),
                "--version",
                "0.1.2",
                "--prefix",
                str(self.root / "rejected-prefix"),
                "--archive",
                str(archive),
                "--checksums",
                str(archive.with_name(archive.name + ".sha256")),
            ],
            text=True,
            capture_output=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Core build identity does not match", result.stderr)
        self.assertFalse((self.root / "rejected-prefix/bin/areal-harness").exists())

    def test_macos_package_preserves_valid_build_signatures_and_rejects_invalid_ones(self):
        repository = self.root / "repository"
        source = repository / "target/debug"
        source.mkdir(parents=True)
        (repository / "LICENSE").write_text("fixture license")
        (repository / "schemas").mkdir()
        (repository / "schemas/areal-core-v1.json").write_text(
            json.dumps({"apiVersion": "fixture-api-v1"})
        )
        (repository / "core/engine/src").mkdir(parents=True)
        (repository / "core/engine/src/store.rs").write_text(
            "pub(crate) const STATE_VERSION: u32 = 42;\n"
        )
        names = ["areal", "areal-runtime", "areal-runtime-fs"]
        for name in names:
            (source / name).write_bytes(b"signed build artifact: " + name.encode())
        self.private_shell(repository)

        def metadata(command, **kwargs):
            if command[-1] == "build-info":
                return json.dumps(
                    {
                        "sourceRevision": "fixture-revision",
                        "workingTree": "false",
                        "inputHash": hashlib.sha256(b"").hexdigest(),
                        "apiVersion": "fixture-api-v1",
                        "stateVersion": 42,
                    }
                )
            if command[-1] == "--version":
                return "areal 0.1.3\n"
            result = "fixture-revision\n" if command[1] == "rev-parse" else ""
            return result if kwargs.get("text") else result.encode()

        identity = "Developer ID Application: Example (AAAAAAAAAA)"
        for fail_at, signer, unsigned in [
            (None, "", False),
            (1, "", False),
            (None, identity, False),
            (1, identity, False),
            (3, identity, False),
            (None, identity, True),
        ]:
            destination = self.root.resolve() / f"package-{fail_at}-{bool(signer)}-{unsigned}"
            calls = []

            def verify(command, **kwargs):
                calls.append(command)
                self.assertTrue(kwargs["check"])
                if signer and len(calls) == 2:
                    self.assertEqual(
                        command,
                        [
                            "/usr/bin/codesign",
                            "--force",
                            "--sign",
                            signer,
                            "--identifier",
                            "org.areal.harness.core",
                            "--options",
                            "runtime",
                            "--timestamp",
                            str(destination / "bin/areal"),
                        ],
                    )
                    Path(command[-1]).write_bytes(b"developer signed")
                else:
                    self.assertEqual(command[:3], ["/usr/bin/codesign", "--verify", "--strict"])
                    if len(calls) == fail_at:
                        raise subprocess.CalledProcessError(
                            1, command, output=b"verification failed", stderr=b"invalid signature"
                        )
                return subprocess.CompletedProcess(command, 0)

            with (
                patch.dict(os.environ, {"CSC_NAME": signer}),
                patch.object(package, "__file__", str(repository / "scripts/package.py")),
                patch.object(package.platform, "system", return_value="Darwin"),
                patch.object(package.platform, "machine", return_value="arm64"),
                patch.object(package.subprocess, "run", side_effect=verify),
                patch.object(package.subprocess, "check_output", side_effect=metadata),
                patch.object(
                    sys,
                    "argv",
                    ["package.py", "--profile", "debug", "--output", str(destination)]
                    + (["--unsigned-local"] if unsigned else []),
                ),
                redirect_stdout(io.StringIO()),
                redirect_stderr(io.StringIO()) as diagnostics,
                self.subTest(fail_at=fail_at, signer=bool(signer), unsigned=unsigned),
            ):
                if fail_at is None:
                    package.main()
                    manifest = json.loads((destination / "manifest.json").read_text())
                    self.assertEqual(manifest["apiVersion"], "fixture-api-v1")
                    self.assertEqual(manifest["stateVersion"], 42)
                    if unsigned:
                        self.assertEqual(calls, [])
                        self.assertIn("no new signatures", manifest["signing"])
                    else:
                        self.assertEqual(len(calls), len(names) + 2 + (2 if signer else 0))
                    if signer and not unsigned:
                        self.assertIn("Developer ID", manifest["signing"])
                        self.assertEqual(calls[2][-1], str(destination / "bin/areal"))
                        self.assertEqual(calls[2][3], "-R")
                        self.assertTrue(
                            calls[2][4].startswith('=identifier "org.areal.harness.core"')
                        )
                        self.assertIn(
                            "certificate leaf[field.1.2.840.113635.100.6.1.13]", calls[2][4]
                        )
                    self.assertEqual(
                        manifest["thirdPartyComponents"][0]["license"], "GPL-3.0-or-later"
                    )
                    self.assertTrue(
                        (destination / "libexec/areal/shells/corresponding-source.tar.gz").is_file()
                    )
                    for name in names:
                        relative = Path("bin" if name == "areal" else "libexec/areal") / name
                        original = (source / name).read_bytes()
                        if signer and not unsigned and name == "areal":
                            self.assertTrue(original.startswith(b"signed build artifact"))
                            original = b"developer signed"
                        self.assertEqual((destination / relative).read_bytes(), original)
                        self.assertEqual(
                            manifest["files"][str(relative)], hashlib.sha256(original).hexdigest()
                        )
                else:
                    with self.assertRaises(subprocess.CalledProcessError):
                        package.main()
                    self.assertEqual(len(calls), fail_at)
                    self.assertIn("verification failed", diagnostics.getvalue())
                    self.assertIn("invalid signature", diagnostics.getvalue())
                    if fail_at == 1:
                        self.assertNotIn("--sign", calls[0])
                    self.assertFalse((destination / "manifest.json").exists())

    def test_release_local_target_dir_and_browser_runtime_pin_check(self):
        repository = self.root / "repository-local"
        repository.mkdir(parents=True)
        shared_target = self.root / "shared-targets"
        source = shared_target / "release-local"
        source.mkdir(parents=True)
        (repository / "LICENSE").write_text("fixture license")
        (repository / "schemas").mkdir()
        (repository / "schemas/areal-core-v1.json").write_text(
            json.dumps({"apiVersion": "fixture-api-v1"})
        )
        (repository / "core/engine/src").mkdir(parents=True)
        (repository / "core/engine/src/store.rs").write_text(
            "pub(crate) const STATE_VERSION: u32 = 42;\n"
        )
        pin_cfg = package.load_browser_runtime_config(ROOT)
        pin = pin_cfg["pin"]
        for name in ["areal", "areal-runtime", "areal-runtime-fs"]:
            payload = b"binary:" + pin.encode() if name == "areal" else b"artifact:" + name.encode()
            (source / name).write_bytes(payload)
        # Put private shell inside shared_target/release-local/shells (not repo/target).
        shells_dir = self.private_shell(repository)
        shutil.copytree(shells_dir, source / "shells")
        shutil.rmtree(repository / "target")

        def metadata(command, **kwargs):
            if command[-1] == "build-info":
                return json.dumps(
                    {
                        "sourceRevision": "a" * 40,
                        "workingTree": "false",
                        "inputHash": hashlib.sha256(b"").hexdigest(),
                        "apiVersion": "fixture-api-v1",
                        "stateVersion": 42,
                    }
                )
            if command[-1] == "--version":
                return "areal 0.1.45\n"
            result = "a" * 40 + "\n" if command[1] == "rev-parse" else ""
            return result if kwargs.get("text") else result.encode()

        destination = self.root.resolve() / "package-release-local"
        with (
            patch.dict(os.environ, {"AREAL_BROWSER_RUNTIME_PIN": pin}, clear=False),
            patch.object(package, "__file__", str(repository / "scripts/package.py")),
            patch.object(package.platform, "system", return_value="Darwin"),
            patch.object(package.platform, "machine", return_value="arm64"),
            patch.object(package.subprocess, "check_output", side_effect=metadata),
            patch.object(
                sys,
                "argv",
                [
                    "package.py",
                    "--profile",
                    "release-local",
                    "--target-dir",
                    str(shared_target),
                    "--unsigned-local",
                    "--output",
                    str(destination),
                ],
            ),
            redirect_stdout(io.StringIO()),
        ):
            package.main()
        manifest = json.loads((destination / "manifest.json").read_text())
        self.assertEqual(manifest["profile"], "release-local")
        self.assertEqual(manifest["browserRuntimeDescriptorSha256"], pin_cfg["descriptorSha256"])

        # Missing pin in release-local binary must fail closed when AREAL_BROWSER_RUNTIME_PIN is set.
        (source / "areal").write_bytes(b"binary-without-pin")
        bad_dest = self.root.resolve() / "package-release-local-bad"
        with (
            patch.dict(os.environ, {"AREAL_BROWSER_RUNTIME_PIN": pin}, clear=False),
            patch.object(package, "__file__", str(repository / "scripts/package.py")),
            patch.object(package.platform, "system", return_value="Darwin"),
            patch.object(package.platform, "machine", return_value="arm64"),
            patch.object(package.subprocess, "check_output", side_effect=metadata),
            patch.object(
                sys,
                "argv",
                [
                    "package.py",
                    "--profile",
                    "release-local",
                    "--target-dir",
                    str(shared_target),
                    "--unsigned-local",
                    "--output",
                    str(bad_dest),
                ],
            ),
            redirect_stdout(io.StringIO()),
        ):
            with self.assertRaisesRegex(ValueError, "Rebuild Host"):
                package.main()
        self.assertFalse(bad_dest.exists())

    def snapshot_fixture(self):
        repository = self.root.resolve() / "repository-snap"
        repository.mkdir(parents=True)
        shared_target = self.root.resolve() / "shared-snap-targets"
        source = shared_target / "release-local"
        source.mkdir(parents=True)
        (repository / "LICENSE").write_text("fixture license")
        (repository / "schemas").mkdir()
        (repository / "schemas/areal-core-v1.json").write_text(
            json.dumps({"apiVersion": "fixture-api-v1"})
        )
        (repository / "core/engine/src").mkdir(parents=True)
        (repository / "core/engine/src/store.rs").write_text(
            "pub(crate) const STATE_VERSION: u32 = 42;\n"
        )
        rev_a, rev_b = "a" * 40, "b" * 40
        shells_dir = self.private_shell(repository)
        shutil.copytree(shells_dir, source / "shells")
        shutil.rmtree(repository / "target")

        def reset_source_gen_a():
            (source / "areal").write_bytes(b"gen-a-areal")
            (source / "areal-runtime").write_bytes(b"gen-a-runtime")
            (source / "areal-runtime-fs").write_bytes(b"gen-a-runtime-fs")

        def run_package(destination, *, copy_hook=None, build_info_hook=None):
            invoked_binaries = []

            def metadata(command, **kwargs):
                if command[-1] == "build-info":
                    invoked_binaries.append(command[0])
                    if build_info_hook:
                        build_info_hook(command[0])
                    payload = Path(command[0]).read_bytes()
                    rev = rev_a if payload == b"gen-a-areal" else rev_b
                    return json.dumps(
                        {
                            "sourceRevision": rev,
                            "workingTree": "false",
                            "inputHash": hashlib.sha256(b"").hexdigest(),
                            "apiVersion": "fixture-api-v1",
                            "stateVersion": 42,
                        }
                    )
                if command[-1] == "--version":
                    invoked_binaries.append(command[0])
                    return "areal 0.1.45\n"
                result = rev_a + "\n" if command[1] == "rev-parse" else ""
                return result if kwargs.get("text") else result.encode()

            real_copy2 = shutil.copy2

            def wrapped_copy2(src, dst, *a, **kw):
                res = real_copy2(src, dst, *a, **kw)
                if copy_hook:
                    copy_hook(Path(src), Path(dst))
                return res

            with (
                patch.dict(os.environ, {}, clear=False),
                patch.object(package, "__file__", str(repository / "scripts/package.py")),
                patch.object(package.platform, "system", return_value="Darwin"),
                patch.object(package.platform, "machine", return_value="arm64"),
                patch.object(package.subprocess, "check_output", side_effect=metadata),
                patch.object(package.shutil, "copy2", side_effect=wrapped_copy2),
                patch.object(
                    sys,
                    "argv",
                    [
                        "package.py",
                        "--profile",
                        "release-local",
                        "--target-dir",
                        str(shared_target),
                        "--unsigned-local",
                        "--output",
                        str(destination),
                    ],
                ),
                redirect_stdout(io.StringIO()),
            ):
                os.environ.pop("AREAL_BROWSER_RUNTIME_PIN", None)
                os.environ.pop("AREAL_BROWSER_RUNTIME_DIR", None)
                package.main()
            return invoked_binaries

        return source, reset_source_gen_a, run_package

    def test_losing_package_claim_preserves_completed_peer_output(self):
        source, reset_source_gen_a, run_package = self.snapshot_fixture()
        reset_source_gen_a()
        for name in ("areal", "areal-runtime", "areal-runtime-fs"):
            (source / name).chmod(0o755)
        destination = self.root.resolve() / "nested" / "package"
        real_mkdir = Path.mkdir
        winner = {}

        def snapshot():
            return {
                p.relative_to(destination): (p.read_bytes(), p.stat().st_mode)
                for p in destination.rglob("*")
                if p.is_file()
            }

        def pause_before_claim(path, *args, **kwargs):
            if path in (destination, destination / "bin") and not winner:
                # While A is paused, B runs the same CLI arguments through to completion.
                with patch.object(Path, "mkdir", real_mkdir):
                    package.main()
                winner.update(snapshot())
            return real_mkdir(path, *args, **kwargs)

        diagnostics = io.StringIO()
        with (
            patch.object(Path, "mkdir", pause_before_claim),
            redirect_stderr(diagnostics),
            self.assertRaises(SystemExit) as error,
        ):
            run_package(destination)
        self.assertEqual(error.exception.code, 2)
        self.assertIn("output must not exist", diagnostics.getvalue())
        self.assertEqual(snapshot(), winner)
        manifest = json.loads(winner[Path("manifest.json")][0])
        for relative in (
            "bin/areal",
            "libexec/areal/areal-runtime",
            "libexec/areal/areal-runtime-fs",
        ):
            data, mode = winner[Path(relative)]
            self.assertTrue(mode & 0o111)
            self.assertEqual(hashlib.sha256(data).hexdigest(), manifest["files"][relative])

    def test_package_snapshot_first_validation_and_mid_copy_mutation_rejection(self):
        source, reset_source_gen_a, run_package = self.snapshot_fixture()
        rev_a = "a" * 40
        # 1) build-info and --version run strictly on private staged destination/bin/areal;
        # mutating all 3 binaries in shared target AFTER copy cannot contaminate packaged output.
        reset_source_gen_a()
        dest_isolated = self.root.resolve() / "pkg-isolated"

        def mutate_all_after_copy(bin_path):
            self.assertEqual(bin_path, str(dest_isolated / "bin/areal"))
            (source / "areal").write_bytes(b"gen-b-areal")
            (source / "areal-runtime").write_bytes(b"gen-b-runtime")
            (source / "areal-runtime-fs").write_bytes(b"gen-b-runtime-fs")

        invoked = run_package(dest_isolated, build_info_hook=mutate_all_after_copy)
        self.assertEqual(invoked, [str(dest_isolated / "bin/areal")] * 2)
        self.assertEqual((dest_isolated / "bin/areal").read_bytes(), b"gen-a-areal")
        self.assertEqual(
            (dest_isolated / "libexec/areal/areal-runtime").read_bytes(), b"gen-a-runtime"
        )
        self.assertEqual(
            (dest_isolated / "libexec/areal/areal-runtime-fs").read_bytes(), b"gen-a-runtime-fs"
        )
        manifest = json.loads((dest_isolated / "manifest.json").read_text())
        self.assertEqual(manifest["sourceRevision"], rev_a)
        self.assertEqual(manifest["files"]["bin/areal"], hashlib.sha256(b"gen-a-areal").hexdigest())

        # 2) Mutating all 3 binaries mid-copy fails closed and leaves no partial output.
        reset_source_gen_a()
        dest_mid_all = self.root.resolve() / "pkg-mid-all"

        def mutate_all_mid_copy(src, _dst):
            if src == source / "areal":
                (source / "areal").write_bytes(b"gen-b-areal")
                (source / "areal-runtime").write_bytes(b"gen-b-runtime")
                (source / "areal-runtime-fs").write_bytes(b"gen-b-runtime-fs")

        with self.assertRaisesRegex(ValueError, "source artifact changed during packaging copy"):
            run_package(dest_mid_all, copy_hook=mutate_all_mid_copy)
        self.assertFalse(dest_mid_all.exists())

        # 3) Mutating JUST ONE runtime helper mid-copy fails closed and leaves no partial output.
        for helper in ("areal-runtime", "areal-runtime-fs"):
            with self.subTest(helper=helper):
                reset_source_gen_a()
                dest_mid_one = self.root.resolve() / f"pkg-mid-{helper}"

                def mutate_one_helper(src, _dst, target_helper=helper):
                    if src == source / "areal":
                        (source / target_helper).write_bytes(b"gen-b-" + target_helper.encode())

                with self.assertRaisesRegex(
                    ValueError, f"source artifact changed during packaging copy: {helper}"
                ):
                    run_package(dest_mid_one, copy_hook=mutate_one_helper)
                self.assertFalse(dest_mid_one.exists())

        # 4) Switching source to gen B before copy fails closed on private staged build-info.
        (source / "areal").write_bytes(b"gen-b-areal")
        (source / "areal-runtime").write_bytes(b"gen-b-runtime")
        (source / "areal-runtime-fs").write_bytes(b"gen-b-runtime-fs")
        dest_gen_b = self.root.resolve() / "pkg-gen-b"
        with self.assertRaisesRegex(ValueError, "does not match checkout inputs"):
            run_package(dest_gen_b)
        self.assertFalse(dest_gen_b.exists())

    def test_cli_signing_requires_all_secrets_and_releases_keychain_before_smoke(self):
        workflow = (ROOT / ".github/workflows/release.yml").read_text()
        select, bundle = workflow.split("      - name: Select macOS CLI signing", 1)[1].split(
            "      - name: Import CLI signing certificate", 1
        )
        script = textwrap.dedent(select.split("run: |", 1)[1])
        keys = ("CSC_NAME", "CSC_LINK", "CSC_KEY_PASSWORD")
        for mask in range(8):
            with self.subTest(mask=mask):
                output = self.root / f"signing-{mask}"
                values = {
                    key: "  fixture  " if mask & (1 << i) else " \t " for i, key in enumerate(keys)
                }
                result = subprocess.run(
                    ["bash", "-e", "-c", script],
                    env={"PATH": os.environ["PATH"], "GITHUB_OUTPUT": str(output), **values},
                    text=True,
                    capture_output=True,
                )
                if mask in (0, 7):
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(
                        output.read_text().strip(), "enabled=true" if mask else "enabled=false"
                    )
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("requires CSC_NAME", result.stderr)
                    self.assertNotIn("fixture", result.stderr)
                    self.assertFalse(output.read_text())
        steps = [
            "keychain: ${{ runner.temp }}/areal-cli-signing",
            "python3 scripts/package.py",
            "if: always() && steps.signing.outputs.enabled == 'true'",
            'security lock-keychain "$RUNNER_TEMP/areal-cli-signing.keychain"',
            "security list-keychains -d user -s login.keychain",
            "python3 scripts/release-smoke.py",
        ]
        positions = [bundle.index(step) for step in steps]
        self.assertEqual(positions, sorted(positions))

    @unittest.skipUnless(
        (platform.system() == "Darwin" and platform.machine() == "arm64")
        or (
            platform.system() == "Linux"
            and platform.machine() == "x86_64"
            and platform.libc_ver()[0] == "glibc"
            and tuple(map(int, platform.libc_ver()[1].split(".")[:2])) >= (2, 35)
        ),
        "supported installer platform",
    )
    def test_install_upgrade_keeps_old_version_and_refuses_unmanaged_binary(self):
        prefix = self.root / "prefix with spaces"
        target = "darwin/arm64" if platform.system() == "Darwin" else "linux/x86_64"
        directory = "macos-arm64" if platform.system() == "Darwin" else "linux-x86_64"
        for version in ["0.1.0", "0.1.1"]:
            archive = release.archive(
                self.bundle(version, target, manifest_version=1 if version == "0.1.0" else 2),
                self.root / ("assets-" + version),
            )
            command = [
                sys.executable,
                str(ROOT / "scripts/install.py"),
                "--version",
                version,
                "--prefix",
                str(prefix),
                "--archive",
                str(archive),
                "--checksums",
                str(archive.with_name(archive.name + ".sha256")),
            ]
            subprocess.run(command, check=True, capture_output=True)
            self.assertEqual(
                (prefix / "bin/areal-harness").resolve(),
                (prefix / f"lib/areal/{version}-{directory}/bin/areal").resolve(),
            )
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
        self.assertTrue((prefix / f"lib/areal/0.1.0-{directory}/bin/areal").exists())
        (prefix / "bin/areal-harness").unlink()
        (prefix / "bin/areal-harness").write_text("user-owned executable")
        command[command.index("--version") + 1] = "0.1.2"
        self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
        self.assertEqual((prefix / "bin/areal-harness").read_text(), "user-owned executable")

    def test_release_outputs_are_never_overwritten(self):
        bundle = self.bundle()
        output = self.root / "assets"
        archive = release.archive(bundle, output)
        before = {p.name: p.read_bytes() for p in output.iterdir()}
        with self.assertRaisesRegex(ValueError, "already exists"):
            release.archive(bundle, output)
        archive.unlink()
        # 即使归档缺失，也不能覆盖既有摘要和来源清单。
        with self.assertRaisesRegex(ValueError, "already exists"):
            release.archive(bundle, output)
        self.assertEqual(
            {p.name: p.read_bytes() for p in output.iterdir()},
            {name: content for name, content in before.items() if name != archive.name},
        )


if __name__ == "__main__":
    unittest.main()


class BuildIdentityTests(unittest.TestCase):
    def test_binary_a_cannot_be_relabelled_as_source_b(self):
        info = {
            "sourceRevision": "A",
            "inputHash": "a",
            "workingTree": "false",
            "apiVersion": "core.v1",
            "stateVersion": 1,
        }
        for revision, fingerprint in [("B", "a"), ("A", "b")]:
            with self.assertRaises(ValueError):
                package.validate_build_info(
                    info, revision, fingerprint, {"apiVersion": "core.v1", "stateVersion": 1}
                )
        self.assertEqual(
            package.validate_build_info(
                info, "A", "a", {"apiVersion": "core.v1", "stateVersion": 1}
            ),
            info,
        )

    def test_local_reuse_preserves_core_revision_but_rejects_changed_inputs(self):
        info = {
            "sourceRevision": "A",
            "inputHash": "same",
            "workingTree": "false",
            "apiVersion": "core.v1",
            "stateVersion": 1,
        }
        metadata = {"apiVersion": "core.v1", "stateVersion": 1}
        self.assertEqual(
            package.validate_build_info(info, "B", "same", metadata, reuse_core=True), info
        )
        with self.assertRaises(ValueError):
            package.validate_build_info(info, "B", "changed", metadata, reuse_core=True)
