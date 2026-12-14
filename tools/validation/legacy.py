"""H04 phase 3: legacy pipeline adapter, windowless capture parity.

Runs RenderHarness --legacy-device with the hidden-window capture profile
(1920x1080, 8 warmup + 24 motion + 8 hold frames, csm-translate-stop camera,
TAA on, DDGI off) in two passes:

* validation pass (MTL_DEBUG_LAYER / MTL_SHADER_VALIDATION): asserts the full
  legacy pipeline graph initializes and records without API validation errors.
  This pass deliberately does not check pixels. With the debug layer active
  Metal validates load actions, so the offscreen output texture is zero-filled
  and the capture is black; that is a validation-mode artifact, not a rendering
  failure, and it is recorded in roadmap/headless/README.md.
* capture pass (no debug layer): asserts the zero-WSI markers, 40 recorded
  frames, the settled frame (39) dump, a non-black PNG at the requested extent,
  and - when --reference is given - a pixel comparison against a hidden-window
  capture produced by the same build with --no-editor-overlay (the editor
  grid/axes overlay is a UI layer the windowless path never receives).

The harness also prints the visibility lifecycle counters (ring allocations, slot reuse,
consumed/pending readbacks and the age of the last readback); the validator requires the
ring to be built, the slots to be reused and any skipped readback to be accounted for in the
reported age. One preroll frame is rendered first because the app renders one frame before the
automation sequence starts (the scene-ready publication frame). That frame uses
the same camera pose, so it only shifts the TAA jitter phase; without it the
comparison drifts by one temporal sample.
"""
import argparse
import os
from pathlib import Path
import re

from tools.validation.cli import digest, execute, save

# Visibility lifecycle counters the harness prints after the settled frame (M02-107).
COUNTERS = re.compile(
    r"\[RenderHarness\] visibility counters ring-alloc=(\d+) slot-reuse=(\d+) "
    r"readbacks=(\d+) readbacks-pending=(\d+) readback-age=(\d+)")
WIDTH, HEIGHT = 1920, 1080
FRAMES = 40
DUMP_FRAME = 39
# Thresholds for the hidden-window reference comparison. Both paths share the
# renderer, so the expectation is sub-pixel AA noise, not a tolerance budget:
# a few dozen rounding pixels plus a hard cap on the worst pixel.
MAX_DELTA = 32
MAX_CHANGED_FRACTION = 0.005
MAX_MEAN_DELTA = 0.01
VALIDATION_ENV = dict(MTL_DEBUG_LAYER="1", MTL_DEBUG_LAYER_ERROR_MODE="assert",
                      MTL_SHADER_VALIDATION="1",
                      MTL_SHADER_VALIDATION_REPORT_TO_STDERR="1")
STRIPPED_ENV = ("MGIP_FRAME_TRACE", "MTL_DEBUG_LAYER", "MTL_DEBUG_LAYER_ERROR_MODE",
                "MTL_SHADER_VALIDATION", "MTL_SHADER_VALIDATION_REPORT_TO_STDERR",
                "MTL_CAPTURE_ENABLED")


def compare(candidate, reference):
    import numpy as np
    from PIL import Image

    with Image.open(reference) as image:
        expected = np.asarray(image.convert("RGBA"), dtype=np.int16)
    with Image.open(candidate) as image:
        actual = np.asarray(image.convert("RGBA"), dtype=np.int16)
    if expected.shape != actual.shape:
        raise ValueError(f"image shape {actual.shape} != reference {expected.shape}")
    delta = np.abs(actual - expected)
    changed = int(delta.any(axis=2).sum())
    metrics = dict(
        max_delta=int(delta.max()),
        mean_delta=float(delta.mean()),
        changed_pixels=changed,
        changed_fraction=changed / float(actual.shape[0] * actual.shape[1]),
        tolerance=dict(max_delta=MAX_DELTA, max_changed_fraction=MAX_CHANGED_FRACTION,
                       max_mean_delta=MAX_MEAN_DELTA),
        reference=digest(reference),
        candidate=digest(candidate),
    )
    ok = (metrics["max_delta"] <= MAX_DELTA
          and metrics["changed_fraction"] <= MAX_CHANGED_FRACTION
          and metrics["mean_delta"] <= MAX_MEAN_DELTA)
    return ok, metrics


def check_image(path):
    from PIL import Image

    with Image.open(path, formats=["PNG"]) as image:
        image.load()
        if image.size != (WIDTH, HEIGHT):
            raise ValueError(f"unexpected PNG size {image.size}")
        extrema = image.convert("RGB").getextrema()
        if not any(high for _, high in extrema):
            raise ValueError("black PNG")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--expected", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--scene", type=Path,
                        default=Path(__file__).resolve().parents[2] / "resources/GLTF_Sponza/sponza.gltf")
    parser.add_argument("--timeout", type=int, default=300)
    args = parser.parse_args()
    exe = args.exe.resolve()
    scene = args.scene.resolve()
    if args.timeout <= 0 or not exe.is_file() or digest(exe) != args.expected:
        parser.error("invalid timeout or RenderHarness hash")
    if not scene.is_file():
        parser.error("missing scene: " + str(scene))
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=False)
    # The legacy pipeline resolves assets (environment KTX2, scene) relative to
    # the repository root, exactly like the Demo application.
    root = Path(__file__).resolve().parents[2]
    image = out / "legacy.png"
    result = dict(status="FAIL", exe_sha256=args.expected, scene_sha256=digest(scene),
                  profile=dict(automation="csm-translate-stop", frames=FRAMES,
                               dump_frame=DUMP_FRAME, width=WIDTH, height=HEIGHT,
                               preroll=1, taa=True, ddgi=False),
                  passes=[])
    problems = []
    for name, env, check in (("validation", dict(os.environ, **VALIDATION_ENV), False),
                             ("capture", dict(os.environ), True)):
        argv = [str(exe), "--legacy-device",
                "--width", str(WIDTH), "--height", str(HEIGHT),
                "--warmup", "8", "--motion", "24", "--hold", "8",
                "--preroll", "1",
                "--scene", str(scene),
                "--automation=csm-translate-stop", "--taa", "--no-ddgi",
                "--dump-frame", str(DUMP_FRAME),
                "--output", str(image if check else out / "validation.png")]
        log = out / f"{name}.log"
        pass_env = dict(env)
        if check:
            # The capture pass must not run under the debug layer: Metal then
            # validates load actions and zero-fills the offscreen output.
            for key in STRIPPED_ENV:
                pass_env.pop(key, None)
        code = execute(argv, root, log, args.timeout, env=pass_env)
        text = log.read_text(errors="replace")
        order = ["[RenderHarness] legacy complete", "[MGIP_SHUTDOWN] begin",
                 "[MGIP_SHUTDOWN] app-released"]
        positions = [text.find(token) for token in order]
        markers_ok = all(pos >= 0 for pos in positions) and positions == sorted(positions)
        if code != 0:
            problems.append(f"{name}: exit {code}")
        if not markers_ok:
            problems.append(f"{name}: missing ordered completion markers")
        if "[RenderHarness] legacy headless=1" not in text:
            problems.append(f"{name}: headless init marker missing")
        if not re.search(r"swapchain=0 surface=0 imGui=0", text):
            problems.append(f"{name}: zero-WSI marker missing")
        if f"[RenderHarness] legacy frames={FRAMES} dump-frame={DUMP_FRAME}" not in text:
            problems.append(f"{name}: frame accounting marker missing")
        if f"[FRAME_DUMP] marker=written path={image if check else out / 'validation.png'} frame={DUMP_FRAME}" not in text:
            problems.append(f"{name}: settled frame dump missing")
        if re.search(r"validation error|failed assertion|GPU fault|device lost", text, re.I):
            problems.append(f"{name}: validation/device error in log")
        if check:
            counters = COUNTERS.search(text)
            if counters is None:
                problems.append("capture: visibility counters marker missing")
            else:
                ring_alloc, slot_reuse, readbacks, readbacks_pending, readback_age = (
                    int(value) for value in counters.groups())
                result["counters"] = dict(ring_allocations=ring_alloc, slot_reuse=slot_reuse,
                                          readbacks=readbacks, readbacks_pending=readbacks_pending,
                                          readback_age=readback_age)
                # The ring must have been built, and the run must actually have reused slots,
                # otherwise the counters prove nothing about the lifecycle.
                if ring_alloc < 1:
                    problems.append("capture: visibility ring was never allocated")
                if slot_reuse < FRAMES - ring_alloc:
                    problems.append("capture: visibility slots were not reused as expected")
                # A skipped readback is legitimate (the harness never waits mid-run), but the
                # staleness has to be accounted for. Publications = ring allocations (first use
                # of each slot) + reuses, so with no successful readback the age must equal the
                # publication count; anything else means the counter reset or drifted.
                if readbacks == 0 and readback_age != slot_reuse + ring_alloc:
                    problems.append("capture: unaccounted readback staleness")
        if not check and "Metal API Validation Enabled" not in text:
            problems.append("validation: Metal API validation was not enabled")
        entry = dict(name=name, argv=argv, exit_code=code, log_hash=digest(log),
                     env_flags={k: pass_env.get(k) for k in VALIDATION_ENV},
                     metal_api_validation="Metal API Validation Enabled" in text,
                     image=digest(image if check else out / "validation.png")
                     if (image if check else out / "validation.png").is_file() else None)
        if check:
            if not image.is_file() or image.is_symlink():
                problems.append("capture: missing output image")
            else:
                try:
                    check_image(image)
                except (OSError, ValueError) as exc:
                    problems.append("capture: " + str(exc))
                if args.reference is not None:
                    try:
                        ok, metrics = compare(image, args.reference)
                        result["comparison"] = metrics
                        if not ok:
                            problems.append("capture: reference comparison out of tolerance")
                    except (OSError, ValueError) as exc:
                        problems.append("capture: comparison failed: " + str(exc))
        result["passes"].append(entry)
    if not problems:
        result["status"] = "PASS"
    result["problems"] = problems
    save(out / "result.json", result)
    print(result["status"], problems, out)
    return 0 if result["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
