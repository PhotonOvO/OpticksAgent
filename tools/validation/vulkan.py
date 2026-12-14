"""Run the five CSM cases on an explicitly supplied Windows Vulkan Debug build."""
import argparse
import os
from pathlib import Path
import re
import sys

from tools.validation.cli import digest, execute, save

CASES = [("translate", False, False), ("rotate", False, False),
         ("translate", True, False), ("rotate", True, False), ("rotate", True, True)]
ERROR = re.compile(
    r"VUID-|SYNC-HAZARD|Vulkan validation (ERROR|WARNING)\b|Vulkan error:|VK_ERROR|device lost|"
    r"Frame failed during phase|Failed to create Vulkan instance|Could not initialize GLFW|"
    r"GLFW: Vulkan not supported|Failed to load (model|DDGI mesh SDF):|Scene load failed|"
    r"Failed to retrieve loaded scene|Out of memory|Unknown command-line option:|Unknown --automation mode:|"
    r"marker=automation-failed|Editor transaction automation failed|Save As verification failed|"
    r"""semantic mismatch|Assertion failed|Traceback|\bframe(?:_index)?["']?\s*[=:]\s*["']?40\b""", re.I)


def inspect_log(log, motion, taa, ddgi, scene="resources/GLTF_Sponza/sponza.gltf"):
    mode = f"mode=csm-{motion}-stop"
    pose = r" current_pos=\([-+0-9.,]+\) current_yaw_pitch=\([-+0-9.,]+\)" \
           r" previous_pos=\([-+0-9.,]+\) previous_yaw_pitch=\([-+0-9.,]+\)"
    markers = [
        rf"config {mode} fixed_dt=0\.01666666[0-9] warmup=8 motion=24 hold=8 no_ui=1 "
        rf"no_post={int(not taa)} no_ddgi={int(not ddgi)} taa={int(taa)} auto_exit=1 "
        r"capture_sync=[01] capture_control=0 capture_sync_timeout_ms=[1-9]\d* capture_sync_dir=.*",
        rf"scene-ready {mode} model={re.escape(scene)}(?:\s|$)",
        rf"start {mode} frame=0\b", f"last-moving {mode} frame=31" + pose,
        f"first-still {mode} frame=32" + pose, f"settled {mode} frame=39" + pose,
        rf"complete {mode} frames=40\b"]
    lines = re.findall(r"\[CSM_AUTOMATION\] marker=((?:config|scene-ready|start|last-moving|"
                       r"first-still|settled|complete)\b.*)", log)
    if len(lines) != len(markers) or not all(re.match(p, s) for p, s in zip(markers, lines)):
        return "missing, duplicate, malformed or out-of-order marker"
    if bool(re.search(r"Loaded DDGI mesh SDF: .*sponza_(?:sdf|SDF)\.bin", log)) != ddgi:
        return "incorrect SDF evidence"
    match = ERROR.search(log)
    return match.group() if match else None


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--exe", type=Path, required=True)
    p.add_argument("--expected", required=True)
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--timeout", type=int, default=180)
    p.add_argument("--shutdown-timeout", type=int, default=30)
    args = p.parse_args()
    if min(args.timeout, args.shutdown_timeout) <= 0:
        p.error("timeouts must be positive")
    exe = args.exe.resolve()
    cache = exe.parent / "CMakeCache.txt"
    scene = Path("resources/GLTF_Sponza/sponza.gltf")
    if sys.platform != "win32" or not scene.is_file() or not cache.is_file() or not exe.is_file():
        p.error("requires Windows Debug build, CMake cache and Sponza")
    lines = cache.read_text(encoding="utf8").splitlines()
    if not {"CMAKE_BUILD_TYPE:STRING=Debug", "CMAKE_GENERATOR:INTERNAL=Ninja"} <= set(lines):
        p.error("expected Ninja Debug")
    args.output.mkdir(parents=True, exist_ok=False)
    env = dict(os.environ, VK_KHRONOS_VALIDATION_VALIDATE_SYNC="true",
               VK_KHRONOS_VALIDATION_SYNCVAL_SUBMIT_TIME_VALIDATION="true")
    for i, (motion, taa, ddgi) in enumerate(CASES, 1):
        if digest(exe) != args.expected:
            p.error("unexpected Demo hash")
        argv = [str(exe), "--backend=vulkan", f"--automation=csm-{motion}-stop",
                "--fixed-dt=0.0166666667", "--warmup-frames=8", "--motion-frames=24",
                "--hold-frames=8", "--no-ui", "--auto-exit", "--taa" if taa else "--no-post"]
        if not ddgi:
            argv.append("--no-ddgi")
        log = args.output / f"{i}.log"
        shutdown = {}
        code = execute(argv, Path.cwd(), log, args.timeout, env=env, shutdown=shutdown,
                       shutdown_timeout=args.shutdown_timeout)
        issue = shutdown["issue"] or inspect_log(log.read_text(encoding="utf8", errors="replace"), motion, taa, ddgi)
        stable = digest(exe) == args.expected
        save(args.output / f"{i}.json", dict(argv=argv, exit_code=code, issue=issue, shutdown=shutdown,
             exe=args.expected, stable=stable, log=digest(log), scene=digest(scene)))
        if code != 0 or issue or not stable:
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
