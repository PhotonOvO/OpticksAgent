"""Collect repeatability evidence from a pinned H01 build. Never promotes a reference."""
import argparse
import json
import math
import os
from pathlib import Path
import shutil
from statistics import median

import numpy as np
from PIL import Image

from tools.validation.bound import CHECK
from tools.validation.cli import digest, execute, save
from tools.validation.verify import verify_h01
from tools.validation.vulkan import inspect_log


def timings(metrics):
    if (metrics["backend"], metrics["automation_mode"], metrics["warmup_frames"]) != (
            "metal", "csm-translate-stop", 8):
        raise ValueError("wrong timing profile")
    values = {}
    for key in ("cpu_pass_sum", "gpu_pass_sum"):
        row = metrics["timings"][key]
        if row["samples"] != 32:
            raise ValueError("incomplete measurement window")
        for field in ("average_ms", "p95_ms"):
            v = row[field]
            if not math.isfinite(v) or v <= 0:
                raise ValueError("invalid timing")
            values[key + "_" + field] = v
    return values


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--build", type=Path, required=True)
    p.add_argument("--expected", required=True)
    p.add_argument("--sha", required=True)
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--policy", type=Path, default=Path("validation/policies/local.json"))
    args = p.parse_args()
    build, out = args.build.resolve(), args.output.resolve()
    policy = digest(args.policy)
    verify_h01(build, args.sha, args.expected, policy)
    out.mkdir(parents=True)
    case = build / CHECK
    assets = json.loads((case / "assets.json").read_text())
    work = out / "work"
    for name in assets:
        target = work / "resources" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(case / "runtime/resources" / name, target)
    reference = case / "capture/final.png"
    ref = np.asarray(Image.open(reference).convert("RGBA"), dtype=np.int16)
    exe = build / "build.project/build/Demo"
    exe_hash = digest(exe)
    env = dict(os.environ)
    for key in ("MGIP_FRAME_TRACE", "MTL_DEBUG_LAYER", "MTL_SHADER_VALIDATION", "MTL_CAPTURE_ENABLED"):
        env.pop(key, None)
    samples = []
    for i in range(6):
        dest = out / f"sample-{i}"
        dest.mkdir()
        log, metrics, png = dest / "runtime.log", dest / "metrics.json", dest / "final.png"
        argv = [str(exe), "--backend=metal", "--automation=csm-translate-stop",
                "--fixed-dt=0.0166666667", "--warmup-frames=8", "--motion-frames=24",
                "--hold-frames=8", "--taa", "--no-ddgi", "--no-ui", "--hidden-window",
                "--auto-exit", f"--metrics-output={metrics}"]
        if i < 3:
            argv.append(f"--dump-frame={png}")
        if digest(exe) != exe_hash:
            raise ValueError("binary changed")
        shutdown = {}
        code = execute(argv, work, log, 180, env=env, shutdown=shutdown)
        text = log.read_text(errors="replace")
        issue = shutdown["issue"] or inspect_log(text, "translate", True, False)
        row = dict(argv=argv, exit_code=code, shutdown=shutdown, issue=issue, log_hash=digest(log))
        save(dest / "sample.json", row)
        if code != 0 or issue or "[window] hidden" not in text:
            raise ValueError(f"invalid run: {dest}")
        values = timings(json.loads(metrics.read_text()))
        row["metrics_hash"] = digest(metrics)
        if i < 3:
            if f"[FRAME_DUMP] marker=written path={png} frame=39" not in text:
                raise ValueError("missing settled frame")
            a = np.asarray(Image.open(png).convert("RGBA"), dtype=np.int16)
            if a.shape != ref.shape or not a[:, :, :3].any():
                raise ValueError("invalid PNG")
            error = np.abs(a - ref)
            row.update(png_hash=digest(png), max_delta=int(error.max()),
                       mean_delta=float(error.mean()), changed_pixels=int(error.any(axis=2).sum()))
        else:
            row["timings"] = values
        samples.append(row)
        save(dest / "sample.json", row)
    for name, expected in assets.items():
        if digest(work / "resources" / name) != expected:
            raise ValueError("asset mismatch: " + name)
    verify_h01(build, args.sha, args.expected, policy)
    summary = {}
    for key in samples[-1]["timings"]:
        data = [s["timings"][key] for s in samples[3:]]
        summary[key] = dict(median=median(data), minimum=min(data), maximum=max(data))
    save(out / "summary.json", dict(status="UNAPPROVED", sha=args.sha, manifest=args.expected,
         exe=exe_hash, reference=digest(reference), samples=samples, pass_sums=summary))
    print(summary, [s["max_delta"] for s in samples[:3]])


if __name__ == "__main__":
    main()
