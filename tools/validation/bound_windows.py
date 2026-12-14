"""Windows Vulkan capture bound to the project build of the same attempt.

tools/validation/bound.py binds the macOS Metal Release path: it requires a Metal4
Release configuration, reads the pinned assets through the candidate's `resources`
gitlink, and captures with the metal backend. None of that exists on the Windows
worker, where the acceptance build is an MSVC/Ninja Debug x64 build that renders
through Vulkan and whose checkout carries no initialized `resources` submodule.

This check keeps the same binding idea with what a Windows candidate can actually
prove:

  * the executable is the one the already-sealed `build.project` produced for this
    exact candidate SHA, and the candidate checkout is clean;
  * the fixed Sponza profile is staged from MGIP_RESOURCES and verified against the
    content hashes recorded next to the approved reference, so an asset cannot drift
    under the gate;
  * the hidden-window frame-39 capture passes the existing capture protocol;
  * the resulting PNG matches the approved reference with zero tolerance.

The reference PNG is approved by the repo owner; a deliberate rendering change
requires a newly approved reference and hash, which is exactly what the pin in
validation/policies/windows.json records.
"""
import json
import re
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

from tools.validation.capture import capture
from tools.validation.cli import digest, git, save
from tools.validation.image import compare
from tools.validation.project import build_inventory

CHECK = "image.bound.vulkan"
TRANSACTION_CHECK = "runtime.bound.transaction"
# The profile is the whole GLTF_Sponza tree (minus decoder caches) plus the IBL the
# fixed scene uses. The approved manifest lists every file, so staging cannot pick up
# a new texture without a new approved manifest.
REQUIRED_ASSETS = ("GLTF_Sponza/sponza.gltf", "GLTF_Sponza/sponza.bin",
                   "environment/lilienstein_4k.ktx2")


def resources_root():
    return Path(os.environ.get("MGIP_RESOURCES",
                               Path(__file__).resolve().parents[2] / "resources")).resolve()


def verify_build(root, folder, sha):
    """Return the SHA-256 of the Demo.exe produced by the sealed project build."""
    path = folder / "result.json"
    build = json.loads(path.read_text(encoding="utf8"))
    if build["check"] != "build.project" or build["sha"] != sha or build["status"] != "PASS":
        raise ValueError("missing successful project build for this candidate")
    if any(command["exit_code"] != 0 for command in build["commands"]):
        raise ValueError("project build recorded a failing command")
    if git(root, "rev-parse", "HEAD") != sha or git(root, "status", "--porcelain"):
        raise ValueError("candidate SHA or cleanliness changed after the project build")
    config, shaders = build_inventory(root, folder)
    if config.get("CMAKE_BUILD_TYPE") != "Debug" or config.get("DEMO_ENABLE_VULKAN") != "ON":
        raise ValueError("this check requires the Windows Vulkan Debug project build")
    exe = folder / "build" / ("Demo.exe" if os.name == "nt" else "Demo")
    if exe.resolve() != exe or not exe.is_file():
        raise ValueError("missing project build executable")
    recorded = build["artifacts"].get(exe.relative_to(folder).as_posix())
    if recorded != digest(exe):
        raise ValueError("executable is not the sealed build product")
    if not shaders:
        raise ValueError("missing generated shader products")
    return digest(exe)


def stage_assets(source, manifest, destination):
    """Copy only the approved profile and prove each file still has its pinned hash."""
    if destination.exists():
        raise ValueError("asset staging directory already exists")
    if not isinstance(manifest, dict) or not set(REQUIRED_ASSETS) <= manifest.keys():
        raise ValueError("approved manifest is incomplete")
    for name in sorted(manifest):
        expected = manifest[name]
        src = source / name
        if src.resolve() != src or not src.is_file() or "Cache" in src.parts:
            raise ValueError("missing approved asset: " + name)
        if digest(src) != expected:
            raise ValueError("asset does not match its approved hash: " + name)
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, target)
        if digest(target) != expected:
            raise ValueError("staged asset hash mismatch: " + name)
    return dict(manifest)


def run(root, output, build_folder, reference, reference_sha256, mode="capture", assets=None):
    output.mkdir(parents=True, exist_ok=True)
    start = time.monotonic()
    sha = git(root, "rev-parse", "HEAD")
    result = dict(check=TRANSACTION_CHECK if mode == "transaction" else CHECK,
                  sha=sha, platform=sys.platform, status="FAIL",
                  commands=[], artifacts={}, reason=None)
    sandbox = output / "runtime"
    try:
        exe_hash = verify_build(root, build_folder, sha)
        result["exe_sha256"] = exe_hash
        manifest_source = reference.parent if reference else assets
        manifest = json.loads((manifest_source / "assets.json").read_text(encoding="utf8"))
        result["status"] = "BLOCKED"
        result["assets"] = stage_assets(resources_root(), manifest, sandbox / "resources")
        result["status"] = "FAIL"
        captured = capture(sandbox, build_folder / "build" / "Demo.exe", output / "capture",
                           "vulkan", "translate", 300, exe_hash,
                           editor_transaction=mode == "transaction",
                           registry_check=mode == "transaction")
        result["commands"].append(dict(argv=captured["argv"], exit_code=captured.get("exit_code"),
                                       log="capture/runtime.log", cwd=str(sandbox)))
        result["shutdown"] = captured.get("shutdown")
        if captured["status"] != "PASS":
            raise ValueError("capture did not pass: " + str(captured.get("reason")))
        if mode == "transaction":
            # The transaction run proves submission/rollback and GPU scene readback; its
            # frame is not the settled static frame, so it is not compared to the approved
            # reference. check_transaction() and check_registry() inside capture() are the
            # assertions, plus the validation layer staying silent.
            verify_build(root, build_folder, sha)
            for name, expected in result["assets"].items():
                if digest(sandbox / "resources" / name) != expected:
                    raise ValueError("runtime asset changed: " + name)
            result["status"] = "PASS"
            result["mode"] = mode
            result["scene_statistics"] = captured.get("scene_statistics")
            result["registry_upload_bytes"] = captured.get("registry_upload_bytes")
        elif not compare(reference, output / "capture" / "final.png", reference_sha256,
                       0.0, 0.0, output / "compare"):
            result["reason"] = "captured frame differs from the approved reference"
            result["status"] = "FAIL"
        else:
            verify_build(root, build_folder, sha)
            for name, expected in result["assets"].items():
                if digest(sandbox / "resources" / name) != expected:
                    raise ValueError("runtime asset changed: " + name)
            result["status"] = "PASS"
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        result["reason"] = str(exc)
    result["seconds"] = time.monotonic() - start
    for name in ("capture/result.json", "capture/metrics.json", "capture/runtime.log",
                 "capture/final.png", "compare/metrics.json", "compare/heatmap.png"):
        if (output / name).is_file():
            result["artifacts"][name] = digest(output / name)
    save(output / "bound.json", result)
    print(json.dumps({k: result[k] for k in ("check", "status", "reason", "sha")}))
    return 0 if result["status"] == "PASS" else (2 if result["status"] == "BLOCKED" else 1)


RESIZE_CHECK = "runtime.bound.resize"
RESIZE_SIZES = ((1280, 720), (1600, 900))


def _window_for_pid(pid):
    """Find the demo's window without ever showing it: the hidden window still has an HWND."""
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    found = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            found.append(hwnd)
            return False
        return True

    user32.EnumWindows(visit, 0)
    return found[0] if found else None


def resize_run(root, output, build_folder, assets):
    """Resize a hidden window while frames are produced and require a rebuild per size."""
    import ctypes
    from ctypes import wintypes

    output.mkdir(parents=True, exist_ok=True)
    start = time.monotonic()
    sha = git(root, "rev-parse", "HEAD")
    result = dict(check=RESIZE_CHECK, sha=sha, platform=sys.platform, status="FAIL",
                  commands=[], artifacts={}, reason=None)
    sandbox = output / "runtime"
    try:
        exe_hash = verify_build(root, build_folder, sha)
        result["exe_sha256"] = exe_hash
        manifest = json.loads((assets / "assets.json").read_text(encoding="utf8"))
        result["status"] = "BLOCKED"
        result["assets"] = stage_assets(resources_root(), manifest, sandbox / "resources")
        result["status"] = "FAIL"
        scene = sandbox / "resources" / "GLTF_Sponza/sponza.gltf"
        argv = [str(build_folder / "build" / "Demo.exe"), "--backend=vulkan",
                "--automation=csm-translate-stop", "--fixed-dt=0.0166666667",
                "--warmup-frames=8", "--motion-frames=180", "--hold-frames=8",
                "--taa", "--no-ddgi", "--no-ui", "--hidden-window", "--auto-exit",
                "--scene=" + str(scene),
                "--metrics-output=" + str(output / "capture" / "metrics.json")]
        (output / "capture").mkdir()
        log = output / "capture" / "runtime.log"
        with log.open("wb") as stream:
            proc = subprocess.Popen(argv, cwd=sandbox, stdout=stream,
                                    stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                    creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
            user32 = ctypes.WinDLL("user32", use_last_error=True)
            hwnd = None
            deadline = time.monotonic() + 60
            while hwnd is None and time.monotonic() < deadline and proc.poll() is None:
                time.sleep(0.25)
                hwnd = _window_for_pid(proc.pid)
            result["hwnd"] = bool(hwnd)
            driven = []
            if hwnd is None:
                raise ValueError("demo produced no window to resize")
            for width, height in RESIZE_SIZES:
                if proc.poll() is not None:
                    raise ValueError("demo exited before the resize sequence completed")
                # SetWindowPos sizes the window rect; the swapchain follows the client area,
                # so the expected extent is what the client rect becomes, not what was asked.
                user32.SetWindowPos(wintypes.HWND(hwnd), None, 0, 0, width, height, 0x0004)
                time.sleep(0.5)
                client = wintypes.RECT()
                user32.GetClientRect(wintypes.HWND(hwnd), ctypes.byref(client))
                driven.append((int(client.right - client.left), int(client.bottom - client.top)))
                time.sleep(1.2)
            code = proc.wait(timeout=180)
        result["commands"].append(dict(argv=argv, exit_code=code, log="capture/runtime.log",
                                       cwd=str(sandbox)))
        text = log.read_text(encoding="utf8", errors="replace")
        if code != 0:
            raise ValueError("resize run exited " + str(code))
        if "Validation Error" in text or "VUID-" in text:
            raise ValueError("validation layer reported an error during the resize run")
        rebuilt = re.findall(r"Swapchain rebuilt after rebuild request: (\d+)x(\d+)", text)
        seen = [(int(w), int(h)) for w, h in rebuilt]
        # A driven size may need more than one frame to appear; require one rebuild per
        # distinct client extent, in order.
        missing = [size for size in dict.fromkeys(driven) if size not in seen]
        result["driven"] = driven
        result["rebuilt"] = seen
        if missing:
            raise ValueError("no rebuild recorded for " + repr(missing))
        if "hidden (batch render)" not in text:
            raise ValueError("resize run did not use the hidden window path")
        verify_build(root, build_folder, sha)
        result["status"] = "PASS"
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        result["reason"] = str(exc)
    result["seconds"] = time.monotonic() - start
    for name in ("capture/runtime.log", "capture/metrics.json"):
        if (output / name).is_file():
            result["artifacts"][name] = digest(output / name)
    save(output / "bound.json", result)
    print(json.dumps({k: result[k] for k in ("check", "status", "reason", "rebuilt")}))
    return 0 if result["status"] == "PASS" else (2 if result["status"] == "BLOCKED" else 1)


def main(argv=None):
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=("capture", "transaction", "resize"), default="capture")
    parser.add_argument("--build-result", type=Path,
                        help="sealed build.project directory; defaults to the sibling check directory")
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--assets", type=Path,
                        help="directory holding the approved assets.json (default: reference directory)")
    parser.add_argument("--reference-sha256")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    output = args.output.resolve()
    # The orchestrator gives each check its own directory under the attempt root, so the
    # project build of the same attempt is always the sibling build.project.
    build = (args.build_result or output.parent / "build.project").resolve()
    if args.mode in ("capture", "resize") and args.mode == "capture" and not (args.reference and args.reference_sha256):
        parser.error("--reference and --reference-sha256 are required for --mode capture")
    reference = args.reference.resolve() if args.reference else None
    assets = args.assets.resolve() if args.assets else (reference.parent if reference else None)
    if assets is None:
        parser.error("--assets is required when no --reference is given")
    if args.mode == "resize":
        return resize_run(Path.cwd().resolve(), output, build, assets)
    return run(Path.cwd().resolve(), output, build, reference, args.reference_sha256,
               args.mode, assets)


if __name__ == "__main__":
    raise SystemExit(main())
