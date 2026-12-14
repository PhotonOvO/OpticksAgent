"""Local A002/A003 samples. Never approves or overwrites references."""
import argparse
import json
import math
import os
from pathlib import Path
from statistics import median
from urllib.parse import unquote

from tools.validation.baseline import timings
from tools.validation.bound import SKY
from tools.validation.capture import capture, SCENES
from tools.validation.cli import digest, execute, save
from tools.validation.vulkan import inspect_log


def asset_hashes(scene):
    path = Path(SCENES[scene])
    gltf = json.loads(path.read_text(encoding="utf8"))
    paths = {path, Path("resources") / SKY}
    for item in gltf["buffers"] + gltf.get("images", []):
        uri = item.get("uri", "")
        if uri and not uri.startswith("data:"):
            dep = path.parent / unquote(uri)
            if not dep.resolve().is_relative_to(path.parent.resolve()):
                raise ValueError("unexpected asset path")
            paths.add(dep)
    return {str(file): digest(file) for file in sorted(paths)}


def measure(metrics):
    values = timings(metrics)
    raw = metrics["submit_interval_ms"]
    rss = metrics["process_peak_rss_bytes"]
    if len(raw) != 32 or not all(math.isfinite(v) and v > 0 for v in raw):
        raise ValueError("invalid frame intervals")
    if type(rss) is not int or rss <= 0:
        raise ValueError("missing process peak RSS")
    values.update(submit_interval_ms=sum(raw) / len(raw), process_peak_rss_bytes=rss)
    return values


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--exe", type=Path, required=True)
    p.add_argument("--expected", required=True)
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--scene", choices=SCENES, required=True)
    args = p.parse_args()
    exe, out = args.exe.resolve(), args.output.resolve()
    out.mkdir(parents=True)
    for key in ("MGIP_FRAME_TRACE", "MTL_DEBUG_LAYER", "MTL_SHADER_VALIDATION", "MTL_CAPTURE_ENABLED"):
        os.environ.pop(key, None)
    assets = asset_hashes(args.scene)
    save(out / "assets.json", assets)
    shots = []
    for i in range(3):
        folder = out / f"capture-{i}"
        shot = capture(Path.cwd(), exe, folder, "metal", "translate", 180,
                       args.expected, profile=args.scene)
        if shot["status"] != "PASS" or tuple(shot["resolution"]) != (1920, 1080):
            raise ValueError(shot.get("reason", "invalid capture"))
        shots.append(digest(folder / "final.png"))
    samples = []
    for i in range(3):
        folder = out / f"timing-{i}"
        folder.mkdir()
        argv = [v for v in shot["argv"] if not v.startswith(("--dump-frame=", "--metrics-output="))]
        metrics = folder / "metrics.json"
        argv.append(f"--metrics-output={metrics}")
        if digest(exe) != args.expected:
            raise ValueError("unexpected executable")
        shutdown = {}
        log = folder / "runtime.log"
        code = execute(argv, Path.cwd(), log, 180, shutdown=shutdown)
        text = log.read_text(errors="replace")
        issue = shutdown["issue"] or inspect_log(text, "translate", True, False, SCENES[args.scene])
        save(folder / "result.json", dict(argv=argv, exit_code=code, shutdown=shutdown, issue=issue))
        if code != 0 or issue or "[window] hidden" not in text or digest(exe) != args.expected:
            raise ValueError(f"invalid timing run {folder}")
        samples.append(measure(json.loads(metrics.read_text())))
    if asset_hashes(args.scene) != assets:
        raise ValueError("scene assets changed during sampling")
    save(out / "summary.json", dict(scene=args.scene, exe_sha256=args.expected,
         assets_sha256=digest(out / "assets.json"),
         scene_sha256=shot["scene_gltf_sha256"], png_sha256=shots, samples=samples,
         medians={k: median(row[k] for row in samples) for k in samples[0]}))
    if len(set(shots)) != 1:
        raise ValueError("captures differ")


if __name__ == "__main__":
    main()
