"""防止 core/host 异步路径新增同步 Vault/Subscription 读取（避免并发在途时误报 storageBusy/storageLocked）。"""

from __future__ import annotations

from collections import Counter
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
HOST_SRC = ROOT / "core/host/src"

# 会触发 vault.idle() / 同步锁竞争的订阅与 Vault 读取调用；在 async fn 中应改用 *_async().await。
SYNC_VAULT_CALL_RE = re.compile(
    r"(?:\bSourceAccounts::read\s*\("
    r"|\bSourceSubscription::load\s*\("
    r"|\bself\s*\.\s*accounts\s*\("
    r"|\b(?:source|sub)\s*\.\s*snapshot\s*\("
    r"|\bvault\s*\.\s*(?:subscription_account|subscription_transport|read|read_without_interaction)\s*\()"
)
ASYNC_FN_RE = re.compile(r"\basync\s+fn\s+([A-Za-z0-9_]+)")
CFG_TEST_RE = re.compile(r"#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]")
FIELD_HEAD_RE = re.compile(r"(?:pub(?:\s*\([^)]*\))?\s+)?[A-Za-z_][A-Za-z0-9_]*\s*:(?!:)")

# 存量棘轮（只减不增）：改为 *_async().await 后立即下调或删除，禁止新增任何同步调用。
BASELINE_COUNTS: dict[tuple[str, str], int] = {
    ("core/host/src/subscription/api.rs", "refresh_catalog"): 1,
    ("core/host/src/subscription/api.rs", "select_account"): 1,
    ("core/host/src/subscription/login.rs", "begin_login"): 1,
    ("core/host/src/subscription/login.rs", "probe"): 1,
    ("core/host/src/subscription/mod.rs", "rotate"): 2,
}


def _strip_comments(source: str) -> str:
    return "\n".join(line.split("//", 1)[0] for line in source.splitlines())


def _matching_brace(text: str, open_idx: int) -> int:
    depth = 0
    for idx in range(open_idx, len(text)):
        ch = text[idx]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return idx + 1
    return len(text)


def _find_cfg_test_end(text: str, cursor: int) -> int:
    """定位 #[cfg(test)] 修饰目标的结束下标：兼容结构体/字面量字段、语句与常规项。"""
    field_match = FIELD_HEAD_RE.match(text, cursor)
    if field_match:
        idx = field_match.end()
        paren = bracket = brace = angle = 0
        while idx < len(text):
            ch = text[idx]
            if ch == "(":
                paren += 1
            elif ch == ")" and paren > 0:
                paren -= 1
            elif ch == "[":
                bracket += 1
            elif ch == "]" and bracket > 0:
                bracket -= 1
            elif ch == "{":
                brace += 1
            elif ch == "}":
                if paren == 0 and bracket == 0 and brace == 0 and angle == 0:
                    return idx
                if brace > 0:
                    brace -= 1
            elif ch == "<" and idx > 0 and (text[idx - 1].isalnum() or text[idx - 1] in "_:"):
                angle += 1
            elif ch == ">" and angle > 0 and text[idx - 1] not in "-=":
                angle -= 1
            elif ch in ",;" and paren == 0 and bracket == 0 and brace == 0 and angle == 0:
                return idx + 1
            idx += 1
        return len(text)

    idx = cursor
    paren = bracket = 0
    while idx < len(text):
        ch = text[idx]
        if ch == "(":
            paren += 1
        elif ch == ")" and paren > 0:
            paren -= 1
        elif ch == "[":
            bracket += 1
        elif ch == "]" and bracket > 0:
            bracket -= 1
        elif paren == 0 and bracket == 0:
            if ch == "{":
                return _matching_brace(text, idx)
            if ch == ";":
                return idx + 1
        idx += 1
    return len(text)


def _mask_cfg_test_items(text: str) -> str:
    """用空格屏蔽 #[cfg(test)] 修饰的单个函数/模块/字段，保留行号且不截断同文件后续生产代码。"""
    chars = list(text)
    pos = 0
    while True:
        match = CFG_TEST_RE.search(text, pos)
        if not match:
            break
        cursor = match.end()
        # 跳过可能跟随的其他属性（如 #[allow(...)]）
        while cursor < len(text):
            while cursor < len(text) and text[cursor].isspace():
                cursor += 1
            if cursor < len(text) and text[cursor] == "#":
                bracket = text.find("]", cursor)
                if bracket == -1:
                    break
                cursor = bracket + 1
            else:
                break
        end = _find_cfg_test_end(text, cursor)
        for idx in range(match.start(), end):
            if chars[idx] != "\n":
                chars[idx] = " "
        pos = end
    return "".join(chars)


def find_sync_vault_calls_in_async(source: str) -> list[tuple[int, str, str]]:
    cleaned = _mask_cfg_test_items(_strip_comments(source))
    hits: list[tuple[int, str, str]] = []
    for match in ASYNC_FN_RE.finditer(cleaned):
        fn_name = match.group(1)
        start = cleaned.find("{", match.end())
        if start == -1:
            continue
        end = _matching_brace(cleaned, start)
        body = cleaned[start:end]
        for hit in SYNC_VAULT_CALL_RE.finditer(body):
            lineno = cleaned[: start + hit.start()].count("\n") + 1
            hits.append((lineno, fn_name, re.sub(r"\s+", " ", hit.group(0))))
    return hits


class SyncVaultInAsyncTest(unittest.TestCase):
    def test_detects_sync_calls_even_after_cfg_test_fn_in_same_file(self) -> None:
        bad = """
        impl SourceSubscription {
            #[cfg(test)]
            pub(crate) fn snapshot(&self) -> Result<()> {
                let _ = self.accounts()?;
                Ok(())
            }
            pub(crate) async fn refresh(&self) -> Result<()> {
                let _ = self
                    .accounts()?;
                Ok(())
            }
            pub(crate) async fn catalog(source: &SourceSubscription) -> Result<()> {
                let _ = source.snapshot()?;
                Ok(())
            }
        }
        #[cfg(test)]
        mod tests {
            async fn test_only(source: &SourceSubscription) {
                let _ = source.snapshot();
            }
        }
        """
        found = find_sync_vault_calls_in_async(bad)
        self.assertEqual(
            [(fn, call) for _, fn, call in found],
            [("refresh", "self .accounts("), ("catalog", "source.snapshot(")],
        )

    def test_detects_sync_calls_after_cfg_test_struct_and_literal_fields(self) -> None:
        bad = """
        pub(crate) struct SourceSubscription {
            #[cfg(test)]
            pub(crate) snapshot_reads: std::cell::Cell<usize>,
            #[cfg(test)]
            pub(crate) counters: std::collections::HashMap<String, usize>,
            source: String,
        }
        impl SourceSubscription {
            fn loaded(source: String) -> Self {
                Self {
                    #[cfg(test)]
                    snapshot_reads: Default::default(),
                    #[cfg(test)]
                    counters: Default::default(),
                    source,
                }
            }
            async fn rotate(&self) -> Result<()> {
                let _ = self.accounts()?;
                Ok(())
            }
        }
        """
        found = find_sync_vault_calls_in_async(bad)
        self.assertEqual(
            [(fn, call) for _, fn, call in found],
            [("rotate", "self.accounts(")],
        )

    def test_accepts_async_vault_reads_and_sync_fn(self) -> None:
        good = """
        impl SourceSubscription {
            pub(crate) async fn snapshot_async(&self) -> Result<()> {
                let _ = SourceAccounts::read_async(&self.vault).await?;
                let _ = source.snapshot_async().await?;
                Ok(())
            }
            pub(crate) fn sync_helper(&self) -> Result<()> {
                let _ = self.accounts()?;
                Ok(())
            }
        }
        """
        self.assertEqual(find_sync_vault_calls_in_async(good), [])

    def test_host_adds_no_new_sync_vault_reads_in_async_fns(self) -> None:
        counts: Counter[tuple[str, str]] = Counter()
        samples: dict[tuple[str, str], list[str]] = {}
        for path in sorted(HOST_SRC.rglob("*.rs")):
            rel = path.relative_to(ROOT).as_posix()
            if path.name.endswith("_tests.rs") or path.name == "tests.rs" or "/tests/" in f"/{rel}":
                continue
            for lineno, fn_name, snippet in find_sync_vault_calls_in_async(
                path.read_text(encoding="utf-8", errors="ignore")
            ):
                key = (rel, fn_name)
                counts[key] += 1
                samples.setdefault(key, []).append(f"{rel}:{lineno} ({fn_name}): {snippet}")

        regressions: list[str] = []
        for key, count in sorted(counts.items()):
            allowed = BASELINE_COUNTS.get(key, 0)
            if count > allowed:
                regressions.append(
                    f"{key[0]}::{key[1]} count {allowed} -> {count}: {'; '.join(samples[key])}"
                )
        shrunk = [
            f"{key[0]}::{key[1]} baseline {allowed} -> actual {counts.get(key, 0)}"
            for key, allowed in sorted(BASELINE_COUNTS.items())
            if counts.get(key, 0) < allowed
        ]
        self.assertEqual(
            regressions,
            [],
            "新增了在 async fn 中直接调用同步 Vault/Subscription 读取的路径（请改用 *_async().await）：\n"
            + "\n".join(regressions),
        )
        self.assertEqual(
            shrunk,
            [],
            "存量同步 Vault 读取已减少，请同步收紧 BASELINE_COUNTS：\n" + "\n".join(shrunk),
        )


if __name__ == "__main__":
    unittest.main()
