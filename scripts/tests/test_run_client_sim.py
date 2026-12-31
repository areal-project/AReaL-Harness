"""Tests for the Node simulation runner honoring AREAL_SIM_SEED."""

import json
import os
import subprocess
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
RUNNER = ROOT / "scripts/run-client-sim.mjs"


class RunClientSimTests(unittest.TestCase):
    def run_sim(
        self, env_override: dict[str, str] | None = None
    ) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ)
        env.pop("AREAL_SIM_SEED", None)
        if env_override:
            env.update(env_override)
        return subprocess.run(
            ["node", str(RUNNER)],
            cwd=ROOT,
            env=env,
            text=True,
            capture_output=True,
            timeout=15,
        )

    def test_runs_exact_requested_seed(self):
        result = self.run_sim({"AREAL_SIM_SEED": "999"})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        payload = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(payload["seed"], 999)
        self.assertGreater(payload["executedSteps"], 0)

    def test_fails_closed_on_invalid_seed(self):
        result = self.run_sim({"AREAL_SIM_SEED": "not-a-number"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("AREAL_SIM_SEED", result.stderr)

    def test_uses_default_seed_when_env_absent(self):
        result = self.run_sim()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        payload = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(payload["seed"], 1)


if __name__ == "__main__":
    unittest.main()
