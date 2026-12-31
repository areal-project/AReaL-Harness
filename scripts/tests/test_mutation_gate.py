"""Tests for the isolated, diff-scoped zero-token mutation gate."""

import json
import os
import signal
import subprocess
import tempfile
import time
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
GATE = ROOT / "scripts/mutation-gate.mjs"


class MutationGateTests(unittest.TestCase):
    def fixture(self, source: str, test: str) -> tuple[tempfile.TemporaryDirectory, Path]:
        temporary = tempfile.TemporaryDirectory()
        root = Path(temporary.name)
        (root / "src").mkdir()
        (root / "src/module.js").write_text(source)
        (root / "test.js").write_text(test)
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)
        subprocess.run(["git", "config", "user.name", "Mutation Fixture"], cwd=root, check=True)
        subprocess.run(
            ["git", "config", "user.email", "mutation@example.invalid"], cwd=root, check=True
        )
        subprocess.run(["git", "add", "."], cwd=root, check=True)
        subprocess.run(["git", "commit", "-qm", "fixture"], cwd=root, check=True)
        return temporary, root

    def run_gate(self, root: Path, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["node", str(GATE), *args],
            cwd=root,
            text=True,
            capture_output=True,
            timeout=15,
        )

    def test_fixture_kills_predicate_and_error_mutants_without_dirtying_checkout(self):
        temporary, root = self.fixture(
            "export function check(value) {\n"
            "  try { if (value === 'error') throw Error('boom'); if (value === 'edge') return 2 < 2; return value > 0 && value < 2; }\n"
            "  catch (error) { return error.message; }\n"
            "}\n",
            "import assert from 'node:assert/strict';\n"
            "import { check } from './src/module.js';\n"
            "assert.equal(check(1), true);\n"
            "assert.equal(check(1.5), true);\n"
            "assert.equal(check(2), false);\n"
            "assert.equal(check('edge'), false);\n"
            "assert.equal(check(0), false);\n"
            "assert.equal(check('error'), 'boom');\n",
        )
        self.addCleanup(temporary.cleanup)
        before = (root / "src/module.js").read_bytes()
        result = self.run_gate(
            root,
            "--files",
            "src/module.js",
            "--test-cmd",
            "node --test test.js",
            "--max-mutants",
            "12",
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        summary = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(summary["survived"], 0)
        self.assertEqual(summary["killRate"], 1)
        self.assertEqual((root / "src/module.js").read_bytes(), before)
        self.assertEqual(
            subprocess.run(
                ["git", "status", "--porcelain"], cwd=root, capture_output=True, text=True
            ).stdout,
            "",
        )

    def test_vacuous_test_is_rejected_by_a_surviving_real_mutant(self):
        temporary, root = self.fixture(
            "export function allowed(value) { return value === 'yes'; }\n",
            "import assert from 'node:assert/strict';\n"
            "import { allowed } from './src/module.js';\n"
            "assert.equal(typeof allowed, 'function');\n",
        )
        self.addCleanup(temporary.cleanup)
        result = self.run_gate(
            root,
            "--files",
            "src/module.js",
            "--test-cmd",
            "node --test test.js",
            "--max-mutants",
            "2",
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("SURVIVED src/module.js:1", result.stderr)
        summary = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertGreater(summary["survived"], 0)

    def test_sigterm_cleans_up_shadow_dir_and_kills_child_process_group(self):
        temporary, root = self.fixture(
            "export function allowed(value) { return value === 'yes'; }\n",
            "export {};\n",
        )
        self.addCleanup(temporary.cleanup)
        tmp_base = tempfile.TemporaryDirectory()
        self.addCleanup(tmp_base.cleanup)
        pid_file = Path(tmp_base.name) / "child.pid"
        (root / "slow.test.mjs").write_text(
            "import { writeFileSync } from 'node:fs';\n"
            f"writeFileSync({json.dumps(str(pid_file))}, String(process.pid));\n"
            "setTimeout(() => {}, 20000);\n"
        )
        env = {**os.environ, "TMPDIR": tmp_base.name}
        proc = subprocess.Popen(
            [
                "node",
                str(GATE),
                "--files",
                "src/module.js",
                "--test-cmd",
                "node slow.test.mjs",
                "--timeout-ms",
                "25000",
            ],
            cwd=root,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        child_pid = None

        def cleanup_processes():
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()
            if child_pid is not None:
                try:
                    os.kill(child_pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

        self.addCleanup(cleanup_processes)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if pid_file.exists():
                raw = pid_file.read_text().strip()
                if raw.isdigit():
                    child_pid = int(raw)
                    break
            time.sleep(0.05)
        self.assertIsNotNone(child_pid, "slow test child did not start in time")
        proc.send_signal(signal.SIGTERM)
        proc.wait(timeout=5)
        self.assertEqual(proc.returncode, 128 + signal.SIGTERM)
        leaked_dirs = [
            p.name
            for p in Path(tmp_base.name).iterdir()
            if p.name.startswith("areal-mutation-baseline-")
        ]
        self.assertEqual(leaked_dirs, [], f"leaked shadow dirs: {leaked_dirs}")
        with self.assertRaises(ProcessLookupError):
            os.kill(child_pid, 0)

    def test_comments_and_strings_do_not_produce_false_survivors(self):
        temporary, root = self.fixture(
            "// Returns true when a === b\n"
            "/* Also a !== b && c || d + 1 */\n"
            "export function eq(a, b) {\n"
            "  const note = 'a === b';\n"
            "  const tmpl = `a === b ${a === b}`;\n"
            "  return tmpl.endsWith('true');\n"
            "}\n",
            "import assert from 'node:assert/strict';\n"
            "import { eq } from './src/module.js';\n"
            "assert.equal(eq(1, 1), true);\n"
            "assert.equal(eq(1, 2), false);\n",
        )
        self.addCleanup(temporary.cleanup)
        result = self.run_gate(
            root,
            "--files",
            "src/module.js",
            "--test-cmd",
            "node --test test.js",
            "--max-mutants",
            "12",
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        summary = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(summary["total"], 1)
        self.assertEqual(summary["killed"], 1)
        self.assertEqual(summary["survived"], 0)

    def test_vacuous_test_on_ts_generics_and_numeric_literals_has_zero_syntax_error_kills(self):
        temporary, root = self.fixture("", "")
        self.addCleanup(temporary.cleanup)
        (root / "src/mod.ts").write_text(
            "export function identity<T>(x: T): T { return x; }\n"
            "export function add15(n: number): number { return n + 15; }\n"
            "export function hash(n: number): number { return n + 0x10; }\n"
        )
        (root / "test.ts").write_text(
            "import assert from 'node:assert/strict';\n"
            "import { identity, add15, hash } from './src/mod.ts';\n"
            "assert.equal(typeof identity, 'function');\n"
            "assert.equal(typeof add15, 'function');\n"
            "assert.equal(typeof hash, 'function');\n"
        )
        result = self.run_gate(
            root,
            "--files",
            "src/mod.ts",
            "--test-cmd",
            "node --test test.ts",
            "--max-mutants",
            "12",
        )
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        summary = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(summary["killed"], 0)
        self.assertEqual(summary["total"], 0)

    def test_operator_diversification_and_optional_and_expression_catch(self):
        temporary, root = self.fixture(
            "export function classify(x) {\n"
            "  if (x === 1) return 'one';\n"
            "  if (x === 2) return 'two';\n"
            "  if (x === 3) return 'three';\n"
            "  if (x === 4) return 'four';\n"
            "  try { if (x === 5) throw new Error('boom'); } catch { return 'caught'; }\n"
            "  return 'other';\n"
            "}\n"
            "export function recover(p) { return p.catch(err => err.message); }\n",
            "import assert from 'node:assert/strict';\n"
            "import { classify, recover } from './src/module.js';\n"
            "assert.equal(classify(1), 'one');\n"
            "assert.equal(classify(2), 'two');\n"
            "assert.equal(classify(3), 'three');\n"
            "assert.equal(classify(4), 'four');\n"
            "assert.equal(classify(5), 'caught');\n"
            "assert.equal(await recover(Promise.reject(new Error('bad'))), 'bad');\n",
        )
        self.addCleanup(temporary.cleanup)
        # Deliberately omit catch assertions in a second test to prove round-robin
        # selects catch mutations even when 5 === tokens precede them.
        (root / "test_weak.js").write_text(
            "import assert from 'node:assert/strict';\n"
            "import { classify } from './src/module.js';\n"
            "assert.equal(classify(1), 'one');\n"
            "assert.equal(classify(2), 'two');\n"
            "assert.equal(classify(3), 'three');\n"
            "assert.equal(classify(4), 'four');\n"
        )
        strong = self.run_gate(
            root,
            "--files",
            "src/module.js",
            "--test-cmd",
            "node --test test.js",
            "--max-mutants",
            "4",
        )
        self.assertEqual(strong.returncode, 0, strong.stdout + strong.stderr)
        weak = self.run_gate(
            root,
            "--files",
            "src/module.js",
            "--test-cmd",
            "node --test test_weak.js",
            "--max-mutants",
            "4",
        )
        self.assertNotEqual(weak.returncode, 0, weak.stdout + weak.stderr)
        self.assertIn("catch", weak.stderr)

    def test_jsx_and_tsx_tags_produce_zero_false_syntax_kills(self):
        for ext in ("tsx", "jsx"):
            with self.subTest(ext=ext):
                temporary, root = self.fixture("", "")
                self.addCleanup(temporary.cleanup)
                (root / f"mod.{ext}").write_text(
                    "export const render = () => <div>Hello</div>;\n"
                    "export const frag = () => <><span>World</span><br /></>;\n"
                )
                (root / "test.mjs").write_text(
                    f"import {{ render, frag }} from './mod.{ext}';\n"
                    "if (typeof render !== 'function') throw Error('render');\n"
                    "if (typeof frag !== 'function') throw Error('frag');\n"
                )
                result = self.run_gate(
                    root,
                    "--files",
                    f"mod.{ext}",
                    "--test-cmd",
                    "bun test.mjs",
                    "--max-mutants",
                    "12",
                )
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                summary = json.loads(result.stdout.strip().splitlines()[-1])
                self.assertEqual(summary["total"], 0, result.stdout + result.stderr)
                self.assertEqual(summary["killed"], 0, result.stdout + result.stderr)
                self.assertEqual(summary["survived"], 0, result.stdout + result.stderr)

    def test_tsx_expression_inside_jsx_still_detects_survivors_and_kills(self):
        temporary, root = self.fixture("", "")
        self.addCleanup(temporary.cleanup)
        (root / "mod.tsx").write_text(
            "export const badge = (n: number) => <div data-kind='a === b'>{n === 1 ? 'one' : 'other'}</div>;\n"
        )
        (root / "test_vacuous.mjs").write_text(
            "import { badge } from './mod.tsx';\nif (typeof badge !== 'function') throw Error();\n"
        )
        (root / "test_real.mjs").write_text(
            "import assert from 'node:assert/strict';\n"
            "import { badge } from './mod.tsx';\n"
            "assert.equal(badge(1).props.children, 'one');\n"
            "assert.equal(badge(2).props.children, 'other');\n"
        )
        vacuous = self.run_gate(
            root,
            "--files",
            "mod.tsx",
            "--test-cmd",
            "bun test_vacuous.mjs",
            "--max-mutants",
            "12",
        )
        self.assertNotEqual(vacuous.returncode, 0, vacuous.stdout + vacuous.stderr)
        vac_summary = json.loads(vacuous.stdout.strip().splitlines()[-1])
        self.assertEqual(vac_summary["total"], 1, vacuous.stdout + vacuous.stderr)
        self.assertEqual(vac_summary["killed"], 0, vacuous.stdout + vacuous.stderr)
        self.assertEqual(vac_summary["survived"], 1, vacuous.stdout + vacuous.stderr)

        real = self.run_gate(
            root,
            "--files",
            "mod.tsx",
            "--test-cmd",
            "bun test_real.mjs",
            "--max-mutants",
            "12",
        )
        self.assertEqual(real.returncode, 0, real.stdout + real.stderr)
        real_summary = json.loads(real.stdout.strip().splitlines()[-1])
        self.assertEqual(real_summary["total"], 1)
        self.assertEqual(real_summary["killed"], 1)
        self.assertEqual(real_summary["survived"], 0)

    def test_non_bmp_emoji_does_not_shift_offsets_or_hide_survivor(self):
        temporary, root = self.fixture(
            "export function eq(a, b) { return a === b; }\n"
            "// 🚀 launch 🔥\n"
            "const banner = '🎉 ready';\n"
            "export const uncovered = a => a === 4;\n",
            "import assert from 'node:assert/strict';\n"
            "import { eq } from './src/module.js';\n"
            "assert.equal(eq(2, 2), true);\n"
            "assert.equal(eq(2, 1), false);\n",
        )
        self.addCleanup(temporary.cleanup)
        result = self.run_gate(
            root,
            "--files",
            "src/module.js",
            "--test-cmd",
            "node --test test.js",
            "--max-mutants",
            "12",
        )
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("SURVIVED src/module.js:4", result.stderr)
        summary = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(summary["total"], 2, result.stdout + result.stderr)
        self.assertEqual(summary["killed"], 1, result.stdout + result.stderr)
        self.assertEqual(summary["survived"], 1, result.stdout + result.stderr)

    def test_regex_after_if_header_and_string_literal_catch_expression(self):
        temporary, root = self.fixture(
            "export function eq(a, b) {\n"
            "  if (a) /===/.test(String(a));\n"
            "  return a === b;\n"
            "}\n"
            "export const recover = p => p.catch(err => 'fallback');\n",
            "import assert from 'node:assert/strict';\n"
            "import { eq } from './src/module.js';\n"
            "assert.equal(eq(2, 2), true);\n"
            "assert.equal(eq(2, 1), false);\n",
        )
        self.addCleanup(temporary.cleanup)
        # Only eq is tested; regex /===/ after if (a) must be masked (no survivor on line 2),
        # while uncovered .catch(err => 'fallback') MUST survive on line 5.
        weak = self.run_gate(
            root,
            "--files",
            "src/module.js",
            "--test-cmd",
            "node --test test.js",
            "--max-mutants",
            "12",
        )
        self.assertNotEqual(weak.returncode, 0, weak.stdout + weak.stderr)
        self.assertNotIn("src/module.js:2", weak.stderr)
        self.assertIn("SURVIVED src/module.js:5", weak.stderr)
        weak_summary = json.loads(weak.stdout.strip().splitlines()[-1])
        self.assertEqual(weak_summary["total"], 2, weak.stdout + weak.stderr)
        self.assertEqual(weak_summary["killed"], 1, weak.stdout + weak.stderr)
        self.assertEqual(weak_summary["survived"], 1, weak.stdout + weak.stderr)

        # Now also test recover: both mutants must be killed.
        (root / "test_full.js").write_text(
            "import assert from 'node:assert/strict';\n"
            "import { eq, recover } from './src/module.js';\n"
            "assert.equal(eq(2, 2), true);\n"
            "assert.equal(eq(2, 1), false);\n"
            "assert.equal(await recover(Promise.reject(new Error('x'))), 'fallback');\n"
        )
        full = self.run_gate(
            root,
            "--files",
            "src/module.js",
            "--test-cmd",
            "node --test test_full.js",
            "--max-mutants",
            "12",
        )
        self.assertEqual(full.returncode, 0, full.stdout + full.stderr)
        full_summary = json.loads(full.stdout.strip().splitlines()[-1])
        self.assertEqual(full_summary["total"], 2)
        self.assertEqual(full_summary["killed"], 2)
        self.assertEqual(full_summary["survived"], 0)

    def test_real_side_chat_module_has_full_kill_rate(self):
        result = subprocess.run(
            [
                "node",
                str(GATE),
                "--files",
                "clients/client-ts/src/side-chat-session/side-chat-session.ts",
                "--test-cmd",
                "node --test clients/client-ts/src/side-chat-session/side-chat-session.test.ts",
                "--max-mutants",
                "6",
                "--timeout-ms",
                "5000",
            ],
            cwd=ROOT,
            text=True,
            capture_output=True,
            timeout=15,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        summary = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertGreater(summary["total"], 0)
        self.assertEqual(summary["survived"], 0)
        self.assertEqual(summary["killRate"], 1)


if __name__ == "__main__":
    unittest.main()
