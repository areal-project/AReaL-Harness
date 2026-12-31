"""Canonical prebuilt Core cache library, compile-time input soundness & git-less build.rs tests."""

from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def _load_script(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS_DIR / filename)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


package = _load_script("core_cache_test_package", "package.py")
core_cache = _load_script("core_cache_test_module", "core-cache.py")

EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()

# 仅用于离线编译并执行真实 core/server/build.rs 的纯标准库 sha2 接口垫片，避免离线单测依赖外部 crate 下载。
_SHA2_SHIM_RS = r"""
use std::fmt;

pub trait Digest: Sized {
    fn new() -> Self;
    fn update(&mut self, data: impl AsRef<[u8]>);
    fn finalize(self) -> DigestOutput;
}

pub struct DigestOutput([u8; 32]);

impl fmt::LowerHex for DigestOutput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for byte in self.0 {
            write!(f, "{byte:02x}")?;
        }
        Ok(())
    }
}

pub struct Sha256 {
    h: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

impl Sha256 {
    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        let delta = [a, b, c, d, e, f, g, h];
        for i in 0..8 {
            self.h[i] = self.h[i].wrapping_add(delta[i]);
        }
    }
}

impl Digest for Sha256 {
    fn new() -> Self {
        Self {
            h: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn update(&mut self, data: impl AsRef<[u8]>) {
        let mut bytes = data.as_ref();
        self.total_len = self.total_len.wrapping_add(bytes.len() as u64);
        if self.buf_len > 0 {
            let take = bytes.len().min(64 - self.buf_len);
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&bytes[..take]);
            self.buf_len += take;
            bytes = &bytes[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
        while bytes.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&bytes[..64]);
            self.compress(&block);
            bytes = &bytes[64..];
        }
        if !bytes.is_empty() {
            self.buf[..bytes.len()].copy_from_slice(bytes);
            self.buf_len = bytes.len();
        }
    }

    fn finalize(mut self) -> DigestOutput {
        let bit_len = self.total_len * 8;
        self.update([0x80u8]);
        let pad_len = if self.buf_len <= 56 {
            56 - self.buf_len
        } else {
            120 - self.buf_len
        };
        for _ in 0..pad_len {
            self.update([0u8]);
        }
        self.update(bit_len.to_be_bytes());
        let mut out = [0u8; 32];
        for (i, word) in self.h.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        DigestOutput(out)
    }
}
"""


def _strip_rust_comments_and_strings_for_braces(source: str) -> list[tuple[str, int, int]]:
    """逐 token 切分 Rust 源码，只保留源码位置以便精确剔除 #[cfg(test)] 块。"""
    tokens: list[tuple[str, int, int]] = []
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        # 行注释
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            end = source.find("\n", i)
            i = n if end == -1 else end + 1
            continue
        # 嵌套块注释
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            depth = 1
            i += 2
            while i < n and depth > 0:
                if source[i] == "/" and i + 1 < n and source[i + 1] == "*":
                    depth += 1
                    i += 2
                elif source[i] == "*" and i + 1 < n and source[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    i += 1
            continue
        # 原始字符串 r#"..."# 或 br#"..."#
        raw_match = re.match(r"b?r(#*)\"", source[i:])
        if raw_match:
            hashes = raw_match.group(1)
            start = i
            i += raw_match.end()
            closing = '"' + hashes
            end = source.find(closing, i)
            i = n if end == -1 else end + len(closing)
            tokens.append(("STR", start, i))
            continue
        # 普通字符串 "..." 或字节串 b"..."
        if ch == '"' or (ch == "b" and i + 1 < n and source[i + 1] == '"'):
            start = i
            i += 2 if ch == "b" else 1
            while i < n:
                if source[i] == "\\":
                    i += 2
                elif source[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            tokens.append(("STR", start, i))
            continue
        # 字符字面量（跳过生命周期 'a）
        if ch == "'":
            char_match = re.match(r"'([^'\\]|\\.)'", source[i:])
            if char_match:
                tokens.append(("CHAR", i, i + char_match.end()))
                i += char_match.end()
                continue
            i += 1
            continue
        if ch in "{};()[]":
            tokens.append((ch, i, i + 1))
            i += 1
            continue
        if ch == "#":
            tokens.append(("#", i, i + 1))
            i += 1
            continue
        ident = re.match(r"[A-Za-z_][A-Za-z0-9_]*", source[i:])
        if ident:
            tokens.append((ident.group(0), i, i + ident.end()))
            i += ident.end()
            continue
        i += 1
    return tokens


def strip_cfg_test_items(source: str) -> str:
    """精确移除 Rust 源码中所有 #[cfg(test)] 修饰的模块、函数或声明，不误删非测试代码。"""
    tokens = _strip_rust_comments_and_strings_for_braces(source)
    remove_ranges: list[tuple[int, int]] = []
    idx = 0
    total = len(tokens)
    while idx < total:
        tok, start, _ = tokens[idx]
        if tok == "#" and idx + 1 < total and tokens[idx + 1][0] == "[":
            # 找到配对的 ']'
            depth = 0
            end_attr = idx + 1
            while end_attr < total:
                if tokens[end_attr][0] == "[":
                    depth += 1
                elif tokens[end_attr][0] == "]":
                    depth -= 1
                    if depth == 0:
                        break
                end_attr += 1
            attr_text = source[start : tokens[end_attr][2]] if end_attr < total else ""
            if re.search(r"\bcfg\s*\(\s*test\s*\)", attr_text):
                # 跳过后续叠放的属性（如 #[allow(...)]）直到被修饰项的 ';' 或 '{ ... }'
                scan = end_attr + 1
                while scan < total:
                    t = tokens[scan][0]
                    if t == "#" and scan + 1 < total and tokens[scan + 1][0] == "[":
                        d = 0
                        scan += 1
                        while scan < total:
                            if tokens[scan][0] == "[":
                                d += 1
                            elif tokens[scan][0] == "]":
                                d -= 1
                                if d == 0:
                                    break
                            scan += 1
                        scan += 1
                        continue
                    if t == ";":
                        remove_ranges.append((start, tokens[scan][2]))
                        idx = scan + 1
                        break
                    if t == "{":
                        brace_depth = 0
                        while scan < total:
                            if tokens[scan][0] == "{":
                                brace_depth += 1
                            elif tokens[scan][0] == "}":
                                brace_depth -= 1
                                if brace_depth == 0:
                                    remove_ranges.append((start, tokens[scan][2]))
                                    idx = scan + 1
                                    break
                            scan += 1
                        break
                    scan += 1
                else:
                    idx = end_attr + 1
                continue
        idx += 1

    if not remove_ranges:
        return source
    out: list[str] = []
    cursor = 0
    for r_start, r_end in remove_ranges:
        if r_start < cursor:
            continue
        out.append(source[cursor:r_start])
        cursor = r_end
    out.append(source[cursor:])
    return "".join(out)


def _find_crate_manifest_dir(rs_file: Path, root: Path) -> Path:
    current = rs_file.parent
    while True:
        if (current / "Cargo.toml").is_file():
            return current
        if current == root or current.parent == current:
            raise AssertionError(f"cannot locate Cargo.toml for {rs_file}")
        current = current.parent


def _extract_balanced_call_args(text: str, open_paren_index: int) -> str:
    depth = 0
    i = open_paren_index
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == '"':
            i += 1
            while i < n:
                if text[i] == "\\":
                    i += 2
                elif text[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_paren_index + 1 : i]
        i += 1
    raise AssertionError("unterminated macro invocation")


def _resolve_include_expr(expr: str, rs_file: Path, root: Path) -> str | None:
    expr = expr.strip()
    direct = re.fullmatch(r'"([^"]+)"', expr)
    if direct:
        resolved = (rs_file.parent / direct.group(1)).resolve()
        return resolved.relative_to(root.resolve()).as_posix()

    concat_match = re.match(r"concat!\s*\(", expr)
    if concat_match:
        inner = _extract_balanced_call_args(expr, concat_match.end() - 1)
        # 宏定义体内部包含 $var 占位符（由宏调用点展开），这里返回 None 交给宏展开阶段处理。
        if "$" in inner:
            return None
        parts: list[str] = []
        manifest_dir = _find_crate_manifest_dir(rs_file, root)
        for piece in re.findall(r'env!\s*\(\s*"CARGO_MANIFEST_DIR"\s*\)|"([^"]*)"', inner):
            if piece == "":
                parts.append(str(manifest_dir))
            else:
                parts.append(piece)
        joined = "".join(parts)
        resolved = (
            Path(joined).resolve()
            if Path(joined).is_absolute()
            else (rs_file.parent / joined).resolve()
        )
        return resolved.relative_to(root.resolve()).as_posix()

    raise AssertionError(
        f"unsupported include_str!/include_bytes! expression in {rs_file}: {expr!r}"
    )


def discover_non_test_embedded_assets(root: Path) -> dict[str, set[str]]:
    """扫描核心 Rust 源码树中的全部非测试 include_str!/include_bytes! 资产（含宏展开）。"""
    scan_roots = (
        "core",
        "runtime",
        "clients/cli",
        "clients/tui",
        "clients/client-core",
        "clients/client-transport",
    )
    discovered: dict[str, set[str]] = {}

    for prefix in scan_roots:
        base = root / prefix
        if not base.exists():
            continue
        for rs_file in sorted(base.rglob("*.rs")):
            rel = rs_file.relative_to(root).as_posix()
            parts = Path(rel).parts
            # 跳过集成测试目录与独立测试模块文件
            if "tests" in parts or rs_file.name == "tests.rs" or rs_file.name.endswith("_tests.rs"):
                continue
            raw_source = rs_file.read_text(encoding="utf-8")
            # 两种匹配都要求同一文件含有完整宏名，无候选时无需逐 token 解析 Rust。
            if "include_str" not in raw_source and "include_bytes" not in raw_source:
                continue
            non_test_source = strip_cfg_test_items(raw_source)

            # 1. 识别并展开包含 include_str!/include_bytes!(concat!("prefix", $arg)) 的本地 macro_rules!
            macro_def_re = re.compile(
                r"macro_rules!\s+(\w+)\s*\{\s*\(\s*\$(\w+)\s*:\s*literal\s*\)\s*=>\s*\{[^{}]*"
                r'include_(?:str|bytes)!\s*\(\s*concat!\s*\(\s*"([^"]+)"\s*,\s*\$\2\s*\)\s*\)'
            )
            for macro_match in macro_def_re.finditer(non_test_source):
                macro_name = macro_match.group(1)
                prefix_literal = macro_match.group(3)
                invoke_re = re.compile(rf'\b{re.escape(macro_name)}!\s*\(\s*"([^"]+)"\s*\)')
                invocations = invoke_re.findall(non_test_source)
                assert invocations, f"macro {macro_name}! in {rel} had no invocations"
                for arg_literal in invocations:
                    resolved = (rs_file.parent / f"{prefix_literal}{arg_literal}").resolve()
                    asset_rel = resolved.relative_to(root.resolve()).as_posix()
                    discovered.setdefault(asset_rel, set()).add(rel)

            # 2. 扫描直接与 concat!(...) 形式的 include_str!/include_bytes!
            for inc_match in re.finditer(r"\binclude_(?:str|bytes)!\s*\(", non_test_source):
                args_str = _extract_balanced_call_args(non_test_source, inc_match.end() - 1)
                asset_rel = _resolve_include_expr(args_str, rs_file, root)
                if asset_rel is not None:
                    discovered.setdefault(asset_rel, set()).add(rel)

    return discovered


def _git_init_and_commit(repo: Path) -> str:
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "core.fsmonitor", "false"], check=True)
    subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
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
            "fixture",
        ],
        check=True,
    )
    return subprocess.check_output(["git", "-C", str(repo), "rev-parse", "HEAD"], text=True).strip()


class TestRustEmbeddedAssetAudit(unittest.TestCase):
    def test_every_non_test_embedded_asset_is_hashed_by_source_input_hash(self):
        discovered = discover_non_test_embedded_assets(ROOT)
        hashed = set(package.source_input_paths(ROOT))

        # 确认扫描器真实覆盖已知宏展开与非宏嵌入资产，防止空通过。
        expected_known = {
            "core/host/assets/builtin-skills/openai-skill-creator/LICENSE.txt",
            "core/host/assets/builtin-skills/openai-skill-creator/SKILL.md",
            "core/host/assets/builtin-skills/openai-skill-creator/agents/openai.yaml",
            "core/host/assets/builtin-skills/openai-skill-creator/references/openai_yaml.md",
            "core/host/assets/builtin-skills/openai-skill-creator/scripts/generate_openai_yaml.py",
            "core/host/assets/builtin-skills/openai-skill-creator/scripts/init_skill.py",
            "core/host/assets/builtin-skills/openai-skill-creator/scripts/quick_validate.py",
            "core/host/assets/builtin-skills/openai-skill-creator.source.json",
            "core/host/assets/desktop-profile.json",
            "schemas/provider-config/definitions.json",
            "upstream/schemas/codex-plugins-0.162.1/methods.json",
            "scripts/install.py",
            "core/engine/src/tools/navigation.py",
            "core/engine/src/tools/environment.py",
            "core/engine/src/tools/program/bootstrap.js",
            "core/engine/src/tools/program/description.md",
            "core/engine/src/tools/verification.py",
            "core/engine/src/task_mode/draft-prompt.txt",
            "core/engine/src/instructions.md",
            "core/engine/src/instructions-compact.md",
            "core/engine/src/agent-instructions.md",
            "core/engine/src/summary-instructions.md",
            "core/host/src/schedule_store/schema.sql",
        }
        missing_known = sorted(expected_known - set(discovered))
        self.assertEqual(
            missing_known, [], f"audit missed expected embedded assets: {missing_known}"
        )
        self.assertIn("Cargo.lock", hashed)

        # 确认 #[cfg(test)] 里的文档断言没有被误识别为生产嵌入资产。
        self.assertNotIn("docs/guides/programmatic-tools.md", discovered)
        self.assertNotIn("docs/guides/programmatic-tools.en.md", discovered)
        # 确认 core/AGENTS.md 不进入编译期输入哈希。
        self.assertNotIn("core/AGENTS.md", hashed)

        for asset_rel, sources in sorted(discovered.items()):
            self.assertTrue(
                (ROOT / asset_rel).is_file(), f"embedded asset missing on disk: {asset_rel}"
            )
            self.assertIn(
                asset_rel,
                hashed,
                f"embedded asset {asset_rel} (from {sorted(sources)}) is NOT hashed by source_input_hash",
            )


class TestBuildRsParityAndGitlessContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory(prefix="areal-buildrs-test-")
        work = Path(cls._tmp.name)
        shim_src = work / "sha2.rs"
        shim_src.write_text(_SHA2_SHIM_RS, encoding="utf-8")
        shim_rlib = work / "libsha2.rlib"
        subprocess.run(
            [
                "rustc",
                "--edition",
                "2024",
                "--crate-type",
                "rlib",
                "--crate-name",
                "sha2",
                str(shim_src),
                "-o",
                str(shim_rlib),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        cls.build_rs_bin = work / "server_build_rs"
        subprocess.run(
            [
                "rustc",
                "--edition",
                "2024",
                "--extern",
                f"sha2={shim_rlib}",
                str(ROOT / "core/server/build.rs"),
                "-o",
                str(cls.build_rs_bin),
            ],
            check=True,
            capture_output=True,
            text=True,
        )

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def _run_build_rs(
        self, manifest_dir: Path, extra_env: dict[str, str] | None = None
    ) -> tuple[dict[str, str], list[str], list[str]]:
        env = {
            key: value
            for key, value in os.environ.items()
            if key not in ("AREAL_SOURCE_INPUT_HASH", "AREAL_BUILD_REVISION", "AREAL_BUILD_DIRTY")
        }
        env["CARGO_MANIFEST_DIR"] = str(manifest_dir)
        if extra_env:
            env.update(extra_env)
        proc = subprocess.run(
            [str(self.build_rs_bin)],
            env=env,
            check=True,
            capture_output=True,
            text=True,
        )
        rustc_env: dict[str, str] = {}
        rerun_paths: list[str] = []
        rerun_envs: list[str] = []
        for line in proc.stdout.splitlines():
            if line.startswith("cargo:rustc-env="):
                k, v = line.removeprefix("cargo:rustc-env=").split("=", 1)
                rustc_env[k] = v
            elif line.startswith("cargo:rerun-if-changed="):
                rerun_paths.append(line.removeprefix("cargo:rerun-if-changed="))
            elif line.startswith("cargo:rerun-if-env-changed="):
                rerun_envs.append(line.removeprefix("cargo:rerun-if-env-changed="))
        return rustc_env, rerun_paths, rerun_envs

    def test_real_repo_parity_and_rerun_if_changed_coverage(self):
        rustc_env, rerun_paths, rerun_envs = self._run_build_rs(ROOT / "core/server")
        py_hash = package.source_input_hash(ROOT)
        self.assertEqual(rustc_env["AREAL_BUILD_INPUT_HASH"], py_hash)
        self.assertNotEqual(py_hash, EMPTY_SHA256)
        self.assertNotEqual(py_hash, package.UNKNOWN_NOGIT_HASH)
        self.assertIn("AREAL_SOURCE_INPUT_HASH", rerun_envs)

        rerun_set = set(rerun_paths)
        for rel in package.source_input_paths(ROOT):
            expected_path = str((ROOT / rel).resolve())
            self.assertTrue(
                str(ROOT / rel) in rerun_set or expected_path in rerun_set,
                f"build.rs did not emit cargo:rerun-if-changed for {rel}",
            )

    def test_synthetic_repo_selection_predicate_parity(self):
        with tempfile.TemporaryDirectory(prefix="areal-parity-", ignore_cleanup_errors=True) as tmp:
            repo = Path(tmp) / "ws"
            files = {
                "Cargo.toml": "[workspace]\n",
                "Cargo.lock": "lock-v1\n",
                "rust-toolchain.toml": '[toolchain]\nchannel = "1.100.0"\n',
                "Makefile": "build:\n\t@true\n",
                ".cargo/config.toml": "[net]\noffline = true\n",
                "schemas/areal-core-v1.json": '{"apiVersion":"v1"}\n',
                "upstream/schemas/codex/methods.json": "{}\n",
                "core/server/Cargo.toml": '[package]\nname = "areal-server"\n',
                "core/server/src/lib.rs": "pub fn x() {}\n",
                "core/engine/src/prompt.md": "hello\n",
                "core/engine/src/tool.py": "print(1)\n",
                "core/engine/src/boot.js": "1\n",
                "core/engine/src/draft.txt": "draft\n",
                "core/host/src/data.json": "{}\n",
                "core/host/src/schedule_store/schema.sql": "CREATE TABLE a (id INTEGER);\n",
                "core/AGENTS.md": "ignored agent doc\n",
                "core/sub/AGENTS.md": "ignored nested agent doc\n",
                "runtime/host-tools/bash.lock.json": '{"version":"5.3.20","minimumMacOSVersion":"15.0"}\n',
                "runtime/AGENTS.md": "ignored runtime agent doc\n",
                "clients/client-transport/clippy.toml": 'msrv = "1.100.0"\n',
                "clients/cli/src/main.rs": "fn main() {}\n",
                "clients/cli/assets/help.txt": "help\n",
                "clients/tui/src/lib.rs": "pub fn t() {}\n",
                "clients/client-core/clippy.toml": 'msrv = "1.100.0"\n',
                "clients/gui/packages/workbench/assets/desktop-profile.json": "{}\n",
                "core/host/assets/builtin-skills/x/agents/openai.yaml": "name: y\n",
                "clients/gui/packages/workbench/assets/builtin-skills/x/agents/openai.yaml": "name: x\n",
                "scripts/install.py": "# install\n",
                "scripts/prepare-runtime-shell.py": "# shell\n",
                "scripts/verification.py": "# verification\n",
                "scripts/core-cache.py": "# cache\n",
                # 非编译期输入，必须被排除
                "README.md": "readme\n",
                "docs/design/architecture.md": "arch\n",
                "clients/gui/renderer/src/app.tsx": "export {}\n",
                "scripts/unrelated.py": "# unrelated\n",
            }
            for rel, content in files.items():
                path = repo / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")
            _git_init_and_commit(repo)

            selected = set(package.source_input_paths(repo))
            for excluded in (
                "core/AGENTS.md",
                "core/sub/AGENTS.md",
                "runtime/AGENTS.md",
                "README.md",
                "docs/design/architecture.md",
                "clients/gui/renderer/src/app.tsx",
                "scripts/unrelated.py",
            ):
                self.assertNotIn(excluded, selected)
            for included in (
                "Cargo.toml",
                "Cargo.lock",
                "rust-toolchain.toml",
                "Makefile",
                ".cargo/config.toml",
                "schemas/areal-core-v1.json",
                "upstream/schemas/codex/methods.json",
                "core/engine/src/prompt.md",
                "core/engine/src/tool.py",
                "core/engine/src/boot.js",
                "core/engine/src/draft.txt",
                "core/host/src/data.json",
                "core/host/src/schedule_store/schema.sql",
                "runtime/host-tools/bash.lock.json",
                "clients/cli/assets/help.txt",
                "clients/client-core/clippy.toml",
                "clients/client-transport/clippy.toml",
                "clients/gui/packages/workbench/assets/desktop-profile.json",
                "core/host/assets/builtin-skills/x/agents/openai.yaml",
                "clients/gui/packages/workbench/assets/builtin-skills/x/agents/openai.yaml",
                "scripts/install.py",
                "scripts/prepare-runtime-shell.py",
                "scripts/verification.py",
                "scripts/core-cache.py",
            ):
                self.assertIn(included, selected)

            rustc_env, rerun_paths, _ = self._run_build_rs(repo / "core/server")
            self.assertEqual(rustc_env["AREAL_BUILD_INPUT_HASH"], package.source_input_hash(repo))
            rerun_rel = {
                Path(p).resolve().relative_to(repo.resolve()).as_posix()
                for p in rerun_paths
                if Path(p).resolve().is_relative_to(repo.resolve()) and ".git" not in Path(p).parts
            }
            self.assertEqual(rerun_rel, selected)

    def test_gitless_docker_context_and_unpacked_cargo_package(self):
        with tempfile.TemporaryDirectory(prefix="areal-nogit-", ignore_cleanup_errors=True) as tmp:
            # 1. 模拟位于父 git 仓库内的去 .git Docker 上下文：绝不向上漫游父仓库 .git。
            outer_git = Path(tmp) / "outer-repo"
            outer_git.mkdir()
            (outer_git / "outer.txt").write_text("outer\n", encoding="utf-8")
            _git_init_and_commit(outer_git)

            docker_ctx = outer_git / "docker-context"
            (docker_ctx / "core/server").mkdir(parents=True)
            (docker_ctx / "Cargo.toml").write_text("[workspace]\n", encoding="utf-8")
            (docker_ctx / "core/server/Cargo.toml").write_text(
                '[package]\nname = "areal-server"\n', encoding="utf-8"
            )

            rustc_env, _, rerun_envs = self._run_build_rs(docker_ctx / "core/server")
            self.assertEqual(rustc_env["AREAL_BUILD_INPUT_HASH"], "unknown-nogit")
            self.assertNotEqual(rustc_env["AREAL_BUILD_INPUT_HASH"], EMPTY_SHA256)
            self.assertEqual(rustc_env["AREAL_BUILD_REVISION"], "unknown")
            self.assertIn("AREAL_SOURCE_INPUT_HASH", rerun_envs)

            # 传入合法 64 位小写 hex 的 AREAL_SOURCE_INPUT_HASH 时采用显式值。
            explicit = "a" * 64
            rustc_env_explicit, _, _ = self._run_build_rs(
                docker_ctx / "core/server", {"AREAL_SOURCE_INPUT_HASH": explicit}
            )
            self.assertEqual(rustc_env_explicit["AREAL_BUILD_INPUT_HASH"], explicit)

            # 非法值退回 unknown-nogit。
            rustc_env_bad, _, _ = self._run_build_rs(
                docker_ctx / "core/server", {"AREAL_SOURCE_INPUT_HASH": "NOT-VALID-HASH"}
            )
            self.assertEqual(rustc_env_bad["AREAL_BUILD_INPUT_HASH"], "unknown-nogit")

            # 2. 模拟拆包后的 cargo package (target/package/areal-server-0.1.0)：不漫游父目录。
            unpacked = outer_git / "target/package/areal-server-0.1.0"
            unpacked.mkdir(parents=True)
            (unpacked / "Cargo.toml").write_text(
                '[package]\nname = "areal-server"\n', encoding="utf-8"
            )
            rustc_env_pkg, _, _ = self._run_build_rs(unpacked)
            self.assertEqual(rustc_env_pkg["AREAL_BUILD_INPUT_HASH"], "unknown-nogit")
            self.assertEqual(rustc_env_pkg["AREAL_BUILD_REVISION"], "unknown")

            # 3. package.py::source_input_hash 在无 git 目录同样返回 unknown-nogit 或显式 AREAL_SOURCE_INPUT_HASH。
            plain_nogit = Path(tmp) / "plain-nogit"
            plain_nogit.mkdir()
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("AREAL_SOURCE_INPUT_HASH", None)
                self.assertEqual(package.source_input_hash(plain_nogit), "unknown-nogit")
            with patch.dict(os.environ, {"AREAL_SOURCE_INPUT_HASH": explicit}, clear=False):
                self.assertEqual(package.source_input_hash(plain_nogit), explicit)


class CoreCacheFixtureBase(unittest.TestCase):
    def _create_fixture_repo(self, name: str = "repo") -> tuple[Path, str]:
        repo = Path(self.temp.name) / name
        files = {
            "Cargo.toml": "[workspace]\n",
            "Cargo.lock": "lock = 1\n",
            "rust-toolchain.toml": '[toolchain]\nchannel = "1.100.0"\n',
            "Makefile": "build:\n\t@true\n",
            "schemas/areal-core-v1.json": '{"apiVersion":"areal.core.v1"}\n',
            "runtime/host-tools/bash.lock.json": json.dumps(
                {"version": "5.3.20", "minimumMacOSVersion": "15.0"}
            )
            + "\n",
            "clients/gui/packages/workbench/assets/desktop-profile.json": '{"profiles":[]}\n',
            "core/host/src/schedule_store/schema.sql": "CREATE TABLE a (id INTEGER);\n",
            "scripts/install.py": "# install fixture\n",
            "scripts/prepare-runtime-shell.py": "# shell builder fixture\n",
            "scripts/verification.py": "# verification fixture\n",
            "scripts/core-cache.py": "# core-cache fixture\n",
        }
        for rel, content in files.items():
            path = repo / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
        rev = _git_init_and_commit(repo)
        return repo, rev

    def _populate_target_debug(
        self,
        repo: Path,
        target_os: str,
        target_arch: str,
        *,
        input_hash: str | None = None,
        include_reaper: bool = True,
    ) -> Path:
        target_dir = repo / "target/debug"
        target_dir.mkdir(parents=True, exist_ok=True)
        expected_hash = input_hash if input_hash is not None else package.source_input_hash(repo)
        bins = ["areal", "areal-runtime", "areal-runtime-fs"]
        if target_os == "macOS":
            bins.append("areal-browser-worker")
        if include_reaper:
            bins.append("areal-runtime-reaper")
        for binary in bins:
            path = target_dir / binary
            if binary == "areal":
                payload = json.dumps(
                    {
                        "sourceRevision": core_cache.git_head_revision(repo),
                        "workingTree": "false",
                        "inputHash": expected_hash,
                        "apiVersion": "areal.core.v1",
                        "stateVersion": 1,
                    }
                )
                path.write_text(f"#!{sys.executable}\nprint({payload!r})\n", encoding="utf-8")
            else:
                path.write_text(f"#!/bin/sh\necho {binary}\n", encoding="utf-8")
            path.chmod(0o755)

        if target_os == "macOS":
            shells = target_dir / "shells"
            shells.mkdir(parents=True, exist_ok=True)
            for name in ("bash", "sh"):
                (shells / name).write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                (shells / name).chmod(0o755)
            (shells / "COPYING").write_text("GPL-3.0-or-later fixture\n", encoding="utf-8")
            (shells / "corresponding-source.tar.gz").write_bytes(b"fixture-bash-source")
            lock = repo / "runtime/host-tools/bash.lock.json"
            lock_data = json.loads(lock.read_text(encoding="utf-8"))
            (shells / "build.json").write_text(
                json.dumps(
                    {
                        "lockSha256": core_cache.file_sha256(lock),
                        "builderSha256": core_cache.file_sha256(
                            repo / "scripts/prepare-runtime-shell.py"
                        ),
                        "version": lock_data["version"],
                        "minimumMacOSVersion": lock_data["minimumMacOSVersion"],
                        "license": "GPL-3.0-or-later",
                        "binarySha256": core_cache.file_sha256(shells / "bash"),
                        "sourceSha256": core_cache.file_sha256(
                            shells / "corresponding-source.tar.gz"
                        ),
                    }
                )
                + "\n",
                encoding="utf-8",
            )

        vb_names = core_cache._VERIFICATION_RECEIPT_FILES[(target_os, target_arch)]
        vb = {
            "schemaVersion": 1,
            "sourceRoot": str(repo),
            "sourceRevision": core_cache.git_head_revision(repo),
            "inputHash": expected_hash,
            "files": {
                rel: core_cache.file_sha256(target_dir / rel)
                for rel in vb_names
                if (target_dir / rel).is_file()
            },
        }
        (target_dir / "verification-build.json").write_text(
            json.dumps(vb, indent=2) + "\n", encoding="utf-8"
        )
        return target_dir

    def _clean_env(self) -> dict[str, str]:
        env = dict(os.environ)
        for key in (
            "AREAL_DEFAULT_BOT_GATEWAY_URL",
            "AREAL_VERIFICATION_PLAN_HASH",
            "AREAL_VERIFICATION_CI_RUN_ID",
            "GITHUB_RUN_ID",
            "GITHUB_RUN_ATTEMPT",
            "RUSTFLAGS",
            "CARGO_ENCODED_RUSTFLAGS",
            "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS",
            "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER",
            "CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS",
            "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER",
        ):
            env.pop(key, None)
        return env

    def _mock_rustc(self, target_triple: str, channel: str = "1.100.0"):
        return {
            "rustcVersion": f"rustc {channel} (fixture 2026-03-02)",
            "rustcChannel": channel,
            "rustcHost": target_triple,
        }


class TestCrossOsDeterminismAndSensitivity(CoreCacheFixtureBase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(
            prefix="areal-core-cache-det-", ignore_cleanup_errors=True
        )
        self.addCleanup(self.temp.cleanup)

    def test_cross_os_key_determinism_independent_of_host_env(self):
        repo, _ = self._create_fixture_repo()
        with (
            patch.object(platform, "system", return_value="Linux"),
            patch.object(platform, "machine", return_value="x86_64"),
            patch.dict(
                os.environ,
                {"RUSTFLAGS": "-C opt-level=3", "CARGO_ENCODED_RUSTFLAGS": "foo"},
                clear=False,
            ),
        ):
            linux_from_linux = core_cache.compute_target_cache_key(repo, "Linux", "X64")
            darwin_from_linux = core_cache.compute_target_cache_key(repo, "macOS", "ARM64")

        with (
            patch.object(platform, "system", return_value="Darwin"),
            patch.object(platform, "machine", return_value="arm64"),
            patch.dict(os.environ, {"RUSTFLAGS": "", "CARGO_ENCODED_RUSTFLAGS": ""}, clear=False),
        ):
            linux_from_darwin = core_cache.compute_target_cache_key(repo, "Linux", "X64")
            darwin_from_darwin = core_cache.compute_target_cache_key(repo, "macOS", "ARM64")

        self.assertEqual(linux_from_linux["targetCacheKey"], linux_from_darwin["targetCacheKey"])
        self.assertEqual(darwin_from_linux["targetCacheKey"], darwin_from_darwin["targetCacheKey"])
        self.assertNotEqual(
            linux_from_linux["targetCacheKey"], darwin_from_darwin["targetCacheKey"]
        )
        self.assertTrue(
            linux_from_linux["targetCacheKey"].startswith("core-prebuilt-v2-Linux-X64-")
        )
        self.assertTrue(
            darwin_from_darwin["targetCacheKey"].startswith("core-prebuilt-v1-macOS-ARM64-")
        )
        self.assertEqual(linux_from_linux["profile"]["linker"], "clang")
        self.assertEqual(
            linux_from_linux["profile"]["targetRustflags"], "-C link-arg=-fuse-ld=mold"
        )

    def test_key_changes_when_compile_or_recipe_inputs_change(self):
        repo, _ = self._create_fixture_repo()
        baseline_linux = core_cache.compute_target_cache_key(repo, "Linux", "X64")["targetCacheKey"]
        baseline_macos = core_cache.compute_target_cache_key(repo, "macOS", "ARM64")[
            "targetCacheKey"
        ]

        mutations = [
            ("Makefile", "build:\n\techo changed\n"),
            ("rust-toolchain.toml", '[toolchain]\nchannel = "1.95.0"\n'),
            (".cargo/config.toml", "[build]\njobs = 2\n"),
            (
                "runtime/host-tools/bash.lock.json",
                json.dumps({"version": "5.3.21", "minimumMacOSVersion": "15.1"}) + "\n",
            ),
            (
                "clients/gui/packages/workbench/assets/desktop-profile.json",
                '{"profiles":[{"id":"p1"}]}\n',
            ),
            ("scripts/verification.py", "# changed verification\n"),
            ("scripts/core-cache.py", "# changed core-cache\n"),
            ("core/host/src/schedule_store/schema.sql", "CREATE TABLE b (id INTEGER);\n"),
        ]
        for rel, new_content in mutations:
            path = repo / rel
            existed = path.exists()
            original = path.read_text(encoding="utf-8") if existed else None
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(new_content, encoding="utf-8")
            try:
                mutated_linux = core_cache.compute_target_cache_key(repo, "Linux", "X64")[
                    "targetCacheKey"
                ]
                mutated_macos = core_cache.compute_target_cache_key(repo, "macOS", "ARM64")[
                    "targetCacheKey"
                ]
                self.assertNotEqual(
                    baseline_linux, mutated_linux, f"Linux key ignored change to {rel}"
                )
                self.assertNotEqual(
                    baseline_macos, mutated_macos, f"macOS key ignored change to {rel}"
                )
            finally:
                if existed:
                    assert original is not None
                    path.write_text(original, encoding="utf-8")
                else:
                    path.unlink()

    def test_bot_gateway_url_policy_rejects_set_and_empty_string(self):
        repo, _ = self._create_fixture_repo()
        self._populate_target_debug(repo, "Linux", "X64")
        out_dir = Path(self.temp.name) / "cache"
        for bad_value in ("https://gateway.example.invalid", ""):
            env = self._clean_env()
            env["AREAL_DEFAULT_BOT_GATEWAY_URL"] = bad_value
            with self.assertRaisesRegex(ValueError, "AREAL_DEFAULT_BOT_GATEWAY_URL"):
                core_cache.pack(repo, "Linux", "X64", out_dir, env=env)
            with self.assertRaisesRegex(ValueError, "AREAL_DEFAULT_BOT_GATEWAY_URL"):
                core_cache.verify(repo, "Linux", "X64", out_dir, env=env)
            with self.assertRaisesRegex(ValueError, "AREAL_DEFAULT_BOT_GATEWAY_URL"):
                core_cache.restore_or_build(repo, "Linux", "X64", cache_dir=out_dir, env=env)


class TestPackVerifyRestoreAndFailClosed(CoreCacheFixtureBase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(
            prefix="areal-core-cache-flow-", ignore_cleanup_errors=True
        )
        self.addCleanup(self.temp.cleanup)

    def test_linux_and_macos_pack_verify_roundtrip_and_provenance(self):
        real_run = subprocess.run
        for target_os, target_arch, triple in (
            ("Linux", "X64", "x86_64-unknown-linux-gnu"),
            ("macOS", "ARM64", "aarch64-apple-darwin"),
        ):
            with self.subTest(target=f"{target_os}/{target_arch}"):
                repo, built_rev = self._create_fixture_repo(f"repo-{target_os}")
                target_dir = self._populate_target_debug(repo, target_os, target_arch)
                cache_dir = Path(self.temp.name) / f"cache-{target_os}"
                manifest_out = Path(self.temp.name) / f"manifest-{target_os}.json"
                env = self._clean_env()
                if target_os == "Linux":
                    env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER"] = "clang"
                    env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS"] = (
                        "-C link-arg=-fuse-ld=mold"
                    )
                codesign_calls: list[list[str]] = []

                def fake_run(cmd, **kwargs):
                    if isinstance(cmd, list) and cmd[:3] == [
                        "/usr/bin/codesign",
                        "--verify",
                        "--strict",
                    ]:
                        codesign_calls.append(cmd)
                        return subprocess.CompletedProcess(cmd, 0, "", "")
                    return real_run(cmd, **kwargs)

                with (
                    patch.object(
                        core_cache, "observe_rustc", return_value=self._mock_rustc(triple)
                    ),
                    patch.object(
                        core_cache,
                        "observe_macos_sdk",
                        return_value="15.2" if target_os == "macOS" else None,
                    ),
                    patch.object(core_cache.subprocess, "run", side_effect=fake_run),
                ):
                    receipt = core_cache.pack(repo, target_os, target_arch, cache_dir, env=env)
                    self.assertIn("areal-runtime-reaper", receipt["files"])
                    if target_os == "macOS":
                        self.assertEqual(len(codesign_calls), 7)
                        self.assertTrue(
                            any("areal-browser-worker" in call[-1] for call in codesign_calls)
                        )
                        codesign_calls.clear()

                    # 制造一个不改动 Core 输入的新提交（例如 docs 改动），验证 cachedFromRevision 与 sourceRevision 分离。
                    (repo / "README.md").write_text("docs change only\n", encoding="utf-8")
                    subprocess.run(["git", "-C", str(repo), "add", "README.md"], check=True)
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
                            "-qm",
                            "docs only",
                        ],
                        check=True,
                    )
                    new_rev = core_cache.git_head_revision(repo)
                    self.assertNotEqual(new_rev, built_rev)

                    core_cache.wipe_core_outputs(target_dir)
                    self.assertFalse((target_dir / "areal").exists())

                    result = core_cache.verify(
                        repo,
                        target_os,
                        target_arch,
                        cache_dir,
                        manifest_out=manifest_out,
                        plan_hash="plan-hash-123",
                        ci_run_id="998877",
                        env=env,
                    )
                    self.assertTrue(result["passed"])
                    self.assertTrue(result["cacheHit"])
                    self.assertEqual(result["sourceRevision"], new_rev)
                    self.assertEqual(result["cachedFromRevision"], built_rev)
                    self.assertTrue((target_dir / "areal-runtime-reaper").is_file())
                    self.assertTrue(os.access(target_dir / "areal-runtime-reaper", os.X_OK))
                    if target_os == "macOS":
                        self.assertEqual(len(codesign_calls), 7)
                        self.assertTrue(
                            any("areal-browser-worker" in call[-1] for call in codesign_calls)
                        )
                        self.assertTrue(
                            any("areal-runtime-reaper" in call[-1] for call in codesign_calls)
                        )

                    manifest = json.loads(manifest_out.read_text(encoding="utf-8"))
                    self.assertEqual(manifest["coreSource"], "cache")
                    self.assertEqual(manifest["planHash"], "plan-hash-123")
                    self.assertEqual(manifest["ciRunId"], "998877")
                    self.assertEqual(manifest["sourceRevision"], new_rev)
                    self.assertEqual(manifest["cachedFromRevision"], built_rev)

    def test_fail_closed_verification_wipes_target_debug(self):
        repo, _ = self._create_fixture_repo("fail-closed")
        target_dir = self._populate_target_debug(repo, "macOS", "ARM64")
        cache_dir = Path(self.temp.name) / "cache-mac"
        env = self._clean_env()

        real_run = subprocess.run

        def ok_codesign(cmd, **kwargs):
            if isinstance(cmd, list) and cmd[:3] == ["/usr/bin/codesign", "--verify", "--strict"]:
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return real_run(cmd, **kwargs)

        with (
            patch.object(
                core_cache, "observe_rustc", return_value=self._mock_rustc("aarch64-apple-darwin")
            ),
            patch.object(core_cache, "observe_macos_sdk", return_value="15.2"),
            patch.object(core_cache.subprocess, "run", side_effect=ok_codesign),
        ):
            core_cache.pack(repo, "macOS", "ARM64", cache_dir, env=env)
            archive_orig = (cache_dir / core_cache.ARCHIVE_NAME).read_bytes()
            receipt_orig = (cache_dir / core_cache.RECEIPT_NAME).read_text(encoding="utf-8")

            def assert_fails_and_wipes(expected_pattern: str):
                # 预先放置陈旧文件，确认失败时必被清理。
                (target_dir / "areal").write_text("stale", encoding="utf-8")
                (target_dir / "areal-runtime-reaper").write_text("stale", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, expected_pattern):
                    core_cache.verify(repo, "macOS", "ARM64", cache_dir, env=env)
                self.assertFalse((target_dir / "areal").exists())
                self.assertFalse((target_dir / "areal-runtime-reaper").exists())
                self.assertFalse((target_dir / "verification-build.json").exists())
                self.assertFalse((target_dir / "shells").exists())

            # 1. 损坏 tarball SHA-256
            (cache_dir / core_cache.ARCHIVE_NAME).write_bytes(archive_orig + b"corrupt")
            assert_fails_and_wipes("archive SHA-256 mismatch")
            (cache_dir / core_cache.ARCHIVE_NAME).write_bytes(archive_orig)

            # 2. 篡改归档内二进制字节（即使同步更新 archiveSha256，也必须被文件 SHA-256 拦截）
            mutated_tar = Path(self.temp.name) / "mutated.tar.gz"
            with (
                tarfile.open(fileobj=io.BytesIO(archive_orig), mode="r:gz") as src,
                tarfile.open(mutated_tar, "w:gz") as dst,
            ):
                for member in src.getmembers():
                    data = src.extractfile(member).read() if member.isfile() else b""
                    if member.name == "areal-runtime-reaper":
                        data = data + b"# mutated\n"
                        member.size = len(data)
                    dst.addfile(member, io.BytesIO(data) if member.isfile() else None)
            (cache_dir / core_cache.ARCHIVE_NAME).write_bytes(mutated_tar.read_bytes())
            receipt = json.loads(receipt_orig)
            receipt["archiveSha256"] = core_cache.file_sha256(cache_dir / core_cache.ARCHIVE_NAME)
            (cache_dir / core_cache.RECEIPT_NAME).write_text(json.dumps(receipt), encoding="utf-8")
            assert_fails_and_wipes("extracted file SHA-256 mismatch: areal-runtime-reaper")

            # 3. 缺失 Darwin areal-runtime-reaper
            receipt = json.loads(receipt_orig)
            del receipt["files"]["areal-runtime-reaper"]
            (cache_dir / core_cache.ARCHIVE_NAME).write_bytes(archive_orig)
            (cache_dir / core_cache.RECEIPT_NAME).write_text(json.dumps(receipt), encoding="utf-8")
            assert_fails_and_wipes("receipt file inventory")

            # 4. effectiveRustflags / effectiveLinker 不匹配
            for field, bad_val in (
                ("effectiveRustflags", "-C link-arg=-fuse-ld=mold"),
                ("effectiveLinker", "clang"),
            ):
                receipt = json.loads(receipt_orig)
                receipt[field] = bad_val
                (cache_dir / core_cache.RECEIPT_NAME).write_text(
                    json.dumps(receipt), encoding="utf-8"
                )
                assert_fails_and_wipes(f"receipt {field} mismatch")

            # 5. 路径穿越与软链 tar 成员
            for mode, pattern in (
                ("traversal", "unsafe tar member"),
                ("symlink", "unsafe tar member type"),
            ):
                evil_tar = cache_dir / core_cache.ARCHIVE_NAME
                with tarfile.open(evil_tar, "w:gz") as dst:
                    info = tarfile.TarInfo("../escaped" if mode == "traversal" else "areal")
                    if mode == "symlink":
                        info.type = tarfile.SYMTYPE
                        info.linkname = "/etc/passwd"
                        dst.addfile(info)
                    else:
                        payload = b"evil"
                        info.size = len(payload)
                        dst.addfile(info, io.BytesIO(payload))
                receipt = json.loads(receipt_orig)
                receipt["archiveSha256"] = core_cache.file_sha256(evil_tar)
                (cache_dir / core_cache.RECEIPT_NAME).write_text(
                    json.dumps(receipt), encoding="utf-8"
                )
                assert_fails_and_wipes(pattern)
                self.assertFalse((target_dir.parent / "escaped").exists())

    def test_pack_refuses_missing_darwin_reaper_and_unknown_nogit(self):
        repo, _ = self._create_fixture_repo("pack-reject")
        env = self._clean_env()
        out_dir = Path(self.temp.name) / "pack-out"

        # 缺失 Darwin areal-runtime-reaper 必须拒绝打包
        self._populate_target_debug(repo, "macOS", "ARM64", include_reaper=False)
        with (
            patch.object(
                core_cache, "observe_rustc", return_value=self._mock_rustc("aarch64-apple-darwin")
            ),
            self.assertRaisesRegex(
                ValueError, "missing required core artifact: areal-runtime-reaper"
            ),
        ):
            core_cache.pack(repo, "macOS", "ARM64", out_dir, env=env)

        # areal build-info 返回 unknown-nogit 必须拒绝打包
        linux_env = dict(env)
        linux_env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER"] = "clang"
        linux_env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS"] = "-C link-arg=-fuse-ld=mold"
        core_cache.wipe_core_outputs(repo / "target/debug")
        self._populate_target_debug(repo, "Linux", "X64", input_hash="unknown-nogit")
        # 让 verification-build.json 看起来匹配真实 hash，专门测试 areal build-info 拦截
        real_hash = package.source_input_hash(repo)
        vb_path = repo / "target/debug/verification-build.json"
        vb = json.loads(vb_path.read_text(encoding="utf-8"))
        vb["inputHash"] = real_hash
        vb_path.write_text(json.dumps(vb), encoding="utf-8")
        with (
            patch.object(
                core_cache,
                "observe_rustc",
                return_value=self._mock_rustc("x86_64-unknown-linux-gnu"),
            ),
            self.assertRaisesRegex(ValueError, "unknown-nogit"),
        ):
            core_cache.pack(repo, "Linux", "X64", out_dir, env=linux_env)

        # Linux v2 配方缺少 clang/mold 标志时 pack 必须 fail-closed
        with (
            patch.object(
                core_cache,
                "observe_rustc",
                return_value=self._mock_rustc("x86_64-unknown-linux-gnu"),
            ),
            self.assertRaisesRegex(ValueError, "effective RUSTFLAGS mismatch"),
        ):
            core_cache.pack(repo, "Linux", "X64", out_dir, env=env)

        # 无 .git 目录本身必须拒绝计算缓存键与打包
        nogit_repo = Path(self.temp.name) / "nogit-pack"
        shutil.copytree(repo, nogit_repo, ignore=shutil.ignore_patterns(".git", "target"))
        with self.assertRaisesRegex(ValueError, "unknown-nogit"):
            core_cache.pack(nogit_repo, "Linux", "X64", out_dir, env=linux_env)

    def test_restore_or_build_hit_skips_make_build_and_miss_enforces_canonical_env(self):
        repo, rev = self._create_fixture_repo("restore-or-build")
        cache_dir = Path(self.temp.name) / "rob-cache"
        pack_out = Path(self.temp.name) / "rob-pack-out"
        manifest_miss = Path(self.temp.name) / "manifest-miss.json"
        manifest_hit = Path(self.temp.name) / "manifest-hit.json"

        # 构造带噪声 RUSTFLAGS 的宿主环境（未设 AREAL_DEFAULT_BOT_GATEWAY_URL），验证 fallback 子进程强制采用规范配方。
        noisy_env = self._clean_env()
        noisy_env["RUSTFLAGS"] = "-C opt-level=3"
        noisy_env["CARGO_PROFILE_DEV_DEBUG"] = "2"
        noisy_env["CARGO_INCREMENTAL"] = "1"
        observed_build_envs: list[dict[str, str]] = []

        real_run = subprocess.run

        def fake_subprocess_run(cmd, **kwargs):
            if cmd == ["make", "build"]:
                observed_build_envs.append(dict(kwargs["env"]))
                self._populate_target_debug(repo, "Linux", "X64")
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return real_run(cmd, **kwargs)

        with (
            patch.object(
                core_cache,
                "observe_rustc",
                return_value=self._mock_rustc("x86_64-unknown-linux-gnu"),
            ),
            patch.object(core_cache.subprocess, "run", side_effect=fake_subprocess_run),
        ):
            # 1. Cache miss: 走 make build、强制规范子进程 env、输出 manifest(cachedFromRevision=None) 并打包到 pack_out
            miss_res = core_cache.restore_or_build(
                repo,
                "Linux",
                "X64",
                cache_dir=cache_dir,
                manifest_out=manifest_miss,
                pack_out=pack_out,
                plan_hash="plan-miss",
                ci_run_id="101",
                env=noisy_env,
            )
            self.assertFalse(miss_res["cacheHit"])
            self.assertEqual(miss_res["coreSource"], "fresh-build")
            self.assertIsNone(miss_res["cachedFromRevision"])
            self.assertTrue(miss_res["packed"])
            self.assertEqual(len(observed_build_envs), 1)
            build_env = observed_build_envs[0]
            self.assertEqual(build_env["CARGO_PROFILE_DEV_DEBUG"], "0")
            self.assertEqual(build_env["CARGO_INCREMENTAL"], "0")
            self.assertEqual(build_env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER"], "clang")
            self.assertEqual(
                build_env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS"],
                "-C link-arg=-fuse-ld=mold",
            )
            self.assertNotIn("RUSTFLAGS", build_env)
            self.assertNotIn("CARGO_ENCODED_RUSTFLAGS", build_env)
            self.assertNotIn("AREAL_DEFAULT_BOT_GATEWAY_URL", build_env)

            miss_manifest = json.loads(manifest_miss.read_text(encoding="utf-8"))
            self.assertEqual(miss_manifest["coreSource"], "fresh-build")
            self.assertIsNone(miss_manifest["cachedFromRevision"])
            self.assertEqual(miss_manifest["sourceRevision"], rev)

            # 2. Cache hit: 使用刚打包好的 pack_out，验证完全跳过 make build！
            core_cache.wipe_core_outputs(repo / "target/debug")
            hit_res = core_cache.restore_or_build(
                repo,
                "Linux",
                "X64",
                cache_dir=pack_out,
                manifest_out=manifest_hit,
                plan_hash="plan-hit",
                ci_run_id="102",
                env=noisy_env,
            )
            self.assertTrue(hit_res["cacheHit"])
            self.assertEqual(hit_res["coreSource"], "cache")
            self.assertEqual(hit_res["cachedFromRevision"], rev)
            # make build 次数仍为 1，命中缓存时没有重跑 make build。
            self.assertEqual(len(observed_build_envs), 1)
            self.assertTrue((repo / "target/debug/areal").is_file())
            self.assertTrue(stat.S_IMODE((repo / "target/debug/areal").stat().st_mode) & 0o111)

            hit_manifest = json.loads(manifest_hit.read_text(encoding="utf-8"))
            self.assertEqual(hit_manifest["coreSource"], "cache")
            self.assertEqual(hit_manifest["cachedFromRevision"], rev)
            self.assertEqual(hit_manifest["planHash"], "plan-hit")

    def test_darwin_core_artifact_finalization_cache_hit_distinct_revision_and_fail_closed_tamper(
        self,
    ):
        repo, rev_old = self._create_fixture_repo("darwin-artifact-flow")
        env = self._clean_env()

        # 先在旧提交 rev_old 上构建并打包 macOS prebuilt 缓存
        self._populate_target_debug(repo, "macOS", "ARM64")
        cached_prebuilt_dir = Path(self.temp.name) / "darwin-prebuilt-cache"
        real_run = subprocess.run
        with (
            patch.object(
                core_cache,
                "observe_rustc",
                return_value=self._mock_rustc("aarch64-apple-darwin"),
            ),
            patch.object(core_cache, "private_shell_info", return_value={"ok": True}),
            patch.object(
                core_cache.subprocess,
                "run",
                side_effect=lambda cmd, **kwargs: (
                    subprocess.CompletedProcess(cmd, 0, "", "")
                    if cmd[:2] == ["/usr/bin/codesign", "--verify"]
                    else real_run(cmd, **kwargs)
                ),
            ),
        ):
            core_cache.pack(repo, "macOS", "ARM64", cached_prebuilt_dir, env=env)

        # 创建一个仅改文档的新提交 rev_new（不改变 Core source_input_hash，因此缓存键相同但 revision 不同！）
        (repo / "README.md").write_text("docs-only change\n", encoding="utf-8")
        subprocess.run(["git", "add", "README.md"], cwd=repo, check=True)
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "-qm",
                "docs bump",
            ],
            cwd=repo,
            check=True,
        )
        rev_new = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
        self.assertNotEqual(rev_old, rev_new)

        manifest_path = repo / "target/ci/gui/macos-core-manifest.json"
        archive_path = repo / "target/ci/gui/macos-core-build.tar.gz"
        pack_out = repo / "target/ci/core-prebuilt-pack"
        make_build_calls = []

        def mock_darwin_run(cmd, **kwargs):
            if cmd[:2] == ["/usr/bin/codesign", "--verify"]:
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if cmd == ["make", "build"]:
                make_build_calls.append(cmd)
                self._populate_target_debug(repo, "macOS", "ARM64")
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return real_run(cmd, **kwargs)

        core_cache.wipe_core_outputs(repo / "target/debug")
        with (
            patch.object(
                core_cache,
                "observe_rustc",
                return_value=self._mock_rustc("aarch64-apple-darwin"),
            ),
            patch.object(core_cache, "private_shell_info", return_value={"ok": True}),
            patch.object(core_cache.subprocess, "run", side_effect=mock_darwin_run),
        ):
            # 1. 命中缓存：跳过 make build，且 manifest 区分当前 rev_new 与 cachedFromRevision=rev_old
            hit = core_cache.restore_or_build(
                repo,
                "macOS",
                "ARM64",
                cache_dir=cached_prebuilt_dir,
                manifest_out=manifest_path,
                pack_out=pack_out,
                env={
                    **env,
                    "AREAL_VERIFICATION_PLAN_HASH": "plan-darwin-1",
                    "GITHUB_RUN_ID": "777",
                },
            )
            self.assertTrue(hit["cacheHit"])
            self.assertEqual(make_build_calls, [])
            self.assertEqual(hit["sourceRevision"], rev_new)
            self.assertEqual(hit["cachedFromRevision"], rev_old)

            report_file = repo / "target/ci/checks/gui-build/report.json"
            report_file.parent.mkdir(parents=True, exist_ok=True)
            report_file.write_text('{"status":"passed"}\n', encoding="utf-8")

            finalized = core_cache.finalize_core_artifact(
                repo,
                "macOS",
                "ARM64",
                manifest_in=manifest_path,
                manifest_out=manifest_path,
                archive_out=archive_path,
                report_path=report_file,
                pack_dir=pack_out,
                plan_hash="plan-darwin-1",
                ci_run_id="777",
                env=env,
            )
            self.assertFalse(finalized["packedReady"])
            self.assertEqual(finalized["coreSource"], "cache")
            self.assertEqual(finalized["cachedFromRevision"], rev_old)
            self.assertIn("target/debug/areal-runtime-reaper", finalized["manifest"]["members"])
            self.assertIn("target/debug/areal-browser-worker", finalized["manifest"]["members"])
            self.assertIn("target/debug/shells/bash", finalized["manifest"]["members"])

        # 2. 消费端验证 macos-core-manifest.json 与归档并解包
        core_cache.wipe_core_outputs(repo / "target/debug")
        self.assertFalse((repo / "target/debug/areal-browser-worker").exists())
        verified = core_cache.verify_core_artifact(
            repo,
            "macOS",
            "ARM64",
            manifest_path=manifest_path,
            archive_path=archive_path,
            expected_manifest_sha256=finalized["manifestSha256"],
            expected_plan_hash="plan-darwin-1",
            expected_ci_run_id="777",
        )
        self.assertTrue(verified["passed"])
        self.assertEqual(verified["cachedFromRevision"], rev_old)
        self.assertTrue((repo / "target/debug/areal-runtime-reaper").is_file())
        self.assertTrue(os.access(repo / "target/debug/areal-runtime-reaper", os.X_OK))
        self.assertTrue(os.access(repo / "target/debug/areal-browser-worker", os.X_OK))

        # 3. 篡改 macos-core-manifest.json 必须被 expected_manifest_sha256 拒绝
        bad_manifest = Path(self.temp.name) / "tampered-macos-core-manifest.json"
        bad_manifest.write_text(manifest_path.read_text(encoding="utf-8") + " ", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "core manifest SHA-256 mismatch"):
            core_cache.verify_core_artifact(
                repo,
                "macOS",
                "ARM64",
                manifest_path=bad_manifest,
                archive_path=archive_path,
                expected_manifest_sha256=finalized["manifestSha256"],
                expected_plan_hash="plan-darwin-1",
                expected_ci_run_id="777",
            )

        # 4. 缓存缺失 Darwin areal-runtime-reaper 或二进制损坏时 fail-closed 并回退 make build
        broken_cache = Path(self.temp.name) / "broken-darwin-cache"
        shutil.copytree(cached_prebuilt_dir, broken_cache)
        broken_receipt_path = broken_cache / core_cache.RECEIPT_NAME
        broken_receipt = json.loads(broken_receipt_path.read_text(encoding="utf-8"))
        del broken_receipt["files"]["areal-runtime-reaper"]
        broken_receipt_path.write_text(
            json.dumps(broken_receipt, indent=2) + "\n", encoding="utf-8"
        )

        sync_cache_dir = repo / "target/ci/core-prebuilt-sync"
        with (
            patch.object(
                core_cache,
                "observe_rustc",
                return_value=self._mock_rustc("aarch64-apple-darwin"),
            ),
            patch.object(core_cache, "private_shell_info", return_value={"ok": True}),
            patch.object(core_cache.subprocess, "run", side_effect=mock_darwin_run),
        ):
            rebuilt = core_cache.restore_or_build(
                repo,
                "macOS",
                "ARM64",
                cache_dir=broken_cache,
                manifest_out=manifest_path,
                pack_out=pack_out,
                plan_hash="plan-darwin-2",
                ci_run_id="778",
                env=env,
            )
            self.assertFalse(rebuilt["cacheHit"])
            self.assertEqual(rebuilt["coreSource"], "fresh-build")
            self.assertIsNone(rebuilt["cachedFromRevision"])
            self.assertEqual(len(make_build_calls), 1)

            finalized_rebuilt = core_cache.finalize_core_artifact(
                repo,
                "macOS",
                "ARM64",
                manifest_in=manifest_path,
                manifest_out=manifest_path,
                archive_out=archive_path,
                report_path=report_file,
                pack_dir=pack_out,
                sync_cache_dir=sync_cache_dir,
                plan_hash="plan-darwin-2",
                ci_run_id="778",
                env=env,
            )
            self.assertTrue(finalized_rebuilt["packedReady"])
            self.assertTrue((sync_cache_dir / core_cache.RECEIPT_NAME).is_file())
            self.assertTrue((sync_cache_dir / core_cache.ARCHIVE_NAME).is_file())

    def test_finalize_core_artifact_supports_multiple_reports_for_shared_verify_and_gui_core(self):
        repo, _ = self._create_fixture_repo()
        self._populate_target_debug(repo, "Linux", "X64")
        env = core_cache.build_subprocess_env(
            core_cache.resolved_profile(repo, "Linux", "X64"),
            {"PATH": os.environ.get("PATH", "")},
        )
        manifest_path = repo / "target/ci/linux-core-manifest.json"
        archive_path = repo / "target/ci/linux-core-build.tar.gz"
        pack_dir = repo / "target/ci/core-prebuilt-pack"
        verify_report = repo / "target/ci/checks/linux-rust-build/core/report.json"
        gui_report = repo / "target/ci/checks/gui-linux-core-build/report.json"
        verify_report.parent.mkdir(parents=True, exist_ok=True)
        gui_report.parent.mkdir(parents=True, exist_ok=True)
        verify_report.write_text('{"kind":"verification-report","id":"verify-core-build"}\n')
        gui_report.write_text('{"kind":"verification-report","id":"gui-linux-core-build"}\n')

        with patch.object(
            core_cache, "observe_rustc", return_value=self._mock_rustc("x86_64-unknown-linux-gnu")
        ):
            core_cache.pack(
                repo,
                "Linux",
                "X64",
                pack_dir,
                manifest_out=manifest_path,
                plan_hash="plan-shared-1",
                ci_run_id="9001",
                env=env,
            )
            rc = core_cache.main(
                [
                    "--root",
                    str(repo),
                    "finalize-artifact",
                    "--target-os",
                    "Linux",
                    "--target-arch",
                    "X64",
                    "--manifest-in",
                    str(manifest_path),
                    "--manifest-out",
                    str(manifest_path),
                    "--archive-out",
                    str(archive_path),
                    "--report",
                    str(verify_report),
                    "--report",
                    str(gui_report),
                    "--pack-dir",
                    str(pack_dir),
                    "--plan-hash",
                    "plan-shared-1",
                    "--ci-run-id",
                    "9001",
                ]
            )
            self.assertEqual(rc, 0)

        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertIn("target/ci/checks/linux-rust-build/core/report.json", manifest["members"])
        self.assertIn("target/ci/checks/gui-linux-core-build/report.json", manifest["members"])

        verify_report.unlink()
        gui_report.unlink()
        core_cache.wipe_core_outputs(repo / "target/debug")
        verified = core_cache.verify_core_artifact(
            repo,
            "Linux",
            "X64",
            manifest_path=manifest_path,
            archive_path=archive_path,
            expected_manifest_sha256=core_cache.file_sha256(manifest_path),
            expected_plan_hash="plan-shared-1",
            expected_ci_run_id="9001",
        )
        self.assertTrue(verified["passed"])
        self.assertTrue(verify_report.is_file())
        self.assertTrue(gui_report.is_file())
        self.assertIn("verify-core-build", verify_report.read_text(encoding="utf-8"))
        self.assertIn("gui-linux-core-build", gui_report.read_text(encoding="utf-8"))

    def test_verify_only_blocks_second_make_build_on_faults_while_gui_only_miss_still_builds(self):
        repo, rev = self._create_fixture_repo("shared-verify-only")
        env = self._clean_env()
        cache_dir = repo / "target/ci/core-prebuilt"
        pack_dir = repo / "target/ci/core-prebuilt-pack"
        verify_manifest = repo / "target/ci/linux-core-manifest.json"
        gui_manifest = repo / "target/ci/gui/linux-core-manifest.json"

        make_build_calls: list[list[str]] = []
        real_run = subprocess.run
        real_check_output = subprocess.check_output

        def fake_run(cmd, **kwargs):
            if cmd == ["make", "build"]:
                make_build_calls.append(list(cmd))
                self._populate_target_debug(repo, "Linux", "X64")
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return real_run(cmd, **kwargs)

        with (
            patch.object(
                core_cache,
                "observe_rustc",
                return_value=self._mock_rustc("x86_64-unknown-linux-gnu"),
            ),
            patch.object(core_cache.subprocess, "run", side_effect=fake_run),
        ):
            # 1. Verify Core 冷编译（1 次 make build）并封包到 core-prebuilt-pack。
            verify_res = core_cache.restore_or_build(
                repo,
                "Linux",
                "X64",
                cache_dir=cache_dir,
                manifest_out=verify_manifest,
                pack_out=pack_dir,
                plan_hash="plan-shared-r2",
                ci_run_id="9101",
                env=env,
            )
            self.assertFalse(verify_res["cacheHit"])
            self.assertEqual(len(make_build_calls), 1)
            self.assertTrue((pack_dir / core_cache.RECEIPT_NAME).is_file())
            self.assertTrue((pack_dir / core_cache.ARCHIVE_NAME).is_file())

            # 复制封包到只读恢复目录后，正常 --verify-only 成功签发 GUI manifest 且不触发二次 make build。
            cache_dir.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(pack_dir / core_cache.RECEIPT_NAME, cache_dir / core_cache.RECEIPT_NAME)
            shutil.copyfile(pack_dir / core_cache.ARCHIVE_NAME, cache_dir / core_cache.ARCHIVE_NAME)
            gui_ok = core_cache.restore_or_build(
                repo,
                "Linux",
                "X64",
                cache_dir=cache_dir,
                manifest_out=gui_manifest,
                plan_hash="plan-shared-r2",
                ci_run_id="9101",
                verify_only=True,
                env=env,
            )
            self.assertTrue(gui_ok["passed"])
            self.assertTrue(gui_ok["cacheHit"])
            self.assertEqual(gui_ok["cachedFromRevision"], rev)
            self.assertEqual(len(make_build_calls), 1)
            self.assertTrue(gui_manifest.is_file())

            # 2. 故障注入 A：篡改复制后的中间归档字节（SHA-256 不匹配），--verify-only 必须 fail-closed 且零二次 make build。
            archive_copy = cache_dir / core_cache.ARCHIVE_NAME
            archive_copy.write_bytes(archive_copy.read_bytes() + b"corrupt")
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                core_cache.restore_or_build(
                    repo,
                    "Linux",
                    "X64",
                    cache_dir=cache_dir,
                    manifest_out=gui_manifest,
                    plan_hash="plan-shared-r2",
                    ci_run_id="9101",
                    verify_only=True,
                    env=env,
                )
            self.assertEqual(len(make_build_calls), 1)
            self.assertFalse((repo / "target/debug/areal").exists())

            # 通过 CLI 入口同样返回非零且零二次 make build。
            stderr_buf = io.StringIO()
            with patch.object(sys, "stderr", stderr_buf):
                rc = core_cache.main(
                    [
                        "--root",
                        str(repo),
                        "restore-or-build",
                        "--target-os",
                        "Linux",
                        "--target-arch",
                        "X64",
                        "--cache-dir",
                        str(cache_dir),
                        "--manifest-out",
                        str(gui_manifest),
                        "--plan-hash",
                        "plan-shared-r2",
                        "--ci-run-id",
                        "9101",
                        "--verify-only",
                    ]
                )
            self.assertEqual(rc, 1)
            self.assertIn("SHA-256 mismatch", stderr_buf.getvalue())
            self.assertEqual(len(make_build_calls), 1)

            # 3. 故障注入 B：恢复完好归档，但 GUI 侧 areal build-info 探针超时，--verify-only 必须 fail-closed 且零二次 make build。
            shutil.copyfile(pack_dir / core_cache.ARCHIVE_NAME, cache_dir / core_cache.ARCHIVE_NAME)

            def timeout_build_info(cmd, *args, **kwargs):
                if isinstance(cmd, (list, tuple)) and len(cmd) >= 2 and cmd[1] == "build-info":
                    raise subprocess.TimeoutExpired(cmd, timeout=30)
                return real_check_output(cmd, *args, **kwargs)

            with (
                patch.object(core_cache.subprocess, "check_output", side_effect=timeout_build_info),
                self.assertRaises(subprocess.TimeoutExpired),
            ):
                core_cache.restore_or_build(
                    repo,
                    "Linux",
                    "X64",
                    cache_dir=cache_dir,
                    manifest_out=gui_manifest,
                    plan_hash="plan-shared-r2",
                    ci_run_id="9101",
                    verify_only=True,
                    env=env,
                )
            self.assertEqual(len(make_build_calls), 1)
            self.assertFalse((repo / "target/debug/areal").exists())

            # 通过 CLI 入口触发 build-info 超时同样返回非零且零二次 make build。
            stderr_timeout = io.StringIO()
            with (
                patch.object(core_cache.subprocess, "check_output", side_effect=timeout_build_info),
                patch.object(sys, "stderr", stderr_timeout),
            ):
                rc_timeout = core_cache.main(
                    [
                        "--root",
                        str(repo),
                        "restore-or-build",
                        "--target-os",
                        "Linux",
                        "--target-arch",
                        "X64",
                        "--cache-dir",
                        str(cache_dir),
                        "--manifest-out",
                        str(gui_manifest),
                        "--plan-hash",
                        "plan-shared-r2",
                        "--ci-run-id",
                        "9101",
                        "--verify-only",
                    ]
                )
            self.assertEqual(rc_timeout, 1)
            self.assertIn("timed out", stderr_timeout.getvalue())
            self.assertEqual(len(make_build_calls), 1)

        # 4. GUI-only 缓存未命中（Verify 未运行，不传 --verify-only）：仍允许回退 1 次 make build 并成功产出 GUI manifest。
        gui_only_repo, _ = self._create_fixture_repo("gui-only-miss")
        gui_only_cache = gui_only_repo / "target/ci/core-prebuilt"
        gui_only_manifest = gui_only_repo / "target/ci/gui/linux-core-manifest.json"
        gui_only_calls: list[list[str]] = []

        def fake_gui_only_run(cmd, **kwargs):
            if cmd == ["make", "build"]:
                gui_only_calls.append(list(cmd))
                self._populate_target_debug(gui_only_repo, "Linux", "X64")
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return real_run(cmd, **kwargs)

        with (
            patch.object(
                core_cache,
                "observe_rustc",
                return_value=self._mock_rustc("x86_64-unknown-linux-gnu"),
            ),
            patch.object(core_cache.subprocess, "run", side_effect=fake_gui_only_run),
        ):
            gui_only_res = core_cache.restore_or_build(
                gui_only_repo,
                "Linux",
                "X64",
                cache_dir=gui_only_cache,
                manifest_out=gui_only_manifest,
                plan_hash="plan-gui-only",
                ci_run_id="9102",
                verify_only=False,
                env=env,
            )
            self.assertTrue(gui_only_res["passed"])
            self.assertFalse(gui_only_res["cacheHit"])
            self.assertEqual(gui_only_res["coreSource"], "fresh-build")
            self.assertEqual(len(gui_only_calls), 1)
            self.assertTrue(gui_only_manifest.is_file())


if __name__ == "__main__":
    unittest.main()
