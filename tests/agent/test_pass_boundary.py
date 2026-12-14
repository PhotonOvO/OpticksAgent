import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parents[2] / "tools" / "check_pass_boundary.py"


def run(root, *extra):
    return subprocess.run([sys.executable, "-B", str(TOOL), "--root", str(root), *extra],
                          capture_output=True, text=True)


def write(root, rel, text):
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


class PassBoundaryTest(unittest.TestCase):
    def test_counts_binding_getters(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "render/passes/A.cpp", "\n".join([
                "void f() {",
                "  auto t = m_renderer->getCameraArgumentTable(0);",
                "  auto e = m_renderer->getSceneExtent();",
                "  auto c = m_renderer->getTemporalFrameCounter();",
                "  auto d = m_renderer->getDrawArgumentTable(0);",
                "}"]) + "\n")
            write(root, "render/passes/B.cpp",
                  "void g() { auto t = context.passBindings->cameraArgumentTable; }\n")
            first = run(root, "--update-baseline")
            self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
            baseline = json.loads((root / ".pass-boundary-baseline.json").read_text())
            signals = baseline["signals"]
            self.assertEqual(signals["binding_getter"]["total"], 4)
            self.assertEqual(signals["binding_getter"]["files"],
                             {"render/passes/A.cpp": 4})
            self.assertEqual(signals["renderer_deref"]["total"], 4)
            self.assertEqual(run(root).returncode, 0)

    def test_ratchet_blocks_regression_and_new_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "render/passes/A.cpp", "void f() { m_renderer->getSceneExtent(); }\n")
            self.assertEqual(run(root, "--update-baseline").returncode, 0)
            # Same file, one more getter: regression.
            write(root, "render/passes/A.cpp",
                  "void f() { m_renderer->getSceneExtent(); m_renderer->getDisplayExtent(); }\n")
            result = run(root)
            self.assertEqual(result.returncode, 1)
            self.assertIn("REGRESSION render/passes/A.cpp: 2 (baseline 1)", result.stdout)
            # A brand new pass must start clean.
            write(root, "render/passes/A.cpp", "void f() { m_renderer->getSceneExtent(); }\n")
            write(root, "render/passes/New.cpp",
                  "void h() { m_renderer->getCameraArgumentTable(0); }\n")
            result = run(root)
            self.assertEqual(result.returncode, 1)
            self.assertIn("render/passes/New.cpp", result.stdout)

    def test_update_baseline_refuses_increase(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "render/passes/A.cpp", "void f() { m_renderer->getSceneExtent(); }\n")
            self.assertEqual(run(root, "--update-baseline").returncode, 0)
            write(root, "render/passes/A.cpp",
                  "void f() { m_renderer->getSceneExtent(); m_renderer->getSceneExtent(); }\n")
            result = run(root, "--update-baseline")
            self.assertEqual(result.returncode, 1)
            self.assertIn("refused", result.stdout)
            baseline = json.loads((root / ".pass-boundary-baseline.json").read_text())
            self.assertEqual(baseline["signals"]["binding_getter"]["total"], 1)

    def test_per_file_increase_is_not_hidden_by_a_total_drop(self):
        # A migration that removes a site in one pass must not pay for a new site
        # in another: the total stays flat, so only the per-file comparison catches it.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "render/passes/A.cpp", "void f() { m_renderer->getSceneExtent(); }\n")
            self.assertEqual(run(root, "--update-baseline").returncode, 0)
            write(root, "render/passes/A.cpp", "void f() { }\n")
            write(root, "render/passes/New.cpp",
                  "void h() { m_renderer->getDisplayExtent(); }\n")
            result = run(root)
            self.assertEqual(result.returncode, 1)
            self.assertIn("per-file increase", result.stdout)
            self.assertIn("REGRESSION render/passes/New.cpp: 1 (baseline 0)", result.stdout)
            refused = run(root, "--update-baseline")
            self.assertEqual(refused.returncode, 1)
            self.assertIn("refused", refused.stdout)
            baseline = json.loads((root / ".pass-boundary-baseline.json").read_text())
            self.assertEqual(baseline["signals"]["binding_getter"]["total"], 1)

    def test_visibility_getters_are_ratcheted(self):
        # The remaining culling handles a pass still asks the renderer for are the A317
        # migration target; the signal must count them and refuse a new site.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "render/passes/A.cpp",
                  "void f() { m_renderer->getGPUCullingObjectCount(0); }\n")
            self.assertEqual(run(root, "--update-baseline").returncode, 0)
            baseline = json.loads((root / ".pass-boundary-baseline.json").read_text())
            self.assertEqual(baseline["signals"]["visibility_getter"]["total"], 1)
            write(root, "render/passes/A.cpp",
                  "void f() { m_renderer->getGPUCullingObjectCount(0);"
                  " auto s = m_renderer->getGPUCullingIndirectCommandStride(); }\n")
            result = run(root)
            self.assertEqual(result.returncode, 1)
            self.assertIn("REGRESSION render/passes/A.cpp: 2 (baseline 1)", result.stdout)

    def test_missing_baseline_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "render/passes/A.cpp", "void f() { }\n")
            result = run(root)
            self.assertEqual(result.returncode, 1)
            self.assertIn("no baseline recorded", result.stdout)
            self.assertEqual(run(root, "--update-baseline").returncode, 0)
            self.assertEqual(run(root).returncode, 0)

    def test_reduction_is_accepted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "render/passes/A.cpp",
                  "void f() { m_renderer->getSceneExtent(); m_renderer->getDisplayExtent(); }\n")
            self.assertEqual(run(root, "--update-baseline").returncode, 0)
            write(root, "render/passes/A.cpp",
                  "void f() { m_renderer->getSceneExtent(); }\n")
            self.assertEqual(run(root).returncode, 0)
            self.assertEqual(run(root, "--update-baseline").returncode, 0)
            baseline = json.loads((root / ".pass-boundary-baseline.json").read_text())
            self.assertEqual(baseline["signals"]["binding_getter"]["total"], 1)


if __name__ == "__main__":
    unittest.main()
