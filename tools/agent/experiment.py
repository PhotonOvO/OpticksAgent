"""Independent graphics checks. Capture producers are supplied by the engine lab."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import statistics
import subprocess


def digest(path):
    with path.open("rb") as stream:
        h = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1048576), b""):
            h.update(chunk)
    return h.hexdigest()


def number(value, minimum=0):
    if type(value) not in (int, float) or not math.isfinite(value) or value < minimum:
        raise ValueError("invalid sample")
    return value


def percentile(values, fraction):
    return sorted(values)[math.ceil(len(values) * fraction) - 1]


def timing(intervals, hz=60, seconds=600):
    if hz != 60:
        raise ValueError("refresh mismatch")
    samples = [number(i, 0.001) for i in intervals]
    total = math.fsum(samples)
    if total < 1000 * seconds or seconds < 60:
        raise ValueError("insufficient presentation time")
    # Count presentations in every rolling 60 second window starting at a frame.
    right = 0
    span = 0
    minimum = math.inf
    for left, value in enumerate(samples):
        while right < len(samples) and span < 60000 - 1e-6:
            span += samples[right]
            right += 1
        if span < 60000 - 1e-6:
            break
        minimum = min(minimum, (right - left - int(span > 60000 + 1e-6)) / 60)
        span -= value
    fps = len(samples) * 1000 / total
    late = sum(i > 1500 / hz for i in samples) / len(samples)
    return dict(fps=fps, minimum_fps=minimum, late=late, p50=percentile(samples, .5),
                p95=percentile(samples, .95), p99=percentile(samples, .99),
                samples=len(samples), seconds=total / 1000,
                passed=59.5 <= fps <= 60.1 and minimum >= 59 and late <= .005)


def quality(reference, candidate, regions, limits):
    import numpy as np
    from PIL import Image
    if len(reference) != len(candidate) or len(reference) < 2 or not regions:
        raise ValueError("paired sequences and regions required")
    worst, local, flicker, rgb = 1., 0., 0., 0.
    previous = None
    def frame(path):
        with Image.open(path) as image:
            if image.mode not in ("RGB", "RGBA"):
                raise ValueError("expected RGB screenshot")
            return np.asarray(image.convert("RGB"), dtype=np.float32) / 255
    for a, b in zip(reference, candidate):
        x, y = frame(a), frame(b)
        if x.shape != y.shape:
            raise ValueError("image dimensions differ")
        rgb = max(rgb, float(np.abs(x-y).mean()))
        x, y = (v @ np.array([.2126, .7152, .0722], dtype=np.float32) for v in (x, y))
        delta = y - x
        if previous is not None:
            if previous.shape != delta.shape:
                raise ValueError("changed resolution")
            flicker = max(flicker, float(np.abs(delta - previous).mean()))
        previous = delta
        h, w = delta.shape
        for left, top, right, bottom in [[0, 0, w, h], *regions]:
            if not (0 <= left < right <= w and 0 <= top < bottom <= h):
                raise ValueError("invalid region")
            u, v = x[top:bottom, left:right], y[top:bottom, left:right]
            m, n = float(u.mean()), float(v.mean())
            cov = float(((u - m) * (v - n)).mean())
            score = ((2*m*n+.0001)*(2*cov+.0009) /
                     ((m*m+n*n+.0001)*(float(u.var()+v.var())+.0009)))
            worst = min(worst, score)
            local = max(local, float(np.abs(u-v).mean()))
    return dict(region_ssim=worst, local_error=local, flicker=flicker, rgb_error=rgb,
                passed=worst >= number(limits["min_ssim"]) and local <= number(limits["max_local"])
                and flicker <= number(limits["max_flicker"]) and rgb <= number(limits["max_rgb"]))


def artifact(folder, row):
    path = (folder / row["file"]).resolve()
    if not path.is_relative_to(folder.resolve()) or digest(path) != row["sha256"]:
        raise ValueError("artifact mismatch")
    return path


def profile(rows):
    """CPU and GPU scopes are separate; never infer spill from duration."""
    result = {}
    for name, samples in rows.items():
        values = [number(v) for v in samples]
        if values:
            result[name] = dict(p50=statistics.median(values), p95=percentile(values, .95))
    return result


def evaluate(folder, spec, sha):
    if spec["candidate_sha"] != sha or spec["base_sha"] == sha:
        raise ValueError("wrong candidate or unchanged baseline")
    settings = spec["settings"]
    required = {"scene_hash", "camera_hash", "resolution", "quality", "driver", "sdk",
                "gpu", "device", "build", "seed", "animation", "exposure", "color_space"}
    if not required <= settings.keys() or settings["build"] != "Release":
        raise ValueError("missing workload identity")
    if len(spec["pairs"]) < 3:
        raise ValueError("need three paired rounds")
    seen = set()
    binaries = {}
    reports = []
    for index, pair in enumerate(spec["pairs"]):
        if pair["first"] != ("base" if index % 2 == 0 else "candidate"):
            raise ValueError("non-alternating protocol")
        frames, metrics = {}, {}
        for label in ("base", "candidate"):
            row = pair[label]
            if row["id"] in seen or row["sha"] != spec[label + "_sha"] or row["settings"] != settings:
                raise ValueError("repeated run or mismatched workload")
            seen.add(row["id"])
            artifact(folder, row["binary"])
            if binaries.setdefault(label, row["binary"]["sha256"]) != row["binary"]["sha256"]:
                raise ValueError("binary changed during paired campaign")
            if row["validation"] is not True or row["capture_during_timing"] is not False:
                raise ValueError("missing validation or profiled timing")
            if row["backend"] != settings.get("backend", "vulkan") or row["backend"] not in ("vulkan", "d3d12", "metal4"):
                raise ValueError("unknown backend")
            report = json.loads(artifact(folder, row["validation_report"]).read_text(encoding="utf8"))
            if (report["backend"] != row["backend"] or report["sha"] != row["sha"] or
                    report["binary_sha256"] != row["binary"]["sha256"] or
                    report["enabled"] is not True or report["errors"] != []):
                raise ValueError("backend validation failed")
            samples = json.loads(artifact(folder, row["present"]).read_text(encoding="utf8"))
            if samples.get("apk_sha256") is not None and (
                    samples["apk_sha256"] != row["binary"]["sha256"]
                    or samples["device"] != settings["device"]
                    or samples["temperature_source"] != settings.get("temperature_source")):
                raise ValueError("device, binary or thermal sensor mismatch")
            if (samples["id"] != row["id"] or samples["source"] != "display" or
                    not samples["refresh_hz"] or set(samples["refresh_hz"]) != {60} or
                    not samples["temperature_c"] or
                    not all(spec["temp_min"] <= t <= spec["temp_max"] for t in samples["temperature_c"])):
                raise ValueError("invalid device conditions")
            frames[label] = [artifact(folder, f) for f in row["frames"]]
            metrics[label] = timing(samples["intervals_ms"])
            metrics[label]["scopes_ms"] = profile(row.get("scopes_ms", {}))
        if pair["base"]["backend"] != pair["candidate"]["backend"]:
            raise ValueError("changed backend")
        metrics["image"] = quality(frames["base"], frames["candidate"], spec["regions"], spec["limits"])
        reports.append(metrics)
    gain = statistics.median(r["candidate"]["fps"] - r["base"]["fps"] for r in reports)
    return dict(pairs=reports, sha=sha, median_gain=gain,
                improvement_proven=gain > number(spec["noise_fps"]),
                passed=all(r["candidate"]["passed"] and r["image"]["passed"] for r in reports))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--protocol", type=Path, required=True)
    parser.add_argument("--protocol-sha256", required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=args.root, text=True).strip()
    if digest(args.protocol) != args.protocol_sha256:
        raise ValueError("protocol changed")
    protocol = json.loads(args.protocol.read_text(encoding="utf8"))
    run = json.loads(args.manifest.read_text(encoding="utf8"))
    required = {"regions", "limits", "noise_fps", "base_sha", "settings", "temp_min", "temp_max"}
    if not required <= protocol.keys() or any(run.get(k) != protocol[k] for k in required):
        raise ValueError("unapproved thresholds or baseline")
    result = evaluate(args.manifest.parent, run, sha)
    result["manifest_sha256"] = digest(args.manifest)
    with args.output.open("x", encoding="utf8") as stream:
        json.dump(result, stream, indent=2, allow_nan=False)
    print(json.dumps(result, allow_nan=False))
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
