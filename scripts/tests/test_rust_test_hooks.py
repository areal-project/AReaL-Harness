"""检查 core/ 下的 Rust 测试故障注入 hook 是否按路径或 ID 分键，避免并行测试互相抢占。"""

from __future__ import annotations

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
# 捕获进程级无键单例测试 hook，例如：static FOO_HOOK: LazyLock<Mutex<Option<...>>> 或 Mutex<Option<...>>
UNKEYED_TEST_HOOK_RE = re.compile(
    r"static\s+[A-Z0-9_]*HOOK[A-Z0-9_]*\s*:[^;=]*\bMutex\s*<\s*Option\s*<",
    re.MULTILINE,
)


def find_unkeyed_test_hooks(source: str) -> list[int]:
    return [
        source[: match.start()].count("\n") + 1 for match in UNKEYED_TEST_HOOK_RE.finditer(source)
    ]


class RustTestHooksTest(unittest.TestCase):
    def test_detects_unkeyed_singleton_hook(self) -> None:
        bad = """
        #[cfg(test)]
        static AFTER_PERSIST_HOOK: std::sync::LazyLock<
            std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>
        > = std::sync::LazyLock::new(|| std::sync::Mutex::new(None));
        """
        self.assertEqual(find_unkeyed_test_hooks(bad), [3])

    def test_accepts_keyed_hook_map(self) -> None:
        good = """
        #[cfg(test)]
        static AFTER_PERSIST_HOOKS: std::sync::LazyLock<
            std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, Box<dyn FnOnce() + Send>>>
        > = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));
        """
        self.assertEqual(find_unkeyed_test_hooks(good), [])

    def test_core_contains_no_unkeyed_singleton_test_hooks(self) -> None:
        violations: list[str] = []
        for path in sorted((ROOT / "core").rglob("*.rs")):
            rel = path.relative_to(ROOT).as_posix()
            if "/target/" in f"/{rel}":
                continue
            text = path.read_text(encoding="utf-8", errors="ignore")
            for lineno in find_unkeyed_test_hooks(text):
                violations.append(
                    f"{rel}:{lineno}: unkeyed singleton test HOOK (use HashMap keyed by path/id)"
                )
        self.assertEqual(violations, [], "\n".join(violations))


if __name__ == "__main__":
    unittest.main()
