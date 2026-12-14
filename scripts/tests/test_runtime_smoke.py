import base64
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location(
    "runtime_smoke", Path(__file__).resolve().parents[1] / "runtime-smoke.py"
)
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


def page(data=b"", stream="stdout", **fields):
    chunks = [{"stream": stream, "dataBase64": base64.b64encode(data)}] if data else []
    return dict(chunks=chunks, nextCursor="next", gap=False, truncated=False, closed=False) | fields


class LeaderPidTests(unittest.TestCase):
    def test_waits_for_complete_stdout_line_across_pages(self):
        runtime = Mock()
        runtime.receive.side_effect = [
            page(),
            page(b"99\n", "stderr", nextCursor="err"),
            page(b"12", nextCursor="part"),
            page(b"3\n"),
        ]
        self.assertEqual(smoke.read_leader_pid(runtime, "p"), 123)
        requests = [c.args[1] for c in runtime.send.call_args_list]
        self.assertEqual([r.get("after") for r in requests], [None, "next", "err", "part"])
        self.assertTrue(all(r["waitMs"] <= 1000 and r["processId"] == "p" for r in requests))

    def test_empty_pages_share_a_single_deadline(self):
        runtime = Mock()
        now = 0

        def receive(request, timeout):
            nonlocal now
            self.assertEqual(timeout, 5 - now)
            now += 1
            return page()

        runtime.receive.side_effect = receive
        with patch.object(smoke.time, "monotonic", lambda: now):
            with self.assertRaisesRegex(AssertionError, "leader PID.*timeout.*next"):
                smoke.read_leader_pid(runtime, "p")
        self.assertEqual(now, 5)

    def test_rejects_lost_output_early_exit_and_invalid_pid(self):
        for result in (
            page(b"13\n", gap=True),
            page(b"13\n", truncated=True),
            page(b"13", closed=True),
            page(b"13\n", "pty", closed=True),
            page(b"1\n"),
            page(b"bad\n"),
        ):
            with self.subTest(result=result):
                runtime = Mock()
                runtime.receive.return_value = result
                with self.assertRaisesRegex(AssertionError, "leader PID.*next"):
                    smoke.read_leader_pid(runtime, "p")
                runtime.receive.assert_called_once()
