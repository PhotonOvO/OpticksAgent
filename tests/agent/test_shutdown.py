"""Real child processes simulate shutdown failures without hanging a GPU."""
import os
from pathlib import Path
import sys
import tempfile
import unittest

from tools.validation.cli import execute


COMPLETE = "print('[CSM_AUTOMATION] marker=complete mode=test frames=40', flush=True)\n"
BEGIN = "print('[MGIP_SHUTDOWN] begin', flush=True)\n"
RELEASED = "print('[MGIP_SHUTDOWN] app-released', flush=True)\n"
NORMAL = COMPLETE + BEGIN + RELEASED


class ShutdownTest(unittest.TestCase):
    def run_child(self, script, total=5, shutdown_timeout=2):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            evidence = {}
            code = execute([sys.executable, "-u", "-c", "import os,time,atexit,signal\n" + script],
                           root, root / "log", total, shutdown=evidence,
                           shutdown_timeout=shutdown_timeout)
            return code, evidence

    def test_waits_through_atexit(self):
        code, record = self.run_child(NORMAL + "atexit.register(time.sleep, 0.12)")
        self.assertEqual(code, 0)
        self.assertEqual(record["status"], "PASS")
        self.assertGreater(record["shutdown_s"], 0.07)
        self.assertEqual(record["last_render_marker"], "complete")

    def test_after_release_failure(self):
        code, record = self.run_child(NORMAL + "atexit.register(os._exit, 17)")
        self.assertEqual(code, 17)
        self.assertEqual(record["last_phase"], "process_exit")
        self.assertEqual(record["status"], "FAIL")

    @unittest.skipUnless(os.name == "posix", "POSIX signal termination")
    def test_terminated_during_release(self):
        code, record = self.run_child(COMPLETE + BEGIN + "os.kill(os.getpid(),signal.SIGTERM)")
        self.assertLess(code, 0)
        self.assertEqual(record["signal"], "SIGTERM")
        self.assertEqual(record["last_phase"], "app_shutdown")
        self.assertEqual(record["status"], "FAIL")

    def test_no_false_success(self):
        for script in (COMPLETE, COMPLETE + RELEASED + BEGIN, NORMAL + BEGIN,
                       NORMAL + "print('ERROR: AddressSanitizer: heap-use-after-free')"):
            with self.subTest(script=script):
                code, record = self.run_child(script)
                self.assertEqual(code, 0)
                self.assertEqual(record["status"], "FAIL")

    def test_hangs_are_bounded(self):
        for prefix, phase in [("", "render"), (COMPLETE, "leaving_loop"),
                              (COMPLETE + BEGIN, "app_shutdown"), (NORMAL, "process_exit")]:
            with self.subTest(phase=phase):
                code, record = self.run_child(prefix + "time.sleep(20)",
                                              total=3 if prefix else 0.3, shutdown_timeout=0.2)
                self.assertIsNone(code)
                self.assertEqual(record["issue"], "timeout during " + phase)
                self.assertEqual(record["timeout_kind"], "shutdown" if prefix else "total")
                self.assertLess(record["elapsed_s"], 2)

    def test_compute_requires_its_own_completion(self):
        for marker, expected in (("[GPUHarness] complete", "PASS"),
                                 ("[CSM_AUTOMATION] marker=complete frames=40", "FAIL")):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                record = {}
                code = execute([sys.executable, "-c", f"print('{marker}')\n" + BEGIN + RELEASED],
                               root, root / "log", 5, shutdown=record, compute=True)
                self.assertEqual(code, 0)
                self.assertEqual(record["status"], expected)
