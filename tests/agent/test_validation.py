from pathlib import Path
import tempfile
import unittest

from tools.validation.cli import digest
from tools.validation.vulkan import CASES, inspect_log


class ValidationTest(unittest.TestCase):
    def test_submitted_scene_stats_ignore_stale_overlay_and_check_draw_path(self):
        from tools.validation.capture import check_scene_stats
        log = ("[SceneStats] topology=2 instances=4 meshes=2 triangles=8 materials=1 "
               "active_meshlets=10 indirect_valid=0 indirect_draws=0\n"
               "[SubmittedScene] serial=40 slot=1 inputs=10 tested=10 visible=6 opaque=3 "
               "alpha=2 transparent=1 compacted=6 gbuffer_direct=0 gbuffer_limit=10 gbuffer_indirect=5")
        stats = check_scene_stats(log)
        self.assertEqual(stats["submitted"]["visible"], 6)
        self.assertNotIn("indirect_draws", stats["logical"])
        direct = log.split("gbuffer_direct=")[0] + "gbuffer_direct=4 gbuffer_limit=0 gbuffer_indirect=0"
        self.assertEqual(check_scene_stats(direct)["submitted"]["gbuffer_direct"], 4)
        for bad in ("", log + "\n" + log, log.replace("compacted=6", "compacted=7"),
                    log.replace("alpha=2", "alpha=3"), log.replace("tested=10", "tested=11"),
                    log.replace("gbuffer_direct=0", "gbuffer_direct=4"),
                    log.replace("gbuffer_indirect=5", "gbuffer_indirect=6")):
            with self.assertRaises(ValueError):
                check_scene_stats(bad)

    def test_registry_requires_gpu_verification_and_exact_uploads(self):
        from tools.validation.capture import check_registry
        log = """[SceneRegistryGPU] case=initial objects=4 bytes=704 ranges=1 full=1
[SceneRegistryGPU] case=static objects=4 bytes=0 ranges=0 full=0
[SceneRegistryGPU] case=transform objects=4 bytes=176 ranges=1 full=0
[SceneRegistryGPU] case=disjoint objects=4 bytes=352 ranges=2 full=0
[SceneRegistryGPU] case=swap objects=3 bytes=176 ranges=1 full=0
[SceneRegistryGPU] case=growth objects=65 bytes=11440 ranges=1 full=1
[SceneRegistryGPU] case=retry objects=65 bytes=352 ranges=1 full=0
[SceneResources] mesh_bytes=336 retired=6
[SceneResources] material_slots=2 updates=7
[SceneRegistryGPU] verified=7 stride=176"""
        self.assertEqual(check_registry(log)["retry"], 352)
        for bad in ("", log + "\n" + log, log.rsplit("\n", 1)[0], log.replace("bytes=0 ", "bytes=704 "),
                    log.replace("ranges=2", "ranges=1"), log.replace("case=swap", "case=retry"),
                    log.replace("retired=6", "retired=4"), log.replace("updates=7", "updates=6")):
            with self.assertRaises(ValueError):
                check_registry(bad)

    def test_runtime_boundary(self):
        from tools.check_runtime_boundary import violations
        self.assertFalse(list(violations('#include "../rhi/RHIDevice.h"\n// waitIdle()')))
        for bad in ('#include "Presentation.h"', '#include <imgui.h>',
                    '#include "../rhi/metal/MetalDevice.h"', 'device.waitIdle();',
                    'device.createSwapchain(surface, true);'):
            self.assertTrue(list(violations(bad)), bad)

    def test_window_measurement(self):
        from tools.validation.window_baseline import measure
        row = dict(samples=32, average_ms=1, p95_ms=2)
        metrics = dict(backend="metal", automation_mode="csm-translate-stop", warmup_frames=8,
                       timings=dict(cpu_pass_sum=row, gpu_pass_sum=row),
                       submit_interval_ms=[3.] * 32, process_peak_rss_bytes=1234)
        self.assertEqual(measure(metrics)["submit_interval_ms"], 3)
        for invalid in (dict(process_peak_rss_bytes=0), dict(submit_interval_ms=[1.] * 31),
                        dict(submit_interval_ms=[float("nan")] * 32)):
            with self.assertRaises(ValueError):
                measure(metrics | invalid)

    def test_transaction_requires_order_and_verified_save(self):
        from tools.validation.capture import check_transaction
        with tempfile.TemporaryDirectory() as tmp:
            glb = Path(tmp) / "scene.glb"
            glb.write_bytes(b"test")
            log = "".join(f"[EDITOR_TRANSACTION_TIMING] stage={name}-publication elapsed_ms=2 frame={i}\n"
                          for i, name in enumerate(("rename", "undo", "redo"), 1))
            log += "marker=save-complete revision=3 bytes=4 reload_valid=1 semantic_equal=1\n"
            log += "marker=automation-complete frames=40"
            check_transaction(log, glb)
            for bad in (log.replace("frame=1", "frame=0"), log.replace("bytes=4", "bytes=5"),
                        log.replace("semantic_equal=1", "semantic_equal=0"), log + log):
                with self.assertRaises(ValueError):
                    check_transaction(bad, glb)

    def test_csm(self):
        pose = " current_pos=(0,0,0) current_yaw_pitch=(0,0) previous_pos=(0,0,0) previous_yaw_pitch=(0,0)"
        for motion, taa, ddgi in CASES:
            mode = f"mode=csm-{motion}-stop"
            markers = [f"config {mode} fixed_dt=0.016666667 warmup=8 motion=24 hold=8 no_ui=1 "
                       f"no_post={int(not taa)} no_ddgi={int(not ddgi)} taa={int(taa)} auto_exit=1 "
                       "capture_sync=0 capture_control=0 capture_sync_timeout_ms=100 capture_sync_dir=",
                       f"scene-ready {mode} model=resources/GLTF_Sponza/sponza.gltf",
                       f"start {mode} frame=0", f"last-moving {mode} frame=31" + pose,
                       f"first-still {mode} frame=32" + pose, f"settled {mode} frame=39" + pose,
                       f"complete {mode} frames=40"]
            text = "".join("[CSM_AUTOMATION] marker=" + s + "\n" for s in markers)
            sdf = "Loaded DDGI mesh SDF: sponza_sdf.bin\n"
            good = text + (sdf if ddgi else "")
            self.assertIsNone(inspect_log(good, motion, taa, ddgi))
            self.assertIsNotNone(inspect_log(good, motion, taa, ddgi, "resources/GLTF_Bistro/bistro.gltf"))
            for bad in (good + "VUID-error", good + "frame=40", good + good,
                        good.replace("frame=32", "frame=33"), text + ("" if ddgi else sdf)):
                self.assertTrue(inspect_log(bad, motion, taa, ddgi))

    def test_png_pfm(self):
        from tools.validation.image import compare, pixels
        from PIL import Image
        import struct
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            a, b = out / "a.png", out / "b.png"
            Image.new("RGB", (2, 2), "red").save(a)
            self.assertTrue(compare(a, a, digest(a), 0, 0, out / "ok"))
            Image.new("RGB", (2, 2), "blue").save(b)
            self.assertFalse(compare(a, b, digest(a), 0, 0, out / "different"))
            with self.assertRaises(ValueError):
                compare(a, b, digest(b), 0, 0, out / "hash")
            Image.new("RGB", (2, 2)).save(b)
            with self.assertRaises(ValueError):
                pixels(b)
            pfm = out / "x.pfm"
            pfm.write_bytes(b"PF\n1 1\n-1.0\n" + struct.pack("<fff", 1, 2, float("nan")))
            with self.assertRaises(ValueError):
                pixels(pfm)

    def test_capture_refuses_reuse_and_wrong_binary(self):
        from tools.validation.capture import capture
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scene = root / "resources/GLTF_Sponza/sponza.gltf"
            scene.parent.mkdir(parents=True)
            scene.write_text("fixture")
            out = root / "out"
            result = capture(root, scene, out, "metal", "translate", 1, "wrong")
            self.assertEqual(result["status"], "BLOCKED")
            self.assertIn("hash", result["reason"])
            with self.assertRaises(FileExistsError):
                capture(root, scene, out, "metal", "translate", 1)

    def test_capture_requires_valid_png_and_matching_metrics(self):
        import json
        from PIL import Image
        from unittest.mock import patch
        from tools.validation.capture import check_output
        with tempfile.TemporaryDirectory() as tmp, patch(
                "tools.validation.capture.inspect_log", return_value=None):
            out = Path(tmp)
            png = out / "final.png"
            log = out / "runtime.log"
            log.write_text(f"[window] hidden (batch render)\n[FRAME_DUMP] marker=written path={png} frame=39\n")
            (out / "metrics.json").write_text(json.dumps(dict(
                schema="mgif-rhi-stable-window-v1", backend="metal",
                automation_mode="csm-translate-stop", warmup_frames=8)))
            png.write_bytes(b"invalid")
            with self.assertRaises(OSError):
                check_output(out, "metal", "translate")
            Image.new("RGB", (4, 3)).save(png)
            with self.assertRaisesRegex(ValueError, "black"):
                check_output(out, "metal", "translate")
            Image.new("RGB", (4, 3), "red").save(png)
            self.assertEqual(check_output(out, "metal", "translate"), (4, 3))
            with self.assertRaisesRegex(ValueError, "metrics"):
                check_output(out, "vulkan", "translate")
            log.write_text(log.read_text().replace("frame=39", "frame=38"))
            with self.assertRaisesRegex(ValueError, "settled"):
                check_output(out, "metal", "translate")

    def test_legacy_parity_comparison(self):
        # H04 phase 3: the windowless legacy capture must match the hidden-window
        # reference within sub-pixel AA noise, and reject black/mismatched input.
        import numpy as np
        from PIL import Image
        from tools.validation.legacy import compare, check_image
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            reference, candidate = out / "reference.png", out / "candidate.png"
            expected = np.zeros((32, 32, 4), dtype=np.uint8)
            expected[:, :, 3] = 255
            expected[:, :, 0] = 200
            Image.fromarray(expected, "RGBA").save(reference)
            near = expected.copy()
            near[0, 0, 0] = 190  # sub-pixel AA noise, inside tolerance
            Image.fromarray(near, "RGBA").save(candidate)
            ok, metrics = compare(candidate, reference)
            self.assertTrue(ok)
            self.assertEqual(metrics["changed_pixels"], 1)
            self.assertLessEqual(metrics["max_delta"], 32)
            far = expected.copy()
            far[0, 0, 0] = 0
            Image.fromarray(far, "RGBA").save(candidate)
            self.assertFalse(compare(candidate, reference)[0])
            Image.fromarray(np.zeros((16, 16, 3), dtype=np.uint8)).save(candidate)
            with self.assertRaisesRegex(ValueError, "shape"):
                compare(candidate, reference)
            with self.assertRaisesRegex(ValueError, "size"):
                check_image(candidate)
            Image.fromarray(expected[:4, :4], "RGBA").save(candidate)
            with self.assertRaisesRegex(ValueError, "size"):
                check_image(candidate)
            Image.fromarray(np.zeros((1080, 1920, 3), dtype=np.uint8)).save(candidate)
            with self.assertRaisesRegex(ValueError, "black"):
                check_image(candidate)
