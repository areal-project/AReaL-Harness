"""Unit and live synthetic CLI tests for scripts/perf-abba-gate.py."""

from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/perf-abba-gate.py"
SPEC = importlib.util.spec_from_file_location("perf_abba_gate", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
gate = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = gate
SPEC.loader.exec_module(gate)


def _sample(label: str, r: int, slot: int, wall_ms: float, rss_mib: float = 32.0, rc: int = 0):
    return gate.SampleMeasurement(
        label=label,
        round_index=r,
        slot_index=slot,
        wall_ms=wall_ms,
        peak_rss_mib=rss_mib,
        exit_code=rc,
        timed_out=False,
        stderr_excerpt="" if rc == 0 else f"boom rc={rc}",
    )


class PerfAbbaGateUnitTests(unittest.TestCase):
    def test_normalize_ru_maxrss_darwin_vs_linux(self):
        # 250 MiB = 262_144_000 bytes (Darwin) = 256_000 KiB (Linux).
        darwin_mib = gate.normalize_ru_maxrss_to_mib(250 * 1024 * 1024, "darwin")
        linux_mib = gate.normalize_ru_maxrss_to_mib(250 * 1024, "linux")
        self.assertAlmostEqual(darwin_mib, 250.0, places=6)
        self.assertAlmostEqual(linux_mib, 250.0, places=6)
        with self.assertRaises(ValueError):
            gate.normalize_ru_maxrss_to_mib(-1, "darwin")

    def test_parse_usr_bin_time_darwin_and_linux(self):
        darwin_stderr = (
            "app warning line\n"
            "        0.12 real         0.08 user         0.02 sys\n"
            "           52428800  maximum resident set size\n"
            "                  0  average shared memory size\n"
        )
        linux_stderr = (
            "app warning line\n"
            '\tCommand being timed: "/bin/sh -c true"\n'
            "\tUser time (seconds): 0.08\n"
            "\tMaximum resident set size (kbytes): 51200\n"
            "\tExit status: 0\n"
        )
        self.assertAlmostEqual(gate.parse_usr_bin_time_rss_mib(darwin_stderr, "darwin"), 50.0)
        self.assertAlmostEqual(gate.parse_usr_bin_time_rss_mib(linux_stderr, "linux"), 50.0)
        self.assertIsNone(gate.parse_usr_bin_time_rss_mib("no rss here", "darwin"))
        self.assertIsNone(gate.parse_usr_bin_time_rss_mib("no rss here", "linux"))

    def test_abba_schedule_exact_interleaving_and_warmup(self):
        events: list[tuple[str, int, int]] = []

        def fake_runner(cmd, *, label, round_index, slot_index, **kwargs):
            events.append((label, round_index, slot_index))
            return _sample(label, round_index, slot_index, wall_ms=10.0, rss_mib=20.0)

        report = gate.execute_gate(
            cmd_a="echo A",
            cmd_b="echo B",
            rounds=3,
            warmup=1,
            runner=fake_runner,
        )
        self.assertEqual(report["exitCode"], gate.EXIT_PASS)
        self.assertEqual(report["verdict"], "PASS")
        # 2 warmup runs (A, B) + 3 * 4 measured ABBA slots = 14 calls total.
        self.assertEqual(len(events), 14)
        self.assertEqual([e[0] for e in events[:2]], ["A", "B"])
        self.assertEqual(
            report["schedule"],
            ["A", "B", "B", "A", "A", "B", "B", "A", "A", "B", "B", "A"],
        )
        self.assertEqual(report["baseline"]["count"], 6)
        self.assertEqual(report["candidate"]["count"], 6)

    def test_abba_cancels_linear_drift_pass(self):
        # Simulate +5.0 ms linear thermal drift per measured slot where A and B have identical true cost.
        slot_counter = {"n": 0}

        def drifting_runner(cmd, *, label, round_index, slot_index, **kwargs):
            if cmd == "warmup":
                return _sample(label, round_index, slot_index, wall_ms=100.0)
            t = 100.0 + 5.0 * slot_counter["n"]
            slot_counter["n"] += 1
            return _sample(label, round_index, slot_index, wall_ms=t)

        report = gate.execute_gate(
            cmd_a="base",
            cmd_b="cand",
            rounds=3,
            warmup=0,
            max_regression_pct=5.0,
            runner=drifting_runner,
        )
        comp = report["comparison"]
        self.assertEqual(report["verdict"], "PASS")
        self.assertEqual(comp["roundDeltasMs"], [0.0, 0.0, 0.0])
        self.assertEqual(comp["pairedMedianDeltaMs"], 0.0)
        self.assertFalse(comp["consistentRegression"])

    def test_abba_consistent_regression_fails_with_exit_1(self):
        def slow_b_runner(cmd, *, label, round_index, slot_index, **kwargs):
            wall = 100.0 if label == "A" else 130.0
            return _sample(label, round_index, slot_index, wall_ms=wall, rss_mib=40.0)

        report = gate.execute_gate(
            cmd_a="base",
            cmd_b="cand",
            rounds=3,
            warmup=1,
            max_regression_pct=10.0,
            runner=slow_b_runner,
        )
        self.assertEqual(report["exitCode"], gate.EXIT_REGRESSED)
        self.assertEqual(report["verdict"], "REGRESSED")
        comp = report["comparison"]
        self.assertAlmostEqual(comp["medianRatio"], 1.3, places=4)
        self.assertAlmostEqual(comp["medianRegressionPct"], 30.0, places=4)
        self.assertAlmostEqual(comp["pairedMedianDeltaMs"], 30.0, places=4)
        self.assertEqual(comp["positiveRounds"], 3)
        self.assertTrue(comp["consistentRegression"])

    def test_abba_noisy_jitter_within_mad_is_noise_suppressed(self):
        # Round 1: B much faster (-20ms); Round 2: B slightly slower (+15ms); Round 3: huge spike (+80ms)
        # Median delta = +15ms, MAD = median(|-20-15|, |15-15|, |80-15|) = 35ms > 15ms -> noisy!
        a_vals = [100.0, 100.0, 100.0, 100.0, 100.0, 100.0]
        b_vals = [80.0, 80.0, 115.0, 115.0, 180.0, 180.0]
        comp = gate.evaluate_abba_comparison(a_vals, b_vals, max_regression_pct=10.0)
        self.assertTrue(comp["exceedsThreshold"])
        self.assertAlmostEqual(comp["pairedMedianDeltaMs"], 15.0)
        self.assertAlmostEqual(comp["pairedDeltaMadMs"], 35.0)
        self.assertFalse(comp["consistentRegression"])
        self.assertTrue(comp["noiseSuppressed"])

    def test_single_cmd_budget_ms_and_rss_ceiling(self):
        def steady_runner(cmd, *, label, round_index, slot_index, **kwargs):
            return _sample(label, round_index, slot_index, wall_ms=42.0, rss_mib=128.5)

        ok = gate.execute_gate(
            cmd="work",
            rounds=3,
            warmup=0,
            budget_ms=50.0,
            max_rss_mib=250.0,
            runner=steady_runner,
        )
        self.assertEqual(ok["exitCode"], gate.EXIT_PASS)
        self.assertEqual(ok["target"]["count"], 3)

        slow = gate.execute_gate(
            cmd="work",
            rounds=3,
            warmup=0,
            budget_ms=30.0,
            max_rss_mib=250.0,
            runner=steady_runner,
        )
        self.assertEqual(slow["exitCode"], gate.EXIT_REGRESSED)
        self.assertTrue(any("latency budget exceeded" in f for f in slow["failures"]))

        oom = gate.execute_gate(
            cmd="work",
            rounds=3,
            warmup=0,
            budget_ms=50.0,
            max_rss_mib=100.0,
            runner=steady_runner,
        )
        self.assertEqual(oom["exitCode"], gate.EXIT_REGRESSED)
        self.assertTrue(any("peak RSS ceiling exceeded" in f for f in oom["failures"]))

    def test_invalid_command_failure_returns_exit_2(self):
        # Failure during warmup.
        def warmup_fail(cmd, *, label, round_index, slot_index, **kwargs):
            return _sample(label, round_index, slot_index, wall_ms=5.0, rc=17)

        r1 = gate.execute_gate(cmd="bad", rounds=2, warmup=1, runner=warmup_fail)
        self.assertEqual(r1["exitCode"], gate.EXIT_INVALID)
        self.assertEqual(r1["verdict"], "INVALID_COMMAND_FAILURE")
        self.assertEqual(r1["error"]["phase"], "warmup")
        self.assertEqual(r1["error"]["exitCode"], 17)

        # Failure during measured ABBA slot.
        calls = {"n": 0}

        def measured_fail(cmd, *, label, round_index, slot_index, **kwargs):
            calls["n"] += 1
            rc = 9 if calls["n"] == 3 else 0
            return _sample(label, round_index, slot_index, wall_ms=5.0, rc=rc)

        r2 = gate.execute_gate(cmd_a="a", cmd_b="b", rounds=2, warmup=0, runner=measured_fail)
        self.assertEqual(r2["exitCode"], gate.EXIT_INVALID)
        self.assertEqual(r2["verdict"], "INVALID_COMMAND_FAILURE")
        self.assertEqual(r2["error"]["phase"], "measured")
        self.assertEqual(r2["error"]["exitCode"], 9)

    def test_sccache_rust_counts_and_delta_checks(self):
        real_schema = {
            "stats": {
                "cache_hits": {"counts": {"Rust": 45, "C": 10}, "adv_counts": {}},
                "cache_misses": {"counts": {"Rust": 5, "C": 2}, "adv_counts": {}},
            }
        }
        self.assertEqual(gate.parse_sccache_rust_counts(real_schema), (45, 5))

        delta_ok = gate.compute_sccache_delta((10, 2), (19, 3), min_hit_pct=85.0)
        self.assertTrue(delta_ok["passed"])
        self.assertAlmostEqual(delta_ok["hitPct"], 90.0)

        delta_low = gate.compute_sccache_delta((10, 2), (15, 7), min_hit_pct=80.0)
        self.assertFalse(delta_low["passed"])
        self.assertAlmostEqual(delta_low["hitPct"], 50.0)

        delta_zero = gate.compute_sccache_delta((10, 2), (10, 2), min_hit_pct=50.0)
        self.assertFalse(delta_zero["passed"])
        self.assertIsNone(delta_zero["hitPct"])

        delta_reset = gate.compute_sccache_delta((10, 2), (4, 1), min_hit_pct=50.0)
        self.assertTrue(delta_reset["counterReset"])
        self.assertFalse(delta_reset["passed"])

    def test_sccache_end_to_end_with_fake_binary(self):
        with tempfile.TemporaryDirectory(prefix="areal-abba-sccache-") as tmp:
            tmp_path = Path(tmp)
            state_file = tmp_path / "sccache_state.txt"
            state_file.write_text("0\n", encoding="utf-8")
            fake_sccache = tmp_path / "sccache"
            fake_sccache.write_text(
                "#!/bin/sh\n"
                f'n=$(cat "{state_file}")\n'
                'if [ "$n" = "0" ]; then\n'
                f'  echo 1 > "{state_file}"\n'
                '  echo \'{"stats":{"cache_hits":{"counts":{"Rust":10}},"cache_misses":{"counts":{"Rust":2}}}}\'\n'
                "else\n"
                '  echo \'{"stats":{"cache_hits":{"counts":{"Rust":19}},"cache_misses":{"counts":{"Rust":3}}}}\'\n'
                "fi\n",
                encoding="utf-8",
            )
            fake_sccache.chmod(fake_sccache.stat().st_mode | stat.S_IXUSR)

            json_out = tmp_path / "receipt.json"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT),
                    "--cmd",
                    "true",
                    "--rounds",
                    "2",
                    "--warmup",
                    "0",
                    "--min-sccache-rust-hit-pct",
                    "85",
                    "--sccache-bin",
                    str(fake_sccache),
                    "--json-out",
                    str(json_out),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr + proc.stdout)
            receipt = json.loads(json_out.read_text(encoding="utf-8"))
            self.assertEqual(receipt["verdict"], "PASS")
            self.assertAlmostEqual(receipt["sccache"]["hitPct"], 90.0)
            self.assertIn("Perf ABBA Gate [SINGLE] -> PASS", proc.stdout)

    def test_live_cli_synthetic_abba_pass_regress_and_invalid(self):
        with tempfile.TemporaryDirectory(prefix="areal-abba-live-") as tmp:
            tmp_path = Path(tmp)
            pass_json = tmp_path / "pass.json"
            # 1. Identical fast commands -> PASS (exit 0) + real RSS captured.
            p_pass = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT),
                    "--cmd-a",
                    f"{sys.executable} -c 'pass'",
                    "--cmd-b",
                    f"{sys.executable} -c 'pass'",
                    "--rounds",
                    "2",
                    "--warmup",
                    "1",
                    "--max-regression-pct",
                    "50",
                    "--max-rss-mib",
                    "512",
                    "--json-out",
                    str(pass_json),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_pass.returncode, 0, msg=p_pass.stdout + p_pass.stderr)
            pass_doc = json.loads(pass_json.read_text(encoding="utf-8"))
            self.assertEqual(pass_doc["verdict"], "PASS")
            self.assertEqual(pass_doc["schedule"], ["A", "B", "B", "A", "A", "B", "B", "A"])
            self.assertGreater(pass_doc["candidate"]["peakRssMib"]["max"], 0.1)

            # 2. Candidate B clearly slower (+80ms sleep) -> REGRESSED (exit 1).
            reg_json = tmp_path / "reg.json"
            p_reg = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT),
                    "--cmd-a",
                    f"{sys.executable} -c 'import time; time.sleep(0.01)'",
                    "--cmd-b",
                    f"{sys.executable} -c 'import time; time.sleep(0.09)'",
                    "--rounds",
                    "2",
                    "--warmup",
                    "0",
                    "--max-regression-pct",
                    "20",
                    "--json-out",
                    str(reg_json),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_reg.returncode, 1, msg=p_reg.stdout + p_reg.stderr)
            reg_doc = json.loads(reg_json.read_text(encoding="utf-8"))
            self.assertEqual(reg_doc["verdict"], "REGRESSED")
            self.assertGreater(reg_doc["comparison"]["medianRegressionPct"], 20.0)

            # 3. Failing command -> INVALID_COMMAND_FAILURE (exit 2).
            p_inv = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT),
                    "--cmd",
                    "echo failing-stderr >&2; exit 42",
                    "--rounds",
                    "1",
                    "--warmup",
                    "0",
                    "--json",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_inv.returncode, 2, msg=p_inv.stdout + p_inv.stderr)
            inv_doc = json.loads(p_inv.stdout)
            self.assertEqual(inv_doc["verdict"], "INVALID_COMMAND_FAILURE")
            self.assertEqual(inv_doc["error"]["exitCode"], 42)
            self.assertIn("failing-stderr", inv_doc["error"]["stderrExcerpt"])

            # 4. Verify `/usr/bin/time` backend works on POSIX when `/usr/bin/time` exists.
            if Path("/usr/bin/time").is_file() and os.access("/usr/bin/time", os.X_OK):
                p_time = subprocess.run(
                    [
                        sys.executable,
                        str(SCRIPT),
                        "--cmd",
                        f"{sys.executable} -c 'pass'",
                        "--rounds",
                        "1",
                        "--warmup",
                        "0",
                        "--rss-backend",
                        "usr-bin-time",
                        "--max-rss-mib",
                        "512",
                        "--json",
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(p_time.returncode, 0, msg=p_time.stdout + p_time.stderr)
                time_doc = json.loads(p_time.stdout)
                self.assertEqual(time_doc["rssBackend"], "usr-bin-time")
                self.assertGreater(time_doc["target"]["peakRssMib"]["max"], 0.1)


if __name__ == "__main__":
    unittest.main()
