"""防止 core/host 异步路径新增同步 Vault 读取（触发 vault.idle() -> storageBusy 误报）。"""

from __future__ import annotations

from collections import Counter
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
HOST_SRC = ROOT / "core/host/src"

# 同步订阅/Vault 读取调用：在 async fn 中调用会因并发异步 Vault 操作未完成而触发 storageBusy。
SYNC_VAULT_CALL_RE = re.compile(
    r"(?:\bSourceAccounts::read\s*\("
    r"|\bself\s*\.\s*accounts\s*\("
    r"|\b(?:source|sub)\s*\.\s*snapshot\s*\("
    r"|\bvault\s*\.\s*subscription_account\s*\()"
)
ASYNC_FN_RE = re.compile(r"\basync\s+fn\s+([A-Za-z0-9_]+)")

# 存量棘轮（只减不增）：清理为 read_async/snapshot_async 后可随时下调或删除，禁止新增。
BASELINE_COUNTS: dict[tuple[str, str], int] = {
    ("core/host/src/subscription/api.rs", "refresh_catalog"): 1,
    ("core/host/src/subscription/api.rs", "select_account"): 1,
    ("core/host/src/subscription/host.rs", "subscription_reconcile"): 1,
    ("core/host/src/subscription/login.rs", "begin_login"): 1,
}


def find_sync_vault_calls_in_async(source: str) -> list[tuple[int, str, str]]:
    prod = source.split("#[cfg(test)]", 1)[0]
    cleaned = "\n".join(line.split("//", 1)[0] for line in prod.splitlines())
    hits: list[tuple[int, str, str]] = []
    for match in ASYNC_FN_RE.finditer(cleaned):
        fn_name = match.group(1)
        start = cleaned.find("{", match.end())
        if start == -1:
            continue
        depth = 0
        end = start
        for idx in range(start, len(cleaned)):
            ch = cleaned[idx]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    end = idx + 1
                    break
        body = cleaned[start:end]
        for hit in SYNC_VAULT_CALL_RE.finditer(body):
            lineno = cleaned[: start + hit.start()].count("\n") + 1
            hits.append((lineno, fn_name, re.sub(r"\s+", " ", hit.group(0))))
    return hits


class SyncVaultInAsyncTest(unittest.TestCase):
    def test_detects_multiline_sync_account_and_snapshot_calls_in_async_fn(self) -> None:
        bad = """
        impl SourceSubscription {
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
        self.assertEqual(
            regressions,
            [],
            "新增了在 async fn 中直接调用同步 Vault/Subscription 读取的路径（请改用 *_async().await）：\n"
            + "\n".join(regressions),
        )


if __name__ == "__main__":
    unittest.main()
