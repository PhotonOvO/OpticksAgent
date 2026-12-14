"""Compare like-for-like display PNG or linear RGB PFM against an approved hash."""
import argparse
import math
from pathlib import Path

import numpy as np
from PIL import Image

from tools.rt_compare_reference import load_pfm
from tools.validation.cli import digest, save


def pixels(path):
    if path.suffix.lower() == ".pfm":
        with path.open("rb") as f:
            f.readline()
            f.readline()
            if float(f.readline()) != -1.0:
                raise ValueError("expected little-endian linear RGB with unit scale")
        data = load_pfm(path)
    else:
        with Image.open(path) as image:
            if image.format != "PNG" or image.mode not in ("RGB", "RGBA"):
                raise ValueError("expected RGB/RGBA PNG")
            data = np.asarray(image.convert("RGBA"), dtype=np.float32) / 255
    if not data.size or not np.isfinite(data).all() or not np.any(data[:, :, :3] > 0):
        raise ValueError("empty, nonfinite or black image")
    return data.astype(np.float64)


def compare(reference, candidate, expected, tolerance, fraction, output):
    if not math.isfinite(tolerance) or tolerance < 0 or not 0 <= fraction < 1:
        raise ValueError("invalid thresholds")
    if reference.suffix.lower() != candidate.suffix.lower() or digest(reference) != expected:
        raise ValueError("wrong image domain or reference hash")
    a, b = pixels(reference), pixels(candidate)
    if a.shape != b.shape:
        raise ValueError("resolution mismatch")
    error = np.abs(a - b).max(axis=2)
    mismatch = float(np.mean(error > tolerance))
    peak = float(error.max())
    output.mkdir(parents=True, exist_ok=False)
    Image.fromarray((255 * error / (peak or 1)).astype(np.uint8)).save(output / "heatmap.png")
    save(output / "metrics.json", dict(reference=expected, candidate=digest(candidate),
         tolerance=tolerance, allowed_fraction=fraction, actual_fraction=mismatch, peak=peak,
         mean=float(error.mean()), shape=list(a.shape), passed=mismatch <= fraction))
    return mismatch <= fraction


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("reference", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--expected", required=True)
    parser.add_argument("--tolerance", type=float, required=True)
    parser.add_argument("--fraction", type=float, required=True)
    parser.add_argument("--output", type=Path, required=True)
    raise SystemExit(0 if compare(**vars(parser.parse_args())) else 1)
