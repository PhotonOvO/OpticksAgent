"""Silent scene PNG capture. A hidden presentation window still exists."""
import argparse
import json
import os
from pathlib import Path
import re
import sys

from tools.validation.cli import digest, execute, save
from tools.validation.vulkan import inspect_log


SCENES = {"sponza": "resources/GLTF_Sponza/sponza.gltf",
          "bistro": "resources/GLTF_Bistro/bistro.gltf"}


def check_scene_stats(log):
    def fields(marker, names):
        lines = re.findall(r"\[" + marker + r"\] ([^\r\n]+)", log)
        pattern = " ".join(name + r"=(\d+)" for name in names)
        match = re.fullmatch(pattern, lines[0]) if len(lines) == 1 else None
        if not match:
            raise ValueError(f"missing or malformed {marker}")
        return dict(zip(names, map(int, match.groups())))

    scene = fields("SceneStats", "topology instances meshes triangles materials active_meshlets indirect_valid indirect_draws".split())
    # The overlay can be several frames behind. Use only the submitted snapshot for visibility.
    del scene["indirect_valid"], scene["indirect_draws"]
    frame = fields("SubmittedScene", "serial slot inputs tested visible opaque alpha transparent compacted gbuffer_direct gbuffer_limit gbuffer_indirect".split())
    if not (0 < scene["meshes"] <= scene["instances"] and scene["triangles"] > 0 and frame["serial"] > 0
            and 0 < frame["visible"] <= frame["tested"] <= frame["inputs"]
            and frame["visible"] == frame["compacted"] == frame["opaque"] + frame["alpha"] + frame["transparent"]):
        raise ValueError("inconsistent scene or visibility counts")
    limit = frame["gbuffer_limit"]
    indirect = min(limit, frame["opaque"]) + min(limit, frame["alpha"])
    if frame["gbuffer_indirect"] != indirect or bool(frame["gbuffer_direct"]) == bool(limit):
        raise ValueError("inconsistent GBuffer draw counts")
    return {"logical": scene, "submitted": frame}


def check_registry(log):
    cases = [
        ("initial", 4, 704, 1, 1), ("static", 4, 0, 0, 0),
        ("transform", 4, 176, 1, 0), ("disjoint", 4, 352, 2, 0),
        ("swap", 3, 176, 1, 0), ("growth", 65, 11440, 1, 1),
        ("retry", 65, 352, 1, 0),
    ]
    expected = [f"case={name} objects={count} bytes={size} ranges={ranges} full={full}"
                for name, count, size, ranges, full in cases]
    if re.findall(r"\[SceneRegistryGPU\] (.*)", log) != expected + ["verified=7 stride=176"]:
        raise ValueError("missing or inconsistent scene registry GPU readback")
    if re.findall(r"\[SceneResources\] (.*)", log) != [
        "mesh_bytes=336 retired=6", "material_slots=2 updates=7"
    ]:
        raise ValueError("missing or inconsistent mesh growth or material slot checks")
    return {name: size for name, _, size, _, _ in cases}


def check_transaction(log, glb):
    stages = re.findall(r"\[EDITOR_TRANSACTION_TIMING\] stage=(rename|undo|redo)-publication [^\n]*?frame=(\d+)\b", log)
    if stages != [("rename", "1"), ("undo", "2"), ("redo", "3")]:
        raise ValueError("missing or mistimed transaction publication")
    sizes = re.findall(r"marker=save-complete [^\n]*?bytes=(\d+) reload_valid=1 semantic_equal=1\b", log)
    if len(sizes) != 1 or not glb.is_file() or glb.is_symlink() or not 0 < glb.stat().st_size == int(sizes[0]):
        raise ValueError("invalid transaction Save As evidence")
    if log.count("marker=automation-complete ") != 1:
        raise ValueError("missing transaction completion")


def check_output(out, backend, motion, profile="sponza"):
    from PIL import Image

    log = (out / "runtime.log").read_text(encoding="utf8", errors="replace")
    if "[window] hidden (batch render)" not in log:
        raise ValueError("missing hidden-window confirmation")
    issue = inspect_log(log, motion, True, False, SCENES[profile])
    if issue:
        raise ValueError(issue)
    png = out / "final.png"
    dumps = re.findall(r"\[FRAME_DUMP\] marker=(.*)", log)
    if dumps != [f"written path={png} frame=39"]:
        raise ValueError("expected one successful settled PNG dump")
    metrics = json.loads((out / "metrics.json").read_text(encoding="utf8"))
    if not isinstance(metrics, dict) or any(metrics.get(k) != v for k, v in {
        "schema": "mgif-rhi-stable-window-v1", "backend": backend,
        "automation_mode": f"csm-{motion}-stop", "warmup_frames": 8
    }.items()):
        raise ValueError("metrics mismatch")
    with Image.open(png, formats=["PNG"]) as image:
        image.verify()
    with Image.open(png, formats=["PNG"]) as image:
        image.load()
        if not any(high for _, high in image.convert("RGB").getextrema()):
            raise ValueError("black PNG")
        return image.size


def capture(root, exe, out, backend, motion, timeout, expected=None, shutdown_timeout=30, profile="sponza",
            editor_transaction=False, registry_check=False):
    out.mkdir(parents=True, exist_ok=False)
    scene = root / SCENES[profile]
    argv = [str(exe), f"--backend={backend}", f"--automation=csm-{motion}-stop",
            "--fixed-dt=0.0166666667", "--warmup-frames=8", "--motion-frames=24",
            "--hold-frames=8", "--taa", "--no-ddgi", "--no-ui", "--hidden-window",
            "--auto-exit", f"--dump-frame={out / 'final.png'}", f"--metrics-output={out / 'metrics.json'}"]
    if profile != "sponza":
        argv.append("--scene=" + SCENES[profile])
    result = dict(mode="hidden-window", scene=profile, backend=backend, status="BLOCKED",
                  argv=argv, output=str(out), artifacts={})
    try:
        import PIL.Image  # Preflight decoder before starting the GPU workload.
        result["exe_sha256"] = digest(exe)
        result["scene_gltf_sha256"] = digest(scene)
        if expected and expected != result["exe_sha256"]:
            raise ValueError("unexpected executable hash")
        env = None
        if editor_transaction:
            if profile != "sponza":
                raise ValueError("editor transaction requires Sponza")
            target = out.resolve() / "transaction"
            target.mkdir()
            env = dict(os.environ, TMPDIR=str(target.parent), TEMP=str(target.parent), TMP=str(target.parent))
            argv.append("--editor-transaction-dir=" + str(target))
        if registry_check:
            env = dict(env if env is not None else os.environ, MGIP_VALIDATE_SCENE_REGISTRY="1")
        result["shutdown"] = {}
        code = execute(argv, root, out / "runtime.log", timeout, shutdown=result["shutdown"],
                       shutdown_timeout=shutdown_timeout, env=env)
        result.update(status="FAIL", exit_code=code)
        if result["shutdown"]["issue"]:
            raise ValueError(result["shutdown"]["issue"])
        if result["exe_sha256"] != digest(exe):
            raise ValueError("executable changed during capture")
        size = check_output(out, backend, motion, profile)
        if registry_check:
            log = (out / "runtime.log").read_text(errors="replace")
            result["registry_upload_bytes"] = check_registry(log)
            result["scene_statistics"] = check_scene_stats(log)
        if editor_transaction:
            glb = target / "sponza-transaction.glb"
            check_transaction((out / "runtime.log").read_text(errors="replace"), glb)
            result["artifacts"]["transaction/sponza-transaction.glb"] = digest(glb)
        result.update(status="PASS", frame=39, resolution=size, png=str(out / "final.png"))
    except (ImportError, OSError, ValueError, SyntaxError, EOFError) as error:
        result["reason"] = str(error)
    for file in ("runtime.log", "metrics.json", "final.png"):
        if (out / file).is_file():
            result["artifacts"][file] = digest(out / file)
    save(out / "result.json", result)
    return result


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--backend", required=True, choices=["metal", "vulkan", "d3d12"])
    p.add_argument("--exe", required=True, type=Path)
    p.add_argument("--output", required=True, type=Path)
    p.add_argument("--scene", choices=SCENES, default="sponza")
    p.add_argument("--editor-transaction", action="store_true", help="Sponza rename/undo/redo/Save As")
    p.add_argument("--registry-check", action="store_true", help="Verify scene buffers, mesh growth and material slots after capture")
    p.add_argument("--motion", choices=["translate", "rotate"], default="translate")
    p.add_argument("--timeout", type=int, default=180)
    p.add_argument("--shutdown-timeout", type=int, default=30)
    p.add_argument("--expected", help="expected Demo SHA-256")
    args = p.parse_args()
    if min(args.timeout, args.shutdown_timeout) <= 0:
        p.error("timeout must be positive")
    try:
        result = capture(Path.cwd(), args.exe.resolve(), args.output.resolve(), args.backend,
                         args.motion, args.timeout, args.expected, args.shutdown_timeout, args.scene,
                         args.editor_transaction, args.registry_check)
    except OSError as exc:
        result = dict(status="BLOCKED", reason=str(exc))
    print(json.dumps({k: v for k, v in result.items() if k not in ("argv", "artifacts")}))
    return {"PASS": 0, "FAIL": 1, "BLOCKED": 2}[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
