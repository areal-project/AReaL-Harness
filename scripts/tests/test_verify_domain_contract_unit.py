"""Clean setup-node unit tests for scripts/verify-domain-contract.mjs (no GUI/Noise install required)."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
HARNESS_MJS = ROOT / "scripts/verify-domain-contract.mjs"
CLASSIFIER_PY = ROOT / "scripts/classify-fast-lane.py"


class VerifyDomainContractUnitTests(unittest.TestCase):
    def setUp(self):
        self.node = shutil.which("node")
        self.assertIsNotNone(self.node, "node runtime is required")

    def _run_node_eval(self, cwd: Path, script: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [self.node, "--input-type=module", "-e", script],
            cwd=cwd,
            capture_output=True,
            text=True,
            check=False,
        )

    def test_cli_flags_frozen_182_schema_and_static_rust_checks_in_current_checkout(self):
        proc = self._run_node_eval(
            ROOT,
            f"""
import assert from "node:assert/strict";
import {{
  ALLOWED_DESKTOP_TICKET_ORIGINS,
  EXPECTED_LEGACY_RPC_COUNTS,
  LEGACY_ELECTRON_ORIGIN,
  NSH_DESKTOP_ORIGIN,
  parseCliArgs,
  verifyFrozenLegacyProtocolSchema,
}} from {json.dumps(HARNESS_MJS.as_uri())};

assert.deepEqual(ALLOWED_DESKTOP_TICKET_ORIGINS, ["areal-nsh://app", "areal-ui://app"]);
assert.equal(NSH_DESKTOP_ORIGIN, "areal-nsh://app");
assert.equal(LEGACY_ELECTRON_ORIGIN, "areal-ui://app");

const parsed = parseCliArgs([
  "--surfaces",
  "host,legacy_electron",
  "--receipt-out",
  "/tmp/r.json",
  "--max-warm-ms",
  "5000",
  "--require-product",
]);
assert.deepEqual(parsed.surfaces, ["host", "legacy_electron"]);
assert.equal(parsed.requireProductReceipt, true);
assert.throws(() => parseCliArgs(["--bogus"]), /Unknown CLI argument/);

const conformance = verifyFrozenLegacyProtocolSchema({json.dumps(str(ROOT))});
assert.deepEqual(conformance.counts, EXPECTED_LEGACY_RPC_COUNTS);
console.log("OK");
""",
        )
        self.assertEqual(proc.returncode, 0, f"{proc.stdout}\n{proc.stderr}")
        self.assertIn("OK", proc.stdout)

    def test_clean_single_worktree_setup_node_checkout_has_no_sibling_worktree_leak(self):
        """Reproduce single-worktree `setup-node`-only checkout without GUI/Noise node_modules."""
        with tempfile.TemporaryDirectory(
            prefix="areal-single-worktree-setup-node-", ignore_cleanup_errors=True
        ) as tmp:
            isolated = Path(tmp).resolve() / "checkout"
            (isolated / "scripts").mkdir(parents=True)
            (isolated / "schemas").mkdir(parents=True)
            (isolated / "clients/gui/packages/remote/src").mkdir(parents=True)
            (isolated / "clients/nsh/app-shell").mkdir(parents=True)
            (isolated / "core/host/src/domains").mkdir(parents=True)

            shutil.copy2(HARNESS_MJS, isolated / "scripts/verify-domain-contract.mjs")
            shutil.copy2(CLASSIFIER_PY, isolated / "scripts/classify-fast-lane.py")
            shutil.copy2(ROOT / "package.json", isolated / "package.json")
            shutil.copy2(
                ROOT / "schemas/areal-host-protocol-v1.json",
                isolated / "schemas/areal-host-protocol-v1.json",
            )
            shutil.copy2(
                ROOT / "schemas/areal-core-v1.json",
                isolated / "schemas/areal-core-v1.json",
            )
            shutil.copy2(
                ROOT / "clients/gui/scripts/host-protocol-schema-registry.cjs",
                isolated / "scripts/host-protocol-schema-registry.cjs",
            )
            shutil.copy2(
                ROOT / "clients/gui/packages/remote/src/channel.mjs",
                isolated / "clients/gui/packages/remote/src/channel.mjs",
            )

            # Expose ONLY `setup-node` root `node_modules` (`ajv`, `ws`) — zero `clients/gui/node_modules`!
            root_nm = ROOT / "node_modules"
            self.assertTrue(root_nm.is_dir(), "root setup-node node_modules must exist")
            (isolated / "node_modules").symlink_to(root_nm, target_is_directory=True)

            isolated_harness_uri = (isolated / "scripts/verify-domain-contract.mjs").as_uri()

            # 1. Pure static/CLI/schema/slot-failclosed imports and checks succeed without `@chainsafe/libp2p-noise`.
            static_proc = self._run_node_eval(
                isolated,
                f"""
import assert from "node:assert/strict";
import {{ writeFileSync }} from "node:fs";
import {{ join }} from "node:path";
import {{
  EXPECTED_LEGACY_RPC_COUNTS,
  parseCliArgs,
  runHeadlessNshSlotProbes,
  verifyFrozenLegacyProtocolSchema,
  verifyStaticRustForbiddenHelpers,
}} from {json.dumps(isolated_harness_uri)};

const root = {json.dumps(str(isolated))};
assert.deepEqual(parseCliArgs(["--surfaces", "host"]).surfaces, ["host"]);
const conformance = verifyFrozenLegacyProtocolSchema(root);
assert.deepEqual(conformance.counts, EXPECTED_LEGACY_RPC_COUNTS);

// Out-of-order Rust `use t as v; use std as t;` is caught statically in isolated checkout.
writeFileSync(
  join(root, "core/host/src/domains/sneaky.rs"),
  'use t as v;\\nuse std as t;\\npub fn f() {{ let _ = v::fs::read("x"); }}\\n',
);
const rustScan = verifyStaticRustForbiddenHelpers(root);
assert.equal(rustScan.passed, false);
assert.equal(rustScan.violations[0].rule, "forbidden-std-io");

// Missing product SlotContext module fails closed in product mode.
await assert.rejects(
  runHeadlessNshSlotProbes({{}}, {{ repoRoot: root, backendMode: "product" }}),
  /UNVERIFIED_MISSING_PRODUCT_MODULE/,
);
console.log("ISOLATED_SETUP_NODE_STATIC_OK");
""",
            )
            self.assertEqual(
                static_proc.returncode,
                0,
                f"Isolated setup-node static/CLI/schema checks failed:\n{static_proc.stdout}\n{static_proc.stderr}",
            )
            self.assertIn("ISOLATED_SETUP_NODE_STATIC_OK", static_proc.stdout)

            # 2. Attempting to start Relay/Noise runtime in the isolated `setup-node`-only checkout
            #    MUST fail closed (`ERR_MODULE_NOT_FOUND` for `@chainsafe/libp2p-noise`), proving
            #    zero sibling-worktree fallback leak!
            noise_proc = self._run_node_eval(
                isolated,
                f"""
import {{ startInProcessRelayServer }} from {json.dumps(isolated_harness_uri)};
await startInProcessRelayServer("/tmp/nonexistent-tls");
""",
            )
            self.assertNotEqual(
                noise_proc.returncode,
                0,
                "startInProcessRelayServer must not leak @chainsafe/libp2p-noise from sibling worktrees",
            )
            self.assertIn("@chainsafe/libp2p-noise", noise_proc.stderr)

            # 3. Mutating a legacy RPC name in `schemas/areal-host-protocol-v1.json` while keeping
            #    the 182 count unchanged is rejected when verified against baseline git commit!
            subprocess.run(["git", "init", "-q", "-b", "main"], cwd=isolated, check=True)
            subprocess.run(["git", "config", "user.name", "Fixture"], cwd=isolated, check=True)
            subprocess.run(
                ["git", "config", "user.email", "fixture@example.invalid"], cwd=isolated, check=True
            )
            subprocess.run(["git", "config", "commit.gpgsign", "false"], cwd=isolated, check=True)
            subprocess.run(
                ["git", "add", "schemas/areal-host-protocol-v1.json"], cwd=isolated, check=True
            )
            subprocess.run(["git", "commit", "-qm", "base-schema"], cwd=isolated, check=True)

            schema_doc = json.loads(
                (isolated / "schemas/areal-host-protocol-v1.json").read_text(encoding="utf-8")
            )
            for tr_data in schema_doc["x-current"].values():
                if "shell.subscribe" in tr_data["methods"]:
                    tr_data["methods"]["shell.subscribeRenamed"] = tr_data["methods"].pop(
                        "shell.subscribe"
                    )
            (isolated / "schemas/areal-host-protocol-v1.json").write_text(
                json.dumps(schema_doc), encoding="utf-8"
            )

            drift_proc = self._run_node_eval(
                isolated,
                f"""
import assert from "node:assert/strict";
import {{ verifyFrozenLegacyProtocolSchema }} from {json.dumps(isolated_harness_uri)};
assert.throws(
  () => verifyFrozenLegacyProtocolSchema({json.dumps(str(isolated))}, {{ baseRef: "main" }}),
  /frozen 182 legacy RPC method table drifted/,
);
console.log("SCHEMA_DRIFT_CAUGHT");
""",
            )
            self.assertEqual(
                drift_proc.returncode,
                0,
                f"Baseline 182-RPC drift check failed:\n{drift_proc.stdout}\n{drift_proc.stderr}",
            )
            self.assertIn("SCHEMA_DRIFT_CAUGHT", drift_proc.stdout)


if __name__ == "__main__":
    unittest.main()
