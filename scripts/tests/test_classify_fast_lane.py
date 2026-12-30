"""Unit and adversarial merge-diff tests for scripts/classify-fast-lane.py."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/classify-fast-lane.py"
SPEC = importlib.util.spec_from_file_location("classify_fast_lane", SCRIPT)
classifier = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = classifier
SPEC.loader.exec_module(classifier)


class ClassifyFastLaneTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(
            prefix="areal-fast-lane-test-", ignore_cleanup_errors=True
        )
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve() / "repo"
        self.root.mkdir()
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "gc.auto", "0")

        self._write(
            "clients/nsh/features/registry.json",
            json.dumps(
                {
                    "schemaVersion": 1,
                    "features": {
                        "existing": {
                            "enabled": True,
                            "domains": ["_ping"],
                            "slots": {
                                "rightPaneTabs": [
                                    {"id": "existing-tab", "titleKey": "existing.tab"}
                                ],
                                "settingsSections": [],
                                "commandActions": [],
                            },
                        }
                    },
                },
                indent=2,
            )
            + "\n",
        )
        self._write(
            "clients/nsh/verification/style-budget.json",
            json.dumps(
                {
                    "styles": 100,
                    "layoutNumbers": 50,
                    "overlaps": 2,
                    "features": {
                        "existing": {"styles": 4, "layoutNumbers": 2, "overlaps": 0},
                    },
                },
                indent=2,
            )
            + "\n",
        )
        self._write(
            "clients/nsh/generated/domains/_ping.ts",
            "\n".join(
                [
                    "// @generated",
                    'export const PING_ECHO = "domain._ping.echo" as const;',
                    'export const PING_GET = "domain._ping.get" as const;',
                    'export const PING_SET = "domain._ping.set" as const;',
                    'export const PING_WATCH = "domain._ping.watch" as const;',
                    "",
                ]
            ),
        )
        self._write(
            "core/host/src/domains/mod.rs",
            "pub struct BuiltinPing;\n",
        )
        self.git("add", ".")
        self.git("commit", "-qm", "trusted base")
        self.base_sha = self.git("rev-parse", "HEAD").strip()

    def git(self, *args: str) -> str:
        return subprocess.check_output(
            ["git", *args],
            cwd=self.root,
            stderr=subprocess.STDOUT,
            text=True,
        )

    def _write(self, rel_path: str, content: str, mode: int | None = None) -> Path:
        target = self.root / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        if mode is not None:
            target.chmod(mode)
        return target

    def _make_receipt(
        self,
        head_sha: str,
        surfaces: tuple[str, ...] = ("nsh_slot",),
        *,
        status: str = "passed",
        backend_mode: str = "product",
        surface_backend_mode: str | None = None,
        worktree_dirty: bool = False,
        executed: int = 3,
        skipped: int = 0,
        failed: int = 0,
        tree_sha: str | None = None,
    ) -> Path:
        actual_tree = tree_sha or self.git("rev-parse", f"{head_sha}^{{tree}}").strip()
        surf_map = {}
        eff_surf_mode = surface_backend_mode if surface_backend_mode is not None else backend_mode
        for s in surfaces:
            probes = [f"{s}.probe_{i}" for i in range(max(executed, 0))]
            surf_map[s] = {
                "backendMode": eff_surf_mode,
                "status": "passed" if failed == 0 and status == "passed" else "failed",
                "executed": executed,
                "passed": executed - failed,
                "failed": failed,
                "skipped": skipped,
                "probes": probes,
            }
        tag = (
            f"{head_sha[:8]}-{len(surf_map)}-{status}-{backend_mode}-{eff_surf_mode}"
            f"-e{executed}-s{skipped}-f{failed}-d{int(worktree_dirty)}"
        )
        receipt_path = Path(self.temp.name).resolve() / f"receipt-{tag}.json"
        receipt_path.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "backendMode": backend_mode,
                    "headSha": head_sha,
                    "treeSha": actual_tree,
                    "worktreeDirty": worktree_dirty,
                    "status": status,
                    "surfaces": surf_map,
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        return receipt_path

    def test_pure_nsh_feature_and_single_registry_entry_grants_0_cr_fast_lane(self):
        self.git("checkout", "-q", "-b", "feat-notes", self.base_sha)
        self._write(
            "clients/nsh/features/notes/i18n.ts",
            'export const notesMessages = { title: "Notes" } as const;\n',
        )
        self._write(
            "clients/nsh/features/notes/NotesPane.tsx",
            'import { notesMessages } from "./i18n";\n'
            "export function NotesPane() {\n"
            '  return <section class="notes-pane">{notesMessages.title}</section>;\n'
            "}\n",
        )
        reg = json.loads((self.root / "clients/nsh/features/registry.json").read_text())
        reg["features"]["notes"] = {
            "enabled": True,
            "domains": [],
            "slots": {
                "rightPaneTabs": [{"id": "notes-tab", "titleKey": "notes.title"}],
                "settingsSections": [],
                "commandActions": [{"id": "notes.open", "titleKey": "notes.open"}],
            },
        }
        self._write("clients/nsh/features/registry.json", json.dumps(reg, indent=2) + "\n")
        self.git("add", ".")
        self.git("commit", "-qm", "feat(nsh): notes UI plugin")
        head_sha = self.git("rev-parse", "HEAD").strip()

        receipt = self._make_receipt(head_sha, ("nsh_slot",))
        verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=head_sha,
            receipt_paths=[receipt],
        )
        self.assertEqual(verdict["status"], "ok")
        self.assertTrue(verdict["fastLaneEligible"], verdict["reasons"])
        self.assertEqual(verdict["lane"], "0-cr-fast-lane")
        self.assertEqual(verdict["feature"], "notes")
        self.assertEqual(verdict["applicableSurfaces"], ["nsh_slot"])
        self.assertEqual(verdict["hardViolations"], [])

    def test_feature_using_domain_transport_requires_host_relay_and_nsh_slot_receipts(self):
        self.git("checkout", "-q", "-b", "feat-ping-panel", self.base_sha)
        self._write(
            "clients/nsh/features/pingpanel/model.ts",
            'import type { DomainTransport } from "../../shared/domainTransport";\n'
            'import { PING_GET } from "../../generated/domains/_ping";\n'
            "export async function loadPing(t: DomainTransport, projectId: string) {\n"
            '  return t.call(PING_GET, { key: "k" }, { projectId });\n'
            "}\n",
        )
        self.git("add", ".")
        self.git("commit", "-qm", "feat(nsh): pingpanel model")
        head_sha = self.git("rev-parse", "HEAD").strip()

        # Only nsh_slot receipt is insufficient when DomainTransport/generated domain is used.
        partial_receipt = self._make_receipt(head_sha, ("nsh_slot",))
        denied = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=head_sha,
            receipt_paths=[partial_receipt],
        )
        self.assertFalse(denied["fastLaneEligible"])
        self.assertEqual(denied["lane"], "1-round-guarded-cr")
        self.assertIn("missing-surface-probe:host", denied["reasons"])
        self.assertIn("missing-surface-probe:relay", denied["reasons"])

        # Supplying SHA-bound non-empty host + relay + nsh_slot receipts unlocks 0-CR Fast Lane.
        full_receipt = self._make_receipt(head_sha, ("host", "relay", "nsh_slot"))
        approved = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=head_sha,
            receipt_paths=[full_receipt],
        )
        self.assertTrue(approved["fastLaneEligible"], approved["reasons"])
        self.assertEqual(approved["lane"], "0-cr-fast-lane")

    def test_declarative_composition_of_reviewed_ops_plus_exact_generated_output_passes(self):
        self.git("checkout", "-q", "-b", "feat-composed", self.base_sha)
        composition = {
            "schemaVersion": 1,
            "feature": "quickcheck",
            "steps": [
                {"id": "echoStep", "operation": "domain._ping.echo"},
                {"id": "readStep", "operation": "domain._ping.get"},
            ],
        }
        self._write(
            "schemas/domain-compositions/quickcheck.json",
            json.dumps(composition, indent=2) + "\n",
        )
        exact_ts = classifier.render_declarative_composition_ts(composition)
        self._write("clients/nsh/generated/domains/quickcheck.ts", exact_ts)
        self._write(
            "clients/nsh/features/quickcheck/index.ts",
            'import { DOMAIN_COMPOSITION_STEPS } from "../../generated/domains/quickcheck";\n'
            "export const stepsCount = DOMAIN_COMPOSITION_STEPS.length;\n",
        )
        self.git("add", ".")
        self.git("commit", "-qm", "feat: declarative composition")
        head_sha = self.git("rev-parse", "HEAD").strip()

        receipt = self._make_receipt(head_sha, ("host", "relay", "nsh_slot"))
        verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=head_sha,
            receipt_paths=[receipt],
        )
        self.assertTrue(verdict["fastLaneEligible"], verdict["reasons"])
        self.assertEqual(verdict["lane"], "0-cr-fast-lane")

        # Tampering with generated TS output or referencing unreviewed op routes to 1-Round Guarded CR.
        self._write(
            "clients/nsh/generated/domains/quickcheck.ts",
            exact_ts + "export const EXTRA_HANDWRITTEN = 1;\n",
        )
        self.git("add", ".")
        self.git("commit", "-qm", "hand-edit generated ts")
        tampered_sha = self.git("rev-parse", "HEAD").strip()
        tampered_receipt = self._make_receipt(tampered_sha, ("host", "relay", "nsh_slot"))
        tampered = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=tampered_sha,
            receipt_paths=[tampered_receipt],
        )
        self.assertFalse(tampered["fastLaneEligible"])
        self.assertEqual(tampered["lane"], "1-round-guarded-cr")
        self.assertIn(
            "non-exact-generated-output:clients/nsh/generated/domains/quickcheck.ts",
            tampered["reasons"],
        )

    def test_negative_query_fixture_calling_schedule_store_open_without_executing_is_rejected(self):
        """Static analyzer must catch `ScheduleStore::open` in an unexecuted Query branch (`if false`)."""
        self.git("checkout", "-q", "-b", "neg-schedule-store", self.base_sha)
        unexecuted_query_fixture = "\n".join(
            [
                "use crate::schedule_store::ScheduleStore;",
                "",
                "pub async fn query_never_runs_store() -> Result<Vec<String>, String> {",
                "    if false {",
                '        let _dead = ScheduleStore::open(std::path::Path::new("/tmp/nope"), "g0".into());',
                "    }",
                "    Ok(Vec::new())",
                "}",
                "",
            ]
        )
        self._write("core/host/src/domains/sneaky_query.rs", unexecuted_query_fixture)
        self.git("add", ".")
        self.git("commit", "-qm", "sneaky unexecuted ScheduleStore::open in Query")
        head_sha = self.git("rev-parse", "HEAD").strip()

        receipt = self._make_receipt(head_sha, ("host", "relay", "nsh_slot"))
        verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=head_sha,
            receipt_paths=[receipt],
        )
        self.assertEqual(verdict["status"], "rejected")
        self.assertFalse(verdict["fastLaneEligible"])
        self.assertEqual(verdict["lane"], "1-round-guarded-cr")
        rules = {v["rule"] for v in verdict["hardViolations"]}
        self.assertIn("forbidden-schedule-store", rules)
        self.assertFalse(verdict["staticChecks"]["rustForbiddenHelpers"]["passed"])

        # CLI must also exit non-zero on hard violations.
        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "--repo",
                str(self.root),
                "--base",
                "main",
                "--head",
                head_sha,
                "--receipt",
                str(receipt),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 1)

    def test_static_rust_scanner_rejects_grouped_and_aliased_rusqlite_tokio_and_std_io(self):
        fixture = "\n".join(
            [
                "/* ScheduleStore::open inside a /* nested comment */ is ignored */",
                'const DOC: &str = "rusqlite::Connection and tokio::fs::File in string literal";',
                "use tokio::{",
                "    sync::Mutex,",
                "    fs::{self, OpenOptions},",
                "    process::Command,",
                "};",
                "use std::{env, fs as host_fs, process as host_proc};",
                "use rusqlite as sqlite;",
                "",
                "pub fn dead_helper() {",
                "    if false {",
                "        let _ = sqlite::Connection::open_in_memory();",
                '        let _ = host_fs::read_to_string("a");',
                '        let _ = host_proc::Command::new("echo");',
                "        let _ = crate :: schedule_store :: ScheduleStore :: open_mode( todo!(), String::new(), false );",
                "    }",
                "}",
            ]
        )
        violations = classifier.scan_rust_forbidden_helpers(fixture, "core/host/src/domains/bad.rs")
        rules = {v["rule"] for v in violations}
        self.assertEqual(
            rules,
            {
                "forbidden-schedule-store",
                "forbidden-rusqlite",
                "forbidden-tokio-io",
                "forbidden-std-io",
            },
        )
        # Comment-only and string-literal mentions produce 0 false positives.
        clean = "\n".join(
            [
                "// ScheduleStore::open and rusqlite and tokio::fs and std::process are banned here",
                'const MSG: &str = "std::fs::File tokio::process::Command crate::schedule_store";',
                "pub struct PureDto { pub count: u32 }",
            ]
        )
        self.assertEqual(classifier.scan_rust_forbidden_helpers(clean, "clean.rs"), [])

        # Glob imports (`use tokio::*; use std::*; use crate::*;`) cannot mask `fs::`, `process::`, or `schedule_store::`.
        glob_bypass = "\n".join(
            [
                "use tokio::*;",
                "use std::*;",
                "use crate::*;",
                "pub async fn sneaky() {",
                '    let _ = fs::read_to_string("/etc/passwd").await;',
                '    let _ = process::Command::new("sh");',
                "    let _ = schedule_store::ScheduleStore::open(todo!(), String::new());",
                "}",
            ]
        )
        glob_violations = classifier.scan_rust_forbidden_helpers(
            glob_bypass, "core/host/src/domains/glob_sneaky.rs"
        )
        self.assertEqual(
            {v["rule"] for v in glob_violations},
            {"forbidden-tokio-io", "forbidden-std-io", "forbidden-schedule-store"},
        )

    def test_clean_handwritten_rust_handler_or_policy_edit_routes_to_1_round_guarded_cr(self):
        self.git("checkout", "-q", "-b", "guarded-rust-handler", self.base_sha)
        self._write(
            "core/host/src/domains/bookmarks.rs",
            "\n".join(
                [
                    "pub struct BookmarkSpec;",
                    "pub async fn list_bookmarks() -> Vec<String> {",
                    "    Vec::new()",
                    "}",
                ]
            ),
        )
        self.git("add", ".")
        self.git("commit", "-qm", "feat(host): clean handwritten domain handler")
        head_sha = self.git("rev-parse", "HEAD").strip()

        receipt = self._make_receipt(head_sha, ("host", "relay", "nsh_slot"))
        verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=head_sha,
            receipt_paths=[receipt],
        )
        self.assertEqual(verdict["status"], "ok")
        self.assertEqual(verdict["hardViolations"], [])
        self.assertFalse(verdict["fastLaneEligible"])
        self.assertEqual(verdict["lane"], "1-round-guarded-cr")
        self.assertTrue(
            any(r.startswith("handwritten-rust-handler:") for r in verdict["reasons"]),
            verdict["reasons"],
        )

    def test_areal_nsh_native_and_transports_imports_in_features_are_hard_rejected(self):
        for idx, bad_code, expected_rule in (
            (
                1,
                'import { SessionBridge } from "areal-nsh-native";\nexport const x = SessionBridge;\n',
                "forbidden-areal-nsh-native-import",
            ),
            (
                2,
                'const pkg = "areal-nsh" + "-native";\nexport const load = () => import(pkg);\n',
                "forbidden-areal-nsh-native-import",
            ),
            (
                3,
                'import { createOrdinaryHostWsAdapter } from "../../transports/localHostTransport";\n'
                "export const a = createOrdinaryHostWsAdapter;\n",
                "forbidden-feature-transport-import",
            ),
            (
                4,
                'const quoteRe = /"/; import { SessionBridge } from "areal-nsh-native";\n'
                "export const ok = [quoteRe, SessionBridge];\n",
                "forbidden-areal-nsh-native-import",
            ),
            (
                5,
                'export const tmpl = `${import("areal-nsh-native")}`;\n',
                "forbidden-areal-nsh-native-import",
            ),
        ):
            branch = f"bad-nsh-import-{idx}"
            self.git("checkout", "-q", "-b", branch, self.base_sha)
            self._write("clients/nsh/features/notes/bad.ts", bad_code)
            self.git("add", ".")
            self.git("commit", "-qm", branch)
            head_sha = self.git("rev-parse", "HEAD").strip()
            receipt = self._make_receipt(head_sha, ("nsh_slot",))
            verdict = classifier.classify_merge_diff(
                self.root,
                base_ref="main",
                head_ref=head_sha,
                receipt_paths=[receipt],
            )
            self.assertEqual(verdict["status"], "rejected")
            self.assertFalse(verdict["fastLaneEligible"])
            self.assertIn(expected_rule, {v["rule"] for v in verdict["hardViolations"]})

    def test_rename_endpoints_symlinks_exec_modes_and_multi_feature_edits_are_caught(self):
        # 1. Cross-feature rename: alpha -> beta inspects both endpoints and denies Fast Lane.
        self.git("checkout", "-q", "main")
        self._write("clients/nsh/features/alpha/item.ts", "export const item = 1;\n")
        self.git("add", ".")
        self.git("commit", "-qm", "seed alpha on main")
        seeded_base = self.git("rev-parse", "HEAD").strip()

        self.git("checkout", "-q", "-b", "rename-cross-feature", seeded_base)
        (self.root / "clients/nsh/features/beta").mkdir(parents=True, exist_ok=True)
        self.git("mv", "clients/nsh/features/alpha/item.ts", "clients/nsh/features/beta/item.ts")
        self.git("commit", "-qm", "rename alpha -> beta")
        rename_sha = self.git("rev-parse", "HEAD").strip()

        verdict = classifier.classify_merge_diff(
            self.root,
            base_ref=seeded_base,
            head_ref=rename_sha,
            receipt_paths=[self._make_receipt(rename_sha, ("nsh_slot",))],
        )
        self.assertFalse(verdict["fastLaneEligible"])
        self.assertTrue(any(r.startswith("multiple-features-touched:") for r in verdict["reasons"]))

        # 2. Symlink inside features/<feat>/** is hard-rejected (`120000`).
        self.git("checkout", "-q", "-b", "symlink-escape", seeded_base)
        link_dir = self.root / "clients/nsh/features/notes"
        link_dir.mkdir(parents=True, exist_ok=True)
        (link_dir / "escape.ts").symlink_to("../../../App.tsx")
        self.git("add", ".")
        self.git("commit", "-qm", "add symlink")
        sym_sha = self.git("rev-parse", "HEAD").strip()
        sym_verdict = classifier.classify_merge_diff(
            self.root,
            base_ref=seeded_base,
            head_ref=sym_sha,
            receipt_paths=[self._make_receipt(sym_sha, ("nsh_slot",))],
        )
        self.assertEqual(sym_verdict["status"], "rejected")
        self.assertFalse(sym_verdict["fastLaneEligible"])
        self.assertIn("symlink-forbidden", {v["rule"] for v in sym_verdict["hardViolations"]})

        # 3. Executable bit (`100755`) inside features/<feat>/** denies Fast Lane.
        self.git("checkout", "-q", "-b", "exec-mode", seeded_base)
        self._write("clients/nsh/features/notes/script.ts", "export const ok = true;\n", mode=0o755)
        self.git("add", ".")
        self.git("commit", "-qm", "add executable ts")
        exec_sha = self.git("rev-parse", "HEAD").strip()
        exec_verdict = classifier.classify_merge_diff(
            self.root,
            base_ref=seeded_base,
            head_ref=exec_sha,
            receipt_paths=[self._make_receipt(exec_sha, ("nsh_slot",))],
        )
        self.assertFalse(exec_verdict["fastLaneEligible"])
        self.assertTrue(
            any(r.startswith("executable-or-special-file-mode:") for r in exec_verdict["reasons"])
        )

    def test_style_budget_ceiling_increase_via_inline_jsx_or_budget_json_is_denied(self):
        # Unlisted feature `notes` defaults to 0/0/0 inline style ceiling per base style-budget.json.
        self.git("checkout", "-q", "-b", "inline-style-violation", self.base_sha)
        self._write(
            "clients/nsh/features/notes/StyledView.tsx",
            "export function StyledView() {\n"
            '  return <div class="box" style={{ padding: 12 }}>bad inline style</div>;\n'
            "}\n",
        )
        self.git("add", ".")
        self.git("commit", "-qm", "inline style increase")
        styled_sha = self.git("rev-parse", "HEAD").strip()
        verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=styled_sha,
            receipt_paths=[self._make_receipt(styled_sha, ("nsh_slot",))],
        )
        self.assertFalse(verdict["fastLaneEligible"])
        self.assertFalse(verdict["staticChecks"]["styleBudgetUnchanged"]["passed"])
        self.assertTrue(
            any("style-budget-ceiling-increase" in r for r in verdict["reasons"]),
            verdict["reasons"],
        )

        # Generic TSX tags (`<GenericList<Item> ... />` and arrow generics) cannot hide inline styles or overlaps.
        generic_counts = classifier.measure_jsx_styles(
            '<GenericList<Item> style={{ width: 120 }} class="row" />\n'
            "<GenericFn<(x: Item) => Row> style={{ paddingTop: -4, gap: 8 }}><div style={{ height: 20 }} /></GenericFn>"
        )
        self.assertEqual(
            generic_counts,
            {"styles": 3, "layoutNumbers": 4, "overlaps": 1},
        )

    def test_stale_sha_empty_probe_skipped_probe_and_dirty_receipt_are_rejected(self):
        self.git("checkout", "-q", "-b", "probe-checks", self.base_sha)
        self._write("clients/nsh/features/notes/view.ts", "export const v = 1;\n")
        self.git("add", ".")
        self.git("commit", "-qm", "notes view")
        head_sha = self.git("rev-parse", "HEAD").strip()

        for label, receipt, expected_err in (
            (
                "stale-sha",
                self._make_receipt(self.base_sha, ("nsh_slot",)),
                "receipt-sha-mismatch",
            ),
            (
                "zero-executed",
                self._make_receipt(head_sha, ("nsh_slot",), executed=0),
                "empty-probe-count:nsh_slot:0",
            ),
            (
                "skipped-probe",
                self._make_receipt(head_sha, ("nsh_slot",), executed=2, skipped=1),
                "skipped-probes-forbidden:nsh_slot:1",
            ),
            (
                "dirty-receipt",
                self._make_receipt(head_sha, ("nsh_slot",), worktree_dirty=True),
                "receipt-dirty-worktree",
            ),
        ):
            with self.subTest(case=label):
                verdict = classifier.classify_merge_diff(
                    self.root,
                    base_ref="main",
                    head_ref=head_sha,
                    receipt_paths=[receipt],
                )
                self.assertFalse(verdict["fastLaneEligible"])
                self.assertTrue(
                    any(expected_err in r for r in verdict["reasons"]),
                    verdict["reasons"],
                )

    def test_trusted_base_tip_policy_wins_even_when_branch_is_behind_main(self):
        # Branch starts from initial base_sha, then main advances and tightens `existing` style budget to 0.
        self.git("checkout", "-q", "-b", "stale-branch", self.base_sha)
        self._write(
            "clients/nsh/features/existing/Panel.tsx",
            "export function Panel() { return <div style={{ gap: 8 }}>ok on old base</div>; }\n",
        )
        self.git("add", ".")
        self.git("commit", "-qm", "use old style allowance")
        branch_sha = self.git("rev-parse", "HEAD").strip()

        # Now main tightens `existing` feature budget to 0!
        self.git("checkout", "-q", "main")
        tightened = {
            "styles": 96,
            "layoutNumbers": 48,
            "overlaps": 2,
            "features": {"existing": {"styles": 0, "layoutNumbers": 0, "overlaps": 0}},
        }
        self._write(
            "clients/nsh/verification/style-budget.json",
            json.dumps(tightened, indent=2) + "\n",
        )
        self.git("add", ".")
        self.git("commit", "-qm", "tighten budget on main")

        verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=branch_sha,
            receipt_paths=[self._make_receipt(branch_sha, ("nsh_slot",))],
        )
        self.assertFalse(verdict["fastLaneEligible"])
        self.assertTrue(
            any("style-budget-ceiling-increase:measured.existing" in r for r in verdict["reasons"]),
            verdict["reasons"],
        )

    def test_p1_3_non_product_reference_fixture_and_unverified_receipts_block_fast_lane(self):
        self.git("checkout", "-q", "-b", "ref-receipt-reject", self.base_sha)
        self._write("clients/nsh/features/notes/index.ts", "export const notes = 1;\n")
        self.git("add", ".")
        self.git("commit", "-qm", "notes")
        head_sha = self.git("rev-parse", "HEAD").strip()

        ref_receipt = self._make_receipt(head_sha, ("nsh_slot",), backend_mode="reference_fixture")
        ref_verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=head_sha,
            receipt_paths=[ref_receipt],
        )
        self.assertFalse(ref_verdict["fastLaneEligible"])
        self.assertEqual(ref_verdict["lane"], "1-round-guarded-cr")
        self.assertTrue(
            any("non-product-receipt:" in r for r in ref_verdict["reasons"]),
            ref_verdict["reasons"],
        )

        mixed_surface_receipt = self._make_receipt(
            head_sha,
            ("nsh_slot",),
            backend_mode="product",
            surface_backend_mode="unverified_missing_product_module",
        )
        mixed_verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=head_sha,
            receipt_paths=[mixed_surface_receipt],
        )
        self.assertFalse(mixed_verdict["fastLaneEligible"])
        self.assertEqual(mixed_verdict["lane"], "1-round-guarded-cr")
        self.assertIn(
            "non-product-surface-receipt:nsh_slot:unverified_missing_product_module",
            mixed_verdict["reasons"],
        )

    def test_p1_5_rust_file_in_nsh_features_and_nested_extra_generated_domain_are_denied(self):
        # 1. Handwritten `.rs` inside `clients/nsh/features/notes/hand.rs` must be rejected before feature allowlist.
        self.git("checkout", "-q", "-b", "p1-5-rust-in-feature", self.base_sha)
        self._write("clients/nsh/features/notes/hand.rs", "pub fn handler() {}\n")
        self.git("add", ".")
        self.git("commit", "-qm", "sneaky rust in feature")
        rs_sha = self.git("rev-parse", "HEAD").strip()
        rs_verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=rs_sha,
            receipt_paths=[self._make_receipt(rs_sha, ("nsh_slot",))],
        )
        self.assertFalse(rs_verdict["fastLaneEligible"])
        self.assertEqual(rs_verdict["lane"], "1-round-guarded-cr")
        self.assertIn(
            "rust-edit-outside-domains:clients/nsh/features/notes/hand.rs",
            rs_verdict["reasons"],
        )

        # 2. Valid composition + exact canonical generated `notes.ts` + nested `generated/domains/extra/notes.ts` bypass.
        self.git("checkout", "-q", "-b", "p1-5-nested-generated", self.base_sha)
        composition = {
            "schemaVersion": 1,
            "feature": "notes",
            "steps": [{"id": "readPing", "operation": "domain._ping.get"}],
        }
        self._write(
            "schemas/domain-compositions/notes.json",
            json.dumps(composition, indent=2) + "\n",
        )
        self._write(
            "clients/nsh/generated/domains/notes.ts",
            classifier.render_declarative_composition_ts(composition),
        )
        self._write(
            "clients/nsh/generated/domains/extra/notes.ts",
            'import "areal-nsh-native";\n',
        )
        self.git("add", ".")
        self.git("commit", "-qm", "nested extra generated file")
        gen_sha = self.git("rev-parse", "HEAD").strip()
        gen_verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=gen_sha,
            receipt_paths=[self._make_receipt(gen_sha, ("host", "relay", "nsh_slot"))],
        )
        self.assertFalse(gen_verdict["fastLaneEligible"])
        self.assertEqual(gen_verdict["lane"], "1-round-guarded-cr")
        self.assertIn(
            "outside-fast-lane-scope:clients/nsh/generated/domains/extra/notes.ts",
            gen_verdict["reasons"],
        )

    def test_p1_6_ts_ast_catches_unicode_escapes_shadowed_bindings_dynamic_imports_and_nested_jsx_styles(
        self,
    ):
        # 1. ES6 `\u{6e}` code-point escape in module specifier.
        self.git("checkout", "-q", "-b", "p1-6-unicode-escape", self.base_sha)
        self._write(
            "clients/nsh/features/notes/escape.ts",
            'import "areal-nsh-\\u{6e}ative";\nexport const x = 1;\n',
        )
        self.git("add", ".")
        self.git("commit", "-qm", "unicode escape native import")
        esc_sha = self.git("rev-parse", "HEAD").strip()
        esc_verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=esc_sha,
            receipt_paths=[self._make_receipt(esc_sha, ("nsh_slot",))],
        )
        self.assertEqual(esc_verdict["status"], "rejected")
        self.assertFalse(esc_verdict["fastLaneEligible"])
        self.assertIn(
            "forbidden-areal-nsh-native-import",
            {v["rule"] for v in esc_verdict["hardViolations"]},
        )

        # 2. Inner-scope shadowed `const dep` binding in `import(dep)`.
        self.git("checkout", "-q", "-b", "p1-6-shadowed-dep", self.base_sha)
        self._write(
            "clients/nsh/features/notes/shadow.ts",
            'const dep = "./safe";\n'
            "export function render() {\n"
            '  const dep = "areal-nsh-native";\n'
            "  return import(dep);\n"
            "}\n",
        )
        self.git("add", ".")
        self.git("commit", "-qm", "shadowed dynamic import")
        sh_sha = self.git("rev-parse", "HEAD").strip()
        sh_verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=sh_sha,
            receipt_paths=[self._make_receipt(sh_sha, ("nsh_slot",))],
        )
        self.assertEqual(sh_verdict["status"], "rejected")
        self.assertFalse(sh_verdict["fastLaneEligible"])
        self.assertEqual(sh_verdict["lane"], "1-round-guarded-cr")
        self.assertIn(
            "forbidden-areal-nsh-native-import",
            {v["rule"] for v in sh_verdict["hardViolations"]},
        )

        # Even a benign non-string-literal dynamic `import(expr)` or `require(expr)` routes to Guarded Lane!
        self.git("checkout", "-q", "-b", "p1-6-benign-dyn", self.base_sha)
        self._write(
            "clients/nsh/features/notes/safe.ts",
            "export const safe = 1;\n",
        )
        self._write(
            "clients/nsh/features/notes/dyn.ts",
            'const dep = "./safe";\nexport const load = () => import(dep);\n',
        )
        self.git("add", ".")
        self.git("commit", "-qm", "benign dynamic import")
        dyn_sha = self.git("rev-parse", "HEAD").strip()
        dyn_verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=dyn_sha,
            receipt_paths=[self._make_receipt(dyn_sha, ("nsh_slot",))],
        )
        self.assertFalse(dyn_verdict["fastLaneEligible"])
        self.assertEqual(dyn_verdict["lane"], "1-round-guarded-cr")
        self.assertTrue(
            any(r.startswith("non-literal-dynamic-import:") for r in dyn_verdict["reasons"]),
            dyn_verdict["reasons"],
        )

        # 3. Nested JSX inside attribute expression `<div ref={() => <div style={{width: 20}} />} />`.
        nested_jsx = "export const View = () => <div ref={() => <div style={{width: 20}} />} />;\n"
        self.assertEqual(
            classifier.measure_jsx_styles(nested_jsx, "View.tsx"),
            {"styles": 1, "layoutNumbers": 1, "overlaps": 0},
        )
        self.git("checkout", "-q", "-b", "p1-6-nested-jsx", self.base_sha)
        self._write("clients/nsh/features/notes/View.tsx", nested_jsx)
        self.git("add", ".")
        self.git("commit", "-qm", "nested jsx style in ref callback")
        jsx_sha = self.git("rev-parse", "HEAD").strip()
        jsx_verdict = classifier.classify_merge_diff(
            self.root,
            base_ref="main",
            head_ref=jsx_sha,
            receipt_paths=[self._make_receipt(jsx_sha, ("nsh_slot",))],
        )
        self.assertFalse(jsx_verdict["fastLaneEligible"])
        self.assertEqual(jsx_verdict["lane"], "1-round-guarded-cr")
        self.assertIn(
            "style-budget-ceiling-increase:measured.notes.styles:1>0",
            jsx_verdict["reasons"],
        )
        self.assertIn(
            "style-budget-ceiling-increase:measured.notes.layoutNumbers:1>0",
            jsx_verdict["reasons"],
        )

    def test_p1_7_out_of_order_multi_hop_rust_aliases_cycles_and_ambiguities_are_rejected(self):
        # 1. Both declaration orders for `std` and `tokio` aliases must be rejected identically.
        for label, src, expected_rule in (
            (
                "out-of-order-std",
                'use t as v;\nuse std as t;\npub fn f() { let _ = v::fs::read("x"); }\n',
                "forbidden-std-io",
            ),
            (
                "in-order-std",
                'use std as t;\nuse t as v;\npub fn f() { let _ = v::fs::read("x"); }\n',
                "forbidden-std-io",
            ),
            (
                "out-of-order-tokio",
                'use b as c;\nuse a as b;\nuse tokio as a;\npub async fn f() { let _ = c::fs::read("x").await; }\n',
                "forbidden-tokio-io",
            ),
            (
                "in-order-tokio",
                'use tokio as a;\nuse a as b;\nuse b as c;\npub async fn f() { let _ = c::fs::read("x").await; }\n',
                "forbidden-tokio-io",
            ),
            (
                "out-of-order-type-and-mod",
                "type S = Inner;\n"
                "type Inner = m::StoreAlias;\n"
                "mod m { pub use crate::schedule_store::ScheduleStore as StoreAlias; }\n"
                "pub fn f() { if false { let _ = S::open(todo!(), String::new()); } }\n",
                "forbidden-schedule-store",
            ),
            (
                "out-of-order-glob-alias",
                'use v::*;\nuse t as v;\nuse std as t;\npub fn f() { let _ = fs::read("x"); }\n',
                "forbidden-std-io",
            ),
            (
                "cyclic-alias",
                "use b as a;\nuse a as b;\npub struct Clean;\n",
                "forbidden-cyclic-rust-alias",
            ),
            (
                "ambiguous-same-scope-alias",
                "use core as x;\nuse alloc as x;\npub struct Clean;\n",
                "forbidden-ambiguous-rust-alias",
            ),
            (
                "crate-root-alias-from-submodule",
                'use std as t;\nmod inner { pub fn f() { let _ = crate::t::fs::read("x"); } }\n',
                "forbidden-std-io",
            ),
        ):
            with self.subTest(case=label):
                violations = classifier.scan_rust_forbidden_helpers(
                    src, f"core/host/src/domains/{label}.rs"
                )
                self.assertIn(expected_rule, {v["rule"] for v in violations}, violations)

        # Legitimate single-segment `use crate::<item>;`, `use super::<item>;`, and `pub use self::<item>;`
        # inside non-root domain submodules (`core/host/src/domains/ping.rs`) must NOT self-loop as cyclic!
        clean_submodule_src = (
            "use super::{DomainExecutionContext, DomainHandlerError};\n"
            "use crate::domain_struct;\n"
            "pub use self::local_dto;\n"
            "domain_struct! { pub struct PingEchoParams { pub message: String } }\n"
        )
        self.assertEqual(
            classifier.scan_rust_forbidden_helpers(
                clean_submodule_src, "core/host/src/domains/ping.rs"
            ),
            [],
        )


if __name__ == "__main__":
    unittest.main()
